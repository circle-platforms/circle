import { t } from '../i18n/index.ts';
import { isKnowledgeTool, knowledgeToolTitle } from './knowledge-tools.ts';

// Why the core asks, as approvals.ts words it; a reason not listed is shown as it is.
const REASONS: Record<string, () => string> = {
  'changes personal knowledge or memory and always needs your confirmation':
    () =>
      t(
        'changes personal knowledge or memory and always needs your confirmation',
      ),
  'changes files in the workspace': () => t('changes files in the workspace'),
  'changes files outside the workspace': () =>
    t('changes files outside the workspace'),
  "changes git's or Circle's own files": () =>
    t("changes git's or Circle's own files"),
  'changes what sessions read from .claude': () =>
    t('changes what sessions read from .claude'),
  'deletes files': () => t('deletes files'),
  'runs a shell command': () => t('runs a shell command'),
  'only reads': () => t('only reads'),
  'destructive operation': () => t('destructive operation'),
  'python code deletes files': () => t('python code deletes files'),
  'encoded command': () => t('encoded command'),
  'nested too deep to read': () => t('nested too deep to read'),
  'command could not be parsed': () => t('command could not be parsed'),
  'shows the model the whole screen': () =>
    t('shows the model the whole screen'),
  'shows the side vision model the whole screen': () =>
    t('shows the side vision model the whole screen'),
  'opens a page in the browser': () => t('opens a page in the browser'),
  'clicks in the browser': () => t('clicks in the browser'),
  'types in the browser': () => t('types in the browser'),
  'chooses an option in the browser': () =>
    t('chooses an option in the browser'),
  'presses a key in the browser': () => t('presses a key in the browser'),
  'answers a dialog in the browser': () => t('answers a dialog in the browser'),
  "manages the browser's tabs": () => t("manages the browser's tabs"),
  'runs a recorded browser script': () => t('runs a recorded browser script'),
  'trusts an untrusted certificate': () => t('trusts an untrusted certificate'),
  'gives the page files': () => t('gives the page files'),
  'keeps a download': () => t('keeps a download'),
  'clicks a coordinate target': () => t('clicks a coordinate target'),
  'types in your terminal': () => t('types in your terminal'),
  'types this command into your terminal': () =>
    t('types this command into your terminal'),
  'restarts this terminal and types into it': () =>
    t('restarts this terminal and types into it'),
  'restarts this terminal and types this command into it': () =>
    t('restarts this terminal and types this command into it'),
  'runs the line on the screen': () => t('runs the line on the screen'),
  // An MCP or extension tool; the card's heading names it
  'can change state': () => t('can change state'),
  'its MCP server says it can delete or overwrite data': () =>
    t('its MCP server says it can delete or overwrite data'),
  'its MCP server says it only reads; the call sends it a local file or a secret':
    () =>
      t(
        'its MCP server says it only reads; the call sends it a local file or a secret',
      ),
  'its MCP server asks that a person approve every call': () =>
    t('its MCP server asks that a person approve every call'),
  'opens a terminal session on a device': () =>
    t('opens a terminal session on a device'),
  'types to the device': () => t('types to the device'),
  'trusts an unknown device host key': () =>
    t('trusts an unknown device host key'),
};
export const requestReason = (reason?: string) => {
  if (!reason) return '';
  if (REASONS[reason]) return REASONS[reason]!();
  if (reason.startsWith('starts a workflow:'))
    return t('starts a workflow: {detail}', {
      detail: reason.slice('starts a workflow:'.length).trim(),
    });
  if (reason.startsWith('deletes a critical path:'))
    return t('deletes a critical path: {detail}', {
      detail: reason.slice('deletes a critical path:'.length).trim(),
    });
  return reason;
};

/** The input of a terminal call for one of your own terminal tabs, when it is one. */
function tabInput(item: {
  tool?: string;
  input?: Record<string, unknown>;
}): Record<string, unknown> | undefined {
  const input = item.input;
  return item.tool?.startsWith('terminal_') &&
    typeof input?.terminal === 'string' &&
    input.terminal.startsWith('local:')
    ? input
    : undefined;
}

/**
 * The number of the terminal tab of yours a terminal call is for, when it is one: the
 * runtime adds `terminal` (`local:<id>`) and `ordinal` to such a call's input.
 */
export function terminalTabNumber(item: {
  tool?: string;
  input?: Record<string, unknown>;
}): number | undefined {
  const ordinal = tabInput(item)?.ordinal;
  return typeof ordinal === 'number' ? ordinal : undefined;
}

/**
 * The name you gave the terminal tab a terminal call is for: the runtime adds it as
 * `tab_name`, and the tab shows it instead of its number.
 */
export function terminalTabName(item: {
  tool?: string;
  input?: Record<string, unknown>;
}): string | undefined {
  const name = tabInput(item)?.tab_name;
  return typeof name === 'string' && name ? name : undefined;
}

/**
 * What an approval card is headed with: the tool, or the terminal tab it is for, named
 * as that tab reads.
 */
export function approvalHeading(item: {
  title: string;
  tool?: string;
  input?: Record<string, unknown>;
}): string {
  if (isKnowledgeTool(item.tool)) return knowledgeToolTitle(item.tool);
  const name = terminalTabName(item);
  if (name) return name;
  const tab = terminalTabNumber(item);
  return tab ? t('terminal {n}', { n: tab }) : (item.tool ?? item.title);
}
