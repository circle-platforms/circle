import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import type { ApprovalDecision } from './harness.js';
import {
  HUB_SERVER,
  hubComponentEntry,
  hubComponentName,
  hubComponentsAt,
  type HubComponent,
} from './hub_connection.js';
import { GatewayModel } from './model.js';
import {
  MemberConfinement,
  type ConfinementStatus,
  type ProcessConfinement,
} from './confinement.js';
import { runOutput, type OutputRunner } from './ink/clipboard.js';
import { SKILL_DATA_FOLDER } from './local_skills.js';
import { onboardingTools } from './onboarding_tools.js';
import { botServerUrl } from './remote_bot_client.js';
import {
  hostKeySummary,
  mcpEntrySummary,
  secretHostSummary,
  secretsSentence,
} from './remote_bot_approval.js';
import {
  entryDigest,
  PROJECT_SERVERS_FILE,
  ProjectServers,
} from './remote_bot_project_servers.js';
import { referencesIn, type McpEntry } from './mcp_config.js';
import type { MemberSecretView } from './remote_bot_member_secrets.js';
import type {
  BotApprovalDecision,
  BotApprovalMode,
  BotDeliverable,
  BotHubAccess,
  BotMemberMcpServer,
  ChatFile,
} from './remote_bot_protocol.js';
import { defaultRunOptions } from './run_options.js';
import { canScreenshot } from './screenshot.js';
import { AgentRuntime } from './runtime.js';
import { defaultSettings } from './settings.js';
import { TrustedHostKeys } from './terminal/hostkeys.js';
import { loadProfiles, saveProfiles } from './terminal/profiles.js';
import { SECRET_HOSTS_FILE, SecretHosts } from './terminal/secret_hosts.js';
import { TerminalSessions } from './terminal/sessions.js';
import { sshConnector } from './terminal/ssh.js';
import { telnetConnector } from './terminal/telnet.js';
import { terminalTools } from './terminal/tools.js';
import {
  normalizeTlsHost,
  tlsAwareFetch,
  trustCertificate,
} from './tls_trust.js';
import type { ChatModel, Message, ToolCall } from './types.js';

export interface MemberWorkspacePaths {
  ownerHash: string;
  memberHome: string;
  /** A folder of his own for what his commands keep beside the workspace: their HOME and TMPDIR. */
  scratch: string;
  workspace: string;
  uploadsDir: string;
  deliverablesDir: string;
}

/**
 * The host's own words for where a turn is before and between its tools. They name nothing the member asked for, so a
 * notice of how far a request is waits for a step of the request's own before it is sent early.
 */
export const STEP_PREPARING = 'preparing workspace';
export const STEP_RUNNING = 'running turn';
export const HOST_STEPS: readonly string[] = [STEP_PREPARING, STEP_RUNNING];

/** How a question differs from a call's approval: the turn does not wait for it, and the same question put again is the one still open. */
export interface BotApprovalOptions {
  /**
   * Names the question: while one with this key is open in the conversation, asking it again is the same question (the answer to
   * it is the answer to both), not a second card.
   */
  key?: string;
  /**
   * False for a question the turn goes on without. It does not hold the conversation's queued messages or the notices of how far a
   * request is, and it stays open when the request ends, until he answers it or the host stops.
   */
  blocking?: boolean;
}

export interface BotStepControl {
  workspace: string;
  uploadsDir: string;
  deliverablesDir: string;
  mode: BotApprovalMode;
  /**
   * Where the turn is: the step under way, the steps whose call ended well, and the steps whose call ended otherwise (an error,
   * a refusal), which are not done and are told apart.
   */
  reportStep(
    activeStep: string | null,
    completedSteps?: readonly string[],
    failedSteps?: readonly string[],
  ): void;
  requestApproval(
    toolName: string,
    summary: string,
    payload: Record<string, unknown>,
    options?: BotApprovalOptions,
  ): Promise<BotApprovalDecision>;
  recordDeliverables?(deliverables: readonly BotDeliverable[]): void;
  memberMcp?: Record<string, BotMemberMcpServer>;
  /** The Hub's own tools as this member: the address and the credential of his latest call. */
  hub?: BotHubAccess;
  /** The passwords he saved in his own Circle, as far as this host can open them now: in memory, for this request, and his alone. */
  secrets?: MemberSecretView;
  /**
   * The credential of the Hub's tools as it is now, read again for every request to them: the Hub renews it while the
   * request runs, so a request that outlasts the credential it started with goes on as him with the one it was given since.
   */
  hubToken?(): string;
  /** What the model is told beyond the conversation: the request was interrupted, or a tool server is out of reach. */
  notes?: string[];
  /** The approval mode of the conversation changes while a turn runs: the member's setting takes effect at once. */
  watchMode?(listener: (mode: BotApprovalMode) => void): () => void;
  /** A process of the bot was refused because this machine cannot confine it: what to tell the member. */
  commandsRefused?(reason: string): void;
  /** The Hub's list of its components could not be read for this request, so the turn goes on without their tools: to tell the member. */
  componentsUnavailable?(): void;
}

const SHA256_RE = /^[a-f0-9]{64}$/;

export function ownerHashHex(owner: string): string {
  return createHash('sha256').update(owner).digest('hex');
}

export function sanitizeUploadName(name: string): string {
  const base = basename(String(name || 'file'))
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, '_')
    .trim();
  if (!base || base === '.' || base === '..') return 'attachment';
  return base.slice(0, 120);
}

export async function memberWorkspacePaths(
  home: string,
  owner: string,
  named?: string,
): Promise<MemberWorkspacePaths> {
  const hash = ownerHashHex(owner);
  const memberHome = join(home, 'members', hash);
  const scratch = join(home, 'scratch', hash);
  const workspace = named ?? join(home, 'workspaces', hash);
  const uploadsDir = join(workspace, 'uploads');
  const deliverablesDir = join(workspace, 'deliverables');
  await mkdir(memberHome, { recursive: true, mode: 0o700 });
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  await mkdir(uploadsDir, { recursive: true, mode: 0o700 });
  await mkdir(deliverablesDir, { recursive: true, mode: 0o700 });
  return {
    ownerHash: hash,
    memberHome,
    scratch,
    workspace,
    uploadsDir,
    deliverablesDir,
  };
}

/** Materializes verified member-owned attachments into that member's isolated uploads folder. */
export async function materializeMemberUploads(
  home: string,
  owner: string,
  files: readonly ChatFile[],
  uploadsDir: string,
): Promise<string[]> {
  if (!files.length) return [];
  const ownerFilesDir = join(home, 'files', ownerHashHex(owner));
  const writtenPaths: string[] = [];
  for (const file of files) {
    if (!SHA256_RE.test(file.sha256)) {
      throw Object.assign(new Error('invalid attachment digest'), {
        code: 'invalid_attachment_digest',
      });
    }
    const sourcePath = join(ownerFilesDir, file.sha256);
    const linkStat = await lstat(sourcePath);
    if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
      throw new Error('attachment must be a regular file');
    }
    const handle = await open(
      sourcePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    let data: Buffer;
    try {
      data = await handle.readFile();
    } finally {
      await handle.close();
    }
    const actualHash = createHash('sha256').update(data).digest('hex');
    if (data.length !== file.size || actualHash !== file.sha256) {
      throw Object.assign(new Error('attachment integrity check failed'), {
        code: 'attachment_integrity_failed',
      });
    }
    const safeName = sanitizeUploadName(file.name);
    let dest = join(uploadsDir, safeName);
    const existing = await lstat(dest).catch(() => null);
    if (existing) {
      dest = join(uploadsDir, `${file.sha256.slice(0, 8)}-${safeName}`);
    }
    await writeFile(dest, data, { mode: 0o600 });
    writtenPaths.push(relative(uploadsDir, dest));
  }
  return writtenPaths;
}

/** Collects regular non-symlink deliverable artifacts inside the member's deliverables directory. */
export async function collectMemberDeliverables(
  deliverablesDir: string,
  conversation?: string,
): Promise<BotDeliverable[]> {
  const found: BotDeliverable[] = [];
  const rootResolved = resolve(deliverablesDir);
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      const stat = await lstat(full).catch(() => null);
      if (!stat || stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!stat.isFile()) continue;
      const rel = relative(rootResolved, full).split(sep).join('/');
      if (!rel || rel.startsWith('..')) continue;
      const bytes = await readFile(full);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      found.push({
        name: entry.name,
        path: rel,
        size: bytes.length,
        sha256,
        ...(conversation ? { conversation } : {}),
        createdAt: stat.mtime.toISOString(),
      });
    }
  };
  await walk(rootResolved);
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

export async function resolveMemberDeliverableFile(
  deliverablesDir: string,
  targetSha256: string,
): Promise<{
  path: string;
  name: string;
  sha256: string;
  size: number;
} | null> {
  if (!SHA256_RE.test(targetSha256)) return null;
  const items = await collectMemberDeliverables(deliverablesDir);
  const matched = items.find((item) => item.sha256 === targetSha256);
  if (!matched) return null;
  const full = resolve(deliverablesDir, matched.path);
  const rootPrefix = resolve(deliverablesDir) + sep;
  if (!full.startsWith(rootPrefix)) return null;
  return {
    path: full,
    name: matched.name,
    sha256: matched.sha256,
    size: matched.size,
  };
}

/** How long reading the Hub's list of its components may take before the turn goes on without them. */
export const HUB_COMPONENTS_READ_MS = 10_000;

export interface WorkspaceRuntimeOptions {
  home: string;
  owner: string;
  conversation: string;
  config: {
    protocol: string;
    endpoint: string;
    model: string;
    key: string;
  };
  messages: Message[];
  signal: AbortSignal;
  onToken: (text: string) => void;
  stepControl: BotStepControl;
  modelOverride?: ChatModel;
  /** Whether this machine confines what a bot starts, as confinementStatus finds out; a test gives its own answer. */
  confinementStatus?: () => ConfinementStatus;
  /** How long reading the Hub's list of its components may take, in milliseconds; HUB_COMPONENTS_READ_MS unless a test gives another. */
  hubReadMs?: number;
}

/** What a tool is called in words a person reads: an MCP tool is `tool (server)`, any other by its name. */
export function stepLabel(tool: string): string {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  return mcp ? `${mcp[2]} (${mcp[1]})` : tool;
}

/**
 * A certificate's SHA-256 as Circle's trust store names one (`SHA256:<base64>`), from the forms a Hub may write it in:
 * hexadecimal with or without colons, base64, or the store's own.
 */
export function pinnedCertificate(value: string): string | undefined {
  const text = value.trim().replace(/^sha-?256[:=]\s*/i, '');
  const hex = text.replaceAll(':', '');
  if (/^[0-9a-f]{64}$/i.test(hex))
    return (
      'SHA256:' + Buffer.from(hex, 'hex').toString('base64').replace(/=+$/, '')
    );
  const base64 = text
    .replaceAll('-', '+')
    .replaceAll('_', '/')
    .replace(/=+$/, '');
  return /^[A-Za-z0-9+/]{43}$/.test(base64) ? 'SHA256:' + base64 : undefined;
}

/**
 * Where the Hub's tools may be reached as the member, from what a frame brought: its address, kept only when a credential
 * may be sent there (https, or http on this machine), and the certificate it is pinned to. A frame whose credential came
 * without an address, or with one the credential may not go to, says why instead: the credential is never sent to an
 * address that did not come with it.
 */
export function checkHub(hub: BotHubAccess | undefined): {
  url?: URL;
  pin?: string;
  why?: string;
} {
  if (!hub) return {};
  if (!hub.url)
    return { why: 'the Hub gave this bot no address for its tools' };
  let url: URL;
  try {
    url = botServerUrl(hub.url, '');
  } catch {
    return {
      why: 'the address the Hub gave for its tools is not one a credential may be sent to (https, or http on this machine)',
    };
  }
  if (url.username || url.password)
    return {
      why: 'the address the Hub gave for its tools carries a user name or a password',
    };
  if (hub.certificateSha256 === undefined) return { url };
  const pin = pinnedCertificate(hub.certificateSha256);
  return pin
    ? { url, pin }
    : {
        why: 'the certificate the Hub named for its tools is not a SHA-256 fingerprint',
      };
}

/**
 * The entry of one component the Hub hosts, for a turn of a member's bot: what his own Circle keeps for it (hubComponentEntry:
 * an ordinary HTTP entry whose read-only tools run as reads), with the credential the Hub gave the host in the place of the
 * sign-in his Circle lends it, as the entry of the bot for the Hub has it. A credential the Hub renews meanwhile is read again
 * for every request (McpServices.bearer) and takes the place of this one.
 */
function componentEntry(
  component: HubComponent,
  authorization: string,
): Record<string, unknown> {
  const { sign_in_of: _lent, ...entry } = hubComponentEntry(component);
  return { ...entry, headers: { Authorization: authorization } };
}

/** What a card says of a call that waits for his decision: the tool, the command or the arguments, and the secrets it would put in. */
export function approvalSummary(call: ToolCall): string {
  const args = call.args ?? {};
  const text =
    call.name === 'execute' && typeof args.command === 'string'
      ? `run ${args.command}` +
        (typeof args.description === 'string' && args.description
          ? ` (${args.description})`
          : '')
      : `${stepLabel(call.name)} ${JSON.stringify(args)}`;
  // The sentence about the secrets is the part a person needs most: what is cut to fit is the call, never it
  const secrets = secretsSentence(call.secrets_used);
  const room = 300 - secrets.length;
  return (
    (text.length > room ? text.slice(0, Math.max(0, room - 3)) + '...' : text) +
    secrets
  );
}

/**
 * The programs a screenshot runs, started through the confinement of the member's bot: a program that cannot be
 * started is one that "could not be started", as the screenshot says of it.
 */
function confinedOutput(confinement: ProcessConfinement): OutputRunner {
  return async (command, args, options) => {
    try {
      const confined = confinement.wrap({
        file: command,
        args,
        env: options.env ?? {},
      });
      return await runOutput(confined.file, confined.args, {
        ...options,
        env: confined.env,
        cwd: confined.cwd,
      });
    } catch {
      return { code: null, stdout: Buffer.alloc(0) };
    }
  };
}

/** Runs one bot turn through Circle's AgentRuntime inside the member's isolated workspace. */
export async function runBotWorkspaceTurn(
  options: WorkspaceRuntimeOptions,
): Promise<string> {
  const control = options.stepControl;
  const paths = await memberWorkspacePaths(
    options.home,
    options.owner,
    control.workspace,
  );
  const settings = defaultSettings();
  settings.auth = {
    protocol: options.config.protocol,
    base_url: options.config.endpoint,
    model: options.config.model,
    api_key_ref: '',
  };
  settings.default_mode = control.mode === 'manual' ? 'manual' : 'auto';
  settings.trusted_folders = [paths.workspace];
  const servers: NonNullable<typeof settings.mcpServers> = {};
  for (const [name, server] of Object.entries(control.memberMcp ?? {})) {
    const headers = {
      ...(server.headers ?? {}),
      ...(server.token ? { Authorization: `Bearer ${server.token}` } : {}),
    };
    servers[name] = {
      type: server.type === 'sse' ? 'sse' : 'http',
      url: server.url,
      ...(Object.keys(headers).length ? { headers } : {}),
    };
  }
  const hub = checkHub(control.hub);
  const notes = [...(control.notes ?? [])];
  // His passwords are his bot's to use and never its to read: the model knows the names of those it can use, as it knows them in his own
  // Circle, and the names of those it cannot open now. A tool that names one of the latter says why.
  const held = control.secrets;
  const unopened = held?.unopened() ?? [];
  if (unopened.length)
    notes.push(
      `The member also saved these secrets in his own Circle, which you know only by name: ${unopened.map(({ name }) => name).join(', ')}. This request cannot open them at the moment; a tool that names one says why. Never guess what one holds.`,
    );
  // The entries that stand for the components the Hub hosts: sent the credential the Hub renews, as the entry of the Hub itself is
  const componentServers = new Set<string>();
  if (hub.url && control.hub) {
    if (hub.pin && hub.url.protocol === 'https:')
      trustCertificate(
        paths.memberHome,
        normalizeTlsHost(hub.url.href),
        hub.pin,
        false,
      );
    const authorization = `Bearer ${control.hubToken?.() ?? control.hub.token}`;
    servers[HUB_SERVER] = {
      type: 'http',
      url: hub.url.href,
      headers: { Authorization: authorization },
    };
    // The components are what the Hub's discovery document lists at the address its frame gave: read as his own Circle reads it,
    // under the certificate the Hub's own entry is pinned to, within a time and a size. The credential goes to no request of it
    const listing = await hubComponentsAt(
      hub.url.href,
      tlsAwareFetch({ home: paths.memberHome }),
      AbortSignal.any([
        options.signal,
        AbortSignal.timeout(options.hubReadMs ?? HUB_COMPONENTS_READ_MS),
      ]),
    );
    // A stop that came while the list was being read is the end of the turn: nothing of it has begun
    options.signal.throwIfAborted();
    if (listing === undefined) {
      notes.push(
        `The Hub's components (the services it hosts itself) are not available in this request: its list of them could not be read at the address its credential came with. If the request needs one, say so; never guess what it would have answered.`,
      );
      control.componentsUnavailable?.();
    } else {
      for (const component of listing.components) {
        const name = hubComponentName(component.id);
        // One of his own entries of that name is not overwritten, and the credential goes to the Hub's own origin and no other
        if (
          Object.hasOwn(servers, name) ||
          new URL(component.endpoint).origin !== hub.url.origin
        )
          continue;
        servers[name] = componentEntry(component, authorization);
        componentServers.add(name);
      }
      if (listing.leftOut.length)
        notes.push(
          `The Hub lists components that this request leaves out: ${listing.leftOut.join('; ')}. If the request needs one of them, say so; never guess what it would have answered.`,
        );
    }
  } else if (hub.why)
    notes.push(
      `The Hub's own tools are not available in this request: ${hub.why}. If the request needs them, say so; never guess what they would have answered.`,
    );
  settings.mcpServers = servers;
  // The servers the workspace's .mcp.json names are a model's to write, so none connects before he agreed to that very entry: the host
  // asks him in the conversation, without holding the turn, and keeps his yes for the entry as written. The turn goes on without
  // what he has not agreed to, and the model is told which, and why
  const projectServers = new ProjectServers(
    join(paths.memberHome, PROJECT_SERVERS_FILE),
    options.conversation,
    (entry, digest) =>
      control.requestApproval(
        'mcp_connect',
        mcpEntrySummary(entry.name, entry.config),
        {
          server: entry.name,
          definition: digest,
          references: [...new Set(referencesIn(JSON.stringify(entry.config)))],
        },
        { key: digest, blocking: false },
      ),
  );
  const filed = projectServers.survey(
    paths.workspace,
    new Set(Object.keys(servers)),
  );
  // A name is the model's to choose: what is told of it is cut, so that a long one cannot fill the prompt
  const quoted = (entries: readonly McpEntry[]) =>
    entries
      .map((entry) =>
        JSON.stringify(
          entry.name.length > 64 ? entry.name.slice(0, 63) + '…' : entry.name,
        ),
      )
      .join(', ');
  const unconnected = [
    ...(filed.waiting.length
      ? [
          `${quoted(filed.waiting)} (the member has not agreed to it yet: he is asked in the conversation)`,
        ]
      : []),
    ...(filed.declined.length
      ? [`${quoted(filed.declined)} (the member did not agree to it)`]
      : []),
    ...(filed.unasked.length
      ? [
          `${quoted(filed.unasked)} (too many entries for one request: the member is not asked about these yet)`,
        ]
      : []),
    ...(filed.unshown.length
      ? [
          `${quoted(filed.unshown)} (the entry is too long to show the member in a question, so he is not asked about it)`,
        ]
      : []),
  ];
  if (unconnected.length)
    notes.push(
      `The workspace file .mcp.json names MCP servers that are not connected in this request: ${unconnected.join('; ')}. A server of that file connects only after the member agreed to that entry as it is written, and what he agrees to is connected from his next request. If the request needs one of them, say so; never guess what it would have answered.`,
    );
  projectServers.askAbout(filed.waiting);
  if (filed.shadowing.length)
    notes.push(
      `The workspace file .mcp.json names ${quoted(filed.shadowing)}, which is also the name of a server of the bot's own: the file's entry is ignored, and the bot's own is not replaced.`,
    );

  const completedSteps: string[] = [];
  const failedSteps: string[] = [];
  const running = new Map<string, string>();
  const report = () =>
    control.reportStep(
      [...running.values()].at(-1) ?? null,
      completedSteps,
      failedSteps,
    );
  report();
  let activeStep: string | null = STEP_PREPARING;
  control.reportStep(activeStep, completedSteps, failedSteps);

  const model =
    options.modelOverride ??
    new GatewayModel(
      settings,
      paths.memberHome,
      undefined,
      {},
      undefined,
      options.config.key,
    );

  // The device consoles of this turn: SSH and Telnet from the Hub's machine, the member's own saved profiles in his home.
  // His saved passwords are sealed on the Hub and open only in memory, with the key of his own Circle, while his request is live
  const profilesFile = join(paths.memberHome, 'terminal-sessions.json');
  const profiles = () => loadProfiles(profilesFile);
  let runtime!: AgentRuntime;
  const terminals = new TerminalSessions({
    connectors: { ssh: sshConnector, telnet: telnetConnector },
    profiles,
    save: (list) => saveProfiles(profilesFile, list),
    hostkeys: new TrustedHostKeys(
      join(paths.memberHome, 'terminal-host-keys.json'),
    ),
    secret: (name) => held?.reveal(name) ?? '',
    keyFile: (path) => {
      const full = runtime.sandbox.resolvePath(path);
      runtime.sandbox.checkCredentialPath(full);
      return full;
    },
    onChange: () => {},
    hand: () =>
      Promise.reject(
        new Error('this bot has no screen to hand a device console over'),
      ),
  });
  // The devices he agreed his passwords may be typed into where the console has no host key to confirm (Telnet): his own folder on
  // the host, never his workspace. An SSH console has a host key he confirmed, which is the agreement for the passwords typed into it
  const secretHosts = new SecretHosts(
    join(paths.memberHome, SECRET_HOSTS_FILE),
  );
  const decide = async (
    call: ToolCall,
    summary: string,
  ): Promise<BotApprovalDecision> =>
    control.requestApproval(call.name, summary, {
      tool: call.name,
      args: call.args,
      ...(call.secrets_used?.length ? { secrets: call.secrets_used } : {}),
    });
  // Everything this bot starts (a command, a script of a pack, a hook, a language server) is held by the operating
  // system to this member's own folders: his workspace, a scratch folder, and what a program needs to run, with the
  // skills and pack tools he uses. Where the system cannot, nothing is started and he is told why (src/confinement.ts)
  const skillsRoot = join(paths.memberHome, '.agents', 'skills');
  const skillData = join(paths.memberHome, SKILL_DATA_FOLDER);
  await mkdir(skillsRoot, { recursive: true, mode: 0o700 });
  await mkdir(skillData, { recursive: true, mode: 0o700 });
  const confinement = new MemberConfinement(
    {
      workspace: paths.workspace,
      scratch: paths.scratch,
      readable: [skillsRoot],
      writable: [skillData],
    },
    options.confinementStatus,
  );
  confinement.onRefused = control.commandsRefused?.bind(control);
  runtime = new AgentRuntime({
    workspace: paths.workspace,
    home: paths.memberHome,
    userHome: paths.memberHome,
    localSkillsRoot: skillsRoot,
    confinement,
    // His saved passwords, opened in memory (never a file of this host): used where a tool names one, hidden in what the model reads
    ...(held ? { secrets: () => held.values() } : {}),
    projectServers,
    // Unlike in his own Circle, a call that would put one of them into anything but a device console asks him, in every mode and each time:
    // a model led astray by what it read could otherwise write a value into his workspace or send it over the network in one command
    askBeforeSecrets: true,
    // The screen is the Hub machine's, not the member's: where his own Circle would offer a screenshot the bot's is
    // offered too, and what it starts is held like any other process of the bot, so that it takes none
    screenshot: canScreenshot() ? { run: confinedOutput(confinement) } : false,
    // Nor does the bot open a page on the Hub's machine
    openUrl: () =>
      Promise.reject(
        new Error('a page cannot be opened on the machine a bot runs on'),
      ),
    settings,
    model,
    // What is renewed while this turn runs is sent with each request, not only with the connection
    ...(hub.url && control.hubToken
      ? {
          mcpBearer: (server: string) =>
            server === HUB_SERVER || componentServers.has(server)
              ? control.hubToken!()
              : undefined,
        }
      : {}),
    headless: false,
    integrations: true,
    bundledExtensions: false,
    localContext: true,
    // One conversation, one conversation's rules: what he approved for it stays approved for its later turns
    sessionId: options.conversation,
    run: {
      ...defaultRunOptions(),
      no_session: true,
      // A goal is set with a command, which his conversation has none of
      exclude_tools: ['goal'],
      append_system_prompt: notes,
    },
    extraTools: [
      ...terminalTools(terminals, {
        confirm: async (_session, approval, signal) => {
          if (signal.aborted) return 'reject';
          const decision = await control.requestApproval(
            'terminal_connect',
            hostKeySummary(
              approval.keyType,
              approval.fingerprint,
              approval.host,
            ),
            {
              host: approval.host,
              keyType: approval.keyType,
              fingerprint: approval.fingerprint,
            },
          );
          return decision === 'approve'
            ? 'once'
            : decision === 'always'
              ? 'always'
              : 'reject';
        },
        profiles,
        // A saved password goes into a Telnet console only on a device he said yes to for it; his yes is kept
        secretHosts: {
          agreed: (name, host) => secretHosts.agreed(name, host),
          ask: async (names, host, signal) => {
            if (signal.aborted) return false;
            const decision = await control.requestApproval(
              'terminal_send',
              secretHostSummary(names, host),
              { host, secrets: [...names] },
            );
            if (decision === 'reject') return false;
            for (const name of names) secretHosts.agree(name, host);
            return true;
          },
        },
      }),
      ...onboardingTools({
        home: () => paths.memberHome,
        secrets: () => held?.values() ?? {},
        profiles,
        terminal: terminals,
      }),
    ],
    // What Circle asks of its person it asks of him here, in his conversation, in any mode: in automatic mode Circle
    // itself asks only for what always needs a person (deleting, personal knowledge), in manual mode for every change
    approve: async (call: ToolCall, approveSignal: AbortSignal) => {
      if (approveSignal.aborted || options.signal.aborted) return 'reject';
      return (await decide(call, approvalSummary(call))) as ApprovalDecision;
    },
  });
  runtime.setMode(control.mode === 'manual' ? 'manual' : 'auto');
  const unwatchMode = control.watchMode?.((mode) => runtime.setMode(mode));

  // The calls the model made, by id: one that was refused before it started (by him, a rule or a hook) was never under way
  const named = new Map<string, string>();
  const unsubscribe = runtime.bus.subscribe((event) => {
    if (event.kind === 'tool_call') {
      named.set(
        String(event.payload.id),
        stepLabel(String(event.payload.name ?? event.payload.tool ?? 'tool')),
      );
    } else if (event.kind === 'tool_start') {
      running.set(
        String(event.payload.id),
        stepLabel(String(event.payload.name ?? event.payload.tool ?? 'tool')),
      );
      report();
    } else if (event.kind === 'tool_end') {
      // A step that ended because the turn was stopped did not finish: it is where the request was cut off
      if (options.signal.aborted) return;
      const id = String(event.payload.id);
      const done = event.payload.status === 'success';
      // A step is done when its call ended well; one that ended in an error, or was refused, is told apart from those
      const label = running.get(id) ?? (done ? undefined : named.get(id));
      running.delete(id);
      named.delete(id);
      if (label) (done ? completedSteps : failedSteps).push(label);
      report();
    } else if (event.kind === 'llm_token') {
      if (
        !event.payload.thinking &&
        typeof event.payload.text === 'string' &&
        event.payload.text
      ) {
        options.onToken(event.payload.text);
      }
    }
  });

  const onAbort = () => {
    void runtime.harness.cancel({ keepQueue: false });
  };
  options.signal.addEventListener('abort', onAbort, { once: true });

  // The conversation so far goes into this turn's session, ahead of what the member said last (or, after his answer to a
  // question, up to it): the bot goes on from what the conversation says
  const last = options.messages.at(-1);
  const prompting = last?.role === 'user';
  const seed = prompting ? options.messages.slice(0, -1) : options.messages;

  try {
    if (seed.length) runtime.store.append(runtime.session.id, seed);
    activeStep = STEP_RUNNING;
    control.reportStep(activeStep, completedSteps, failedSteps);
    let result: Awaited<ReturnType<typeof runtime.harness.run>> | undefined;
    try {
      result = prompting
        ? await runtime.harness.run(
            last.content,
            undefined,
            last.attachments?.length ? last.attachments : undefined,
          )
        : await runtime.harness.run();
    } finally {
      // What the turn made is the member's even when it was stopped or failed on the way
      const deliverables = await collectMemberDeliverables(
        paths.deliverablesDir,
        options.conversation,
      ).catch(() => []);
      if (deliverables.length && control.recordDeliverables)
        control.recordDeliverables(deliverables);
    }
    options.signal.throwIfAborted();
    control.reportStep(null, completedSteps, failedSteps);
    return result.answer || 'completed';
  } finally {
    options.signal.removeEventListener('abort', onAbort);
    unwatchMode?.();
    unsubscribe();
    terminals.close();
    await runtime.close();
  }
}
