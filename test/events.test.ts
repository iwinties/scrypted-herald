import test from 'node:test';
import assert from 'node:assert/strict';
import { PulseQueue } from '../src/events';
import { camera, fake } from './fake';

test('buffer early events, ignore old cursor and unrelated buttons, confirm once per distinct press', async () => {
  const f = fake();
  f.control.respond = (route) => {
    if (route === 'cards') {
      f.press({ seq: 6 });
      f.press();
      return { state: 'showing', event_seq: 6 };
    }
    return { applied: false };
  };
  await f.target.notify({ default: camera }, 'Door', {}, undefined, async () => Buffer.alloc(0));
  f.press();
  f.press({ seq: 8, button: 'unknown' });
  f.press({ seq: 9, id: 'other' });
  f.press({ seq: 10, reply_session: 'unexpected' });
  f.press({ seq: 11, receipt: 'h_' + 'c'.repeat(32) });
  assert.deepEqual(f.replies, ['coming', 'coming']);
  assert.equal(f.calls.filter((c) => c.route === 'buttons/confirm').length, 2);
  f.press({ seq: 12, type: 'card.ended' });
  f.press({ seq: 13 });
  assert.equal(f.replies.length, 2);
});
test('a gap, restart, reset or release invalidates outstanding cards', async () => {
  for (const action of ['gap', 'restart', 'reset', 'close']) {
    const f = fake();
    await f.target.notify({ default: camera }, 'Door', {}, undefined, async () => Buffer.alloc(0));
    if (action === 'close') f.target.worker.close();
    else
      f.target.worker.accept({
        stream: action === 'restart' ? 'changed' : 'abc',
        seq: 6,
        gap: action === 'gap',
        reset: action === 'reset',
        events: [],
      });
    f.press();
    assert.equal(f.replies.length, 0);
  }
});
test('offer budget and release stop the long poll', () => {
  const f = fake();
  let cancelled = 0;
  f.target.api.request = (_route, _body, _method, signal) =>
    new Promise((_, reject) =>
      signal!.addEventListener('abort', () => {
        cancelled++;
        reject(Error());
      }),
    );
  const add = (id: number) =>
    f.target.worker.register(f.status, { id: String(id), buttons: [], handle: async () => {} });
  for (let i = 0; i < 64; i++) add(i);
  assert.throws(() => add(65), /Too many/);
  f.target.worker.close();
  assert.equal(cancelled, 1);
});
test('pulses serialize, bound pending replies and stop without touching removed device state', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const edges: boolean[] = [];
  const sensor = new PulseQueue((value) => edges.push(value));
  for (let i = 0; i < 17; i++) assert.equal(sensor.pulse(), true);
  assert.equal(sensor.pulse(), false);
  assert.deepEqual(edges, [true]);
  t.mock.timers.tick(500);
  t.mock.timers.tick(100);
  assert.deepEqual(edges, [true, false, true]);
  sensor.close();
  t.mock.timers.tick(1000);
  assert.deepEqual(edges, [true, false, true]);
  assert.equal(sensor.pulse(), false);
});
