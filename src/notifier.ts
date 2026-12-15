import { randomBytes } from 'crypto';
import type { NotifierOptions, MediaObject } from '@scrypted/sdk';
import type { Admission, Api, Status } from './client';
import { ReplyWorker, type Press } from './events';
import { controls, type Profiles, type Profile } from './profiles';

export type Pulse = (profile: string, button: string) => boolean;
export type Media = string | MediaObject;
export type Convert = (media: MediaObject) => Promise<Buffer>;
export const randomId = () => randomBytes(16).toString('hex');

export function select(profiles: Profiles, options?: NotifierOptions) {
  const requested = options?.data?.herald?.profile;
  const name = requested === undefined ? 'default' : requested;
  if (typeof name !== 'string' || !Object.hasOwn(profiles, name)) {
    if (requested === undefined) return { name: 'default', profile: {} as Profile };
    throw new Error('Unknown Herald profile.');
  }
  const profile = profiles[name];
  if (profile.streams) throw new Error('Use the monitor switch for this profile.');
  return { name, profile };
}

export function card(
  profile: Profile,
  s: Status,
  id: string,
  title: string,
  options?: NotifierOptions,
) {
  const { look, category, video, icon } = profile;
  const { buttons, style } = video ? controls(profile, s) : { buttons: undefined, style: {} };
  const sound = options?.silent ? 'none' : profile.sound;
  return {
    id,
    title,
    message: options?.body ?? options?.bodyWithSubtitle ?? options?.subtitle ?? '',
    look,
    category,
    video,
    icon,
    buttons,
    style: {
      ...style,
      duration: profile.duration ?? (video ? 30 : 8),
      sound: sound === 'speech' ? 'none' : sound,
    },
    announce: sound === 'speech' ? { timing: 'now', chime: false } : false,
  };
}
export function admitted(result: Admission) {
  if (!['showing', 'queued', 'waiting'].includes(result.state ?? ''))
    throw new Error('The TV did not display or queue this card.');
}
export class Target {
  readonly worker: ReplyWorker;
  constructor(
    readonly api: Api,
    private pulse: Pulse,
    private warn: (message: string) => void,
  ) {
    this.worker = new ReplyWorker(api);
  }
  private async reply(name: string, s: Status, event: Press, current: () => boolean) {
    if (event.mode) {
      const detail = await this.api.request<{ stream_index: number; state: string }>(
        'cards/' + event.id,
      );
      if (detail.stream_index !== event.stream_index || detail.state !== 'showing') return;
    }
    if (!current() || !this.pulse(name, event.button)) return;
    if (s.button_receipts_v1 && event.receipt)
      await this.api.request('buttons/confirm', { receipt: event.receipt });
  }
  async notify(
    profiles: Profiles,
    title: string,
    options: NotifierOptions | undefined,
    media: Media | undefined,
    convert: Convert,
  ) {
    const { profile, name } = select(profiles, options);
    let image;
    if (media && typeof media !== 'string' && !profile.video) {
      try {
        const jpeg = await convert(media);
        if (!jpeg.length || jpeg.length > 1048576) throw new Error();
        image = { data: jpeg.toString('base64') };
      } catch {
        this.warn('Snapshot omitted. JPEG conversion failed or exceeded 1 MiB.');
      }
    }
    const s = await this.api.status(),
      id = 'sc_' + randomId();
    const payload = card(profile, s, id, title, options);
    const offer = profile.replies?.length
      ? this.worker.register(s, {
          id,
          buttons: profile.replies.map((r) => r.id),
          lifetime: 1000 * payload.style.duration,
          handle: (e, current) => this.reply(name, s, e, current),
        })
      : undefined;
    try {
      const result = await this.api.request<Admission>('cards', { ...payload, image });
      admitted(result);
      offer?.admit(result.event_seq);
      if (result.announce?.ok === false) this.warn('Card accepted but the TV refused speech.');
    } catch (e) {
      offer?.abort();
      throw e;
    }
  }
  async monitor(id: string, name: string, p: Profile, ended: () => void) {
    const s = await this.api.status();
    const mode = p.mode ?? 'single';
    const layout = controls(p, s);
    const offer = this.worker.register(s, {
      id,
      buttons: (p.replies ?? []).map((r) => r.id),
      mode,
      feeds: mode === 'wall' ? Math.ceil(p.streams!.length / 4) : p.streams!.length,
      handle: (e, current) => this.reply(name, s, e, current),
      ended,
    });
    try {
      const result = await this.api.request<Admission>('monitors', {
        id,
        mode,
        streams: p.streams,
        look: p.look,
        icon: p.icon,
        category: p.category,
        title: name,
        ...layout,
      });
      admitted(result);
      offer.admit(result.event_seq);
    } catch (e) {
      offer.abort();
      throw e;
    }
  }
  async clear(id: string) {
    await this.api.request('cards/' + id, undefined, 'DELETE');
    this.worker.forget(id);
  }
}
