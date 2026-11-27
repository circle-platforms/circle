import type { ExtensionAPI, McpServerState } from '../../extensions.js';
import {
  findHubWithDiscovery,
  HUB_SERVER,
  hubEntryFor,
  loginToHub,
} from '../../hub_connection.js';
import {
  formatVersionRequirementMessage,
  requirementFromDiscovery,
} from '../../circle_version_gate.js';
import { untrustedCertificateOf } from '../../tls_trust.js';
// The Hub extension: given a Hub's address, it finds the Hub's MCP endpoint and saves the MCP entry named Hub
// (src/hub_connection.ts), in the desktop from its page and in the terminal from /hub. Direct sign-in issues a
// member token via POST /api/circle-login/v1 and falls back to browser OAuth when must_change_password is returned.
const HUB_HINT =
  'Connect a Circle Hub: /hub <its IP address or URL>, or /hub login <IP address or URL> to sign in directly with your Hub user name and password. Circle keeps the sign-in in mcp-auth.json in its data folder (never your password). /mcp shows the entry and its tools; in the desktop the same is under Settings → Extensions → Hub.';

function stateLine(state: McpServerState, endpoint: string): string {
  if (state.state === 'signing-in')
    return [
      `Hub saved: ${endpoint}. Sign in on this page: ${state.signIn}`,
      ...(state.code ? [`and type this code there: ${state.code}`] : []),
      "Use the invite code from the Hub's administrator, or sign in to the Hub's console in that browser first. /mcp shows the Hub's tools once you have signed in.",
    ].join('\n');
  if (state.state === 'failed')
    return `Hub saved: ${endpoint}, but it could not connect: ${state.error ?? 'no reason given'}. Fix that, then /mcp reconnect ${state.name}.`;
  return `Hub connected: ${endpoint} · ${state.tools} tools.`;
}

export function register(api: ExtensionAPI) {
  api.registerCommand(
    'hub',
    'connect a circle hub: /hub [login] <IP address or URL>',
    async (args, context) => {
      const raw = args.trim();
      if (!raw) {
        context.append(HUB_HINT);
        return;
      }
      const discoverEndpoint = async (
        target: string,
      ): Promise<
        { endpoint: string; minCircleVersion?: string } | undefined
      > => {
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
      const loginMatch = /^login(?:\s+(.*))?$/i.exec(raw);
      if (loginMatch) {
        const target = (loginMatch[1] ?? '').trim();
        let endpoint: string | undefined;
        let minCircleVersion: string | undefined;
        if (target) {
          const found = await discoverEndpoint(target);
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
        if (outcome.kind === 'must_change_password') {
          api.clearPluginLoginGrant(outcome.endpoint);
          context.append(
            `${outcome.message} Opening browser sign-in to change your password…`,
          );
          context.append(
            stateLine(
              await api.saveMcpServer(HUB_SERVER, (settings) =>
                hubEntryFor(settings, outcome.endpoint),
              ),
              outcome.endpoint,
            ),
          );
          await checkVersion(outcome.endpoint, minCircleVersion);
          return;
        }
        api.savePluginLoginGrant(outcome.endpoint, outcome.session);
        context.append(
          stateLine(
            await api.saveMcpServer(HUB_SERVER, (settings) =>
              hubEntryFor(settings, outcome.endpoint),
            ),
            outcome.endpoint,
          ),
        );
        await checkVersion(outcome.endpoint, minCircleVersion);
        return;
      }
      const found = await discoverEndpoint(raw);
      if (!found) return;
      const endpoint = found.endpoint;
      const minCircleVersion = found.minCircleVersion;
      const savedState = await api.saveMcpServer(HUB_SERVER, (settings) =>
        hubEntryFor(settings, endpoint),
      );
      context.append(stateLine(savedState, endpoint));
      await checkVersion(endpoint, minCircleVersion);
    },
  );
}
