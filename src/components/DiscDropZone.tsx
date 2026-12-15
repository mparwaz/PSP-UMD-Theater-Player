import {Disc, FolderOpen, HardDrive, Loader2} from 'lucide-react';
import {useRef, useState, type DragEvent} from 'react';
import {getSharedMemoryDiagnostics} from '../utils/sharedBuffer';
import {PspCircleGlyph, PspCrossGlyph, PspSquareGlyph, PspTriangleGlyph} from './PspGlyphs';

export interface LoadingProgress {
  step: string;
  detail: string;
  percent: number;
}

interface DiscDropZoneProps {
  onSelectIsoFile: (file: File) => void;
  loading: LoadingProgress | null;
  error: string | null;
  connectedGamepadName: string | null;
}

export function DiscDropZone({
  onSelectIsoFile,
  loading,
  error,
  connectedGamepadName,
}: DiscDropZoneProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);

  const handleFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const file = files[0];
    onSelectIsoFile(file);
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    handleFiles(e.dataTransfer.files);
  };

  const sharedDiagnostics = getSharedMemoryDiagnostics();
  const sharedArrayBufferOk = sharedDiagnostics.sharedArrayBufferAvailable;

  return (
    <div className="relative z-10 min-h-screen flex flex-col justify-between px-6 py-8 md:px-12 lg:px-16 max-w-6xl mx-auto">
      {/* Top Bar */}
      <header className="flex items-center justify-between gap-8 border-b border-white/10 pb-5">
        <div className="font-display text-lg font-semibold tracking-tight text-white whitespace-nowrap shrink-0">
          PSP UMD Theater
        </div>
        <div className="hidden md:flex items-center gap-6 text-xs text-zinc-400">
          <span>Zero-RAM ISO-9660 Streaming</span>
          <span aria-hidden="true">·</span>
          <span>RCO / VSMX Menu Engine</span>
          <span aria-hidden="true">·</span>
          <span>Local WebAssembly Playback</span>
        </div>
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          disabled={Boolean(loading)}
          className="px-4 py-2 text-xs font-medium text-zinc-950 bg-white rounded-md hover:bg-zinc-200 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
        >
          Insert UMD ISO
        </button>
      </header>

      {/* Main Hero Drop Zone */}
      <main className="my-auto py-12 grid grid-cols-1 lg:grid-cols-12 gap-10 items-stretch">
        <div className="lg:col-span-5 flex flex-col justify-center space-y-6">
          <div className="text-xs font-mono text-sky-400 tracking-wide">
            UMD™ VIDEO ARCHIVAL PLAYER
          </div>
          <h1 className="font-display text-4xl md:text-5xl font-semibold tracking-tight text-white leading-[1.08] text-balance">
            Play authentic PSP UMD Video discs directly in the browser.
          </h1>
          <p className="text-sm md:text-base text-zinc-400 leading-relaxed max-w-md">
            Drop any 1 GB–1.8 GB UMD Video <code className="font-mono text-zinc-200">.iso</code> image.
            Sector-level slicing reads only headers and active streams directly from disk without loading the disc into RAM.
          </p>

          <div className="pt-2 space-y-2.5 text-xs text-zinc-400 border-t border-white/10">
            <div className="flex items-center justify-between gap-4">
              <span>Cross-Origin Isolation</span>
              <span className="font-mono text-zinc-200 tabular-nums">
                {sharedArrayBufferOk ? sharedDiagnostics.modeLabel : 'Standard Memory Mode'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-4">
              <span>Disc Pipeline</span>
              <span className="font-mono text-zinc-200">
                PARAM.SFO · PLAYLIST.UMD · .CLP · .RCO
              </span>
            </div>
            {connectedGamepadName && (
              <div className="flex items-center justify-between gap-4">
                <span>Controller</span>
                <span className="font-mono text-sky-300 truncate max-w-[240px]">
                  {connectedGamepadName}
                </span>
              </div>
            )}
          </div>
        </div>

        <div className="lg:col-span-7 flex">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={onDrop}
            onClick={() => !loading && inputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if ((e.key === 'Enter' || e.key === ' ') && !loading) {
                e.preventDefault();
                inputRef.current?.click();
              }
            }}
            aria-label="Select or drop a PSP UMD Video ISO image"
            className={`w-full min-h-[340px] rounded-xl border transition-all duration-200 flex flex-col items-center justify-center p-8 text-center cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
              isDragging
                ? 'border-sky-400 bg-sky-500/10'
                : 'border-white/15 bg-white/[0.03] hover:bg-white/[0.05] hover:border-white/25'
            }`}
          >
            <input
              ref={inputRef}
              type="file"
              accept=".iso,application/x-iso9660-image"
              className="hidden"
              onChange={(e) => handleFiles(e.target.files)}
            />

            {loading ? (
              <div className="w-full max-w-md space-y-5">
                <Loader2 className="w-10 h-10 text-sky-400 animate-spin mx-auto" />
                <div className="space-y-1.5">
                  <div className="font-display text-lg font-medium text-white">
                    {loading.step}
                  </div>
                  <div className="text-xs font-mono text-zinc-400">
                    {loading.detail}
                  </div>
                </div>
                <div className="w-full h-1.5 bg-white/10 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-sky-400 transition-all duration-300"
                    style={{width: `${loading.percent}%`}}
                  />
                </div>
                <div className="text-xs font-mono text-zinc-500 tabular-nums">
                  {loading.percent}%
                </div>
              </div>
            ) : (
              <div className="space-y-5 max-w-md">
                <div className="w-16 h-16 mx-auto rounded-full border border-white/15 bg-white/[0.04] flex items-center justify-center">
                  <Disc className="w-8 h-8 text-zinc-200" />
                </div>
                <div className="space-y-2">
                  <div className="font-display text-xl font-medium text-white">
                    Drop UMD Video ISO here
                  </div>
                  <p className="text-sm text-zinc-400">
                    Or click to browse your local filesystem for a PSP UMD Movie disc image
                  </p>
                </div>
                <div className="pt-2 flex items-center justify-center gap-3">
                  <span className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-sky-500 hover:bg-sky-400 rounded-md transition-colors whitespace-nowrap">
                    <FolderOpen className="w-4 h-4" />
                    Choose .ISO File
                  </span>
                </div>
                <div className="pt-3 flex items-center justify-center gap-2 text-xs text-zinc-500">
                  <HardDrive className="w-3.5 h-3.5" />
                  <span>Files stay on your device · Mounted via WORKERFS</span>
                </div>
              </div>
            )}

            {error && (
              <div className="mt-6 w-full max-w-md px-4 py-3 rounded-lg border border-rose-500/40 bg-rose-950/40 text-xs text-rose-200 text-left">
                {error}
              </div>
            )}
          </div>
        </div>
      </main>

      {/* Footer Control Legend */}
      <footer className="border-t border-white/10 pt-5 flex flex-wrap items-center justify-between gap-4 text-xs text-zinc-400">
        <div className="flex flex-wrap items-center gap-5">
          <span className="inline-flex items-center gap-1.5">
            <PspCrossGlyph className="w-4 h-4" />
            <span>Select / Enter</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <PspCircleGlyph className="w-4 h-4" />
            <span>Back / Esc</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <PspTriangleGlyph className="w-4 h-4" />
            <span>OSD Menu / T</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <PspSquareGlyph className="w-4 h-4" />
            <span>Display Info / I</span>
          </span>
        </div>
        <div className="font-mono text-zinc-500">
          480×272 UMD Video Theater · FFmpeg WASM
        </div>
      </footer>
    </div>
  );
}
