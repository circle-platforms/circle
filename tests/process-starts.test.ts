// Every place in Circle's source that starts a process, or runs code the program does not ship with, is listed here
// with what holds it for a member's bot on the bot host: the operating system through the confinement (src/confinement.ts),
// or the reason a bot cannot reach it. A new place has to be listed, so that it is decided, not forgotten.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { test } from 'node:test';

const CONFINED = 'confined: it starts the process through the confinement';
const HOST = 'host side: it takes no command or path from a bot';
const NOT_REACHED = 'not reached by the bot host';

/** What starts a process (a file that imports node:child_process, or the MCP library's program transport). */
const STARTS: Record<string, string> = {
  'src/sandbox.ts':
    CONFINED + ' (Sandbox.execute: a command, a custom command)',
  'src/jobs.ts':
    CONFINED +
    ' (JobRegistry.launch: the execute tool, in the background too, and every script run)',
  'src/local_skills.ts':
    CONFINED +
    ' (runTool; the runner of a script run is started inside the confined shell)',
  'src/hooks.ts': CONFINED + ' (HookRunner: a hook)',
  'src/lsp_tool.ts': CONFINED + ' (LspClient: a language server)',
  'src/mcp_headers_helper.ts': CONFINED + ' (headersHelper of an MCP server)',
  'src/mcp_loader.ts':
    CONFINED + ' (the program of an MCP server, StdioClientTransport)',
  'src/confinement.ts':
    HOST +
    ' (the probe that runs a confined program once, to see that it confines)',
  'src/attribution.ts':
    HOST +
    ' (git config of the folder: only read for a headless run, which the bot host is not)',
  'src/read_only_command.ts':
    HOST + ' (git config --list: reads the configuration, starts nothing else)',
  'src/process_group.ts':
    HOST + ' (ends and looks at the processes of the host itself)',
  'src/output_encoding.ts':
    HOST +
    ' (the console code page of Windows, which the bot host does not run on)',
  'src/windows_stranded.ts': NOT_REACHED + ' (Windows only)',
  'src/worktrees.ts':
    NOT_REACHED +
    " (git, for the desktop's file backend, which the bot host does not have)",
  'src/browser/chrome.ts':
    NOT_REACHED +
    ' (the browser tools are added by the terminal and the desktop; the bot host adds none)',
  'src/ink/clipboard.ts':
    NOT_REACHED +
    " (the terminal's clipboard; the screenshot that uses it is turned off for a bot)",
  'src/open_url.ts':
    NOT_REACHED + ' (the bot host gives its runtime an openUrl that refuses)',
  'src/install_layout.ts': NOT_REACHED + ' (installing Circle)',
  'src/install_processes.ts': NOT_REACHED + ' (installing Circle)',
  'src/update.ts': NOT_REACHED + ' (updating Circle)',
  'src/uninstall.ts': NOT_REACHED + ' (removing Circle)',
  'src/scheduler.ts':
    NOT_REACHED + ' (circle schedule, a command of the person)',
  'src/tui/session_app.ts': NOT_REACHED + ' (the terminal interface)',
  'src/tui/terminal_status.ts': NOT_REACHED + ' (the terminal interface)',
};
/** What runs code that the program does not ship with, other than as a process. */
const RUNS_CODE: Record<string, string> = {
  'src/extensions.ts':
    "imports an extension into this very process: a project's is left out of a runtime that has a confinement (RuntimeOptions.confinement)",
  'src/workflow_script.ts':
    'a worker thread with no environment, a script in a vm context that has no require and no process; what it runs, it runs through the confined execute',
};

function sources(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sources(join(folder, entry.name))
      : /\.(ts|tsx|mts)$/.test(entry.name)
        ? [join(folder, entry.name)]
        : [],
  );
}
const root = resolve('.');
const files = sources(join(root, 'src')).map((file) =>
  relative(root, file).split('\\').join('/'),
);
const text = (file: string) => readFileSync(join(root, file), 'utf8');

test('every place that starts a process is one the confinement holds, or one a bot cannot reach', () => {
  const found = files.filter((file) =>
    /from 'node:child_process'|StdioClientTransport\(/.test(text(file)),
  );
  const unknown = found.filter((file) => !(file in STARTS));
  assert.deepEqual(
    unknown,
    [],
    'a place that starts a process is not listed: route it through the confinement of the bot host, or say why a bot cannot reach it: ' +
      unknown.join(', '),
  );
  const gone = Object.keys(STARTS).filter((file) => !found.includes(file));
  assert.deepEqual(
    gone,
    [],
    'listed but no longer a place that starts a process: ' + gone.join(', '),
  );
});

test('every place that runs code the program does not ship with, other than as a process, is listed', () => {
  const found = files.filter(
    (file) =>
      /new Worker\(/.test(text(file)) ||
      /\bimport\(\s*(?!['"`])/.test(text(file)) ||
      /\bnew vm\.Script\(|\bvm\.runIn/.test(text(file)),
  );
  assert.deepEqual(
    found.filter((file) => !(file in RUNS_CODE)),
    [],
    "a place that runs code is not listed: say what keeps a bot's code out of the bot host",
  );
});

test('the confined ways to start a process are the ones a bot reaches: each is given the confinement', () => {
  // The ones that are confined take the confinement; a change that drops it from one is seen here
  for (const [file, needle] of [
    ['src/sandbox.ts', 'this.confinement?.wrap('],
    ['src/jobs.ts', 'confinement?.wrap('],
    ['src/local_skills.ts', 'confinement?.wrap('],
    ['src/hooks.ts', 'this.options.confinement?.wrap('],
    ['src/lsp_tool.ts', 'confinement?.wrap('],
    ['src/mcp_headers_helper.ts', 'options.confinement?.wrap('],
    ['src/mcp_loader.ts', 'confinement.wrap('],
  ] as const)
    assert.ok(
      text(file).includes(needle),
      file + ' does not start its process through the confinement',
    );
});
