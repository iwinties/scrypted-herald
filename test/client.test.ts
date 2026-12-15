import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:https';
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { address, inspect, HeraldClient, verifyFingerprint } from '../src/client';

test('explicit endpoints reject user info, paths and invalid ports', () => {
  assert.deepEqual(address('[::1]:123'), { host: '::1', port: 123 });
  assert.deepEqual(address('living.local'), { host: 'living.local', port: 7979 });
  for (const value of ['user@tv:1', 'tv:0', 'tv:65536', 'tv/xx', 'tv\nheader'])
    assert.throws(() => address(value));
});

test('verify both digests, pin before HTTP, keep leading zeros, suspend on 401 and hide errors', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-subj',
      '/CN=fixture',
      '-days',
      '1',
      '-keyout',
      'key',
      '-out',
      'cert',
    ],
    { cwd: dir, stdio: 'ignore' },
  );
  const cert = readFileSync(join(dir, 'cert')),
    x509 = new X509Certificate(cert);
  const id = randomUUID(),
    token = randomBytes(32).toString('base64url');
  let hits = 0,
    observed = '',
    statusId = id;
  const server = createServer({ key: readFileSync(join(dir, 'key')), cert }, async (req, res) => {
    hits++;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const send = (data: object, status = 200) => {
      const json = JSON.stringify({ ok: status === 200, ...data });
      res.writeHead(status, { 'Content-Length': Buffer.byteLength(json) });
      res.end(json);
    };
    if (req.url === '/v1/info')
      return send({
        app: 'herald',
        tls: true,
        api: 2,
        id,
        cert_sha256: createHash('sha256').update(x509.raw).digest('hex'),
        pin_sha256: createHash('sha256')
          .update(x509.publicKey.export({ type: 'spki', format: 'der' }))
          .digest('base64'),
      });
    if (req.url === '/v1/pair/finish') {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      observed = body.code;
      assert.equal(body.role, undefined);
      return send({ id, token });
    }
    if (req.url === '/v1/status' && req.headers.authorization === 'Bearer ' + token)
      return send({ id: statusId, stream: 'test', event_seq: 0 });
    if (req.url === '/v1/stall') return;
    send({ error: token }, 401);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const info = server.address();
  assert.ok(info && typeof info === 'object');
  const identity = await inspect({ host: '127.0.0.1', port: info.port });
  assert.equal(hits, 2);
  assert.throws(() => verifyFingerprint(identity, 'short'));
  verifyFingerprint(identity, identity.fingerprint.slice(0, 16).toUpperCase());
  const wrong = new HeraldClient({ ...identity, pin: 'wrong' }, token);
  await assert.rejects(wrong.status(), /identity changed/);
  assert.equal(hits, 2);
  const client = new HeraldClient(identity);
  const code = '0' + String(Math.floor(Math.random() * 100000)).padStart(5, '0');
  await client.finish(code);
  assert.equal(observed, code);
  await assert.rejects(client.request('cards', { message: 'a'.repeat(1572865) }), /large/);
  const pending = client.request('stall', undefined, 'GET', AbortSignal.timeout(50));
  await assert.rejects(pending, /cancelled/);
  await assert.rejects(client.request('denied'), { message: 'Herald HTTP 401' });
  await assert.rejects(client.status(), /Pair/);
  statusId = randomUUID();
  await assert.rejects(new HeraldClient(identity, token).status(), /identity changed/);
});
