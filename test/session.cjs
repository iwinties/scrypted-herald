const { spawn } = require('child_process');
const fs = require('fs');
const { setTimeout: wait } = require('timers/promises');
let cookie;
const username = 'test';
const password = require('crypto').randomUUID();
const baseUrl = 'http://127.0.0.1:11080';
const server = spawn(
  process.execPath,
  ['--expose-gc', 'node_modules/@scrypted/server/dist/scrypted-main.js'],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);
const { createInterface: readLines } = require('node:readline');
let removalError = false;
for (const stream of [server.stdout, server.stderr])
  readLines({ input: stream }).on('line', (line) => {
    if (line.includes('error while reporting device removal')) removalError = true;
  });
async function until(f) {
  for (let i = 0; i < 150; i++) {
    try {
      const res = await f();
      if (res) return res;
    } catch (e) {
      if (i === 149) throw e;
    }
    await wait(100);
  }
  throw Error('timeout: ' + String(f));
}
async function install(dir) {
  const pkg = JSON.parse(fs.readFileSync(dir + '/package.json', 'utf8'));
  for (const [method, type, body] of [
    ['setup', 'application/json', JSON.stringify(pkg)],
    ['deploy', 'application/zip', fs.readFileSync(dir + '/dist/plugin.zip')],
  ]) {
    const res = await fetch(
      baseUrl + '/web/component/script/' + method + '?npmPackage=' + encodeURIComponent(pkg.name),
      { method: 'POST', headers: { 'content-type': type, cookie }, body },
    );
    if (!res.ok) throw Error('deploy ' + res.status);
  }
}
async function main() {
  await until(() => fetch(baseUrl + '/login'));
  const login = await fetch(baseUrl + '/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  cookie = login.headers.get('set-cookie').split(';')[0];
  if ((await login.json()).error) throw Error('login');
  await install('node_modules/@scrypted/core');
  await wait(1500);
  const { connectScryptedClient } = require('@scrypted/client');
  // The SDK's connection diagnostics include temporary session credentials.
  const log = console.log;
  let sdk;
  try {
    console.log = () => {};
    sdk = await connectScryptedClient({ baseUrl, pluginId: '@scrypted/core', username, password });
  } finally {
    console.log = log;
  }
  const sm = sdk.systemManager;
  await install('plugin');
  const byName = (name) => until(() => sm.getDeviceByName(name));
  const hub = await byName('Herald TV');
  const assert = require('node:assert/strict');
  const { createInterface } = require('node:readline');
  async function screen(name) {
    const jvm = spawn(
      '/app/jdk/bin/java',
      ['-cp', 'classes', 'co.tbrkr.herald.Receiver', name + '.p12'],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    );
    const lines = createInterface({ input: jvm.stdout })[Symbol.asyncIterator]();
    const [port, fingerprint] = (await lines.next()).value.split(' ');
    async function command(op) {
      jvm.stdin.write(op + '\n');
      return (await lines.next()).value;
    }
    await hub.createDevice({ name, address: '127.0.0.1:' + port });
    const tv = await byName(name);
    await tv.putSetting('verify', fingerprint);
    await tv.putSetting('start', '');
    await tv.putSetting('code', await command('code'));
    const fields = await tv.getSettings();
    assert.ok(!fields.some((f) => f.key === 'code'));
    assert.ok(fields.find((f) => f.key === 'look').choices.includes('viewport'));
    return { tv, command };
  }
  const left = await screen('Left'),
    right = await screen('Right'),
    counter = await screen('Counter');
  let duplicate = false;
  try {
    await hub.createDevice({
      name: 'Duplicate',
      address: (await left.tv.getSettings()).find((f) => f.key === 'address').value,
    });
  } catch (e) {
    duplicate = String(e).includes('already added');
  }
  assert.equal(duplicate, true);
  console.log('PASS paired three isolated TVs and loaded Looks');

  for (const { tv } of [left, right]) {
    await tv.putSetting(
      'profiles',
      JSON.stringify({
        watch: {
          streams: [
            { whep: 'https://camera.invalid/whep' },
            { mjpeg: 'https://camera.invalid/mjpeg' },
          ],
        },
      }),
    );
    await tv.putSetting('camera', 'rtsp://camera.invalid/front');
    await tv.putSetting('doorbell', true);
    assert.ok(!JSON.stringify(await tv.getSettings()).includes('camera.invalid'));
  }
  const monitor = await byName('Left · watch');
  await monitor.turnOn();
  await until(() => monitor.on);
  await monitor.turnOff();
  await until(() => !monitor.on);
  console.log('PASS monitor on/off');
  const core = await byName('Automations');
  async function automate(name) {
    const sensor = await byName(name + ' · default · Coming');
    await core.createDevice({ name: 'Count ' + name });
    const automation = await byName('Count ' + name);
    await automation.putSetting('addTrigger', '');
    await automation.putSetting('trigger-0', sensor.id + '#BinarySensor');
    await automation.putSetting('trigger-condition-0', 'eventData === true');
    await automation.putSetting('addAction', '');
    await automation.putSetting('action-0', counter.tv.id + '#Notifier');
    await automation.putSetting('action-0-notificationTitle', 'Reply received');
    await automation.turnOn();
  }
  await automate('Left');
  await left.tv.sendNotification('Doorbell');
  assert.equal(await left.command('press'), 'true');
  await until(async () => (await counter.command('posts')) === '1');
  await until(async () => (await left.command('marks')) === '1');
  assert.equal(await left.command('replay'), 'false');
  await wait(750);
  assert.equal(await counter.command('posts'), '1');
  console.log(
    'PASS remote press via Scrypted Automation to counter, duplicate confirmation refused',
  );
  await left.command('dismiss');
  const fields = await hub.getCreateDeviceSettings();
  await hub.createDevice({
    name: 'Both',
    members: fields
      .find((f) => f.key === 'members')
      .choices.filter((v) => !v.startsWith('Counter')),
  });
  const both = await byName('Both');
  await automate('Both');
  await both.sendNotification('Second ring');
  assert.deepEqual(await Promise.all([left.command('press'), right.command('press')]), [
    'true',
    'true',
  ]);
  await until(async () => (await counter.command('posts')) === '2');
  await wait(1000);
  assert.equal(await counter.command('posts'), '2');
  console.log('PASS simultaneous TV replies produced one additional Automation action');
  await left.command('dismiss');
  await left.tv.sendNotification('Last ring');
  await wait(150);
  await sm.removeDevice(left.tv.id);
  await wait(250);
  const before = await left.command('polls');
  await left.command('wake');
  await wait(350);
  assert.equal(await left.command('polls'), before);
  assert.equal(removalError, false);
  console.log('PASS removed TV did not repoll');
  sdk.disconnect();
}
main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
