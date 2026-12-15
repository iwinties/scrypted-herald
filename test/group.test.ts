import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { ring } from '../src/group';
import { fake } from './fake';

function group() {
  const a = fake(),
    b = fake(),
    members = [a, b];
  const actions: string[] = [];
  const controller = new AbortController();
  const send = () =>
    ring(members, 'front', 'Visitor', {}, (_p, b) => !!actions.push(b), controller.signal);
  const phases = () =>
    members
      .flatMap((m) => m.calls.filter((c) => c.route === 'buttons/reply').map((c) => c.body.phase))
      .sort();
  return { a, b, members, actions, send, phases, controller };
}

test('two competing presses trigger one handoff and a fresh ring is independent', async () => {
  const { a, b, actions, send, phases } = group();
  await send();
  assert.equal(a.calls[0].body.reply_session, b.calls[0].body.reply_session);
  a.press();
  b.press();
  await flush();
  assert.deepEqual(actions, ['coming']);
  assert.deepEqual(phases(), ['claim', 'confirmed', 'confirmed', 'pending']);
  await send();
  assert.notEqual(a.calls[0].body.reply_session, a.calls.at(-1)?.body.reply_session);
  b.press();
  await flush();
  assert.equal(actions.length, 2);
});
test('no retry on lost or refused claim and no late pulse after removal', async () => {
  for (const result of ['timeout', 'refused', 'removed']) {
    const { a, b, actions, send, phases, controller } = group();
    await send();
    a.control.respond = () => {
      if (result === 'timeout') throw Error('timeout');
      return { applied: result === 'removed' };
    };
    a.press();
    if (result === 'removed') controller.abort();
    await flush();
    b.press();
    await flush();
    assert.deepEqual(actions, []);
    assert.equal(phases().filter((p) => p === 'claim').length, 1);
  }
});
test('partial fan-out cannot act on buffered presses and removes the first copy', async () => {
  const { a, b, actions, send } = group();
  b.control.respond = (route) => {
    if (route === 'cards') {
      a.press();
      throw Error('offline');
    }
    return {};
  };
  await assert.rejects(send(), /offline/);
  assert.equal(a.calls.at(-1)?.method, 'DELETE');
  assert.equal(actions.length, 0);
});
test('reject unsupported and duplicate members before sending', async () => {
  const { a, b, send, members } = group();
  b.status.pro = false;
  await assert.rejects(send(), /Pro/);
  members[1] = a;
  await assert.rejects(send(), /different/);
  assert.equal(a.calls.length + b.calls.length, 0);
});
