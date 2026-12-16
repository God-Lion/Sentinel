import React, { useEffect, useRef } from 'react';
import { useTheme } from '@mui/material';
import type { WaveBuffer } from '../services/voiceWave.js';

interface Props {
  buffer: WaveBuffer;
  /** A person is speaking: the wave moves with the voice. Otherwise it rests as a thin line. */
  speaking: boolean;
  width?: number;
  height?: number;
}

/** How much of its height the resting wave keeps, so there is always a line to see. */
const REST = 0.08;

/**
 * The wave of the microphone while a person speaks: bars mirrored around a centre line, newest on the right. Drawn on a canvas from
 * the shared level buffer on every animation frame, so a microphone that reports hundreds of levels a second does not re-render the page.
 */
export const VoiceWave: React.FC<Props> = ({ buffer, speaking, width = 132, height = 32 }) => {
  const canvas = useRef<HTMLCanvasElement>(null);
  const theme = useTheme();
  const active = useRef(speaking);
  active.current = speaking;
  // Eases between resting and speaking, so the wave rises and settles instead of snapping
  const amount = useRef(speaking ? 1 : 0);
  const colors = useRef({ speaking: theme.palette.success.main, resting: theme.palette.text.disabled });
  colors.current = { speaking: theme.palette.success.main, resting: theme.palette.text.disabled };

  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext('2d');
    if (!element || !context) return;
    const ratio = window.devicePixelRatio || 1;
    element.width = Math.round(width * ratio);
    element.height = Math.round(height * ratio);
    context.scale(ratio, ratio);

    let frame = 0;
    const draw = () => {
      amount.current += ((active.current ? 1 : 0) - amount.current) * 0.2;
      const bars = buffer.bars();
      const gap = 2;
      const barWidth = Math.max(1.5, (width - gap * (bars.length - 1)) / bars.length);
      const middle = height / 2;
      context.clearRect(0, 0, width, height);
      context.globalAlpha = 0.35 + 0.65 * amount.current;
      context.fillStyle = active.current || amount.current > 0.5 ? colors.current.speaking : colors.current.resting;
      bars.forEach((value, index) => {
        const shown = REST + (1 - REST) * value * amount.current;
        const half = Math.max(1, (shown * height) / 2);
        const x = index * (barWidth + gap);
        context.beginPath();
        context.roundRect(x, middle - half, barWidth, half * 2, Math.min(barWidth / 2, half));
        context.fill();
      });
      frame = window.requestAnimationFrame(draw);
    };
    frame = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(frame);
  }, [buffer, width, height]);

  return <canvas ref={canvas} aria-hidden='true' style={{ width, height, display: 'block' }} data-testid='voice-wave' data-speaking={speaking} />;
};
