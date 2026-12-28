import { SECTION_PARTS, SETTING_PARTS } from 'circle-design/components/section';
import { BASE } from 'circle-design/base';
import { useId, useState } from 'react';
import {
  setTerminalAccessibility,
  useTerminalAccessibilitySwitch,
} from '../terminal-accessibility';
import { desktopHost, setDefaultWorkspace, setTaskFolder } from '../host';
import { KeybindingsEditor } from './KeybindingsEditor';
import { TaskLimitsSettings } from './TaskLimitsSettings';
import { WorkflowAgentsSettings } from './WorkflowAgentsSettings';
import { WorkspaceTrustSettings } from './WorkspaceTrustSettings';
import { ProtectedFilesSettings } from './ProtectedFilesSettings';
import { VariablesSettings } from './VariablesSettings';
import { NetworkStatus } from './NetworkStatus';
import { UpdateControl } from './Update';
import { VERSION } from '../../../../src/version';
import { useRuntime } from '../app/context';
import { taskWorkspaceIds } from '../model/session-management';
import {
  Page,
  Button,
  Choice,
  CHOICE,
  Facts,
  Switch,
  FIELD_BLOCK,
  SECTION,
  SETTING,
} from '../components/common';
import { CODE_FONTS, codeFonts, TEXT_SIZES, textSizes } from '../theme';
import { LANGUAGES, languageChoice, setLanguage, t } from '../i18n';
import type { CodeFont, DialogId, TextSize } from '../model/types';

type Settings = ReturnType<typeof useRuntime>['snapshot']['settings'];

/** Applies a change to the settings as it is made; there is nothing to save afterwards. */
function useSave() {
  const { runtime, perform } = useRuntime();
  return (update: (draft: Settings) => void) =>
    perform(() => runtime.change((state) => update(state.settings)));
}

const TEXT_SIZE_LABELS: Record<TextSize, () => string> = {
  small: () => t('small'),
  default: () => t('default'),
  large: () => t('large'),
  larger: () => t('larger'),
};
const THEME_LABELS: Record<'auto' | 'light' | 'dark', () => string> = {
  auto: () => t('auto'),
  light: () => t('light'),
  dark: () => t('dark'),
};
const SETTINGS_THEMES = ['auto', 'light', 'dark'] as const;

export function AppearanceSection() {
  const accessibility = useTerminalAccessibilitySwitch();
  const codeFontId = useId();
  const { snapshot } = useRuntime();
  const settings = snapshot.settings;
  const save = useSave();
  return (
    <Page
      title={t('appearance')}
      description={t(
        'Theme, text size, code font and language for this window.',
      )}
    >
      <Choice
        label={t('theme')}
        value={settings.theme}
        options={SETTINGS_THEMES.map(
          (theme) => [theme, THEME_LABELS[theme]()] as const,
        )}
        onChange={(theme) =>
          save((value) => {
            value.theme = theme;
          })
        }
      />
      <Choice
        label={t('text size')}
        value={settings.textSize}
        options={textSizes.map(
          (size) =>
            [
              size,
              TEXT_SIZE_LABELS[size](),
              TEXT_SIZES[size][0] + 'px',
            ] as const,
        )}
        onChange={(size) =>
          save((value) => {
            value.textSize = size;
          })
        }
      />
      <div className={SETTING}>
        <span className={SETTING_PARTS.text}>
          <label htmlFor={codeFontId}>{t('code font')}</label>
          <small className={SETTING_PARTS.hint}>
            {t('code, terminals, diffs and the editor')}
          </small>
        </span>
        <select
          id={codeFontId}
          className={CHOICE}
          value={settings.codeFont}
          onChange={(event) =>
            save((value) => {
              value.codeFont = event.target.value as CodeFont;
            })
          }
        >
          {codeFonts.map((font) => (
            <option key={font} value={font}>
              {CODE_FONTS[font] ?? t('system')}
            </option>
          ))}
        </select>
      </div>
      <Choice
        label={t('language')}
        value={languageChoice()}
        options={LANGUAGES.map(
          (language) =>
            [
              language,
              language === 'system'
                ? t('follow system')
                : language === 'zh-CN'
                  ? '简体中文'
                  : 'English',
            ] as const,
        )}
        onChange={(language) => setLanguage(language, localStorage)}
      />
      <div className={SETTING}>
        <Switch
          label={t('accessibility support')}
          checked={accessibility}
          onChange={(checked) =>
            setTerminalAccessibility(checked ? 'always' : 'never')
          }
        />
      </div>
    </Page>
  );
}

export function BehaviorSection() {
  const { snapshot } = useRuntime();
  const settings = snapshot.settings;
  const save = useSave();
  return (
    <Page
      title={t('sessions')}
      description={t('How a session starts, and what a double Esc does.')}
    >
      <Choice
        label={t('double Esc')}
        value={settings.doubleEscape}
        options={
          [
            ['tree', t('open the session tree')],
            ['fork', t('fork the session')],
            ['none', t('nothing')],
          ] as const
        }
        onChange={(value) =>
          save((draft) => {
            draft.doubleEscape = value;
          })
        }
      />
      <div className={SETTING}>
        <Switch
          label={t('hide thinking in new sessions')}
          checked={settings.hideThinking}
          onChange={(checked) =>
            save((value) => {
              value.hideThinking = checked;
            })
          }
        />
      </div>
    </Page>
  );
}

export function ShortcutsSection({
  onDialog,
}: {
  onDialog: (dialog: DialogId) => void;
}) {
  return (
    <Page
      title={t('shortcuts')}
      description={t('Keys for the window and for the message box.')}
      action={
        <Button onClick={() => onDialog('hotkeys')}>
          {t('view shortcuts')}
        </Button>
      }
    >
      <KeybindingsEditor />
    </Page>
  );
}

export function AboutSection() {
  const { snapshot, runtime, notify } = useRuntime();
  const settings = snapshot.settings;
  const save = useSave();
  return (
    <Page
      title={t('about & updates')}
      description={t('The version, and whether Circle looks for a newer one.')}
    >
      <Facts
        values={{
          // The runtime's own, which names the commit it was built from
          [t('version')]: snapshot.runtime?.coreVersion ?? VERSION,
          [t('runtime')]: snapshot.runtime?.connected
            ? t('connected')
            : t('not connected'),
          [t('host')]: desktopHost()
            ? t('desktop application')
            : t('browser layout preview'),
          [t('data')]:
            runtime.mode === 'live'
              ? t('Circle desktop data folder')
              : t('this browser only'),
        }}
      />
      <div className={SETTING}>
        <Switch
          label={t('check for updates')}
          checked={settings.updateCheck}
          onChange={(checked) =>
            save((value) => {
              value.updateCheck = checked;
            })
          }
        />
      </div>
      {desktopHost() ? (
        <UpdateControl />
      ) : (
        <Button
          onClick={() => {
            runtime.request('check-update');
            notify(t('update check requires the desktop application'));
          }}
        >
          {t('check now')}
        </Button>
      )}
    </Page>
  );
}

export function HooksSection() {
  const { snapshot } = useRuntime();
  const settings = snapshot.settings;
  const save = useSave();
  return (
    <Page
      title={t('hooks')}
      description={t(
        'Hooks run shell commands you configured. A deny overrides every approval mode, including auto.',
      )}
    >
      <p className={`${BASE.meta} panel-note`}>
        {t(
          'Hooks are written under hooks in settings.json, in a pack, or in a skill. A skill hook runs after that skill is loaded in this session.',
        )}
      </p>
      <div className={SETTING}>
        <Switch
          label={t('show hook allowed notices')}
          checked={settings.showHookAllow === true}
          onChange={(checked) =>
            save((value) => {
              value.showHookAllow = checked;
            })
          }
        />
      </div>
      {settings.hooksDisabled && (
        <p className={`${BASE.meta} panel-note`}>
          {t('Hooks are off: disableAllHooks is set.')}
        </p>
      )}
      {settings.hooksUntrusted && (
        <p className={`${BASE.meta} panel-note`}>
          {t('Project hooks are not running until this folder is trusted.')}
        </p>
      )}
      {(settings.hooks ?? []).length === 0 ? (
        <p className={`${BASE.meta} panel-note`}>{t('no hooks')}</p>
      ) : (
        settings.hooks!.map((hook) => (
          <div
            className={SETTING}
            key={`${hook.source}:${hook.event}:${hook.matcher}:${hook.name}:${hook.command}`}
          >
            <span className={SETTING_PARTS.text}>
              {hook.name}
              <small className={SETTING_PARTS.hint}>
                {hook.source === 'user'
                  ? t('user')
                  : hook.source === 'project'
                    ? t('project')
                    : hook.source === 'local'
                      ? t('project, local')
                      : hook.source === 'pack'
                        ? `${t('pack')}${hook.pack ? ` ${hook.pack}` : ''}`
                        : `${t('skill')}${hook.skill ? ` ${hook.skill}` : ''}`}
                {' · '}
                {hook.event}
                {hook.matcher ? ` · ${hook.matcher}` : ''}
                {hook.condition ? ` · ${hook.condition}` : ''}
                {hook.screenshot ? ` · ${t('with screenshot')}` : ''}
                {hook.blocksOnFailure ? ` · ${t('blocks on failure')}` : ''}
                {hook.active === false ? ` · ${t('waits for the skill')}` : ''}
              </small>
            </span>
            <code>{hook.command}</code>
          </div>
        ))
      )}
    </Page>
  );
}

export function WorkspaceSection({
  onDialog,
}: {
  onDialog: (dialog: DialogId, selection?: string) => void;
}) {
  const { snapshot, runtime, perform, notify } = useRuntime();
  const taskFolders = taskWorkspaceIds(snapshot.sessions, snapshot.agents);
  const settings = snapshot.settings;
  return (
    <Page
      title={t('workspace')}
      description={t('The folder Circle starts in, and the folders it trusts.')}
    >
      <section className={`${SECTION} settings-block`}>
        <h2 className={SECTION_PARTS.title}>{t('default workspace')}</h2>
        <div className={SETTING}>
          <span className={SETTING_PARTS.text}>
            {t('folder')}
            <small className={SETTING_PARTS.hint}>
              {settings.workspaceFolder}
            </small>
          </span>
          {runtime.mode === 'live' && (
            <Button
              onClick={() =>
                perform(async () => {
                  if (await setDefaultWorkspace(runtime))
                    notify(t('default workspace changed'));
                })
              }
            >
              {t('change…')}
            </Button>
          )}
        </div>
        <p className={`${BASE.meta} panel-note`}>
          {t(
            'changing the folder does not move your files; the new folder still needs trust',
          )}
        </p>
        {settings.oldWorkspaceFolder && (
          <p className={`${BASE.meta} panel-note`}>
            {t(
              'the old default folder {path} keeps its sessions until you delete it by hand',
              { path: settings.oldWorkspaceFolder },
            )}
          </p>
        )}
      </section>
      {!!settings.taskFolder && (
        <section className={`${SECTION} settings-block`}>
          <h2 className={SECTION_PARTS.title}>{t('tasks with no project')}</h2>
          <div className={SETTING}>
            <span className={SETTING_PARTS.text}>
              {t('folder')}
              <small className={SETTING_PARTS.hint}>
                {settings.taskFolder}
              </small>
            </span>
            {runtime.mode === 'live' && (
              <Button
                onClick={() =>
                  perform(async () => {
                    if (await setTaskFolder(runtime))
                      notify(t('task folder changed'));
                  })
                }
              >
                {t('change…')}
              </Button>
            )}
          </div>
          <p className={`${BASE.meta} panel-note`}>
            {t(
              'a task you start outside a project gets a folder of its own here, and is listed apart from your projects',
            )}
          </p>
        </section>
      )}
      <WorkspaceTrustSettings
        hidden={taskFolders}
        onReview={(id) => onDialog('trust', id)}
      />
      {runtime.mode === 'live' && desktopHost() && snapshot.activeSessionId && (
        <TaskLimitsSettings sessionId={snapshot.activeSessionId} />
      )}
      <WorkflowAgentsSettings />
    </Page>
  );
}

export function GitSection() {
  const { snapshot } = useRuntime();
  const save = useSave();
  return (
    <Page
      title={t('git')}
      description={t(
        'Whether the commits and pull requests Circle makes credit Circle.',
      )}
    >
      <div className={SETTING}>
        <Switch
          label={t('credit Circle in commits and pull requests')}
          checked={snapshot.settings.attribution}
          onChange={(checked) =>
            save((value) => {
              value.attribution = checked;
            })
          }
        />
      </div>
      <p className={`${BASE.meta} panel-note`}>
        {t(
          'When enabled in a Git repository, Circle asks the model to credit Circle in commits and pull requests. The commit author follows your attribution settings.',
        )}
      </p>
    </Page>
  );
}

export function FilesSection({
  onDialog,
}: {
  onDialog: (dialog: DialogId) => void;
}) {
  return (
    <Page
      title={t('file access')}
      description={t(
        'Files a session may read outside a project, and name-based protections for sensitive files.',
      )}
    >
      <section className={`${SECTION} settings-block`}>
        <h2 className={SECTION_PARTS.title}>{t('external file access')}</h2>
        <p className={`${BASE.meta} panel-note`}>
          {t(
            'Exact-file permissions belong to the current session, not global preferences.',
          )}
        </p>
        <Button onClick={() => onDialog('external-files')}>
          {t('manage external file access')}
        </Button>
      </section>
      <ProtectedFilesSettings />
    </Page>
  );
}

export function VariablesSection() {
  return (
    <Page
      title={t('variables & secrets')}
      description={t('Values you name once and use in a tool call as %NAME%.')}
    >
      <VariablesSettings />
    </Page>
  );
}

export function NetworkSection() {
  return (
    <Page
      title={t('network')}
      description={t('How Circle trusts a server before it sends anything.')}
    >
      <NetworkStatus />
    </Page>
  );
}

/** The frontend preview only: a launch draft that starts nothing. */
export function LaunchSection() {
  const { runtime, notify } = useRuntime();
  const [launch, setLaunch] = useState('--mode rpc --no-tools');
  return (
    <Page title={t('launch options')}>
      <textarea
        aria-label={t('launch arguments')}
        className={`${FIELD_BLOCK} short`}
        value={launch}
        onChange={(event) => setLaunch(event.target.value)}
      />
      <Button
        onClick={() => {
          runtime.request('launch-options', { arguments: launch });
          notify(t('launch draft saved; no process started'));
        }}
      >
        {t('save launch draft')}
      </Button>
    </Page>
  );
}
