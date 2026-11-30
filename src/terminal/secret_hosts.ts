// The devices a member agreed his saved passwords may be typed into, in the bot that runs on the Hub's machine. An SSH console has a
// host key he confirmed before anything was sent; a Telnet console has nothing to confirm, and the model can name any address, so a
// saved password goes into one only for a device he said yes to for that password. The agreements are kept beside his device
// profiles and trusted host keys, in his own folder on the host and never in his workspace, where the model could write them. What
// is kept is the name of the secret and the device (`host:port`), never a value. The file is read for each question and each yes,
// since two conversations of one member may run at once and a yes given in one is his in the other.
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { readJson, VARIABLE_NAME, writePrivateJson } from '../settings.js';

export const SECRET_HOSTS_FILE = 'terminal-secret-hosts.json';
/** The most agreements one member keeps: past it the oldest go, and the next use of one asks again. */
const MAX_AGREEMENTS = 1000;

interface Agreement {
  secret: string;
  host: string;
}

const hostOf = (host: string): string => host.trim().toLowerCase();

export class SecretHosts {
  constructor(private readonly file: string) {}
  /** What he agreed to, oldest first. A file that cannot be read agrees to nothing. */
  private read(): Agreement[] {
    try {
      if (!existsSync(this.file)) return [];
      const saved = readJson(this.file) as { agreed?: Partial<Agreement>[] };
      return (Array.isArray(saved?.agreed) ? saved.agreed : []).flatMap(
        (entry) =>
          typeof entry?.secret === 'string' &&
          VARIABLE_NAME.test(entry.secret) &&
          typeof entry.host === 'string' &&
          hostOf(entry.host)
            ? [{ secret: entry.secret, host: hostOf(entry.host) }]
            : [],
      );
    } catch {
      return [];
    }
  }
  /** Whether he said yes to typing this secret into this device. */
  agreed(secret: string, host: string): boolean {
    return this.read().some(
      (entry) => entry.secret === secret && entry.host === hostOf(host),
    );
  }
  /** Keeps his yes for this secret on this device. */
  agree(secret: string, host: string): void {
    if (!VARIABLE_NAME.test(secret) || !hostOf(host)) return;
    // Moved to the end: the ones dropped at the limit are the ones used longest ago
    const kept = this.read().filter(
      (entry) => entry.secret !== secret || entry.host !== hostOf(host),
    );
    kept.push({ secret, host: hostOf(host) });
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writePrivateJson(this.file, { agreed: kept.slice(-MAX_AGREEMENTS) });
  }
}
