import { t } from '../i18n/index.ts';

// Derived from docs/tools.md at Circle 9b53272. Checked by the coverage test.
// Descriptions are getters so they follow the interface language; tool names stay as they are.
// A title, where there is one, is the name a conversation card shows for the call.
export const BUILTIN_TOOL_INFO = [
  {
    name: 'knowledge_search',
    get title() {
      return t('search knowledge');
    },
    get description() {
      return t('Search personal knowledge');
    },
    get detail() {
      return t(
        'Search local knowledge for clues; locked tasks require explicit addresses. No network or sync.',
      );
    },
    kind: 'read',
  },
  {
    name: 'knowledge_read',
    get title() {
      return t('read knowledge');
    },
    get description() {
      return t('Read an immutable knowledge object');
    },
    get detail() {
      return t(
        'Read an object within an explicit local snapshot, with a bounded window and local verification observation.',
      );
    },
    kind: 'read',
  },
  {
    name: 'knowledge_write',
    get title() {
      return t('write knowledge');
    },
    get description() {
      return t('Propose a personal knowledge change');
    },
    get detail() {
      return t(
        'Propose canonical revisions and byte chunks against expected_head. Inventories are generated locally. Every change needs person confirmation, including auto mode.',
      );
    },
    kind: 'write',
  },
  {
    name: 'knowledge_share',
    get title() {
      return t('share to team');
    },
    get description() {
      return t('Share knowledge with a team');
    },
    get detail() {
      return t(
        'Share the current synced, qualified knowledge or memory as an independent team copy. Always requires person confirmation; local-only mode and missing mappings refuse sharing.',
      );
    },
    kind: 'write',
  },
  {
    name: 'memory_write',
    get title() {
      return t('write memory');
    },
    get description() {
      return t('Propose a personal memory change');
    },
    get detail() {
      return t(
        'Create, replace, enable, disable or delete personal memory against expected_head. Always requires person confirmation; credential and size checks run before persistence.',
      );
    },
    kind: 'write',
  },
  {
    name: 'ls',
    get description() {
      return t('List a folder');
    },
    get detail() {
      return t('List a folder. Folders end in `/`.');
    },
    kind: 'read',
  },
  {
    name: 'read_file',
    get description() {
      return t(
        "Read a text file with line numbers (12: text), a folder's entries, or an image or a PDF",
      );
    },
    get detail() {
      return t(
        "Read a text file with line numbers (`12: text`), a folder's entries, or an image or a PDF. Arguments: `file_path`, `offset` (lines to skip), `limit`.",
      );
    },
    kind: 'read',
  },
  {
    name: 'vision',
    get description() {
      return t('Have the side vision model describe a picture file');
    },
    get detail() {
      return t(
        'Have the side vision model describe a picture file, answering `question`. Offered only when a side vision model is set.',
      );
    },
    kind: 'read',
  },
  {
    name: 'glob',
    get description() {
      return t('Find files by pattern.');
    },
    get detail() {
      return t('Find files by pattern.');
    },
    kind: 'read',
  },
  {
    name: 'grep',
    get description() {
      return t(
        'Search file contents for **literal text**, not a regular expression',
      );
    },
    get detail() {
      return t(
        'Search file contents for **literal text**, not a regular expression. Modes: files with matches (the default), matching lines, counts. A `glob` argument limits the files searched.',
      );
    },
    kind: 'read',
  },
  {
    name: 'lsp',
    get description() {
      return t(
        'Ask a language server: go to definition, find references, hover, symbols in a file or the workspace, implementations',
      );
    },
    get detail() {
      return t(
        'Ask a language server: go to definition, find references, hover, symbols in a file or the workspace, implementations. Positions are 1-based.',
      );
    },
    kind: 'read',
  },
  {
    name: 'webfetch',
    get description() {
      return t('Fetch a URL');
    },
    get detail() {
      return t(
        'Fetch a URL. Formats: `markdown` (the default), `text`, `html`. JSON is pretty-printed.',
      );
    },
    kind: 'read',
  },
  {
    name: 'websearch',
    get description() {
      return t('Search the web through DuckDuckGo');
    },
    get detail() {
      return t('Search the web through DuckDuckGo. No API key.');
    },
    kind: 'read',
  },
  {
    name: 'write_file',
    get description() {
      return t('Create or overwrite a file.');
    },
    get detail() {
      return t('Create or overwrite a file.');
    },
    kind: 'write',
  },
  {
    name: 'edit_file',
    get description() {
      return t('Replace exact text in a file');
    },
    get detail() {
      return t(
        'Replace exact text in a file. Arguments: `file_path`, `old_string`, `new_string`, `replace_all`.',
      );
    },
    kind: 'write',
  },
  {
    name: 'apply_patch',
    get description() {
      return t(
        'Apply a multi-file patch in the *** Begin Patch format: add, update, move and delete files.',
      );
    },
    get detail() {
      return t(
        'Apply a multi-file patch in the `*** Begin Patch` format: add, update, move and delete files.',
      );
    },
    kind: 'write',
  },
  {
    name: 'delete',
    get description() {
      return t('Delete a file or a folder and everything in it.');
    },
    get detail() {
      return t('Delete a file or a folder and everything in it.');
    },
    kind: 'write',
  },
  {
    name: 'screenshot',
    get description() {
      return t(
        'Take a screenshot of the main screen, or of the front window of one application',
      );
    },
    get detail() {
      return t(
        'Take a screenshot of the main screen, or of the front window of the application named in `app`, and send it to the model as an image; for a model that does not read images, the side vision model gets it and the model gets its description. It asks each time unless allowed for the session, and is refused in read-only mode.',
      );
    },
    kind: 'read',
  },
  {
    name: 'browser_navigate',
    get description() {
      return t('Open a page in the session browser');
    },
    get detail() {
      return t(
        "Open an HTTP or HTTPS page, or go back, forward or reload. An untrusted certificate shows the browser's warning in the tab; passing it needs your approval.",
      );
    },
    kind: 'browser',
  },
  {
    name: 'browser_snapshot',
    get description() {
      return t('Read the visible page and its element refs');
    },
    get detail() {
      return t(
        'Read the page, its waiting dialogs, tabs and what happened since the last look. Refs stay with their elements; password values are omitted.',
      );
    },
    kind: 'read',
  },
  {
    name: 'browser_click',
    get description() {
      return t('Click an element in the browser');
    },
    get detail() {
      return t(
        'Click an element by its ref with the visible pointer, then read the updated page. Covered elements cannot be clicked.',
      );
    },
    kind: 'browser',
  },
  {
    name: 'browser_click_at',
    get description() {
      return t('Click a visible control without an element ref');
    },
    get detail() {
      return t(
        'Use CSS coordinates from the latest screenshot. It is refused after scrolling, resizing or navigating, or when what is at the point changed; changes elsewhere on the page do not count. Unknown or destructive targets ask once. Coordinate clicks are not recorded.',
      );
    },
    kind: 'browser',
  },
  {
    name: 'browser_type',
    get description() {
      return t('Type text into a browser element');
    },
    get detail() {
      return t(
        'Replace text in an element, optionally submitting with Enter. Password fields require you to type in the browser panel.',
      );
    },
    kind: 'browser',
  },
  {
    name: 'browser_select',
    get description() {
      return t('Choose options in a browser element');
    },
    get detail() {
      return t('Choose options in a select element by their text or value.');
    },
    kind: 'browser',
  },
  {
    name: 'browser_press',
    get description() {
      return t('Press a key in the browser');
    },
    get detail() {
      return t(
        'Press Enter, Tab, Escape, an arrow key or another supported browser key.',
      );
    },
    kind: 'browser',
  },
  {
    name: 'browser_screenshot',
    get description() {
      return t('Capture the session browser for the model');
    },
    get detail() {
      return t(
        'Send the browser viewport as an image to the model; for a model that does not read images, the picture is saved and the side vision model describes it. The operation overlay is hidden during capture.',
      );
    },
    kind: 'read',
  },
  {
    name: 'browser_dialog',
    get description() {
      return t('Answer a browser JavaScript dialog');
    },
    get detail() {
      return t(
        "Accept or dismiss a page's alert, confirm, prompt or leave-page question, as you can in the panel or the conversation.",
      );
    },
    kind: 'browser',
  },
  {
    name: 'browser_handoff',
    get description() {
      return t('Hand you the browser and wait for it back');
    },
    get detail() {
      return t(
        'For what only you should do in the page, such as a security key or a CAPTCHA. Circle sees nothing while you have it, and learns only where the tabs went.',
      );
    },
    kind: 'browser',
  },
  {
    name: 'browser_upload',
    get description() {
      return t('Give a page files from this computer');
    },
    get detail() {
      return t(
        'For a file input, or for the file chooser one of its clicks opened. Circle asks you every time, with the files and the site.',
      );
    },
    kind: 'browser',
  },
  {
    name: 'browser_tabs',
    get description() {
      return t('List, open, show or close browser tabs');
    },
    get detail() {
      return t(
        'Pages that open a new window or tab appear as tabs; you and Circle see the same shown tab.',
      );
    },
    kind: 'browser',
  },
  {
    name: 'browser_record',
    get description() {
      return t("Record the conversation's browser actions as a script");
    },
    get detail() {
      return t(
        "Write this conversation's browser actions to a script file in Circle's own format, each element kept by its role and name. Writing the file asks as writing any file does.",
      );
    },
    kind: 'browser',
  },
  {
    name: 'browser_replay',
    get description() {
      return t('Replay a recorded browser script');
    },
    get detail() {
      return t(
        "Run a script's steps in the conversation's browser without the model in between, waiting for each element. It acts only on the site it starts on, which you allow as for other browser actions, and stops at the first step that cannot be done.",
      );
    },
    kind: 'browser',
  },
  {
    name: 'terminal_sessions',
    get description() {
      return t('List the terminals and saved device profiles');
    },
    get detail() {
      return t(
        "List this conversation's device terminals with their state, and the person's saved profiles.",
      );
    },
    kind: 'read',
  },
  {
    name: 'terminal_connect',
    get description() {
      return t('Open an SSH or Telnet console');
    },
    get detail() {
      return t(
        'Open a device console by a saved profile or a bare host. SSH sign-in comes only from a profile, whose password is a saved secret; an unknown device host key stops the login and asks you.',
      );
    },
    kind: 'terminal',
  },
  {
    name: 'terminal_profile_save',
    get description() {
      return t('Save a device profile so SSH can sign in');
    },
    get detail() {
      return t(
        'Save a device under a profile name so terminal_connect can sign in to it: the password comes from the NAME of a secret the user saved, never its value; a save replaces the profile of the same name.',
      );
    },
    kind: 'terminal',
  },
  {
    name: 'terminal_send',
    get description() {
      return t('Type text to a device console');
    },
    get detail() {
      return t(
        'Type text to a device, Enter when asked; a word that can destroy device state in the line asks you every time. %NAME% puts in a secret whose value you never see back.',
      );
    },
    kind: 'terminal',
  },
  {
    name: 'terminal_read',
    get description() {
      return t('Read a device screen and its prompt');
    },
    get detail() {
      return t(
        "Read a device terminal's last lines and the line the cursor sits on, as plain text.",
      );
    },
    kind: 'read',
  },
  {
    name: 'terminal_wait',
    get description() {
      return t('Wait for a device screen to rest');
    },
    get detail() {
      return t(
        'Wait until a device screen rests or shows a pattern, bounded by a timeout; a timeout is an answer, not a failure.',
      );
    },
    kind: 'read',
  },
  {
    name: 'terminal_press',
    get description() {
      return t('Press one key on a device console');
    },
    get detail() {
      return t(
        'Press Enter, Tab, Escape, an arrow, Ctrl-C or another known key on a device terminal.',
      );
    },
    kind: 'terminal',
  },
  {
    name: 'terminal_disconnect',
    get description() {
      return t('Close a device console');
    },
    get detail() {
      return t(
        "Close one of the conversation's device consoles; its last screen stays readable.",
      );
    },
    kind: 'terminal',
  },
  {
    name: 'terminal_handoff',
    get description() {
      return t('Hand a device console to the user');
    },
    get detail() {
      return t(
        'Give the person a console to type on; the model waits until they give it back and then sees the screen as they left it, never what they typed.',
      );
    },
    kind: 'read',
  },
  {
    name: 'env_precheck',
    get description() {
      return t('Run environment precheck across jump host and devices');
    },
    get detail() {
      return t(
        'Strictly read-only pre-compile and pre-dispatch check reporting all issues and residual items at once without revealing secrets.',
      );
    },
    kind: 'read',
  },
  {
    name: 'env_residual_cleanup',
    get description() {
      return t('Clear disclosed device residual configurations');
    },
    get detail() {
      return t(
        'Clears residual device items only after full disclosure and explicit user confirmation in every mode.',
      );
    },
    kind: 'terminal',
  },
  {
    name: 'foreign_activity_scan',
    get description() {
      return t('Scan jump host for foreign processes and sessions');
    },
    get detail() {
      return t(
        'Strictly read-only pre-onboarding scan for active foreign processes, user sessions, locks, or gateways.',
      );
    },
    kind: 'read',
  },
  {
    name: 'onboarding_checkpoint',
    get description() {
      return t('Read or update onboarding resume checkpoint');
    },
    get detail() {
      return t(
        'Reads or persists onboarding progress keyed by bed_endpoint so interrupted onboarding resumes across sessions.',
      );
    },
    kind: 'terminal',
  },
  {
    name: 'execute',
    get description() {
      return t('Run a shell command in the workspace');
    },
    get detail() {
      return t(
        'Run a shell command in the workspace. With `background: true` it runs as a background job and returns at once. Standard output and standard error come back together, in the order they were written.',
      );
    },
    kind: 'write',
  },
  {
    name: 'write_todos',
    get description() {
      return t('Keep the plan shown in the plan box.');
    },
    get detail() {
      return t('Keep the plan shown in the plan box.');
    },
    kind: 'interaction',
  },
  {
    name: 'question',
    get description() {
      return t(
        'Ask you one or more questions with options, or ask for a secret',
      );
    },
    get detail() {
      return t(
        'Ask you one or more questions with options, or ask for a secret. Your answers become the tool result. See Answer a question and Secrets.',
      );
    },
    kind: 'interaction',
  },
  {
    name: 'goal',
    get description() {
      return t('Pause, resume or edit the goal when you ask for it');
    },
    get detail() {
      return t(
        'Pause the goal, resume it or change its text, only in a turn that read a message of yours. It cannot set, clear or complete a goal. See Goals.',
      );
    },
    kind: 'interaction',
  },
  {
    name: 'plan_enter',
    get description() {
      return t('Switch to read-only mode, as /plan does.');
    },
    get detail() {
      return t('Switch to `read-only` mode, as `/plan` does.');
    },
    kind: 'interaction',
  },
  {
    name: 'plan_exit',
    get description() {
      return t(
        'Ask you whether to leave read-only mode and implement the plan',
      );
    },
    get detail() {
      return t(
        'Ask you whether to leave `read-only` mode and implement the plan. Only you can say yes, so it fails without the full-screen interface.',
      );
    },
    kind: 'interaction',
  },
  {
    name: 'list_jobs',
    get description() {
      return t(
        "List this conversation's jobs: id, kind, state, time, what, and the file their output goes to.",
      );
    },
    get detail() {
      return t(
        "List this conversation's jobs: id, kind, state, time, what, and the file their output goes to.",
      );
    },
    kind: 'agent / job',
  },
  {
    name: 'stop_job',
    get description() {
      return t('Stop a running job with everything it started.');
    },
    get detail() {
      return t('Stop a running job with everything it started.');
    },
    kind: 'agent / job',
  },
  {
    name: 'wait_jobs',
    get description() {
      return t(
        'Wait until one of the given jobs ends (up to 600 seconds), and return how it ended',
      );
    },
    get detail() {
      return t(
        'Wait until one of the given jobs ends (up to 600 seconds), and return how it ended. Only subagents have it: they cannot be woken by a notice.',
      );
    },
    kind: 'agent / job',
  },
  {
    name: 'skill',
    get description() {
      return t('Load the full instructions of a skill by name.');
    },
    get detail() {
      return t('Load the full instructions of a skill by name.');
    },
    kind: 'interaction',
  },
  {
    name: 'task',
    get description() {
      return t(
        'Run a subagent (general-purpose, explore, or one an extension adds) and return its answer',
      );
    },
    get detail() {
      return t(
        'Run a subagent (`general-purpose`, `explore`, or one an extension adds) and return its answer. Arguments: `description`, `subagent_type`, `background`. With `background: true` the subagent runs as a background job and its report comes as a notice. See How Circle works.',
      );
    },
    kind: 'agent / job',
  },
  {
    name: 'workflow',
    get description() {
      return t(
        'Run a workflow: a script that starts subagents and decides what runs next',
      );
    },
    get detail() {
      return t(
        'Run a workflow: a JavaScript script that starts subagents and decides itself what runs next. It runs in the background as a job, after you approve it, and its result comes as a notice. Arguments: `name`, `script`, `script_path`, `args`, `resume_from_run_id`. See Workflows.',
      );
    },
    kind: 'agent / job',
  },
  {
    name: 'structured_output',
    get description() {
      return t(
        "Return a workflow agent's result in the shape its script asked for",
      );
    },
    get detail() {
      return t(
        "Return a workflow agent's result in the shape its script asked for. Only an agent whose script gave a schema has it; a call that does not fit is refused with the reason.",
      );
    },
    kind: 'agent / job',
  },
  {
    name: 'editor_status',
    get description() {
      return t('What your editor reports');
    },
    get detail() {
      return t(
        'What your editor reported: its file, the selection, how old each is, and how many diff requests wait.',
      );
    },
    kind: 'read',
  },
  {
    name: 'editor_active_file',
    get description() {
      return t('The file your editor has open');
    },
    get detail() {
      return t(
        'The path of the file the editor has open, or that nobody reported one.',
      );
    },
    kind: 'read',
  },
  {
    name: 'editor_selection',
    get description() {
      return t('The text you selected in your editor');
    },
    get detail() {
      return t(
        'The selected text with its file and line range. A selection older than ten minutes is refused as context.',
      );
    },
    kind: 'read',
  },
  {
    name: 'editor_open_diff',
    get description() {
      return t('Ask your editor to show a diff');
    },
    get detail() {
      return t(
        'Ask the editor to show a diff of a file against the proposed text. Nothing is written until you accept there.',
      );
    },
    kind: 'interaction',
  },
  {
    name: 'send_to_job',
    get description() {
      return t('Tell a running subagent one thing');
    },
    get detail() {
      return t(
        'Tell a running subagent of this conversation one thing; it reads it before its next model request. It answers no approval card.',
      );
    },
    kind: 'write',
  },
  {
    name: 'compact_conversation',
    get description() {
      return t('Summarize older messages now');
    },
    get detail() {
      return t('Summarize older messages now. See Compaction.');
    },
    kind: 'interaction',
  },
] as const;
