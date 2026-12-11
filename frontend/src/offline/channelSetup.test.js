'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createChannels } = require('./channelSetup');

test('a phone that cannot create channels does not make setup reject', async () => {
  const messages = [];
  const failed = await createChannels(async () => { throw new Error('NullPointerException'); }, [['a', {}], ['b', {}]], (m) => messages.push(m));
  assert.deepEqual(failed, ['a', 'b']);
  assert.equal(messages.length, 1); // said once, not on every call
});

test('one bad channel does not stop the others', async () => {
  const made = [];
  const failed = await createChannels(async (id) => { if (id === 'b') throw new Error('x'); made.push(id); }, [['a', {}], ['b', {}], ['c', {}]]);
  assert.deepEqual(made, ['a', 'c']);
  assert.deepEqual(failed, ['b']);
});
