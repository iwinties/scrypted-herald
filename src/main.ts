import sdk, {
  ScryptedDeviceBase,
  ScryptedDeviceType as Type,
  ScryptedInterface as Iface,
  type DeviceProvider,
  type DeviceCreator,
  type DeviceCreatorSettings,
  type Setting,
  type Settings,
  type SettingValue,
  type OnOff,
  type Notifier,
  type NotifierOptions,
  type BinarySensor,
  type Online,
} from '@scrypted/sdk';
import { createHash } from 'crypto';
import { address, HeraldClient, inspect, verifyFingerprint, type Identity } from './client';
import { browse } from './discovery';
import { PulseQueue } from './events';
import { matching, ring } from './group';
import { Target, randomId, type Media } from './notifier';
import { configure, type Profiles, type Profile } from './profiles';

const { deviceManager, mediaManager } = sdk;
type TV = { kind: 'tv'; name: string; identity: Identity; token?: string; profiles: Profiles };
type Group = {
  kind: 'group';
  name: string;
  members: string[];
  profile: string;
  replies: Profile['replies'];
};
type Config = TV | Group;
const option = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const sensorId = (owner: string, name: string, key: string) =>
  [owner, 'reply', name, key].join(':');
const monitorId = (nativeId: string) =>
  'sc_watch_' + createHash('sha256').update(nativeId).digest('hex').slice(0, 32);

class ReplySensor extends ScryptedDeviceBase implements BinarySensor {
  readonly pulses = new PulseQueue((high) => {
    this.binaryState = high;
  });
  constructor(id: string) {
    super(id);
    this.binaryState = false;
  }
  close() {
    this.pulses.close();
  }
}

class MonitorSwitch extends ScryptedDeviceBase implements OnOff {
  readonly cardId: string;
  private busy = false;
  constructor(
    id: string,
    private tv: Television,
    private key: string,
  ) {
    super(id);
    this.cardId = monitorId(id);
  }
  async turnOn() {
    if (this.busy) throw new Error('Monitor is changing state.');
    this.busy = true;
    try {
      const p = this.tv.config.profiles[this.key];
      if (!p?.streams) throw new Error('Monitor profile removed.');
      await this.tv.target.monitor(this.cardId, this.key, p, () => {
        if (deviceManager.getNativeIds().includes(this.nativeId)) this.on = false;
      });
      await this.tv.refresh();
    } finally {
      this.busy = false;
    }
  }
  async turnOff() {
    if (this.busy) throw new Error('Monitor is changing state.');
    this.busy = true;
    try {
      await this.tv.target.clear(this.cardId);
      this.on = false;
    } finally {
      this.busy = false;
    }
  }
  close() {
    this.tv.target.worker.forget(this.cardId);
  }
}

class Television extends ScryptedDeviceBase implements Notifier, Settings, Online {
  client!: HeraldClient;
  target!: Target;
  private verified = false;
  private locked = false;
  private busy = false;
  private interval: NodeJS.Timeout;
  constructor(
    id: string,
    readonly config: TV,
    private hub: HeraldProvider,
  ) {
    super(id);
    this.connect();
    this.interval = setInterval(() => {
      if (this.config.token && !this.locked) void this.refresh().catch(() => {});
    }, 60000);
  }
  private connect() {
    this.locked = false;
    this.verified = false;
    this.client = new HeraldClient(this.config.identity, this.config.token, (online, locked) => {
      this.online = online;
      if (locked) {
        this.locked = true;
        this.target.worker.close();
      }
    });
    this.target = new Target(
      this.client,
      (p, b) => this.hub.pulse(this.nativeId!, p, b),
      (msg) => this.console.warn(msg),
    );
    this.online = false;
  }
  async refresh() {
    const status = await this.client.status();
    for (const [key, p] of Object.entries(this.config.profiles)) {
      if (!p.streams) continue;
      const child = this.hub.monitor(this.nativeId!, key);
      if (child) child.on = !!status.active_monitors?.some((m) => m.id === child.cardId);
    }
  }
  async getSettings(): Promise<Setting[]> {
    const { identity, token, profiles } = this.config;
    const fields: Setting[] = [
      {
        key: 'address',
        title: 'TV address',
        value:
          (identity.host.includes(':') ? '[' + identity.host + ']' : identity.host) +
          ':' +
          identity.port,
        description: 'Changes must match this TV’s UUID and pinned key.',
      },
      {
        key: 'fingerprint',
        title: 'TV fingerprint',
        value: identity.fingerprint.slice(0, 16).toUpperCase().match(/.{4}/g)!.join(' '),
        readonly: true,
      },
    ];
    if (!token) {
      fields.push({
        key: 'verify',
        title: 'Verify TV',
        description:
          'Enter the 16 fingerprint characters shown on the TV to allow full-access pairing.',
      });
      if (this.verified)
        fields.push(
          { key: 'start', title: 'Show pairing code on TV', type: 'button' },
          {
            key: 'code',
            title: 'Pair with six-digit code',
            type: 'password',
            description: 'Use the TV code within two minutes. Keep any leading zeros.',
          },
        );
      return fields;
    }
    if (!this.locked) {
      fields.push({ key: 'test', title: 'Send test notification', type: 'button' });
      try {
        const [looks, categories] = await Promise.all([
          this.client.request<{ looks: { id: string }[] }>('looks'),
          this.client.request<{ categories: { id: string }[] }>('categories'),
        ]);
        for (const [k, entries] of [
          ['look', looks.looks],
          ['category', categories.categories],
        ] as const) {
          fields.push({
            key: k,
            title: k === 'look' ? 'Default Look' : 'Default category',
            choices: ['(inherit)', ...entries.map((x) => x.id)],
            value: profiles.default?.[k] ?? '(inherit)',
          });
        }
      } catch {
        /* Keep the rest of settings available when the TV is offline. */
      }
      fields.push(
        {
          key: 'sound',
          title: 'Default sound',
          choices: ['(inherit)', 'none', 'chime', 'speech'],
          value: profiles.default?.sound ?? '(inherit)',
        },
        {
          key: 'camera',
          type: 'password',
          title: 'Default camera',
          description:
            'Enter a TV-reachable RTSP or RTSPS address, or an HTTP(S) WHEP endpoint. Saved URLs stay hidden.',
        },
      );
      if (profiles.default?.video)
        fields.push(
          {
            key: 'doorbell',
            type: 'boolean',
            title: 'Doorbell replies',
            value: !!profiles.default.replies?.length,
            description:
              'Enable Coming and Leave it. Changing this replaces any custom default replies.',
          },
          { key: 'clearCamera', type: 'button', title: 'Remove default camera and replies' },
        );
      fields.push(
        {
          key: 'configured',
          title: 'Saved profiles',
          readonly: true,
          value: Object.keys(profiles).join(', ') || 'Text only',
        },
        {
          key: 'profiles',
          type: 'password',
          title: 'Replace profiles (JSON)',
          description:
            'Paste a complete profile map. Saved camera addresses are never displayed. Use {} to reset.',
        },
      );
    }
    fields.push(
      { key: 'revoke', title: 'Revoke pairing on TV', type: 'button' },
      {
        key: 'forget',
        title: 'Forget local pairing',
        type: 'button',
        description: 'If unreachable, also remove Scrypted from Pairing & clients on the TV.',
      },
    );
    return fields;
  }
  async putSetting(key: string, value: SettingValue) {
    if (this.busy) throw new Error('Finish the previous TV setting first.');
    this.busy = true;
    try {
      const input = option(value);
      const c = this.config;
      if (key === 'address') {
        const next = await inspect(address(input), this.hub.signal);
        if (next.id !== c.identity.id || next.pin !== c.identity.pin)
          throw new Error('Different TV or key. Add it separately.');
        this.disconnect();
        c.identity = next;
        this.connect();
      } else if (key === 'verify' && !c.token) {
        this.verified = false;
        verifyFingerprint(c.identity, input);
        this.verified = true;
      } else if (key === 'start' && this.verified && !c.token) await this.client.start();
      else if (key === 'code' && this.verified && !c.token) {
        try {
          c.token = await this.client.finish(input);
        } catch (error) {
          if (this.client.paired) {
            this.disconnect();
            this.connect();
          }
          throw error;
        }
        this.verified = false;
      } else if ((key === 'revoke' || key === 'forget') && c.token) {
        if (key === 'revoke') {
          for (const [name, p] of Object.entries(c.profiles))
            if (p.streams) await this.target.clear(monitorId(this.nativeId + ':monitor:' + name));
          await this.client.request('clients/self', undefined, 'DELETE');
        }
        this.disconnect();
        delete c.token;
        this.connect();
      } else if (key === 'test' && c.token)
        await this.sendNotification('Herald TV', { body: 'Connected to Scrypted' });
      else if (
        c.token &&
        ['profiles', 'look', 'category', 'sound', 'camera', 'clearCamera', 'doorbell'].includes(key)
      ) {
        const next = configure(c.profiles, key, typeof value === 'boolean' ? value : input);
        if (next.default?.streams) throw new Error('Use a named profile for monitors.');
        for (const [name, p] of Object.entries(c.profiles)) {
          if (p.streams && JSON.stringify(next[name]) !== JSON.stringify(p))
            await this.target.clear(monitorId(this.nativeId + ':monitor:' + name));
        }
        this.target.worker.forgetCards();
        c.profiles = next;
      } else throw new Error('Setting unavailable. Verify the TV and pairing state.');
      this.hub.save(this.nativeId!, c);
      await this.hub.sync(this.nativeId!, c);
      await this.onDeviceEvent(Iface.Settings, undefined);
    } finally {
      this.busy = false;
    }
  }
  async sendNotification(title: string, options?: NotifierOptions, media?: Media, icon?: Media) {
    if (!this.config.token) throw new Error('Pair this TV first.');
    await this.target.notify(this.config.profiles, title, options, media ?? icon, (m) =>
      mediaManager.convertMediaObjectToBuffer(m, 'image/jpeg'),
    );
  }
  private disconnect() {
    this.target.worker.close();
    this.client.close();
  }
  close() {
    clearInterval(this.interval);
    this.disconnect();
  }
}

class GroupNotifier extends ScryptedDeviceBase implements Notifier {
  private lifecycle = new AbortController();
  constructor(
    id: string,
    private config: Group,
    private hub: HeraldProvider,
  ) {
    super(id);
  }
  async sendNotification(title: string, options?: NotifierOptions) {
    const { members, profile, replies } = this.config;
    if (options?.data?.herald?.profile !== undefined && options.data.herald.profile !== profile)
      throw new Error('This group uses a fixed camera profile.');
    const targets = this.hub.members(members, profile);
    if (JSON.stringify(targets[0].profile?.replies) !== JSON.stringify(replies))
      throw new Error('Group replies changed. Recreate the group.');
    await ring(
      targets,
      profile,
      title,
      options,
      (p, b) => this.hub.pulse(this.nativeId!, p, b),
      this.lifecycle.signal,
    );
  }
  close() {
    this.lifecycle.abort();
  }
}

type Child = Television | GroupNotifier | MonitorSwitch | ReplySensor;
class HeraldProvider extends ScryptedDeviceBase implements DeviceProvider, DeviceCreator {
  private devices = new Map<string, Child>();
  private lifetime = new AbortController();
  get signal() {
    return this.lifetime.signal;
  }
  constructor() {
    super();
    this.systemDevice = { deviceCreator: 'Herald TV or reply group' };
    for (const id of deviceManager.getNativeIds()) {
      if (!id || !id.startsWith('tv-') || id.includes(':')) continue;
      const tv = this.device(id);
      if (tv instanceof Television && tv.config.token) void tv.refresh().catch(() => {});
    }
  }
  private read(id: string): Config | undefined {
    const raw = this.storage.getItem(id);
    return raw ? JSON.parse(raw) : undefined;
  }
  save(id: string, c: Config) {
    this.storage.setItem(id, JSON.stringify(c));
  }
  private tvs() {
    return deviceManager.getNativeIds().flatMap((id) => {
      if (!id || id.includes(':')) return [];
      const c = this.read(id);
      return c?.kind === 'tv' && c.token
        ? [{ name: c.name + ' (' + id.slice(3, 11) + ')', id }]
        : [];
    });
  }
  async getCreateDeviceSettings(): Promise<Setting[]> {
    let choices: string[] = [];
    try {
      choices = await browse(this.signal);
    } catch {
      /* Manual creation also works without multicast. */
    }
    const fields: Setting[] = [
      { key: 'name', title: 'Name', placeholder: 'Living room' },
      {
        key: 'address',
        title: 'TV address',
        description: 'Select a discovered TV or enter host:port. Leave blank for a group.',
        choices,
        combobox: true,
      },
    ];
    const tvs = this.tvs();
    if (tvs.length >= 2)
      fields.push(
        {
          key: 'members',
          title: 'Shared reply group members',
          multiple: true,
          choices: tvs.map((t) => t.name),
        },
        { key: 'profile', title: 'Group camera profile', placeholder: 'default' },
      );
    return fields;
  }
  private creating = false;
  async createDevice(settings: DeviceCreatorSettings) {
    if (this.creating) throw new Error('Another TV is being added.');
    this.creating = true;
    try {
      const name = option(settings.name);
      if (!name || name.length > 64) throw new Error('Choose a name of 1 to 64 characters.');
      const selected = settings.members;
      let id: string, c: Config;
      if (Array.isArray(selected) && selected.length) {
        if (option(settings.address)) throw new Error('Choose a TV address or a group.');
        const choices = this.tvs();
        const members = selected.map((v) => choices.find((t) => t.name === v)?.id ?? '');
        const profile = option(settings.profile) || 'default';
        const targets = this.members(members, profile);
        matching(targets);
        c = { kind: 'group', name, members, profile, replies: targets[0].profile.replies };
        id = 'group-' + randomId();
      } else {
        const identity = await inspect(address(option(settings.address)), this.signal);
        id = 'tv-' + identity.id;
        if (this.read(id)) throw new Error('TV already added. Edit its address in Settings.');
        c = { kind: 'tv', name, identity, profiles: {} };
      }
      this.save(id, c);
      let discovered: string;
      try {
        discovered = await deviceManager.onDeviceDiscovered({
          nativeId: id,
          name,
          type: Type.Notifier,
          interfaces:
            c.kind === 'tv' ? [Iface.Notifier, Iface.Settings, Iface.Online] : [Iface.Notifier],
        });
      } catch (e) {
        this.storage.removeItem(id);
        throw e;
      }
      await this.sync(id, c);
      return discovered;
    } finally {
      this.creating = false;
    }
  }
  members(ids: string[], key: string) {
    return ids.map((id) => {
      const tv = this.device(id);
      if (
        !(tv instanceof Television) ||
        !tv.config.token ||
        !Object.hasOwn(tv.config.profiles, key)
      )
        throw new Error('Missing paired TV or camera profile.');
      return { target: tv.target, profile: tv.config.profiles[key] };
    });
  }
  async sync(id: string, c: Config) {
    const wanted = new Map<string, { name: string; type: Type; interfaces: string[] }>();
    const profiles: Profiles =
      c.kind === 'group' ? { [c.profile]: { replies: c.replies } } : c.token ? c.profiles : {};
    for (const [key, p] of Object.entries(profiles)) {
      const prefix = c.name + ' · ' + key;
      if (p.streams)
        wanted.set(id + ':monitor:' + key, {
          name: prefix,
          type: Type.Switch,
          interfaces: [Iface.OnOff],
        });
      for (const r of p.replies ?? [])
        wanted.set(sensorId(id, key, r.id), {
          name: prefix + ' · ' + r.label,
          type: Type.Sensor,
          interfaces: [Iface.BinarySensor],
        });
    }
    for (const [nativeId, d] of wanted) await deviceManager.onDeviceDiscovered({ nativeId, ...d });
    for (const nativeId of deviceManager.getNativeIds())
      if (nativeId?.startsWith(id + ':') && !wanted.has(nativeId))
        await deviceManager.onDeviceRemoved(nativeId);
  }
  private device(id: string): Child | undefined {
    if (this.devices.has(id)) return this.devices.get(id);
    const [owner, kind, key] = id.split(':');
    const c = this.read(owner);
    if (!c) return;
    let d: Child;
    if (!kind) d = c.kind === 'tv' ? new Television(id, c, this) : new GroupNotifier(id, c, this);
    else if (kind === 'reply') d = new ReplySensor(id);
    else d = new MonitorSwitch(id, this.device(owner) as Television, key);
    this.devices.set(id, d);
    return d;
  }
  monitor(owner: string, key: string) {
    const id = owner + ':monitor:' + key;
    if (deviceManager.getNativeIds().includes(id)) return this.device(id) as MonitorSwitch;
  }
  pulse(owner: string, key: string, button: string) {
    const id = sensorId(owner, key, button);
    if (!deviceManager.getNativeIds().includes(id)) return false;
    return (this.device(id) as ReplySensor).pulses.pulse();
  }
  async getDevice(nativeId: string) {
    return this.device(nativeId);
  }
  async releaseDevice(_id: string, nativeId: string | undefined) {
    if (!nativeId) {
      this.lifetime.abort();
      for (const d of this.devices.values()) d.close();
      this.devices.clear();
      return;
    }
    this.devices.get(nativeId)?.close();
    this.devices.delete(nativeId);
    if (!nativeId.includes(':')) {
      this.storage.removeItem(nativeId);
      for (const id of deviceManager.getNativeIds())
        if (id?.startsWith(nativeId + ':')) await deviceManager.onDeviceRemoved(id);
    }
  }
}
export default HeraldProvider;
