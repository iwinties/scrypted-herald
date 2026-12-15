import type { NotifierOptions } from '@scrypted/sdk';
import type { Admission } from './client';
import { card, randomId, admitted, type Target, type Pulse } from './notifier';
import type { Profile } from './profiles';
import type { Press } from './events';

export interface Member {
  target: Target;
  profile: Profile;
}
export function matching(members: Member[]) {
  if (
    members.length < 2 ||
    members.length > 8 ||
    new Set(members.map((m) => m.target)).size !== members.length
  )
    throw new Error('Select two to eight different TVs.');
  const signature = (p: Profile) => JSON.stringify(p.replies?.map((r) => [r.id, r.label, r.icon]));
  for (const { profile: p } of members) {
    if (!p?.video || !p.replies?.length || signature(p) !== signature(members[0].profile))
      throw new Error('Use a camera profile with identical replies on every TV.');
  }
}
export async function ring(
  members: Member[],
  name: string,
  title: string,
  options: NotifierOptions | undefined,
  pulse: Pulse,
  signal: AbortSignal,
) {
  matching(members);
  const id = 'sc_' + randomId(),
    session = 'r_' + randomId();
  const data = await Promise.all(
    members.map(async ({ target, profile }) => {
      const status = await target.api.status();
      if (!status.pro || !status.shared_replies_v1 || !status.button_receipts_v1)
        throw new Error('Shared replies require Herald Pro on each TV.');
      return {
        status,
        target,
        payload: { ...card(profile, status, id, title, options), reply_session: session },
      };
    }),
  );
  signal.throwIfAborted();
  const expires = Date.now() + 90000;
  let reserved = false;
  const retire = () => data.forEach((d) => d.target.worker.forget(id));
  async function handle(winner: Target, event: Press, current: () => boolean) {
    if (!event.receipt || reserved || Date.now() >= expires || signal.aborted) return;
    // Reserve synchronously, before any I/O. An ambiguous claim consumes this ring.
    reserved = true;
    const peers = data.filter((d) => d.target !== winner);
    const send = (t: Target, phase: string) =>
      t.api.request<{ applied: boolean }>('buttons/reply', {
        id,
        reply_session: session,
        phase,
        ...(t === winner ? { receipt: event.receipt } : { room: 'Another TV' }),
      });
    try {
      const claim = await send(winner, 'claim');
      if (claim.applied !== true) return;
      await Promise.allSettled(peers.map((d) => send(d.target, 'pending')));
      if (signal.aborted || Date.now() >= expires || !current() || !pulse(name, event.button))
        return;
      await Promise.allSettled(data.map((d) => send(d.target, 'confirmed')));
    } finally {
      retire();
    }
  }
  // Hold even early presses until all copies have been accepted.
  const offers = [];
  try {
    for (const d of data)
      offers.push(
        d.target.worker.register(d.status, {
          id,
          session,
          buttons: members[0].profile.replies!.map((r) => r.id),
          lifetime: 90000,
          handle: (e, c) => handle(d.target, e, c),
        }),
      );
  } catch (error) {
    retire();
    throw error;
  }
  const results = await Promise.allSettled(
    data.map((d) => d.target.api.request<Admission>('cards', d.payload)),
  );
  try {
    signal.throwIfAborted();
    const cursors = results.map((r) => {
      if (r.status === 'rejected') throw r.reason;
      admitted(r.value);
      return r.value.event_seq;
    });
    offers.forEach((o, i) => o.admit(cursors[i]));
  } catch (e) {
    retire();
    await Promise.allSettled(data.map((d) => d.target.clear(id)));
    throw e;
  }
}
