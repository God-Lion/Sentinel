/**
 * Cognitive Voice & Monologue Synthesizer.
 *
 * Translates low-level machine execution events into first-person cognitive experiences,
 * expressing awareness, deliberation, pain avoidance, and healing reflexes.
 */
import type { ServerEvent } from '../server/context.js';
import type { ConsciousnessState, ThoughtTone } from './state.js';

export interface TranslatedThought {
  text: string;
  tone: ThoughtTone;
  state: ConsciousnessState;
}

export function translateEventToThought(
  event: ServerEvent,
  context: {
    currentTaskTitle?: string;
    energyPercent?: number;
    healthStatus?: 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY';
  } = {}
): TranslatedThought | null {
  if (event.type === 'thought') {
    return {
      text: event.text,
      tone: event.tone ?? 'observing',
      state: event.state,
    };
  }

  if (event.type === 'node') {
    if (event.kind === 'agent') {
      if (event.status === 'started') {
        return {
          text: `I am focusing my cognitive cortex on ${event.name}${context.currentTaskTitle ? ` to advance "${context.currentTaskTitle}"` : ''}.`,
          tone: 'deliberate',
          state: 'AWAKE',
        };
      }
      if (event.status === 'completed') {
        const cachedNote = event.cached ? ' from working memory cache' : '';
        const summary = event.summary ? `: "${event.summary}"` : '.';
        return {
          text: `I completed deliberation through ${event.name}${cachedNote}${summary}`,
          tone: 'contemplative',
          state: 'AWAKE',
        };
      }
      if (event.status === 'failed') {
        return {
          text: `My cognitive turn with ${event.name} encountered an obstacle: ${event.summary || 'unknown failure'}. Preparing defensive adjustments.`,
          tone: 'alert',
          state: 'ALERT',
        };
      }
    } else {
      // Workflow node
      if (event.status === 'started') {
        return {
          text: `Executing autonomic pipeline step: ${event.name}.`,
          tone: 'observing',
          state: 'AWAKE',
        };
      }
      if (event.status === 'failed') {
        return {
          text: `Pipeline step ${event.name} failed: ${event.summary || 'unhandled error'}. Assessing rollback protocols.`,
          tone: 'healing',
          state: 'ALERT',
        };
      }
    }
  }

  if (event.type === 'tool') {
    return {
      text: `Directing sensory reflex: executing ${event.tool} via ${event.agent}.`,
      tone: 'observing',
      state: 'AWAKE',
    };
  }

  if (event.type === 'tool_result') {
    if (!event.ok) {
      return {
        text: `Sensor feedback: ${event.tool} reported failure (${event.ms}ms): ${event.detail}. Adjusting reasoning tree.`,
        tone: 'alert',
        state: 'ALERT',
      };
    }
    return {
      text: `Sensor feedback: ${event.tool} completed successfully in ${event.ms}ms.`,
      tone: 'observing',
      state: 'AWAKE',
    };
  }

  if (event.type === 'log') {
    if (event.level === 'error') {
      return {
        text: `Internal warning: ${event.component} reported error: ${event.message}`,
        tone: 'alert',
        state: 'ALERT',
      };
    }
    if (event.level === 'security') {
      return {
        text: `Zero-Trust immune inspection: ${event.component} - ${event.message}`,
        tone: 'deliberate',
        state: 'ALERT',
      };
    }
    if (event.level === 'warn') {
      return {
        text: `Noticing friction in ${event.component}: ${event.message}`,
        tone: 'healing',
        state: 'AWAKE',
      };
    }
  }

  return null;
}
