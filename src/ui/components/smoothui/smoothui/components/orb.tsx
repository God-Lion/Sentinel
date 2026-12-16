import { useEffect, useRef } from 'react';
import { useReducedMotion } from 'motion/react';

export type OrbProps = {
  className?: string;
  /** [body, edge] — the sphere is a radial gradient between the two. */
  colors?: [string, string];
  /** Rendered size. A number is pixels; a string (e.g. "100%") fills the parent. */
  size?: number | string;
  /** How fast the interior blobs drift, 0–1+. */
  flow?: number;
  /** Outer bloom strength, 0–1. 0 draws no halo. */
  glow?: number;
  /** How far the blobs wander from their resting spot, 0–1+. */
  turbulence?: number;
};

type Blob = {
  /** Resting position, −1..1 within the sphere. */
  x: number;
  y: number;
  radius: number;
  /** Phase offsets so blobs don't move in lockstep. */
  phaseX: number;
  phaseY: number;
  freqX: number;
  freqY: number;
};

/**
 * A fully transparent version of any CSS color, for a gradient's outer stop. `${color}00` only works for 6-digit
 * hex; `color` can be `oklch(...)` here (the default palette, and whatever a caller passes in), and appending "00"
 * to that is not a color the Canvas 2D context can parse — it throws inside the draw loop and, since the throw
 * lands before the loop reschedules itself, freezes the orb on its very first frame.
 */
const transparent = (color: string): string => `color-mix(in oklab, ${color} 0%, transparent)`;

/** Four blobs is enough for the interior to read as marbled rather than a flat fill. */
const BLOBS: Blob[] = [
  { x: -0.22, y: -0.28, radius: 0.62, phaseX: 0, phaseY: 1.3, freqX: 0.7, freqY: 0.9 },
  { x: 0.3, y: 0.18, radius: 0.5, phaseX: 2.1, phaseY: 0.4, freqX: 0.55, freqY: 0.8 },
  { x: -0.12, y: 0.32, radius: 0.45, phaseX: 3.4, phaseY: 2.6, freqX: 0.9, freqY: 0.6 },
  { x: 0.18, y: -0.3, radius: 0.4, phaseX: 1.1, phaseY: 4.2, freqX: 0.65, freqY: 0.75 },
];

/**
 * A marbled, flowing sphere — the shared "body" material behind every
 * SmoothUI AI component.
 *
 * This is a Canvas 2D stand-in: the original is a WebGL fragment shader that
 * isn't part of this project's dependencies. Layered radial-gradient blobs
 * drifting on sine paths read as the same "something alive moving inside
 * glass" effect without a shader pipeline, and — unlike WebGL — never go
 * blank when the browser reclaims a context.
 */
const Orb = ({ className, colors = ['oklch(72% 0.21 322)', 'oklch(97% 0.02 322)'], size = '100%', flow = 0.6, glow = 0.3, turbulence = 0.4 }: OrbProps) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const shouldReduceMotion = useReducedMotion();
  // Latest prop values, read inside the animation loop without restarting it.
  const live = useRef({ colors, flow, turbulence });
  live.current = { colors, flow, turbulence };

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext('2d');
    if (!canvas || !context) {
      return;
    }

    let frame = 0;
    let box = { width: 0, height: 0 };

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      box = { width: rect.width, height: rect.height };
      canvas.width = Math.max(1, Math.round(rect.width * ratio));
      canvas.height = Math.max(1, Math.round(rect.height * ratio));
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);

    const draw = (time: number) => {
      const { colors: liveColors, flow: liveFlow, turbulence: liveTurbulence } = live.current;
      const [body, edge] = liveColors;
      const { width, height } = box;
      const radius = Math.min(width, height) / 2;
      const cx = width / 2;
      const cy = height / 2;
      const t = shouldReduceMotion ? 0 : (time / 1000) * liveFlow;

      context.clearRect(0, 0, width, height);
      context.save();
      context.beginPath();
      context.arc(cx, cy, radius, 0, Math.PI * 2);
      context.clip();

      // Base fill so gaps between blobs still read as "body", not background.
      context.fillStyle = body;
      context.fillRect(0, 0, width, height);

      for (const blob of BLOBS) {
        const wanderX = Math.sin(t * blob.freqX + blob.phaseX) * liveTurbulence * 0.5;
        const wanderY = Math.cos(t * blob.freqY + blob.phaseY) * liveTurbulence * 0.5;
        const bx = cx + (blob.x + wanderX) * radius;
        const by = cy + (blob.y + wanderY) * radius;
        const br = blob.radius * radius;

        const gradient = context.createRadialGradient(bx, by, 0, bx, by, br);
        gradient.addColorStop(0, edge);
        gradient.addColorStop(1, transparent(edge));
        context.fillStyle = gradient;
        context.beginPath();
        context.arc(bx, by, br, 0, Math.PI * 2);
        context.fill();
      }
      context.restore();

      frame = window.requestAnimationFrame(draw);
    };
    frame = window.requestAnimationFrame(draw);

    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [shouldReduceMotion]);

  const resolvedSize = typeof size === 'number' ? `${size}px` : size;

  return (
    <div
      className={className}
      style={{
        borderRadius: '50%',
        display: 'block',
        height: resolvedSize,
        overflow: 'visible',
        position: 'relative',
        width: resolvedSize,
      }}
    >
      {glow > 0 && (
        <div
          aria-hidden
          style={{
            background: colors[0],
            borderRadius: '50%',
            filter: `blur(${18 * glow}px)`,
            inset: `-${30 * glow}%`,
            opacity: glow,
            position: 'absolute',
          }}
        />
      )}
      <canvas ref={canvasRef} style={{ borderRadius: '50%', display: 'block', height: '100%', position: 'relative', width: '100%' }} />
    </div>
  );
};

export default Orb;
