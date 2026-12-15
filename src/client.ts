import { createHash } from 'crypto';
import { once } from 'events';
import { isIP } from 'net';
import { connect } from 'tls';

export interface Address {
  host: string;
  port: number;
}
export interface Identity extends Address {
  id: string;
  pin: string;
  fingerprint: string;
}
export interface Status {
  id: string;
  stream: string;
  event_seq: number;
  pro?: boolean;
  button_receipts_v1?: boolean;
  shared_replies_v1?: boolean;
  style_v4?: boolean;
  floating_icons_v1?: boolean;
  max_card_buttons?: number;
  free_card_buttons?: number;
  active_monitors?: { id: string }[];
}
export interface Admission {
  state?: string;
  event_seq?: number;
  announce?: { ok: boolean };
}
export interface Api {
  request<T>(route: string, body?: object, method?: string, signal?: AbortSignal): Promise<T>;
  status(): Promise<Status>;
}
export class HeraldError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly permanent = false,
  ) {
    super(message);
  }
}
export function address(input: string): Address {
  const m = /^(?:\[([a-fA-F0-9:]+)\]|([\w.-]+))(?::(\d{1,5}))?$/.exec(input.trim());
  const port = Number(m?.[3] ?? 7979);
  if (!m || port < 1 || port > 65535 || (m[1] && isIP(m[1]) !== 6))
    throw new HeraldError('Enter a host and optional port.');
  return { host: m[1] || m[2], port };
}
const digest = (bytes: Buffer, format: 'hex' | 'base64') =>
  createHash('sha256').update(bytes).digest(format);
const invalid = () => new HeraldError('Invalid Herald response.');
const changed = () => new HeraldError('TV identity changed. Verify the TV again.', undefined, true);
const client = 'Scrypted';

// Herald serves one Content-Length delimited JSON response per TLS connection.
// No HTTP bytes (including the pairing code) leave until the peer key matches.
async function exchange<T>(
  target: Address,
  route: string,
  identity?: Identity,
  token?: string,
  body?: object,
  method = body ? 'POST' : 'GET',
  signal?: AbortSignal,
  timeout = 5000,
) {
  if (!identity && (route !== 'info' || token || body)) throw changed();
  if (!/^[a-zA-Z0-9_./?=&-]+$/.test(route)) throw invalid();
  const bytes = Buffer.from(body ? JSON.stringify(body) : '');
  if (bytes.length > (route === 'cards' ? 1572864 : 65536))
    throw new HeraldError('Herald request too large.');
  const socket = connect({
    host: target.host,
    port: target.port,
    minVersion: 'TLSv1.2',
    rejectUnauthorized: false,
  });
  const cancel = () => socket.destroy(new HeraldError('TV request cancelled.'));
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => socket.destroy(new HeraldError('TV request timed out.')), timeout);
  try {
    if (signal?.aborted) throw new HeraldError('TV request cancelled.');
    await once(socket, 'secureConnect');
    const cert = socket.getPeerX509Certificate();
    if (!cert) throw changed();
    const fingerprint = digest(cert.raw, 'hex');
    const pin = digest(cert.publicKey.export({ type: 'spki', format: 'der' }), 'base64');
    if (identity && pin !== identity.pin) throw changed();
    const host = isIP(target.host) === 6 ? '[' + target.host + ']' : target.host;
    const headers = [
      method + ' /v1/' + route + ' HTTP/1.1',
      'Host: ' + host + ':' + target.port,
      'Connection: close',
      'Content-Type: application/json',
      'Content-Length: ' + bytes.length,
    ];
    if (token) headers.push('Authorization: Bearer ' + token);
    socket.write(headers.join('\r\n') + '\r\n\r\n');
    if (bytes.length) socket.write(bytes);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of socket) {
      total += chunk.length;
      if (total > 2097152) throw invalid();
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks);
    const split = raw.indexOf('\r\n\r\n');
    if (split < 0 || split > 16384) throw invalid();
    const header = raw.subarray(0, split).toString('ascii');
    const code = Number(/^HTTP\/1\.[01] (\d{3}) /.exec(header)?.[1]);
    const content = raw.subarray(split + 4);
    if (!code || Number(/^Content-Length: (\d+)\r?$/im.exec(header)?.[1]) !== content.length)
      throw invalid();
    if (code !== 200)
      throw new HeraldError(
        'Herald HTTP ' + code + (code === 402 ? ' (Pro required)' : ''),
        code,
        !!token && [401, 403].includes(code),
      );
    const result = JSON.parse(content.toString());
    if (result?.ok !== true) throw invalid();
    return { result: result as T, fingerprint, pin };
  } catch (error) {
    if (error instanceof HeraldError) throw error;
    throw new HeraldError(
      signal?.aborted ? 'TV request cancelled.' : 'TV connection or response failed.',
    );
  } finally {
    signal?.removeEventListener('abort', cancel);
    clearTimeout(timer);
    socket.destroy();
  }
}

export async function inspect(target: Address, signal?: AbortSignal) {
  async function read(expected?: Identity) {
    const { result, pin, fingerprint } = await exchange<{
      id: string;
      app: string;
      api: number;
      tls: boolean;
      cert_sha256: string;
      pin_sha256: string;
      name: string;
    }>(target, 'info', expected, undefined, undefined, 'GET', signal);
    if (
      result.app !== 'herald' ||
      result.api !== 2 ||
      result.tls !== true ||
      result.cert_sha256 !== fingerprint ||
      result.pin_sha256 !== pin ||
      !/^([a-f0-9]{8}-([a-f0-9]{4}-){3}[a-f0-9]{12})$/i.test(result.id)
    )
      throw invalid();
    if (expected && (result.id !== expected.id || fingerprint !== expected.fingerprint))
      throw changed();
    return { ...target, id: result.id, pin, fingerprint };
  }
  return read(await read());
}
export function verifyFingerprint(tv: Identity, entered: string) {
  if (tv.fingerprint.slice(0, 16) !== entered.replace(/\s/g, '').toLowerCase())
    throw new HeraldError('Fingerprint did not match.');
}
export class HeraldClient implements Api {
  private abort = new AbortController();
  constructor(
    readonly tv: Identity,
    private token?: string,
    private health?: (ok: boolean, suspended: boolean) => void,
  ) {}
  close() {
    this.abort.abort();
  }
  get paired() {
    return !!this.token;
  }
  async start() {
    await exchange(
      this.tv,
      'pair/start',
      this.tv,
      undefined,
      { client },
      'POST',
      this.abort.signal,
    );
  }
  async finish(code: string) {
    if (!/^\d{6}$/.test(code)) throw new HeraldError('Enter all six digits.');
    const { result } = await exchange<{ token: string; id: string }>(
      this.tv,
      'pair/finish',
      this.tv,
      undefined,
      { client, code },
      'POST',
      this.abort.signal,
    );
    if (result.id !== this.tv.id || !/^[a-zA-Z0-9_-]{43}$/.test(result.token)) throw changed();
    this.token = result.token;
    await this.status();
    return result.token;
  }
  async request<T>(
    route: string,
    body?: object,
    method?: string,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!this.token || this.abort.signal.aborted)
      throw new HeraldError('Pair this TV first.', undefined, true);
    const stop = signal ? AbortSignal.any([signal, this.abort.signal]) : this.abort.signal;
    try {
      const { result } = await exchange<T>(
        this.tv,
        route,
        this.tv,
        this.token,
        body,
        method,
        stop,
        route.startsWith('events?') ? 30000 : 5000,
      );
      if (route === 'status' && (result as Status).id !== this.tv.id) throw changed();
      this.health?.(true, false);
      return result;
    } catch (error) {
      if (!stop.aborted) {
        const permanent = error instanceof HeraldError && error.permanent;
        if (permanent) this.close();
        if (permanent || !(error instanceof HeraldError && error.code))
          this.health?.(false, permanent);
      }
      throw error;
    }
  }
  async status() {
    const s = await this.request<Status>('status');
    if (!s.stream || !Number.isSafeInteger(s.event_seq) || s.event_seq < 0) throw invalid();
    return s;
  }
}
