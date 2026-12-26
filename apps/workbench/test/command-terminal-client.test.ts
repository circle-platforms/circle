import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setLanguage } from '../src/i18n/index.ts';
import { commandTerminalUnavailable } from '../src/model/command-terminal-client.ts';

test('a command whose record was cleaned up says so, and does not ask to be opened again', (t) => {
  t.after(() => setLanguage('en'));
  setLanguage('en');
  assert.equal(
    commandTerminalUnavailable('cleaned'),
    'the record of this terminal was cleaned up',
  );
  setLanguage('zh-CN');
  assert.equal(commandTerminalUnavailable('cleaned'), '这份终端记录已清理');
  assert.equal(
    commandTerminalUnavailable('stale'),
    '命令终端来源已改变，请重新打开',
  );
});
