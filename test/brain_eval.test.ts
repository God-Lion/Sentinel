import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  classifyByRules,
  classifyOperationalDomain,
} from '../src/core/channels/intent_classifier.js';
import { classifyReflex } from '../src/core/channels/reflex.js';
import { calculateEntropyScore } from '../src/core/config/bascule.js';
import { sensoryResponder } from '../src/core/channels/sensory_responder.js';
import { selectLobesForQuery, type Lobe } from '../src/core/memory/hippocampus.js';
import { decideTier } from '../src/core/cognition/index.js';

interface BrainEvalItem {
  id: string;
  text: string;
  expectedIntent?: string;
  expectedCommand?: string;
  expectedDomain?: string;
  expectedProfile?: string;
  expectedTier?: 'reflex' | 'standard' | 'frontier';
  expectedLobes?: Lobe[];
  shouldEscalate?: boolean;
  isPreference?: boolean;
  expectedEntropyRange?: [number, number];
}

describe('Brain Evaluation Suite (Phase 0 & Phase A Baseline)', () => {
  const jsonlPath = path.resolve(__dirname, 'fixtures', 'brain_eval.jsonl');
  const items: BrainEvalItem[] = fs
    .readFileSync(jsonlPath, 'utf-8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));

  it('evaluates rule-based & reflex intent routing', () => {
    let ruleHits = 0;
    const testable = items.filter((i) => i.expectedIntent && ['command', 'chat', 'convert_to_task'].includes(i.expectedIntent));

    for (const item of testable) {
      const byRule = classifyByRules(item.text) ?? classifyReflex(item.text);
      if (byRule) {
        ruleHits++;
        if (item.expectedIntent === 'command') {
          expect(byRule.intent).toBe('command');
          if (item.expectedCommand) {
            expect(byRule.command).toBe(item.expectedCommand);
          }
        } else if (item.expectedIntent === 'chat') {
          expect(byRule.intent).toBe('chat');
        }
      }
    }

    // High coverage of deterministic reflex and read-only commands without invoking SLM
    expect(ruleHits / testable.length).toBeGreaterThanOrEqual(0.65);
  });

  it('evaluates operational domain & thalamic profile routing for initiatives', () => {
    const domainItems = items.filter((i) => i.expectedDomain);
    expect(domainItems.length).toBeGreaterThanOrEqual(10);
    for (const item of domainItems) {
      const result = classifyOperationalDomain(item.text);
      expect(result.domain).toBe(item.expectedDomain);
      expect(result.targetProfile).toBe(item.expectedProfile);
    }
  });

  it('evaluates entropy score boundaries accurately', () => {
    const entropyItems = items.filter((i) => i.expectedEntropyRange);
    expect(entropyItems.length).toBeGreaterThanOrEqual(8);
    for (const item of entropyItems) {
      const score = calculateEntropyScore(item.text);
      const [min, max] = item.expectedEntropyRange!;
      expect(score).toBeGreaterThanOrEqual(min);
      expect(score).toBeLessThanOrEqual(max);
    }
  });

  it('evaluates preference detection vs questions', () => {
    const prefItems = items.filter((i) => i.isPreference !== undefined);
    expect(prefItems.length).toBeGreaterThanOrEqual(10);
    for (const item of prefItems) {
      const detected = sensoryResponder.recordPreferenceIfDetected(item.text);
      expect(detected).toBe(item.isPreference);
    }
  });

  it('evaluates memory lobe selection heuristics', () => {
    const lobeItems = items.filter((i) => i.expectedLobes && i.expectedLobes.length > 0);
    expect(lobeItems.length).toBeGreaterThanOrEqual(25);
    for (const item of lobeItems) {
      const selected = selectLobesForQuery(item.text);
      expect(selected).toEqual(item.expectedLobes);
    }
  });

  it('evaluates escalation directive detection precision', () => {
    const escalateItems = items.filter((i) => i.shouldEscalate !== undefined);
    expect(escalateItems.length).toBeGreaterThanOrEqual(6);
    for (const item of escalateItems) {
      const isEscalate =
        /(?:^|\n)\s*(?:\[(?:escalate_to_frontier|escalate)(?::\s*[^\]]*)?\]|escalate_to_frontier\b)/i.test(item.text) ||
        /\bescalate_to_frontier\s*\(/i.test(item.text);
      expect(isEscalate).toBe(item.shouldEscalate);
    }
  });

  it('evaluates cognitive tier routing decisions when frontier is available', () => {
    const originalGemini = process.env.GEMINI_API_KEY;
    try {
      process.env.GEMINI_API_KEY = 'test-gemini-key';
      const tierItems = items.filter((i) => i.expectedTier);
      expect(tierItems.length).toBeGreaterThanOrEqual(25);
      for (const item of tierItems) {
        const decision = decideTier({ text: item.text, title: item.text });
        if (item.expectedTier === 'frontier') {
          expect(decision.synapticTier).toBe('frontier');
        } else {
          expect(decision.synapticTier).not.toBe('frontier');
        }
      }
    } finally {
      process.env.GEMINI_API_KEY = originalGemini;
    }
  });

  it('safely demotes to local reflex tier when frontier keys are unconfigured', () => {
    const originalGemini = process.env.GEMINI_API_KEY;
    const originalGoogle = process.env.GOOGLE_API_KEY;
    const originalDeepseek = process.env.DEEPSEEK_API_KEY;
    const originalAnthropic = process.env.ANTHROPIC_API_KEY;
    try {
      delete process.env.GEMINI_API_KEY;
      delete process.env.GOOGLE_API_KEY;
      delete process.env.DEEPSEEK_API_KEY;
      delete process.env.ANTHROPIC_API_KEY;

      const decision = decideTier({
        archetype: 'SECURITY_AUDIT',
        title: 'Deep zero-trust audit',
        text: 'Zero-trust architecture and cryptographic key audit',
      });
      expect(decision.tier).toBe('local');
      expect(decision.synapticTier).toBe('reflex');
      expect(decision.reason).toContain('No frontier API keys configured');
    } finally {
      process.env.GEMINI_API_KEY = originalGemini;
      process.env.GOOGLE_API_KEY = originalGoogle;
      process.env.DEEPSEEK_API_KEY = originalDeepseek;
      process.env.ANTHROPIC_API_KEY = originalAnthropic;
    }
  });
});
