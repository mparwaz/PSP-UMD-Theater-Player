export function PspTriangleGlyph({className = 'w-4 h-4'}: {className?: string}) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="10.5" stroke="currentColor" strokeOpacity="0.3" strokeWidth="1.2" />
      <path d="M12 6.8L17.2 16H6.8L12 6.8Z" stroke="#34D399" strokeWidth="1.8" strokeLinejoin="round" />
    </svg>
  );
}

export function PspCircleGlyph({className = 'w-4 h-4'}: {className?: string}) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="10.5" stroke="currentColor" strokeOpacity="0.3" strokeWidth="1.2" />
      <circle cx="12" cy="12" r="4.8" stroke="#FB7185" strokeWidth="1.8" />
    </svg>
  );
}

export function PspCrossGlyph({className = 'w-4 h-4'}: {className?: string}) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="10.5" stroke="currentColor" strokeOpacity="0.3" strokeWidth="1.2" />
      <path d="M8.5 8.5L15.5 15.5M15.5 8.5L8.5 15.5" stroke="#60A5FA" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

export function PspSquareGlyph({className = 'w-4 h-4'}: {className?: string}) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="10.5" stroke="currentColor" strokeOpacity="0.3" strokeWidth="1.2" />
      <rect x="7.8" y="7.8" width="8.4" height="8.4" rx="0.8" stroke="#F472B6" strokeWidth="1.8" />
    </svg>
  );
}

export function PspTriggerBadge({label}: {label: 'L' | 'R'}) {
  return (
    <span className="inline-flex items-center justify-center h-5 px-2 text-[11px] font-mono font-semibold tracking-wider text-zinc-200 border border-white/25 rounded-sm bg-white/5">
      {label}
    </span>
  );
}

export function PspEjectIcon({className = 'w-4 h-4'}: {className?: string}) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path d="M5 14L12 5L19 14H5Z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
      <path d="M5 18.5H19" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

export function XmbWaveBackdrop() {
  return (
    <div className="pointer-events-none fixed inset-0 overflow-hidden" aria-hidden="true">
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top_left,_rgba(30,58,138,0.28),_transparent_55%),radial-gradient(ellipse_at_bottom_right,_rgba(15,23,42,0.85),_#07080B_70%)]" />
      <svg
        className="xmb-ribbon absolute -left-1/4 top-1/4 w-[150%] h-[60%] opacity-35"
        viewBox="0 0 1440 420"
        fill="none"
        preserveAspectRatio="none"
      >
        <defs>
          <linearGradient id="xmbWave1" x1="0" y1="0" x2="1440" y2="0" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#38BDF8" stopOpacity="0" />
            <stop offset="35%" stopColor="#38BDF8" stopOpacity="0.22" />
            <stop offset="65%" stopColor="#818CF8" stopOpacity="0.18" />
            <stop offset="100%" stopColor="#38BDF8" stopOpacity="0" />
          </linearGradient>
          <linearGradient id="xmbWave2" x1="0" y1="0" x2="1440" y2="0" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#E2E8F0" stopOpacity="0" />
            <stop offset="50%" stopColor="#E2E8F0" stopOpacity="0.14" />
            <stop offset="100%" stopColor="#E2E8F0" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path
          d="M0 190 C 320 90, 620 290, 960 180 C 1200 105, 1340 160, 1440 140 L 1440 240 C 1300 265, 1140 215, 920 270 C 590 355, 310 175, 0 270 Z"
          fill="url(#xmbWave1)"
        />
        <path
          d="M0 240 C 360 320, 740 120, 1080 230 C 1260 288, 1380 230, 1440 210"
          stroke="url(#xmbWave2)"
          strokeWidth="1.5"
        />
      </svg>
    </div>
  );
}
