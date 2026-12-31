import { dotClass, statusClass } from 'circle-design/components/badge';
import { bannerActionClass } from 'circle-design/components/banner';
import { WB_PARTS } from 'circle-design/components/workbench-shell';
import { DIALOG_PARTS } from 'circle-design/components/dialog';
import {
  TABLE_PARTS,
  tableClass,
  tableWrapClass,
} from 'circle-design/components/data-table';
import { FIELD_PARTS, controlClass } from 'circle-design/components/text-field';
import { chipClass, chipRowClass } from 'circle-design/components/filter-chip';
import { segClass } from 'circle-design/components/segmented';
import {
  menuClass,
  menuItemClass,
} from 'circle-design/components/dropdown-menu';
import { tooltipClass } from 'circle-design/components/tooltip';
import {
  PAGE_HEAD_PARTS,
  pageHeadClass,
} from 'circle-design/components/page-header';
import { TOOLBAR_PARTS, toolbarClass } from 'circle-design/components/toolbar';
import {
  ENTRY_PARTS,
  entriesClass,
  entryClass,
  entryStateClass,
} from 'circle-design/components/knowledge-row';
import {
  MEMORY_PARTS,
  memoriesClass,
  memoryClass,
} from 'circle-design/components/memory-item';
import { EMPTY_PARTS, emptyClass } from 'circle-design/components/empty-state';
import {
  SOURCE_PARTS,
  sourceClass,
  sourcesClass,
} from 'circle-design/components/source-block';
import { linkClass } from 'circle-design/components/link';
import { REFUSAL_PARTS, refusalClass } from 'circle-design/components/refusal';
import {
  VERSIONS_PARTS,
  versionsClass,
} from 'circle-design/components/version-history';
import {
  CONFLICT_PARTS,
  conflictClass,
} from 'circle-design/components/sync-conflict';
import { codeClass } from 'circle-design/components/code-block';
import { BASE, AREA } from 'circle-design/base';
import { Tooltip, DropdownMenu } from 'radix-ui';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowUpRight,
  Ban,
  BookOpen,
  Folder,
  FileText,
  Search,
  RefreshCw,
  X,
} from 'lucide-react';
import { useRuntime } from '../app/context';
import {
  Button,
  IconButton,
  Modal,
  SearchInput,
  Notice,
  CHOICE,
  FIELD,
  CodeLines,
} from '../components/common';
import { Markdown } from '../components/Markdown';
import { frontMatterAsCode } from '../model/front-matter';
import { locale, t, tn } from '../i18n';
import {
  knowledgeError,
  knowledgeLocation,
  knowledgeUpdated,
  knowledgeShareRefusal,
  unexplainedShareRefusal,
  knowledgeServerBound,
  knowledgeSyncLine,
  knowledgeActionWords,
} from '../model/knowledge';
import {
  hasMcpCapability,
  syncsKnowledge,
  syncsMemory,
  syncsPacks,
  type KnowledgeDetail,
  type KnowledgeList,
  type KnowledgePreview,
  type KnowledgeRow,
  type KnowledgeScope,
  type KnowledgeSection,
  type KnowledgeSource,
  type KnowledgeSyncView,
  type KnowledgeShareRefusal,
} from '../../../../src/knowledge/desktop-contract';
import './knowledge.css';

// An entry's body is written as source: the design library's text box in its code face.
const SOURCE_FIELD = controlClass({ code: true });

const sourceLocationText = (location: string) => {
  const match = /^l\/(\d+)(?:-(\d+))?$/.exec(location);
  return match
    ? match[2]
      ? t('lines {from}–{to}', { from: match[1]!, to: match[2] })
      : t('line {n}', { n: match[1]! })
    : location.startsWith('p/')
      ? 'JSON /' + location.slice(2)
      : location.startsWith('b/')
        ? location.split('/').slice(2).join('/') || t('document')
        : t('document');
};
const sectionTitle = (section: KnowledgeSection) =>
  section === 'memory'
    ? t('memory')
    : section === 'workflows'
      ? t('workflows')
      : t('knowledge');
const rowStatus = (row: KnowledgeRow) =>
  row.status === 'conflicted'
    ? t('conflicts')
    : row.kind === 'folder'
      ? t('folder')
      : row.kind === 'source'
        ? t('source')
        : row.kind === 'workflow' || row.kind === 'skill'
          ? row.availability === 'unavailable'
            ? t('files unavailable')
            : row.installed
              ? row.enabled
                ? t('available locally')
                : t('disabled')
              : t('manifest only')
          : row.status === 'verified'
            ? t('verified')
            : row.status === 'unverified'
              ? t('pending verification')
              : row.status === 'enabled'
                ? t('enabled')
                : row.status === 'disabled'
                  ? t('disabled')
                  : t('deleted');
const rowStateClass = (row: KnowledgeRow) =>
  row.status === 'conflicted'
    ? 'conflicted'
    : ['workflow', 'skill'].includes(row.kind)
      ? row.availability === 'available'
        ? 'enabled'
        : row.availability === 'unavailable'
          ? 'unavailable'
          : 'disabled'
      : row.status;
/**
 * The tone of an item's state, for its dot and words: verified, enabled or available pass; waiting for verification is
 * the hollow ring, never a warning; a conflict or files that cannot be read warn; disabled, deleted, a manifest only and
 * a folder take the plain grey dot.
 */
export const knowledgeStateTone = (row: KnowledgeRow) => {
  const state = rowStateClass(row);
  return state === 'verified' || state === 'enabled'
    ? ('pass' as const)
    : state === 'unverified'
      ? ('pending' as const)
      : state === 'conflicted' || state === 'unavailable'
        ? ('warn' as const)
        : undefined;
};
const loadText = (row: KnowledgeRow) =>
  row.loadState === 'partial'
    ? t('partially loaded in this session')
    : row.loadState === 'earlier'
      ? t('earlier content is loaded in this session')
      : row.loaded
        ? t('loaded in this session')
        : t('not loaded in this session');
const rowKind = (row: KnowledgeRow) =>
  row.kind === 'entry'
    ? t('knowledge', undefined, 'item')
    : row.kind === 'memory'
      ? t('memory')
      : row.kind === 'folder'
        ? t('folder')
        : row.kind === 'source'
          ? t('source')
          : row.kind === 'workflow'
            ? t('workflow')
            : t('generic skill');
function SourceQuotation({ source }: { source: KnowledgeSource }) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const ref = useRef<HTMLQuoteElement>(null);
  useEffect(() => {
    const measure = () => {
      const quote = ref.current;
      if (quote)
        setOverflows(
          quote.scrollHeight >
            parseFloat(getComputedStyle(quote).lineHeight) * 3 + 1,
        );
    };
    const observer = new ResizeObserver(measure);
    if (ref.current) observer.observe(ref.current);
    measure();
    return () => observer.disconnect();
  }, [source.quotation]);
  return (
    <>
      <blockquote
        ref={ref}
        className={`${SOURCE_PARTS.quote} ${expanded ? 'is-expanded' : 'is-clamped'}`}
      >
        “{source.quotation}”
      </blockquote>
      {(overflows || expanded) && (
        <button
          type="button"
          className={SOURCE_PARTS.more}
          onClick={() => setExpanded(!expanded)}
          aria-expanded={expanded}
        >
          {expanded ? t('collapse quotation') : t('expand quotation')}
        </button>
      )}
      {expanded && source.truncated && (
        <p className={SOURCE_PARTS.foot}>{t('remaining content omitted')}</p>
      )}
    </>
  );
}
const SYNC_TONE = {
  synced: 'pass',
  pending: 'info',
  paused: 'info',
  conflicted: 'warn',
  'login-required': 'warn',
  offline: 'fail',
  invalid: 'fail',
  capacity: 'fail',
} as const;
/** The tone of the sync condition's dot: synced pass, waiting the info blue, a conflict or a sign-in warn, a server
 *  that cannot be reached, refused the binding or is full fails; only on this device the plain grey dot. */
export const knowledgeSyncTone = (condition?: string) =>
  SYNC_TONE[condition as keyof typeof SYNC_TONE];
// The sync line at the foot of the sidebar, and of the knowledge page in a narrow window
// where the sidebar is hidden: the frame's sync line, its dot toned by the condition.
export function KnowledgeSyncStatus({
  status,
  onClick,
}: {
  status?: KnowledgeSyncView;
  onClick: () => void;
}) {
  const condition = status?.condition ?? 'local';
  return (
    <button
      type="button"
      className={`${WB_PARTS.sync} knowledge-sync-line`}
      data-condition={condition}
      onClick={onClick}
    >
      <span
        className={dotClass({ tone: knowledgeSyncTone(condition) })}
        aria-hidden="true"
      />
      <span>{knowledgeSyncLine(status)}</span>
    </button>
  );
}
type Draft = {
  action: string;
  title: string;
  text: string;
  destination: string;
  candidate: string;
  teamPath: string;
};
const emptyDraft: Draft = {
  action: '',
  title: '',
  text: '',
  destination: '',
  candidate: '',
  teamPath: '/',
};
export function KnowledgeShareRefusalNotice({
  refusal,
}: {
  refusal: KnowledgeShareRefusal;
}) {
  return (
    <section
      className={`${refusalClass()} knowledge-share-refusal`}
      role="status"
      aria-label={t('the server refused this share')}
    >
      {/* The server's own explanation and fix, as it gave them. */}
      <div className={REFUSAL_PARTS.head}>
        <Ban
          size={14}
          className={`${BASE.icon} ${REFUSAL_PARTS.icon}`}
          aria-hidden="true"
        />
        <strong className={REFUSAL_PARTS.title}>
          {refusal.message || refusal.fix
            ? t('the server refused this share')
            : t('the server refused this share and gave no reason')}
        </strong>
      </div>
      {refusal.message && (
        <p className={`${REFUSAL_PARTS.text} knowledge-share-refusal-text`}>
          {refusal.message}
        </p>
      )}
      {refusal.fix && (
        <p className={`${REFUSAL_PARTS.text} knowledge-share-refusal-text`}>
          {refusal.fix}
        </p>
      )}
    </section>
  );
}
/** An original as it was written, in the library's plain code block, reading and copying exactly as it came. */
function OriginalText({ text }: { text: string }) {
  return (
    <figure className={codeClass({ plain: true, wrap: true })}>
      <CodeLines text={text} className="knowledge-original" />
    </figure>
  );
}
export function KnowledgePage({ section }: { section: KnowledgeSection }) {
  const { runtime, snapshot, notify } = useRuntime(),
    navigate = useNavigate(),
    serverBound = knowledgeServerBound(snapshot.knowledgeSync);
  const [params, setParams] = useSearchParams(),
    availableScopes: KnowledgeScope[] =
      section === 'workflows' || !serverBound
        ? ['personal']
        : section === 'memory'
          ? [
              'personal',
              ...(hasMcpCapability(snapshot.knowledgeSync, 'team-memory-read')
                ? (['team'] as const)
                : []),
              ...(syncsMemory(snapshot.knowledgeSync) ||
              hasMcpCapability(snapshot.knowledgeSync, 'team-memory-read')
                ? (['shared'] as const)
                : []),
            ]
          : [
              'personal',
              'team',
              ...(syncsKnowledge(snapshot.knowledgeSync) ||
              hasMcpCapability(snapshot.knowledgeSync, 'entry-share')
                ? (['shared'] as const)
                : []),
            ],
    requestedScope = (params.get('scope') ?? 'personal') as KnowledgeScope,
    scope = availableScopes.includes(requestedScope)
      ? requestedScope
      : 'personal',
    selected = params.get('item') ?? '',
    query = params.get('q') ?? '',
    filter = params.get('filter') ?? 'all',
    folder = params.get('folder') ?? '',
    sort = params.get('sort') ?? 'title',
    direction = params.get('direction') ?? 'asc';
  const [list, setList] = useState<KnowledgeList>(),
    [detail, setDetail] = useState<KnowledgeDetail>(),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [draft, setDraft] = useState<Draft>(),
    [preview, setPreview] = useState<KnowledgePreview>(),
    [shareRefusal, setShareRefusal] = useState<KnowledgeShareRefusal>(),
    [source, setSource] = useState<{
      name: string;
      text: string;
      truncated: boolean;
    }>(),
    [history, setHistory] = useState(false);
  const [folders, setFolders] = useState<{ id: string; path: string }[]>([]),
    [version, setVersion] = useState(0);
  const generation = useRef(0),
    detailGeneration = useRef(0),
    listRef = useRef<HTMLDivElement>(null),
    backRef = useRef<HTMLButtonElement>(null),
    pendingFocus = useRef<'detail' | 'list' | ''>('');
  const change = (patch: Record<string, string | undefined>) =>
    setParams((previous) => {
      const next = new URLSearchParams(previous);
      for (const [key, value] of Object.entries(patch))
        value ? next.set(key, value) : next.delete(key);
      return next;
    });
  useEffect(() => {
    if (pendingFocus.current === 'detail' && params.get('view') === 'detail') {
      if (matchMedia('(max-width: 1179px)').matches) backRef.current?.focus();
      pendingFocus.current = '';
    } else if (
      pendingFocus.current === 'list' &&
      params.get('view') !== 'detail'
    ) {
      listRef.current
        ?.querySelector<HTMLElement>('[data-item="' + selected + '"]')
        ?.focus();
      pendingFocus.current = '';
    }
  }, [params, selected]);
  const call = useCallback(
    (payload: Record<string, unknown>) =>
      runtime.mode === 'live'
        ? Promise.resolve(runtime.request('knowledge', payload))
        : Promise.reject(Error('knowledge-preview-unavailable')),
    [runtime],
  );
  const reload = () => setVersion((n) => n + 1);
  // In the share dialog, a refusal the server did not explain is still a refusal.
  const shareCall = (payload: Record<string, unknown>) =>
    call(payload).catch((error: unknown) => {
      const refusal =
        draft?.action === 'share' ? unexplainedShareRefusal(error) : undefined;
      if (refusal) return { shareRefusal: refusal };
      throw error;
    });
  const actionWords = (action: string, checked?: KnowledgePreview) =>
    knowledgeActionWords(action, {
      enabling: detail?.status === 'disabled' || detail?.enabled === false,
      replaces: checked?.replaces,
    });
  useEffect(() => {
    const id = ++generation.current;
    setError('');
    void call({
      op: 'list',
      section,
      scope,
      query,
      filter,
      folder,
      sort,
      direction,
    })
      .then((value) => {
        if (id === generation.current) setList(value as KnowledgeList);
      })
      .catch((e) => {
        if (id === generation.current) {
          setList(undefined);
          setDetail(undefined);
          setError(knowledgeError(e));
        }
      });
    return () => {
      generation.current++;
    };
  }, [
    call,
    section,
    scope,
    query,
    filter,
    folder,
    sort,
    direction,
    version,
    scope === 'personal' ? '' : snapshot.knowledgeSync?.server,
    scope === 'personal' ? '' : snapshot.knowledgeSync?.condition,
  ]);
  useEffect(() => {
    const id = ++detailGeneration.current;
    const row = list?.rows.find((r) => r.id === selected);
    setDetail((previous) =>
      row && previous?.id === selected && previous.token === row.token
        ? previous
        : undefined,
    );
    if (!row || row.kind === 'folder') return;
    void call({ op: 'detail', id: row.id, token: row.token })
      .then((value) => {
        if (id === detailGeneration.current)
          setDetail(value as KnowledgeDetail);
      })
      .catch((e) => {
        if (id === detailGeneration.current) {
          setDetail(undefined);
          setError(knowledgeError(e));
        }
      });
    return () => {
      detailGeneration.current++;
    };
  }, [call, list, selected, version]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (
        list &&
        !draft &&
        !preview &&
        !busy &&
        !list.more &&
        !list.incomplete &&
        list.rows.length <= 100
      )
        reload();
    }, 5000);
    return () => clearInterval(timer);
  }, [draft, preview, busy, list?.more, list?.incomplete, list?.rows.length]);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      return await action();
    } catch (e) {
      setError(knowledgeError(e));
    } finally {
      setBusy(false);
    }
  };
  const openDraft = async (action: string) => {
    setShareRefusal(undefined);
    setError('');
    setPreview(undefined);
    setDraft({
      ...emptyDraft,
      action,
      title: action.startsWith('create-') ? '' : (detail?.title ?? ''),
      text: action.startsWith('create-') ? '' : (detail?.text ?? ''),
      candidate: detail?.candidates[0]?.token ?? '',
    });
    const settings = (await run(async () => {
      const settings = (await call({ op: 'settings' })) as any;
      if (detail && ['edit', 'resolve'].includes(action)) {
        const body = (await call({
          op: 'edit-body',
          id: detail.id,
          token: detail.token,
        })) as any;
        setDraft((prior) =>
          prior ? { ...prior, title: body.title, text: body.text } : prior,
        );
      }
      return settings;
    })) as any;
    if (settings) setFolders(settings.folders);
  };
  const prepare = async () => {
    if (!draft) return;
    setShareRefusal(undefined);
    const payload: any = { op: 'prepare', action: draft.action };
    if (
      ['create-entry', 'create-memory', 'create-folder'].includes(draft.action)
    ) {
      payload.title = draft.title;
      payload.text = draft.text;
      if (folder) payload.destination = folder;
    } else {
      if (!detail) return;
      payload.id = detail.id;
      payload.token = detail.token;
      if (['edit', 'resolve'].includes(draft.action)) {
        payload.text = draft.text;
        payload.title = draft.title;
      }
      if (draft.action === 'move') payload.destination = draft.destination;
      if (draft.action === 'resolve') payload.candidate = draft.candidate;
      if (draft.action === 'enabled' || draft.action === 'pack-enabled')
        payload.enabled =
          detail.status === 'disabled' || detail.enabled === false;
      if (draft.action === 'share') payload.teamPath = draft.teamPath;
    }
    const value = await run(() => shareCall(payload));
    const refused = knowledgeShareRefusal(value);
    if (refused) {
      setShareRefusal(refused);
      setPreview(undefined);
      return;
    }
    const result = value as KnowledgePreview | undefined;
    if (result) setPreview(result);
  };
  const cancel = () => {
    setShareRefusal(undefined);
    if (preview) void call({ op: 'cancel', ticket: preview.ticket });
    setPreview(undefined);
    setDraft(undefined);
  };
  const confirm = async () => {
    if (!preview) return;
    const result = await run(() =>
      shareCall({ op: 'confirm', ticket: preview.ticket, confirmed: true }),
    );
    const refused = knowledgeShareRefusal(result);
    if (refused) {
      setShareRefusal(refused);
      setPreview(undefined);
      return;
    }
    if (result) {
      const { done } = actionWords(draft?.action ?? '', preview);
      setList(undefined);
      setDetail(undefined);
      cancel();
      reload();
      notify(done);
    }
  };
  const choose = (row: KnowledgeRow, open = true) =>
    row.kind === 'folder' && open
      ? change({
          folder: scope === 'personal' ? row.id : row.path,
          item: undefined,
          view: undefined,
        })
      : change({ item: row.id, view: open ? 'detail' : undefined });
  const moveSelection = (event: KeyboardEvent) => {
    if (
      !list?.rows.length ||
      !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)
    )
      return;
    const focused =
      event.target instanceof HTMLElement
        ? event.target.closest<HTMLElement>('[data-item]')?.dataset.item
        : undefined;
    const at = list.rows.findIndex((r) => r.id === (focused ?? selected));
    const row =
      event.key === 'Enter'
        ? list.rows[Math.max(0, at)]
        : list.rows[
            Math.max(
              0,
              Math.min(
                list.rows.length - 1,
                at + (event.key === 'ArrowDown' ? 1 : -1),
              ),
            )
          ];
    if (row) {
      event.preventDefault();
      if (event.key === 'Enter' && row.kind !== 'folder')
        pendingFocus.current = 'detail';
      choose(row, event.key === 'Enter');
      listRef.current
        ?.querySelector<HTMLElement>('[data-item="' + row.id + '"]')
        ?.focus();
    }
  };
  const pageStatus = snapshot.knowledgeSync ?? list?.sync;
  const showSync =
    section === 'workflows'
      ? syncsPacks(pageStatus)
      : section === 'memory'
        ? syncsMemory(pageStatus)
        : syncsKnowledge(pageStatus);
  const showShare =
    section === 'memory'
      ? pageStatus?.mcpCapabilities === undefined ||
        hasMcpCapability(pageStatus, 'memory-share')
      : section === 'knowledge'
        ? pageStatus?.mcpCapabilities === undefined ||
          hasMcpCapability(pageStatus, 'entry-share')
        : false;
  // The memory page draws a memory's detail with the library's memory; the knowledge and workflows pages an entry's,
  // the same shape.
  const DETAIL =
    section === 'memory'
      ? {
          detail: MEMORY_PARTS.detail,
          tags: MEMORY_PARTS.tags,
          heading: MEMORY_PARTS.heading,
          where: MEMORY_PARTS.where,
          section: MEMORY_PARTS.history,
          label: MEMORY_PARTS.label,
          foot: MEMORY_PARTS.foot,
          none: MEMORY_PARTS.none,
          fields: MEMORY_PARTS.fields,
          preview: MEMORY_PARTS.preview,
          previewTitle: MEMORY_PARTS.previewTitle,
          previewText: MEMORY_PARTS.previewText,
        }
      : ENTRY_PARTS;
  // Resolving a conflict is the library's sync conflict: its fields, then its preview.
  const CHANGE =
    draft?.action === 'resolve'
      ? {
          fields: CONFLICT_PARTS.edit,
          preview: CONFLICT_PARTS.preview,
          previewTitle: CONFLICT_PARTS.previewTitle,
          previewText: CONFLICT_PARTS.previewText,
        }
      : DETAIL;
  return (
    <section
      className={
        'knowledge-shell' +
        (selected && params.get('view') === 'detail' ? ' has-selection' : '')
      }
      data-knowledge-section={section}
    >
      <main className="knowledge-list-pane" aria-label={sectionTitle(section)}>
        <header className={`${WB_PARTS.pageTop} knowledge-page-header`}>
          <div className={`${pageHeadClass()} knowledge-heading`}>
            {folder && (
              <button
                type="button"
                className={`${PAGE_HEAD_PARTS.back} knowledge-crumb`}
                onClick={() => change({ folder: undefined, item: undefined })}
              >
                <ArrowLeft size={14} className={BASE.icon} aria-hidden="true" />
                {t('all folders')}
                <span>{list?.folder}</span>
              </button>
            )}
            <div className={PAGE_HEAD_PARTS.top}>
              <div className={PAGE_HEAD_PARTS.main}>
                <h1 className={PAGE_HEAD_PARTS.title}>
                  {sectionTitle(section)}
                </h1>
                <p className={`${PAGE_HEAD_PARTS.facts} knowledge-facts`}>
                  {/* A list that could not load is said once, by the banner below. */}
                  {(list || !error) && (
                    <span>
                      {list
                        ? tn(list.total, '{n} item', '{n} items')
                        : t('loading…')}
                    </span>
                  )}
                  {list?.incomplete && <span>{t('partial results')}</span>}
                </p>
              </div>
              <div className={PAGE_HEAD_PARTS.actions}>
                {showSync && (
                  <Button onClick={() => navigate('/page/sync')}>
                    {t('sync settings')}
                  </Button>
                )}
                <IconButton
                  label={t('refresh')}
                  disabled={busy}
                  onClick={reload}
                >
                  <RefreshCw size={15} />
                </IconButton>
                {section === 'memory' && (
                  <Button
                    onClick={() =>
                      void run(() => call({ op: 'refresh-memory' })).then(
                        reload,
                      )
                    }
                  >
                    {t('refresh session memory')}
                  </Button>
                )}
                {scope === 'personal' && section === 'knowledge' && (
                  <>
                    <Button onClick={() => void openDraft('create-folder')}>
                      {t('new folder…')}
                    </Button>
                    <Button
                      onClick={() =>
                        void run(() =>
                          call({
                            op: 'import-pick',
                            ...(folder ? { destination: folder } : {}),
                          }),
                        ).then((value) => {
                          if ((value as any)?.ticket) {
                            setDraft({ ...emptyDraft, action: 'import' });
                            setPreview(value as KnowledgePreview);
                          }
                        })
                      }
                    >
                      {t('import file…')}
                    </Button>
                  </>
                )}
                {scope === 'personal' && (
                  <Button
                    className="primary"
                    onClick={() => {
                      if (section === 'workflows')
                        void run(() => call({ op: 'pack-pick' })).then(
                          (value) => {
                            if ((value as any)?.ticket) {
                              setDraft({
                                ...emptyDraft,
                                action: 'register-pack',
                              });
                              setPreview(value as KnowledgePreview);
                            }
                          },
                        );
                      else
                        void openDraft(
                          section === 'memory'
                            ? 'create-memory'
                            : 'create-entry',
                        );
                    }}
                  >
                    {section === 'workflows'
                      ? t('import workflow or skill…')
                      : t('new…')}
                  </Button>
                )}
              </div>
            </div>
          </div>
          {section !== 'workflows' && availableScopes.length > 1 && (
            <div
              className={`${segClass()} segmented knowledge-scopes`}
              role="group"
              aria-label={t('scope')}
            >
              {availableScopes.map((s) => (
                <button
                  key={s}
                  aria-pressed={scope === s}
                  onClick={() =>
                    change({ scope: s, item: undefined, folder: undefined })
                  }
                >
                  {s === 'personal'
                    ? section === 'memory' && serverBound
                      ? t('my memory')
                      : t('mine')
                    : s === 'team'
                      ? section === 'memory'
                        ? t('team memory')
                        : t('team')
                      : t('shared with me')}
                </button>
              ))}
            </div>
          )}
          <div className={`${toolbarClass()} knowledge-toolbar`}>
            <div className={TOOLBAR_PARTS.row}>
              <SearchInput
                className={TOOLBAR_PARTS.grow}
                value={query}
                onChange={(q) => change({ q, item: undefined })}
                label={
                  section === 'memory'
                    ? t('search memory')
                    : section === 'workflows'
                      ? t('search workflows')
                      : t('search knowledge')
                }
                placeholder={
                  section === 'memory'
                    ? t('search memory…')
                    : section === 'workflows'
                      ? t('search workflows…')
                      : t('search knowledge…')
                }
              />
              <div
                className={`${chipRowClass()} knowledge-chips`}
                role="group"
                aria-label={t('filter')}
              >
                {(section === 'workflows'
                  ? ['all', 'workflow', 'skill']
                  : section === 'memory'
                    ? ['all', 'enabled', 'disabled', 'conflicted']
                    : ['all', 'verified', 'unverified', 'conflicted']
                ).map((f) => (
                  <button
                    type="button"
                    key={f}
                    className={chipClass()}
                    aria-pressed={filter === f}
                    onClick={() => change({ filter: f, item: undefined })}
                  >
                    {f === 'all'
                      ? t('all')
                      : f === 'verified'
                        ? t('verified')
                        : f === 'unverified'
                          ? t('pending verification')
                          : f === 'conflicted'
                            ? t('conflicts')
                            : f === 'enabled'
                              ? t('enabled')
                              : f === 'disabled'
                                ? t('disabled')
                                : f === 'workflow'
                                  ? t('workflows')
                                  : t('generic skills')}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </header>
        {error && (
          <div className="knowledge-error">
            <Notice
              tone="fail"
              role="alert"
              actions={
                <Button className={bannerActionClass()} onClick={reload}>
                  {t('retry')}
                </Button>
              }
            >
              {error}
            </Notice>
          </div>
        )}
        <div
          className={`knowledge-results ${AREA.knowledge}${
            section === 'memory'
              ? ` ${memoriesClass()}`
              : section === 'knowledge'
                ? ` ${entriesClass()}`
                : ''
          }`}
          ref={listRef}
          role={section === 'workflows' ? undefined : 'listbox'}
          aria-label={sectionTitle(section)}
          onKeyDown={moveSelection}
        >
          {error && !list?.rows.length ? null : !list?.rows.length ? (
            // Nothing to show: the list is loading or empty. While the banner above says
            // something failed (the list could not load), it alone says so: no empty
            // state, no advice about filters.
            <div
              className={`${emptyClass({ center: true, compact: true, framed: true })} knowledge-empty`}
            >
              <h3 className={EMPTY_PARTS.title}>
                {!list
                  ? t('loading…')
                  : query
                    ? section === 'memory'
                      ? t('no matching memory')
                      : section === 'workflows'
                        ? t('no matching workflows')
                        : t('no matching knowledge')
                    : section === 'memory'
                      ? t('no memory in this scope')
                      : section === 'workflows'
                        ? t('no personal workflows yet')
                        : t('this folder has no knowledge')}
              </h3>
              <p className={EMPTY_PARTS.text}>
                {scope === 'shared' && !query
                  ? t('search to find knowledge shared with this account')
                  : section === 'workflows'
                    ? t(
                        'import a workflow or skill folder, then choose whether to install it',
                      )
                    : scope === 'personal'
                      ? t('create an item or change the filters')
                      : t('change filters or choose another scope')}{' '}
                <Button
                  onClick={() =>
                    change({
                      q: undefined,
                      filter: undefined,
                      folder: undefined,
                      item: undefined,
                    })
                  }
                >
                  {t('clear filters')}
                </Button>
              </p>
            </div>
          ) : section === 'workflows' ? (
            <div className={`${tableWrapClass()} knowledge-table-wrap`}>
              <div className={TABLE_PARTS.scroll}>
                <table className={`${tableClass()} knowledge-table`}>
                  <thead>
                    <tr>
                      {(['title', 'kind', 'status'] as const).map((column) => (
                        <th
                          key={column}
                          aria-sort={
                            sort === column
                              ? direction === 'asc'
                                ? 'ascending'
                                : 'descending'
                              : undefined
                          }
                        >
                          <button
                            type="button"
                            className={TABLE_PARTS.sort}
                            onClick={() =>
                              change({
                                sort: column,
                                direction:
                                  sort === column && direction === 'asc'
                                    ? 'desc'
                                    : 'asc',
                              })
                            }
                          >
                            {column === 'title'
                              ? t('name')
                              : column === 'kind'
                                ? t('type')
                                : t('status')}
                            {sort === column
                              ? direction === 'asc'
                                ? ' ↑'
                                : ' ↓'
                              : ''}
                          </button>
                        </th>
                      ))}
                      <th>{t('location')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.rows.map((row) => (
                      <tr
                        key={row.id}
                        className={
                          selected === row.id ? TABLE_PARTS.selected : undefined
                        }
                        tabIndex={0}
                        data-item={row.id}
                        aria-selected={selected === row.id}
                        onClick={() => choose(row)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            choose(row);
                          }
                        }}
                      >
                        <td>{row.title}</td>
                        <td>{rowKind(row)}</td>
                        <td>
                          <span
                            className={`${statusClass({ tone: knowledgeStateTone(row) })}`}
                          >
                            <span className={dotClass()} aria-hidden="true" />
                            {rowStatus(row)}
                          </span>
                        </td>
                        <td>{knowledgeLocation(row.path, scope)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            list.rows.map((row, index) => {
              const location = knowledgeLocation(row.path, scope);
              const state = (
                <>
                  <span className={dotClass()} aria-hidden="true" />
                  {rowStatus(row)}
                </>
              );
              return section === 'memory' ? (
                <button
                  type="button"
                  role="option"
                  tabIndex={
                    selected === row.id || (!selected && index === 0) ? 0 : -1
                  }
                  className={`${memoryClass()} knowledge-row`}
                  key={row.id}
                  data-item={row.id}
                  aria-selected={selected === row.id}
                  onClick={() => choose(row)}
                >
                  <span
                    className={`${MEMORY_PARTS.mark} knowledge-row-mark`}
                    aria-hidden="true"
                  />
                  <span
                    className={`${MEMORY_PARTS.main} knowledge-row-content`}
                  >
                    <span
                      className={`${MEMORY_PARTS.title} knowledge-row-title`}
                    >
                      {row.title}
                    </span>
                    <span className={`${MEMORY_PARTS.meta} knowledge-row-meta`}>
                      <span>{rowKind(row)}</span>
                      <span
                        className={`${MEMORY_PARTS.state}`}
                        data-state={row.status}
                      >
                        {state}
                      </span>
                      {row.sources > 0 && (
                        <span>{t('sources {n}', { n: row.sources })}</span>
                      )}
                      <span>{loadText(row)}</span>
                      {location && (
                        <span
                          className={`${MEMORY_PARTS.path} knowledge-row-path`}
                          title={location}
                        >
                          {location}
                        </span>
                      )}
                    </span>
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  role="option"
                  tabIndex={
                    selected === row.id || (!selected && index === 0) ? 0 : -1
                  }
                  className={`${entryClass()} knowledge-row`}
                  key={row.id}
                  data-item={row.id}
                  data-state={row.status}
                  aria-selected={selected === row.id}
                  onClick={() => choose(row)}
                >
                  <span
                    className={`${ENTRY_PARTS.mark} knowledge-row-mark`}
                    aria-hidden="true"
                  >
                    {row.kind === 'folder' ? (
                      <Folder size={15} className={BASE.icon} />
                    ) : row.kind === 'source' ? (
                      <FileText size={15} className={BASE.icon} />
                    ) : (
                      <span
                        className={dotClass({ tone: knowledgeStateTone(row) })}
                      />
                    )}
                  </span>
                  <span className={`${ENTRY_PARTS.main} knowledge-row-content`}>
                    <span
                      className={`${ENTRY_PARTS.title} knowledge-row-title`}
                    >
                      {row.title}
                    </span>
                    <span className={`${ENTRY_PARTS.meta} knowledge-row-meta`}>
                      <span>{rowKind(row)}</span>
                      {!['folder', 'source'].includes(row.kind) && (
                        <span
                          className={`${entryStateClass(knowledgeStateTone(row))}`}
                        >
                          {state}
                        </span>
                      )}
                      {row.sources > 0 && (
                        <span>{t('sources {n}', { n: row.sources })}</span>
                      )}
                      {row.kind === 'memory' && <span>{loadText(row)}</span>}
                      {location && (
                        <span
                          className={`${ENTRY_PARTS.path} knowledge-row-path`}
                          title={location}
                        >
                          {location}
                        </span>
                      )}
                    </span>
                  </span>
                </button>
              );
            })
          )}
          {list?.more && (
            <Button
              className="knowledge-more"
              onClick={() =>
                void run(() =>
                  call({
                    op: 'list',
                    section,
                    scope,
                    query,
                    filter,
                    folder,
                    sort,
                    direction,
                    offset: list.rows.length,
                  }),
                ).then((value) => {
                  if (value) {
                    const next = value as KnowledgeList;
                    setList({ ...next, rows: [...list.rows, ...next.rows] });
                  }
                })
              }
            >
              {t('load more')}
            </Button>
          )}
        </div>
        {showSync && (
          <footer className={`${WB_PARTS.pageFoot} knowledge-page-footer`}>
            <KnowledgeSyncStatus
              status={pageStatus}
              onClick={() => navigate('/page/sync')}
            />
          </footer>
        )}
      </main>
      <aside
        className={`${WB_PARTS.detail} knowledge-inspector`}
        aria-label={t('knowledge details')}
      >
        <header className={`${WB_PARTS.detailBar} knowledge-inspector-header`}>
          <button
            type="button"
            className={`${PAGE_HEAD_PARTS.back} knowledge-back`}
            ref={backRef}
            onClick={() => {
              pendingFocus.current = 'list';
              change({ view: undefined });
            }}
          >
            <ArrowLeft size={14} className={BASE.icon} aria-hidden="true" />
            {t('back to list')}
          </button>
          <span className={BASE.meta}>{t('details')}</span>
          {selected && (
            <IconButton
              label={t('close details')}
              onClick={() => change({ item: undefined })}
            >
              <X size={15} />
            </IconButton>
          )}
        </header>
        {detail ? (
          <>
            <div className={`${DETAIL.detail} knowledge-inspector-content`}>
              <div className={`${DETAIL.tags} knowledge-detail-tags`}>
                <span>{rowKind(detail)}</span>
                {!['folder', 'source'].includes(detail.kind) && (
                  <span
                    className={`${
                      section === 'memory'
                        ? MEMORY_PARTS.state
                        : entryStateClass(knowledgeStateTone(detail))
                    } knowledge-state ${rowStateClass(detail)}`}
                    data-state={
                      section === 'memory' ? detail.status : undefined
                    }
                  >
                    <span className={dotClass()} aria-hidden="true" />
                    {rowStatus(detail)}
                  </span>
                )}
                {detail.kind === 'memory' && <span>{loadText(detail)}</span>}
              </div>
              <h2 className={DETAIL.heading} title={detail.title}>
                {detail.title}
              </h2>
              <p className={`${DETAIL.where} knowledge-detail-path`}>
                {knowledgeLocation(detail.path, scope, true)} ·{' '}
                {knowledgeUpdated(detail.updatedAt)}
              </p>
              {detail.text && (
                <div className="knowledge-detail-text">
                  <Markdown document text={frontMatterAsCode(detail.text)} />
                  {detail.truncated && (
                    <p className={BASE.meta}>
                      {t('remaining content omitted')}
                    </p>
                  )}
                </div>
              )}
              {detail.sourcesList.length > 0 && (
                <section className={DETAIL.section}>
                  <h3 className={DETAIL.label}>
                    {t('sources · {n}', { n: detail.sourcesList.length })}
                  </h3>
                  <ul className={sourcesClass()}>
                    {detail.sourcesList.map((s) => (
                      <li key={s.id}>
                        <figure className={`${sourceClass()} knowledge-source`}>
                          <figcaption className={SOURCE_PARTS.head}>
                            <span className={SOURCE_PARTS.loc}>
                              <span className={SOURCE_PARTS.file}>
                                {s.name || t('linked source')}
                              </span>
                              {s.location && (
                                <span className={SOURCE_PARTS.at}>
                                  {sourceLocationText(s.location)}
                                </span>
                              )}
                            </span>
                            {s.available ? (
                              <button
                                type="button"
                                className={SOURCE_PARTS.open}
                                onClick={() =>
                                  void run(() =>
                                    call({ op: 'source', id: s.id }),
                                  ).then((value) => {
                                    if (value) setSource(value as any);
                                  })
                                }
                              >
                                {t('open original')}
                                {/* Several sources on a page: each says which one it opens. */}
                                <span className={BASE.visuallyHidden}>
                                  {locale() === 'zh-CN' ? '：' : ': '}
                                  {s.name || t('linked source')}
                                </span>
                                <ArrowUpRight
                                  size={12}
                                  className={BASE.icon}
                                  aria-hidden="true"
                                />
                              </button>
                            ) : (
                              <span className={SOURCE_PARTS.at}>
                                {t('cannot open')}
                              </span>
                            )}
                          </figcaption>
                          <SourceQuotation source={s} />
                        </figure>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {detail.files && (
                <section className={DETAIL.section}>
                  <h3 className={DETAIL.label}>{t('files')}</h3>
                  <div className={`${tableWrapClass()} knowledge-table-wrap`}>
                    <div className={TABLE_PARTS.scroll}>
                      <table className={`${tableClass()} knowledge-table`}>
                        <tbody>
                          {detail.files.map((f) => (
                            <tr key={f.name}>
                              <td>{f.name}</td>
                              <td className={TABLE_PARTS.num}>
                                {t('{n} bytes', {
                                  n: f.bytes.toLocaleString(),
                                })}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </section>
              )}
              {detail.history.length > 0 && (
                <section className={DETAIL.section}>
                  <h3 className={DETAIL.label}>{t('version history')}</h3>
                  {detail.history.map((r, n) => (
                    <p key={r.token}>
                      {r.current ? t('current content') : t('earlier content')}{' '}
                      · {t('change {n}', { n: n + 1 })}
                    </p>
                  ))}
                </section>
              )}
            </div>
            <footer className={`${DETAIL.foot} knowledge-inspector-footer`}>
              {showShare &&
                scope === 'personal' &&
                detail.share === 'local' &&
                ['entry', 'memory'].includes(detail.kind) && (
                  <p className={`${BASE.meta} knowledge-local-note`}>
                    {t('local-only content cannot be shared to the team')} ·{' '}
                    <button
                      type="button"
                      className={linkClass()}
                      onClick={() => navigate('/page/sync')}
                    >
                      {t('sync settings')}
                    </button>
                  </p>
                )}
              <div className="knowledge-inspector-actions">
                <Button onClick={() => setHistory(true)}>
                  {t('version history')}
                </Button>
                {scope === 'personal' && (
                  <>
                    {detail.status === 'conflicted' ? (
                      <Button
                        className="primary"
                        onClick={() => void openDraft('resolve')}
                      >
                        {t('resolve conflict…')}
                      </Button>
                    ) : (
                      <>
                        {showShare &&
                          ['entry', 'memory'].includes(detail.kind) && (
                            <>
                              <Tooltip.Root>
                                <Tooltip.Trigger asChild>
                                  <span
                                    tabIndex={0}
                                    title={
                                      detail.share === 'local'
                                        ? t(
                                            'switch to sync to server before sharing to the team',
                                          )
                                        : detail.share === 'waiting'
                                          ? t(
                                              'sync this version before sharing to the team',
                                            )
                                          : undefined
                                    }
                                  >
                                    <Button
                                      disabled={
                                        detail.share !== 'ready' ||
                                        (detail.kind === 'entry' &&
                                          detail.status !== 'verified')
                                      }
                                      onClick={() => void openDraft('share')}
                                    >
                                      {t('share to team…')}
                                    </Button>
                                  </span>
                                </Tooltip.Trigger>
                                <Tooltip.Portal>
                                  <Tooltip.Content
                                    className={tooltipClass()}
                                    sideOffset={7}
                                  >
                                    {detail.share === 'local'
                                      ? t(
                                          'switch to sync to server before sharing to the team',
                                        )
                                      : t(
                                          'sync this version before sharing to the team',
                                        )}
                                  </Tooltip.Content>
                                </Tooltip.Portal>
                              </Tooltip.Root>
                            </>
                          )}
                        <DropdownMenu.Root>
                          <DropdownMenu.Trigger asChild>
                            <Button>{t('more')}</Button>
                          </DropdownMenu.Trigger>
                          <DropdownMenu.Portal>
                            <DropdownMenu.Content
                              className={menuClass()}
                              side="top"
                              align="end"
                              sideOffset={6}
                            >
                              {detail.kind === 'memory' && (
                                <DropdownMenu.Item
                                  onSelect={() => void openDraft('enabled')}
                                >
                                  {detail.status === 'enabled'
                                    ? t('disable…')
                                    : t('enable…')}
                                </DropdownMenu.Item>
                              )}
                              {detail.kind !== 'memory' && (
                                <DropdownMenu.Item
                                  onSelect={() => void openDraft('move')}
                                >
                                  {t('move…')}
                                </DropdownMenu.Item>
                              )}
                              <DropdownMenu.Item
                                className={menuItemClass({ danger: true })}
                                onSelect={() => void openDraft('delete')}
                              >
                                {t('delete…')}
                              </DropdownMenu.Item>
                            </DropdownMenu.Content>
                          </DropdownMenu.Portal>
                        </DropdownMenu.Root>
                        {['workflow', 'skill'].includes(detail.kind) ? (
                          <Button
                            className="primary"
                            onClick={() => {
                              if (
                                detail.installed &&
                                detail.availability !== 'unavailable'
                              )
                                void openDraft('pack-enabled');
                              else
                                void run(() =>
                                  call({
                                    op: 'install-pick',
                                    id: detail.id,
                                    token: detail.token,
                                  }),
                                ).then((value) => {
                                  if ((value as any)?.ticket) {
                                    setDraft({
                                      ...emptyDraft,
                                      action: 'install',
                                    });
                                    setPreview(value as KnowledgePreview);
                                  }
                                });
                            }}
                          >
                            {detail.installed &&
                            detail.availability !== 'unavailable'
                              ? detail.enabled
                                ? t('disable…')
                                : t('enable…')
                              : t('install files…')}
                          </Button>
                        ) : (
                          <Button
                            className="primary"
                            onClick={() => void openDraft('edit')}
                          >
                            {t('edit…')}
                          </Button>
                        )}
                      </>
                    )}
                  </>
                )}
              </div>
            </footer>
          </>
        ) : (
          <p className={`${DETAIL.none} knowledge-overview`}>
            {t('select an item to view its sources and actions')}
          </p>
        )}
      </aside>
      <Modal
        open={!!draft}
        onOpenChange={(open) => {
          if (!open) cancel();
        }}
        title={
          draft?.action === 'share'
            ? t('share to team')
            : draft?.action === 'resolve'
              ? t('resolve conflict')
              : draft?.action === 'delete'
                ? t('delete item')
                : draft?.action === 'install'
                  ? t('install files')
                  : t('change local knowledge')
        }
        restoreFocus
        dismissOutside={false}
        className="knowledge-dialog"
        parts
      >
        {draft && (
          <>
            <div
              className={`${DIALOG_PARTS.body} knowledge-dialog-body${
                draft.action === 'resolve' ? ` ${conflictClass()}` : ''
              }`}
            >
              {shareRefusal ? (
                <KnowledgeShareRefusalNotice refusal={shareRefusal} />
              ) : preview ? (
                <div className={CHANGE.preview}>
                  <p className={CHANGE.previewTitle}>{preview.title}</p>
                  {preview.text && (
                    <div className={CHANGE.previewText}>
                      {draft.action === 'share'
                        ? knowledgeLocation(preview.text, 'team', true)
                        : preview.text}
                    </div>
                  )}
                  {preview.files && (
                    <ul>
                      {preview.files.map((f) => (
                        <li key={f.name}>
                          {f.name} · {t('{n} bytes', { n: f.bytes })}
                        </li>
                      ))}
                    </ul>
                  )}
                  {preview.replaces && (
                    <p>{t('this replaces the matching team memory')}</p>
                  )}
                  <p>
                    {draft.action === 'share'
                      ? t('this creates an independent team copy')
                      : draft.action === 'delete'
                        ? t(
                            'the current item is removed; earlier content remains in version history',
                          )
                        : draft.action === 'register-pack'
                          ? t(
                              'only the manifest syncs; files require a separate installation on each device',
                            )
                          : t(
                              'the checked content is saved locally after confirmation',
                            )}
                  </p>
                </div>
              ) : (
                <div className={CHANGE.fields}>
                  {(draft.action === 'create-memory' ||
                    draft.action === 'create-folder' ||
                    (draft.action === 'edit' &&
                      ['memory', 'folder', 'source'].includes(
                        detail?.kind ?? '',
                      ))) && (
                    <label className={`${FIELD_PARTS.field} knowledge-field`}>
                      <span className={FIELD_PARTS.label}>{t('title')}</span>
                      <input
                        className={FIELD}
                        disabled={busy}
                        value={draft.title}
                        onChange={(e) =>
                          setDraft({ ...draft, title: e.target.value })
                        }
                      />
                    </label>
                  )}
                  {(['create-entry', 'create-memory'].includes(draft.action) ||
                    (['edit', 'resolve'].includes(draft.action) &&
                      ['entry', 'memory'].includes(detail?.kind ?? ''))) && (
                    <label className={`${FIELD_PARTS.field} knowledge-field`}>
                      <span className={FIELD_PARTS.label}>{t('content')}</span>
                      <textarea
                        className={SOURCE_FIELD}
                        aria-label={t('content')}
                        disabled={busy}
                        rows={8}
                        value={draft.text}
                        onChange={(e) =>
                          setDraft({ ...draft, text: e.target.value })
                        }
                      />
                    </label>
                  )}
                  {draft.action === 'resolve' && (
                    <label className={`${FIELD_PARTS.field} knowledge-field`}>
                      <span className={FIELD_PARTS.label}>
                        {t('candidate')}
                      </span>
                      <select
                        className={CHOICE}
                        aria-label={t('candidate')}
                        value={draft.candidate}
                        disabled={busy}
                        onChange={(e) => {
                          const token = e.target.value;
                          setDraft({ ...draft, candidate: token });
                          void run(() =>
                            call({ op: 'edit-body', id: detail!.id, token }),
                          ).then((value) => {
                            if (value)
                              setDraft((prior) =>
                                prior?.candidate === token
                                  ? {
                                      ...prior,
                                      text: (value as any).text,
                                      title: (value as any).title,
                                    }
                                  : prior,
                              );
                          });
                        }}
                      >
                        {detail?.candidates.map((c, n) => (
                          <option key={c.token} value={c.token}>
                            {t('candidate {n}', { n: n + 1 })} · {c.title}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {draft.action === 'move' && (
                    <label className={`${FIELD_PARTS.field} knowledge-field`}>
                      <span className={FIELD_PARTS.label}>
                        {t('destination folder')}
                      </span>
                      <select
                        className={CHOICE}
                        aria-label={t('destination folder')}
                        disabled={busy}
                        value={draft.destination}
                        onChange={(e) =>
                          setDraft({ ...draft, destination: e.target.value })
                        }
                      >
                        <option value="">{t('select a folder')}</option>
                        {folders.map((f) => (
                          <option key={f.id} value={f.id}>
                            {knowledgeLocation(f.path, 'personal', true)}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {draft.action === 'share' && (
                    <label className={`${FIELD_PARTS.field} knowledge-field`}>
                      <span className={FIELD_PARTS.label}>
                        {t('team folder')}
                      </span>
                      <input
                        className={FIELD}
                        disabled={busy}
                        value={draft.teamPath}
                        onChange={(e) =>
                          setDraft({ ...draft, teamPath: e.target.value })
                        }
                      />
                    </label>
                  )}
                  {draft.action === 'delete' && (
                    <p>
                      {t(
                        'the current item is removed; earlier content remains in version history',
                      )}
                    </p>
                  )}
                </div>
              )}
              {error && (
                <Notice tone="fail" role="alert">
                  {error}
                </Notice>
              )}
            </div>
            <footer className={DIALOG_PARTS.foot}>
              <Button onClick={cancel}>{t('cancel')}</Button>
              <Button
                className="primary"
                disabled={busy}
                onClick={() => void (preview ? confirm() : prepare())}
              >
                {busy
                  ? t('checking…')
                  : preview
                    ? actionWords(draft.action, preview).confirm
                    : shareRefusal
                      ? t('check share again')
                      : t('check changes')}
              </Button>
            </footer>
          </>
        )}
      </Modal>
      <Modal
        open={!!source}
        onOpenChange={(open) => {
          if (!open) setSource(undefined);
        }}
        title={source?.name || t('source')}
        restoreFocus
        dismissOutside={false}
        className="knowledge-dialog"
      >
        <OriginalText text={source?.text ?? ''} />
        {source?.truncated && (
          <p className={BASE.meta}>{t('remaining content omitted')}</p>
        )}
      </Modal>
      <Modal
        open={history}
        onOpenChange={setHistory}
        title={t('version history')}
        restoreFocus
        dismissOutside={false}
        className="knowledge-dialog"
      >
        <div className={versionsClass({ plain: true })}>
          <ol className={VERSIONS_PARTS.list} aria-label={t('version history')}>
            {detail?.history.map((r, n) => (
              <li
                key={r.token}
                className={`${VERSIONS_PARTS.item}${r.current ? ' is-current' : ''}`}
              >
                <span className={VERSIONS_PARTS.rail} aria-hidden="true">
                  <span className={VERSIONS_PARTS.dot} />
                </span>
                <button
                  type="button"
                  className={`${VERSIONS_PARTS.body} knowledge-history-row`}
                  onClick={() =>
                    void run(() => call({ op: 'source', id: r.token })).then(
                      (value) => {
                        if (value) setSource(value as any);
                      },
                    )
                  }
                >
                  <span className={VERSIONS_PARTS.head}>
                    <span className={VERSIONS_PARTS.what}>
                      {r.current ? t('current content') : t('earlier content')}{' '}
                      · {t('change {n}', { n: n + 1 })}
                    </span>
                  </span>
                  <span className={VERSIONS_PARTS.who}>{r.title}</span>
                </button>
              </li>
            ))}
          </ol>
          {detail?.historyMore && (
            <p className={VERSIONS_PARTS.omitted}>
              {t('earlier changes are omitted from this view')}
            </p>
          )}
        </div>
      </Modal>
    </section>
  );
}
