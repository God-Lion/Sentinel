/**
 * CPU Load Monitoring & Exploration Heuristics for Cognitive Routing.
 */
import os from 'node:os';
import { getHardwareProfile } from '../config/hardware.js';

const env = (k: string): string | undefined =>
  (typeof process !== 'undefined' ? process.env?.[k] : undefined) || undefined;

export function cpuLoadThreshold(): number {
  const raw = Number(env('ROUTER_CPU_LOAD_THRESHOLD'));
  return Number.isFinite(raw) && raw > 0 ? raw : getHardwareProfile().cpuLoadThreshold;
}

export function cpuSampleIntervalMs(): number {
  const raw = Number(env('ROUTER_CPU_SAMPLE_INTERVAL_MS'));
  return Number.isFinite(raw) && raw > 0 ? raw : 2000;
}

export function learningEnabled(): boolean {
  return !/^(0|off|false|no)$/i.test(env('ROUTER_LEARNING_ENABLED')?.trim() ?? '');
}

export function learningMinSamples(): number {
  const raw = Number(env('ROUTER_LEARNING_MIN_SAMPLES'));
  return Number.isFinite(raw) && raw > 0 ? raw : 4;
}

export function learningSuccessFloor(): number {
  const raw = Number(env('ROUTER_LEARNING_SUCCESS_FLOOR'));
  return Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : 0.6;
}

export function explorationRate(): number {
  const raw = Number(env('ROUTER_LEARNING_EXPLORATION_RATE'));
  return Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : 0.05;
}

let forcedExplorationRoll: number | null = null;

export function explorationRoll(): number {
  return forcedExplorationRoll ?? Math.random();
}

export function setExplorationRollForTesting(value: number | null): void {
  forcedExplorationRoll = value;
}

let lastCpuTicks: { idle: number; total: number } | null = null;
let cachedCpuLoad = 0;
let cpuSampleTimer: NodeJS.Timeout | null = null;
let forcedCpuLoad: number | null = null;

function sampleCpuOnce(): void {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  if (lastCpuTicks) {
    const idleDelta = idle - lastCpuTicks.idle;
    const totalDelta = total - lastCpuTicks.total;
    if (totalDelta > 0) cachedCpuLoad = 1 - idleDelta / totalDelta;
  }
  lastCpuTicks = { idle, total };
}

export function currentCpuLoad(): number {
  if (forcedCpuLoad !== null) return forcedCpuLoad;
  if (!cpuSampleTimer) {
    sampleCpuOnce();
    cpuSampleTimer = setInterval(sampleCpuOnce, cpuSampleIntervalMs());
    cpuSampleTimer.unref?.();
  }
  return cachedCpuLoad;
}

export function setCpuLoadForTesting(value: number | null): void {
  forcedCpuLoad = value;
}

export function resetCpuMonitorForTesting(): void {
  if (cpuSampleTimer) clearInterval(cpuSampleTimer);
  cpuSampleTimer = null;
  lastCpuTicks = null;
  cachedCpuLoad = 0;
  forcedCpuLoad = null;
}
