import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sayVoice } from '../src/voice.ts';

test('say returns WAV bytes', { skip: process.platform !== 'darwin' }, async () => {
  const wav = await sayVoice().synthesize('-v hello');
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
});
