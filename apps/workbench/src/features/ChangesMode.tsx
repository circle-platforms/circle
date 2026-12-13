import { DRAWER_PARTS, drawerBarClass } from 'circle-design/components/drawer';
import { DIFF_PARTS } from 'circle-design/components/diff';
import { TREE_PARTS, treeClass } from 'circle-design/components/tree-view';
import { OVERVIEW_PARTS } from 'circle-design/components/overview-panel';
import { segClass } from 'circle-design/components/segmented';
import { BASE } from 'circle-design/base';
import { FileDiff } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useRuntime } from '../app/context';
import { PaneEmpty } from '../components/common';
import { DiffBlock } from '../components/DiffBlock';
import { t } from '../i18n';
import {
  diffViewFromPatch,
  sessionChangeRows,
  sessionScopeRows,
  type ChangeRow,
} from '../model/changes';
import {
  endedToolCalls,
  gitFilePatch,
  useGitChanges,
} from '../model/git-changes';
import { useOwnerState } from '../model/owner-state';
import { currentSession } from '../model/state';
import type { DiffView } from '../model/types';
import { ModeButtons } from './mode-chrome';

type Scope = 'session' | 'all';

const LETTER_TITLE = {
  M: () => t('modified'),
  A: () => t('added'),
  D: () => t('deleted'),
};

function Counts({ row }: { row: ChangeRow }) {
  if (row.added === null && row.removed === null) return null;
  return (
    <span className={`${DIFF_PARTS.stat} changes-counts`}>
      {!!row.added && <span className={DIFF_PARTS.add}>+{row.added}</span>}
      {!!row.removed && <span className={DIFF_PARTS.del}>−{row.removed}</span>}
    </span>
  );
}

/**
 * The chosen file's letter and path at the start of its difference's head: its folder in the
 * quiet colour, cut first, then its name. A file still there opens by its path; a deleted
 * one is only named.
 */
function ChangeHead({
  row,
  onFile,
}: {
  row: ChangeRow;
  onFile: (path: string) => void;
}) {
  const cut = row.path.lastIndexOf('/') + 1;
  const path = (
    <>
      {cut > 0 && (
        <span className={DIFF_PARTS.dir}>{row.path.slice(0, cut)}</span>
      )}
      {row.path.slice(cut)}
    </>
  );
  return (
    <>
      <span
        className={`${OVERVIEW_PARTS.letter} overview-letter`}
        data-letter={row.letter}
        title={LETTER_TITLE[row.letter]()}
      >
        {row.letter}
      </span>
      {row.letter === 'D' ? (
        <span className={`${DIFF_PARTS.path} changes-path`} title={row.path}>
          {path}
        </span>
      ) : (
        <button
          type="button"
          className={`${DIFF_PARTS.path} path-link changes-path`}
          title={row.path}
          onClick={() => onFile(row.path)}
        >
          {path}
        </button>
      )}
    </>
  );
}

/**
 * The files that differ, as one list: those this conversation changed, or everything
 * that differs from the last commit. A file shows its difference below the list, and
 * opens in the files mode from there.
 */
export function ChangesMode({
  selection,
  active,
  onFile,
}: {
  /** A file the person was sent here for. */
  selection: string;
  /** The mode is the one on screen. */
  active: boolean;
  onFile: (path: string, line?: number, column?: number) => void;
}) {
  const { snapshot, runtime } = useRuntime();
  const session = currentSession(snapshot);
  const workspace = snapshot.workspaces.find(
    (item) => item.id === session.workspaceId,
  );
  const live = runtime.mode === 'live';
  const workspaceId = session.executionWorkspaceId ?? session.workspaceId;
  const workspacePath = session.executionPath ?? workspace?.path;
  const owner = JSON.stringify([session.id, workspaceId]);
  const [scope, setScope] = useOwnerState<Scope>(session.id, 'session');
  const [chosen, setChosen] = useOwnerState(owner, '');
  const sessionRows = useMemo(
    () => sessionChangeRows(session.changes, workspacePath),
    [session.changes, workspacePath],
  );
  const git = useGitChanges({
    sessionId: session.id,
    workspaceId,
    live,
    active: active && live,
    busy: session.state !== 'idle',
    settled: endedToolCalls(session.messages),
  });
  // In the preview there is no repository; its sample files with a status stand in.
  const previewRows: ChangeRow[] = useMemo(
    () =>
      snapshot.files
        .filter(
          (file) => file.workspaceId === session.workspaceId && file.status,
        )
        .map((file) => {
          const parts = file.path.split('/');
          return {
            path: file.path,
            name: parts.at(-1) ?? file.path,
            folder: parts.slice(0, -1).join('/'),
            letter: file.status === 'added' ? ('A' as const) : ('M' as const),
            added: null,
            removed: null,
          };
        }),
    [snapshot.files, session.workspaceId],
  );
  const sessionLive = live
    ? sessionScopeRows(sessionRows, git.files)
    : sessionRows;
  const rows: ChangeRow[] =
    scope === 'session' ? sessionLive : live ? (git.files ?? []) : previewRows;

  // Sent here for a file: show it, in the list that has it.
  useEffect(() => {
    if (!selection) return;
    setChosen(selection);
    if (!sessionRows.some((row) => row.path === selection)) setScope('all');
    else setScope('session');
  }, [selection, owner]);
  const current = rows.find((row) => row.path === chosen) ?? rows[0];

  // A file's difference: the session's own, or the file against the last commit.
  const [patch, setPatch] = useState<{
    key: string;
    diff?: DiffView;
    error?: string;
  }>({ key: '' });
  const sessionDiff =
    scope === 'session' && current
      ? sessionRows.find((row) => row.path === current.path)?.diff
      : undefined;
  const key = current ? `${owner}\n${scope}\n${current.path}` : '';
  useEffect(() => {
    if (!current || !live || sessionDiff) return;
    let stale = false;
    gitFilePatch(session.id, current.path).then(
      (result) => {
        if (!stale) setPatch({ key, diff: diffViewFromPatch(result.text) });
      },
      (reason) => {
        if (!stale)
          setPatch({
            key,
            error: reason instanceof Error ? reason.message : String(reason),
          });
      },
    );
    return () => {
      stale = true;
    };
  }, [key, live, sessionDiff, git.files]);
  const diff = sessionDiff ?? (patch.key === key ? patch.diff : undefined);

  return (
    <section className="changes-mode">
      <header className={`${drawerBarClass()} mode-toolbar`}>
        <div
          className={`${segClass()} segmented`}
          role="group"
          aria-label={t('changes')}
        >
          {(
            [
              ['session', t('this session')],
              ['all', t('all uncommitted')],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={scope === id ? 'active' : ''}
              aria-pressed={scope === id}
              onClick={() => setScope(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <span className={`${DRAWER_PARTS.barEnd} mode-toolbar-end`}>
          <ModeButtons />
        </span>
      </header>
      {rows.length === 0 ? (
        <PaneEmpty
          icon={FileDiff}
          className="changes-empty"
          title={t('changes')}
          text={t('every change in the working folder')}
        />
      ) : (
        <>
          <ul
            className={`${treeClass()} ${DRAWER_PARTS.list} changes-list`}
            aria-label={t('changed files')}
          >
            {rows.map((row) => (
              <li key={row.path}>
                <button
                  type="button"
                  className={`${TREE_PARTS.row} ${TREE_PARTS.item} changes-row`}
                  data-change={row.letter}
                  aria-current={row.path === current?.path || undefined}
                  title={row.path}
                  onClick={() => setChosen(row.path)}
                >
                  <span
                    className={`${TREE_PARTS.change} overview-letter`}
                    data-letter={row.letter}
                    title={LETTER_TITLE[row.letter]()}
                  >
                    {row.letter}
                  </span>
                  <span className="changes-name">{row.name}</span>
                  {row.folder && (
                    <small className={`${OVERVIEW_PARTS.path} changes-folder`}>
                      {row.folder}
                    </small>
                  )}
                  <Counts row={row} />
                </button>
              </li>
            ))}
          </ul>
          {current && (
            <div className="changes-file">
              <div className="changes-diff">
                {/* The file's letter and path lead the difference's own head, as the design
                    library's diff draws it, also while the difference is being read. */}
                <DiffBlock
                  diff={diff ?? { rows: [], summary: '' }}
                  compact
                  lead={<ChangeHead row={current} onFile={onFile} />}
                />
                {!diff && live && !sessionDiff && (
                  <p className={`${BASE.meta} panel-note`} role="status">
                    {patch.key === key && patch.error
                      ? t('could not read the difference')
                      : t('reading the difference…')}
                  </p>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
