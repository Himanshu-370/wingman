import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepared, sayVoice } from '../src/voice.ts';

test('say returns WAV bytes', { skip: process.platform !== 'darwin' }, async () => {
  const wav = await sayVoice().synthesize('-v hello');
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
});

test('a prepared line is made once, and other lines as usual', async () => {
  const made: string[] = [];
  const voice = await prepared({ synthesize: async (text) => (made.push(text), Buffer.from(text)) }, 'Let me check.');
  assert.deepEqual(made, ['Let me check.']);
  assert.equal((await voice.synthesize('Let me check.')).toString(), 'Let me check.');
  assert.equal((await voice.synthesize('Hello.')).toString(), 'Hello.');
  assert.deepEqual(made, ['Let me check.', 'Hello.']);
});
