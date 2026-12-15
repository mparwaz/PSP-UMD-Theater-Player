import {
  Check,
  Film,
  Layers,
  Play,
  RotateCcw,
  Sparkles,
  Subtitles,
  Volume2,
} from 'lucide-react';
import {useEffect, useRef, useState, type MouseEvent} from 'react';
import {
  formatBytes,
  formatTimecode,
  type UmdDiscPackage,
} from '../types/umd';
import type {MpsProbeInfo} from '../utils/ffmpegPipeline';
import {MseStreamController, getFFmpegInstance} from '../utils/ffmpegPipeline';
import {findIsoEntry} from '../utils/isoReader';
import {pspAudio} from '../utils/pspAudio';
import {
  VsmxVm,
  createAudioSwitchProgram,
  createSubtitleSwitchProgram,
  renderRcoCanvas,
} from '../utils/rcoEngine';
import type {UmdClip} from '../utils/umdParser';
import {PspEjectIcon} from './PspGlyphs';

export type MenuSection = 'main' | 'chapters' | 'extras' | 'audio';

interface UmdRootMenuProps {
  disc: UmdDiscPackage;
  resumeTimeSec: number;
  selectedAudioOrder: number;
  selectedSubtitleOrder: number;
  chapterThumbnails: Record<number, string>;
  featureProbe: MpsProbeInfo | null;
  onPlayFeature: (startSec: number) => void;
  onPlayClip: (clip: UmdClip, startSec?: number) => void;
  onSelectAudio: (orderIdx: number) => void;
  onSelectSubtitle: (orderIdx: number) => void;
  onEject: () => void;
}

export function UmdRootMenu({
  disc,
  resumeTimeSec,
  selectedAudioOrder,
  selectedSubtitleOrder,
  chapterThumbnails,
  featureProbe,
  onPlayFeature,
  onPlayClip,
  onSelectAudio,
  onSelectSubtitle,
  onEject,
}: UmdRootMenuProps) {
  const menuVideoRef = useRef<HTMLVideoElement>(null);
  const rcoCanvasRef = useRef<HTMLCanvasElement>(null);
  const mseRef = useRef<MseStreamController | null>(null);

  const [section, setSection] = useState<MenuSection>('main');
  const [rcoMode, setRcoMode] = useState<boolean>(
    Boolean(disc.rcoResult && !disc.rcoResult.hasUnsupportedCompression),
  );
  const [rcoFocusIdx, setRcoFocusIdx] = useState(0);
  const [menuVideoReady, setMenuVideoReady] = useState(false);

  const featureClip = disc.clips.find((c) => c.role === 'feature') ?? disc.clips[0];
  const menuClip = disc.clips.find((c) => c.role === 'menu');
  const extraClips = disc.clips.filter((c) => c.role === 'extra' || c.role === 'intro');

  // Stream looping menu .MPS background clip if present
  useEffect(() => {
    const video = menuVideoRef.current;
    if (!video || !menuClip) return;

    const inputPath = disc.streamPathMap.get(menuClip.isoPath.toUpperCase());
    if (!inputPath) return;

    let cancelled = false;
    const controller = new MseStreamController();
    mseRef.current = controller;

    void (async () => {
      try {
        const ffmpeg = await getFFmpegInstance();
        if (cancelled) return;
        const menuEntry = findIsoEntry(disc.isoIndex, menuClip.isoPath);
        await controller.playStream(video, ffmpeg, inputPath, {
          startSec: 0,
          totalDurationSec: menuClip.durationSec,
          audioOrderIndex: 0,
          clipSizeBytes: menuClip.sizeBytes,
          file: disc.file,
          entry: menuEntry,
          onFirstFrameReady: () => {
            if (!cancelled) {
              setMenuVideoReady(true);
              void video.play().catch(() => {});
            }
          },
        });
      } catch {
        // Fallback to PIC1 backdrop cleanly if menu clip fails
      }
    })();

    return () => {
      cancelled = true;
      controller.dispose(video);
    };
  }, [disc.streamPathMap, menuClip]);

  // Execute RCO + VSMX canvas overlay when active
  useEffect(() => {
    if (!rcoMode || !disc.rcoResult || !rcoCanvasRef.current) return;
    const ctx = rcoCanvasRef.current.getContext('2d');
    if (!ctx) return;
    renderRcoCanvas(ctx, disc.rcoResult.buttonRegions, rcoFocusIdx, disc.sfo.title);
  }, [rcoMode, disc.rcoResult, rcoFocusIdx, disc.sfo.title]);

  const executeVsmxRegion = (idx: number) => {
    if (!disc.rcoResult) return;
    const region = disc.rcoResult.buttonRegions[idx];
    if (!region) return;
    pspAudio.playConfirm();

    const vm = new VsmxVm({
      play: (_playlist, chapter) => {
        const targetChapter = featureClip?.chapters[chapter];
        onPlayFeature(targetChapter ? targetChapter.timestampSec : resumeTimeSec);
      },
      openPage: (pageId) => {
        setRcoMode(false);
        if (pageId === 'chapters') setSection('chapters');
        else if (pageId === 'extras') setSection('extras');
        else if (pageId === 'audio') setSection('audio');
        else setSection('main');
      },
      setAudio: (track) => onSelectAudio(track),
      setSubtitle: (track) => onSelectSubtitle(track),
    });

    vm.execute(region.program);
  };

  const handleCanvasClick = (e: MouseEvent<HTMLCanvasElement>) => {
    if (!disc.rcoResult || !rcoCanvasRef.current) return;
    const rect = rcoCanvasRef.current.getBoundingClientRect();
    const scaleX = 480 / rect.width;
    const scaleY = 272 / rect.height;
    const px = (e.clientX - rect.left) * scaleX;
    const py = (e.clientY - rect.top) * scaleY;

    const hitIdx = disc.rcoResult.buttonRegions.findIndex(
      (r) => px >= r.x && px <= r.x + r.width && py >= r.y && py <= r.y + r.height,
    );
    if (hitIdx >= 0) {
      setRcoFocusIdx(hitIdx);
      executeVsmxRegion(hitIdx);
    }
  };

  const handleCanvasMove = (e: MouseEvent<HTMLCanvasElement>) => {
    if (!disc.rcoResult || !rcoCanvasRef.current) return;
    const rect = rcoCanvasRef.current.getBoundingClientRect();
    const scaleX = 480 / rect.width;
    const scaleY = 272 / rect.height;
    const px = (e.clientX - rect.left) * scaleX;
    const py = (e.clientY - rect.top) * scaleY;

    const hitIdx = disc.rcoResult.buttonRegions.findIndex(
      (r) => px >= r.x && px <= r.x + r.width && py >= r.y && py <= r.y + r.height,
    );
    if (hitIdx >= 0 && hitIdx !== rcoFocusIdx) {
      pspAudio.playNavTick();
      setRcoFocusIdx(hitIdx);
    }
  };

  const audioTracks = featureProbe?.audioTracks ?? [
    {
      streamIndex: '0:1',
      orderIndex: 0,
      codec: 'ATRAC3+',
      language: 'ENG',
      channels: 'Stereo',
      label: 'Track 1 · ENG (ATRAC3+, Stereo)',
    },
  ];
  const subtitleTracks = featureProbe?.subtitleTracks ?? [];

  return (
    <div className="relative min-h-screen flex flex-col justify-between overflow-hidden bg-[#07080B]">
      {/* Looping Menu .MPS Video Layer or PIC1.PNG Backdrop */}
      {disc.pic1Url && (
        <img
          src={disc.pic1Url}
          alt={`${disc.sfo.title} menu backdrop`}
          className={`fixed inset-0 w-full h-full object-cover transition-opacity duration-500 ${
            menuVideoReady ? 'opacity-20' : 'opacity-45'
          }`}
          referrerPolicy="no-referrer"
        />
      )}
      {menuClip && (
        <video
          ref={menuVideoRef}
          autoPlay
          loop
          muted
          playsInline
          className={`fixed inset-0 w-full h-full object-cover transition-opacity duration-500 ${
            menuVideoReady ? 'opacity-65' : 'opacity-0'
          }`}
        />
      )}
      <div className="fixed inset-0 bg-gradient-to-r from-[#07080B]/95 via-[#07080B]/70 to-[#07080B]/40" />
      <div className="fixed inset-0 bg-gradient-to-t from-[#07080B] via-transparent to-[#07080B]/70" />

      {/* Top Menu Header */}
      <header className="relative z-10 flex items-center justify-between gap-6 px-6 py-5 md:px-12 max-w-6xl w-full mx-auto border-b border-white/10">
        <div className="min-w-0">
          <div className="font-display text-lg font-semibold text-white truncate">
            {disc.sfo.title}
          </div>
          <div className="text-xs font-mono text-zinc-400">
            {disc.sfo.discId} · UMD Root Menu
          </div>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          {disc.rcoResult && (
            <button
              type="button"
              onClick={() => {
                pspAudio.playNavTick();
                setRcoMode((prev) => !prev);
              }}
              className={`px-3.5 py-2 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                rcoMode
                  ? 'border-sky-400/60 bg-sky-500/20 text-sky-200'
                  : 'border-white/15 bg-white/5 text-zinc-300 hover:bg-white/10'
              }`}
            >
              {rcoMode ? 'Switch to DVD Menu' : 'RCO / VSMX Canvas'}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              pspAudio.playCancel();
              onEject();
            }}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-zinc-200 bg-white/10 hover:bg-white/15 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <PspEjectIcon className="w-4 h-4" />
            <span>Eject</span>
          </button>
        </div>
      </header>

      {/* Main Root Menu Body */}
      <main className="relative z-10 flex-1 flex items-center px-6 py-8 md:px-12 max-w-6xl w-full mx-auto">
        {rcoMode && disc.rcoResult ? (
          <div className="w-full flex flex-col items-center gap-5">
            <div className="w-full max-w-3xl aspect-[480/272] rounded-xl overflow-hidden border border-white/20 bg-black/40 shadow-2xl relative">
              <canvas
                ref={rcoCanvasRef}
                width={480}
                height={272}
                onClick={handleCanvasClick}
                onMouseMove={handleCanvasMove}
                className="w-full h-full cursor-pointer"
              />
            </div>
            <div className="text-xs font-mono text-zinc-400">
              {disc.rcoResult.fileName} · {disc.rcoResult.sprites.length} ImageBitmap sprites ·{' '}
              {disc.rcoResult.decompressedChunks} zlib chunks · Click or use DVD Menu
            </div>
          </div>
        ) : (
          <div className="w-full grid grid-cols-1 lg:grid-cols-12 gap-10 items-start">
            {/* Left Navigation Column */}
            <nav className="lg:col-span-4 space-y-2" aria-label="UMD Disc Menu">
              <button
                type="button"
                onClick={() => {
                  pspAudio.playConfirm();
                  onPlayFeature(resumeTimeSec > 5 ? resumeTimeSec : 0);
                }}
                className="w-full flex items-center justify-between gap-3 px-4 py-3.5 text-left text-sm font-semibold text-zinc-950 bg-white hover:bg-zinc-200 rounded-md transition-colors cursor-pointer"
              >
                <span className="inline-flex items-center gap-3">
                  {resumeTimeSec > 5 ? <RotateCcw className="w-4 h-4" /> : <Play className="w-4 h-4 fill-current" />}
                  <span>{resumeTimeSec > 5 ? 'Resume Movie' : 'Play Movie'}</span>
                </span>
                {resumeTimeSec > 5 && (
                  <span className="font-mono text-xs text-zinc-700 tabular-nums">
                    {formatTimecode(resumeTimeSec)}
                  </span>
                )}
              </button>

              {resumeTimeSec > 5 && (
                <button
                  type="button"
                  onClick={() => {
                    pspAudio.playConfirm();
                    onPlayFeature(0);
                  }}
                  className="w-full flex items-center gap-3 px-4 py-3 text-left text-sm font-medium text-zinc-200 hover:text-white bg-white/5 hover:bg-white/10 rounded-md transition-colors cursor-pointer"
                >
                  <Play className="w-4 h-4" />
                  <span>Play from Beginning</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  pspAudio.playNavTick();
                  setSection('chapters');
                }}
                className={`w-full flex items-center justify-between gap-3 px-4 py-3 text-left text-sm font-medium rounded-md transition-colors cursor-pointer ${
                  section === 'chapters'
                    ? 'bg-sky-500/20 text-white border border-sky-400/50'
                    : 'text-zinc-300 hover:text-white hover:bg-white/10 border border-transparent'
                }`}
              >
                <span className="inline-flex items-center gap-3">
                  <Layers className="w-4 h-4" />
                  <span>Scene Selection</span>
                </span>
                <span className="font-mono text-xs text-zinc-400 tabular-nums">
                  {featureClip?.chapters.length ?? 0}
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  pspAudio.playNavTick();
                  setSection('extras');
                }}
                className={`w-full flex items-center justify-between gap-3 px-4 py-3 text-left text-sm font-medium rounded-md transition-colors cursor-pointer ${
                  section === 'extras'
                    ? 'bg-sky-500/20 text-white border border-sky-400/50'
                    : 'text-zinc-300 hover:text-white hover:bg-white/10 border border-transparent'
                }`}
              >
                <span className="inline-flex items-center gap-3">
                  <Sparkles className="w-4 h-4" />
                  <span>Special Features</span>
                </span>
                <span className="font-mono text-xs text-zinc-400 tabular-nums">
                  {extraClips.length}
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  pspAudio.playNavTick();
                  setSection('audio');
                }}
                className={`w-full flex items-center justify-between gap-3 px-4 py-3 text-left text-sm font-medium rounded-md transition-colors cursor-pointer ${
                  section === 'audio'
                    ? 'bg-sky-500/20 text-white border border-sky-400/50'
                    : 'text-zinc-300 hover:text-white hover:bg-white/10 border border-transparent'
                }`}
              >
                <span className="inline-flex items-center gap-3">
                  <Volume2 className="w-4 h-4" />
                  <span>Audio & Subtitles</span>
                </span>
                <span className="font-mono text-xs text-zinc-400 tabular-nums">
                  {audioTracks.length}
                </span>
              </button>
            </nav>

            {/* Right Contextual Panel */}
            <div className="lg:col-span-8 rounded-xl border border-white/15 bg-zinc-950/75 backdrop-blur-md p-6 min-h-[360px]">
              {section === 'main' && (
                <div className="space-y-6">
                  <div className="flex items-start gap-5">
                    {disc.icon0Url && (
                      <img
                        src={disc.icon0Url}
                        alt={disc.sfo.title}
                        className="w-36 h-20 object-cover rounded-md border border-white/15 shrink-0"
                        referrerPolicy="no-referrer"
                      />
                    )}
                    <div className="space-y-2">
                      <h2 className="font-display text-2xl font-semibold text-white">
                        Main Feature
                      </h2>
                      <div className="text-xs font-mono text-zinc-400">
                        {featureClip?.name} · {formatTimecode(featureClip?.durationSec ?? 0)} ·{' '}
                        {featureProbe?.resolution ?? '720x480'} {featureProbe?.videoCodec ?? 'H.264'}
                      </div>
                      <p className="text-sm text-zinc-300 leading-relaxed">
                        Select Play Movie to stream the H.264 main feature with real-time ATRAC3+ to AAC audio transcoding, or browse chapters and bonus clips on the left.
                      </p>
                    </div>
                  </div>

                  {featureClip && featureClip.chapters.length > 0 && (
                    <div className="pt-4 border-t border-white/10 space-y-3">
                      <div className="flex items-center justify-between text-xs text-zinc-400">
                        <span>Quick Chapter Jump</span>
                        <button
                          type="button"
                          onClick={() => setSection('chapters')}
                          className="text-sky-400 hover:text-sky-300 cursor-pointer"
                        >
                          View All {featureClip.chapters.length} Scenes
                        </button>
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                        {featureClip.chapters.slice(0, 6).map((ch) => (
                          <button
                            key={ch.index}
                            type="button"
                            onClick={() => {
                              pspAudio.playConfirm();
                              onPlayFeature(ch.timestampSec);
                            }}
                            className="group text-left rounded-lg overflow-hidden border border-white/10 hover:border-sky-400/70 bg-white/[0.03] transition-colors cursor-pointer"
                          >
                            <div className="aspect-video bg-zinc-900 relative overflow-hidden">
                              {chapterThumbnails[ch.index] ? (
                                <img
                                  src={chapterThumbnails[ch.index]}
                                  alt={ch.title}
                                  className="w-full h-full object-cover"
                                  referrerPolicy="no-referrer"
                                />
                              ) : (
                                <div className="w-full h-full flex items-center justify-center text-zinc-600">
                                  <Film className="w-5 h-5" />
                                </div>
                              )}
                            </div>
                            <div className="px-2.5 py-2 flex items-center justify-between text-xs">
                              <span className="text-zinc-200 font-medium truncate">
                                {ch.title}
                              </span>
                              <span className="font-mono text-zinc-400 tabular-nums">
                                {formatTimecode(ch.timestampSec)}
                              </span>
                            </div>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {section === 'chapters' && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <h2 className="font-display text-xl font-semibold text-white">
                      Scene Selection
                    </h2>
                    <span className="text-xs font-mono text-zinc-400">
                      {featureClip?.chapters[0]?.source === 'clp'
                        ? 'CLIPINF .CLP Entry Points'
                        : featureClip?.chapters[0]?.source === 'playlist'
                          ? 'PLAYLIST.UMD Marks'
                          : '5-Minute Chapter Intervals'}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 max-h-[420px] overflow-y-auto pr-1">
                    {featureClip?.chapters.map((ch) => (
                      <button
                        key={ch.index}
                        type="button"
                        onClick={() => {
                          pspAudio.playConfirm();
                          onPlayFeature(ch.timestampSec);
                        }}
                        className="text-left rounded-lg overflow-hidden border border-white/10 hover:border-sky-400 bg-white/[0.03] transition-colors cursor-pointer"
                      >
                        <div className="aspect-video bg-zinc-900 relative overflow-hidden">
                          {chapterThumbnails[ch.index] ? (
                            <img
                              src={chapterThumbnails[ch.index]}
                              alt={ch.title}
                              className="w-full h-full object-cover"
                              referrerPolicy="no-referrer"
                            />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center text-zinc-600">
                              <Film className="w-6 h-6" />
                            </div>
                          )}
                        </div>
                        <div className="px-3 py-2 flex items-center justify-between text-xs">
                          <span className="text-zinc-100 font-medium">{ch.title}</span>
                          <span className="font-mono text-zinc-400 tabular-nums">
                            {formatTimecode(ch.timestampSec)}
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {section === 'extras' && (
                <div className="space-y-4">
                  <h2 className="font-display text-xl font-semibold text-white">
                    Special Features & Bonus Streams
                  </h2>
                  {extraClips.length === 0 ? (
                    <div className="py-12 text-center text-sm text-zinc-400">
                      No separate trailer or bonus featurette streams were found on this UMD disc.
                    </div>
                  ) : (
                    <div className="divide-y divide-white/10 border border-white/10 rounded-lg overflow-hidden">
                      {extraClips.map((clip) => (
                        <button
                          key={clip.isoPath}
                          type="button"
                          onClick={() => {
                            pspAudio.playConfirm();
                            onPlayClip(clip, 0);
                          }}
                          className="w-full px-4 py-3.5 flex items-center justify-between gap-4 text-left bg-white/[0.02] hover:bg-white/[0.07] transition-colors cursor-pointer"
                        >
                          <div className="min-w-0">
                            <div className="text-sm font-medium text-white truncate">
                              {clip.role === 'intro' ? 'Studio Intro' : 'Bonus Featurette'} ·{' '}
                              {clip.name}
                            </div>
                            <div className="text-xs font-mono text-zinc-400 mt-0.5">
                              {clip.isoPath} · {formatBytes(clip.sizeBytes)}
                            </div>
                          </div>
                          <div className="inline-flex items-center gap-3 shrink-0 font-mono text-xs text-sky-400 tabular-nums">
                            <span>{formatTimecode(clip.durationSec)}</span>
                            <Play className="w-4 h-4 fill-current" />
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {section === 'audio' && (
                <div className="space-y-6">
                  <div className="space-y-3">
                    <h2 className="font-display text-xl font-semibold text-white">
                      Audio Tracks
                    </h2>
                    <div className="space-y-2">
                      {audioTracks.map((track) => {
                        const active = track.orderIndex === selectedAudioOrder;
                        return (
                          <button
                            key={track.streamIndex}
                            type="button"
                            onClick={() => {
                              pspAudio.playConfirm();
                              const vm = new VsmxVm({
                                play: () => {},
                                openPage: () => {},
                                setAudio: (t) => onSelectAudio(t),
                                setSubtitle: (t) => onSelectSubtitle(t),
                              });
                              vm.execute(createAudioSwitchProgram(track.orderIndex));
                            }}
                            className={`w-full px-4 py-3 flex items-center justify-between text-left text-sm rounded-md border transition-colors cursor-pointer ${
                              active
                                ? 'border-sky-400/70 bg-sky-500/15 text-white'
                                : 'border-white/10 bg-white/[0.02] text-zinc-300 hover:bg-white/[0.06]'
                            }`}
                          >
                            <span>{track.label}</span>
                            {active && <Check className="w-4 h-4 text-sky-400" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="space-y-3 pt-4 border-t border-white/10">
                    <h3 className="font-display text-base font-semibold text-white flex items-center gap-2">
                      <Subtitles className="w-4 h-4 text-zinc-400" />
                      <span>Subtitles</span>
                    </h3>
                    <div className="space-y-2">
                      <button
                        type="button"
                        onClick={() => {
                          pspAudio.playConfirm();
                          const vm = new VsmxVm({
                            play: () => {},
                            openPage: () => {},
                            setAudio: (t) => onSelectAudio(t),
                            setSubtitle: (t) => onSelectSubtitle(t),
                          });
                          vm.execute(createSubtitleSwitchProgram(-1));
                        }}
                        className={`w-full px-4 py-2.5 flex items-center justify-between text-left text-sm rounded-md border transition-colors cursor-pointer ${
                          selectedSubtitleOrder === -1
                            ? 'border-sky-400/70 bg-sky-500/15 text-white'
                            : 'border-white/10 bg-white/[0.02] text-zinc-300 hover:bg-white/[0.06]'
                        }`}
                      >
                        <span>Off</span>
                        {selectedSubtitleOrder === -1 && <Check className="w-4 h-4 text-sky-400" />}
                      </button>

                      {subtitleTracks.map((sub) => {
                        const active = sub.orderIndex === selectedSubtitleOrder;
                        return (
                          <button
                            key={sub.streamIndex}
                            type="button"
                            onClick={() => {
                              pspAudio.playConfirm();
                              const vm = new VsmxVm({
                                play: () => {},
                                openPage: () => {},
                                setAudio: (t) => onSelectAudio(t),
                                setSubtitle: (t) => onSelectSubtitle(t),
                              });
                              vm.execute(createSubtitleSwitchProgram(sub.orderIndex));
                            }}
                            className={`w-full px-4 py-2.5 flex items-center justify-between text-left text-sm rounded-md border transition-colors cursor-pointer ${
                              active
                                ? 'border-sky-400/70 bg-sky-500/15 text-white'
                                : 'border-white/10 bg-white/[0.02] text-zinc-300 hover:bg-white/[0.06]'
                            }`}
                          >
                            <span>{sub.label}</span>
                            {active && <Check className="w-4 h-4 text-sky-400" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
