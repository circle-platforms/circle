import type {
  CommandContext,
  ExtensionAPI,
  McpServerState,
} from '../../extensions.js';
import {
  findHubWithDiscovery,
  HUB_PORT,
  HUB_SERVER,
  hubComponentEntries,
  hubComponentName,
  hubComponentsAt,
  hubEntryFor,
  loginToHub,
  followHubComponents,
  syncHubComponents,
  type HubComponent,
  type HubComponents,
  type HubComponentSync,
  type HubDiscoveryInfo,
} from '../../hub_connection.js';
import { mcpServer, needsSignInOf } from '../../mcp_config.js';
import {
  formatVersionRequirementMessage,
  requirementFromDiscovery,
} from '../../circle_version_gate.js';
import { untrustedCertificateOf } from '../../tls_trust.js';
// The Hub extension: given a Hub's address, it finds the Hub's MCP endpoint and saves the MCP entry named Hub
// (src/hub_connection.ts), in the desktop from its page and in the terminal from /hub. Direct sign-in issues a
// member token via POST /api/circle-login/v1 and falls back to browser OAuth when must_change_password is returned.
// The components the Hub hosts, which its discovery document lists, come with it as ordinary MCP entries that sign in
// as the Hub's entry (mcp.md, sign_in_of): one sign-in, one renewal. They follow what the Hub lists each time it is
// connected or signed in to again, and when the extension loads.
const HUB_HINT =
  'Connect a Circle Hub: /hub <its IP address or URL>, /hub login [<IP address or URL>] to sign in directly with your Hub user name and password, or /hub logout to clear the saved sign-in and disconnect. Circle keeps the sign-in in mcp-auth.json in its data folder (never your password). The components the Hub hosts come with it, as servers named Hub-<name> that use the same sign-in. /mcp shows the entries and their tools; in the desktop the same is under Settings → Extensions → Hub.';

/**
 * Says where the Hub that was saved stands. One that waits for its sign-in gets no line in an interface that shows that
 * wait itself; elsewhere the command says where to sign in.
 */
function sayState(
  context: CommandContext,
  state: McpServerState,
  endpoint: string,
): void {
  if (state.state === 'signing-in') {
    if (!context.showsSignIns)
      context.append(
        [
          `Hub saved: ${endpoint}. Sign in on this page: ${state.signIn}`,
          ...(state.code ? [`and type this code there: ${state.code}`] : []),
          "Sign in on that page with your Hub user name and password, or be signed in to the Hub console in that browser, then confirm. /mcp shows the Hub's tools once you have signed in.",
        ].join('\n'),
      );
    return;
  }
  context.append(
    state.state === 'failed'
      ? `Hub saved: ${endpoint}, but it could not connect: ${state.error ?? 'no reason given'}. Fix that, then /mcp reconnect ${state.name}.`
      : `Hub connected: ${endpoint} · ${state.tools} tools.`,
  );
}

/** What a discovery says of the Hub's components, as the entries are brought in line with it. */
function listing(info: HubDiscoveryInfo): HubComponents {
  return {
    components: info.components ?? [],
    leftOut: info.componentsLeftOut ?? [],
  };
}

/**
 * Follows what the Hub lists, when the extension loads: the entries of its components are brought in line with its
 * discovery document, as when it is connected, but without a word and without touching the Hub's own entry. A Hub
 * that does not answer as the Hub the entry is, a turn that runs, or an interface that cannot change servers leave
 * everything as it was; the next load tries again. Nothing it does can fail the loading of the extension.
 */
async function followListedComponents(api: ExtensionAPI): Promise<void> {
  try {
    const endpoint = api.mcpServerUrl(HUB_SERVER);
    if (!endpoint) return;
    const work = (async (): Promise<void> => {
      try {
        const read = await hubComponentsAt(
          endpoint,
          api.tlsFetch,
          AbortSignal.any([api.signal, AbortSignal.timeout(10_000)]),
        );
        if (!read) return;
        await api.changeMcpServers((settings) => {
          // The Hub may have been removed while its listing was read: its components go with it
          followHubComponents(settings, endpoint, read.components);
        });
      } catch {
        // Not answering, or a turn is running: nothing was changed
      }
    })();
    // Circle waits for it when it closes the extension
    api.background(work);
    await work;
  } catch {
    // An interface without these: nothing to follow
  }
}

export function register(api: ExtensionAPI) {
  api.registerCommand(
    'hub',
    'connect a circle hub: /hub <IP address or URL> | /hub login [<IP address or URL>] | /hub logout',
    async (args, context) => {
      const raw = args.trim();
      if (!raw) {
        context.append(HUB_HINT);
        return;
      }
      const discoverEndpoint = async (
        target: string,
      ): Promise<HubDiscoveryInfo | undefined> => {
        for (;;) {
          try {
            return await findHubWithDiscovery(target, api.tlsFetch);
          } catch (error) {
            const cert = untrustedCertificateOf(error);
            if (cert && context.confirmCertificate) {
              const decision = await context.confirmCertificate(
                cert,
                api.signal,
              );
              if (decision === 'reject') {
                context.append(
                  `Cancelled Hub connection: untrusted certificate for ${cert.host} (${cert.fingerprint256 || cert.fingerprint}).`,
                );
                return undefined;
              }
              continue;
            }
            context.append(
              `No Circle Hub found at ${target}: ${error instanceof Error ? error.message : String(error)}`,
            );
            return undefined;
          }
        }
      };
      const checkVersion = async (
        endpoint: string,
        minCircleVersion?: string,
      ): Promise<void> => {
        const requirement = requirementFromDiscovery(
          {
            origin: new URL(endpoint).origin,
            minCircleVersion,
          },
          api.clientVersion,
        );
        if (requirement) {
          context.append(formatVersionRequirementMessage(requirement));
          await api.reportVersionRequirement(requirement);
        }
      };
      /** Saves and connects the Hub's entry, and says whether the entries of components were kept beside it. */
      const saveHub = async (
        endpoint: string,
      ): Promise<{ state: McpServerState; had: boolean }> => {
        const seen = { had: false };
        const state = await api.saveMcpServer(HUB_SERVER, (settings) => {
          seen.had = Object.keys(hubComponentEntries(settings)).length > 0;
          return hubEntryFor(settings, endpoint);
        });
        return { state, had: seen.had };
      };
      /**
       * The components the Hub lists, brought in as entries that sign in as the Hub's: added or changed ones are
       * connected, ones it stopped listing are taken away, one it lists that is not on its own origin is left out. A
       * person is told what happened to each, once. `had`: entries of components were kept; a Hub that lists none
       * then is as it always was, and nothing is saved or said.
       */
      const bringComponents = async (
        endpoint: string,
        listed: HubComponents,
        had: boolean,
      ): Promise<void> => {
        if (!listed.components.length && !had) {
          if (listed.leftOut.length)
            context.append(
              `Hub components left out: ${listed.leftOut.join('; ')}.`,
            );
          return;
        }
        const titles = new Map(
          listed.components.map((component: HubComponent) => [
            hubComponentName(component.id),
            component.title,
          ]),
        );
        const done: { sync?: HubComponentSync } = {};
        let states: McpServerState[];
        try {
          states = await api.changeMcpServers((settings) => {
            done.sync = syncHubComponents(
              settings,
              endpoint,
              listed.components,
            );
          });
        } catch (error) {
          context.append(
            `Hub components were not brought in: ${error instanceof Error ? error.message : String(error)}. /hub ${new URL(endpoint).origin} again when no turn runs.`,
          );
          return;
        }
        for (const state of states) {
          const title = titles.get(state.name) ?? state.name;
          // One that waits for the Hub's sign-in is said to have connected when that is over, where the interface
          // shows the wait
          if (state.error === needsSignInOf(HUB_SERVER)) {
            if (!context.showsSignIns)
              context.append(
                `Hub component ${title} saved as ${state.name}; it connects once you have signed in to the Hub.`,
              );
            continue;
          }
          context.append(
            state.state === 'connected'
              ? `Hub component ${title} connected as ${state.name} · ${state.tools} tools.`
              : `Hub component ${title} saved as ${state.name}, but it could not connect: ${state.error ?? 'no reason given'}. Fix that, then /mcp reconnect ${state.name}.`,
          );
        }
        if (done.sync?.removed.length)
          context.append(
            `The Hub no longer lists ${done.sync.removed.join(', ')}; removed.`,
          );
        if (done.sync?.conflicts.length)
          context.append(
            `Hub components not added, since you have servers of these names: ${done.sync.conflicts.join(', ')}.`,
          );
        if (listed.leftOut.length)
          context.append(
            `Hub components left out: ${listed.leftOut.join('; ')}.`,
          );
      };
      const loginMatch = /^login(?:\s+(.*))?$/i.exec(raw);
      if (loginMatch) {
        const target = (loginMatch[1] ?? '').trim();
        let endpoint: string | undefined;
        let minCircleVersion: string | undefined;
        let found: HubDiscoveryInfo | undefined;
        if (target) {
          found = await discoverEndpoint(target);
          if (!found) return;
          endpoint = found.endpoint;
          minCircleVersion = found.minCircleVersion;
        } else {
          endpoint = api.mcpServerUrl(HUB_SERVER);
        }
        if (!endpoint) {
          context.append('Usage: /hub login <Hub IP address or URL>');
          return;
        }
        const remembered = api.pluginLoginAccount(endpoint)?.username;
        const username =
          remembered ??
          (await api.askSecret(`Hub user name (${new URL(endpoint).origin})`, {
            mask: false,
            conceal: false,
          }));
        if (!username?.trim()) {
          context.append('Hub sign-in cancelled.');
          return;
        }
        const password = await api.askSecret(
          `Hub password for ${username.trim()} (${new URL(endpoint).origin})`,
          { mask: true, conceal: true },
        );
        if (!password) {
          context.append('Hub sign-in cancelled.');
          return;
        }
        let outcome;
        try {
          outcome = await loginToHub({
            addressOrEndpoint: endpoint,
            username: username.trim(),
            password,
            fetcher: api.tlsFetch,
          });
        } catch (error) {
          context.append(
            `Hub sign-in failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          return;
        }
        // What the Hub lists now: from the discovery just read, else read again for the Hub that was signed in to
        const listed =
          found && found.endpoint === outcome.endpoint
            ? listing(found)
            : await hubComponentsAt(
                outcome.endpoint,
                api.tlsFetch,
                AbortSignal.any([api.signal, AbortSignal.timeout(10_000)]),
              );
        if (outcome.kind === 'must_change_password') {
          api.clearPluginLoginGrant(outcome.endpoint);
          context.append(
            `${outcome.message} Opening browser sign-in to change your password…`,
          );
          const saved = await saveHub(outcome.endpoint);
          sayState(context, saved.state, outcome.endpoint);
          if (listed)
            await bringComponents(outcome.endpoint, listed, saved.had);
          await checkVersion(outcome.endpoint, minCircleVersion);
          return;
        }
        api.savePluginLoginGrant(outcome.endpoint, outcome.session);
        const saved = await saveHub(outcome.endpoint);
        sayState(context, saved.state, outcome.endpoint);
        if (listed) await bringComponents(outcome.endpoint, listed, saved.had);
        await checkVersion(outcome.endpoint, minCircleVersion);
        return;
      }
      const logoutMatch = /^logout(?:\s+(.*))?$/i.exec(raw);
      if (logoutMatch) {
        if ((logoutMatch[1] ?? '').trim()) {
          context.append('Usage: /hub logout');
          return;
        }
        const endpoint = api.mcpServerUrl(HUB_SERVER);
        if (!endpoint) {
          context.append('No Circle Hub is configured.');
          return;
        }
        const disconnected = await api.disconnectMcpServer(HUB_SERVER);
        const revoked = await api.revokePluginLoginGrant(endpoint);
        // The entry is only looked at: nothing is changed, so nothing is saved
        const entry: { headers?: unknown } = {};
        await api.changeMcpServers((settings) => {
          entry.headers = mcpServer(settings.mcpServers, HUB_SERVER)?.headers;
        });
        const ownHeader = Object.keys(entry.headers ?? {}).some(
          (name) => name.toLowerCase() === 'authorization',
        );
        context.append(
          [
            revoked === true
              ? `Signed out of the Hub (${endpoint}); the Hub confirmed that the sign-in is revoked.`
              : revoked
                ? `Removed the saved sign-in for the Hub (${endpoint}) from this computer; the Hub did not confirm that it is revoked: ${revoked}.`
                : `No sign-in was saved for the Hub (${endpoint}).`,
            ...(disconnected.length
              ? [`Disconnected ${disconnected.join(', ')}.`]
              : []),
            ...(ownHeader
              ? [
                  `The entry ${HUB_SERVER} in settings.json still has its own Authorization header: the next connection sends it.`,
                ]
              : []),
          ].join(' '),
        );
        return;
      }
      if (
        !/\s/.test(raw) &&
        !/[.:/]/.test(raw) &&
        raw.toLowerCase() !== 'localhost'
      ) {
        context.append(
          `Unknown /hub subcommand "${raw}". Usage: /hub <IP address or URL> | /hub login [<IP address or URL>] | /hub logout. A host of that name: /hub ${raw}:${HUB_PORT}`,
        );
        return;
      }
      const found = await discoverEndpoint(raw);
      if (!found) return;
      const endpoint = found.endpoint;
      const minCircleVersion = found.minCircleVersion;
      const saved = await saveHub(endpoint);
      sayState(context, saved.state, endpoint);
      await bringComponents(endpoint, listing(found), saved.had);
      await checkVersion(endpoint, minCircleVersion);
    },
  );
  // A Hub that was connected before, or that lists a component since, is followed without a command
  void followListedComponents(api);
}
