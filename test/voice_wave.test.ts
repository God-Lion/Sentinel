import { describe, it, expect } from 'vitest';
import { WaveBuffer, barHeight } from '../src/ui/services/voiceWave.js';

describe('the wave of a voice', () => {
  it('shows the room as flat, speech as most of the height, and never more than the height', () => {
    expect(barHeight(0)).toBe(0);
    expect(barHeight(0.004)).toBe(0);
    expect(barHeight(0.05)).toBeGreaterThan(0.4);
    expect(barHeight(0.2)).toBeGreaterThan(barHeight(0.05));
    expect(barHeight(5)).toBe(1);
    expect(barHeight(-1)).toBe(0);
  });

  it('keeps the loudest level in each bar and lets silent time pass as silence', () => {
    let now = 0;
    const wave = new WaveBuffer(5, 50, () => now);
    // Hundreds of blocks inside one bar's time: only the peak counts
    for (const level of [0.01, 0.2, 0.05]) wave.push(level);
    expect(wave.bars()).toEqual([0, 0, 0, 0, 0]);
    now = 50;
    expect(wave.bars()[4]).toBeCloseTo(barHeight(0.2));
    // Two bars of nothing, then a quiet one
    now = 150;
    wave.push(0.03);
    now = 200;
    const bars = wave.bars();
    expect(bars[0]).toBe(0);
    expect(bars[1]).toBeCloseTo(barHeight(0.2));
    expect(bars.slice(2, 4)).toEqual([0, 0]);
    expect(bars[4]).toBeCloseTo(barHeight(0.03));
  });

  it('forgets a long gap instead of replaying it (a hidden tab), and can be cleared', () => {
    let now = 0;
    const wave = new WaveBuffer(4, 50, () => now);
    wave.push(0.3);
    now = 50;
    expect(Math.max(...wave.bars())).toBeGreaterThan(0.5);
    now = 100_000;
    expect(wave.bars()).toEqual([0, 0, 0, 0]);
    wave.push(0.3);
    now += 50;
    wave.reset();
    expect(wave.bars()).toEqual([0, 0, 0, 0]);
  });

  it('ignores a level that is not a number', () => {
    let now = 0;
    const wave = new WaveBuffer(3, 50, () => now);
    wave.push(Number.NaN);
    wave.push(Number.POSITIVE_INFINITY);
    now = 50;
    // Infinity is a number that is not finite: both are dropped
    expect(wave.bars()).toEqual([0, 0, 0]);
  });

  it('says how loud it is right now', () => {
    const now = 0;
    const wave = new WaveBuffer(3, 50, () => now);
    expect(wave.current).toBe(0);
    wave.push(0.1);
    expect(wave.current).toBeCloseTo(barHeight(0.1));
  });
});
