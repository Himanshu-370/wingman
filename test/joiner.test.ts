import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { Call, Participant } from '@vibeconferencing/calls';
import { watchSpeaking } from '../src/joiner.ts';

const person = (name: string, isSelf = false): Participant => ({ name, isSelf, speaking: false });

function setup(people: Participant[] | Error) {
  const call = Object.assign(new EventEmitter(), {
    participants: async () => {
      if (people instanceof Error) throw people;
      return people;
    },
  });
  const heard: string[] = [];
  watchSpeaking(call as unknown as Call, 'TARS (AI)', (name, on) => heard.push(`${name} ${on}`));
  return { call, heard };
}

test('ignores the bot under the name Meet shows for it, but not other people', async () => {
  const { call, heard } = setup([person('tars', true), person('Ben')]);
  await new Promise(setImmediate);
  heard.length = 0;
  for (const name of ['tars', 'TARS (AI)', 'You', 'Ben']) call.emit('speaking', { name, speaking: true });
  assert.deepEqual(heard, ['Ben true']);
});

test('learns the name later, and clears speech already reported under it', async () => {
  const { call, heard } = setup(new Error('no people panel yet'));
  await new Promise(setImmediate);
  call.emit('speaking', { name: 'tars', speaking: true });
  call.emit('participants', [person('tars', true), person('Ben')]);
  call.emit('speaking', { name: 'tars', speaking: true });
  assert.deepEqual(heard, ['tars true', 'tars false']);
});
