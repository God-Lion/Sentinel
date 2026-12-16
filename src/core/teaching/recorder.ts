/**
 * Screen & Browser Interaction Recorder.
 *
 * Coordinates live recording sessions, listens to user browser interactions,
 * and normalizes them into structured step sequences.
 */
import type { Page } from 'playwright';
import type {
  RecordedStep,
  RecordingSession,
  RecordingStatus,
  ElementDescriptor,
} from './types.js';
import { buildResilientSelector, cleanRecordedSteps } from './step_detector.js';

export class TeachingRecorder {
  private readonly sessions = new Map<string, RecordingSession>();
  private activeSessionId?: string;

  /**
   * Starts a new recording session.
   */
  startSession(name: string, initialUrl?: string): RecordingSession {
    const id = `session_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const session: RecordingSession = {
      id,
      name,
      status: 'recording',
      url: initialUrl,
      steps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    if (initialUrl) {
      session.steps.push({
        id: 'step_1',
        type: 'navigate',
        url: initialUrl,
        timestamp: Date.now(),
        description: `Navigate to ${initialUrl}`,
      });
    }

    this.sessions.set(id, session);
    this.activeSessionId = id;
    return session;
  }

  /**
   * Appends an action step to an active session.
   */
  recordStep(sessionId: string, rawStep: Omit<RecordedStep, 'id' | 'timestamp'> & { timestamp?: number }): RecordedStep {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Recording session "${sessionId}" not found`);
    }

    if (session.status !== 'recording') {
      throw new Error(`Cannot record step in session "${sessionId}" with status "${session.status}"`);
    }

    const stepId = `step_${session.steps.length + 1}`;
    const timestamp = rawStep.timestamp || Date.now();

    let target: ElementDescriptor | undefined = rawStep.target;
    if (target) {
      target = buildResilientSelector(target);
    }

    const step: RecordedStep = {
      ...rawStep,
      id: stepId,
      timestamp,
      target,
    };

    session.steps.push(step);
    session.updatedAt = Date.now();
    return step;
  }

  /**
   * Pauses an ongoing recording session.
   */
  pauseSession(sessionId: string): RecordingSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session "${sessionId}" not found`);
    session.status = 'paused';
    session.updatedAt = Date.now();
    return session;
  }

  /**
   * Resumes a paused recording session.
   */
  resumeSession(sessionId: string): RecordingSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session "${sessionId}" not found`);
    session.status = 'recording';
    session.updatedAt = Date.now();
    return session;
  }

  /**
   * Stops recording and finalizes steps.
   */
  stopSession(sessionId: string): RecordingSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session "${sessionId}" not found`);
    session.status = 'stopped';
    session.steps = cleanRecordedSteps(session.steps);
    session.updatedAt = Date.now();
    if (this.activeSessionId === sessionId) {
      this.activeSessionId = undefined;
    }
    return session;
  }

  /**
   * Attaches interaction listeners to a Playwright page to stream live user events.
   */
  async attachToPage(page: Page, sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session "${sessionId}" not found`);

    // Expose node function for page events
    await page.exposeFunction('__agentPipelineRecordStep', (payload: any) => {
      if (session.status !== 'recording') return;
      this.recordStep(sessionId, {
        type: payload.type,
        target: payload.target,
        value: payload.value,
        key: payload.key,
        url: payload.url,
      });
    }).catch(() => {
      // Function already exposed on this context
    });

    // Inject listener script
    await page.addInitScript(() => {
      const getDescriptor = (el: Element | null) => {
        if (!el) return undefined;
        return {
          tag: el.tagName.toLowerCase(),
          id: el.id || undefined,
          selector: el.id ? `#${el.id}` : el.tagName.toLowerCase(),
          text: (el as HTMLElement).innerText?.slice(0, 50) || undefined,
          name: (el as HTMLInputElement).name || undefined,
          placeholder: (el as HTMLInputElement).placeholder || undefined,
          ariaLabel: el.getAttribute('aria-label') || undefined,
        };
      };

      document.addEventListener('click', (e) => {
        const target = e.target as Element;
        (window as any).__agentPipelineRecordStep?.({
          type: 'click',
          target: getDescriptor(target),
        });
      }, true);

      document.addEventListener('change', (e) => {
        const target = e.target as HTMLInputElement;
        (window as any).__agentPipelineRecordStep?.({
          type: 'type',
          target: getDescriptor(target),
          value: target.value,
        });
      }, true);
    });

    // Track navigations
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame() && session.status === 'recording') {
        const url = frame.url();
        if (url && !url.startsWith('about:')) {
          this.recordStep(sessionId, {
            type: 'navigate',
            url,
          });
        }
      }
    });
  }

  getSession(id: string): RecordingSession | undefined {
    return this.sessions.get(id);
  }

  getActiveSession(): RecordingSession | undefined {
    return this.activeSessionId ? this.sessions.get(this.activeSessionId) : undefined;
  }

  listSessions(): RecordingSession[] {
    return Array.from(this.sessions.values()).sort((a, b) => b.createdAt - a.createdAt);
  }
}

/** Singleton shared recorder instance */
let sharedRecorder: TeachingRecorder | undefined;

export function getSharedTeachingRecorder(): TeachingRecorder {
  if (!sharedRecorder) {
    sharedRecorder = new TeachingRecorder();
  }
  return sharedRecorder;
}
