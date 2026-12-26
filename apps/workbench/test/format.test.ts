import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { agentActivityText } from '../src/model/activity.ts';
import {
  completionFailureText,
  completionNoticeText,
  withoutDuplicateStops,
} from '../src/model/completion.ts';
import type { Message } from '../src/model/types.ts';
import { setLanguage } from '../src/i18n/index.ts';
import { planVisible } from '../../../src/plan_state.ts';
import { waitingSentence } from '../../../src/job_notice_words.ts';
import {
  contextPercent,
  formatBusyElapsed,
  formatTokens,
  formatWindow,
  nextBusySeconds,
} from '../src/model/format.ts';
import { elapsedText } from '../src/model/elapsed.ts';
import { focusMarkedField } from '../src/model/dialog-focus.ts';
import {
  DESKTOP_SEARCH_CHORD,
  DESKTOP_SETTINGS_CHORD,
  formatChord,
  isDesktopSearch,
  isDesktopSettings,
} from '../src/model/shortcuts.ts';
import {
  addressParts,
  browserApprovalInput,
  browserEventAddress,
  connectionKind,
  browserOpened,
  browserTabChanged,
  dialogSource,
  hasToolInput,
  isSessionBrowser,
  shownDialog,
} from '../src/model/browser.ts';

test('a duration reads in the window language and keeps the terminal form in English', (t) => {
  t.after(() => setLanguage('en'));
  const rows = [
    [formatBusyElapsed(12.44), '12.4 秒'],
    [formatBusyElapsed(64), '1 分 4 秒'],
    [formatBusyElapsed(7380), '2 小时 3 分'],
    ['0s', '0 秒'],
  ] as const;
  for (const [value, chinese] of rows) {
    setLanguage('en');
    assert.equal(elapsedText(value), value);
    setLanguage('zh-CN');
    assert.equal(elapsedText(value), chinese);
  }
  // What is not a duration of Circle's own is shown as it came
  for (const value of ['', '3m', 'timed out after 2s', '1h 2m 3s'])
    assert.equal(elapsedText(value), value);
});

test('only typed completion diagnostics translate; model and provider text stay verbatim', (t) => {
  t.after(() => setLanguage('en'));
  const failures = [
    ['empty_response', 'model returned an empty response', '模型返回了空响应'],
    [
      'output_limit',
      'model output limit reached; response incomplete',
      '模型达到输出上限，响应未完成',
    ],
    [
      'missing_finish',
      'model response ended without a complete finish signal',
      '模型响应缺少完整的结束信号',
    ],
    ['filtered', 'model response was filtered', '模型响应被过滤'],
    [
      'paused',
      'model response paused before completion',
      '模型响应尚未完成便暂停',
    ],
    [
      'unknown_finish',
      'model response ended with an unknown finish reason',
      '模型响应的结束原因未知',
    ],
    [
      'repetition_stopped',
      'model response stopped after repeating; response incomplete',
      '模型因重复输出而停止，响应未完成',
    ],
  ] as const;
  setLanguage('en');
  for (const [code, english] of failures)
    assert.equal(completionFailureText(code), english);
  setLanguage('zh-CN');
  for (const [code, , chinese] of failures)
    assert.equal(completionFailureText(code), chinese);
  setLanguage('en');
  assert.equal(
    completionNoticeText({ text: 'partial', interrupted: true }),
    '✖ Interrupted',
  );
  setLanguage('zh-CN');
  assert.equal(
    completionNoticeText({ text: 'partial', interrupted: true }),
    '✖ 已中断',
  );
  const text = '✖ model returned an empty response';
  assert.equal(completionNoticeText({ text }), text);
  assert.equal(
    completionNoticeText({ text, completionFailure: 'empty_response' }),
    '✖ 模型返回了空响应',
  );
  // The endpoint's own words stay under the translated cause, in the details copied
  assert.equal(
    completionNoticeText({
      text: '✖ model context window exhausted; response incomplete\ncontext_length_exceeded: 400 Your input exceeds the context window of this model.',
      completionFailure: 'context_limit',
    }),
    '✖ 模型上下文已满，响应未完成\ncontext_length_exceeded: 400 Your input exceeds the context window of this model.',
  );
});

test("a finished job's notice that waits for the next message keeps the job's line and is translated after it", (context) => {
  context.after(() => setLanguage('en'));
  const line = 'j21 done · stage 21 · 7m 38s';
  // The sentences are the runtime's own, so a change of its words fails here and not in front of a person
  const limit = waitingSentence(line, { why: 'limit', most: 20 });
  const one = waitingSentence('j2 failed · exit 1 · npm test · 4s', {
    why: 'limit',
    most: 1,
  });
  const stopped = waitingSentence(line, { why: 'stopped' });
  assert.equal(
    limit,
    line + ' · waits for your message after 20 turns in a row started by jobs',
  );
  setLanguage('en');
  for (const text of [limit, one, stopped])
    assert.equal(completionNoticeText({ text }), text);
  setLanguage('zh-CN');
  assert.equal(
    completionNoticeText({ text: limit }),
    line + ' · 已连续由任务触发 20 轮，等待下一条消息',
  );
  assert.equal(
    completionNoticeText({ text: one }),
    'j2 failed · exit 1 · npm test · 4s · 由任务触发 1 轮后，等待下一条消息',
  );
  assert.equal(
    completionNoticeText({ text: stopped }),
    line + ' · 等待下一条消息',
  );
  // The line of a workflow's run also says how many of its agents ended without a result
  const partly =
    'j3 done · workflow audit · 2h 4m · 3 of 40 agents without a result';
  assert.equal(
    completionNoticeText({ text: waitingSentence(partly, { why: 'stopped' }) }),
    partly + ' · 等待下一条消息',
  );
  // A text that only ends in the same words, with no job's line before it, is left as it is
  const title = 'echo waits for your message';
  assert.equal(completionNoticeText({ text: title }), title);
});

test('a stopped reply keeps one interrupt mark, under the stats', () => {
  const row = (
    role: Message['role'],
    text: string,
    extra: Partial<Message> = {},
  ): Message => ({
    id: role + ':' + text,
    parentId: null,
    role,
    text,
    at: '2026-10-16T00:00:00.000Z',
    ...extra,
  });
  const assistant = row('assistant', 'partial answer', { interrupted: true });
  const notice = row('notice', '✖ Interrupted', { interrupted: true });
  const tool = row('tool', '');
  const shown = withoutDuplicateStops([
    row('user', 'hello'),
    assistant,
    tool,
    notice,
    row('user', 'again'),
    row('notice', '✖ 已中断', { interrupted: true }),
  ]);
  assert.deepEqual(
    shown.map((message) => message.text),
    ['hello', 'partial answer', '', 'again', '✖ 已中断'],
  );
  assert.equal(shown.filter((message) => message.interrupted).length, 2);
  assert.equal(
    withoutDuplicateStops([
      row('assistant', '', { interrupted: true, thinking: 'only' }),
      notice,
    ]).some((message) => message.role === 'notice'),
    true,
  );
});

test('completed plans hide in either renderer, except while their plan-exit decision waits', () => {
  assert.equal(planVisible([{ status: 'completed' }]), false);
  assert.equal(planVisible([{ status: 'completed' }], true), true);
  assert.equal(planVisible([{ status: 'pending' }]), true);
});

test('agent activity localizes interface state, keeps real tool text and gives waiting priority', (t) => {
  t.after(() => setLanguage('en'));
  const agent = {
    status: 'running' as const,
    activity: 'Read(notes.txt)',
    description: 'old task description',
  };
  assert.equal(agentActivityText(agent), 'Read(notes.txt)');
  assert.equal(
    agentActivityText({ ...agent, status: 'waiting' }),
    'waiting for you',
  );
  setLanguage('zh-CN');
  assert.equal(agentActivityText(agent), 'Read(notes.txt)');
  assert.equal(
    agentActivityText({ ...agent, status: 'waiting' }),
    '等待回应中',
  );
  assert.equal(agentActivityText({ ...agent, activity: 'working' }), '工作中');
});

// tests/desktop-format.test.ts in the root suite holds these equal to the terminal's.
test('the footer and busy word write numbers as the terminal does', () => {
  assert.deepEqual([0, 840, 1000, 12_345, 7_824_000].map(formatTokens), [
    '0',
    '840',
    '1.0k',
    '12.3k',
    '7.8M',
  ]);
  assert.equal(formatWindow(1_000_000), '1.0M');
  assert.equal(formatWindow(128_000), '128.0k');
  assert.deepEqual([12.44, 185, 3725].map(formatBusyElapsed), [
    '12.4s',
    '3m 5s',
    '1h 2m',
  ]);
  assert.equal(contextPercent(12_500, 1_000_000), 1.25);
  assert.equal(contextPercent(null, 1_000_000), null);
  assert.equal(contextPercent(10, null), null);
  assert.equal(contextPercent(5_000_000, 1000), 999);
  assert.equal(nextBusySeconds(undefined, 8.1), 8.1);
  assert.equal(nextBusySeconds(8.1, 7.8), 8.1);
  assert.equal(nextBusySeconds(8.1, 8.4), 8.4);
  assert.equal(nextBusySeconds(8.1, Number.NaN), 8.1);
  assert.equal(formatChord('alt+up'), 'Alt+Up');
  assert.equal(formatChord('ctrl+shift+p'), 'Ctrl+Shift+P');
  assert.equal(formatChord('f3'), 'f3');
  assert.equal(formatChord('f12'), 'f12');
  assert.equal(formatChord('F2'), 'F2');
  assert.equal(DESKTOP_SEARCH_CHORD, 'mod+k');
  assert.equal(formatChord(DESKTOP_SEARCH_CHORD), 'Ctrl+K');
  assert.equal(formatChord('ctrl+r'), 'Ctrl+R');
  const key = (
    name: string,
    mods: { ctrl?: boolean; meta?: boolean; shift?: boolean } = {},
  ) =>
    isDesktopSearch({
      key: name,
      ctrlKey: Boolean(mods.ctrl),
      altKey: false,
      shiftKey: Boolean(mods.shift),
      metaKey: Boolean(mods.meta),
    });
  assert.equal(key('k', { ctrl: true }), true);
  assert.equal(key('k', { meta: true }), true);
  assert.equal(key('p', { ctrl: true, shift: true }), false);
  assert.equal(DESKTOP_SETTINGS_CHORD, 'mod+,');
  assert.equal(formatChord(DESKTOP_SETTINGS_CHORD), 'Ctrl+,');
  const comma = (
    name: string,
    mods: { ctrl?: boolean; meta?: boolean; shift?: boolean } = {},
  ) =>
    isDesktopSettings({
      key: name,
      ctrlKey: Boolean(mods.ctrl),
      altKey: false,
      shiftKey: Boolean(mods.shift),
      metaKey: Boolean(mods.meta),
    });
  assert.equal(comma(',', { ctrl: true }), true);
  assert.equal(comma(',', { meta: true }), true);
  assert.equal(comma(',', { ctrl: true, shift: true }), false);
  assert.equal(comma(','), false);
});

test('search opens with focus in the field, not on the close button', () => {
  let prevented = false;
  let focused = false;
  const marked = {
    querySelector: (selector: string) => {
      assert.equal(selector, '[data-initial-focus]');
      return {
        focus() {
          focused = true;
        },
      };
    },
  };
  assert.equal(
    focusMarkedField(marked, {
      preventDefault() {
        prevented = true;
      },
    }),
    true,
  );
  assert.equal(prevented, true);
  assert.equal(focused, true);
  prevented = false;
  assert.equal(
    focusMarkedField(
      { querySelector: () => null },
      {
        preventDefault() {
          prevented = true;
        },
      },
    ),
    false,
  );
  assert.equal(prevented, false);
  const app = readFileSync(
    fileURLToPath(new URL('../src/app/App.tsx', import.meta.url)),
    'utf8',
  );
  const search = app.slice(
    app.indexOf('open={searchOpen}'),
    app.indexOf('<DialogHost'),
  );
  assert.match(search, /<SearchInput\s+autoFocus/);
  const shortcuts = readFileSync(
    fileURLToPath(new URL('../src/features/Dialogs.tsx', import.meta.url)),
    'utf8',
  );
  assert.match(shortcuts, /formatChord\('ctrl\+r'\), t\('search'\)/);
  const conversation = readFileSync(
    fileURLToPath(new URL('../src/features/Conversation.tsx', import.meta.url)),
    'utf8',
  );
  assert.match(
    conversation,
    /mapped === 'history\.search'\)\s*latestView\.current\.onCommand\(\)/,
  );
  const field = readFileSync(
    fileURLToPath(new URL('../src/components/common.tsx', import.meta.url)),
    'utf8',
  );
  assert.match(field, /data-initial-focus=\{focus \? '' : undefined\}/);
  const modal = readFileSync(
    fileURLToPath(new URL('../src/components/ui.tsx', import.meta.url)),
    'utf8',
  );
  assert.match(modal, /focusMarkedField\(event\.currentTarget, event\)/);
});

test('settings opens from the window, including a focused sidebar or composer', () => {
  const app = readFileSync(
    fileURLToPath(new URL('../src/app/App.tsx', import.meta.url)),
    'utf8',
  );
  const start = app.indexOf("addEventListener('keydown', handle, true)");
  assert.ok(start > 0);
  const effect = app.slice(app.lastIndexOf('useEffect', start), start);
  assert.match(effect, /isDesktopSettings\(event\)/);
  assert.match(effect, /navigate\('\/page\/settings'\)/);
  assert.doesNotMatch(effect, /tagName|INPUT|TEXTAREA|closest\(/);
  const sidebar = readFileSync(
    fileURLToPath(new URL('../src/components/Sidebar.tsx', import.meta.url)),
    'utf8',
  );
  assert.match(sidebar, /session-menu-gap/);
  assert.match(sidebar, /event\.stopPropagation\(\)/);
  const menu = readFileSync(
    fileURLToPath(new URL('../../desktop/src/main.ts', import.meta.url)),
    'utf8',
  );
  const fileStart = menu.indexOf("label: text('file')");
  const editStart = menu.indexOf("label: text('edit')");
  const file = menu.slice(fileStart, editStart);
  assert.match(file, /process\.platform === 'darwin'[\s\S]*\? \[\]/);
  assert.match(file, /settingsItem\(\)/);
  const shortcuts = readFileSync(
    fileURLToPath(new URL('../src/features/Dialogs.tsx', import.meta.url)),
    'utf8',
  );
  assert.match(shortcuts, /formatChord\(DESKTOP_SETTINGS_CHORD\)/);
});

test('a dialog shows over the tab that waits on it and names where it came from', () => {
  const dialog = (id: string, tab: string, origin: string) => ({
    id,
    tab,
    type: 'confirm' as const,
    message: 'Delete?',
    defaultPrompt: '',
    origin,
  });
  const state = {
    sessionId: 'browser:conversation1',
    url: 'about:blank',
    title: '',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    tab: 't2',
    dialogs: [
      dialog('d1', 't1', 'https://other.test'),
      dialog('d2', 't2', 'https://172.16.6.215:8888'),
    ],
  };
  assert.equal(shownDialog(state)?.id, 'd2');
  assert.equal(shownDialog({ ...state, tab: 't3' }), undefined);
  // A tab waiting on a dialog counts as opened even before its address is known
  assert.equal(browserOpened(state), true);
  assert.equal(dialogSource(state.dialogs[1]!), '172.16.6.215:8888');
  assert.equal(dialogSource(dialog('d3', 't1', '')), '');
  assert.equal(
    browserOpened({
      ...state,
      dialogs: [],
      warning: { host: 'nas.lan', error: 'net::ERR_CERT_AUTHORITY_INVALID' },
    }),
    true,
  );
});

test('browser events stay with their conversation', () => {
  const state = {
    sessionId: 'browser:conversation1',
    url: 'https://localhost/',
    title: 'local test',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    operating: true,
  };
  assert.equal(isSessionBrowser(state, 'conversation1'), true);
  assert.equal(isSessionBrowser(state, 'conversation2'), false);
  assert.equal(isSessionBrowser(state, 'browser:conversation1'), false);
  assert.equal(browserOpened(state), true);
  assert.equal(browserOpened({ ...state, url: '' }), false);
  assert.equal(browserOpened({ ...state, url: 'about:blank' }), false);
  assert.equal(browserOpened(null), false);
  assert.equal(
    browserOpened({
      ...state,
      url: '',
      failure: { url: 'http://localhost/', error: 'ERR_CONNECTION_REFUSED' },
    }),
    true,
  );
});

test('tool arguments omit empty containers and preserve browser approval values', () => {
  assert.equal(hasToolInput({}), false);
  assert.equal(hasToolInput([]), false);
  assert.equal(hasToolInput(undefined), false);
  assert.equal(hasToolInput({ text: '' }), true);
  assert.deepEqual(
    browserApprovalInput({
      url: 'https://localhost/login',
      ref: 'e3',
      element: 'username',
      text: 'admin\nsecond line',
      submit: false,
    }),
    [
      { key: 'url', value: 'https://localhost/login' },
      { key: 'ref', value: 'e3' },
      { key: 'element', value: 'username' },
      { key: 'text', value: 'admin\nsecond line' },
      { key: 'submit', value: 'false' },
    ],
  );
  assert.deepEqual(browserApprovalInput({}), []);
});

test('late blank browser events preserve the address being entered and back can clear it', () => {
  const state = {
    sessionId: 'browser:conversation1',
    url: 'about:blank',
    title: '',
    loading: false,
    canGoBack: false,
    canGoForward: false,
  };
  const typedAddress = 'https://localhost/login';
  assert.equal(
    browserEventAddress(state, true, true) ?? typedAddress,
    typedAddress,
  );
  assert.equal(
    browserEventAddress(state, false, false) ?? typedAddress,
    typedAddress,
  );
  assert.equal(
    browserEventAddress({ ...state, url: '' }, false, false) ?? typedAddress,
    typedAddress,
  );
  assert.equal(
    browserEventAddress(
      { ...state, url: 'https://localhost/new' },
      true,
      true,
    ) ?? typedAddress,
    typedAddress,
  );
  assert.equal(
    browserEventAddress({ ...state, url: typedAddress }, false, false),
    typedAddress,
  );
  assert.equal(browserEventAddress(state, false, true), '');
});

test('changing browser tabs replaces a failed draft, including a new empty tab', () => {
  const blank = {
    sessionId: 'browser:conversation1',
    tab: 't2',
    url: 'about:blank',
    title: '',
    loading: false,
    canGoBack: false,
    canGoForward: false,
  };
  assert.equal(browserEventAddress(blank, true, false, true), '');
  assert.equal(
    browserEventAddress(
      { ...blank, url: 'https://localhost/other' },
      true,
      true,
      true,
    ),
    'https://localhost/other',
  );
  assert.equal(
    browserEventAddress(
      { ...blank, tab: undefined, url: '' },
      true,
      false,
      true,
    ),
    '',
  );
  assert.equal(
    browserEventAddress(
      { ...blank, url: 'https://localhost/loading' },
      true,
      true,
      false,
    ),
    undefined,
  );
});

test('the first blank browser tab arriving after address input preserves the draft', () => {
  const state = {
    sessionId: 'browser:conversation1',
    tab: 't1',
    url: 'about:blank',
    title: '',
    loading: false,
    canGoBack: false,
    canGoForward: false,
  };
  const draft = 'http://127.0.0.1:8765/fixture';
  let previous: string | undefined;
  let editing = true;
  let address = draft;
  for (const next of [state, { ...state, loading: true }]) {
    const changed = browserTabChanged(previous, next.tab);
    if (changed) editing = false;
    previous = next.tab;
    address = browserEventAddress(next, editing, false, changed) ?? address;
    assert.equal(address, draft);
    assert.equal(editing, true);
  }
  const nextTab = { ...state, tab: 't2' };
  const changed = browserTabChanged(previous, nextTab.tab);
  assert.equal(changed, true);
  assert.equal(browserEventAddress(nextTab, editing, false, changed), '');
  assert.equal(browserTabChanged('t2', undefined), true);
});

test('the address bar shows an address as Chrome does, and names its connection', () => {
  assert.deepEqual(addressParts('https://example.test/a/b?c=1#d'), {
    host: 'example.test',
    rest: '/a/b?c=1#d',
  });
  // A bare site shows without its trailing slash
  assert.deepEqual(addressParts('http://127.0.0.1:8080/'), {
    host: '127.0.0.1:8080',
    rest: '',
  });
  assert.deepEqual(addressParts('https://user:secret@example.test/x'), {
    host: 'example.test',
    rest: '/x',
  });
  assert.deepEqual(addressParts('about:blank'), {
    host: '',
    rest: 'about:blank',
  });
  // A workspace page shows its path, never its token, and a PDF its file
  assert.deepEqual(
    addressParts(
      'circle-local://0123456789abcdef0123456789abcdef/designs/a%20b/page.html?x#y',
    ),
    { host: '', rest: 'designs/a b/page.html' },
  );
  assert.deepEqual(addressParts('file:///work/%E6%96%87/spec.pdf'), {
    host: '',
    rest: '/work/文/spec.pdf',
  });
  assert.equal(
    connectionKind({ url: 'circle-local://0123/designs/page.html' }),
    'local',
  );
  assert.equal(connectionKind({ url: 'file:///work/spec.pdf' }), 'local');
  assert.equal(connectionKind(null), 'none');
  assert.equal(connectionKind({ url: 'about:blank' }), 'none');
  assert.equal(connectionKind({ url: 'https://example.test/' }), 'https');
  assert.equal(connectionKind({ url: 'http://example.test/' }), 'http');
  assert.equal(
    connectionKind({ url: 'https://example.test/', insecure: true }),
    'insecure',
  );
  assert.equal(
    connectionKind({ url: 'https://example.test/', warning: {} }),
    'warning',
  );
  assert.equal(
    connectionKind({
      url: 'about:blank',
      failure: { url: 'http://down.test/' },
    }),
    'http',
  );
});
