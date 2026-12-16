/**
 * Step Detector & Action Coalescer.
 *
 * Normalizes raw DOM interaction events into high-level, human-readable user actions,
 * generates robust element selectors, and coalesces granular typing events into single steps.
 */
import type {
  RecordedStep,
  ElementDescriptor,
  SelectorStrategy,
} from './types.js';

/**
 * Builds the cleanest, most resilient selector for a target element.
 */
export function buildResilientSelector(info: Partial<ElementDescriptor>): ElementDescriptor {
  const tag = (info.tag || 'element').toLowerCase();

  // 1. Stable HTML id
  if (info.id && !info.id.match(/^(:r|tmp-|gen-|_)/i)) {
    return {
      selector: `#${info.id}`,
      strategy: 'id',
      ...info,
    };
  }

  // 2. data-testid / data-cy / data-test
  if (info.selector && info.selector.includes('data-test')) {
    return {
      selector: info.selector,
      strategy: 'data-testid',
      ...info,
    };
  }

  // 3. Name attribute on form inputs
  if (info.name && ['input', 'select', 'textarea', 'button'].includes(tag)) {
    return {
      selector: `${tag}[name="${info.name}"]`,
      strategy: 'name',
      ...info,
    };
  }

  // 4. Accessible aria-label
  if (info.ariaLabel) {
    return {
      selector: `[aria-label="${info.ariaLabel.replace(/"/g, '\\"')}"]`,
      strategy: 'aria-label',
      ...info,
    };
  }

  // 5. Placeholder
  if (info.placeholder && ['input', 'textarea'].includes(tag)) {
    return {
      selector: `${tag}[placeholder="${info.placeholder.replace(/"/g, '\\"')}"]`,
      strategy: 'css',
      ...info,
    };
  }

  // 6. Button or link text content
  if (info.text && (tag === 'button' || tag === 'a')) {
    const cleanText = info.text.trim().replace(/\s+/g, ' ');
    if (cleanText.length > 0 && cleanText.length <= 40) {
      return {
        selector: `${tag}:has-text("${cleanText.replace(/"/g, '\\"')}")`,
        strategy: 'text',
        ...info,
      };
    }
  }

  // 7. Fallback to provided selector or tag
  return {
    selector: info.selector || tag,
    strategy: info.strategy || 'css',
    ...info,
  };
}

/**
 * Coalesces consecutive typing/input events on the same element into a single step.
 */
export function coalesceTypingEvents(steps: RecordedStep[]): RecordedStep[] {
  const result: RecordedStep[] = [];

  for (const step of steps) {
    const prev = result[result.length - 1];

    if (
      prev &&
      prev.type === 'type' &&
      step.type === 'type' &&
      prev.target?.selector === step.target?.selector
    ) {
      // Overwrite/aggregate the typed value into the previous step
      prev.value = step.value ?? (prev.value || '') + (step.key || '');
      prev.timestamp = step.timestamp;
      prev.description = `Type "${prev.value}" into ${prev.target?.selector}`;
    } else {
      result.push({ ...step });
    }
  }

  return result;
}

/**
 * Cleans and filters a raw array of recorded interaction steps.
 */
export function cleanRecordedSteps(steps: RecordedStep[]): RecordedStep[] {
  // 1. Coalesce typing
  const coalesced = coalesceTypingEvents(steps);

  // 2. Filter out noisy or redundant steps
  const cleaned: RecordedStep[] = [];
  let lastNavigatedUrl: string | undefined;

  for (const step of coalesced) {
    // Avoid duplicate immediate navigations
    if (step.type === 'navigate') {
      if (step.url && step.url === lastNavigatedUrl) {
        continue;
      }
      lastNavigatedUrl = step.url;
    }

    // Ignore tiny scrolls (< 50px)
    if (step.type === 'scroll' && (!step.value || Math.abs(parseInt(step.value, 10)) < 50)) {
      continue;
    }

    // Generate descriptive summary if missing
    if (!step.description) {
      step.description = generateStepDescription(step);
    }

    cleaned.push(step);
  }

  return cleaned;
}

/**
 * Generates a human-friendly description for a recorded step.
 */
export function generateStepDescription(step: RecordedStep): string {
  switch (step.type) {
    case 'navigate':
      return `Navigate to ${step.url || 'URL'}`;
    case 'click':
      return `Click on ${step.target?.text ? `"${step.target.text}"` : (step.target?.selector || 'element')}`;
    case 'type':
      return `Type "${step.value || ''}" into ${step.target?.placeholder ? `"${step.target.placeholder}"` : (step.target?.selector || 'field')}`;
    case 'extract':
      return `Extract text from ${step.target?.selector || 'page content'}`;
    case 'wait':
      return `Wait ${step.durationMs ? `${step.durationMs / 1000}s` : 'for element'}`;
    case 'keypress':
      return `Press key [${step.key || 'Enter'}]`;
    case 'scroll':
      return `Scroll page ${step.value || ''}`;
    default:
      return `${step.type} action on ${step.target?.selector || 'page'}`;
  }
}
