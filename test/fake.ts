import type { Api, Status } from '../src/client';
import { Target } from '../src/notifier';
import type { Profile } from '../src/profiles';

export const camera: Profile = {
  video: { url: 'rtsp://camera.invalid/front' },
  replies: [{ id: 'coming', label: 'Coming', icon: 'mdi:check' }],
};
export function fake() {
  const status: Status = {
    id: 'tv',
    stream: 'abc',
    event_seq: 5,
    pro: true,
    style_v4: true,
    floating_icons_v1: true,
    max_card_buttons: 6,
    button_receipts_v1: true,
    shared_replies_v1: true,
  };
  const calls: { route: string; body: any; method?: string }[] = [];
  const replies: string[] = [];
  const warnings: string[] = [];
  const control = {
    respond: (route: string, body: any): unknown => ({
      state: 'showing',
      event_seq: 6,
      applied: true,
    }),
  };
  const api: Api = {
    async status() {
      return status;
    },
    async request<T>(route: string, body?: object, method?: string, signal?: AbortSignal) {
      if (route.startsWith('events?'))
        return new Promise<T>((_, reject) =>
          signal?.addEventListener('abort', () => reject(Error('cancelled')), { once: true }),
        );
      calls.push({ route, body, method });
      return (await control.respond(route, body)) as T;
    },
  };
  const target = new Target(
    api,
    (_p, b) => !!replies.push(b),
    (s) => warnings.push(s),
  );
  function press(fields: object = {}) {
    const card = calls.findLast((c) => ['monitors', 'cards'].includes(c.route))!.body;
    const event = {
      id: card.id,
      reply_session: card.reply_session,
      seq: 7,
      button: 'coming',
      type: 'card.button',
      receipt: 'h_' + 'b'.repeat(32),
      ...fields,
    };
    target.worker.accept({ stream: status.stream, events: [event], seq: event.seq });
  }
  return { target, calls, status, control, press, replies, warnings, profile: camera };
}
