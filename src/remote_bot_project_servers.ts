// What a member agreed of the servers a workspace's `.mcp.json` names, in the bot that runs on the Hub's machine. The file is one a
// model can write, so nothing in it connects before the member agreed to that very entry: his yes is kept for his name and the entry
// exactly as written (a changed definition is a new question), in his own folder on the host and never in the workspace. His no
// holds for the conversation he gave it in, so that the same file does not ask again at each of his messages there; a question that
// went unanswered decides nothing and is asked again by the next request that finds it.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  readMcpJson,
  type McpEntry,
  type ProjectServerGate,
} from './mcp_config.js';
import { mcpEntryTooLong } from './remote_bot_approval.js';
import type { BotApprovalDecision } from './remote_bot_protocol.js';
import { readJson, writePrivateJson } from './settings.js';

export const PROJECT_SERVERS_FILE = 'mcp-project-servers.json';
/** The most entries one member keeps agreed, and the most noes kept: past it the oldest go and are asked about again. */
const MAX_KEPT = 500;
/** The most entries one request asks about: a file that names more is a flood of questions, not a list of servers. */
export const MAX_QUESTIONS_PER_REQUEST = 5;

/** The keys of every object in order, so that one entry has one text whatever order a file wrote its fields in. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}

/** What he agrees to: the name and the whole definition of an entry, as the file writes it. */
export function entryDigest(entry: McpEntry): string {
  return createHash('sha256')
    .update(
      JSON.stringify(canonical({ name: entry.name, config: entry.config })),
    )
    .digest('hex');
}

interface Kept {
  agreed: { name: string; digest: string }[];
  declined: { digest: string; conversation: string }[];
}

export class ProjectServers implements ProjectServerGate {
  constructor(
    private readonly file: string,
    private readonly conversation: string,
    /** Asks him in the conversation, without holding the request: his answer, or a rejection when none came. */
    private readonly question: (
      entry: McpEntry,
      digest: string,
    ) => Promise<BotApprovalDecision>,
  ) {}
  /** Read for each question and each answer: two conversations of one member may run at once, and what he said in one is his in the other. */
  private read(): Kept {
    const kept: Kept = { agreed: [], declined: [] };
    try {
      if (!existsSync(this.file)) return kept;
      const saved = readJson(this.file) as Partial<Kept> | null;
      for (const entry of Array.isArray(saved?.agreed) ? saved.agreed : [])
        if (typeof entry?.name === 'string' && typeof entry.digest === 'string')
          kept.agreed.push({ name: entry.name, digest: entry.digest });
      for (const entry of Array.isArray(saved?.declined) ? saved.declined : [])
        if (
          typeof entry?.digest === 'string' &&
          typeof entry.conversation === 'string'
        )
          kept.declined.push({
            digest: entry.digest,
            conversation: entry.conversation,
          });
    } catch {
      /* A file that cannot be read agrees to nothing. */
    }
    return kept;
  }
  private write(kept: Kept): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writePrivateJson(this.file, {
      agreed: kept.agreed.slice(-MAX_KEPT),
      declined: kept.declined.slice(-MAX_KEPT),
    });
  }
  /** Whether he agreed to this entry exactly as it is written now. */
  agreed(entry: McpEntry): boolean {
    const digest = entryDigest(entry);
    return this.read().agreed.some((item) => item.digest === digest);
  }
  /** Whether he said no to this entry in this conversation. */
  declined(entry: McpEntry): boolean {
    const digest = entryDigest(entry);
    return this.read().declined.some(
      (item) =>
        item.digest === digest && item.conversation === this.conversation,
    );
  }
  async ask(entry: McpEntry): Promise<'agreed' | 'declined'> {
    if (this.declined(entry)) return 'declined';
    if (mcpEntryTooLong(entry.config))
      throw new Error('the entry is too long to show him in a question');
    const digest = entryDigest(entry);
    const decision = await this.question(entry, digest);
    const kept = this.read();
    if (decision === 'reject') {
      if (!this.declined(entry))
        this.write({
          ...kept,
          declined: [
            ...kept.declined,
            { digest, conversation: this.conversation },
          ],
        });
      return 'declined';
    }
    if (!kept.agreed.some((item) => item.digest === digest))
      this.write({
        ...kept,
        agreed: [...kept.agreed, { name: entry.name, digest }],
      });
    return 'agreed';
  }
  /**
   * The entries of the workspace's file that are not connected for him now, and why, for what he is asked and the model is told: those
   * waiting for his answer (the first few, as many as a request asks about, and the rest apart), those he said no to in this
   * conversation, and those with the name of a server of the bot's own, which the file does not get to take the place of.
   */
  survey(
    workspace: string,
    own: ReadonlySet<string>,
  ): {
    waiting: McpEntry[];
    unasked: McpEntry[];
    unshown: McpEntry[];
    declined: McpEntry[];
    shadowing: McpEntry[];
  } {
    const found = {
      waiting: [] as McpEntry[],
      unasked: [] as McpEntry[],
      unshown: [] as McpEntry[],
      declined: [] as McpEntry[],
      shadowing: [] as McpEntry[],
    };
    for (const [name, config] of Object.entries(
      readMcpJson(workspace).servers,
    )) {
      const entry: McpEntry = {
        name,
        scope: 'project',
        config,
        folder: workspace,
      };
      if (own.has(name)) found.shadowing.push(entry);
      else if (this.agreed(entry)) continue;
      else if (this.declined(entry)) found.declined.push(entry);
      else if (mcpEntryTooLong(config)) found.unshown.push(entry);
      else if (found.waiting.length < MAX_QUESTIONS_PER_REQUEST)
        found.waiting.push(entry);
      else found.unasked.push(entry);
    }
    return found;
  }
  /**
   * Puts the question about each of these entries to him, in the conversation, and goes on: the turn does not wait for his answer.
   * His yes is kept when it comes, whether the request is still running or not, and the next request has the server.
   */
  askAbout(entries: readonly McpEntry[]): void {
    for (const entry of entries) this.ask(entry).catch(() => undefined);
  }
}
