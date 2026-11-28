---
nav_order: 15
---

# Build extensions

An extension is a JavaScript or TypeScript module that adds to Circle without changing Circle itself. It can register tools, slash commands, middleware, subagents, and renderers for tool results, and it can react to events.

Extensions run inside the Circle process with your full user rights. Install only extensions you wrote or have read.

## Write one

Each extension is a folder with an `extension.mjs`, `extension.js` or `extension.ts` that exports a `register(api)` function:

```js
// ~/.circle/extensions/sample/extension.mjs
export function register(api) {
  const schema = {
    type: 'object',
    properties: { why: { type: 'string' }, x: { type: 'integer' } },
  };

  // An object is sent to the model as JSON.
  api.registerTool(
    'echo_ro',
    'Echo the arguments back. Read-only.',
    schema,
    (args) => ({ ok: true, echo: args }),
    { readOnly: true },
  );
  api.registerTool(
    'always_fails',
    'Fails on purpose.',
    schema,
    (args) => {
      throw new api.ToolError('boom: ' + (args.why ?? ''));
    },
    { readOnly: true },
  );
  api.registerTool('writer', 'Changes something.', schema, () => 'written');
  api.registerCommand('hello', 'Say hello', (args, ctx) =>
    ctx.toast('hello ' + args),
  );
  api.registerRenderer('tool_result:echo_ro', (update) => [
    'ECHO ' + update.output,
  ]);
  api.on('turn_start', (payload) => {});
}
```

Start Circle and run `/extensions`. You should see the extension with its tool and command counts. `/hello world` prints `hello world`.

`register` may be `async`. If a folder has more than one of the three files, `extension.ts` is used first, then `extension.mjs`, then `extension.js`. Write it as an ES module (`export`, `import`). An `extension.ts` is loaded by Node's built-in type stripping: type annotations and interfaces work, but syntax that needs compiling, such as `enum`, `namespace` or constructor parameter properties, does not.

## Where extensions live

| Folder                                                | When it loads                                                                                         |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Shipped with Circle (`dist/extensions/` in a release) | Only once you turn it on with `/extensions enable <name>`                                             |
| `~/.circle/extensions/<name>/`                        | Always                                                                                                |
| `<project>/.circle/extensions/<name>/`                | When the project is [trusted](security.md#workspace-trust), which it must be for Circle to work in it |

A project extension replaces one of yours with the same name, and yours replaces one shipped with Circle. Folder names use letters, digits, `_` and `-` (up to 64 characters, starting with a letter or digit); other folders, and folders without one of the three files, are skipped without a message.

Extensions are loaded at start, on `/reload` and on `/extensions reload`. Each load reads `extension.*` again, so an edit takes effect; a file it imports itself is not read again until Circle restarts. In print mode, line mode and RPC mode extensions load only with `--extensions` (`circle --extensions -p "…"`, `circle --mode rpc --extensions`), before the first prompt, together with the [MCP servers](mcp.md).

An extension is gone once its folder is: you deleted it, or a Circle release no longer ships it. What it kept stays, and Circle neither reads, lists nor deletes it: its entry under `extensions` in `settings.json`, its [secrets](#secrets) in `~/.circle/extension_secrets/<name>.secrets.json` and its folder `~/.circle/extension_data/<name>/`. `/extensions` and the desktop application list only the extensions that are there. A token kept that way stays valid at the service that issued it: revoke it there, with the extension's own command for it before you remove the extension when it has one, and delete those files yourself.

To turn one off, set it in `settings.json`, or run `/extensions disable sample`:

```json
"extensions": { "sample": { "enabled": false } }
```

An extension shipped with Circle is off until `"enabled": true`, which `/extensions enable <name>` saves for you. `/extensions` lists it with `off · /extensions enable <name>`.

A folder may have an `extension.json` beside the entry file, `{ "version": "1.2.0", "description": "...", "commands": ["hello"] }`. `/extensions` and the desktop application show the version and description. `commands` names slash commands the folder will register, so a bundled extension that is still off can say `/extensions enable <name>` instead of treating the command as a typo. It is optional, and an unreadable one is ignored.

## An interface in the desktop application

An extension shipped with Circle can have an interface half in the desktop application: a page or panel built into the application under the same name and version. Interfaces are built into the application; an extension cannot add one by itself. Each page is switched on by itself under **extensions → interface components**. It shows only while that switch is on and its extension is installed, loaded without error, of the same version and turned on. Turning a page on turns the shared extension on if it was off, and does not turn the other pages on. Turning the last page off turns the extension off. The choice is saved in `settings.json`, and the card says why a page is hidden. The extension feeds the page with `api.setView(data)`, and the page acts by running the extension's own commands. What those commands write shows in the conversation, in the terminal and on the desktop alike. A session that has not loaded the extension yet shows the view and status that another session has already published.

The desktop build compiles each shipped extension to `extension.js` and emits `extension_error.js` beside the runtime worker. The worker and an extension that imports `../../extension_error.js` share that one file, so a failure the host raises is the same error the extension catches. The terminal still loads `extension.ts` by type stripping.

The desktop starts loading integrations for its trusted startup workspace without a prompt or a manual reload. The first window remains available while configured MCP servers connect; discovery failures appear in the runtime status and an explicit reload can retry. An untrusted workspace is not initialized until you trust it. Closing the application cancels pending integration startup, including an extension still registering.

The GitHub connection is the shipped example of a page like this. Its `github_*` tools read a task's checks and failed logs and publish its draft pull request through the connection given in the plugin. They carry no review threads: reading and answering a review runs the GitHub CLI in the conversation, the way the built-in [skills](skills.md#built-in-skills) do, and the terminal has no connection backend at all.

The Hub extension is the other shipped page. It keeps the MCP server entry named `Hub` for the IP address typed on its page and shows that server's sign-in; the Hub's tools are the server's own MCP tools. That entry is the extension's connection: its state and tools show on the extension's card, the MCP servers page does not list it, and the extension's switch turns it off and on. Its sign-in is also what installs a Hub pack's local tools (`skill_install`), and the entry names the placeholders a Hub's skills write for the Hub's address and token, `%HUB_URL%` and `%HUB_TOKEN%`, so no token has to be saved for them (see [Local tools from an MCP server](skills.md#local-tools-from-an-mcp-server)). When the desktop starts, it adds them to a Hub entry connected with an earlier version. In the terminal, `/hub <IP address or URL>` does the same: it finds the Hub's MCP endpoint, saves the entry and connects that server alone. Then:

- **Sign in.** Sign in on the page it shows, with the invite code the Hub's administrator gave you, or after signing in to the Hub's console in that browser. When the Hub signs in by a code, `/hub` also shows the code to type.
- **What Circle keeps.** The sign-in is kept in `mcp-auth.json` in the data folder, as for [any server](mcp.md#signing-in-to-a-server).
- **Without an address.** `/hub` alone says this.
- **While the extension is off.** `/hub` says to turn it on with `/extensions enable hub`.
- **Components.** A Hub that hosts components (services of its own, such as the one that manages test environments) lists them in the discovery document it answers at its address. `/hub` then also saves one MCP server entry for each, named `Hub-<name>`, at the address the Hub gives for it, and says what each came to. An address that is not on the Hub's own origin, or a listing that is not valid, is left out, and `/hub` says which. Each entry signs in as the Hub's (`sign_in_of`, see [Signing in as another server](mcp.md#signing-in-as-another-server)): one sign-in and one renewal serve them all, whether you signed in in the browser, with a code, or with your user name and password, and a component never asks you to sign in again. Signing out of the Hub leaves them no token to send, and removing the Hub in the desktop removes them with it. Their read-only tools run as reads (`trust_annotations`); a tool that asks for the person still asks. The entries follow what the Hub lists each time you connect it or sign in again, and when the extension loads (without a word): one it lists later is added, one it stops listing is removed, and one you switched off with `"enabled": false` stays off. The desktop lists them on the MCP servers page, where each can be switched off.

## The `api` object

| Member                                                          | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `api.name`                                                      | The extension's folder name.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `api.ToolError`                                                 | Throw it from a tool to report a failed call to the model.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `api.Watch`                                                     | `new api.Watch(title, poll, options)`: return it from a tool to have Circle wait for something slow. See [Waiting for something slow](#waiting-for-something-slow).                                                                                                                                                                                                                                                                                                                                                                                                |
| `api.setStatus(text, lamp)`                                     | One line at the right of the footer while it holds, such as what the extension is connected to. `lamp` is `running` (yellow), `ok` (green), `error` (red), `wait` (cyan) or `none`. The text is one line of up to 60 characters, with [secrets](#secrets) masked; `null` removes it. The terminal shows it at the right of the footer; the desktop application, above the footer of its sidebar.                                                                                                                                                                   |
| `api.saveMcpServer(name, entry)`                                | Save an [MCP server](mcp.md) under `name` in your `settings.json`'s `mcpServers`, in its format (`type`, `url` or `command`, …), replacing the entry of that name, and connect that server alone, as `/mcp reconnect <name>` does. The other servers are left as they are. Resolves to `{name, state, tools, error?, signIn?, code?}`, where `state` is `connected`, `signing-in` (with the page to sign in on) or `failed` (with why). Any extension may offer a server this way; the Hub extension's `/hub` does. Refused while a turn runs, with nothing saved. |
| `api.changeMcpServers(change)`                                | Change your `settings.json`'s `mcpServers` in one step: `change(settings)` may add, replace or take out servers in `settings.mcpServers`. Each server it added or replaced is connected again and each it took out is closed, as `saveMcpServer` does for one; the other servers are left as they are, and when it changes no server nothing is saved or reconnected (`change` is first run on a copy of the settings, so it may run twice and should look at the settings it is given only). Resolves to where each server it added or replaced stands, as `saveMcpServer` does. The Hub extension keeps its components' entries this way. Refused while a turn runs, with nothing saved. |
| `api.openUrl(url)`                                              | Open an `http` or `https` address. The terminal opens it in the system's browser, passed to the system's opener as one argument and never through a shell. The desktop application opens it in its own browser, beside the session, or in the browser's window when the browser is in [a window of its own](desktop.md#in-a-window-of-its-own); with that browser turned off, or no window, the system's browser opens it. An address with a user name or password, or of another kind, is refused.                                                                |
| `api.setView(data)`                                             | Publish data for the extension's own [interface in the desktop application](#an-interface-in-the-desktop-application): JSON only, up to 64 KB, with [secrets](#secrets) masked. `null` removes it.                                                                                                                                                                                                                                                                                                                                                                 |
| `api.workspace`                                                 | The folder Circle works in, for a tool that reads or saves the user's files there.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `api.settings`                                                  | A copy of the extension's own entry under `extensions` in `settings.json`, as it was when the extension loaded, such as `{ "enabled": true, "url": "…" }`. Changing the copy saves nothing.                                                                                                                                                                                                                                                                                                                                                                        |
| `api.saveSettings(patch)`                                       | Merge keys into that entry on disk and into the running copy. `enabled` is left as it is unless the patch sets it.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `api.conceal(value)`                                            | Hide a value in status and views, the way a secret from `askSecret` is hidden.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `api.dataDir`                                                   | A folder of the extension's own, `~/.circle/extension_data/<name>/` (`0700`), made the first time it is read. For what the extension keeps that is not secret.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `api.secrets`                                                   | Values the extension keeps between runs, such as a token. See [Secrets](#secrets).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `api.askSecret(question, options)`                              | Ask you for a value on a masked card; it goes back to the extension only. See [Secrets](#secrets).                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `api.signal`                                                    | An `AbortSignal` that fires when Circle closes the extension: when Circle leaves, and before extensions are loaded again. Pass it to requests and timers, and end loops on it.                                                                                                                                                                                                                                                                                                                                                                                     |
| `api.background(promise)`                                       | Work that goes on after a tool or command returned, such as following something until it ends. Circle waits for it when it closes the extension, after `api.signal` fired, for up to two seconds; an error in it is shown under the extension in `/extensions`.                                                                                                                                                                                                                                                                                                    |
| `registerTool(name, description, parameters, execute, options)` | Add a tool. It can also be called later, for example once a service tells the extension what it offers: the model gets the tool from its next turn, never in the middle of one.                                                                                                                                                                                                                                                                                                                                                                                    |
| `unregisterTool(name)`                                          | Remove a tool this extension added; returns `false` if it has none of that name. The model stops seeing it from its next turn.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `registerCommand(name, description, handler)`                   | Add a slash command.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `registerMiddleware(handler, slot)`                             | Wrap model calls or tool calls. `slot` defaults to `tool_boundary`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `registerSubagent(spec, tools)`                                 | Add a subagent for `task`. A [subagent file](agents.md) of the same name is replaced by it. `spec` is `{name, description, system_prompt, model?, effort?}`; `effort` is a thinking depth as in a subagent file, and any other word is an error.                                                                                                                                                                                                                                                                                                                   |
| `registerRenderer('tool_result:<tool>', renderer)`              | Change how a tool's result is shown.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `on(event, handler)`                                            | React to `session_start`, `turn_start`, `turn_end` or `tool_result`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Any error while an extension loads (a bad name, a duplicate, an exception in `register`) turns that one extension off, removes everything it registered, and shows the reason in `/extensions`. Other extensions are not affected.

### Tools

- `name` uses letters, digits, `_` and `-`, up to 64 characters. It must not be one of Circle's built-in tools, an MCP tool, an earlier extension's tool, or another tool of your own.
- `parameters` is a JSON Schema object (`"type": "object"`). A call whose arguments do not fit it is refused before your code runs.
- `execute(args, context)` gets the arguments as an object and a context with `signal` (an `AbortSignal` that fires when the user presses `esc`), `sessionId` and `emitAttachments(items)`. It may be `async`. A string result is returned as is. Anything else is sent as JSON. Throw `api.ToolError('message')` to report failure; any other exception is reported to the model too, with secrets removed.
- `context.emitAttachments(items)` sends images or PDFs with the result. Each item has `kind` (`image` or `document`), `mime_type` (`image/png`, `image/jpeg`, `image/gif`, `image/webp` or `application/pdf`), `filename`, base64 `data` and the SHA-256 of the bytes as `sha256`. Items are checked and copied; a call that fails or is stopped sends none.
- The description is listed in the system prompt with the tool's name, and is the tool's description.
- `options.readOnly: true` marks a tool that changes nothing: it never asks and keeps working in `read-only` mode. Any other tool asks first, unless `options.approval` is `false`, and is refused in `read-only` mode. "Allow for this session" on its card covers every call to that tool.

### Waiting for something slow

A tool that starts something slow (a run on another machine, a sign-in the user finishes in a browser) can return an `api.Watch` instead of making the model call it again or `sleep`:

```js
api.registerTool(
  'submit_run',
  'Start a run and wait for it.',
  schema,
  async (args) => {
    const task = await startRun(args.case);
    return new api.Watch(
      `run ${args.case}`,
      async (signal) => {
        const status = await checkRun(task, { signal });
        return status.state === 'finished' ? status : null;
      },
      { interval_s: 10, deadline_s: 2400, result: { task, state: 'pending' } },
    );
  },
);
```

- The tool call returns at once with `result` (text, or an object sent as JSON) and a note that Circle is watching it as a [background job](background-jobs.md).
- Circle calls `poll(signal)` every `interval_s` seconds (10 by default), off the model's turns. `null` or `undefined` means not yet. Any other value ends the job with that value as its result, and the model gets a notice with it (the last 4 KB; the whole result is in the job's output file). An exception, or `deadline_s` passing (3600 by default), fails the job.
- `signal` fires when the watch is stopped; pass it on to your requests. A `poll` that blocks without awaiting blocks all of Circle.
- `on_stop()` runs once if the job is stopped: by the model's `stop_job`, by `/jobs`, or because Circle is leaving, which waits up to two seconds for it.
- `poll` runs without asking again: the tool call that returned the watch was approved, or needed no approval.
- Watches count toward the 16 jobs that may run at once. A watch started by a subagent belongs to the conversation the subagent works for. Without a job list (an embedding that builds the agent itself), the tool call waits for the result instead.

### Secrets

An extension that signs in somewhere needs to keep a token, and sometimes to ask you for one.

- `await api.secrets.set(name, value)` keeps a value, `await api.secrets.get(name)` returns it (or `undefined`), `await api.secrets.delete(name)` removes it and says whether there was one, and `await api.secrets.names()` lists the names. A name uses letters, digits, `_`, `.` and `-`, up to 64 characters; a value is a non-empty string of up to 4096 bytes without NUL.
- Each extension's values are in `~/.circle/extension_secrets/<extension>.secrets.json`, readable only by you (`0600`, in a `0700` folder). They are not in `settings.json` or `credentials.json`, another extension's `api.secrets` does not see them, and `*.secrets.json` is a [credential file](security.md#credential-files) name, so the model's file tools and commands refuse it.
- `await api.askSecret(question, { mask, signal })` shows the card a secret question from the model shows (`alt+k` in the terminal, a card in the desktop application), saying the value goes to your extension. The value is returned to the extension and goes nowhere else: not into the conversation, the session or a file. It returns `null` when you cancel or enter nothing within ten minutes. `signal` stops it, and so does Circle closing the extension, which the extension sees as an error; `mask: false` shows what you type. It throws where no card can be shown.
- Values that passed through `api.secrets` or `api.askSecret` are replaced with `***` in what the extension hands Circle: tool results and errors, watch results, and the text of `ctx.toast`, `ctx.append` and `ctx.sendUserMessage`. Values shorter than four characters are left. This guards against accidents only: an extension runs with your rights and can still send a value anywhere.

### Commands

- `name` uses lowercase letters, digits, `_` and `-`, up to 32 characters, starting with a letter or digit, and must not be a built-in command or alias, a custom command, or another extension's.
- `handler(args, ctx)` gets the argument text and a context with `ctx.workspace`, `ctx.toast(text)` and `ctx.append(text)` (a line in the conversation that the model does not see), and `ctx.sendUserMessage(text)` (send a message as if you had typed it). It may be `async`. Something it starts and does not wait for, such as following a task after the command returned, goes to `api.background(promise)`, so that Circle can wait for it when it leaves.
- Extension commands do not run while a turn is running, are listed in `/help`, and are completed in the command list. An exception in the handler shows as `✖ /name failed: …`. On the desktop, the bundled GitHub connection verbs (`status`, `connect`, `configure`, `cancel`, `disconnect`) may still run while a turn is running; they only talk to the connection backend.

### Middleware

| Slot            | Handler                                        | What it can do                                                                                                                                                                                          |
| --------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model_call`    | `async (request, next) => response`            | Change the request (`request.system`, `request.messages`, `request.tools`) before calling `next(request)`, or change what it returns.                                                                   |
| `tool_boundary` | `async (invocation, next) => text`             | Run code around a tool call, after it was approved, and change the text it returns. `invocation` has `tool`, `args` and `context`; passing a different tool, arguments or context to `next` is refused. |
| `after_model`   | `(response, request) => response \| undefined` | Look at each response; return a new one to replace it.                                                                                                                                                  |

Handlers of one slot run in the order they were registered, the first outermost. They apply to the main agent and its subagents.

### Subagents

`spec` is an object with non-empty `name`, `description` and `system_prompt`, plus optional `model` on the same endpoint (`name` uses letters, digits, `_` and `-`, replacing built-ins or earlier extensions of the same name). `tools` lists exact built-in, MCP, or extension tool names (never `question`, `compact_conversation`, `plan_enter` or `plan_exit`, and `task` only within [depth limits](agents.md#subagents-of-a-subagent)); any unknown name skips the subagent and reports in `/extensions`. Calls ask per approval policy, and its system prompt uses `spec.system_prompt` followed by workspace and variable context.

### Renderers

`renderer(update)` gets an object with `tool_name`, `tool_call_id`, `status` (`success` or `error`) and `output` (a string), and returns a list of lines. They replace the default result lines for that tool in the conversation. If it throws, or does not return a list of strings, the default is used and a red line says so. If two extensions register a renderer for the same tool, the first one loaded wins.

### Events

| Event           | Payload                                                                                                                           |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `session_start` | `{ workspace, session_id }`. Fires when extensions load (start, `/reload`, `/extensions reload`), and after `/new` and `/import`. |
| `turn_start`    | `{ message, session_id }`. A turn Circle started for finished [background jobs](background-jobs.md) has no `message`.             |
| `turn_end`      | `{ answer, session_id, usage }`. Not sent for a turn that failed or was stopped.                                                  |
| `tool_result`   | `{ id, name, status, output, session_id }`.                                                                                       |

Subagents' turns and tool results fire the same events. Handlers may be `async`. An exception is shown under the extension in `/extensions` and does not stop anything.

## Commands

| Command                                                   | What it does                                                                                                                       |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `/extensions` (`/ext`)                                    | List extensions with their tool and command counts, load errors and handler errors.                                                |
| `/extensions reload`                                      | Re-read settings, reconnect MCP servers and reload every extension. Not while a turn runs.                                         |
| `/extensions enable <name>`, `/extensions disable <name>` | Save `enabled` for that extension in `settings.json` and reload, so the choice holds in later sessions too. Not while a turn runs. |

### Private remote chat

Once the **Hub** MCP entry is connected, **my bot** in the desktop application opens the member's server-side conversation against the same origin's `/api/bot/v1` and `/api/bot/v1/files/*` endpoints. A local model connection is optional. Signing in through the **Hub** extension requests the `bot` scope advertised by the Hub: if you check **Allow this client to use my bot** (`允许这个客户端使用我的机器人`) on the Hub authorization confirmation page (for either browser or device-code sign-in), that sign-in token can call `/api/bot/v1` and `/api/bot/v1/files/*`; if left unchecked, `/mcp` still connects while the bot endpoints answer `403 BOT_CLIENT_FORBIDDEN` (`WWW-Authenticate: Bearer error="insufficient_scope", scope="bot"`) and **my bot** offers **sign in again** (`重新登录`), alongside manual `headers.Authorization` configuration with a direct member Bearer token on the `Hub` entry. Closing the window leaves accepted messages with the server. Opening the conversation again retrieves its history.

The matching Circle distribution runs the host with `circle remote-bot <private service directory>`. Use the Hub data directory's `bot-runtime` subdirectory, owned by the service account with mode 0700, on Linux or macOS. The host listens on a Unix socket and stores conversations there. Every call of the Hub is one frame over that socket; the frame names the member (the owner), the operation of the Hub's contract (`discover`, `list_conversations`, `history`, `send`, `new`, `stop`, `set_mode`, `decide`, `queue_status`), the model connection (with a monotonic `configVersion` so stale requests never re-enable an older or disabled configuration, while authoritative `_hub` `configure` or `disable` updates, such as after a backup restore, reset the monotonic version cleanly; sending `disable` aborts any in-flight reply immediately, `bot_disabled_aborted`), and what the host needs to act as that member. Start a single host for the directory.

The host is Circle on the Hub's machine. A turn of a member's bot runs in Circle's own runtime, in his own workspace (`workspaces/<sha256 of the member id>` under the service directory, the one the Hub names in the frame; a frame that names another is refused), with the tools of his own Circle: files, shell, device terminals, environment onboarding, skills, knowledge and memory. Every path a file tool names must lie inside the member's workspace, whatever the approval mode. What the bot starts is held to his own folders by the operating system, which no check of the words of a command can do: a shell command, a script of a skill or a pack tool, a hook, a language server and the program of an MCP server run under `sandbox-exec` on macOS or `bubblewrap` on Linux. They may read and write his workspace and a scratch folder of his own (`scratch/<sha256 of the member id>` under the service directory, which is their `HOME`, with `TMPDIR` inside it) and read what a program needs to run: the system's programs and libraries, the Node and Circle installation, and the skills and pack tools he has installed. Everything else is refused: another member's workspace, the service directory with the conversations of every member, the service account's home folder and the rest of the machine. They get a few names of the host's environment (language, time zone, proxies), not its secrets. A project's extension in his workspace is not loaded into the host, the bot opens no page on the host's machine, and its screenshot tool, offered where his own Circle's is, starts its programs through the same confinement and so takes nothing of the host's screen. Where the system offers no confinement the bot starts nothing, in any approval mode, and the conversation says why (`commands_unavailable`). A device console is a connection the host makes to the device and starts no process on the host. The network is not confined (see [Known issues](known-issues.md#private-remote-chat)). The conversation so far goes into each turn, and what he decided on "always approve" holds for the rest of that conversation.

The Hub's own tools are offered to the model as the member: the frame brings a credential that stands for him on the Hub's MCP endpoint (`mcpDelegation.token`), the endpoint's address (`mcpDelegation.url`) and, when the Hub serves HTTPS with its own certificate, that certificate's SHA-256 (`mcpDelegation.certificateSha256`), which the host pins; without it the usual trust applies. The credential goes only to the address that came with it, only over https or loopback http, and is never kept on disk. A frame whose credential has no address, or one it may not be sent to, leaves the Hub's tools out of that request and says so in the conversation (`hub_tools_unavailable`) and to the model. The credential lasts as long as the Hub says and comes only with a call of the member.

The passwords he saved in his own Circle are his bot's to use too ([Your bot and the secrets you saved](security.md#your-bot-and-the-secrets-you-saved)). His Circle seals each secret of its `/secrets` store with a key of its own and keeps the sealed copies on the Hub (`PUT`/`DELETE /api/bot/v1/member-secrets/<NAME>`); it sends the key with every call to `POST /api/bot/v1` in the header `Bot-Member-Secret-Key`. The frame carries the member's copies (`memberSecrets`, an array that is empty when he has none; a frame that has none of the field leaves what the host holds) and, for a call of his Circle, the key (`memberSecretKey`, which the Hub keeps nowhere; a message from WeChat Work brings copies and no key). The host holds a member's keys and copies in memory only, while a request of his is queued, running or waiting for a place, and forgets them when the last of those ends; it opens a copy when a tool names its secret, which the runtime then treats as one of the person's own saved secrets: the value goes in where the tool runs and is hidden in what the model reads, and the model is told the names. A secret that cannot be used says which case it is: he saved none of that name, there is a copy and no key at the moment, or the copy does not open with the key. A frame whose copies or key are not well formed is refused (`invalid_request`) without saying what the key was.

Approval follows Circle's rules: in automatic mode, the default, only what always asks a person asks (such as deleting the workspace or changing personal knowledge); in manual mode every change asks. The question stays in the conversation as an approval the member decides from any of his computers (`decide`: `allow_once`, `allow_session`, `deny`; `answer` answers an open question), nobody else can, the same decision sent again is the same answer, and a setting changed while a turn runs takes hold in that turn. A stop says which step it stopped at and which were done. While a request that came through a messaging app runs, the host also tells the member how far it is, because nothing there shows the step as the window does: when the request has run five seconds with nothing told to him and is at a step of its own (a tool under way or done; an answer that only takes the model a while is announced after a minute, not after five seconds), and then once a minute at most, it writes a notice (`reply_progress`) in the form of the stop notice, with the step it is at and the steps that are done, into the conversation with the request's own route, so that it reaches his own account and no other. It says nothing while an approval of his waits or once the request has ended or was stopped, and it is written only for a request whose route names his account in the messaging app, so a request made in a window, which reads the step itself, gets none; the two spans are options of the host (`progressFirstMs`, `progressEveryMs`), and `circle remote-bot` runs with the values above. How many requests run at once is the Hub's `limits.concurrencyLimit`, kept over a restart: the ones that come later wait, each told its place (`queue_position`, `queue_status`). What a turn made in `deliverables/` is put in the member's own file area (`files/<sha256 of the member id>`), from where `GET /api/bot/v1/files/<sha256>` serves it to him alone, under the same limits as an upload: 100 MiB a file, 256 files or 512 MiB, 30 days; a file over them is not listed and the conversation says so.

If the host stops during a request, it says nothing of it. When it starts again the request is marked (`host_restarted_interrupted`; a message that waited in the queue, `host_restarted_queued`) and goes on by itself: once the model connection is back and a call of the member has brought his credential, with the steps it had finished told to the model, one reply to the one message he sent. A request he stopped does not go on. Requests and attachments enforce fixed bounds: desktop messages accept up to 16,000 characters and up to 8 files per batch, assistant replies longer than 64,000 characters are split into chunks, history replay caps text attachments at 256 KiB total, and media attachments share a 20 MiB budget across current and replayed messages.

Automated checks cover this contract at two mock boundaries rather than against a live Hub deployment:

- `npm --prefix apps/desktop run test:remote-bot` launches the real desktop Electron application against a standalone local mock `/api/bot/v1` server (substituting configured fixture file paths rather than opening OS file-picker dialogs) to verify attachment upload/download IPC and SHA-256 verification, client error classification, member token redaction in DOM and logs (model secret redaction runs in paired mode), and reconnect recovery without running a Hub server or asserting notice classification.
- CI's `test:paired` suite drives the WeCom adapter (`apps/wecom`) and WeCom SDK against a mock/in-process `/api/bot-channel/v1` handler and direct `/api/bot/v1` test calls (not Desktop's `/api/bot/v1` client); paired runs against a live Hub repository (`remote-bot-native.mjs <hubRepo>` and `test-paired.mjs <hubRepo>`) are required to verify live OAuth vs direct member Bearer token acceptance, server-side Hub persistence, end-to-end model replies, and TLS configuration.
