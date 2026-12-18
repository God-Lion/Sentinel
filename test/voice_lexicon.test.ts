import { describe, expect, it } from 'vitest';
import { correctTranscript } from '../src/core/voice/lexicon.js';
import { VoiceSession, type VoiceSessionOptions } from '../src/core/voice/session.js';

describe('the recognizer\'s mishearings of this system\'s own words', () => {
  it('are put right: what the logs of 2026-10-13 heard', () => {
    expect(correctTranscript('So ain\'t got nothing in Bachler?')).toBe("So ain't got nothing in backlog?");
    expect(correctTranscript('Okay. So did we have money and the for auto parlour?')).toBe('Okay. So did we have money and the for autopilot?');
    expect(correctTranscript('So do you have access to the current card base?')).toBe('So do you have access to the current codebase?');
    expect(correctTranscript('Task f um from backlog to toodu')).toBe('Task f um from backlog to to do');
    expect(correctTranscript('Back log first')).toBe('Backlog first');
    expect(correctTranscript('Are you using the Sega Room one as a lamb?')).toBe('Are you using the secondary one SLM?');
    expect(correctTranscript('What is King currently running?')).toBe('What is currently running?');
    expect(correctTranscript('tell me a drug')).toBe('Tell me a joke');
    expect(correctTranscript('check the adiation proposals')).toBe('check the ideation proposals');
  });

  it('leaves words that are English alone', () => {
    for (const said of ['the card is on the table', 'I like the serif font', 'a code review', 'what is the plan for today']) expect(correctTranscript(said)).toBe(said);
  });
});

describe('what is said aloud of a streamed answer', () => {
  it('is its first sentences, with a pointer to the chat, however long the answer is', async () => {
    const sent: any[] = [];
    const spoken: string[] = [];
    const answer = 'The first thing is that three tasks are on the board right now. The second thing is that none of them is running at the moment. The third thing is that the budget for today is untouched. The fourth thing is a long explanation that nobody wants to hear aloud.';
    const options: VoiceSessionOptions = {
      send: (m: any) => void sent.push(m),
      sendAudio: () => undefined,
      stt: { name: 'fake', warm: async () => undefined, transcribe: async () => ({ text: 'how are the tasks going' }) } as any,
      tts: { name: 'fake', sampleRate: 22_050, warm: async () => undefined, synthesize: async (t: string) => (spoken.push(t), Buffer.alloc(3200)) } as any,
      runner: {
        run: async (_text: string, hooks: any) => {
          for (const word of answer.split(/(?<= )/)) hooks.onToken(word);
          return { text: answer };
        },
      } as any,
      fillerAfterMs: 0,
    } as any;
    const session = new VoiceSession(options);
    await session.start({ mode: 'ptt' });
    session.pushToTalkDown();
    session.pushAudio(Buffer.alloc(16_000));
    session.pushToTalkUp();
    for (let i = 0; i < 100 && !sent.some((m) => m.type === 'reply_done'); i++) await new Promise((r) => setTimeout(r, 20));
    const done = sent.find((m) => m.type === 'reply_done');
    expect(done).toBeTruthy();
    expect(done.spoken).toMatch(/details are in the chat/i);
    expect(done.spoken).not.toMatch(/nobody wants to hear/);
    expect(spoken.join(' ')).not.toMatch(/nobody wants to hear/);
    session.close();
  });
});
