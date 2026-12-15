import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaObject } from '@scrypted/sdk';
import { configure, controls, parseProfiles } from '../src/profiles';
import { card, select } from '../src/notifier';
import { camera, fake } from './fake';

test('allow only configured profile keys and one TV-readable source', () => {
  for (const p of [
    { video: { url: 'rtsp://localhost/x' } },
    { video: { url: 'rtsp://127.0.0.1/x' } },
    { video: { url: 'rtsp://[::1]/' } },
    { video: { whep: 'file:///abc' } },
    { video: { snapshot: 'http://camera.invalid', url: 'rtsp://camera.invalid' } },
    { icon: 'https://invalid' },
    { streams: [] },
    { replies: [{}] },
    { video: { url: 'rtsp://camera.invalid' }, exec: 'script' },
  ]) {
    assert.throws(() => parseProfiles(JSON.stringify({ bad: p })));
  }
  const profiles = parseProfiles(JSON.stringify({ front: camera }));
  assert.throws(() => select(profiles, { data: { herald: { profile: 'constructor' } } }));
  assert.equal(
    select(profiles, { data: { herald: { profile: 'front', video: 'ignored' } } }).profile,
    profiles.front,
  );
  assert.deepEqual(select(profiles, {}).profile, {});
});
test('sound policy, category overrides, Free limits and icon fallback', () => {
  const { status } = fake();
  const speech = card({ ...camera, sound: 'speech' }, status, 'ring', 'a');
  assert.deepEqual(speech.announce, { timing: 'now', chime: false });
  assert.equal(speech.buttons?.length, 3);
  assert.ok('camera_buttons' in speech.style && speech.style.camera_buttons === 'floating');
  assert.ok(speech.buttons?.every((b) => !('label' in b)));
  const silent = card({ sound: 'speech' }, status, 'a', 'b', { silent: true });
  assert.equal(silent.style.sound, 'none');
  assert.equal(silent.announce, false);
  assert.equal(card({ sound: 'chime' }, status, 'a', 'b').style.sound, 'chime');
  assert.throws(() => controls(camera, { ...status, pro: false, free_card_buttons: 2 }));
  assert.ok(controls(camera, { ...status, style_v4: false }).buttons.every((b) => 'label' in b));
});
test('convert JPEG only for media objects, report omission and nested refusal', async () => {
  const { target, calls, warnings, control } = fake();
  const jpeg = Buffer.from([255, 216, 255, 217]);
  await target.notify({}, 'Test', { body: 'Body' }, {} as MediaObject, async () => jpeg);
  assert.equal(calls[0].body.message, 'Body');
  assert.deepEqual(calls[0].body.image, { data: jpeg.toString('base64') });
  await target.notify({}, 'Text', {}, 'http://example.invalid', async () => assert.fail());
  control.respond = () => ({ state: 'showing', announce: { ok: false } });
  await target.notify({ default: { sound: 'speech' } }, 'Test', {}, {} as MediaObject, async () =>
    Buffer.alloc(1048577),
  );
  assert.equal(calls[2].body.image, undefined);
  assert.equal(warnings.length, 2);
  control.respond = () => {
    throw Error('Herald HTTP 402');
  };
  await assert.rejects(
    target.notify({}, 'Test', {}, undefined, async () => jpeg),
    /402/,
  );
});
test('monitor switch retains a stable ID, handles WHEP/MJPEG/snapshot and rejects outdated feeds', async () => {
  const { target, calls, press, replies, control } = fake();
  const p = parseProfiles(
    JSON.stringify({
      wall: {
        streams: [
          { whep: 'https://example.invalid' },
          { snapshot: 'http://example.invalid' },
          { mjpeg: 'http://example.invalid' },
        ],
        replies: camera.replies,
      },
    }),
  ).wall;
  await target.monitor('watch', 'wall', p, () => {});
  assert.equal(calls[0].body.streams.length, 3);
  control.respond = () => ({ state: 'showing', stream_index: 1 });
  press({ mode: 'single', stream_index: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(replies, []);
  press({ mode: 'single', stream_index: 1, seq: 8 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(replies, ['coming']);
  await target.clear('watch');
  assert.equal(calls.at(-1)?.method, 'DELETE');
  assert.equal(calls.at(-1)?.route, 'cards/watch');
});
test('quick camera setup keeps other profiles, installs two doorbell sensors and clears both', async () => {
  const withCamera = configure({ extra: camera }, 'camera', 'rtsp://camera.invalid/front');
  const next = configure(withCamera, 'doorbell', true);
  assert.deepEqual(
    next.default.replies?.map((r) => r.id),
    ['coming', 'leave'],
  );
  const cleared = configure(next, 'clearCamera', '');
  assert.deepEqual(cleared, { extra: camera, default: {} });
  assert.throws(() => configure(cleared, 'doorbell', true), /camera/);
});
