/**
 * Small deterministic statistics helpers shared by Laya baseline, shadow metrics and adapters.
 * No external dependencies; empty inputs return `null`/count 0 rather than fabricated numbers.
 */

export interface LatencySummary {
  count: number;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
  meanMs: number | null;
}

/** Nearest-rank percentile on an ascending-sorted array. Returns `null` for empty input. */
export function percentile(sortedAscending: readonly number[], p: number): number | null {
  if (sortedAscending.length === 0) return null;
  const clamped = Math.min(100, Math.max(0, p));
  const index = Math.min(sortedAscending.length - 1, Math.max(0, Math.ceil((clamped / 100) * sortedAscending.length) - 1));
  return sortedAscending[index]!;
}

export function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

export function summarizeLatencies(values: readonly number[]): LatencySummary {
  const clean = values.filter((value) => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  if (clean.length === 0) {
    return { count: 0, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null, meanMs: null };
  }
  const sum = clean.reduce((acc, value) => acc + value, 0);
  return {
    count: clean.length,
    p50Ms: roundMs(percentile(clean, 50)!),
    p95Ms: roundMs(percentile(clean, 95)!),
    p99Ms: roundMs(percentile(clean, 99)!),
    maxMs: roundMs(clean[clean.length - 1]!),
    meanMs: roundMs(sum / clean.length),
  };
}

export interface CalibrationSample {
  /** Confidence in the predicted/selected decision, clamped to [0, 1]. */
  confidence: number;
  correct: boolean;
}

export interface CalibrationResult {
  ece: number | null;
  bins: number;
  samples: number;
}

/** Expected Calibration Error over equal-width confidence bins. `null` when there are no samples. */
export function computeExpectedCalibrationError(samples: readonly CalibrationSample[], bins = 10): CalibrationResult {
  const valid = samples.filter((sample) => Number.isFinite(sample.confidence));
  const binCount = Math.max(1, Math.floor(bins));
  if (valid.length === 0) return { ece: null, bins: binCount, samples: 0 };

  const sums = Array.from({ length: binCount }, () => ({ count: 0, confidence: 0, correct: 0 }));
  for (const sample of valid) {
    const confidence = Math.min(1, Math.max(0, sample.confidence));
    const index = Math.min(binCount - 1, Math.floor(confidence * binCount));
    const bin = sums[index]!;
    bin.count += 1;
    bin.confidence += confidence;
    bin.correct += sample.correct ? 1 : 0;
  }

  let ece = 0;
  for (const bin of sums) {
    if (bin.count === 0) continue;
    const avgConfidence = bin.confidence / bin.count;
    const accuracy = bin.correct / bin.count;
    ece += (bin.count / valid.length) * Math.abs(accuracy - avgConfidence);
  }
  return { ece: Math.round(ece * 10_000) / 10_000, bins: binCount, samples: valid.length };
}

export interface BinaryLabelSample {
  predicted: string | number;
  label: string | number;
}

export interface BinaryErrorRates {
  positiveValues: string[];
  truePositives: number;
  falsePositives: number;
  trueNegatives: number;
  falseNegatives: number;
  falsePositiveRate: number | null;
  falseNegativeRate: number | null;
  accuracy: number | null;
  samples: number;
}

/**
 * One-vs-rest false positive / negative rates for a configured positive class set.
 * Rates are `null` when their denominator is zero (never guessed).
 */
export function computeBinaryErrorRates(
  samples: readonly BinaryLabelSample[],
  positiveValues: readonly (string | number)[]
): BinaryErrorRates {
  const positives = new Set(positiveValues.map(String));
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  for (const sample of samples) {
    const predictedPositive = positives.has(String(sample.predicted));
    const actualPositive = positives.has(String(sample.label));
    if (predictedPositive && actualPositive) tp += 1;
    else if (predictedPositive && !actualPositive) fp += 1;
    else if (!predictedPositive && actualPositive) fn += 1;
    else tn += 1;
  }
  const total = tp + fp + tn + fn;
  const round = (value: number) => Math.round(value * 10_000) / 10_000;
  return {
    positiveValues: [...positives].sort(),
    truePositives: tp,
    falsePositives: fp,
    trueNegatives: tn,
    falseNegatives: fn,
    falsePositiveRate: fp + tn > 0 ? round(fp / (fp + tn)) : null,
    falseNegativeRate: fn + tp > 0 ? round(fn / (fn + tp)) : null,
    accuracy: total > 0 ? round((tp + tn) / total) : null,
    samples: total,
  };
}
