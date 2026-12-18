import { useReducedMotion } from 'motion/react';

export type OrbProps = {
  className?: string;
  /** [body, edge] — deep base tone and subtle rim highlight tone. */
  colors?: [string, string];
  /** Rendered size. A number is pixels; a string (e.g. "100%") fills the parent. */
  size?: number | string;
  /** Subtle breathing pace (kept for prop compatibility). */
  flow?: number;
  /** Outer rim halo strength, 0–1. 0 draws no halo. */
  glow?: number;
  /** Subtle audio energy modulation, 0–1+. */
  turbulence?: number;
};

/**
 * Clean, calm spherical body for Seraph's voice face.
 *
 * Uses a smooth, deep gradient with a subtle outer rim highlight instead of
 * drifting interior white/gray blobs so the eyes stay unobstructed and crisp
 * across every voice state. Respects `prefers-reduced-motion`.
 */
const Orb = ({
  className,
  colors = ['#5b46e8', '#a78bfa'],
  size = '100%',
  glow = 0.22,
}: OrbProps) => {
  const shouldReduceMotion = useReducedMotion();
  const [body, edge] = colors;
  const resolvedSize = typeof size === 'number' ? `${size}px` : size;
  const clampedGlow = Math.max(0, Math.min(0.25, glow));

  return (
    <div
      className={className}
      data-testid='voice-orb-body'
      style={{
        borderRadius: '50%',
        display: 'block',
        height: resolvedSize,
        overflow: 'visible',
        position: 'relative',
        width: resolvedSize,
      }}
    >
      {/* Subtle outer halo behind the sphere, strictly outside the face plane */}
      {clampedGlow > 0 && (
        <div
          aria-hidden
          style={{
            borderRadius: '50%',
            inset: '-8%',
            opacity: clampedGlow,
            pointerEvents: 'none',
            position: 'absolute',
            border: `1.5px solid ${edge}`,
            boxShadow: `0 0 24px 2px ${body}`,
            zIndex: 0,
            transition: shouldReduceMotion ? 'none' : 'opacity 300ms ease, box-shadow 300ms ease',
          }}
        />
      )}

      {/* Smooth, smudge-free gradient sphere with soft rim depth */}
      <div
        aria-hidden
        style={{
          background: `radial-gradient(circle at 32% 26%, color-mix(in srgb, ${edge} 34%, ${body}) 0%, ${body} 58%, color-mix(in srgb, ${body} 68%, #0f172a) 100%)`,
          border: `1px solid color-mix(in srgb, ${edge} 48%, transparent)`,
          borderRadius: '50%',
          boxShadow: `inset 0 2px 10px color-mix(in srgb, ${edge} 22%, transparent), inset 0 -10px 22px rgba(9, 13, 28, 0.35)`,
          height: '100%',
          position: 'relative',
          width: '100%',
          zIndex: 1,
        }}
      />
    </div>
  );
};

export default Orb;
