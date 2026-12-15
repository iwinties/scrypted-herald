import { setTimeout as wait } from 'timers/promises';
import { HeraldError, type Api, type Status } from './client';

export interface Press {
  id: string;
  button: string;
  receipt?: string;
  reply_session?: string;
  mode?: string;
  stream_index?: number;
}
interface Event extends Press {
  seq: number;
  type: string;
}
export interface Batch {
  stream: string;
  seq: number;
  events: Event[];
  reset?: boolean;
  gap?: boolean;
}
interface Registration {
  id: string;
  buttons: string[];
  session?: string;
  mode?: string;
  feeds?: number;
  lifetime?: number;
  handle: (event: Press, current: () => boolean) => Promise<void>;
  ended?: () => void;
}
interface Offer extends Registration {
  floor: number;
  pending?: Event[];
  timer?: NodeJS.Timeout;
}

export class ReplyWorker {
  private active = new Map<string, Offer>();
  private stream = '';
  private cursor = 0;
  private run?: AbortController;
  constructor(private api: Api) {}
  forget(id: string) {
    const item = this.active.get(id);
    if (!item) return;
    clearTimeout(item.timer);
    this.active.delete(id);
    if (!this.active.size) {
      this.run?.abort();
      this.run = undefined;
    }
    item.ended?.();
  }
  forgetCards() {
    for (const item of this.active.values()) if (!item.mode) this.forget(item.id);
  }
  close() {
    for (const id of this.active.keys()) this.forget(id);
  }
  register(status: Status, entry: Registration) {
    if (this.stream !== status.stream) this.close();
    if (this.active.has(entry.id)) this.forget(entry.id);
    if (this.active.size >= 64) throw new Error('Too many active Herald cards.');
    const item: Offer = { ...entry, floor: status.event_seq, pending: [] };
    this.active.set(item.id, item);
    if (entry.lifetime) item.timer = setTimeout(() => this.forget(item.id), entry.lifetime).unref();
    if (!this.run) {
      this.cursor = status.event_seq;
      this.stream = status.stream;
      this.run = new AbortController();
      void this.poll(this.run.signal);
    }
    const current = () => this.active.get(item.id) === item;
    return {
      abort: () => {
        if (current()) this.forget(item.id);
      },
      admit: (seq?: number) => {
        if (!current()) throw new Error('Herald event stream changed during admission.');
        item.floor = Math.max(item.floor, seq ?? 0);
        const queue = item.pending!;
        item.pending = undefined;
        for (const event of queue) this.dispatch(event);
      },
    };
  }
  private dispatch(event: Event) {
    const item = this.active.get(event.id);
    if (!item || event.seq <= item.floor) return;
    if (item.pending) {
      if (item.pending.length === 256) this.forget(item.id);
      else item.pending.push(event);
      return;
    }
    if (['card.ended', 'card.skipped'].includes(event.type)) {
      this.forget(item.id);
      return;
    }
    if (
      event.type !== 'card.button' ||
      !item.buttons.includes(event.button) ||
      event.reply_session !== item.session ||
      event.mode !== item.mode
    )
      return;
    if (
      item.mode &&
      (!Number.isInteger(event.stream_index) ||
        event.stream_index! < 0 ||
        event.stream_index! >= item.feeds!)
    )
      return;
    if (event.receipt !== undefined && !/^h_[a-f0-9]{32}$/.test(event.receipt)) return;
    const current = () => this.active.get(item.id) === item;
    void item.handle(event, current).catch(() => {
      /* Never replay an ambiguous handoff. */
    });
  }
  accept(batch: Batch) {
    if (
      batch.stream !== this.stream ||
      batch.reset ||
      batch.gap ||
      !Number.isSafeInteger(batch.seq) ||
      batch.seq < this.cursor ||
      !Array.isArray(batch.events)
    ) {
      this.close();
      return;
    }
    for (const e of batch.events) {
      if (!Number.isSafeInteger(e.seq) || e.seq <= this.cursor || e.seq > batch.seq) continue;
      this.cursor = e.seq;
      this.dispatch(e);
    }
    this.cursor = batch.seq;
  }
  private async poll(signal: AbortSignal) {
    let delay = 1000;
    while (!signal.aborted) {
      try {
        const response = await this.api.request<Batch>(
          'events?after=' + this.cursor + '&wait=25',
          undefined,
          'GET',
          signal,
        );
        if (signal.aborted) return;
        this.accept(response);
        delay = 1000;
      } catch (e) {
        if (signal.aborted) return;
        if (e instanceof HeraldError && e.permanent) {
          this.close();
          return;
        }
        await wait(Math.min(30000, delay * (1 + Math.random() / 2)), undefined, { signal }).catch(
          () => {},
        );
        delay = Math.min(30000, delay * 2);
      }
    }
  }
}

export class PulseQueue {
  private waiting = 0;
  private timer?: NodeJS.Timeout;
  private closed = false;
  constructor(private set: (high: boolean) => void) {}
  pulse() {
    if (this.closed || this.waiting >= 16) return false;
    this.waiting++;
    if (!this.timer) this.next();
    return true;
  }
  private next() {
    this.timer = undefined;
    if (!this.waiting || this.closed) return;
    this.waiting--;
    this.set(true);
    this.timer = setTimeout(() => {
      this.set(false);
      this.timer = setTimeout(() => this.next(), 100);
    }, 500);
  }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
}
