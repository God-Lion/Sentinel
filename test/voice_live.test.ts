import { describe, it, expect } from 'vitest';
import { SapiStt, SapiTts } from '../src/core/voice/engines.js';
import { VoiceSession, type ServerMessage, type TurnRunner } from '../src/core/voice/session.js';
import { resamplePcm } from '../src/core/voice/audio.js';

/**
 * The real engines. Windows has a speech recognizer and voices built in; this talks to them for real: a sentence is spoken by one,
 * understood by the other, and a whole voice session is run on them. It starts PowerShell processes and takes several seconds, so it only
 * runs when asked:
 *
 *     PIPELINE_TEST_VOICE_LIVE=1 npx vitest run test/voice_live.test.ts
 *
 * (The recognizer is checked on David's voice, which it understands well; it is much weaker on others and on quiet or noisy audio,
 * which is why a Whisper server is the recommended engine. This test checks the plumbing, not the accuracy.)
 */
const live = process.platform === 'win32' && /^(1|true|on|yes)$/i.test(process.env.PIPELINE_TEST_VOICE_LIVE ?? '');

describe.skipIf(!live)('the Windows speech engines, for real', () => {
  const norm = (text: string) => text.toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim();

  it('a sentence spoken by the voice is understood by the recognizer', async () => {
    const tts = new SapiTts({ voice: 'Microsoft David Desktop', sampleRate: 16_000 });
    const stt = new SapiStt('en-US');
    try {
      await Promise.all([tts.warm(), stt.warm()]);
      const speech = await tts.synthesize('Which tasks failed today?');
      expect(speech.length).toBeGreaterThan(16_000 * 2); // more than a second of audio
      const heard = await stt.transcribe(speech);
      expect(norm(heard.text)).toBe('which tasks failed today');
      expect(heard.confidence).toBeGreaterThan(0.3);
    } finally {
      await Promise.all([tts.close(), stt.close()]);
    }
  }, 120_000);

  it('a whole voice session runs on them: speech in, an answer spoken back that can be understood again', async () => {
    const tts = new SapiTts({ voice: 'Microsoft David Desktop', sampleRate: 22_050 });
    const stt = new SapiStt('en-US');
    const input = new SapiTts({ voice: 'Microsoft David Desktop', sampleRate: 16_000 });
    const messages: ServerMessage[] = [];
    const audio: Buffer[] = [];
    const runner: TurnRunner = {
      run: async (text, hooks) => {
        hooks.onToken('Nothing has failed today. ');
        hooks.onToken('Everything is quiet.');
        return { text: `You asked: ${text}` };
      },
    };
    const session = new VoiceSession({ stt, tts, runner, send: (m) => void messages.push(m), sendAudio: (pcm) => void audio.push(pcm) });
    try {
      await session.start({ mode: 'ptt' });
      const question = await input.synthesize('Which tasks failed today?');
      session.pushToTalkDown();
      session.pushAudio(question);
      session.pushToTalkUp();
      await expect.poll(() => messages.find((m) => m.type === 'reply_done'), { timeout: 60_000, interval: 100 }).toBeTruthy();

      expect(norm((messages.find((m) => m.type === 'transcript') as any).text)).toBe('which tasks failed today');
      // What came back is speech: recognized again, it is what was said
      const back = resamplePcm(Buffer.concat(audio), 22_050, 16_000);
      const again = await stt.transcribe(back);
      expect(norm(again.text)).toContain('nothing has failed today');
    } finally {
      session.close();
      await Promise.all([tts.close(), stt.close(), input.close()]);
    }
  }, 180_000);
});
