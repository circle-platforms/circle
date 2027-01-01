import { CARD_PARTS, cardClass } from 'circle-design/components/card';
import { modelClass } from 'circle-design/components/model-picker';
import {
  WB_PARTS,
  wbComposeClass,
} from 'circle-design/components/workbench-shell';
import {
  COMPOSER_PARTS,
  composerClass,
} from 'circle-design/components/composer';
import { SLASH_PARTS, slashClass } from 'circle-design/components/slash-menu';
import {
  menuClass,
  menuItemClass,
  MENU_PARTS,
} from 'circle-design/components/dropdown-menu';
import { BASE } from 'circle-design/base';
import { RemoteBotLink } from './RemoteBotChat';
import { WaitingSessions } from './WaitingSessions';
import { taskWorkspaceIds } from '../model/session-management';
import { workspaceHint } from '../model/workspace-label';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Check,
  ChevronDown,
  Folder,
  Plus,
  Search,
  X,
  ArrowUp,
} from 'lucide-react';
import { DropdownMenu } from 'radix-ui';
import { desktopHost, folderOpenMessage, openNativeWorkspace } from '../host';
import { useRuntime } from '../app/context';
import type {
  Attachment,
  DialogId,
  Effort,
  Session,
  SessionMode,
} from '../model/types';
import { currentSession, modelEfforts, sessionMode } from '../model/state';
import {
  claimComposerFocus,
  composerFocusPending,
  sealComposerFocus,
  takeComposerText,
} from '../model/composer-focus';
import { t, useLocale } from '../i18n';
import { Button, FileChip, IconButton } from '../components/common';
import type { WhatsNewNotice } from '../../../../src/whats_new';
import { closeMenu, EffortMenu, ModeMenu, ModelMenu } from './Composer';
import {
  CommandFailureCard,
  RuntimeWaitRow,
} from '../components/CommandFailure';
import { commandCompletions, ownsHomeSubmission } from './composer-interaction';
import { folderProblemText } from '../model/folder-problem';
import { ProductMark } from '../components/marks';
import {
  HomeWorktreeMenus,
  WorktreeCheckbox,
  useHomeBranches,
} from './HomeWorktrees';
import {
  forgetHomeComposer,
  homeComposerMemory,
  homeProjectRequest,
  homeProjects,
  openHome,
  rememberHomeComposer,
  selectedHomeProject,
  type HomeWorktree,
} from './home-selection';

// The menu's own list, which the library draws and owns; MENU_PARTS has no name for it yet.
const MENU_LIST = 'ch-menu-list';

export function Home({
  requestedId,
  onDialog,
  onStarted,
  onSession,
  onAttach,
}: {
  /** `null` keeps the current project. `''` is working without a project. */
  requestedId: string | null;
  onDialog: (dialog: DialogId, selection?: string) => void;
  onStarted: (sessionId: string) => void;
  onSession: (sessionId: string) => void;
  onAttach: (accept: (attachment: Attachment) => void) => void;
}) {
  const { snapshot, runtime, perform, notify, act } = useRuntime();
  // The conversation this page's first message starts, and where a command that
  // never answered leaves its card.
  const homeSession = currentSession(snapshot);
  const navigate = useNavigate();
  const location = useLocation();
  const message = useRef<HTMLTextAreaElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const active =
    snapshot.sessions.find((item) => item.id === snapshot.activeSessionId) ??
    snapshot.sessions[0];
  const remembered = useRef(homeComposerMemory());
  const released = useRef(false);
  const baseline = useRef({
    model: active?.model || snapshot.settings.defaultModel,
    effort: (active?.effort ||
      snapshot.settings.defaultEffort ||
      'default') as Effort,
    mode: (active ? sessionMode(active) : 'manual') as SessionMode,
    requestedId,
  });
  const [draft, setDraft] = useState(remembered.current?.text ?? '');
  const [attachments, setAttachments] = useState<Attachment[]>(
    remembered.current?.attachments ?? [],
  );
  const [query, setQuery] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submission = useRef(false);
  const [completionIndex, setCompletionIndex] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const completions = commandCompletions(draft, snapshot);
  useEffect(() => {
    setCompletionIndex(0);
    setDismissed(false);
  }, [draft]);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [chosenModel, setModelId] = useState(
    () =>
      remembered.current?.model ||
      active?.model ||
      snapshot.settings.defaultModel,
  );
  const model = snapshot.models.some((item) => item.id === chosenModel)
    ? chosenModel
    : snapshot.models.some((item) => item.id === active?.model)
      ? active!.model
      : snapshot.settings.defaultModel;
  const [chosenEffort, setEffort] = useState<Effort>(
    () =>
      remembered.current?.effort ||
      active?.effort ||
      snapshot.settings.defaultEffort ||
      'default',
  );
  const levels = modelEfforts(snapshot.models, model);
  const effort = levels.includes(chosenEffort) ? chosenEffort : 'default';
  const [mode, setMode] = useState<SessionMode>(
    () => remembered.current?.mode || (active ? sessionMode(active) : 'manual'),
  );
  const controls: Session = {
    ...(active ?? {
      id: 'home',
      title: 'new session',
      workspaceId: '',
      model,
      effort,
      draft: '',
      messages: [],
      leafId: null,
      hiddenIds: [],
      undoStack: [],
      attachments: [],
      queue: [],
      state: 'idle' as const,
      readOnly: false,
      auto: false,
    }),
    model,
    effort,
    mode,
    readOnly: mode === 'plan',
    auto: mode === 'auto',
  };
  const here = `${location.pathname}${location.search}`;
  const go = (id?: string | null) => openHome(navigate, here, id);
  const focusToken = (location.state as { focusComposer?: number } | null)
    ?.focusComposer;
  useEffect(() => {
    if (focusToken === undefined) return;
    const timer = window.setTimeout(() => message.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [focusToken]);
  // New session took the keyboard before this view existed. Keys typed during
  // the switch were held; they go after the kept draft, with the caret there.
  useLayoutEffect(() => {
    if (!composerFocusPending()) return;
    sealComposerFocus();
    const typed = takeComposerText();
    const field = message.current;
    if (typed) {
      const next = draftRef.current + typed;
      draftRef.current = next;
      setDraft(next);
      if (field) field.value = next;
    }
    if (field) {
      field.focus({ preventScroll: true });
      field.setSelectionRange(field.value.length, field.value.length);
    }
    claimComposerFocus();
  }, [focusToken]);
  useEffect(() => {
    if (!projectsOpen) return;
    const frame = requestAnimationFrame(() => search.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [projectsOpen]);
  const project = selectedHomeProject(
    snapshot.workspaces,
    snapshot.sessions,
    snapshot.activeSessionId,
    homeProjectRequest(requestedId, remembered.current),
  );
  const gitProject =
    runtime.mode === 'live' && project?.trusted && project.branch
      ? project
      : undefined;
  const [worktreeChoice, setWorktreeChoice] = useState(() => ({
    projectId: remembered.current?.projectId,
    target: remembered.current?.worktree,
  }));
  const worktree =
    gitProject && worktreeChoice.projectId === gitProject.id
      ? worktreeChoice.target
      : undefined;
  const selectWorktree = (target?: HomeWorktree) =>
    setWorktreeChoice({ projectId: gitProject?.id, target });
  useEffect(() => {
    setWorktreeChoice((choice) =>
      choice.projectId === gitProject?.id
        ? choice
        : { projectId: gitProject?.id, target: undefined },
    );
  }, [gitProject?.id]);
  const { branches, refreshBranches } = useHomeBranches(gitProject);
  const draftRef = useRef(draft);
  const attachmentsRef = useRef(attachments);
  const pendingSend = useRef(false);
  draftRef.current = draft;
  attachmentsRef.current = attachments;
  const focusComposer = () => message.current?.focus();
  useEffect(() => {
    if (released.current) return;
    const controlsChanged =
      model !== baseline.current.model ||
      effort !== baseline.current.effort ||
      mode !== baseline.current.mode ||
      requestedId !== baseline.current.requestedId ||
      !!worktree;
    if (
      remembered.current === null &&
      draft === '' &&
      attachments.length === 0 &&
      !controlsChanged
    )
      return;
    remembered.current = {
      text: draft,
      attachments,
      model,
      effort,
      mode,
      projectId: project?.id ?? null,
      ...(worktree ? { worktree } : {}),
    };
    rememberHomeComposer(remembered.current);
  }, [
    draft,
    attachments,
    model,
    effort,
    mode,
    project?.id,
    requestedId,
    worktree,
  ]);
  const taskFolders = taskWorkspaceIds(snapshot.sessions, snapshot.agents);
  // Every project, so a name two folders share is told apart the same way
  // whether or not the search has narrowed the list.
  const everyProject = homeProjects(
    snapshot.workspaces.filter((item) => !taskFolders.has(item.id)),
  );
  const projects = everyProject.filter((item) =>
    (item.name + ' ' + item.path)
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const choose = (id: string | null) => {
    setQuery('');
    setProjectsOpen(false);
    go(id);
  };
  const openProject = () =>
    perform(async () => {
      try {
        const id = await openNativeWorkspace(runtime);
        if (id) go(id);
      } catch (error) {
        notify(folderOpenMessage(error));
      }
    });
  const deliverRef = useRef(() => {});
  deliverRef.current = () => {
    const text = draftRef.current.trim();
    if (!text || submission.current) return;
    const files = attachmentsRef.current;
    const submitted = { text: draftRef.current, attachments: files };
    submission.current = true;
    setSubmitting(true);
    perform(async () => {
      try {
        if (project?.folderProblem)
          throw Error(folderProblemText(project.folderProblem, project.path));
        if (project && !project.trusted) {
          pendingSend.current = true;
          const anchor = snapshot.sessions.find(
            (session) =>
              session.workspaceId === project.id &&
              session.lifecycle !== 'deleting',
          );
          if (anchor && runtime.mode === 'live')
            await runtime.selectSession(anchor.id);
          onDialog('trust', project.id);
          return;
        }
        pendingSend.current = false;
        const result = await runtime.beginConversation({
          workspaceId: project?.id ?? null,
          ...(worktree &&
            ('checkout' in worktree
              ? {
                  checkoutId: worktree.checkout.id,
                  expectedTargetBranch: worktree.checkout.branch,
                }
              : { worktreeBase: worktree.base })),
          text,
          model,
          effort,
          mode,
          ...(files.length ? { attachments: files } : {}),
        });
        if ('dialog' in result) {
          pendingSend.current = true;
          onDialog(result.dialog, project?.id);
          return;
        }
        if (
          ownsHomeSubmission(submitted, {
            text: draftRef.current,
            attachments: attachmentsRef.current,
          })
        ) {
          released.current = true;
          remembered.current = null;
          forgetHomeComposer();
          setDraft('');
          setAttachments([]);
        }
        onStarted(result.sessionId);
        if (result.commandResult) act(() => result.commandResult!);
      } finally {
        submission.current = false;
        setSubmitting(false);
      }
    });
  };
  useEffect(() => {
    if (!pendingSend.current) return;
    if (project && !project.trusted) return;
    deliverRef.current();
  }, [project?.id, project?.trusted]);
  const send = () => deliverRef.current();
  const chooseCompletion = (index: number, execute = false) => {
    const item = completions[index];
    if (!item) return;
    const next = item.name + ' ';
    draftRef.current = next;
    setDraft(next);
    setDismissed(true);
    if (execute) send();
    message.current?.focus({ preventScroll: true });
  };
  const sentence = project
    ? t('what should we build in {name}?', { name: project.name })
    : '';
  const nameAt = project ? sentence.indexOf(project.name) : -1;
  return (
    <section className={WB_PARTS.home}>
      <div className={WB_PARTS.welcome}>
        <ProductMark product="circle" size={40} />
        <h2 className={WB_PARTS.greet}>
          {project && nameAt >= 0 ? (
            <>
              {sentence.slice(0, nameAt)}
              <span className={WB_PARTS.greetName}>{project.name}</span>
              {sentence.slice(nameAt + project.name.length)}
            </>
          ) : (
            t('what are we working on?')
          )}
        </h2>
        <RemoteBotLink />
      </div>
      <div className={wbComposeClass({ home: true })}>
        <div
          className={`${composerClass()} composer`}
          data-mode={mode}
          data-sending={submitting || undefined}
        >
          {!dismissed && completions.length > 0 && (
            <div
              className={`${menuClass()} ${slashClass()} completion-list`}
              role="listbox"
              aria-label={t('input completions')}
            >
              {completions.map((item, index) => (
                <button
                  type="button"
                  key={item.name}
                  role="option"
                  aria-selected={index === completionIndex}
                  className={`${menuItemClass()}${index === completionIndex ? ' selected' : ''}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => chooseCompletion(index)}
                >
                  <span className={`${MENU_PARTS.label} ${SLASH_PARTS.cmd}`}>
                    {item.name}
                  </span>
                  <span className={SLASH_PARTS.desc}>{item.description}</span>
                </button>
              ))}
            </div>
          )}
          <textarea
            ref={message}
            className={COMPOSER_PARTS.input}
            autoFocus
            rows={3}
            aria-label={t('message')}
            placeholder={t('ask anything, or describe a change…')}
            value={draft}
            onChange={(event) => {
              const text = event.target.value;
              setDraft(text);
              // A click can leave this page before the effect writes the draft.
              const next = {
                text,
                attachments,
                model,
                effort,
                mode,
                projectId: project?.id ?? null,
                ...(worktree ? { worktree } : {}),
              };
              remembered.current = next;
              rememberHomeComposer(next);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (!dismissed && completions.length) {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault();
                  setCompletionIndex(
                    (index) =>
                      (index +
                        (event.key === 'ArrowDown' ? 1 : -1) +
                        completions.length) %
                      completions.length,
                  );
                  return;
                }
                if (
                  event.key === 'Tab' ||
                  (event.key === 'Enter' && !event.shiftKey)
                ) {
                  event.preventDefault();
                  chooseCompletion(completionIndex, event.key === 'Enter');
                  return;
                }
                if (event.key === 'Escape') {
                  event.preventDefault();
                  setDismissed(true);
                  return;
                }
              }
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                send();
              }
            }}
          />
          {attachments.length > 0 && (
            <div className={`${COMPOSER_PARTS.atts} attachment-strip`}>
              {attachments.map((file) => (
                <FileChip
                  key={file.id}
                  name={file.name}
                  onRemove={() =>
                    setAttachments((current) =>
                      current.filter((item) => item.id !== file.id),
                    )
                  }
                />
              ))}
            </div>
          )}
          <div className={`${COMPOSER_PARTS.keys} composer-send`}>
            <button
              type="button"
              className={`${COMPOSER_PARTS.send} send`}
              aria-label={t('send message')}
              disabled={!draft.trim() || submitting}
              onClick={send}
            >
              <ArrowUp size={16} className={BASE.icon} aria-hidden />
            </button>
          </div>
        </div>
        <div className={`${COMPOSER_PARTS.bar} composer-footbar`}>
          <div>
            <IconButton
              label={t('attach files')}
              onClick={() =>
                onAttach((attachment) =>
                  setAttachments((current) => [...current, attachment]),
                )
              }
            >
              <Plus size={16} />
            </IconButton>
            <ModeMenu
              session={controls}
              onMode={setMode}
              side="bottom"
              onCloseFocus={focusComposer}
            />
            <DropdownMenu.Root
              open={projectsOpen}
              modal={false}
              onOpenChange={(open) => {
                setProjectsOpen(open);
                if (!open) setQuery('');
              }}
            >
              <DropdownMenu.Trigger asChild>
                <button
                  className={`${COMPOSER_PARTS.chip} footbar-button`}
                  aria-label={t('choose a project')}
                  title={project?.path}
                >
                  <Folder size={13} />
                  <span>{project ? project.name : t('no project')}</span>
                  <ChevronDown size={11} />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  className={`${menuClass()} composer-menu project-menu home-menu${gitProject ? ' home-git-project-menu' : ''}`}
                  side="bottom"
                  avoidCollisions={false}
                  collisionPadding={8}
                  align="start"
                  sideOffset={7}
                  onCloseAutoFocus={closeMenu(focusComposer)}
                >
                  <div
                    className={`${MENU_PARTS.search} project-picker-search`}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') return;
                      event.stopPropagation();
                    }}
                  >
                    <Search size={14} className={BASE.icon} aria-hidden />
                    <input
                      ref={search}
                      aria-label={t('search projects')}
                      placeholder={t('search projects')}
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                    />
                  </div>
                  {/* It scrolls under the search row by the product's rule on project-picker-projects */}
                  <div className={`${MENU_LIST} project-picker-projects`}>
                    {query.trim() && projects.length === 0 && (
                      <p
                        className={`${MENU_PARTS.empty} project-picker-empty`}
                        role="status"
                      >
                        {t('no matching projects')}
                      </p>
                    )}
                    {projects.map((item) => {
                      const hint = workspaceHint(item, everyProject);
                      return (
                        <DropdownMenu.Item
                          key={item.id}
                          title={item.path}
                          onSelect={() => choose(item.id)}
                        >
                          <Folder size={14} />
                          <span>
                            {item.name}
                            {hint && (
                              <small
                                className={`${MENU_PARTS.meta} project-hint`}
                              >
                                {hint}
                              </small>
                            )}
                          </span>
                          {item.id === project?.id && <Check size={14} />}
                        </DropdownMenu.Item>
                      );
                    })}
                  </div>
                  <DropdownMenu.Separator />
                  <DropdownMenu.Item
                    disabled={!desktopHost()}
                    onSelect={openProject}
                  >
                    <Plus size={14} />
                    <span>{t('open folder')}</span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item onSelect={() => choose(null)}>
                    <X size={14} />
                    <span>{t('no project')}</span>
                    {!project && <Check size={14} />}
                  </DropdownMenu.Item>
                  {gitProject && (
                    <>
                      <DropdownMenu.Separator />
                      <HomeWorktreeMenus
                        key={gitProject.id}
                        project={gitProject}
                        worktree={worktree}
                        branches={branches}
                        refreshBranches={refreshBranches}
                        onChoose={selectWorktree}
                      />
                    </>
                  )}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
            {gitProject && (
              <WorktreeCheckbox
                worktree={worktree}
                branches={branches}
                disabled={submitting}
                onChoose={selectWorktree}
              />
            )}
          </div>
          <div>
            {runtime.mode === 'live' && !snapshot.runtime?.configured ? (
              <button
                type="button"
                className={`${modelClass({ attention: true })} footbar-button attention`}
                onClick={() => onDialog('connect')}
              >
                {t('connect a model')}
              </button>
            ) : (
              <ModelMenu
                session={controls}
                models={snapshot.models}
                enabled={snapshot.settings.enabledModels}
                onModel={setModelId}
                onManage={() => navigate('/page/models')}
                side="bottom"
                onCloseFocus={focusComposer}
              />
            )}
            <EffortMenu
              levels={levels}
              session={controls}
              onEffort={setEffort}
              side="bottom"
              onCloseFocus={focusComposer}
            />
          </div>
        </div>
      </div>
      {/* The first message of a conversation is asked from here: a runtime that
          holds it, or never answers it, must be said on this page too. (#216) */}
      <RuntimeWaitRow sessionId={homeSession.id} />
      {homeSession.actionFailure && (
        <CommandFailureCard
          sessionId={homeSession.id}
          failure={homeSession.actionFailure}
        />
      )}
      <WaitingSessions onSession={onSession} />
      {snapshot.whatsNew && (
        <WhatsNew
          notice={snapshot.whatsNew}
          onDismiss={() => {
            void runtime.request('dismiss-whats-new');
          }}
        />
      )}
    </section>
  );
}

function WhatsNew({
  notice,
  onDismiss,
}: {
  notice: WhatsNewNotice;
  onDismiss: () => void;
}) {
  const locale = useLocale();
  const openNotes = () => window.open(notice.link, '_blank', 'noopener');
  return (
    <div className="whats-new">
      <div className={`${cardClass()} whats-new-card`}>
        <div className={CARD_PARTS.head}>
          <h3 className={CARD_PARTS.title}>{notice.title[locale]}</h3>
        </div>
        <div className={`${CARD_PARTS.body} ${CARD_PARTS.stack}`}>
          {notice.items.map((item) => (
            <p key={item.en}>{item[locale]}</p>
          ))}
        </div>
        <div className={`${CARD_PARTS.foot} whats-new-actions`}>
          <Button onClick={openNotes}>{notice.linkLabel[locale]}</Button>
          <Button className="primary" onClick={onDismiss}>
            {notice.dismiss[locale]}
          </Button>
        </div>
      </div>
    </div>
  );
}
