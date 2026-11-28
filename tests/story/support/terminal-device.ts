// Devices for the story tests, all on loopback and all in this process: an ssh2 Server that answers a password login
// and runs lines the way a console does, a server that accepts a connection and never says a word, and a port that
// nothing listens on. Nothing here leaves the machine; every name is synthetic.
import { generateKeyPairSync } from 'node:crypto';
import {
  createServer,
  type AddressInfo,
  type Server as NetServer,
  type Socket,
} from 'node:net';
import ssh2 from 'ssh2';
import { cleanup } from '../../helpers.js';

type TestContext = Parameters<typeof cleanup>[0];

// Default-imported: ssh2 is CommonJS with loop-copied exports.
const { Server } = ssh2;

export const PASSWORD = 'sw1pass-never-shown-to-the-model';

// ssh2 reads PKCS#1 and OpenSSH keys; PKCS#8 RSA is refused. One key for every device: the host key is not what these
// tests are about, and making a key takes a moment.
const HOST_KEY = Buffer.from(
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey,
);

export interface Device {
  /** The name its console shows in the banner and the prompt. */
  name: string;
  port: number;
  /** TCP connections accepted so far, a login paused at a host key counted. */
  connections: number;
  /** Sockets open right now. */
  open(): number;
  /** Cut every open socket: the device grew tired of a wait, or the network went. */
  hangUp(): void;
  /** The user names that signed in. */
  authed: string[];
  /** Every password the device was offered, right or wrong. */
  offered: string[];
  /** The lines the console received, one per Enter. */
  input: string[];
  /** Every byte the console received, as text: a Ctrl-C would show here. */
  raw: string[];
  /** Stop listening and cut every socket; the port stays this device's. */
  stop(): Promise<void>;
  /** Listen again on the same port, as a device does when it is back up. */
  start(): Promise<void>;
}

export interface DeviceOptions {
  name?: string;
  /** The password the device accepts. */
  password?: string;
  /** Listen on this port (one that was closed before) instead of any. */
  port?: number;
  /** What the console prints after a line, given the line: its own words. */
  respond?: (line: string) => string | undefined;
  /** The console shows the characters it is given, as a device on a terminal does: a line that prints nothing is still seen. */
  echo?: boolean;
}

/** One fake console device: answers a password login, runs lines, keeps a prompt. */
export async function startDevice(
  t: TestContext,
  options: DeviceOptions = {},
): Promise<Device> {
  const name = options.name ?? 'LAB-DEVICE';
  const accepts = options.password ?? PASSWORD;
  const device: Device = {
    name,
    port: options.port ?? 0,
    connections: 0,
    open: () => 0,
    hangUp: () => {},
    authed: [],
    offered: [],
    input: [],
    raw: [],
    stop: () => Promise.resolve(),
    start: () => Promise.resolve(),
  };
  const live = new Set<Socket>();
  let server: InstanceType<typeof Server> | undefined;
  const make = (): InstanceType<typeof Server> => {
    const made = new Server({ hostKeys: [HOST_KEY] }, (client) => {
      client.on('error', () => {});
      client.on('authentication', (context) => {
        if (context.method === 'password') {
          device.offered.push(context.password);
          if (context.password === accepts) {
            device.authed.push(String(context.username ?? ''));
            return context.accept();
          }
        }
        context.reject(['password']);
      });
      client.on('session', (accept) => {
        const session = accept();
        session.on('pty', (acceptPty) => acceptPty());
        session.on('window-change', (acceptChange) => {
          if (typeof acceptChange === 'function') acceptChange();
        });
        session.on('shell', (acceptShell) => {
          const stream = acceptShell();
          stream.write(`${name} banner\r\n${name}> `);
          let typed = '';
          stream.on('data', (bytes: Buffer) => {
            device.raw.push(bytes.toString('utf8'));
            // What it is given is shown back where it is typed, a line break as a new line
            if (options.echo)
              stream.write(bytes.toString('utf8').replace(/\r\n?|\n/g, '\r\n'));
            typed += bytes.toString('utf8');
            let cut = typed.search(/[\r\n]/);
            while (cut !== -1) {
              const line = typed.slice(0, cut).trim();
              typed = typed.slice(cut + 1);
              device.input.push(line);
              // With the echo the line break is already on the screen, and an answer that is nothing leaves it at that
              const answer = options.respond?.(line) ?? `ran: ${line}`;
              const body = options.echo
                ? answer
                  ? answer + '\r\n'
                  : ''
                : answer + '\r\n';
              stream.write(body + `${name}> `);
              cut = typed.search(/[\r\n]/);
            }
          });
        });
      });
    });
    // ssh2's Server keeps its net.Server inside _srv: watch it for live sockets, so a failing assertion cannot leave a
    // console pinning the server shut and the run hung
    (
      made as unknown as {
        _srv: { on(event: 'connection', listener: (s: Socket) => void): void };
      }
    )._srv.on('connection', (socket) => {
      device.connections++;
      live.add(socket);
      socket.on('close', () => live.delete(socket));
      socket.on('error', () => {});
    });
    return made;
  };
  const listen = (): Promise<void> =>
    new Promise((resolve, reject) => {
      server = make();
      server.on('error', reject);
      server.listen(device.port, '127.0.0.1', () => {
        const address = server!.address();
        if (!address || typeof address !== 'object')
          return reject(Error('no fixture address'));
        device.port = address.port;
        resolve();
      });
    });
  device.open = () => live.size;
  device.hangUp = () => {
    for (const socket of [...live]) socket.destroy();
  };
  device.stop = async () => {
    const stopping = server;
    server = undefined;
    device.hangUp();
    if (stopping)
      await new Promise<void>((done) => stopping.close(() => done()));
  };
  device.start = async () => {
    if (!server) await listen();
  };
  cleanup(t, () => device.stop());
  await listen();
  return device;
}

export interface SilentServer {
  port: number;
  /** TCP connections accepted so far. */
  connections: number;
  /** Bytes the clients sent, as text: an SSH client says who it is as soon as it is connected. */
  heard: string;
  /** Sockets open right now. */
  open(): number;
  close(): Promise<void>;
}

/** A server that accepts a connection and then says nothing: a device the network reaches but that never answers. */
export async function startSilent(t: TestContext): Promise<SilentServer> {
  const live = new Set<Socket>();
  const silent: SilentServer = {
    port: 0,
    connections: 0,
    heard: '',
    open: () => live.size,
    close: () => Promise.resolve(),
  };
  const server: NetServer = createServer((socket) => {
    silent.connections++;
    live.add(socket);
    socket.on('data', (bytes) => {
      silent.heard += bytes.toString('latin1');
    });
    socket.on('close', () => live.delete(socket));
    socket.on('error', () => {});
  });
  silent.close = () =>
    new Promise<void>((done) => {
      for (const socket of live) socket.destroy();
      server.close(() => done());
    });
  cleanup(t, () => silent.close());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  silent.port = (server.address() as AddressInfo).port;
  return silent;
}

/** A port on loopback that nothing listens on. */
export async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
