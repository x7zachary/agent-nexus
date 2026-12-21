import React from 'react';

export type OrbMood = 'waiting' | 'review' | 'running' | 'idle';

const MOOD_COLORS: Record<OrbMood, { primary: string; secondary: string }> = {
  waiting: { primary: '#F59E0B', secondary: '#FBBF24' },
  review: { primary: '#10B981', secondary: '#34D399' },
  running: { primary: '#38BDF8', secondary: '#5EEAD4' },
  idle: { primary: '#64748B', secondary: '#94A3B8' },
};

export const NeuralOrb: React.FC<{ mood: OrbMood; size?: number; paused?: boolean }> = ({
  mood,
  size = 24,
  paused = false,
}) => {
  const palette = MOOD_COLORS[mood];
  const isActive = mood !== 'idle' && !paused;
  const ringClass = isActive
    ? mood === 'waiting'
      ? 'orb-ring-spin-fast'
      : 'orb-ring-spin'
    : undefined;
  const coreClass =
    isActive && (mood === 'waiting' || mood === 'review') ? 'orb-core-pulse' : undefined;
  const coreOpacity = mood === 'idle' ? 0.55 : 0.92;

  return (
    <div
      className="relative inline-flex items-center justify-center shrink-0"
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none">
        <circle
          cx="16"
          cy="16"
          r="12.5"
          stroke={palette.primary}
          strokeOpacity={0.28}
          strokeWidth="1.75"
        />
        <circle
          cx="16"
          cy="16"
          r="12.5"
          stroke={palette.secondary}
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray="24 56"
          className={ringClass}
        />
        <circle
          cx="16"
          cy="16"
          r="5.2"
          fill={palette.primary}
          fillOpacity={coreOpacity}
          className={coreClass}
        />
      </svg>
    </div>
  );
};
