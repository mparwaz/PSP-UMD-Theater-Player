import {useEffect} from 'react';
import {pspAudio} from '../utils/pspAudio';

interface PspBootSplashProps {
  discTitle: string;
  discId: string;
  onComplete: () => void;
}

export function PspBootSplash({discTitle, discId, onComplete}: PspBootSplashProps) {
  useEffect(() => {
    pspAudio.playBootChime();
    const timer = window.setTimeout(() => {
      onComplete();
    }, 2300);
    return () => window.clearTimeout(timer);
  }, [onComplete]);

  return (
    <div className="fixed inset-0 z-50 bg-white text-zinc-950 flex flex-col items-center justify-center p-8 select-none">
      <div className="max-w-lg w-full text-center space-y-6 animate-[fadeIn_400ms_ease-out]">
        <div className="flex items-center justify-center gap-4">
          <div className="font-display text-5xl md:text-6xl font-bold tracking-[0.22em] text-zinc-900">
            PSP
          </div>
          <span className="text-xs font-mono font-semibold text-zinc-500 self-start mt-2">
            TM
          </span>
        </div>

        <div className="h-px w-48 mx-auto bg-zinc-200" />

        <div className="space-y-1.5">
          <div className="font-display text-sm tracking-[0.35em] font-semibold text-zinc-700">
            UMD™ VIDEO
          </div>
          <div className="text-xs font-mono text-zinc-500">
            {discTitle} · {discId}
          </div>
        </div>
      </div>

      <button
        type="button"
        onClick={onComplete}
        className="fixed bottom-8 right-8 px-4 py-2 text-xs font-medium text-zinc-600 hover:text-zinc-900 border border-zinc-300 rounded-md transition-colors cursor-pointer"
      >
        Skip Intro
      </button>
    </div>
  );
}
