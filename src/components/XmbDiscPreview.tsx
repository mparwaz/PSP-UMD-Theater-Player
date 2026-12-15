import {Disc, Film, FileCode2, Play, Volume2, VolumeX, ChevronDown, ChevronUp} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import {formatBytes, formatTimecode, type UmdDiscPackage} from '../types/umd';
import {PspCrossGlyph, PspEjectIcon} from './PspGlyphs';

interface XmbDiscPreviewProps {
  disc: UmdDiscPackage;
  onLaunch: () => void;
  onEject: () => void;
  soundMuted: boolean;
  onToggleMute: () => void;
}

export function XmbDiscPreview({
  disc,
  onLaunch,
  onEject,
  soundMuted,
  onToggleMute,
}: XmbDiscPreviewProps) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [showInspector, setShowInspector] = useState(false);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !disc.snd0AudioUrl) return;
    audio.volume = soundMuted ? 0 : 0.45;
    if (!soundMuted) {
      void audio.play().catch(() => {});
    }
    return () => {
      audio.pause();
    };
  }, [disc.snd0AudioUrl, soundMuted]);

  const featureClip = disc.clips.find((c) => c.role === 'feature') ?? disc.clips[0];
  const totalRuntime = featureClip ? formatTimecode(featureClip.durationSec) : '00:00:00';
  const chapterCount = featureClip?.chapters.length ?? 0;

  return (
    <div className="relative min-h-screen flex flex-col justify-between overflow-hidden">
      {/* Full-bleed PIC1.PNG backdrop */}
      {disc.pic1Url && (
        <img
          src={disc.pic1Url}
          alt={`${disc.sfo.title} backdrop`}
          className="fixed inset-0 w-full h-full object-cover opacity-55"
          referrerPolicy="no-referrer"
        />
      )}
      <div className="fixed inset-0 bg-gradient-to-t from-[#07080B] via-[#07080B]/70 to-[#07080B]/55" />
      <div className="fixed inset-0 bg-gradient-to-r from-[#07080B]/90 via-[#07080B]/50 to-transparent" />

      {disc.snd0AudioUrl && (
        <audio ref={audioRef} src={disc.snd0AudioUrl} loop playsInline />
      )}

      {/* Top Navigation */}
      <header className="relative z-10 flex items-center justify-between gap-8 px-6 py-6 md:px-12 max-w-6xl w-full mx-auto">
        <div className="font-display text-lg font-semibold tracking-tight text-white whitespace-nowrap shrink-0">
          PSP UMD Theater
        </div>
        <div className="flex items-center gap-3 shrink-0">
          {disc.snd0AudioUrl && (
            <button
              type="button"
              onClick={onToggleMute}
              className="inline-flex items-center gap-2 px-3 py-2 text-xs font-medium text-zinc-200 bg-white/10 hover:bg-white/15 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {soundMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              <span>{soundMuted ? 'BGM Off' : 'SND0.AT3'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onEject}
            className="inline-flex items-center gap-2 px-3 py-2 text-xs font-medium text-zinc-200 bg-white/10 hover:bg-white/15 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <PspEjectIcon className="w-4 h-4" />
            <span>Eject ISO</span>
          </button>
        </div>
      </header>

      {/* XMB Disc Center Stage */}
      <main className="relative z-10 flex-1 flex flex-col justify-center px-6 py-8 md:px-12 max-w-6xl w-full mx-auto">
        <div className="flex flex-col md:flex-row items-start md:items-center gap-8 md:gap-12">
          {/* ICON0.PNG / ICON1.PMF Floating Disc Jacket */}
          <div className="relative w-44 h-24 md:w-64 md:h-36 rounded-lg overflow-hidden border border-white/20 bg-zinc-900/90 shadow-2xl shrink-0">
            {disc.icon1VideoUrl ? (
              <video
                src={disc.icon1VideoUrl}
                autoPlay
                loop
                muted
                playsInline
                className="w-full h-full object-cover"
              />
            ) : disc.icon0Url ? (
              <img
                src={disc.icon0Url}
                alt={`${disc.sfo.title} UMD icon`}
                className="w-full h-full object-cover"
                referrerPolicy="no-referrer"
              />
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center gap-2 text-zinc-400">
                <Disc className="w-8 h-8" />
                <span className="text-[11px] font-mono">{disc.sfo.discId}</span>
              </div>
            )}
          </div>

          {/* Title & Unboxed Metadata */}
          <div className="space-y-4 max-w-2xl">
            <div className="flex flex-wrap items-center gap-2.5 text-xs font-mono text-zinc-300">
              <span className="text-sky-400">{disc.sfo.discId}</span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">{formatBytes(disc.file.size)}</span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">{totalRuntime}</span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">{chapterCount} Chapters</span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">{disc.clips.length} MPS Streams</span>
            </div>

            <h1 className="font-display text-3xl md:text-5xl font-semibold tracking-tight text-white text-balance">
              {disc.sfo.title}
            </h1>

            {disc.featureProbe && (
              <div className="text-xs font-mono text-zinc-400 flex flex-wrap items-center gap-2">
                <span>{disc.featureProbe.resolution} {disc.featureProbe.videoCodec}</span>
                <span aria-hidden="true">·</span>
                <span>{disc.featureProbe.audioTracks.length} Audio Track(s)</span>
                <span aria-hidden="true">·</span>
                <span>{disc.featureProbe.subtitleTracks.length} Subtitle Track(s)</span>
                {disc.rcoResult && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>
                      RCO {disc.rcoResult.sprites.length} Sprites
                      {disc.rcoResult.vsmxDetected ? ' + VSMX' : ''}
                    </span>
                  </>
                )}
              </div>
            )}

            <div className="pt-3 flex flex-wrap items-center gap-4">
              <button
                type="button"
                onClick={onLaunch}
                className="inline-flex items-center gap-3 px-6 py-3 text-sm font-semibold text-zinc-950 bg-white hover:bg-zinc-200 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
              >
                <Play className="w-4 h-4 fill-current" />
                <span>Launch UMD Video</span>
                <PspCrossGlyph className="w-4 h-4 text-zinc-700" />
              </button>

              <button
                type="button"
                onClick={() => setShowInspector((prev) => !prev)}
                className="inline-flex items-center gap-2 px-4 py-3 text-xs font-medium text-zinc-200 border border-white/15 bg-white/5 hover:bg-white/10 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <FileCode2 className="w-4 h-4" />
                <span>Disc Structure Inspector</span>
                {showInspector ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
              </button>
            </div>
          </div>
        </div>

        {/* Expandable ISO-9660 & Binary UMD Metadata Inspector */}
        {showInspector && (
          <div className="mt-8 rounded-xl border border-white/15 bg-zinc-950/90 backdrop-blur-md p-6 grid grid-cols-1 lg:grid-cols-2 gap-6 text-xs">
            <div className="space-y-3">
              <div className="font-display text-sm font-semibold text-white flex items-center gap-2">
                <Film className="w-4 h-4 text-sky-400" />
                <span>Classified .MPS Streams ({disc.clips.length})</span>
              </div>
              <div className="divide-y divide-white/10 border border-white/10 rounded-lg overflow-hidden">
                {disc.clips.map((clip) => (
                  <div
                    key={clip.isoPath}
                    className="px-3.5 py-2.5 flex items-center justify-between gap-4 bg-white/[0.02]"
                  >
                    <div className="min-w-0">
                      <div className="font-mono text-zinc-100 truncate">{clip.name}</div>
                      <div className="text-zinc-400 mt-0.5">
                        Role: {clip.role.toUpperCase()} · {clip.chapters.length} chapters
                      </div>
                    </div>
                    <div className="text-right font-mono text-zinc-300 shrink-0 tabular-nums">
                      <div>{formatTimecode(clip.durationSec)}</div>
                      <div className="text-zinc-500">{formatBytes(clip.sizeBytes)}</div>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="space-y-3">
              <div className="font-display text-sm font-semibold text-white">
                ISO-9660 Index & PARAM.SFO ({disc.isoIndex.files.length} files)
              </div>
              <div className="max-h-56 overflow-y-auto divide-y divide-white/10 border border-white/10 rounded-lg">
                {disc.isoIndex.files.slice(0, 40).map((f) => (
                  <div
                    key={`${f.path}-${f.sector}`}
                    className="px-3.5 py-2 flex items-center justify-between gap-3 font-mono"
                  >
                    <span className="text-zinc-200 truncate">{f.path}</span>
                    <span className="text-zinc-400 shrink-0 tabular-nums">
                      @0x{f.offset.toString(16).toUpperCase()} · {formatBytes(f.size)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </main>

      <footer className="relative z-10 px-6 py-5 md:px-12 max-w-6xl w-full mx-auto flex items-center justify-between text-xs text-zinc-400">
        <span>Volume: {disc.isoIndex.volumeLabel}</span>
        <span className="font-mono">
          Press Enter or Cross to boot UMD Video
        </span>
      </footer>
    </div>
  );
}
