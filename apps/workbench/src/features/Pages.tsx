import { codeClass } from 'circle-design/components/code-block';
import { linkClass } from 'circle-design/components/link';
import { CARD_PARTS, cardClass } from 'circle-design/components/card';
import { WB_PARTS } from 'circle-design/components/workbench-shell';
import {
  ACCORDION_PARTS,
  accordionClass,
} from 'circle-design/components/accordion';
import {
  listClass,
  rowClass,
  ROW_PARTS,
} from 'circle-design/components/list-row';
import { TOOLBAR_PARTS, toolbarClass } from 'circle-design/components/toolbar';
import { dotClass } from 'circle-design/components/badge';
import { chipClass, chipRowClass } from 'circle-design/components/filter-chip';
import { SECTION_PARTS, SETTING_PARTS } from 'circle-design/components/section';
import { FIELD_PARTS, controlClass } from 'circle-design/components/text-field';
import { segClass } from 'circle-design/components/segmented';
import { BASE } from 'circle-design/base';
import { recordedDecision, recordedTitle } from '../model/decisions';
import { usePlugins } from '../plugins/context';
import { pairedSwitch, pairing } from '../plugins/registry';
import { extensionErrorText } from '../plugins/labels';
import {
  phaseAfterExtensionSave,
  reconcileExtensionAction,
} from './extension-actions';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  Plus,
  Search,
  ArrowUpRight,
  Check,
  FileText,
  Terminal,
  Globe,
  Blocks,
  Settings2,
  ShieldCheck,
  Trash2,
  GitBranch,
  Copy,
  Pin,
  RotateCcw,
  Eye,
  ChevronLeft,
  ChevronRight,
  Command,
  BookOpen,
  Folder,
  Monitor,
  Plug,
  MessageSquare,
} from 'lucide-react';
import { OPENCODE_PROTOCOL, pricedPerCall } from '../../../../src/protocols';
import { BUILTIN_SLASH } from '../../../../src/tui/slash_commands';
import { slashText } from '../model/slash-text';
import { useRuntime } from '../app/context';
import { CertificateTrustPrompt } from '../components/HubSignIn';
import {
  COMMAND_UI,
  currentSession,
  cycledModels,
  matchesModel,
  modelEfforts,
  MODES,
  sessionMode,
  sessionTitle,
} from '../model/state';
import { EFFORT_TEXT, MODE_TEXT } from './Composer';
import { PlanUsageRows } from './PlanUsage';
import { settingsSectionOf } from '../model/settings-sections';
import { contextUsage } from '../model/context-usage';
import { modelNote, openCodeText } from '../model/opencode-text';
import { usePlanUsage } from '../model/plan-usage';
import { shownTime } from '../model/time';
import { armComposerFocus } from '../model/composer-focus';
import { workspaceLabel } from '../model/workspace-label';
import type {
  DialogId,
  PageId,
  PanelId,
  McpServer,
  Effort,
} from '../model/types';
import {
  Page,
  SearchInput,
  Button,
  Choice,
  IconButton,
  Modal,
  Badge,
  DataBlock,
  Status,
  AttentionDot,
  Switch,
  Facts,
  PreviewNotice,
  EmptyState,
  usePressAction,
  CHOICE,
  FIELD,
  FIELD_BLOCK,
  SECTION,
  SETTING,
  BLOCK,
  CARD_STACK,
  OptionRow,
  TechDetails,
  TECH_PRE,
  CodeLines,
} from '../components/common';
import { connectionChip } from '../components/HubConnectionCard';
import { Markdown } from '../components/Markdown';
import { skillInstructions } from '../model/front-matter';
import { SessionMenu } from '../components/SessionMenus';
import {
  canArchiveSession,
  pendingBySession,
  sessionActivityAt,
  sessionOrderAt,
  sidebarTasks,
  taskWorking,
  topLevelSessions,
  visibleSessions,
} from '../model/session-management';
import { requestCount } from './WaitingSessions';
import { openHome } from './home-selection';
import { BUILTIN_TOOL_INFO } from '../model/tool-info';
import { mcpDisplayStatus } from '../model/remote-bot';
import { t, tn } from '../i18n';

// A draft typed as it is: the design library's text box in its code face.
const CODE_EDITOR = controlClass({ block: true, code: true });
// A filter chip's count: the library writes it in chipLinks() and names it nowhere else.
const CHIP_COUNT = 'ch-chip-count';
interface Props {
  page: PageId;
  onSession: () => void;
  onDialog: (dialog: DialogId, selection?: string) => void;
  onPanel: (panel: PanelId, selection?: string) => void;
}
/** The pages of the main window. Every other page is a group of the settings dialog. */
export function ManagementPage(props: Props) {
  return <SessionsPage {...props} />;
}
function SessionsPage({ onSession, onDialog }: Props) {
  const { snapshot, runtime, perform } = useRuntime();
  const navigate = useNavigate();
  const location = useLocation();
  const [search, setSearch] = useState('');
  // A task with no project is a folder of its own, so showing only "this workspace" while
  // one is open would hide every other task: those pages start on all workspaces.
  const [all, setAll] = useState(() => {
    const here = currentSession(snapshot);
    return snapshot.workspaces.some(
      (workspace) => workspace.id === here.workspaceId && workspace.task,
    );
  });
  const [archived, setArchived] = useState(false);
  const [phase, setPhase] = useState<'all' | 'pending' | 'running'>('all');
  const current = currentSession(snapshot);
  const newSessionPress = usePressAction(() => {
    armComposerFocus();
    openHome(navigate, `${location.pathname}${location.search}`);
  });
  // Task conversations are reached from the conversation that started them.
  const filteredSessions = visibleSessions(
    topLevelSessions(snapshot.sessions, snapshot.agents),
  ).filter(
    (session) =>
      (all || session.workspaceId === current.workspaceId) &&
      Boolean(session.archivedAt) === archived &&
      (session.title + ' ' + session.id)
        .toLowerCase()
        .includes(search.toLowerCase()),
  );
  const order = new Map(
    filteredSessions.map((session) => [session, sessionOrderAt(session)]),
  );
  const sessions = filteredSessions.sort(
    (a, b) => order.get(b)! - order.get(a)! || a.id.localeCompare(b.id),
  );
  // A row stands for the conversation and its tasks, which the sidebar marks on the fold over
  // them. A request that waits comes before work under way, as there.
  const pending = pendingBySession(snapshot.interactions);
  const tasks = sidebarTasks(snapshot.sessions, snapshot.agents);
  const rows = sessions.map((session) => {
    const owned = tasks.get(session.id) ?? [];
    const requests = [session.id, ...owned.flatMap((task) => task.sessionIds)]
      .map((id) => pending.get(id)?.length ?? 0)
      .reduce((sum, count) => sum + count, 0);
    const running =
      !requests && (session.state === 'waiting' || owned.some(taskWorking));
    return { session, requests, running };
  });
  const waiting = rows.filter((row) => row.requests);
  const running = rows.filter((row) => row.running);
  const shown =
    archived || phase === 'all'
      ? rows
      : phase === 'pending'
        ? waiting
        : running;
  const amount = waiting.reduce((sum, row) => sum + row.requests, 0);
  return (
    <Page
      title={t('sessions')}
      description={t(
        'Reopen a conversation or continue from an earlier point.',
      )}
      action={
        <Button {...newSessionPress}>
          <Plus size={14} />
          {t('new session')}
        </Button>
      }
    >
      <div className={`${toolbarClass()} list-toolbar`}>
        <div className={TOOLBAR_PARTS.row}>
          <SearchInput
            className={TOOLBAR_PARTS.grow}
            value={search}
            onChange={setSearch}
            label={t('search sessions')}
          />
          <Switch label={t('all workspaces')} checked={all} onChange={setAll} />
          <Switch
            label={t('archived sessions')}
            checked={archived}
            onChange={setArchived}
          />
        </div>
        {!archived && (
          <div className={TOOLBAR_PARTS.row}>
            <div
              className={chipRowClass()}
              role="group"
              aria-label={t('filter')}
            >
              {(
                [
                  ['all', t('all'), rows.length],
                  ['pending', t('waiting for you'), waiting.length],
                  ['running', t('in progress'), running.length],
                ] as const
              ).map(([id, label, count]) => (
                <button
                  type="button"
                  key={id}
                  className={chipClass()}
                  aria-pressed={phase === id}
                  onClick={() => setPhase(id)}
                >
                  {label} <span className={CHIP_COUNT}>{count}</span>
                </button>
              ))}
            </div>
            {amount > 0 && (
              <span className={`${TOOLBAR_PARTS.end} ${BASE.meta}`}>
                <AttentionDot aria-hidden="true" />
                {requestCount(amount)}
              </span>
            )}
          </div>
        )}
      </div>
      <ul className={`${listClass({ lined: true })} records`}>
        {shown.map(({ session, requests, running }) => (
          <li className={`${rowClass()} record-row`} key={session.id}>
            <span className={ROW_PARTS.lead}>
              <MessageSquare size={17} />
            </span>
            <div className={ROW_PARTS.body}>
              <button
                type="button"
                className={`${ROW_PARTS.title} record-main`}
                onClick={() =>
                  perform(async () => {
                    await runtime.selectSession(session.id);
                    onSession();
                  })
                }
              >
                {sessionTitle(session.title)}
              </button>
              <div className={ROW_PARTS.meta}>
                <span>
                  {workspaceLabel(
                    snapshot.workspaces.find(
                      (workspace) => workspace.id === session.workspaceId,
                    ) ?? { name: '' },
                  )}{' '}
                  · {shownTime(sessionActivityAt(session))}
                </span>
                {requests ? (
                  <Badge tone="amber">{requestCount(requests)}</Badge>
                ) : running ? (
                  <Status value="in progress" />
                ) : session.state === 'paused' ? (
                  <span>{t('paused')}</span>
                ) : null}
              </div>
            </div>
            <div className={ROW_PARTS.side}>
              {session.id === current.id && <Badge>{t('viewing')}</Badge>}
              {session.archivedAt && <Badge>{t('archived')}</Badge>}
              <span className={`${ROW_PARTS.actions} ${ROW_PARTS.shown}`}>
                <IconButton
                  label={t('pin {title}', { title: session.title })}
                  onClick={() =>
                    perform(() =>
                      runtime.change((state) => {
                        const target = state.sessions.find(
                          (item) => item.id === session.id,
                        )!;
                        target.pinned = !target.pinned;
                      }),
                    )
                  }
                >
                  <Pin
                    size={14}
                    fill={session.pinned ? 'currentColor' : 'none'}
                  />
                </IconButton>
                <SessionMenu session={session} onDialog={onDialog} />
                <IconButton
                  label={t('rename {title}', { title: session.title })}
                  onClick={() => onDialog('rename', session.id)}
                >
                  <FileText size={14} />
                </IconButton>
                <IconButton
                  label={t('delete {title}', { title: session.title })}
                  disabled={
                    session.lifecycle === 'deleting' ||
                    session.occupied ||
                    (runtime.mode !== 'live' &&
                      (session.id === current.id ||
                        !canArchiveSession(snapshot, session)))
                  }
                  onClick={() => onDialog('delete-session', session.id)}
                >
                  <Trash2 size={14} />
                </IconButton>
              </span>
            </div>
          </li>
        ))}
      </ul>
    </Page>
  );
}
export function ModelsPage({ onDialog }: { onDialog: Props['onDialog'] }) {
  const { snapshot, runtime, perform, notify } = useRuntime();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(currentSession(snapshot).model);
  const [saveDefault, setSaveDefault] = useState(false);
  // Why refresh found no list: an endpoint that does not list its models (an Anthropic-style
  // path without GET /v1/models) still takes a model id typed here.
  const [unlisted, setUnlisted] = useState('');
  // The list is the one from before: its date, and why there is no newer one
  const [kept, setKept] = useState('');
  const session = currentSession(snapshot);
  // OpenCode's list alone says how a model is asked: an id it does not have is looked up there.
  const openCode = snapshot.settings.protocol === OPENCODE_PROTOCOL;
  const priced = pricedPerCall(snapshot.settings.protocol);
  const planUsage = usePlanUsage(runtime, snapshot);
  const cycled = cycledModels(snapshot);
  // models.dev prices are in US dollars per million tokens
  const usageModel = snapshot.models.find((item) => item.id === session.model);
  const price = (value: number | null | undefined) =>
    value === null || value === undefined
      ? 'N/A'
      : t('{amount} per million tokens', { amount: '$' + value });
  const models = snapshot.models.filter((model) =>
    matchesModel(query, model.id, model.name, model.provider),
  );
  const choose = (id: string, listed = true) =>
    perform(async () => {
      if (session.state === 'waiting')
        throw Error(
          t('pause the current conversation before switching models'),
        );
      if (runtime.mode === 'live') {
        await runtime.request('set-model', {
          modelId: id,
          saveDefault,
          listed,
        });
        notify(t('model selected'));
        return;
      }
      runtime.change((state) => {
        currentSession(state).model = id;
        if (saveDefault) state.settings.defaultModel = id;
      });
      runtime.request('set-model', { modelId: id, saveDefault });
      notify('model choice saved locally');
    });
  return (
    <Page
      title={t('models')}
      description={t('Choose the model and thinking depth for this session.')}
      action={
        <>
          {runtime.mode === 'live' && (
            <Button
              onClick={() =>
                perform(async () => {
                  const found = (await runtime.request('discover-models')) as {
                    status?: string;
                    detail?: string;
                    kept?: boolean;
                  };
                  setKept(found?.kept ? openCodeText(found.detail ?? '') : '');
                  if (found?.status === 'failed') {
                    setUnlisted(
                      openCodeText(found.detail ?? '') ||
                        t('model discovery failed'),
                    );
                    return;
                  }
                  setUnlisted('');
                  if (!found?.kept) notify(t('models refreshed'));
                })
              }
            >
              {t('refresh models')}
            </Button>
          )}
          <Button onClick={() => onDialog('connect')}>
            <Plug size={14} />
            {t('connection')}
          </Button>
        </>
      }
    >
      <div className={`${BLOCK} connection-banner`}>
        <span>
          <span className={dotClass()} aria-hidden="true" />
          {runtime.mode === 'live' && snapshot.runtime?.configured
            ? t('configured')
            : t('not connected')}
        </span>
        <code className={BASE.meta}>
          {snapshot.settings.endpoint || t('no endpoint configured')}
        </code>
      </div>
      {unlisted && (
        <p className={`${BASE.meta} panel-note`} role="status">
          {openCode
            ? unlisted
            : t(
                'The endpoint did not list its models ({detail}). Search for the model id below and use it.',
                { detail: unlisted },
              )}
        </p>
      )}
      {kept && (
        <p className={`${BASE.meta} panel-note`} role="status">
          {t('Not refreshed: {detail}', { detail: kept })}
        </p>
      )}
      <section className={`${SECTION} settings-block first`}>
        <h2 className={SECTION_PARTS.title}>
          {t('defaults for new sessions')}
        </h2>
        <div className={SETTING}>
          <span className={SETTING_PARTS.text}>
            {t('model')}
            <small className={SETTING_PARTS.hint}>
              {t('change it with “save as default” below')}
            </small>
          </span>
          <code>{snapshot.settings.defaultModel}</code>
        </div>
        <Choice
          label={t('thinking depth')}
          value={snapshot.settings.defaultEffort}
          options={(
            [
              'default',
              ...modelEfforts(snapshot.models, snapshot.settings.defaultModel),
            ] as Effort[]
          ).map((value) => [value, EFFORT_TEXT[value].label()] as const)}
          onChange={(value) =>
            perform(() =>
              runtime.change((state) => {
                state.settings.defaultEffort = value;
              }),
            )
          }
        />
      </section>
      <section className={`${SECTION} settings-block`}>
        <h2 className={SECTION_PARTS.title}>{t('this session')}</h2>
        <div className={`${toolbarClass()} list-toolbar`}>
          <div className={TOOLBAR_PARTS.row}>
            <SearchInput
              className={TOOLBAR_PARTS.grow}
              value={query}
              onChange={setQuery}
              label={t('search models')}
            />
            <Switch
              label={t('save as default')}
              checked={saveDefault}
              onChange={setSaveDefault}
            />
          </div>
        </div>
        <ul className={`${listClass({ lined: true })} model-list`}>
          {models.map((model) => (
            <li
              className={`${rowClass({ selected: model.id === selected })} model-row`}
              key={model.id}
            >
              <span className={ROW_PARTS.lead}>
                <Blocks size={17} />
              </span>
              <div className={ROW_PARTS.body}>
                <button
                  type="button"
                  className={ROW_PARTS.title}
                  onClick={() => setSelected(model.id)}
                >
                  {model.name ?? model.id}
                </button>
                <div className={ROW_PARTS.meta}>
                  <span>{model.name ? model.id : model.provider}</span>
                  <span>
                    {t('{size} context', {
                      size: model.contextWindow?.toLocaleString() ?? 'N/A',
                    })}
                  </span>
                  <span>{model.vision ? t('text + image') : t('text')}</span>
                  {model.note && (
                    <span className="model-note">{modelNote(model.note)}</span>
                  )}
                </div>
              </div>
              <div className={ROW_PARTS.side}>
                {session.model === model.id && <Badge>{t('current')}</Badge>}
                <span className={`${ROW_PARTS.actions} ${ROW_PARTS.shown}`}>
                  <OptionRow
                    type="checkbox"
                    label={null}
                    title={t('include in model cycling')}
                    aria-label={t('cycle {model}', { model: model.id })}
                    checked={cycled.includes(model.id)}
                    onChange={(event) =>
                      perform(() =>
                        runtime.change((state) => {
                          const enabled = cycledModels(state);
                          state.settings.enabledModels = event.target.checked
                            ? [...new Set([...enabled, model.id])]
                            : enabled.filter((id) => id !== model.id);
                        }),
                      )
                    }
                  />
                  <Button
                    disabled={session.state === 'waiting'}
                    onClick={() => choose(model.id)}
                  >
                    {t('use model')}
                  </Button>
                </span>
              </div>
            </li>
          ))}
          {(!snapshot.modelsListed || openCode) &&
            !models.length &&
            query.trim() && (
              <li className={rowClass()}>
                <Button onClick={() => choose(query.trim(), false)}>
                  {t('use “{model}”', { model: query.trim() })}
                </Button>
              </li>
            )}
        </ul>
      </section>
      <section className={`${SECTION} settings-block`}>
        <h2 className={SECTION_PARTS.title}>{t('thinking depth')}</h2>
        <p className={SECTION_PARTS.text}>
          {t(
            'Applied to the current session. The connected runtime will report which levels the model accepts.',
          )}
        </p>
        <div
          className={`${segClass()} segmented effort-options`}
          role="group"
          aria-label={t('thinking depth')}
        >
          {modelEfforts(snapshot.models, session.model).map((effort) => (
            <button
              key={effort}
              type="button"
              aria-pressed={session.effort === effort}
              disabled={session.state === 'waiting'}
              onClick={() =>
                perform(() =>
                  runtime.change((state) => {
                    currentSession(state).effort = effort;
                    if (saveDefault) state.settings.defaultEffort = effort;
                  }),
                )
              }
            >
              {EFFORT_TEXT[effort].label()}
            </button>
          ))}
        </div>
      </section>
      <section className={`${SECTION} settings-block`}>
        <h2 className={SECTION_PARTS.title}>{t('usage')}</h2>
        {planUsage?.state === 'read' && <PlanUsageRows usage={planUsage} />}
        <Facts
          values={{
            ...(priced
              ? {
                  [t('input price')]: price(usageModel?.inputPrice),
                  [t('output price')]: price(usageModel?.outputPrice),
                }
              : {}),
            [t('cache usage')]: contextUsage(session).cache,
            ...(priced
              ? {
                  [t('source')]:
                    runtime.mode === 'live'
                      ? t('models.dev and your settings')
                      : 'sample catalog; no endpoint queried',
                }
              : {}),
          }}
        />
      </section>
    </Page>
  );
}
function formatSkillToolProblem(line: string): string {
  const notTool =
    /^(.+?) (allowed-tools|disallowed-tools) (.+?): not a tool name · not applied$/.exec(
      line,
    );
  if (notTool) {
    return t('{name} {field} {entry}: not a tool name · not applied', {
      name: notTool[1]!,
      field: notTool[2]!,
      entry: notTool[3]!,
    });
  }
  const missingTools =
    /^(.+?) names tools that do not exist in (allowed-tools|disallowed-tools): (.+?) · not applied$/.exec(
      line,
    );
  if (missingTools) {
    return t(
      '{name} names tools that do not exist in {field}: {missing} · not applied',
      {
        name: missingTools[1]!,
        field: missingTools[2]!,
        missing: missingTools[3]!,
      },
    );
  }
  const onlyExecute =
    /^(.+?) allowed-tools (.+?): only execute takes a pattern · not applied$/.exec(
      line,
    );
  if (onlyExecute) {
    return t(
      '{name} allowed-tools {entry}: only execute takes a pattern · not applied',
      {
        name: onlyExecute[1]!,
        entry: onlyExecute[2]!,
      },
    );
  }
  const wholeWithheld =
    /^(.+?) disallowed-tools (.+?): a whole tool is withheld, never part of its calls · not applied$/.exec(
      line,
    );
  if (wholeWithheld) {
    return t(
      '{name} disallowed-tools {entry}: a whole tool is withheld, never part of its calls · not applied',
      {
        name: wholeWithheld[1]!,
        entry: wholeWithheld[2]!,
      },
    );
  }
  const alwaysOffered =
    /^(.+?) disallowed-tools (.+?): always offered · not applied$/.exec(line);
  if (alwaysOffered) {
    return t('{name} disallowed-tools {entry}: always offered · not applied', {
      name: alwaysOffered[1]!,
      entry: alwaysOffered[2]!,
    });
  }
  const genericNotApplied = /^(.+?) · not applied$/.exec(line);
  if (genericNotApplied) {
    return t('{detail} · not applied', { detail: genericNotApplied[1]! });
  }
  return line;
}

export function SkillsPage() {
  const { snapshot, runtime, act, perform, notify } = useRuntime();
  const [query, setQuery] = useState('');
  const [id, setId] = useState(snapshot.skills[0]?.id ?? '');
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({ name: '', description: '', body: '' });
  const selected = snapshot.skills.find((skill) => skill.id === id);
  const addSkill = () =>
    perform(async () => {
      const name = draft.name.trim();
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
        notify(t('use a name like review-diff'));
        return;
      }
      if (runtime.mode === 'live')
        await runtime.request('create-skill', {
          name,
          description: draft.description.trim(),
          body: draft.body,
        });
      else
        runtime.change((state) => {
          state.skills.push({
            id: name,
            name,
            description: draft.description.trim(),
            path: `.circle/skills/${name}/SKILL.md`,
            scope: 'project',
            content: draft.body,
          });
        });
      setAdding(false);
      setDraft({ name: '', description: '', body: '' });
      notify(t('skill added'));
    });
  return (
    <Page
      title={t('skills')}
      description={t('Instructions loaded into a conversation when needed.')}
      action={
        <>
          <Button
            onClick={() => {
              runtime.request('reload');
              notify(
                runtime.mode === 'live'
                  ? t('reloading skills')
                  : t('reload requested; nothing was loaded'),
              );
            }}
          >
            <RotateCcw size={13} />
            {t('reload')}
          </Button>
          <Button onClick={() => setAdding((value) => !value)}>
            <Plus size={14} />
            {t('add skill')}
          </Button>
        </>
      }
    >
      {adding && (
        <form
          className="form-stack skill-draft"
          onSubmit={(event) => {
            event.preventDefault();
            addSkill();
          }}
        >
          <label className={FIELD_PARTS.label} htmlFor="skill-name">
            {t('skill name')}
          </label>
          <input
            id="skill-name"
            className={FIELD_BLOCK}
            value={draft.name}
            onChange={(event) =>
              setDraft({ ...draft, name: event.target.value })
            }
          />
          <label className={FIELD_PARTS.label} htmlFor="skill-description">
            {t('skill description')}
          </label>
          <input
            id="skill-description"
            className={FIELD_BLOCK}
            value={draft.description}
            onChange={(event) =>
              setDraft({ ...draft, description: event.target.value })
            }
          />
          <label className={FIELD_PARTS.label} htmlFor="skill-body">
            {t('skill instructions')}
          </label>
          <textarea
            id="skill-body"
            className={`${FIELD_BLOCK} short`}
            value={draft.body}
            onChange={(event) =>
              setDraft({ ...draft, body: event.target.value })
            }
          />
          <Button type="submit" className="primary">
            {t('add skill')}
          </Button>
        </form>
      )}
      {snapshot.skills.length ? (
        <div className={WB_PARTS.catalogs}>
          <div className={WB_PARTS.catalog}>
            <SearchInput
              value={query}
              onChange={setQuery}
              label={t('search skills')}
            />
            {snapshot.skills
              .filter((skill) =>
                (skill.name + ' ' + skill.description).includes(query),
              )
              .map((skill) => (
                <button
                  type="button"
                  className={`${rowClass({ selected: skill.id === id })} catalog-row`}
                  key={skill.id}
                  onClick={() => setId(skill.id)}
                >
                  <span className={ROW_PARTS.lead}>
                    <BookOpen size={16} />
                  </span>
                  <span className={ROW_PARTS.body}>
                    <span className={ROW_PARTS.title}>{skill.name}</span>
                    <span className={ROW_PARTS.meta}>
                      <span>{scopeLabel(skill.scope)}</span>
                    </span>
                  </span>
                </button>
              ))}
          </div>
          <div className={WB_PARTS.catalogDetail}>
            {selected && (
              <>
                <div className={`${SECTION_PARTS.head} detail-title`}>
                  <div>
                    <h2 className={SECTION_PARTS.title}>{selected.name}</h2>
                    <p className={SECTION_PARTS.text}>{selected.description}</p>
                  </div>
                  <Button
                    disabled={currentSession(snapshot).state === 'waiting'}
                    onClick={() =>
                      act(() => runtime.command('skill', selected.name))
                    }
                  >
                    <Plus size={14} />
                    {t('add to session')}
                  </Button>
                </div>
                <code className={`${BASE.meta} file-path`}>
                  {selected.path}
                </code>
                {selected.allowedTools?.length ? (
                  <p className={`${BASE.meta} panel-note`}>
                    {t('allowed-tools: {tools}', {
                      tools: selected.allowedTools.join(', '),
                    })}
                  </p>
                ) : null}
                {selected.disallowedTools?.length ? (
                  <p className={`${BASE.meta} panel-note`}>
                    {t('disallowed-tools: {tools}', {
                      tools: selected.disallowedTools.join(', '),
                    })}
                  </p>
                ) : null}
                {selected.toolProblems?.map((line) => (
                  <p className={`${BASE.meta} panel-note`} key={line}>
                    {formatSkillToolProblem(line)}
                  </p>
                ))}
                <Markdown document text={skillInstructions(selected.content)} />
              </>
            )}
          </div>
        </div>
      ) : (
        <EmptyState title={t('no skills yet')} icon={<BookOpen size={25} />}>
          {t(
            'Add a folder with a SKILL.md file to .circle/skills in your project. Circle reads it when a session starts.',
          )}
        </EmptyState>
      )}
    </Page>
  );
}
export function CommandsPage() {
  const { snapshot, runtime, perform, notify } = useRuntime();
  const [id, setId] = useState(snapshot.commands[0]?.name ?? '');
  const [selectedTemplate, setTemplate] = useState('');
  const [editing, setEditing] = useState(false);
  const [query, setQuery] = useState('');
  const selected = snapshot.commands.find((command) => command.name === id);
  return (
    <Page
      title={t('commands')}
      description={t(
        'Reusable prompts from your project, user folders and extensions.',
      )}
      action={
        <Button
          onClick={() => {
            const name = 'new-command-' + (snapshot.commands.length + 1);
            runtime.change((state) =>
              state.commands.push({
                name,
                description:
                  runtime.mode === 'live'
                    ? 'a reusable prompt'
                    : 'a local preview command',
                arguments: '[args]',
                scope: 'project',
                template: '$ARGUMENTS',
              }),
            );
            setId(name);
          }}
        >
          <Plus size={14} />
          {t('new command')}
        </Button>
      }
    >
      {snapshot.commands.length ? (
        <div className={WB_PARTS.catalogs}>
          <div className={WB_PARTS.catalog}>
            <SearchInput
              value={query}
              onChange={setQuery}
              label={t('search commands')}
            />
            {snapshot.commands
              .filter((command) =>
                (command.name + ' ' + command.description).includes(query),
              )
              .map((command) => (
                <button
                  type="button"
                  key={command.name}
                  className={`${rowClass({ selected: command.name === id })} catalog-row`}
                  onClick={() => {
                    setId(command.name);
                    setEditing(false);
                  }}
                >
                  <span className={ROW_PARTS.lead}>
                    <Command size={15} />
                  </span>
                  <span className={ROW_PARTS.body}>
                    <span className={ROW_PARTS.title}>/{command.name}</span>
                    <span className={ROW_PARTS.meta}>
                      <span>{t(command.scope)}</span>
                    </span>
                  </span>
                </button>
              ))}
          </div>
          <div className={WB_PARTS.catalogDetail}>
            {selected && (
              <>
                <div className={`${SECTION_PARTS.head} detail-title`}>
                  <div>
                    <h2 className={SECTION_PARTS.title}>
                      /{selected.name} {selected.arguments}
                    </h2>
                    <p className={SECTION_PARTS.text}>{selected.description}</p>
                  </div>
                  <Button
                    onClick={() => {
                      setTemplate(selected.template);
                      setEditing(true);
                    }}
                  >
                    {t('edit template')}
                  </Button>
                </div>
                {editing ? (
                  <>
                    <textarea
                      aria-label={t('command template')}
                      className={`${CODE_EDITOR} code-editor short`}
                      value={selectedTemplate}
                      onChange={(event) => setTemplate(event.target.value)}
                    />
                    <Button
                      onClick={() =>
                        perform(() => {
                          runtime.change((state) => {
                            state.commands.find(
                              (command) => command.name === id,
                            )!.template = selectedTemplate;
                          });
                          setEditing(false);
                          notify(
                            runtime.mode === 'live'
                              ? t('saving command template')
                              : 'template saved to local preview',
                          );
                        })
                      }
                    >
                      {t('save template')}
                    </Button>
                  </>
                ) : (
                  <figure className={codeClass({ plain: true, wrap: true })}>
                    <CodeLines text={selected.template} />
                  </figure>
                )}
                <p className={`${BASE.meta} panel-note`}>
                  {t(
                    'Shell snippets remain plain text in this frontend. A connected runtime must expand and execute a custom command.',
                  )}
                </p>
                <Button
                  onClick={() => {
                    runtime.change((state) => {
                      currentSession(state).draft = '/' + selected.name + ' ';
                    });
                    notify(t('command added to the message draft'));
                  }}
                >
                  {t('insert into draft')}
                  <ArrowUpRight size={12} />
                </Button>
              </>
            )}
          </div>
        </div>
      ) : (
        <EmptyState title={t('no commands yet')} icon={<Command size={25} />}>
          {t(
            'Save a prompt as a Markdown file in .circle/commands in your project, or use new command.',
          )}
        </EmptyState>
      )}
    </Page>
  );
}
export function McpPage() {
  const { snapshot, runtime, perform, notify } = useRuntime();
  const { registry } = usePlugins();
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<McpServer | null>(null);
  const server = snapshot.mcp.find((item) => item.id === selected);
  // An entry a shipped extension keeps is that extension's connection: it is shown, switched and signed in to on the
  // extension's card (extensions → Hub), not here
  const kept = new Set(
    registry.plugins.flatMap((plugin) =>
      plugin.mcpServer ? [plugin.mcpServer] : [],
    ),
  );
  const servers = snapshot.mcp.filter((item) => !kept.has(item.name));
  return (
    <Page
      title={t('mcp servers')}
      description={t(
        'Separate programs Circle connects to over MCP, and the tools they offer.',
      )}
      action={
        <>
          <Button
            onClick={() => {
              runtime.request('mcp.reload');
              notify(
                runtime.mode === 'live'
                  ? t('reloading MCP servers')
                  : 'reload requested; no server was started',
              );
            }}
          >
            <RotateCcw size={13} />
            {t('reload')}
          </Button>
          <Button
            onClick={() =>
              setEditing({
                id: crypto.randomUUID(),
                name: '',
                transport: 'stdio',
                command: '',
                args: '',
                url: '',
                enabled: true,
                status: 'not connected',
                tools: [],
              })
            }
          >
            <Plus size={14} />
            {t('add server')}
          </Button>
        </>
      }
    >
      {!servers.length && (
        <EmptyState title={t('no MCP servers yet')} icon={<Plug size={25} />}>
          {t('Add a server to give Circle tools from another program.')}
        </EmptyState>
      )}
      {servers.length > 0 && (
        <ul className={`${listClass({ lined: true })} records`}>
          {servers.map((item) => (
            <li key={item.id} className={`${rowClass()} record-row`}>
              <span className={ROW_PARTS.lead}>
                <Plug size={18} />
              </span>
              <div className={ROW_PARTS.body}>
                <button
                  type="button"
                  className={`${ROW_PARTS.title} record-main`}
                  onClick={() => setSelected(item.id)}
                >
                  {item.name}
                </button>
                <div className={ROW_PARTS.meta}>
                  <span>
                    {item.transport} ·{' '}
                    {tn(item.tools.length, '{n} tool', '{n} tools')}
                    {item.error ? ' · ' + item.error : ''}
                  </span>
                </div>
              </div>
              <div className={ROW_PARTS.side}>
                <Status value={mcpDisplayStatus(item)} />
                <span className={`${ROW_PARTS.actions} ${ROW_PARTS.shown}`}>
                  <Button onClick={() => setEditing(structuredClone(item))}>
                    {t('configure')}
                  </Button>
                  <Switch
                    label={t('enable {name}', { name: item.name })}
                    checked={item.enabled}
                    onChange={(enabled) =>
                      perform(() =>
                        runtime.change((state) => {
                          state.mcp.find(
                            (server) => server.id === item.id,
                          )!.enabled = enabled;
                        }),
                      )
                    }
                  />
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
      <Modal
        open={!!server}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
        title={server?.name ?? t('server')}
        wide
      >
        {server && (
          <>
            <Facts
              values={{
                [t('transport')]: server.transport,
                [t('command')]: server.command || '—',
                [t('arguments')]: server.args || '—',
                [t('url')]: server.url || '—',
                [t('status')]: mcpDisplayStatus(server),
              }}
            />
            {server.certificate && (
              <CertificateTrustPrompt
                certificate={server.certificate}
                busy={false}
                connectAfterTrust={false}
                onTrust={(permanent) => {
                  const cert = server.certificate!;
                  void runtime.request('trust-certificate', {
                    host: cert.host,
                    fingerprint: cert.fingerprint,
                    permanent,
                    server: server.name,
                  });
                }}
              />
            )}
            <div className={BASE.actions}>
              <Button
                onClick={() => {
                  runtime.request('mcp.reload-server', { name: server.name });
                  notify(
                    runtime.mode === 'live'
                      ? t('reconnecting {name}', { name: server.name })
                      : 'reconnect requested; no server was started',
                  );
                }}
              >
                <RotateCcw size={13} />
                {t('reconnect')}
              </Button>
            </div>
            <div className={`${accordionClass({ sm: true })} tool-catalog`}>
              {server.tools.map((tool) => (
                <details
                  key={tool.name}
                  className={`${ACCORDION_PARTS.item} tool-definition`}
                >
                  <summary>
                    <ChevronRight
                      size={14}
                      className={ACCORDION_PARTS.chev}
                      aria-hidden="true"
                    />
                    <code className={ACCORDION_PARTS.title}>{tool.name}</code>
                    <span className={BASE.meta}>{tool.description}</span>
                  </summary>
                  <div className={ACCORDION_PARTS.body}>
                    <DataBlock title={t('input schema')} value={tool.schema} />
                  </div>
                </details>
              ))}
            </div>
            {!server.tools.length && (
              <p className={BASE.meta}>{t('no tools discovered')}</p>
            )}
          </>
        )}
      </Modal>
      <Modal
        open={!!editing}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
        title={t('server configuration')}
        description={
          runtime.mode === 'live'
            ? t('Save in Circle settings. Reload to connect the server.')
            : 'Saved only in this browser. No process or connection is started.'
        }
      >
        {editing && (
          <form
            className="form-stack"
            onSubmit={(event) => {
              event.preventDefault();
              if (
                !editing.name.trim() ||
                !(editing.transport === 'stdio' ? editing.command : editing.url)
              ) {
                notify(t('enter a name and a command or URL'));
                return;
              }
              perform(() => {
                runtime.change((state) => {
                  const index = state.mcp.findIndex(
                    (item) => item.id === editing.id,
                  );
                  if (index >= 0) state.mcp[index] = editing;
                  else state.mcp.push(editing);
                });
                setEditing(null);
                notify(t('server configuration saved locally'));
              });
            }}
          >
            <label className={FIELD_PARTS.field}>
              <span className={FIELD_PARTS.label}>{t('name')}</span>
              <input
                className={FIELD}
                required
                value={editing.name}
                onChange={(event) =>
                  setEditing({ ...editing, name: event.target.value })
                }
              />
            </label>
            <label className={FIELD_PARTS.field}>
              <span className={FIELD_PARTS.label}>{t('transport')}</span>
              <select
                className={CHOICE}
                value={editing.transport}
                onChange={(event) =>
                  setEditing({
                    ...editing,
                    transport: event.target.value as McpServer['transport'],
                  })
                }
              >
                {['stdio', 'sse', 'streamable_http', 'websocket'].map(
                  (value) => (
                    <option key={value}>{value}</option>
                  ),
                )}
              </select>
            </label>
            {editing.transport === 'stdio' ? (
              <>
                <label className={FIELD_PARTS.field}>
                  <span className={FIELD_PARTS.label}>{t('command')}</span>
                  <input
                    className={FIELD}
                    required
                    value={editing.command}
                    onChange={(event) =>
                      setEditing({ ...editing, command: event.target.value })
                    }
                  />
                </label>
                <label className={FIELD_PARTS.field}>
                  <span className={FIELD_PARTS.label}>{t('arguments')}</span>
                  <input
                    className={FIELD}
                    value={editing.args}
                    onChange={(event) =>
                      setEditing({ ...editing, args: event.target.value })
                    }
                  />
                </label>
              </>
            ) : (
              <label className={FIELD_PARTS.field}>
                <span className={FIELD_PARTS.label}>{t('url')}</span>
                <input
                  className={FIELD}
                  required
                  type="url"
                  value={editing.url}
                  onChange={(event) =>
                    setEditing({ ...editing, url: event.target.value })
                  }
                />
              </label>
            )}
            {runtime.mode !== 'live' && (
              <p className={`${BASE.meta} panel-note`}>
                Environment secrets will be supplied by the runtime. This
                preview does not collect them.
              </p>
            )}
            <Button type="submit" className="primary">
              {t('save configuration')}
            </Button>
          </form>
        )}
      </Modal>
    </Page>
  );
}
function scopeLabel(scope: string): string {
  switch (scope) {
    case 'bundled':
      return t('bundled');
    case 'project':
      return t('project');
    case 'user':
      return t('user');
    default:
      return scope;
  }
}
export function ExtensionsPage() {
  const { snapshot, runtime, notify } = useRuntime();
  const location = useLocation();
  const navigate = useNavigate();
  const [tab, setTab] = useState<'runtime' | 'interface'>('runtime');
  const { registry, enabled, toggle } = usePlugins();
  type ExtensionAction = {
    target: boolean;
    revision: number;
    phase:
      | 'saving'
      | 'waiting'
      | 'reload'
      | 'complete'
      | 'preview'
      | 'save-error'
      | 'load-error';
    error?: string;
    reloaded?: boolean;
  };
  const [actions, setActions] = useState<Record<string, ExtensionAction>>({});
  const revisions = useRef(new Map<string, number>());
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState('');
  useEffect(() => {
    let changed = false;
    const next = { ...actions };
    for (const [name, action] of Object.entries(actions)) {
      const extension = snapshot.extensions.find((item) => item.name === name);
      const resolved = reconcileExtensionAction(name, action, extension);
      if (resolved === 'keep' || resolved === action) continue;
      next[name] = resolved;
      changed = true;
    }
    if (changed)
      setActions((current) => {
        const merged = { ...current };
        let applied = false;
        for (const [name, previous] of Object.entries(actions)) {
          if (
            current[name]?.revision !== previous.revision ||
            current[name]?.phase !== previous.phase ||
            next[name] === previous
          )
            continue;
          if (next[name]) merged[name] = next[name];
          else delete merged[name];
          applied = true;
        }
        return applied ? merged : current;
      });
  }, [snapshot.extensions, actions]);
  async function setExtension(name: string, target: boolean) {
    const revision = (revisions.current.get(name) ?? 0) + 1;
    revisions.current.set(name, revision);
    setActions((current) => ({
      ...current,
      [name]: { target, revision, phase: 'saving' },
    }));
    try {
      await runtime.request('extension.enabled', { name, enabled: target });
      if (revisions.current.get(name) !== revision) return;
      setActions((current) => ({
        ...current,
        [name]: {
          target,
          revision,
          phase: phaseAfterExtensionSave(runtime.mode, name, target),
        },
      }));
    } catch (error) {
      if (revisions.current.get(name) !== revision) return;
      setActions((current) => ({
        ...current,
        [name]: { target, revision, phase: 'save-error', error: String(error) },
      }));
    }
  }
  const checkedExtension = (name: string, fallback: boolean) => {
    const action = actions[name];
    return action && ['saving', 'waiting', 'reload'].includes(action.phase)
      ? action.target
      : fallback;
  };
  const feedback = (name: string) => {
    const action = actions[name];
    if (!action) return null;
    const failed =
      action.phase === 'save-error' || action.phase === 'load-error';
    return (
      <div role={failed ? 'alert' : 'status'}>
        <p className={`${BASE.meta} panel-note`}>
          {action.phase === 'saving'
            ? action.target
              ? t('saving extension enable request')
              : t('saving extension disable request')
            : action.phase === 'waiting'
              ? action.target
                ? t('enabling extension')
                : t('disabling extension')
              : action.phase === 'reload'
                ? t('extension setting saved; reload required')
                : action.phase === 'preview'
                  ? t('preview setting updated; no extension code was loaded')
                  : action.phase === 'save-error'
                    ? t('extension setting could not be saved')
                    : action.phase === 'load-error'
                      ? t('extension could not be loaded')
                      : action.target
                        ? t('extension enabled')
                        : t('extension disabled')}
        </p>
        {failed && action.error && (
          <TechDetails
            className="context-source"
            summary={t('technical details')}
          >
            <pre className={TECH_PRE}>{action.error}</pre>
          </TechDetails>
        )}
      </div>
    );
  };
  async function reloadExtensions() {
    setReloading(true);
    setReloadError('');
    try {
      await runtime.request('extensions.reload');
      if (runtime.mode === 'preview')
        notify(t('extension reload recorded; no code was loaded'));
      else
        setActions((current) =>
          Object.fromEntries(
            Object.entries(current).map(([name, action]) => [
              name,
              action.phase === 'reload'
                ? { ...action, phase: 'waiting' as const, reloaded: true }
                : action,
            ]),
          ),
        );
    } catch (error) {
      setReloadError(String(error));
    } finally {
      setReloading(false);
    }
  }

  const detailId = new URLSearchParams(location.search).get('plugin');
  const detailPlugin = registry.plugins.find(
    (plugin) => plugin.id === detailId && plugin.detail,
  );
  if (detailPlugin?.detail) {
    const Detail = detailPlugin.detail;
    const name = detailPlugin.runtimeExtension;
    return (
      <Page
        title={detailPlugin.title}
        description={detailPlugin.description}
        className="plugin-detail-page"
        action={
          <Button onClick={() => navigate('/page/extensions')}>
            <ChevronLeft size={14} />
            {t('back to plugins')}
          </Button>
        }
      >
        <Detail
          enabled={
            name
              ? checkedExtension(
                  name,
                  snapshot.extensions.find(
                    (item) => item.name === name && item.scope === 'bundled',
                  )?.enabled ?? false,
                )
              : enabled.includes(detailPlugin.id)
          }
          onToggle={(value) =>
            name
              ? void setExtension(name, value)
              : toggle(detailPlugin.id, value)
          }
          // Once the switch has settled, the page's own state says the rest.
          feedback={
            name && actions[name]?.phase !== 'complete'
              ? feedback(name)
              : undefined
          }
        />
      </Page>
    );
  }
  return (
    <Page
      title={t('extensions')}
      description={t(
        'Extensions add tools, commands and checks written in JavaScript or TypeScript.',
      )}
      action={
        <Button disabled={reloading} onClick={() => void reloadExtensions()}>
          <RotateCcw size={14} />
          {t('reload')}
        </Button>
      }
    >
      {reloadError && (
        <div role="alert">
          <p>{t('extension could not be loaded')}</p>
          <TechDetails
            className="context-source"
            summary={t('technical details')}
          >
            <pre className={TECH_PRE}>{reloadError}</pre>
          </TechDetails>
        </div>
      )}
      <div
        className={`${segClass()} segmented page-tabs`}
        role="group"
        aria-label={t('extensions')}
      >
        <button
          type="button"
          aria-pressed={tab === 'runtime'}
          onClick={() => setTab('runtime')}
        >
          {t('runtime extensions')}
        </button>
        <button
          type="button"
          aria-pressed={tab === 'interface'}
          onClick={() => setTab('interface')}
        >
          {t('interface components')}
        </button>
      </div>
      {tab === 'runtime' ? (
        <div className={CARD_STACK}>
          {!snapshot.extensions.length && (
            <EmptyState
              title={t('no extensions yet')}
              icon={<Blocks size={25} />}
            >
              {t(
                'Put an extension in .circle/extensions/<name>/ in your project, then reload.',
              )}
            </EmptyState>
          )}
          {snapshot.extensions.map((extension) => {
            // A shipped extension's interface half gives its card the mark of what it connects, and an extension that
            // keeps an MCP server entry shows that connection: its state, and its tools among the extension's own
            const paired =
              extension.scope === 'bundled'
                ? registry.plugins.find(
                    (plugin) => plugin.runtimeExtension === extension.name,
                  )
                : undefined;
            const Icon = paired?.mark ?? paired?.icon ?? Blocks;
            const server = paired?.mcpServer
              ? snapshot.mcp.find((row) => row.name === paired.mcpServer)
              : undefined;
            const chip = paired?.mcpServer ? connectionChip(server) : undefined;
            const tools = [
              ...extension.tools,
              ...(server?.tools.map((tool) => tool.name) ?? []),
            ];
            return (
              <article
                className={`${cardClass()} extension-card`}
                key={extension.id}
              >
                <div className={`${CARD_PARTS.head} extension-card-head`}>
                  <span className={`${CARD_PARTS.mark} extension-icon`}>
                    <Icon size={21} aria-hidden="true" />
                  </span>
                  <div className={CARD_PARTS.titles}>
                    <h2 className={CARD_PARTS.title}>{extension.name}</h2>
                    <p className={CARD_PARTS.meta}>
                      {scopeLabel(extension.scope)} · {extension.version}
                    </p>
                  </div>
                  {chip && (
                    <span role="status">
                      <Badge tone={chip.tone}>{chip.text}</Badge>
                    </span>
                  )}
                  <Switch
                    label={t('enable {name}', {
                      name: extension.name,
                    })}
                    checked={checkedExtension(
                      extension.name,
                      extension.enabled,
                    )}
                    onChange={(value) =>
                      void setExtension(extension.name, value)
                    }
                  />
                </div>
                <div className={`${CARD_PARTS.body} ${CARD_PARTS.stack}`}>
                  {registry.plugins.find(
                    (plugin) =>
                      plugin.runtimeExtension === extension.name &&
                      plugin.detail,
                  ) && (
                    <Link
                      to={
                        '/page/extensions?plugin=' +
                        registry.plugins.find(
                          (plugin) =>
                            plugin.runtimeExtension === extension.name &&
                            plugin.detail,
                        )!.id
                      }
                    >
                      {t('plugin details')}
                    </Link>
                  )}
                  {feedback(extension.name)}
                  {extension.error && !actions[extension.name] && (
                    <div role="alert">
                      <p>{extensionErrorText(extension.error)}</p>
                      <TechDetails
                        className="context-source"
                        summary={t('technical details')}
                      >
                        <pre className={TECH_PRE}>{extension.error}</pre>
                      </TechDetails>
                    </div>
                  )}
                  <div className={`${BASE.meta} extension-contributions`}>
                    <span>{tn(tools.length, '{n} tool', '{n} tools')}</span>
                    <span>
                      {tn(
                        extension.commands.length,
                        '{n} command',
                        '{n} commands',
                      )}
                    </span>
                    <span>
                      {tn(
                        extension.events.length,
                        '{n} event handler',
                        '{n} event handlers',
                      )}
                    </span>
                  </div>
                  <TechDetails summary={t('contributions')}>
                    <DataBlock
                      title={t('registered items')}
                      value={{
                        tools,
                        commands: extension.commands,
                        events: extension.events,
                      }}
                    />
                  </TechDetails>
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        <div className={CARD_STACK}>
          {registry.plugins.map((plugin) => {
            const Icon = plugin.mark ?? plugin.icon;
            return (
              <article
                className={`${cardClass()} extension-card`}
                key={plugin.id}
              >
                <div className={`${CARD_PARTS.head} extension-card-head`}>
                  <span className={`${CARD_PARTS.mark} extension-icon`}>
                    <Icon size={21} aria-hidden="true" />
                  </span>
                  <div className={CARD_PARTS.titles}>
                    <h2 className={CARD_PARTS.title}>{plugin.title}</h2>
                    <p className={CARD_PARTS.meta}>{plugin.description}</p>
                  </div>
                  <Switch
                    label={t('enable {name} interface', {
                      name: plugin.title,
                    })}
                    checked={
                      plugin.runtimeExtension
                        ? checkedExtension(
                            plugin.runtimeExtension,
                            enabled.includes(plugin.id),
                          )
                        : enabled.includes(plugin.id)
                    }
                    onChange={(value) => {
                      if (!plugin.runtimeExtension)
                        return toggle(plugin.id, value);
                      // The interface's own page comes and goes with this switch; the
                      // runtime extension follows through its usual save and reload, and
                      // stays on while another of its pages is still on.
                      let extension = value;
                      runtime.change((state) => {
                        const after = pairedSwitch(
                          registry,
                          state.uiPlugins,
                          plugin.id,
                          value,
                        );
                        state.uiPlugins = after.chosen;
                        extension = after.extension;
                      });
                      if (value || !extension)
                        void setExtension(plugin.runtimeExtension, value);
                    }}
                  />
                </div>
                <div className={`${CARD_PARTS.body} ${CARD_PARTS.stack}`}>
                  {plugin.detail && (
                    <Link to={'/page/extensions?plugin=' + plugin.id}>
                      {t('plugin details')}
                    </Link>
                  )}
                  {plugin.runtimeExtension && feedback(plugin.runtimeExtension)}
                  <p className={`${BASE.meta} panel-note`}>
                    {plugin.runtimeExtension
                      ? t('paired with runtime extension {name} · {version}', {
                          name: plugin.runtimeExtension,
                          version: plugin.version,
                        }) +
                        (pairing(plugin, snapshot.extensions).reason
                          ? ' · ' + pairing(plugin, snapshot.extensions).reason
                          : '')
                      : t('bundled first-party component · {version}', {
                          version: plugin.version,
                        })}
                  </p>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </Page>
  );
}
// What a tool does to the machine, as the core sorts tools.
const TOOL_KIND: Record<string, () => string> = {
  read: () => t('reads only'),
  write: () => t('changes files'),
  execute: () => t('runs commands'),
  unknown: () => t('may change things'),
  terminal: () => t('device terminal'),
};
export function ToolsPage() {
  const [query, setQuery] = useState('');
  const { runtime, snapshot } = useRuntime();
  return (
    <Page
      title={t('tools')}
      description={t(
        "Circle's built-in tools, with inputs and results shown in the conversation.",
      )}
    >
      <SearchInput
        value={query}
        onChange={setQuery}
        label={t('search tools')}
      />
      <div className={`${accordionClass({ sm: true })} tool-catalog`}>
        {(runtime.mode === 'live' ? (snapshot.tools ?? []) : BUILTIN_TOOL_INFO)
          .filter((tool) =>
            (tool.name + ' ' + tool.description).includes(query),
          )
          .map((tool) => {
            // One line for each tool: Circle's own words for a built-in one, else the
            // first sentence of what the model is told; the full text folds open.
            const known = BUILTIN_TOOL_INFO.find(
              (item) => item.name === tool.name,
            );
            // The descriptions come from Markdown tables; their bold marks are not text.
            const line = (
              known?.description ?? tool.description.split(/(?<=\.)\s|\n/)[0]!
            ).replaceAll('**', '');
            return (
              <details
                className={`${ACCORDION_PARTS.item} tool-definition`}
                key={tool.name}
              >
                <summary>
                  <ChevronRight
                    size={14}
                    className={ACCORDION_PARTS.chev}
                    aria-hidden="true"
                  />
                  <code className={ACCORDION_PARTS.title}>{tool.name}</code>
                  <span className={BASE.meta}>{line}</span>
                  <span className={ACCORDION_PARTS.meta}>
                    <Badge>{TOOL_KIND[tool.kind]?.() ?? tool.kind}</Badge>
                  </span>
                </summary>
                <div className={ACCORDION_PARTS.body}>
                  <p>{(known?.detail ?? tool.detail).replaceAll('**', '')}</p>
                  {runtime.mode === 'live' && (
                    <pre className={`${TECH_PRE} tool-prompt`}>
                      {tool.description}
                    </pre>
                  )}
                </div>
              </details>
            );
          })}
      </div>
    </Page>
  );
}
export function ApprovalsPage() {
  const { snapshot, runtime, perform } = useRuntime();
  const session = currentSession(snapshot);
  const rules = snapshot.approvalRules.filter(
    (rule) => rule.sessionId === session.id,
  );
  return (
    <Page
      title={t('approvals')}
      description={t('Allow rules belong to the current session.')}
    >
      <div
        className={`${segClass()} segmented`}
        role="group"
        aria-label={t('approval mode')}
      >
        {MODES.map((mode) => (
          <button
            key={mode}
            aria-pressed={sessionMode(session) === mode}
            onClick={() =>
              perform(() =>
                runtime.change((state) => {
                  currentSession(state).mode = mode;
                }),
              )
            }
          >
            {MODE_TEXT[mode].label()}
          </button>
        ))}
      </div>
      <p className={`${BASE.meta} panel-note`}>
        {MODE_TEXT[sessionMode(session)].detail()}
      </p>
      {rules.length ? (
        <ul className={`${listClass({ lined: true })} records`}>
          {rules.map((rule) => (
            <li className={`${rowClass()} record-row`} key={rule.id}>
              <span className={ROW_PARTS.lead}>
                <ShieldCheck size={16} />
              </span>
              <div className={`${ROW_PARTS.body} record-main`}>
                <span className={ROW_PARTS.title}>{rule.description}</span>
                <div className={ROW_PARTS.meta}>
                  <span>
                    {rule.kind} · {t('this session')}
                  </span>
                </div>
              </div>
              <div className={ROW_PARTS.side}>
                <span className={`${ROW_PARTS.actions} ${ROW_PARTS.shown}`}>
                  <Button
                    onClick={() =>
                      perform(() => {
                        runtime.change((state) => {
                          state.approvalRules = state.approvalRules.filter(
                            (item) => item.id !== rule.id,
                          );
                        });
                        runtime.request('revoke-approval', { ruleId: rule.id });
                      })
                    }
                  >
                    {t('revoke')}
                  </Button>
                </span>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState
          title={t('no session rules')}
          icon={<ShieldCheck size={25} />}
        />
      )}
      <section
        className={`${SECTION} settings-block${rules.length ? '' : ' first'}`}
      >
        <h2 className={SECTION_PARTS.title}>{t('recent decisions')}</h2>
        {!snapshot.interactions.some(
          (item) => item.sessionId === session.id && item.status === 'recorded',
        ) && (
          <p className={BASE.meta}>{t('no decisions in this session yet')}</p>
        )}
        {snapshot.interactions.some(
          (item) => item.sessionId === session.id && item.status === 'recorded',
        ) && (
          <div className={SECTION_PARTS.items}>
            {snapshot.interactions
              .filter(
                (item) =>
                  item.sessionId === session.id && item.status === 'recorded',
              )
              .map((item) => (
                <div
                  className={`${SECTION_PARTS.item} decision-row`}
                  key={item.id}
                >
                  <div className={SECTION_PARTS.itemHead}>
                    <span className={SECTION_PARTS.itemTitle}>
                      {recordedTitle(item)}
                    </span>
                    <span className={SECTION_PARTS.itemMeta}>
                      {recordedDecision(item.decision, item.kind)}
                    </span>
                  </div>
                </div>
              ))}
          </div>
        )}
        {runtime.mode !== 'live' && (
          <p className={`${BASE.meta} panel-note`}>
            Preview decisions do not grant permissions to a running agent.
          </p>
        )}
      </section>
    </Page>
  );
}
export function HelpPage({
  onDialog,
  onClose,
}: {
  onDialog: Props['onDialog'];
  /** Closes the settings dialog this page is shown in. */
  onClose: () => void;
}) {
  const { runtime, act } = useRuntime();
  const [query, setQuery] = useState('');
  return (
    <Page
      title={t('commands & help')}
      description={t('Type a command in the message box, starting with /.')}
      action={
        <Button onClick={() => onDialog('hotkeys')}>
          {t('keyboard shortcuts')}
        </Button>
      }
    >
      <SearchInput
        value={query}
        onChange={setQuery}
        label={t('search built-in commands')}
      />
      <div className={`${listClass({ lined: true })} command-table`}>
        {BUILTIN_SLASH.filter((command) =>
          (
            command.name +
            ' ' +
            slashText(command.name, command.description) +
            ' ' +
            command.description +
            ' ' +
            (command.aliases?.join(' ') ?? '')
          )
            .toLowerCase()
            .includes(query.toLowerCase()),
        ).map((command) => (
          <button
            key={command.name}
            type="button"
            className={rowClass()}
            onClick={() => {
              // A command that opens another group of settings stays here; any other
              // runs in view of the conversation it acts on, not behind this dialog.
              const opens = COMMAND_UI[command.name];
              if (!opens || !settingsSectionOf('/page/' + opens)) onClose();
              act(() => runtime.command(command.name));
            }}
          >
            <span className={ROW_PARTS.body}>
              <code className={ROW_PARTS.title}>/{command.name}</code>
              <span className={ROW_PARTS.meta}>
                <span>{slashText(command.name, command.description)}</span>
                {!!command.aliases?.length && (
                  <span>
                    {command.aliases.map((alias) => '/' + alias).join(' ')}
                  </span>
                )}
              </span>
            </span>
            <span className={ROW_PARTS.side}>
              <ChevronRight size={13} className={BASE.icon} aria-hidden />
            </span>
          </button>
        ))}
      </div>
      <div className={`${BASE.actions} help-links`}>
        <a
          className={linkClass({ standalone: true, out: true, size: 'sm' })}
          href="https://github.com/circle-platforms/circle/tree/main/docs"
          target="_blank"
          rel="noreferrer"
        >
          {t('Circle documentation')}
          <ArrowUpRight size={12} className={BASE.icon} aria-hidden />
        </a>
        {runtime.mode !== 'live' && (
          <span className={BASE.meta}>
            UI controls are local; no runtime effects are implied.
          </span>
        )}
      </div>
    </Page>
  );
}
