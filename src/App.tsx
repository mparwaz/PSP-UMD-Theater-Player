import {useCallback, useEffect, useRef, useState} from 'react';
import {DiscDropZone, type LoadingProgress} from './components/DiscDropZone';
import {PspBootSplash} from './components/PspBootSplash';
import {XmbWaveBackdrop} from './components/PspGlyphs';
import {TheaterPlayer} from './components/TheaterPlayer';
import {UmdRootMenu} from './components/UmdRootMenu';
import {XmbDiscPreview} from './components/XmbDiscPreview';
import {useGamepadAndKeys} from './hooks/useGamepadAndKeys';
import type {TheaterStage, UmdDiscPackage} from './types/umd';
import {
  extractChapterThumbnails,
  getFFmpegInstance,
  probeMpsStream,
  transcodeIcon1Pmf,
  transcodeSnd0At3,
} from './utils/ffmpegPipeline';
import {
  buildLogicalStreamPathMap,
  findIsoEntry,
  listIsoDirectory,
  mountIsoInFFmpeg,
  mountIsoSlicesInFFmpeg,
  parseIso9660,
  readEntryBuffer,
} from './utils/isoReader';
import {pspAudio} from './utils/pspAudio';
import {parseRcoFile} from './utils/rcoEngine';
import {
  parseParamSfo,
  parsePlaylistUmd,
  type UmdClip,
} from './utils/umdParser';

export default function App() {
  const [stage, setStage] = useState<TheaterStage>('dropzone');
  const [disc, setDisc] = useState<UmdDiscPackage | null>(null);
  const [loading, setLoading] = useState<LoadingProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [soundMuted, setSoundMuted] = useState(false);

  const [activeClip, setActiveClip] = useState<UmdClip | null>(null);
  const [playbackStartSec, setPlaybackStartSec] = useState(0);
  const [resumePositionSec, setResumePositionSec] = useState(0);
  const [selectedAudioOrder, setSelectedAudioOrder] = useState(0);
  const [selectedSubtitleOrder, setSelectedSubtitleOrder] = useState(-1);
  const [chapterThumbnails, setChapterThumbnails] = useState<Record<number, string>>({});

  const thumbAbortRef = useRef<AbortController | null>(null);

  const cleanupDiscResources = useCallback((pkg: UmdDiscPackage | null) => {
    thumbAbortRef.current?.abort();
    if (!pkg) return;
    if (pkg.icon0Url) URL.revokeObjectURL(pkg.icon0Url);
    if (pkg.pic1Url) URL.revokeObjectURL(pkg.pic1Url);
    if (pkg.icon1VideoUrl) URL.revokeObjectURL(pkg.icon1VideoUrl);
    if (pkg.snd0AudioUrl) URL.revokeObjectURL(pkg.snd0AudioUrl);
    pkg.rcoResult?.sprites.forEach((s) => s.bitmap.close());
  }, []);

  useEffect(() => {
    return () => {
      cleanupDiscResources(disc);
    };
  }, [cleanupDiscResources, disc]);

  const handleSelectIsoFile = useCallback(
    async (file: File) => {
      setError(null);
      cleanupDiscResources(disc);
      setDisc(null);
      setChapterThumbnails({});
      setResumePositionSec(0);
      setSelectedAudioOrder(0);
      setSelectedSubtitleOrder(-1);

      try {
        setLoading({
          step: 'Indexing ISO-9660 Volume',
          detail: 'Reading Sector 16 PVD and directory records via File.slice()',
          percent: 12,
        });
        const isoIndex = await parseIso9660(file);

        // Locate PARAM.SFO
        setLoading({
          step: 'Parsing UMD Metadata',
          detail: 'Reading PARAM.SFO and PLAYLIST.UMD (45 kHz timestamps)',
          percent: 28,
        });
        const sfoEntry =
          findIsoEntry(isoIndex, '/UMD_VIDEO/PARAM.SFO') ??
          findIsoEntry(isoIndex, '/PSP_GAME/PARAM.SFO');
        const sfoBuf = sfoEntry ? await readEntryBuffer(file, sfoEntry) : new ArrayBuffer(0);
        const sfo = parseParamSfo(sfoBuf);

        // Locate MPS streams and CLP files
        const mpsEntries = listIsoDirectory(isoIndex, '/UMD_VIDEO/STREAM').filter((e) =>
          /\.MPS$/i.test(e.name),
        );
        if (mpsEntries.length === 0) {
          throw new Error(
            'No .MPS video streams found under /UMD_VIDEO/STREAM/. Please insert a Sony PSP UMD Video .iso image.',
          );
        }

        const clpEntries = listIsoDirectory(isoIndex, '/UMD_VIDEO/CLIPINF').filter((e) =>
          /\.CLP$/i.test(e.name),
        );
        const clpBuffers = new Map<string, ArrayBuffer>();
        for (const clp of clpEntries) {
          clpBuffers.set(clp.path.toUpperCase(), await readEntryBuffer(file, clp));
        }

        const playlistEntry = findIsoEntry(isoIndex, '/UMD_VIDEO/PLAYLIST.UMD');
        const playlistBuf = playlistEntry ? await readEntryBuffer(file, playlistEntry) : null;
        const playlist = parsePlaylistUmd(playlistBuf, mpsEntries, clpBuffers);

        // Extract XMB Artwork (ICON0.PNG / PIC1.PNG)
        setLoading({
          step: 'Extracting Disc Assets',
          detail: 'Reading ICON0.PNG, PIC1.PNG, and .RCO resources',
          percent: 45,
        });
        const icon0Entry = findIsoEntry(isoIndex, '/UMD_VIDEO/ICON0.PNG');
        const pic1Entry = findIsoEntry(isoIndex, '/UMD_VIDEO/PIC1.PNG');
        const icon0Url = icon0Entry
          ? URL.createObjectURL(
              new Blob([await readEntryBuffer(file, icon0Entry)], {type: 'image/png'}),
            )
          : null;
        const pic1Url = pic1Entry
          ? URL.createObjectURL(
              new Blob([await readEntryBuffer(file, pic1Entry)], {type: 'image/png'}),
            )
          : null;

        // Parse .RCO & VSMX resources
        const rcoEntries = listIsoDirectory(isoIndex, '/UMD_VIDEO/RESOURCE').filter((e) =>
          /\.RCO$/i.test(e.name),
        );
        const preferredRco =
          rcoEntries.find((e) => /^EN/i.test(e.name)) ?? rcoEntries[0] ?? null;
        const rcoResult = preferredRco
          ? await parseRcoFile(await readEntryBuffer(file, preferredRco), preferredRco.name)
          : null;

        // Initialize FFmpeg WASM & mount WORKERFS zero-RAM slices
        setLoading({
          step: 'Loading FFmpeg WebAssembly',
          detail: 'Initializing local WebAssembly engine (SharedArrayBuffer / Blob WASM)',
          percent: 65,
        });
        const ffmpeg = await getFFmpegInstance(undefined, (detail) => {
          setLoading({
            step: 'Loading FFmpeg WebAssembly',
            detail,
            percent: 68,
          });
        });

        setLoading({
          step: 'Mounting Zero-RAM WORKERFS',
          detail: 'Binding ISO-9660 File.slice() stream descriptors without RAM copy',
          percent: 74,
        });

        const icon1Entry = findIsoEntry(isoIndex, '/UMD_VIDEO/ICON1.PMF');
        const snd0Entry = findIsoEntry(isoIndex, '/UMD_VIDEO/SND0.AT3');
        const sliceTargets = [
          ...mpsEntries,
          ...(icon1Entry ? [icon1Entry] : []),
          ...(snd0Entry ? [snd0Entry] : []),
        ];

        const withTimeout = <T,>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
          Promise.race([
            promise,
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms),
            ),
          ]);

        try {
          await withTimeout(mountIsoInFFmpeg(ffmpeg, file), 8000, 'WORKERFS /iso mount');
        } catch (mountErr) {
          console.warn('[UMD] Optional /iso WORKERFS mount skipped (using File.slice() directly):', mountErr);
        }

        let streamPathMap: Map<string, string>;
        try {
          streamPathMap = await withTimeout(
            mountIsoSlicesInFFmpeg(ffmpeg, file, sliceTargets),
            8000,
            'WORKERFS /streams mount',
          );
        } catch (sliceMountErr) {
          console.warn(
            '[UMD] /streams WORKERFS slice mount skipped (using direct File.slice() demuxing):',
            sliceMountErr,
          );
          streamPathMap = buildLogicalStreamPathMap(sliceTargets);
        }

        // Convert ICON1.PMF and SND0.AT3 if present
        setLoading({
          step: 'Probing UMD Streams',
          detail: 'Inspecting H.264 video, ATRAC3+ audio, and subtitle tracks',
          percent: 82,
        });

        let icon1VideoUrl: string | null = null;
        if (icon1Entry) {
          const pmfPath = streamPathMap.get(icon1Entry.path.toUpperCase());
          if (pmfPath) {
            icon1VideoUrl = await transcodeIcon1Pmf(ffmpeg, pmfPath, file, icon1Entry);
          }
        }

        let snd0AudioUrl: string | null = null;
        if (snd0Entry) {
          const at3Path = streamPathMap.get(snd0Entry.path.toUpperCase()) ?? '';
          snd0AudioUrl = await transcodeSnd0At3(ffmpeg, at3Path, file, snd0Entry);
        }

        const featureClip =
          playlist.clips.find((c) => c.role === 'feature') ?? playlist.clips[0];
        const featureEntry = findIsoEntry(isoIndex, featureClip.isoPath);
        const featureMountedPath = streamPathMap.get(featureClip.isoPath.toUpperCase());
        const featureProbe = featureMountedPath
          ? await probeMpsStream(
              ffmpeg,
              featureMountedPath,
              file,
              featureEntry,
              featureClip.clpAudioStreams,
              featureClip.clpSubtitleStreams,
            )
          : null;

        if (featureProbe && featureProbe.durationSec > 0) {
          featureClip.durationSec = featureProbe.durationSec;
        }

        const newDisc: UmdDiscPackage = {
          file,
          isoIndex,
          sfo,
          clips: playlist.clips,
          playItems: playlist.playItems,
          playlistParsedFromBinary: playlist.parsedFromBinary,
          streamPathMap,
          icon0Url,
          pic1Url,
          icon1VideoUrl,
          snd0AudioUrl,
          rcoResult,
          featureProbe,
        };

        setLoading({
          step: 'Ready',
          detail: `${sfo.title} (${sfo.discId})`,
          percent: 100,
        });

        setDisc(newDisc);
        setLoading(null);
        setStage('xmb-preview');
      } catch (err) {
        setLoading(null);
        setError(
          err instanceof Error
            ? err.message
            : 'Unable to parse ISO file as a Sony PSP UMD Video image.',
        );
      }
    },
    [cleanupDiscResources, disc],
  );

  // Extract chapter thumbnails in background ONLY while in menu/preview; abort immediately during playback
  const extractedThumbKeysRef = useRef<Set<number>>(new Set());
  useEffect(() => {
    if (!disc) {
      extractedThumbKeysRef.current.clear();
      return;
    }

    if (stage === 'intro-play' || stage === 'playback') {
      thumbAbortRef.current?.abort();
      thumbAbortRef.current = null;
      return;
    }

    if (stage !== 'xmb-preview' && stage !== 'root-menu') {
      return;
    }

    const featureClip = disc.clips.find((c) => c.role === 'feature') ?? disc.clips[0];
    const featureMountedPath = featureClip
      ? disc.streamPathMap.get(featureClip.isoPath.toUpperCase())
      : undefined;
    const featureEntry = featureClip ? findIsoEntry(disc.isoIndex, featureClip.isoPath) : undefined;
    if (!featureClip || !featureMountedPath || featureClip.chapters.length === 0) {
      return;
    }

    const missingChapters = featureClip.chapters.filter(
      (ch) => !extractedThumbKeysRef.current.has(ch.index),
    );
    if (missingChapters.length === 0) return;

    const abortCtrl = new AbortController();
    thumbAbortRef.current = abortCtrl;

    void (async () => {
      try {
        const ffmpeg = await getFFmpegInstance();
        if (abortCtrl.signal.aborted) return;
        await extractChapterThumbnails(
          ffmpeg,
          featureMountedPath,
          missingChapters,
          abortCtrl.signal,
          (chapterIndex, url) => {
            extractedThumbKeysRef.current.add(chapterIndex);
            setChapterThumbnails((prev) => ({...prev, [chapterIndex]: url}));
          },
          disc.file,
          featureEntry,
          featureClip.durationSec,
        );
      } catch {
        // Ignore background thumbnail cancellation/error
      }
    })();

    return () => {
      abortCtrl.abort();
    };
  }, [disc, stage]);

  const handleLaunchDisc = useCallback(() => {
    pspAudio.playConfirm();
    thumbAbortRef.current?.abort();
    setStage('boot-splash');
  }, []);

  const handleBootSplashComplete = useCallback(() => {
    const introClip = disc?.clips.find((c) => c.role === 'intro');
    if (introClip) {
      setActiveClip(introClip);
      setPlaybackStartSec(0);
      setStage('intro-play');
    } else {
      setStage('root-menu');
    }
  }, [disc]);

  const handleEject = useCallback(() => {
    cleanupDiscResources(disc);
    extractedThumbKeysRef.current.clear();
    setDisc(null);
    setActiveClip(null);
    setChapterThumbnails({});
    setResumePositionSec(0);
    setStage('dropzone');
  }, [cleanupDiscResources, disc]);

  const {connectedGamepadName} = useGamepadAndKeys(
    {
      onConfirm: () => {
        if (stage === 'xmb-preview') {
          handleLaunchDisc();
        } else if (stage === 'boot-splash') {
          handleBootSplashComplete();
        }
      },
      onBack: () => {
        if (stage === 'xmb-preview') {
          pspAudio.playCancel();
          handleEject();
        }
      },
    },
    stage === 'dropzone' || stage === 'xmb-preview' || stage === 'boot-splash',
  );

  return (
    <div className="min-h-screen bg-[#07080B] text-zinc-100 relative">
      {(stage === 'dropzone' || stage === 'xmb-preview') && <XmbWaveBackdrop />}

      {stage === 'dropzone' && (
        <DiscDropZone
          onSelectIsoFile={handleSelectIsoFile}
          loading={loading}
          error={error}
          connectedGamepadName={connectedGamepadName}
        />
      )}

      {stage === 'xmb-preview' && disc && (
        <XmbDiscPreview
          disc={disc}
          onLaunch={handleLaunchDisc}
          onEject={handleEject}
          soundMuted={soundMuted}
          onToggleMute={() => {
            setSoundMuted((prev) => {
              const next = !prev;
              pspAudio.setMuted(next);
              return next;
            });
          }}
        />
      )}

      {stage === 'boot-splash' && disc && (
        <PspBootSplash
          discTitle={disc.sfo.title}
          discId={disc.sfo.discId}
          onComplete={handleBootSplashComplete}
        />
      )}

      {stage === 'intro-play' && disc && activeClip && (
        <TheaterPlayer
          disc={disc}
          clip={activeClip}
          initialStartSec={0}
          selectedAudioOrder={selectedAudioOrder}
          selectedSubtitleOrder={selectedSubtitleOrder}
          isIntroSequence
          onSelectAudio={setSelectedAudioOrder}
          onSelectSubtitle={setSelectedSubtitleOrder}
          onReturnToMenu={() => setStage('root-menu')}
          onClipEnded={() => setStage('root-menu')}
        />
      )}

      {stage === 'root-menu' && disc && (
        <UmdRootMenu
          disc={disc}
          resumeTimeSec={resumePositionSec}
          selectedAudioOrder={selectedAudioOrder}
          selectedSubtitleOrder={selectedSubtitleOrder}
          chapterThumbnails={chapterThumbnails}
          featureProbe={disc.featureProbe}
          onPlayFeature={(startSec) => {
            const feature = disc.clips.find((c) => c.role === 'feature') ?? disc.clips[0];
            setActiveClip(feature);
            setPlaybackStartSec(startSec);
            setStage('playback');
          }}
          onPlayClip={(clip, startSec = 0) => {
            setActiveClip(clip);
            setPlaybackStartSec(startSec);
            setStage('playback');
          }}
          onSelectAudio={setSelectedAudioOrder}
          onSelectSubtitle={setSelectedSubtitleOrder}
          onEject={handleEject}
        />
      )}

      {stage === 'playback' && disc && activeClip && (
        <TheaterPlayer
          disc={disc}
          clip={activeClip}
          initialStartSec={playbackStartSec}
          selectedAudioOrder={selectedAudioOrder}
          selectedSubtitleOrder={selectedSubtitleOrder}
          onSelectAudio={setSelectedAudioOrder}
          onSelectSubtitle={setSelectedSubtitleOrder}
          onReturnToMenu={(savedSec) => {
            if (activeClip.role === 'feature') {
              setResumePositionSec(savedSec);
            }
            setStage('root-menu');
          }}
        />
      )}
    </div>
  );
}
