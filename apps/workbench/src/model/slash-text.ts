import { t } from '../i18n/index.ts';

// What each built-in slash command does, in the interface language. The core writes them
// in English (src/tui/slash_commands.ts); a command not listed shows the core's words.
const SLASH_TEXT: Record<string, () => string> = {
  help: () => t('List slash commands'),
  hotkeys: () => t('Show keyboard shortcuts'),
  login: () => t('Sign in or change the endpoint, key and model'),
  logout: () => t('Clear saved credentials'),
  init: () => t('Analyze repo and write AGENTS.md'),
  trust: () => t('Trust this workspace'),
  settings: () => t('Show current settings'),
  themes: () => t('Show or set the theme: /themes [auto|dark|light]'),
  mcp: () => t('List / reload MCP servers and tools'),
  bot: () => t('Open your personal Hub bot'),
  knowledge: () => t('Local knowledge and sync'),
  extensions: () => t('List extensions: /extensions [reload]'),
  approvals: () => t('Session approvals: /approvals [revoke N]'),
  bridge: () => t('Editor bridge on localhost: /bridge [start|stop|token]'),
  memory: () => t('What Circle remembers: /memory [add <note>|remove N]'),
  hooks: () => t('List hooks: name, source, event, command and trust'),
  terminals: () =>
    t('Device terminals: open a console, connect a profile, cut one'),
  queue: () => t('Manage queued messages'),
  goal: () => t('Work toward a completion condition'),
  loop: () => t('Repeat a prompt in this session'),
  jobs: () => t('Background jobs: open one, or stop it'),
  workflows: () => t('Workflow runs: their phases and agents, or stop one'),
  new: () => t('Start a new session'),
  resume: () => t('Choose a session to open: /resume [n|id]'),
  continue: () => t('Resume the previous session'),
  cd: () => t('Move this session to another folder'),
  name: () => t('Set session display name: /name <title>'),
  session: () => t('Show the session: id, title, messages, tokens'),
  models: () => t('Choose a model: /models [name]'),
  usage: () => t('Show how much of the plan is used'),
  compact: () => t('Summarize context to free the window'),
  plan: () => t('Toggle read-only (plan) mode: /plan [on|off]'),
  skill: () =>
    t('List or load a skill: /skill [name] [args] or /skill:name [args]'),
  tree: () => t('Go back to an earlier point of the session: /tree [words]'),
  fork: () => t('New session from before one of your messages: /fork [words]'),
  clone: () => t('Clone the active branch into a new session'),
  undo: () => t('Undo the last turn on screen'),
  agents: () => t('List the subagents task can use: /agents [name]'),
  redo: () => t('Restore after /undo'),
  rewind: () => t('Put back the files one turn changed: /rewind'),
  thinking: () => t('Hide or show thinking; /thinking <level> sets the depth'),
  effort: () =>
    t('Choose the thinking depth: /effort [minimal|low|medium|high|xhigh|max]'),
  details: () => t('Toggle tool-detail verbosity in footer'),
  copy: () => t('Copy last assistant message to clipboard'),
  export: () =>
    t('Write the conversation to a file: /export [html|jsonl|path]'),
  import: () =>
    t('Start a session from an export: /import <file.jsonl|file.md>'),
  share: () => t('Write a shareable Markdown copy under ~/.circle/shares/'),
  unshare: () => t('Delete the active local share file'),
  editor: () => t('Compose next message in $EDITOR / $VISUAL'),
  reload: () => t('Reload settings.json and rebuild the model'),
  yolo: () => t('Toggle auto mode: approve every tool call without asking'),
  mode: () => t('Next approval mode, or /mode manual|accept-edits|plan|auto'),
  exit: () => t('Quit Circle'),
  variables: () => t('Named values Circle fills in: /variables [NAME=value]'),
  secrets: () => t('Named values Circle fills in unseen: /secrets [NAME]'),
};
export function slashText(name: string, english: string): string {
  return Object.hasOwn(SLASH_TEXT, name) ? SLASH_TEXT[name]() : english;
}
