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
import { GatewayModel } from './model.js';
import type {
  BotApprovalDecision,
  BotApprovalMode,
  BotDeliverable,
  BotMemberMcpServer,
  ChatFile,
} from './remote_bot_protocol.js';
import { AgentRuntime } from './runtime.js';
import { defaultSettings } from './settings.js';
import type { ChatModel, Message, ToolCall } from './types.js';

export interface MemberWorkspacePaths {
  ownerHash: string;
  memberHome: string;
  workspace: string;
  uploadsDir: string;
  deliverablesDir: string;
}

export interface BotStepControl {
  workspace: string;
  uploadsDir: string;
  deliverablesDir: string;
  mode: BotApprovalMode;
  reportStep(
    activeStep: string | null,
    completedSteps?: readonly string[],
  ): void;
  requestApproval(
    toolName: string,
    summary: string,
    payload: Record<string, unknown>,
  ): Promise<BotApprovalDecision>;
  recordDeliverables?(deliverables: readonly BotDeliverable[]): void;
  memberMcp?: Record<string, BotMemberMcpServer>;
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
): Promise<MemberWorkspacePaths> {
  const hash = ownerHashHex(owner);
  const memberHome = join(home, 'members', hash);
  const workspace = join(home, 'workspaces', hash);
  const uploadsDir = join(workspace, 'uploads');
  const deliverablesDir = join(workspace, 'deliverables');
  await mkdir(memberHome, { recursive: true, mode: 0o700 });
  await mkdir(uploadsDir, { recursive: true, mode: 0o700 });
  await mkdir(deliverablesDir, { recursive: true, mode: 0o700 });
  return {
    ownerHash: hash,
    memberHome,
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
}

/** Runs one bot turn through Circle's AgentRuntime inside the member's isolated workspace. */
export async function runBotWorkspaceTurn(
  options: WorkspaceRuntimeOptions,
): Promise<string> {
  const paths = await memberWorkspacePaths(options.home, options.owner);
  const settings = defaultSettings();
  settings.auth = {
    protocol: options.config.protocol,
    base_url: options.config.endpoint,
    model: options.config.model,
    api_key_ref: '',
  };
  settings.default_mode =
    options.stepControl.mode === 'manual' ? 'manual' : 'auto';
  settings.trusted_folders = [paths.workspace];
  if (options.stepControl.memberMcp) {
    const entries: Record<
      string,
      { type: 'http' | 'sse'; url: string; headers?: Record<string, string> }
    > = {};
    for (const [name, server] of Object.entries(
      options.stepControl.memberMcp,
    )) {
      const headers = {
        ...(server.headers ?? {}),
        ...(server.token ? { Authorization: `Bearer ${server.token}` } : {}),
      };
      entries[name] = {
        type: server.type === 'sse' ? 'sse' : 'http',
        url: server.url,
        ...(Object.keys(headers).length ? { headers } : {}),
      };
    }
    settings.mcpServers = entries;
  }

  const completedSteps: string[] = [];
  let activeStep: string | null = 'preparing workspace';
  options.stepControl.reportStep(activeStep, completedSteps);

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

  const runtime = new AgentRuntime({
    workspace: paths.workspace,
    home: paths.memberHome,
    userHome: paths.memberHome,
    settings,
    model,
    headless: false,
    integrations: Object.keys(settings.mcpServers).length > 0,
    bundledExtensions: false,
    localContext: true,
    approve: async (call: ToolCall, approveSignal: AbortSignal) => {
      if (approveSignal.aborted || options.signal.aborted) return 'reject';
      if (options.stepControl.mode === 'auto') return 'approve';
      const decision = await options.stepControl.requestApproval(
        call.name,
        `Approve tool ${call.name}`,
        { tool: call.name, args: call.args },
      );
      return decision as ApprovalDecision;
    },
  });
  runtime.setMode(options.stepControl.mode === 'manual' ? 'manual' : 'auto');

  const unsubscribe = runtime.bus.subscribe((event) => {
    if (event.kind === 'tool_start') {
      const toolName = String(
        event.payload.tool ?? event.payload.name ?? 'tool',
      );
      activeStep = toolName;
      options.stepControl.reportStep(activeStep, completedSteps);
    } else if (event.kind === 'tool_end') {
      const toolName = String(
        event.payload.tool ?? event.payload.name ?? 'tool',
      );
      completedSteps.push(toolName);
      activeStep = null;
      options.stepControl.reportStep(activeStep, completedSteps);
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

  const lastUser = [...options.messages]
    .reverse()
    .find((m) => m.role === 'user');
  const prompt = lastUser?.content ?? '';

  try {
    activeStep = 'running turn';
    options.stepControl.reportStep(activeStep, completedSteps);
    const result = await runtime.harness.run(prompt);
    options.signal.throwIfAborted();
    const deliverables = await collectMemberDeliverables(
      paths.deliverablesDir,
      options.conversation,
    );
    if (deliverables.length && options.stepControl.recordDeliverables) {
      options.stepControl.recordDeliverables(deliverables);
    }
    activeStep = null;
    options.stepControl.reportStep(null, completedSteps);
    return result.answer || 'completed';
  } finally {
    options.signal.removeEventListener('abort', onAbort);
    unsubscribe();
    await runtime.close();
  }
}
