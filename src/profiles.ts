import { isIP } from 'net';
import type { Status } from './client';

export type Source = {
  url?: string;
  whep?: string;
  snapshot?: string;
  mjpeg?: string;
  cert_sha256?: string;
};
export type Reply = { id: string; label: string; icon: string };
export interface Profile {
  video?: Source;
  streams?: Source[];
  mode?: 'single' | 'rotate' | 'wall';
  replies?: Reply[];
  look?: string;
  category?: string;
  sound?: 'none' | 'chime' | 'speech';
  icon?: string;
  duration?: number;
}
export type Profiles = Record<string, Profile>;
const key = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,31}$/;
const mdi = /^mdi:[a-z0-9-]{1,64}$/;
function check(ok: unknown, field: string): asserts ok {
  if (!ok) throw new Error('Invalid ' + field + ' in Herald profiles.');
}
function record(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function source(s: Source) {
  check(
    record(s) &&
      Object.keys(s).every((k) => ['url', 'whep', 'mjpeg', 'snapshot', 'cert_sha256'].includes(k)),
    'camera fields',
  );
  const urls = [s.url, s.whep, s.mjpeg, s.snapshot].filter((v) => v !== undefined);
  const raw = urls[0];
  check(
    urls.length === 1 && typeof raw === 'string' && raw.length <= 2048 && !/[\s\\]/.test(raw),
    'camera source',
  );
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('Invalid camera URL.');
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  check(
    (s.url ? ['rtsp:', 'rtsps:'] : ['http:', 'https:']).includes(u.protocol) && host && !u.hash,
    'camera protocol',
  );
  check(
    !/(^|\.)localhost$|^127\.|^0\.0\.0\.0$|^\[::1?\]$|^\[::ffff:/.test(host) &&
      (isIP(host) || !/^([0-9.]+|0x[a-f0-9]+)$/.test(host)),
    'TV-reachable camera address',
  );
  if (s.cert_sha256 !== undefined)
    check(
      u.protocol === 'rtsps:' &&
        typeof s.cert_sha256 === 'string' &&
        /^[0-9a-f]{64}$/.test(s.cert_sha256),
      'camera certificate',
    );
}
export function parseProfiles(input: string): Profiles {
  let profiles: Profiles;
  check(input.length <= 65536, 'size');
  try {
    profiles = JSON.parse(input);
  } catch {
    throw new Error('Expected a JSON object of Herald profiles.');
  }
  check(record(profiles) && Object.keys(profiles).length <= 16, 'profile list');
  for (const [name, p] of Object.entries(profiles)) {
    check(key.test(name) && !(name in Object.prototype) && record(p), 'profile name');
    check(
      Object.keys(p).every((k) =>
        [
          'video',
          'streams',
          'mode',
          'replies',
          'look',
          'category',
          'sound',
          'icon',
          'duration',
        ].includes(k),
      ),
      'field',
    );
    for (const field of [p.look, p.category])
      if (field !== undefined)
        check(typeof field === 'string' && key.test(field), 'look or category');
    if (p.icon !== undefined) check(typeof p.icon === 'string' && mdi.test(p.icon), 'icon');
    if (p.sound !== undefined) check(['none', 'chime', 'speech'].includes(p.sound), 'sound');
    if (p.duration !== undefined)
      check(Number.isInteger(p.duration) && p.duration >= 3 && p.duration <= 90, 'duration');
    if (p.video !== undefined) source(p.video);
    if (p.streams !== undefined) {
      check(
        Array.isArray(p.streams) &&
          p.streams.length > 0 &&
          p.streams.length <= 16 &&
          !p.video &&
          !p.duration &&
          !p.sound,
        'monitor',
      );
      p.streams.forEach(source);
      check(['single', 'rotate', 'wall'].includes(p.mode ?? 'single'), 'monitor mode');
    } else check(p.mode === undefined, 'mode');
    if (p.replies !== undefined) {
      check(
        Array.isArray(p.replies) && p.replies.length <= 4 && (p.video || p.streams),
        'camera replies',
      );
      const used = new Set(['expand', 'dismiss']);
      for (const r of p.replies) {
        check(
          record(r) &&
            Object.keys(r).length === 3 &&
            typeof r.id === 'string' &&
            key.test(r.id) &&
            !used.has(r.id) &&
            typeof r.label === 'string' &&
            r.label.trim() &&
            r.label.length <= 24 &&
            typeof r.icon === 'string' &&
            mdi.test(r.icon),
          'reply',
        );
        used.add(r.id);
      }
    }
  }
  return profiles;
}
export function controls(p: Profile, s: Status) {
  const floating = s.style_v4 && s.floating_icons_v1;
  const buttons = [
    { id: 'expand', action: 'expand', label: 'Expand', icon: 'mdi:fullscreen' },
    { id: 'dismiss', action: 'dismiss', label: 'Dismiss', icon: 'mdi:close' },
    ...(p.replies ?? []).map((r) => ({ ...r, action: 'event', keep: true })),
  ];
  const limit = s.pro ? s.max_card_buttons : s.free_card_buttons;
  if (buttons.length > (limit ?? 3))
    throw new Error('Too many buttons for this TV. Expand and Dismiss count toward the limit.');
  return {
    buttons: buttons.map(({ label, ...rest }) => (floating ? rest : { label, ...rest })),
    style: floating ? { camera_buttons: 'floating', camera_icon_buttons: 'bottom_end' } : {},
  };
}

// The common one-camera setup is editable without handling a JSON document.
export function configure(profiles: Profiles, key: string, value: string | boolean) {
  if (key === 'profiles' && typeof value === 'string') return parseProfiles(value);
  const next = { ...profiles.default };
  switch (key) {
    case 'category':
    case 'look':
    case 'sound':
      if (value === '(inherit)') delete next[key];
      else Object.assign(next, { [key]: value });
      break;
    case 'camera':
      if (typeof value !== 'string' || !value) throw new Error('Enter an RTSP, RTSPS or WHEP URL.');
      next.video = /^rtsps?:\/\//i.test(value) ? { url: value } : { whep: value };
      break;
    case 'clearCamera':
      delete next.video;
      delete next.replies;
      break;
    case 'doorbell':
      if (!next.video) throw new Error('Set a camera first.');
      if (value === true || value === 'true')
        next.replies = [
          { id: 'coming', label: 'Coming', icon: 'mdi:hand-wave' },
          { id: 'leave', label: 'Leave it', icon: 'mdi:package-variant-closed' },
        ];
      else delete next.replies;
      break;
    default:
      throw new Error('Unknown profile setting.');
  }
  return parseProfiles(JSON.stringify({ ...profiles, default: next }));
}
