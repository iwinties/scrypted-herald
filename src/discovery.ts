import { Bonjour } from 'bonjour-service';
import { isIPv4 } from 'net';
import { setTimeout as wait } from 'timers/promises';

export async function browse(signal: AbortSignal) {
  const results = new Set<string>();
  const mdns = new Bonjour({}, () => {});
  try {
    const browser = mdns.find({ type: 'herald', protocol: 'tcp' }, (service) => {
      const address = service.addresses?.find(isIPv4);
      if (address && results.size < 64) results.add(address + ':' + service.port);
    });
    try {
      await wait(5000, undefined, { signal });
    } finally {
      browser.stop();
    }
  } finally {
    mdns.destroy();
  }
  return [...results].sort();
}
