import { watch, existsSync, type FSWatcher } from 'node:fs';
import {
  backgroundMcpConnection,
  buildMcpConnections,
  connectionAddress,
  McpManager,
  type McpBearerConnection,
} from '../mcp_loader.js';
import { settingsPath } from '../paths.js';
import { McpLoginRequired } from '../mcp_auth.js';
import { mcpServer } from '../mcp_config.js';
import {
  saveSettingsChange,
  loadSettings,
  type CircleSettings,
} from '../settings.js';
import { KnowledgeSync, syncedBefore } from './sync.js';
import { formatJcs } from './canonical.js';
import {
  SyncHttp,
  SyncHttpError,
  type PurgeConfirmation,
} from './sync-http.js';
import type { ModeImpact, SyncCondition } from './sync-types.js';
import { TeamMemoryUnsupported, type MemoryReader } from './session-memory.js';
import {
  discoverServer,
  mcpOperation,
  type ServerDiscovery,
} from '../server_resolution.js';
import { tlsAwareFetch } from '../tls_trust.js';

/** Reuses the selected MCP grant; a rejected Bearer gets at most one shared refresh, never a login. */
export function mcpSyncHttp(
  port: McpBearerConnection,
  onDiscoveryOrHome?: ((discovery: ServerDiscovery) => void) | string,
  home?: string,
): SyncHttp {
  const onDiscovery =
    typeof onDiscoveryOrHome === 'function' ? onDiscoveryOrHome : undefined;
  const resolvedHome =
    typeof onDiscoveryOrHome === 'string' ? onDiscoveryOrHome : home;
  const tlsFetch = tlsAwareFetch({ home: resolvedHome });
  const fetcher: typeof fetch = async (input, init) => {
    try {
      port.assertActive();
    } catch {
      return new Response(JSON.stringify({ code: 'SOURCE_UNAVAILABLE' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }
    const response = await tlsFetch(input, init);
    try {
      port.assertActive();
    } catch {
      await response.body?.cancel();
      return new Response(JSON.stringify({ code: 'SOURCE_UNAVAILABLE' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (response.status !== 401) return response;
    const sent = new Headers(init?.headers)
      .get('authorization')
      ?.replace(/^Bearer /i, '');
    let token: string;
    try {
      token = await port.token(
        init?.signal ?? AbortSignal.timeout(30000),
        sent,
      );
    } catch {
      await response.body?.cancel();
      init?.signal?.throwIfAborted();
      return new Response(JSON.stringify({ code: 'SOURCE_UNAVAILABLE' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (token === sent) return response;
    await response.body?.cancel();
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${token}`);
    const retried = await tlsFetch(input, { ...init, headers });
    try {
      port.assertActive();
      return retried;
    } catch {
      await retried.body?.cancel();
      return new Response(JSON.stringify({ code: 'SOURCE_UNAVAILABLE' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }
  };
  return new SyncHttp(
    port.server,
    async (signal) => {
      try {
        return await port.token(signal);
      } catch {
        throw new SyncHttpError(401, 'SOURCE_UNAVAILABLE');
      }
    },
    fetcher,
    async (signal) => {
      const resolved = await discoverServer(port.server, {
        signal,
        fetcher: tlsFetch,
      });
      onDiscovery?.(resolved);
      return resolved;
    },
  );
}
export interface KnowledgeConnectionStatus {
  condition: SyncCondition;
  mode: 'hub' | 'local' | null;
  clearing: boolean;
  lastSyncedAt: string | null;
  server: string;
  detail?: string | null;
  confirmation?: PurgeConfirmation | null;
  discovery?: ServerDiscovery['source'] | null;
  syncing?: boolean;
}
export class KnowledgeConnection {
  private client?: KnowledgeSync;
  private watcher?: FSWatcher;
  private http?: SyncHttp;
  private selected?: { name: string; port: McpBearerConnection };
  private unavailable: SyncCondition = 'paused';
  constructor(
    readonly home: string,
    private readonly settings: () => CircleSettings,
    private readonly secrets: () => Record<string, string>,
    private readonly mcp: McpManager,
    private readonly changed: (
      authorizationChanged?: boolean,
    ) => void = () => {},
    private readonly onDiscovery?: (discovery: ServerDiscovery) => void,
  ) {}
  status(): KnowledgeConnectionStatus {
    return {
      ...(this.client?.status ?? {
        condition: this.unavailable,
        mode: null,
        clearing: false,
        lastSyncedAt: null,
        detail: null,
        confirmation: null,
      }),
      server: this.settings().knowledge_sync.server,
      discovery: this.http?.discovery?.source ?? null,
      syncing: this.client?.busy ?? false,
    };
  }
  async discovery(signal: AbortSignal): Promise<ServerDiscovery> {
    if (!this.http) throw new McpLoginRequired();
    return this.http.resolve(signal);
  }
  connections(): { name: string; origin: string }[] {
    return buildMcpConnections(this.settings().mcpServers)
      .connections.filter(
        (c) => !!c.url && ['http', 'sse'].includes(c.transport),
      )
      .flatMap((c) => {
        // At the address its connection reaches; one that is no address once filled in is not offered
        const address = connectionAddress(c, this.secrets());
        return address
          ? [{ name: c.name, origin: new URL(address).origin }]
          : [];
      });
  }
  /** What selecting a connection means, from local records: no request is sent before the person selects it. */
  preview(name: string): {
    name: string;
    origin: string;
    binding: string;
    /** This account has never finished a sync on this device: its personal content is about to go to the server. */
    firstSync: boolean;
  } {
    const port = this.port(name);
    return {
      name,
      origin: new URL(port.server).origin,
      binding: port.binding,
      firstSync: !syncedBefore(this.home, port.binding),
    };
  }
  private port(name: string): McpBearerConnection {
    const connection = buildMcpConnections(
      this.settings().mcpServers,
    ).connections.find((c) => c.name === name);
    if (!connection) throw Error('selected MCP connection unavailable');
    return backgroundMcpConnection(this.home, connection, this.secrets);
  }
  private configurationCurrent(name: string, binding: string): boolean {
    if (!existsSync(settingsPath(this.home))) return true;
    const global = loadSettings(this.home);
    return (
      global.knowledge_sync.server === name &&
      global.knowledge_sync.binding === binding &&
      JSON.stringify(mcpServer(global.mcpServers, name)) ===
        JSON.stringify(mcpServer(this.settings().mcpServers, name))
    );
  }
  async configure(): Promise<void> {
    await this.close();
    const saved = this.settings().knowledge_sync;
    if (!saved.server || !saved.binding) return;
    if (!this.configurationCurrent(saved.server, saved.binding)) {
      this.unavailable = 'paused';
      this.changed();
      return;
    }
    try {
      const port = this.port(saved.server);
      if (port.binding !== saved.binding) throw new McpLoginRequired();
      this.install(saved.server, port);
      this.client!.start();
    } catch {
      this.unavailable = 'login-required';
      this.changed();
    }
  }
  private install(name: string, port: McpBearerConnection): void {
    const selectedConfig = JSON.stringify(
      mcpServer(this.settings().mcpServers, name),
    );
    const assertCurrent = (): void => {
      port.assertActive();
      const saved = loadSettings(this.home);
      const selection = this.settings().knowledge_sync;
      if (
        JSON.stringify(mcpServer(saved.mcpServers, name)) !== selectedConfig ||
        (selection.server === name &&
          selection.binding === port.binding &&
          (saved.knowledge_sync.server !== name ||
            saved.knowledge_sync.binding !== port.binding))
      )
        throw new McpLoginRequired();
    };
    this.selected = { name, port };
    this.http = mcpSyncHttp(
      { ...port, assertActive: assertCurrent },
      this.onDiscovery,
      this.home,
    );
    this.client = new KnowledgeSync(this.home, this.http, {
      binding: port.binding,
      onStatus: () => this.changed(),
    });
    this.watcher = watch(this.home, (_event, file) => {
      if (
        file &&
        !['mcp-auth.json', 'secrets.json', 'settings.json'].includes(
          String(file),
        )
      )
        return;
      try {
        assertCurrent();
      } catch {
        this.unavailable = 'login-required';
        void this.close().finally(() => this.changed());
      }
    });
    this.watcher.unref();
  }
  async select(name: string, approvedBinding: string): Promise<void> {
    if (
      existsSync(settingsPath(this.home)) &&
      JSON.stringify(mcpServer(loadSettings(this.home).mcpServers, name)) !==
        JSON.stringify(mcpServer(this.settings().mcpServers, name))
    )
      throw Error('MCP settings changed; reload before selecting');
    const port = this.port(name);
    if (!approvedBinding || port.binding !== approvedBinding)
      throw Error('MCP authorization changed; select the connection again');
    await this.close();
    this.install(name, port);
    try {
      await this.client!.confirmBinding(true);
    } catch (error) {
      await this.close();
      throw error;
    }
    saveSettingsChange(this.home, (s) => {
      s.knowledge_sync = { server: name, binding: port.binding };
    });
    this.settings().knowledge_sync = { server: name, binding: port.binding };
    this.client!.start();
    this.changed();
  }
  async disconnect(): Promise<void> {
    await this.close();
    saveSettingsChange(this.home, (s) => {
      s.knowledge_sync = { server: '', binding: '' };
    });
    this.settings().knowledge_sync = { server: '', binding: '' };
    this.unavailable = 'paused';
    this.changed();
  }
  async synchronize(): Promise<void> {
    if (!this.client) throw Error('select an authorized MCP connection first');
    const condition = this.client.status.condition;
    if (condition === 'login-required') await this.client.resumeAuthorization();
    else if (condition === 'invalid') await this.client.retryInvalid();
    await this.client.runOnce(true);
  }
  async checkMode(
    mode: 'hub' | 'local',
    signal: AbortSignal,
  ): Promise<ModeImpact> {
    if (!this.http) throw Error('select an authorized MCP connection first');
    return this.http.request('modeCheck', {
      body: { mode },
      schema: 'personal-sync-mode-impact@1',
      signal,
    });
  }
  async changeMode(
    mode: 'hub' | 'local',
    preview: ModeImpact,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!this.client) throw Error('select an authorized MCP connection first');
    return this.client.changeMode(
      mode,
      async (current) => formatJcs(current) === formatJcs(preview),
      signal,
    );
  }
  async currentState(
    signal: AbortSignal,
  ): Promise<import('./sync-types.js').SyncState> {
    if (!this.http) throw new McpLoginRequired();
    return this.http.request('state', {
      schema: 'personal-sync-state@1',
      signal,
    });
  }
  async callForPerson(
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    write = false,
  ): Promise<unknown> {
    const saved = this.settings().knowledge_sync;
    this.checkAuthorization();
    if (!this.client || !saved.server) throw new McpLoginRequired();
    const port = this.port(saved.server);
    if (port.binding !== saved.binding) throw new McpLoginRequired();
    const result = write
      ? await this.mcp.personCall(saved.server, tool, args, signal)
      : await this.mcp.readOnly(saved.server, tool, args, signal);
    port.assertActive();
    if (!this.client) throw new McpLoginRequired();
    return result;
  }
  async callOperation(
    capability: string,
    members: Record<string, unknown>,
    signal: AbortSignal,
    write = false,
  ): Promise<unknown | null> {
    const call = mcpOperation(
      await this.discovery(signal),
      capability,
      members,
    );
    if (!call) return null;
    return this.callForPerson(call.tool, call.args, signal, write);
  }
  reader(): MemoryReader | undefined {
    const saved = this.settings().knowledge_sync;
    if (!saved.server) return undefined;
    const read: MemoryReader = async (members, signal) => {
      if (!this.client || !this.http) throw new McpLoginRequired();
      const call = mcpOperation(
        await this.http.resolve(signal),
        'team-memory-read',
        members,
      );
      if (!call) throw new TeamMemoryUnsupported();
      const port = this.port(saved.server);
      if (port.binding !== saved.binding) throw new McpLoginRequired();
      const result = await this.mcp.readOnly(
        saved.server,
        call.tool,
        call.args,
        signal,
      );
      port.assertActive();
      if (!this.client) throw new McpLoginRequired();
      return result;
    };
    read.inspectText = (text) =>
      this.mcp.assertNoCredentials(saved.server, text);
    return read;
  }
  checkAuthorization(): void {
    if (!this.selected || !this.client) return;
    try {
      this.selected.port.assertActive();
      if (
        !this.configurationCurrent(
          this.selected.name,
          this.selected.port.binding,
        )
      )
        throw new McpLoginRequired();
    } catch {
      this.unavailable = 'login-required';
      void this.close().finally(() => this.changed());
    }
  }
  notify(): void {
    this.client?.notify();
  }
  async close(): Promise<void> {
    const client = this.client;
    this.watcher?.close();
    this.watcher = undefined;
    this.client = undefined;
    this.http = undefined;
    this.selected = undefined;
    if (client) this.changed(true);
    await client?.close();
  }
}
