import { describe, it, expect } from 'vitest';
import { composeGreeting, greetingEnabled, greetingFor, salutation } from '../src/core/voice/greeting.js';
import type { Scored } from '../src/core/presence/situation.js';

const scored = (line: string, salience: number): Scored => ({ event: { kind: 'alert.raised', seq: 1, at: 1 } as unknown as Scored['event'], salience, line, ref: line });

describe('what Seraph says first', () => {
  it('greets by the time of day', () => {
    expect([5, 11, 12, 17, 18, 22, 23, 0, 4].map(salutation)).toEqual([
      'Good morning', 'Good morning', 'Good afternoon', 'Good afternoon', 'Good evening', 'Good evening', 'Hello', 'Hello', 'Hello',
    ]);
  });

  it('is the greeting alone when nothing needs the person', () => {
    expect(composeGreeting({ hour: 9, news: [], approvals: 0 })).toBe("Good morning. I'm listening.");
  });

  it('adds what is new (two things at most) and the approvals waiting', () => {
    expect(composeGreeting({ hour: 14, news: ['The engineering run failed its tests', 'A schedule switched itself off.', 'A third thing'], approvals: 2 })).toBe(
      "Good afternoon. I'm listening. Since we last spoke: The engineering run failed its tests. A schedule switched itself off. 2 tasks are waiting for your approval."
    );
    expect(composeGreeting({ hour: 20, news: [], approvals: 1 })).toBe("Good evening. I'm listening. One task is waiting for your approval.");
  });

  it('ignores empty lines and tidies the punctuation', () => {
    expect(composeGreeting({ hour: 8, news: ['  ', 'Done!!', 'It   worked  '], approvals: 0 })).toBe("Good morning. I'm listening. Since we last spoke: Done. It worked.");
  });

  it('reads the live system: only what is worth telling, and the approvals on the board', () => {
    const text = greetingFor(
      {
        situation: { unseen: () => [scored('The code graph was refreshed', 0.3), scored('Front Door is now unlocked', 0.85), scored('A run failed', 0.8)] },
        notableFrom: 0.6,
        board: { tasksWithStatus: (status) => (status === 'awaiting_approval' ? ([{}, {}, {}] as never) : ([] as never)) },
      },
      new Date(2026, 9, 8, 7, 30)
    );
    expect(text).toBe("Good morning. I'm listening. Since we last spoke: Front Door is now unlocked. A run failed. 3 tasks are waiting for your approval.");
  });

  it('still greets when a source is down or missing', () => {
    const now = new Date(2026, 9, 8, 15, 0);
    expect(greetingFor({}, now)).toBe("Good afternoon. I'm listening.");
    expect(
      greetingFor(
        {
          situation: {
            unseen: () => {
              throw new Error('boom');
            },
          },
          board: {
            tasksWithStatus: () => {
              throw new Error('boom');
            },
          },
        },
        now
      )
    ).toBe("Good afternoon. I'm listening.");
  });

  it('is on unless PIPELINE_VOICE_GREET turns it off', () => {
    expect(greetingEnabled({})).toBe(true);
    expect(greetingEnabled({ PIPELINE_VOICE_GREET: '1' })).toBe(true);
    for (const off of ['0', 'off', 'false', 'no']) expect(greetingEnabled({ PIPELINE_VOICE_GREET: off })).toBe(false);
  });
});
