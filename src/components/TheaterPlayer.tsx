import {
  FastForward,
  Info,
  Loader2,
  Maximize2,
  Menu,
  Pause,
  Play,
  Rewind,
  Subtitles,
  Volume2,
} from 'lucide-react';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {useGamepadAndKeys} from '../hooks/useGamepadAndKeys';
import {
  formatTimecode,
  type PlaybackSpeed,
  type ScreenMode,
  type UmdDiscPackage,
} from '../types/umd';
import {
  FFmpegTransmuxError,
  MseStreamController,
  getFFmpegInstance,
  probeMpsStream,
  type MpsProbeInfo,
} from '../utils/ffmpegPipeline';
import {findIsoEntry} from '../utils/isoReader';
import {pspAudio} from '../utils/pspAudio';
import {VsmxVm, createAudioSwitchProgram} from '../utils/rcoEngine';
import type {UmdClip} from '../utils/umdParser';
import {
  PspSquareGlyph,
  PspTriangleGlyph,
  PspTriggerBadge,
} from './PspGlyphs';

interface TheaterPlayerProps {
  disc: UmdDiscPackage;
  clip: UmdClip;
  initialStartSec: number;
  selectedAudioOrder: number;
  selectedSubtitleOrder: number;
  isIntroSequence?: boolean;
  onSelectAudio: (orderIdx: number) => void;
  onSelectSubtitle: (orderIdx: number) => void;
  onReturnToMenu: (savedPositionSec: number) => void;
  onClipEnded?: () => void;
}

const SPEED_CYCLE: PlaybackSpeed[] = [1, 1.5, 2, 4, 8];
const SCREEN_MODES: ScreenMode[] = ['original', 'zoom', 'stretch', 'fullscreen'];
const SCREEN_MODE_LABELS: Record<ScreenMode, string> = {
  original: 'Original 480×272',
  zoom: 'Zoom',
  stretch: 'Stretch',
  fullscreen: 'Fullscreen',
};

export function TheaterPlayer({
  disc,
  clip,
  initialStartSec,
  selectedAudioOrder,
  selectedSubtitleOrder,
  isIntroSequence = false,
  onSelectAudio,
  onSelectSubtitle,
  onReturnToMenu,
  onClipEnded,
}: TheaterPlayerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const mseRef = useRef<MseStreamController | null>(null);
  const hideTimerRef = useRef<number | null>(null);

  const [streamOriginSec, setStreamOriginSec] = useState(initialStartSec);
  const [currentTimeSec, setCurrentTimeSec] = useState(initialStartSec);
  const [isPlaying, setIsPlaying] = useState(true);
  const [isBuffering, setIsBuffering] = useState(true);
  const [streamError, setStreamError] = useState<{
    message: string;
    stderrLines: string[];
  } | null>(null);
  const [speed, setSpeed] = useState<PlaybackSpeed>(1);
  const [screenMode, setScreenMode] = useState<ScreenMode>('zoom');
  const [osdVisible, setOsdVisible] = useState(!isIntroSequence);
  const [showDisplayHud, setShowDisplayHud] = useState(false);
  const [openDrawer, setOpenDrawer] = useState<'none' | 'audio' | 'subtitle'>('none');
  const [speedBanner, setSpeedBanner] = useState<string | null>(null);
  const [clipProbe, setClipProbe] = useState<MpsProbeInfo | null>(disc.featureProbe);

  const inputPath = disc.streamPathMap.get(clip.isoPath.toUpperCase());
  const isoEntry = useMemo(
    () => findIsoEntry(disc.isoIndex, clip.isoPath),
    [clip.isoPath, disc.isoIndex],
  );
  const totalDurationSec = Math.max(clipProbe?.durationSec || clip.durationSec, 1);

  const scheduleOsdHide = useCallback(() => {
    if (hideTimerRef.current) {
      window.clearTimeout(hideTimerRef.current);
    }
    if (openDrawer !== 'none') return;
    hideTimerRef.current = window.setTimeout(() => {
      setOsdVisible(false);
    }, 3600);
  }, [openDrawer]);

  const revealOsd = useCallback(() => {
    setOsdVisible(true);
    scheduleOsdHide();
  }, [scheduleOsdHide]);

  const latestTimeRef = useRef(initialStartSec);
  const prevClipKeyRef = useRef(`${clip.isoPath}:${initialStartSec}`);
  const prevAudioRef = useRef(selectedAudioOrder);

  // Probe active clip if it is not the already-probed feature clip
  useEffect(() => {
    if (!inputPath) return;
    if (clip.role === 'feature' && disc.featureProbe) {
      setClipProbe(disc.featureProbe);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const ffmpeg = await getFFmpegInstance();
        const info = await probeMpsStream(
          ffmpeg,
          inputPath,
          disc.file,
          isoEntry,
          clip.clpAudioStreams,
          clip.clpSubtitleStreams,
        );
        if (!cancelled) setClipProbe(info);
      } catch {
        // Keep fallback metadata
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [clip.clpAudioStreams, clip.clpSubtitleStreams, clip.role, disc.featureProbe, disc.file, inputPath, isoEntry]);

  // Start / restart MSE streaming from streamOriginSec or audio track change
  const startStreamFrom = useCallback(
    async (seekSec: number, audioIdx: number) => {
      const video = videoRef.current;
      if (!video || !inputPath) {
        setStreamError({
          message: 'Unable to locate stream inside mounted ISO.',
          stderrLines: [],
        });
        return;
      }

      setStreamError(null);
      setIsPlaying(true);
      setIsBuffering(true);
      setStreamOriginSec(seekSec);
      setCurrentTimeSec(seekSec);
      latestTimeRef.current = seekSec;

      const controller = new MseStreamController();
      mseRef.current?.dispose(video);
      mseRef.current = controller;

      try {
        const ffmpeg = await getFFmpegInstance();
        await controller.playStream(video, ffmpeg, inputPath, {
          startSec: seekSec,
          totalDurationSec,
          audioOrderIndex: audioIdx,
          clipSizeBytes: clip.sizeBytes,
          file: disc.file,
          entry: isoEntry,
          clpAudioStreams: clip.clpAudioStreams,
          clpSubtitleStreams: clip.clpSubtitleStreams,
          onBufferingChange: (buf) => setIsBuffering(buf),
          onFirstFrameReady: () => {
            video.playbackRate = speed;
            void video
              .play()
              .then(() => {
                setIsPlaying(true);
                setIsBuffering(false);
              })
              .catch(() => {
                setIsPlaying(false);
                setIsBuffering(false);
              });
          },
        });
      } catch (err) {
        setIsBuffering(false);
        if (err instanceof FFmpegTransmuxError) {
          setStreamError({
            message: err.message,
            stderrLines: err.stderrLines,
          });
        } else {
          setStreamError({
            message: err instanceof Error ? err.message : 'Failed to transmux UMD stream.',
            stderrLines: [],
          });
        }
      }
    },
    [
      clip.clpAudioStreams,
      clip.clpSubtitleStreams,
      clip.sizeBytes,
      disc.file,
      inputPath,
      isoEntry,
      speed,
      totalDurationSec,
    ],
  );

  useEffect(() => {
    const clipKey = `${clip.isoPath}:${initialStartSec}`;
    const isAudioOnlySwitch =
      prevClipKeyRef.current === clipKey && prevAudioRef.current !== selectedAudioOrder;
    prevClipKeyRef.current = clipKey;
    prevAudioRef.current = selectedAudioOrder;

    const resumeAtSec = isAudioOnlySwitch ? latestTimeRef.current : initialStartSec;
    void startStreamFrom(resumeAtSec, selectedAudioOrder);
    return () => {
      mseRef.current?.dispose(videoRef.current);
      if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    };
    // Only re-trigger full stream restart when clip, initialStartSec, or audio track changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clip.isoPath, initialStartSec, selectedAudioOrder]);

  // Sync playbackRate cleanly
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = speed;
    }
  }, [speed]);

  // Lightweight non-blocking video stall recovery watchdog:
  // If audio / currentTime advances while totalVideoFrames stays frozen for > 750ms,
  // step past any buffered micro-gap or nudge currentTime to flush the stalled VideoDecoder.
  useEffect(() => {
    if (streamError) return;
    let lastFrames = videoRef.current?.getVideoPlaybackQuality?.()?.totalVideoFrames ?? 0;
    let lastTime = videoRef.current?.currentTime ?? 0;
    let lastFrameAdvanceAt = performance.now();
    let lastRecoveryAt = 0;

    const timer = window.setInterval(() => {
      const video = videoRef.current;
      if (!video || video.paused || video.ended || video.readyState < 2) {
        lastFrameAdvanceAt = performance.now();
        lastTime = video?.currentTime ?? 0;
        if (video?.getVideoPlaybackQuality) {
          lastFrames = video.getVideoPlaybackQuality().totalVideoFrames;
        }
        return;
      }

      const now = performance.now();
      const quality =
        typeof video.getVideoPlaybackQuality === 'function'
          ? video.getVideoPlaybackQuality()
          : null;
      if (!quality) return;

      const curFrames = quality.totalVideoFrames;
      const curTime = video.currentTime;

      if (curFrames > lastFrames) {
        lastFrames = curFrames;
        lastTime = curTime;
        lastFrameAdvanceAt = now;
        return;
      }

      // Only trigger when time is actively advancing (audio playing) while video frame count is frozen
      if (curTime > lastTime + 0.05) {
        if (now - lastFrameAdvanceAt > 750 && now - lastRecoveryAt > 1200) {
          lastRecoveryAt = now;
          lastFrameAdvanceAt = now;
          let jumpedGap = false;
          for (let i = 0; i < video.buffered.length; i++) {
            const bStart = video.buffered.start(i);
            const bEnd = video.buffered.end(i);
            if (bStart > curTime && bStart - curTime < 2.5 && bStart + 0.01 < bEnd) {
              video.currentTime = bStart + 0.01;
              jumpedGap = true;
              break;
            }
          }
          if (!jumpedGap) {
            video.currentTime = curTime + 0.001;
          }
          if (!video.paused) {
            void video.play().catch(() => {});
          }
        }
      } else {
        lastTime = curTime;
        lastFrameAdvanceAt = now;
      }
    }, 250);

    return () => {
      window.clearInterval(timer);
    };
  }, [streamError]);

  const showTransientBanner = useCallback((label: string) => {
    setSpeedBanner(label);
    window.setTimeout(() => {
      setSpeedBanner((prev) => (prev === label ? null : prev));
    }, 1800);
  }, []);

  const togglePlayPause = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    pspAudio.playNavTick();
    if (video.paused) {
      setSpeed(1);
      void video.play().catch(() => {});
      setIsPlaying(true);
      showTransientBanner('▶ Play');
    } else {
      video.pause();
      setIsPlaying(false);
      showTransientBanner('❚❚ Pause');
    }
    revealOsd();
  }, [revealOsd, showTransientBanner]);

  const cycleFastForward = useCallback(() => {
    pspAudio.playNavTick();
    const nextIdx = (SPEED_CYCLE.indexOf(speed) + 1) % SPEED_CYCLE.length;
    const nextSpeed = SPEED_CYCLE[nextIdx];
    setSpeed(nextSpeed);
    if (videoRef.current && videoRef.current.paused) {
      void videoRef.current.play().catch(() => {});
      setIsPlaying(true);
    }
    showTransientBanner(nextSpeed === 1 ? '▶ x1' : `▶▶ x${nextSpeed}`);
    revealOsd();
  }, [revealOsd, showTransientBanner, speed]);

  const seekToTime = useCallback(
    (targetSec: number) => {
      const clamped = Math.max(0, Math.min(totalDurationSec - 1, targetSec));
      const video = videoRef.current;
      // Check if target is already inside buffered MSE window
      if (video && video.buffered.length > 0) {
        const localTarget = clamped - streamOriginSec;
        for (let i = 0; i < video.buffered.length; i++) {
          if (
            localTarget >= video.buffered.start(i) &&
            localTarget <= video.buffered.end(i) - 0.5
          ) {
            video.currentTime = localTarget;
            setCurrentTimeSec(clamped);
            revealOsd();
            return;
          }
        }
      }
      void startStreamFrom(clamped, selectedAudioOrder);
      revealOsd();
    },
    [revealOsd, selectedAudioOrder, startStreamFrom, streamOriginSec, totalDurationSec],
  );

  const rewindTenSec = useCallback(() => {
    pspAudio.playNavTick();
    showTransientBanner('◀◀ -10s');
    seekToTime(currentTimeSec - 10);
  }, [currentTimeSec, seekToTime, showTransientBanner]);

  const activeChapterIndex = useMemo(() => {
    const chapters = clip.chapters;
    if (chapters.length === 0) return 0;
    let idx = 0;
    for (let i = 0; i < chapters.length; i++) {
      if (currentTimeSec >= chapters[i].timestampSec - 0.5) {
        idx = i;
      }
    }
    return idx;
  }, [clip.chapters, currentTimeSec]);

  const jumpPrevChapter = useCallback(() => {
    if (clip.chapters.length === 0) return;
    pspAudio.playConfirm();
    const targetIdx = Math.max(0, activeChapterIndex - 1);
    const ch = clip.chapters[targetIdx];
    showTransientBanner(`L · ${ch.title}`);
    seekToTime(ch.timestampSec);
  }, [activeChapterIndex, clip.chapters, seekToTime, showTransientBanner]);

  const jumpNextChapter = useCallback(() => {
    if (clip.chapters.length === 0) return;
    pspAudio.playConfirm();
    const targetIdx = Math.min(clip.chapters.length - 1, activeChapterIndex + 1);
    const ch = clip.chapters[targetIdx];
    showTransientBanner(`R · ${ch.title}`);
    seekToTime(ch.timestampSec);
  }, [activeChapterIndex, clip.chapters, seekToTime, showTransientBanner]);

  const cycleScreenMode = useCallback(() => {
    pspAudio.playNavTick();
    const next = SCREEN_MODES[(SCREEN_MODES.indexOf(screenMode) + 1) % SCREEN_MODES.length];
    setScreenMode(next);
    if (next === 'fullscreen') {
      void containerRef.current?.requestFullscreen?.().catch(() => {});
    } else if (document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => {});
    }
    showTransientBanner(SCREEN_MODE_LABELS[next]);
    revealOsd();
  }, [revealOsd, screenMode, showTransientBanner]);

  const toggleTriangleOsd = useCallback(() => {
    pspAudio.playOsdToggle();
    setOsdVisible((prev) => {
      const next = !prev;
      if (next) scheduleOsdHide();
      else setOpenDrawer('none');
      return next;
    });
  }, [scheduleOsdHide]);

  const toggleDisplayHud = useCallback(() => {
    pspAudio.playNavTick();
    setShowDisplayHud((prev) => !prev);
  }, []);

  useGamepadAndKeys(
    {
      onTriangle: toggleTriangleOsd,
      onSquare: toggleDisplayHud,
      onLeftTrigger: jumpPrevChapter,
      onRightTrigger: jumpNextChapter,
      onPlayPause: togglePlayPause,
      onFastForward: cycleFastForward,
      onScreenMode: cycleScreenMode,
      onBack: () => {
        if (openDrawer !== 'none') {
          setOpenDrawer('none');
        } else if (isIntroSequence) {
          onClipEnded?.();
        } else {
          pspAudio.playCancel();
          onReturnToMenu(currentTimeSec);
        }
      },
    },
    true,
  );

  const audioTracks = clipProbe?.audioTracks ?? [];
  const subtitleTracks = clipProbe?.subtitleTracks ?? [];
  const activeChapter = clip.chapters[activeChapterIndex];

  const videoSizeClass =
    screenMode === 'original'
      ? 'w-[480px] h-[272px] max-w-full max-h-full object-contain border border-white/15 shadow-2xl'
      : screenMode === 'stretch'
        ? 'w-full h-full object-fill'
        : 'w-full h-full object-contain';

  const progressPct = Math.min(100, Math.max(0, (currentTimeSec / totalDurationSec) * 100));

  return (
    <div
      ref={containerRef}
      onMouseMove={revealOsd}
      className="fixed inset-0 bg-black flex items-center justify-center overflow-hidden select-none"
    >
      <video
        ref={videoRef}
        playsInline
        className={videoSizeClass}
        onWaiting={() => {
          const v = videoRef.current;
          if (v && !v.paused && v.readyState < 3) {
            setIsBuffering(true);
          }
        }}
        onPlaying={() => setIsBuffering(false)}
        onCanPlay={() => setIsBuffering(false)}
        onCanPlayThrough={() => setIsBuffering(false)}
        onLoadedData={() => {
          if ((videoRef.current?.readyState ?? 0) >= 2) {
            setIsBuffering(false);
          }
        }}
        onSeeked={() => setIsBuffering(false)}
        onError={() => {
          const mediaErr = videoRef.current?.error;
          if (!mediaErr || !videoRef.current?.getAttribute('src')) return;
          setIsBuffering(false);
          setStreamError({
            message: mediaErr.message || `Video decoder error (code ${mediaErr.code})`,
            stderrLines: [],
          });
        }}
        onTimeUpdate={() => {
          if (videoRef.current) {
            const absTime = streamOriginSec + videoRef.current.currentTime;
            latestTimeRef.current = absTime;
            setCurrentTimeSec(absTime);
          }
        }}
        onEnded={() => {
          setIsPlaying(false);
          if (isIntroSequence) {
            onClipEnded?.();
          } else {
            onReturnToMenu(0);
          }
        }}
        onClick={togglePlayPause}
      />

      {/* Buffering Spinner */}
      {isBuffering && !streamError && isPlaying && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/40">
          <div className="flex flex-col items-center gap-3 px-6 py-4 rounded-xl bg-zinc-950/85 border border-white/15">
            <Loader2 className="w-7 h-7 text-sky-400 animate-spin" />
            <span className="text-xs font-mono text-zinc-200">
              Streaming {clip.name} (H.264 + AAC)
            </span>
          </div>
        </div>
      )}

      {/* Error State */}
      {streamError && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/80 p-6 z-40">
          <div className="max-w-xl w-full rounded-xl border border-rose-500/40 bg-zinc-950 p-6 space-y-4">
            <div className="font-display text-lg font-semibold text-white">
              Stream Playback Interrupted
            </div>
            <p className="text-xs text-rose-200 font-mono">{streamError.message}</p>
            {streamError.stderrLines.length > 0 && (
              <div className="rounded-lg bg-black/70 border border-white/10 p-3 space-y-1.5">
                <div className="text-[11px] font-mono text-zinc-400">
                  FFmpeg stderr (last {streamError.stderrLines.length} lines)
                </div>
                <pre className="text-[11px] leading-relaxed font-mono text-zinc-200 whitespace-pre-wrap break-all">
                  {streamError.stderrLines.join('\n')}
                </pre>
              </div>
            )}
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => void startStreamFrom(currentTimeSec, selectedAudioOrder)}
                className="px-4 py-2 text-xs font-medium bg-white text-zinc-950 rounded-md cursor-pointer"
              >
                Retry Stream
              </button>
              <button
                type="button"
                onClick={() => onReturnToMenu(currentTimeSec)}
                className="px-4 py-2 text-xs font-medium text-zinc-200 border border-white/15 rounded-md cursor-pointer"
              >
                Back to UMD Menu
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Top-Right PSP Speed / Transport Indicator */}
      {(speed !== 1 || speedBanner) && (
        <div className="pointer-events-none absolute top-6 right-6 z-30 px-4 py-2 rounded-md bg-black/75 border border-white/15 text-sm font-mono font-semibold text-white tracking-wider">
          {speedBanner ?? `▶▶ x${speed}`}
        </div>
      )}

      {/* Top-Left Display Info HUD (Square / I) */}
      {showDisplayHud && (
        <div className="absolute top-6 left-6 z-30 rounded-lg bg-black/85 backdrop-blur-md border border-white/15 px-4 py-3 space-y-2 text-xs font-mono text-zinc-200 max-w-sm">
          <div className="flex items-center justify-between gap-6 text-white font-semibold">
            <span>{disc.sfo.title}</span>
            <span className="text-sky-400">{disc.sfo.discId}</span>
          </div>
          <div className="text-zinc-400">
            {clipProbe?.resolution ?? '720x480'} {clipProbe?.videoCodec ?? 'AVC'} ·{' '}
            {audioTracks[selectedAudioOrder]?.label ?? 'ATRAC3+'}
          </div>
          {audioTracks.length > 1 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              {audioTracks.map((t) => (
                <button
                  key={t.streamIndex}
                  type="button"
                  onClick={() => {
                    pspAudio.playConfirm();
                    const vm = new VsmxVm({
                      play: () => {},
                      openPage: () => {},
                      setAudio: (track) => onSelectAudio(track),
                      setSubtitle: (track) => onSelectSubtitle(track),
                    });
                    vm.execute(createAudioSwitchProgram(t.orderIndex));
                  }}
                  className={`px-2 py-1 text-[11px] rounded border cursor-pointer transition-colors ${
                    t.orderIndex === selectedAudioOrder
                      ? 'border-sky-400 bg-sky-500/25 text-white'
                      : 'border-white/15 bg-white/5 text-zinc-300 hover:bg-white/10'
                  }`}
                >
                  {t.language}
                </button>
              ))}
            </div>
          )}
          <div className="flex items-center justify-between gap-4 pt-1 border-t border-white/10 tabular-nums">
            <span>
              {activeChapter ? activeChapter.title : clip.name} ({activeChapterIndex + 1}/
              {Math.max(1, clip.chapters.length)})
            </span>
            <span>
              {formatTimecode(currentTimeSec)} / {formatTimecode(totalDurationSec)}
            </span>
          </div>
        </div>
      )}

      {/* Intro Skip Pill-Free Action */}
      {isIntroSequence && (
        <button
          type="button"
          onClick={() => {
            pspAudio.playConfirm();
            onClipEnded?.();
          }}
          className="absolute bottom-6 right-6 z-30 px-4 py-2 text-xs font-medium text-white bg-black/75 hover:bg-black border border-white/20 rounded-md transition-colors cursor-pointer"
        >
          Skip Studio Intro
        </button>
      )}

      {/* Floating Triangle OSD Control Bar */}
      {!isIntroSequence && (
        <div
          className={`absolute inset-x-0 bottom-0 z-30 transition-all duration-200 ${
            osdVisible
              ? 'translate-y-0 opacity-100'
              : 'translate-y-4 opacity-0 pointer-events-none'
          }`}
        >
          <div className="bg-gradient-to-t from-black/95 via-black/85 to-transparent pt-10 pb-5 px-4 md:px-8">
            <div className="max-w-5xl mx-auto space-y-3">
              {/* Sub-drawer for Audio or Subtitles */}
              {openDrawer !== 'none' && (
                <div className="rounded-lg bg-zinc-950/95 border border-white/15 p-3 flex flex-wrap items-center gap-2">
                  {openDrawer === 'audio' &&
                    audioTracks.map((t) => (
                      <button
                        key={t.streamIndex}
                        type="button"
                        onClick={() => {
                          pspAudio.playConfirm();
                          const vm = new VsmxVm({
                            play: () => {},
                            openPage: () => {},
                            setAudio: (track) => onSelectAudio(track),
                            setSubtitle: (track) => onSelectSubtitle(track),
                          });
                          vm.execute(createAudioSwitchProgram(t.orderIndex));
                          setOpenDrawer('none');
                        }}
                        className={`px-3 py-1.5 text-xs rounded-md border cursor-pointer ${
                          t.orderIndex === selectedAudioOrder
                            ? 'border-sky-400 bg-sky-500/20 text-white'
                            : 'border-white/10 text-zinc-300 hover:bg-white/10'
                        }`}
                      >
                        {t.label}
                      </button>
                    ))}
                  {openDrawer === 'subtitle' && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          pspAudio.playConfirm();
                          onSelectSubtitle(-1);
                          setOpenDrawer('none');
                        }}
                        className={`px-3 py-1.5 text-xs rounded-md border cursor-pointer ${
                          selectedSubtitleOrder === -1
                            ? 'border-sky-400 bg-sky-500/20 text-white'
                            : 'border-white/10 text-zinc-300 hover:bg-white/10'
                        }`}
                      >
                        Subtitles Off
                      </button>
                      {subtitleTracks.map((s) => (
                        <button
                          key={s.streamIndex}
                          type="button"
                          onClick={() => {
                            pspAudio.playConfirm();
                            onSelectSubtitle(s.orderIndex);
                            setOpenDrawer('none');
                          }}
                          className={`px-3 py-1.5 text-xs rounded-md border cursor-pointer ${
                            s.orderIndex === selectedSubtitleOrder
                              ? 'border-sky-400 bg-sky-500/20 text-white'
                              : 'border-white/10 text-zinc-300 hover:bg-white/10'
                          }`}
                        >
                          {s.label}
                        </button>
                      ))}
                    </>
                  )}
                </div>
              )}

              {/* Chapter-Aware Timeline Scrubber */}
              <div className="flex items-center gap-3 text-xs font-mono text-zinc-300 tabular-nums">
                <span>{formatTimecode(currentTimeSec)}</span>
                <div
                  className="relative flex-1 h-2 bg-white/20 rounded-full cursor-pointer group"
                  onClick={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                    seekToTime(ratio * totalDurationSec);
                  }}
                >
                  <div
                    className="absolute inset-y-0 left-0 bg-sky-400 rounded-full"
                    style={{width: `${progressPct}%`}}
                  />
                  {clip.chapters.map((ch) => {
                    const pct = Math.min(99, (ch.timestampSec / totalDurationSec) * 100);
                    return (
                      <div
                        key={ch.index}
                        title={`${ch.title} (${formatTimecode(ch.timestampSec)})`}
                        className="absolute top-0 bottom-0 w-0.5 bg-white/60"
                        style={{left: `${pct}%`}}
                      />
                    );
                  })}
                </div>
                <span>{formatTimecode(totalDurationSec)}</span>
              </div>

              {/* Translucent Black PSP OSD Button Bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-black/80 backdrop-blur-md border border-white/15 px-3 py-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      pspAudio.playCancel();
                      onReturnToMenu(currentTimeSec);
                    }}
                    className="inline-flex items-center gap-2 px-3 py-2 text-xs font-medium text-zinc-100 hover:bg-white/10 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Menu className="w-4 h-4 text-sky-400" />
                    <span>Top Menu</span>
                  </button>

                  <div className="h-5 w-px bg-white/15 mx-1" />

                  <button
                    type="button"
                    onClick={jumpPrevChapter}
                    title="Previous Chapter (L / [)"
                    className="inline-flex items-center gap-1.5 px-2.5 py-2 text-xs text-zinc-200 hover:bg-white/10 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <PspTriggerBadge label="L" />
                    <span className="hidden sm:inline">Prev</span>
                  </button>

                  <button
                    type="button"
                    onClick={rewindTenSec}
                    title="Rewind 10s"
                    className="p-2 text-zinc-200 hover:bg-white/10 rounded-md transition-colors cursor-pointer"
                  >
                    <Rewind className="w-4 h-4" />
                  </button>

                  <button
                    type="button"
                    onClick={togglePlayPause}
                    title="Play / Pause (Space)"
                    className="p-2 text-zinc-950 bg-white hover:bg-zinc-200 rounded-md transition-colors cursor-pointer"
                  >
                    {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 fill-current" />}
                  </button>

                  <button
                    type="button"
                    onClick={cycleFastForward}
                    title="Fast Forward (F)"
                    className="inline-flex items-center gap-1 px-2.5 py-2 text-xs font-mono text-zinc-200 hover:bg-white/10 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <FastForward className="w-4 h-4" />
                    <span>{speed === 1 ? 'FF' : `${speed}x`}</span>
                  </button>

                  <button
                    type="button"
                    onClick={jumpNextChapter}
                    title="Next Chapter (R / ])"
                    className="inline-flex items-center gap-1.5 px-2.5 py-2 text-xs text-zinc-200 hover:bg-white/10 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <span className="hidden sm:inline">Next</span>
                    <PspTriggerBadge label="R" />
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      setOpenDrawer((prev) => (prev === 'audio' ? 'none' : 'audio'))
                    }
                    className="inline-flex items-center gap-1.5 px-2.5 py-2 text-xs text-zinc-200 hover:bg-white/10 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Volume2 className="w-4 h-4" />
                    <span className="hidden md:inline">Audio</span>
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      setOpenDrawer((prev) => (prev === 'subtitle' ? 'none' : 'subtitle'))
                    }
                    className="inline-flex items-center gap-1.5 px-2.5 py-2 text-xs text-zinc-200 hover:bg-white/10 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Subtitles className="w-4 h-4" />
                    <span className="hidden md:inline">Subtitles</span>
                  </button>

                  <button
                    type="button"
                    onClick={cycleScreenMode}
                    title="Screen Mode (M)"
                    className="inline-flex items-center gap-1.5 px-2.5 py-2 text-xs text-zinc-200 hover:bg-white/10 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Maximize2 className="w-4 h-4" />
                    <span className="hidden sm:inline">{SCREEN_MODE_LABELS[screenMode]}</span>
                  </button>

                  <button
                    type="button"
                    onClick={toggleDisplayHud}
                    title="Display Info HUD (I / Square)"
                    className={`inline-flex items-center gap-1.5 px-2.5 py-2 text-xs rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      showDisplayHud
                        ? 'bg-sky-500/25 text-sky-200'
                        : 'text-zinc-200 hover:bg-white/10'
                    }`}
                  >
                    <Info className="w-4 h-4" />
                    <PspSquareGlyph className="w-3.5 h-3.5" />
                  </button>

                  <button
                    type="button"
                    onClick={toggleTriangleOsd}
                    title="Hide OSD (T / Triangle)"
                    className="inline-flex items-center gap-1 px-2 py-2 text-xs text-zinc-300 hover:bg-white/10 rounded-md transition-colors cursor-pointer"
                  >
                    <PspTriangleGlyph className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
