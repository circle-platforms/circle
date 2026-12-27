import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
export const COMPONENT_SUITES = Object.freeze([
  'editor-ui.mjs',
  'external-file-access-ui.mjs',
  'external-file-entry-ui.mjs',
  'context-index-resize-ui.mjs',
  'virtual-file-tree-ui.mjs',
  'project-index-journey-ui.mjs',
  'settings-navigation-ui.mjs',
  'settings-dialog-ui.mjs',
  'resource-boundary-ui.mjs',
  'pending-operations-ui.mjs',
  'conversation-requests-ui.mjs',
  'safe-file-undo-ui.mjs',
  'conversation-folding-ui.mjs',
  'markdown-render-ui.mjs',
  'transcript-rows-ui.mjs',
  'large-file-tree-ui.mjs',
  'recovered-input-ui.mjs',
  'child-terminal-rendered-match-ui.mjs',
  'tool-text-output-ui.mjs',
  'keyboard-navigation-ui.mjs',
  'icon-button-press-ui.mjs',
  'press-action-ui.mjs',
  'paste-default-ui.mjs',
  'native-editable-shortcuts-ui.mjs',
  'terminal-window-keys-ui.mjs',
  'windowed-mount-ui.mjs',
  'native-terminal-search-ui.mjs',
  'workspace-shell-ui.mjs',
  'original-browser-shell-ui.mjs',
  'native-terminal-fit-ui.mjs',
  'runtime-failure-ui.mjs',
  'runtime-wait-ui.mjs',
  'session-navigation-ui.mjs',
  'delete-session-ui.mjs',
  'response-readability-ui.mjs',
  'workspace-layout-ui.mjs',
  'agent-source-return-ui.mjs',
  'agent-source-owner-ui.mjs',
  'native-terminal-context-ui.mjs',
  'terminal-selection-preview-ui.mjs',
  'file-source-heading-ui.mjs',
  'sidebar-workspace-label-ui.mjs',
  'github-connection-ui.mjs',
  'native-terminal-tabs-ui.mjs',
  'extension-feedback-ui.mjs',
  'conversation-reading-anchor-ui.mjs',
  'github-plugin-ui.mjs',
  'hub-extension-ui.mjs',
  'knowledge-sync-ui.mjs',
  'command-terminal-handoff-ui.mjs',
  'github-permissions-ui.mjs',
  'github-feedback-ui.mjs',
  'reading-live-pressure-ui.mjs',
  'fullview-resource-ui.mjs',
  'fullview-browser-shell-ui.mjs',
  'browser-chrome-ui.mjs',
  'github-authorization-phase-ui.mjs',
  'terminal-accessibility-ui.mjs',
  'terminal-mode-ui.mjs',
  'screenshot-thumb-ui.mjs',
  'task-review-ui.mjs',
  'gutter-marks-ui.mjs',
  'task-limits-recovery-ui.mjs',
  'overview-actions-ui.mjs',
  'files-git-marks-ui.mjs',
  'drawer-auto-open-ui.mjs',
  'overview-cards-ui.mjs',
  'goal-card-ui.mjs',
  'workflow-run-ui.mjs',
  'transcript-layout-ui.mjs',
  'row-actions-ui.mjs',
  'plan-folder-links-ui.mjs',
  'file-types-ui.mjs',
  'diff-block-ui.mjs',
  'notice-timers-ui.mjs',
  'tool-summary-line-ui.mjs',
  'git-changes-refresh-ui.mjs',
  'plan-review-ui.mjs',
  'terminal-tab-menu-ui.mjs',
  'skills-page-ui.mjs',
  'remote-bot-chat-ui.mjs',
  'composer-frame-ui.mjs',
  'plan-usage-ui.mjs',
  // The design check at every picture, on pages made for it (#688)
  'conformance-ui.mjs',
]);

/**
 * How long the longer suites take on GitHub's Linux runners, in seconds: the median of the four runs
 * from 2026-12-26 to 2026-12-27, and for the goal's card, which had not run there, its time on a
 * Mac by what the others take longer. A suite that takes over 20 s is given its time here; the job's
 * log has the time of each start.
 */
export const SUITE_SECONDS = Object.freeze({
  'workflow-run-ui.mjs': 202,
  'terminal-mode-ui.mjs': 115,
  'hub-extension-ui.mjs': 110,
  'plan-usage-ui.mjs': 99,
  'native-terminal-tabs-ui.mjs': 98,
  'reading-live-pressure-ui.mjs': 74,
  'goal-card-ui.mjs': 64,
  'workspace-shell-ui.mjs': 59,
  'agent-source-return-ui.mjs': 50,
  'extension-feedback-ui.mjs': 41,
  'settings-dialog-ui.mjs': 39,
  'editor-ui.mjs': 39,
  'tool-text-output-ui.mjs': 35,
  'fullview-resource-ui.mjs': 34,
  'native-terminal-fit-ui.mjs': 30,
  'file-source-heading-ui.mjs': 30,
  'github-plugin-ui.mjs': 29,
  'response-readability-ui.mjs': 27,
  'command-terminal-handoff-ui.mjs': 24,
  'runtime-failure-ui.mjs': 24,
  'paste-default-ui.mjs': 24,
  'original-browser-shell-ui.mjs': 23,
  'workspace-layout-ui.mjs': 23,
  'browser-chrome-ui.mjs': 21,
  'native-terminal-search-ui.mjs': 21,
  'knowledge-sync-ui.mjs': 20,
});
/** What a suite without a time of its own takes on average. */
export const OTHER_SECONDS = 9;

/**
 * One shard of the ordered list. The shards are disjoint, together cover the list and take about
 * as long as one another, so the workflow can run them as parallel jobs, each with its own budget,
 * instead of every journey sharing one step's wall clock (#296): from the longest suite on, each
 * goes to the shard that has the least so far. A shard keeps the order of the list.
 */
export function componentShard(
  suites,
  index,
  count,
  nameOf = (suite) => suite,
) {
  if (
    !Number.isInteger(count) ||
    count < 1 ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= count
  )
    throw Error(`invalid component shard ${index}/${count}`);
  const seconds = suites.map(
    (suite) => SUITE_SECONDS[nameOf(suite)] ?? OTHER_SECONDS,
  );
  const load = Array(count).fill(0);
  const shardOf = [];
  for (const position of suites
    .map((_, position) => position)
    .sort((a, b) => seconds[b] - seconds[a] || a - b)) {
    const least = load.indexOf(Math.min(...load));
    shardOf[position] = least;
    load[least] += seconds[position];
  }
  return suites.filter((_, position) => shardOf[position] === index);
}

/** Explicit suites run serially; a failed suite prevents later execution. */
export async function runComponentSuites({
  suites = COMPONENT_SUITES.map((name) => join(root, 'test', name)),
  shard,
  outputRoot = process.env.CIRCLE_COMPONENT_UI_OUTPUT ??
    join(root, '../desktop/artifacts/component-ui'),
  nodeArguments = [
    '--import',
    'tsx',
    '--import',
    new URL('./helpers/component-evidence.mjs', import.meta.url).href,
  ],
  environment = process.env,
  // A suite is ended when it says nothing for this long, not when it takes long in all:
  // the live-pressure suite took 56 to 173 s on shared runners, as fast as they were, while
  // it said each phase (#714). The quietest suite needs about 150 s to its first word there.
  silentMs = 180_000,
} = {}) {
  const selected = suites.map((file, position) => ({ file, position }));
  const run = shard
    ? componentShard(selected, shard.index, shard.count, ({ file }) =>
        file.split(/[\\/]/).at(-1),
      )
    : selected;
  await mkdir(outputRoot, { recursive: true });
  const output = await mkdtemp(join(outputRoot, 'attempt-'));
  const receipt = {
    output,
    startedAt: new Date().toISOString(),
    ...(shard ? { shard: { ...shard, ofSuites: suites.length } } : {}),
    suites: [],
  };
  const save = () =>
    writeFile(
      join(output, 'receipt.json'),
      JSON.stringify(receipt, null, 2) + '\n',
    );
  await save();
  for (const { file, position } of run) {
    const name = `${position + 1}-${file
      .split(/[\\/]/)
      .at(-1)
      .replace(/\.mjs$/, '')}`;
    const directory = join(output, name);
    await mkdir(directory);
    const result = {
      file,
      directory,
      state: 'running',
      startedAt: new Date().toISOString(),
    };
    receipt.suites.push(result);
    await save();
    const log = createWriteStream(join(directory, 'output.log'));
    console.log(`component UI ${name}`);
    const env = {
      ...environment,
      CIRCLE_COMPONENT_UI_EVIDENCE: directory,
      CIRCLE_BROWSER_UI_EVIDENCE: join(directory, 'browser-diagnostics'),
      CIRCLE_WINDOWED_EVIDENCE_DIR: join(directory, 'windowed-mount'),
      CIRCLE_TERMINAL_SEARCH_EVIDENCE: join(directory, 'terminal-search'),
      CIRCLE_UI_EVIDENCE: join(directory, 'original-shell'),
      CIRCLE_BROWSER_SHELL_EVIDENCE: join(directory, 'browser-shell'),
      CIRCLE_TERMINAL_FIT_EVIDENCE: join(directory, 'terminal-fit'),
      CIRCLE_FAILURE_UI_EVIDENCE: join(directory, 'runtime-failure'),
      CIRCLE_SESSION_NAV_EVIDENCE: join(directory, 'session-navigation'),
      CIRCLE_RESPONSE_UI_EVIDENCE: join(directory, 'response-readability'),
      CIRCLE_WORKSPACE_LAYOUT_EVIDENCE: join(directory, 'workspace-layout'),
    };
    const child = spawn(process.execPath, [...nodeArguments, file], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let timedOut = false;
    let timer;
    const heard = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, silentMs);
    };
    heard();
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk) => {
        if (!timedOut) heard();
        log.write(chunk);
        process.stdout.write(chunk);
      });
    const exit = await new Promise((resolveExit) => {
      child.once('error', (error) =>
        resolveExit({ code: null, signal: null, error: error.message }),
      );
      child.once('close', (code, signal) => resolveExit({ code, signal }));
    });
    clearTimeout(timer);
    await new Promise((resolveLog) => log.end(resolveLog));
    Object.assign(result, exit, {
      state: !timedOut && exit.code === 0 ? 'passed' : 'failed',
      timedOut,
      finishedAt: new Date().toISOString(),
    });
    await save();
    if (result.state !== 'passed')
      throw Error(
        `component UI failed: ${name}${timedOut ? ` said nothing for ${silentMs / 1000} s` : ''}; evidence: ${directory}`,
      );
  }
  receipt.finishedAt = new Date().toISOString();
  await save();
  return receipt;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const flag = process.argv.indexOf('--shard');
  if (flag === -1) await runComponentSuites();
  else {
    const match = /^(\d+)\/(\d+)$/.exec(process.argv[flag + 1] ?? '');
    if (!match) throw Error('usage: --shard <index>/<count>');
    await runComponentSuites({
      shard: { index: Number(match[1]), count: Number(match[2]) },
    });
  }
}
