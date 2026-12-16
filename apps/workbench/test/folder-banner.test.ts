import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FolderBanner } from '../src/components/FolderBanner.tsx';
import { folderErrorText } from '../src/model/folder-problem.ts';
import { setLanguage } from '../src/i18n/index.ts';
import { WorkspaceFolderError } from '../../../src/workspace_folder.ts';

const shown = (state: Parameters<typeof FolderBanner>[0]['state']) =>
  renderToStaticMarkup(
    createElement(FolderBanner, {
      state,
      path: '/work/project',
      onChoose: () => {},
    }),
  );

test('the banner names the folder, what happened to it and what that stops', () => {
  setLanguage('en');
  assert.match(
    shown('missing'),
    /folder \/work\/project is gone: it was deleted, renamed or moved · commands cannot run until the folder is back/,
  );
  assert.match(shown('not-a-folder'), /is not a folder any more/);
  assert.match(shown('unreadable'), /cannot be opened: permission denied/);
  assert.match(
    shown('elsewhere'),
    /leads to another folder now · this conversation does not go on there/,
  );
  setLanguage('zh-CN');
  assert.match(
    shown('missing'),
    /文件夹 \/work\/project 已不存在：被删除、改名或搬走了 · 文件夹恢复之前不能运行命令/,
  );
});

test("the runtime's error about a folder is said in the window's language, and any other is left alone", () => {
  setLanguage('zh-CN');
  for (const [problem, words] of [
    ['missing', /已不存在/],
    ['not-a-folder', /已不是文件夹/],
    ['unreadable', /没有权限/],
  ] as const) {
    const error = new WorkspaceFolderError('/work/project', problem);
    assert.match(
      folderErrorText(error.code, error.reason, error.detail)!,
      words,
    );
  }
  assert.equal(folderErrorText('ENOENT', 'missing', '/work'), undefined);
  assert.equal(folderErrorText(undefined, undefined, undefined), undefined);
  setLanguage('en');
});
