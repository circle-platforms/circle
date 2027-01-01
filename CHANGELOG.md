# Changelog

All notable changes to Circle are listed here, newest first. Circle generally follows [Semantic Versioning](https://semver.org) from 1.0 on; version 1.13.0 includes the breaking changes listed below.

## 1.31.0 - 2027-01-01

### Added

- **Requests that wait for you, on the desktop's new session page.** Under the message box it lists the conversations with such a request, two at first. A row opens the conversation. Nothing shows when no request waits.
- **All sessions can be filtered** to the conversations that wait for you or are in progress. Each row says whether its conversation, or one of its tasks, waits for you and with how many requests, or is in progress, and whether the conversation is paused.

### Changed

- **Circle has a new mark.** Three brush strokes, red, orange and blue, round a face take the place of the colour ring: in the desktop's sidebar, on its home page and in an empty conversation, on the application's icons, and in the terminal's welcome, where the mark is eight rows tall. In a low window what the folder brings stands beside it. The welcome is text only in a window narrower than 60 columns (it was 50), or still too low for the whole block. The Hub's extension has the Hub's new mark.
- **`circle-design` 0.24.1**, from 0.24.0. On the new session page the message box can always be scrolled into view in a low window.

### Fixed

- **The rainbow frame on a mid-dark background.** A colour that was hard to see there, such as the red on `#3f3f3f`, was made darker still. It is made lighter.
- **The WeCom binding message** names the console page where the code goes as it is called now.
- **Times and dates.** The full times on the desktop, as in a tooltip, have no seconds. The terminal's certificate card gives the last valid day in your time zone; it was the day in UTC.
- **A long branch name in the terminal's welcome is shortened** where it ran past the edge of a narrow window.

### Removed

- **Sharing an entry or a memory with a team.** The button did not work with any server since 1.30.0. The model's `knowledge_share` tool is gone with it.

## 1.30.2 - 2027-01-01

### Changed

- **`ws` 8.23.4 in the WeCom adapter** (`apps/wecom`), from 8.23.0 (#743).

### Fixed

- **A long selection in the desktop's editor stays whole.** In the desktop application from 1.8.0 to 1.30.1, when the computer was busy, a selection of more than 1,000 characters could shrink to its first 1,001 just after it was made, and select all could leave out folded lines at the end of a file. What you then pasted or typed replaced only the part that was still selected: the rest of the old text stayed below the new text, and a save wrote both and said `all changes saved`. What you copied or cut was only that part. To check a file in which you replaced a long selection or all of the text, look right after the text that you put in: old text that goes on there was left behind. A recorded browser script (`*.circle-browser.json`) with such a rest is not valid JSON and does not replay. To check text that you copied or cut, see whether it stops after 1,001 characters, or before lines that were folded (#229).
- **No message about a connection that you closed yourself.** `/mcp disconnect`, `/hub logout` or a reload in the first seconds of a session, while the list of a server's packs was still read, added that its local tools were not installed. A pack that could not be installed is still named.
- **`/mcp reconnect all` while you give another command for one of its servers.** A server that it was connecting and that you reconnected on its own was called still failing, and one that you disconnected before its turn was connected again.

## 1.30.1 - 2027-01-01

### Added

- **`/mcp disconnect <name>`.** Closes the connection to one MCP server and to the servers that sign in as it, and keeps their entries. They stay disconnected, also for `/mcp reconnect all`, until `/mcp reconnect <name>` or until every server is loaded again.
- **`/hub logout`.** Disconnects the Hub and its components, asks the Hub to revoke the saved sign-in, and removes it from this computer. It says whether the Hub confirmed the revocation, why not when it did not, when no sign-in was saved, and when the entry still has an `Authorization` header of its own.

### Changed

- **English throughout in local skills.** What goes wrong with a pack's local tools, and what to do about it, is said in English. What a server answered is still quoted as it is.
- **A user name is not called a secret.** A prompt whose answer is shown while it is typed, such as the user name of `/hub login`, has a card titled `input`.
- **Progress of a running tool is shown whole.** It wraps under the call instead of being cut at the end of the call's line.
- **Folds say how much they hide.** Folded output of tools, background jobs, extensions and `!` commands counts the lines and characters left out (`… +3 lines (1,204 chars) · ctrl+o`), and the count is not cut on a narrow screen.

### Fixed

- **MCP servers that fail are named, with the reason.** A session in the full-screen interface says once, as it begins, which servers did not connect; `/reload`, `/mcp reload` and `/mcp reconnect <name>` say it when they have run, and print, line and JSON mode with `--extensions` at the start. For a refused request, an untrusted certificate or an unreachable address the reason is the HTTP status with the server's answer, the certificate, or the network error, instead of a failed version negotiation alone. A `ws` server that cannot be reached is named with its address; it read as connected before. The `/mcp` commands and `/reload` do not report a server as failed that is turned off, or whose sign-in page or password card waits for you, and `/mcp reconnect all` names every server it tried that did not come back.
- **An unknown word after `/mcp` or `/hub` gets the usage.** It listed the servers, or was looked up as a host name.
- **One fingerprint for a certificate.** `/mcp` shows the SHA-256 fingerprint in the form the certificate card of `/hub` has.
- **Packs without `tools/` are installed.** A pack that holds only workflows was refused at every start.
- **The prompt stays on screen while local tools are read.** The frame says what is read and for how long, and stands still until the model works.
- **A background job's long line says that it was cut.**

## 1.30.0 - 2026-12-31

### Added

- **Workflow session continuation and execution metadata.** Workflow `agent({ continue })` resumes a prior conversation-scoped subagent session with serialized execution and tail-abort cleanup (included in the relaunch replay hash). `execute()` documents `timedOut` on command timeout, keeps full output, and writes `stderr` separately to `run-<n>.stderr.log`. Workflow scripts and agent commands receive `CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS` without mutating Circle's own `process.env`, and workflow steps propagate execution and step identifiers on MCP requests (`circle-workflow-execution-id` / `circle-step-id` headers and `_meta.workflow_execution_id` / `_meta.step_id`) and command environments (`CIRCLE_WORKFLOW_EXECUTION_ID` / `CIRCLE_STEP_ID`), omitting `circle-step-id` when no step exists. `$.log(...)` keeps extra arguments, and `meta.commands` rules match commands with unexpanded secret placeholders.
- **Finished subagents can be resumed by ID.** Calling `task` with `resume` continues a finished subagent conversation while keeping its original subagent ownership, and rejects empty resume IDs.
- **Subagents and non-interactive runs can handle MCP long-running tasks.** When an MCP tool returns a pending operation, subagents and headless runs poll `get_operation` until completion instead of failing early.
- **Bilingual numbered message index (`message-index@1`).** When a message index is available (fetched via `read_reference` with pagination or installed locally), terminal, desktop, and CLI views fold numbered status and error lines to `<LEVEL> <NUMBER> <summary>` in English or Chinese while keeping the full original text expandable (`Ctrl+O`, disclosure toggles, or `--verbose`) and sending the unmodified original text to the model.
- **Pack-declared precheck checklists (`env-precheck-contract@2`).** Environment precheck reads layer and item definitions declared by the installed pack's `precheck-checklist.json` (or passed via `checklist` / `checklist_path`) under default layer `pre_run`, using `name`, `auto_fix.summary`, and severities `ok`, `note`, `warning`, `problem`, and `not_read`, instead of hardcoding domain-specific checklists in Circle.
- **`RemoteBot` restart-surviving pending approvals and conversation `cacheKey`.** Blocking approval requests persist across host restarts, resume only the matching open request when approved, and avoid resurrecting requests already closed on rejection. `RemoteBot` also passes the conversation ID as `cacheKey` and marks the final chat message for prompt caching.
- **Terminal turn cost display.** Turn summaries in the terminal display the turn cost (`N/A` when unpriced; omitted for subscription connections).
- **Crash-safe session deletion and session-scoped pasted image cleanup.** Pending file deletions are recorded in `pending-deletes.json` under a private lock before deleting a session and retried on the next startup (corrupt JSON is preserved as `.corrupt-*`, while non-parse I/O errors fail without renaming). Unsent pasted images are tracked per session across stash/yank cycles and removed only when discarded, overwritten in the kill buffer, sent, or deleted with the session.
- **Continuation cursors for `list_mcp_resources`.** Resource listings accept an optional `cursor` and return a continuation notice after each 10-page batch instead of silently dropping page 11+.
- **Windows MSI upgrade CI check and macOS restart-handoff diagnostics.** CI now verifies in-place upgrades from the released `1.28.2` Windows MSI to `1.30.0` preserve user data and SQLite schema, and macOS restart handoff logs failure diagnostics.

### Changed

- **Removed self-imposed caps and silent truncations.** Tool outputs, pruned tool results (full text saved to `/large_tool_results/<24-hex>.txt`), fallback command output, job reports, hooks, `headersHelper`, local tools, `web_fetch`, browser snapshots, terminal wait output, `env_precheck` / `precheck_reads` (keeping the read-only command gate), CI failure logs, verification evidence, schedules, console records, session search, input history, post-compaction file lists, compaction quotes (disclosing the history file path when omitted or unplaceable), `@file`, `@import`, rule directories, auto-memory, task artifacts, workflow agent/command/fan-out/log counts, `native_tasks_wait`, `glob`, preloaded skills, `planTail`, Hub component and approval card lists, `/knowledge list`, session names, message-index summaries, and model/network/UI error messages are no longer silently truncated. Removed the 20-turn consecutive background-job wake limit (`CIRCLE_JOB_WAKES`) and the 25-second foreground `sleep` refusal. Raised command and script timeout ceilings from `600s` to Node.js's 32-bit timer ceiling (`2,147,483`s). Concurrent folder walks are queued (at most two active walks, with each walk's timer starting after acquiring its slot). Retained bounds are external/protocol limits or disk-backed preview windows that disclose the full-text path.
- **Tool Batch A pack discovery and knowledge reads.** Circle uses `list_packs` (with `detail: true` during local-tool sync), `list_nodes`, `read_reference`, `search_knowledge`, and `get_operation` with cursor pagination, unified `complete` / `pending` / `error` envelopes, atomic rollback on interrupted pack installs, and explicit error reporting when a pack declares `has_local_tools` without returning `local_tools`.
- **Mirrored `personal-sync` contracts and capability-driven sync.** Mirrored Hub sync schemas under `src/data/knowledge-sync/v1/` are refreshed from `circle-platforms/circle-hub` `f3cbbdc3655429dab89ad470a46e23d89ef3561c`, with Circle-owned local-only object definitions moved to `src/knowledge/local-objects.ts`. Circle reads `sync.versions[].object_kinds` from discovery, defaults absent `object_kinds` to `pack_manifest` (always projecting local snapshots), uploads and folds only declared kinds without deleting undeclared local items, removes retired `mcp.capabilities` discovery parsing, and hides sync or sharing controls not available on the server.
- **Scoped secret redaction and raw outputs.** Only active vault secrets expanded into the current call are replaced by `%NAME%`. Heuristic `***` masking, `redactRuntimeOutput`, `redactGitHubCredentials`, and `Bearer [REDACTED]` rewriting are removed so device, host, workflow preview, precheck, and CI outputs stay raw.
- **Desktop and terminal updates.** Bare `Esc` pauses a waiting goal on desktop (while preserving panel close, draft clear, and IME guards); `src/pricing.ts` uses nullish coalescing (`??`) so explicit zero cache prices bill as `0`; managed command logs keep a single copy in `run-<n>.log` (retained for 7 days after exit); auto-mode external read exclusions add `auth.json`, `.credentials.json`, `*.key`, `.npmrc`, `.pypirc`, and `.kube`; conversation lists sort by `sessionOrderAt`; empty states center on both axes; `workspaceCall` normalizes `DesktopError` IPC rejections.
- **Adopted `circle-design` `0.24.0` and updated dependencies.** Pinned `circle-design` to the published `v0.24.0` release (`copyClass({ xs: true })`, `KV_PARTS.mono`, rewritten certificate warning page), upgraded `glob` to `15.0.14` (`path-scurry` `4.1.8`) in the root package (#741), and updated `minimatch` (`11.0.31`), `@isaacs/nonrecursive-glob-match` (`1.1.14`), and `brace-expansion` (`5.1.6`) in root and `apps/desktop` lockfiles (#740).
- **Test suite and dead-code overhaul.** Replaced obsolete unit tests and pure element checks (moved to `circle-design`) with replay rows under `tests/rows/` (12 JSON files, 565 rows, including 93 `desktop-runtime` rows), 6 consolidated story files under `tests/story/` (34 stories, alongside updated `step-*.test.ts` suites), workbench screen suites under `apps/workbench/test/` (13 `.test.ts` files, 54 tests, 64 `*-ui.mjs` scripts), 58 desktop `.mjs` test scripts, and WeCom adapter checks (48 unit tests + paired check). Removed confirmed unreachable code and updated CI workflows (`release.yml`, `check.yml`, `workbench.yml`).

### Breaking Changes

- **Retired Tool Batch A aliases.** Replaced `list_task_packs` and `get_nodes` with `list_packs` and `list_nodes`.
- **Pre-1.29.0 session databases are refused on open.** Databases with `user_version < 5` or missing 1.29.0 columns fail before switching journal mode to WAL (leaving the file untouched) and ask you to open them once with Circle 1.29.0 first. On Windows, uninstall 1.30.0 before installing 1.29.0; your data folder is preserved. Databases already at 1.29.0 upgrade cleanly.
- **Removed obsolete migrations, compatibility formats, and `loop_guard`.** Removed legacy `mcp_servers` array migration, legacy `hooks.json` / `legacy: true` / `--approve-hooks` support, pre-`mcp__` approval rules, `migrations.json`, v2 JSONL session import, `context_projections` reads, pre-1.29.0 SQLite `user_version < 5` rewrites, legacy Hub placeholder backfill, Electron `safeStorage` credential migration, legacy skills migration banners, `src/middleware/loop_guard.ts` (`CIRCLE_LOOP_*`), pre-1.27 `session_goal` compatibility parsing (unreadable goal rows now error explicitly), and the 20-turn `CIRCLE_JOB_WAKES` wake limit.
- **Retired Hub structured `/memory` subcommands.** Removed `team`, `personal`, `loaded`, `write`, `edit`, `enable`, `disable`, and `delete`; only `/memory refresh` remains alongside file-memory `/memory`, `add`, `remove`, `open`, and `auto`.
- **Renamed `RemoteBot` and `env-precheck-contract@2` fields.** `mindmap` / `mindmaps` / `mindmapNames` rename to `file` / `files` / `fileNames` (with SQLite `conversation_meta.mindmaps` renamed to `files` on open), `autoid` renames to `item_id`, and `env_precheck` uses `env-precheck-contract@2` (`name` instead of `title`/`title_zh`, `auto_fix.summary` instead of `summary_zh`, `not_read` severity, default layer `pre_run`) with pack-declared checklists.
- **`personal-sync` mirror alignment and default synced kind.** Sync schemas cover wire object kinds only (local-only object definitions live in `src/knowledge/local-objects.ts`), and absent `object_kinds` defaults to `pack_manifest` rather than all local item kinds. Removed content scanner `src/knowledge/portable/scan.ts`.
- **Narrower secret redaction scope.** Only active vault secrets expanded into the current call are replaced by `%NAME%`; heuristic masking and token rewriting are removed.

### Fixed

- **Non-blocking background `list_packs` sync (#675).** Background pack discovery no longer blocks startup, integration reload, or queued desktop commands; terminal status reports syncing state while `list_packs` is in flight.
- **MCP reload sign-in race fixes and password-change notice ordering.** `McpManager.load()` merges sign-ins that settle during an in-flight load instead of overwriting them with stale `waiting for sign-in in the browser` status, tracks pending sign-ins dynamically across reloads, and replaces the prior server entry before merging a settled reconnect. The `must_change_password` re-login path emits its browser sign-in notice before starting reload so it stays above the waiting row.
- **Capability-driven sync replaces retired single-item local share (#502).**
- **Neutral HTTP 404 model error messages.** Only structured model error codes or `404` with `param === 'model'` report `Unknown model`; other 404 responses show a neutral HTTP 404 notice with full expandable endpoint text.
- **Input, locking, and recovery races.** Fixed Kitty CSI-u input handling (ignoring `:3` release events and dispatching press/repeat for Enter, Esc, Tab, Shift+Tab, Backspace, Alt+Backspace, and Ctrl+A–Z), `withContinueLock` tail-abort cleanup, `RemoteBot` restart approval races (including blocking reject-then-approve not resurrecting a closed request), `pending-deletes.json` locking and non-parse I/O error safety, `esc esc` → `ctrl+y` → `ctrl+c` → `ctrl+y` pasted image persistence, TeX adjacent-fraction and `\sqrt` bracketing, and terminal screen-reader `storage` event syncing.

### Unverified

- **Windows** builds, installer/upgrade checks, and runtime/desktop tests were not verified in this release.
- **Intel macOS** (`darwin-x64`) builds and native desktop journeys were not verified in this release.
- **`kimi-k2.5` and `kimi-k2.6`** live API requests (including thinking mode) were not verified in this release.

## 1.29.0 - 2026-12-28

### Added

- **Formulas in replies are set.** The desktop application draws TeX, and the terminal writes it in Unicode, or as it stood where Unicode has no form for it. Amounts of money, variables and code are left alone.
- **The code font can be chosen** under settings › appearance: IBM Plex Mono, the system's, JetBrains Mono, Geist Mono or Source Code Pro, for code blocks, terminals, diffs and the editor of the desktop application.
- **Circle for Windows has a shortcut on the desktop and a folder in the Start menu**, and its icon is sharp at every size.

### Changed

- **Headings in replies are closer to the size of the text.** One of the first level was twice as large.
- **Accessibility support is one switch** under settings › appearance, in the place of `terminal screen reader`. Until you set it, it follows what the system reports.
- **Commands may name a certificate or key in a folder of the run's own.** `openssl req … -keyout key.pem -out cert.pem` was refused everywhere for the names alone, and a script for a TLS server could not be tried. The refusal says now where that folder is; it is made empty, only you can read it, and it goes when the run ends. Everywhere else, `/tmp` included, these names stay refused, and so does every other credential name. macOS and Linux only. See [Credential files](docs/security.md#credential-files).

### Fixed

- **`grep` and `glob` end in a folder of any size.** They read the names of all its files first, and a search of a home folder with millions of files used up the memory and ended Circle. They stop after 200,000 files and folders or 60 seconds now, hand back what they found, and say that it is a part. Other work goes on while files are read, and a named pipe is no longer waited on.
- **A subagent whose response is cut at the output limit goes on.** The cut ended it, and a file it was writing at that moment was lost with its work so far. It is told now that the response was cut, and goes on in its own conversation; the fourth cut response in a row still ends it. In a conversation of yours nothing changes: you send a message to go on.
- **`<br>`, `<kbd>`, `<sub>`, `<sup>` and footnotes in replies are read.** A line of dashes under a paragraph no longer makes a heading of it, a task in a list has one mark, and the page of a skill no longer shows its front matter as a heading.
- **Turning the Hub extension on or off comes to an end.** The window stayed at `enabling extension`, and the extension could not be turned off right after a start.
- **On Windows a workflow can be resumed right after it was stopped**, and an upgrade puts the new files in place before it removes the old ones.
- **The desktop application checks a file of the workspace again once it is open**, before it reads it: a folder that is changed for a link at that moment gives nothing from outside.

## 1.28.2 - 2026-12-28

### Changed

- **In auto mode the desktop application's `read_file` reads plain text files outside the workspace**, such as one your own instructions name. It refused them, and the model read them with a command, which that mode does not ask about. Credential names, the folders `.ssh`, `.aws`, `.gnupg`, `.git` and `.circle`, and Circle's own data stay closed; the other modes, searches, pictures, files for MCP tools and writes are as before. See [The workspace boundary](docs/security.md#the-workspace-boundary).

### Fixed

- **The time of a background job goes on while its step reports nothing.** In the desktop application the row of a job, of a workflow's agent and of a background subagent kept the time of the last thing that happened: `0s` for a step that had been running for minutes.
- **The data folder of Circle (beta) and of the first desktop application cannot be granted to the model either**, on Windows and Linux too, nor the one `CIRCLE_HOME` names, nor any of these folders by its second path on macOS (`/System/Volumes/Data/…`).
- **The WeCom bot uses axios 1.22.0**, which closes a fault that could send a request to another address.

## 1.28.1 - 2026-12-28

### Fixed

- **`grep` counts every alternative in a very long line.** For `cookie|header` it gave the number and the places of the first word alone.
- **The record of an answer has the thinking depth that its request carried.**
- **A result that is kept in a file says that a command cannot open that file.** Only `read_file` and `grep` know its path.
- **`/goal` and `/loop` with Chinese right after them are commands**: `/goal把测试修好` was sent as an ordinary message and did one turn. A short goal is shown whole in the line of the input box, with the files it names: `implement @plan.md` was shown as `implement…`.
- **What is piped into `circle -p "/goal TEXT"` goes with the first turn of the goal.** It was made part of the goal: repeated in every turn and every review, and refused over 8,000 characters.
- **The last line of `circle -p --verbose` counts the reviews of a goal too.**
- **What is pasted while the page of a workflow or a job is open goes to the input box, and the page closes**, so that `enter` sends it. The text was in the box, but the page took `enter`.
- **Going back in the session tree of the desktop application keeps the loops of the conversation**, and a goal that this pauses says so. The loops ended without a word, and the goal said that you had left the conversation.
- **The model is told that a cleared goal is over also after `/tree`** to another branch and back.
- **The menu of a conversation in the desktop application says that a goal or a loop keeps it from being archived**, and a refused archive is said in Chinese where the interface is.
- **The desktop application shows that a turn is under way also in the later turns of a goal.** The row was missing until the model had written something.
- **`grep` gives the full path of a file in the temporary folder of a run**, which `read_file` opens as it is.
- **A conversation is no longer left without a title.** When the model gave none, the desktop application left `new session` in the list for good and wrote `title failed` into the conversation. The start of the first message is the title now, Circle asks once more after the next turn, and the reason goes to `logs/runtime.log`. The terminal does not write the line either. A conversation that was left without a title gets one when it is opened. A message or a `!` command that is sent while a conversation waits for its title does not become it, and a conversation started with `/goal` is named after the goal and not after `Work toward this goal`.
- **Web search uses the provider's own search on more connections**: both addresses of the Bailian Token Plan, all models of Bailian that have it (a list in Circle left out `qwen4-max`, `glm-5.4` and `deepseek-v4.1-flash`, for example), and `deepseek-v4-pro` on DeepSeek's OpenAI address. Models of Bailian without it go straight to DuckDuckGo. Kimi Coding, which was asked each time and never searched, uses DuckDuckGo first and its own search service where that does not answer.
- **When DuckDuckGo limits the machine, the search says so and for how long**, instead of `connection failure … CAPTCHA`. Circle asked its second address at once and both again with the next search; it now leaves it alone for five minutes, and starts two searches there 0.5 to 2 seconds apart.
- **A provider's own search has 360 seconds instead of 30**, because on a hard question `qwen3.8-max` needed up to 263 and `glm-5.4` up to 239. The answer is streamed, and the row of the search shows what the model is looking for; the desktop application says `searching the web` where it said `1 tool running`. Bailian, which searches nothing and says nothing when an account searches too often, is asked once more before DuckDuckGo is. A search that waits for another one's first try is no longer failed for the time it waited.
- **The sources that the answer of a search names come first** in what the model reads. It was given the first five of up to fifty, whatever the answer said.

## 1.28.0 - 2026-12-27

### Added

- **A goal is in view while it holds.** In the terminal a line above the input box says `goal active` or `goal paused` and for how long the goal has been at work; at the right end of the box's top edge stand the goal in a few words and what to press or type next, such as `esc pauses` or `/goal resume`. In the desktop application the goal is a card of the overview, and a row above the message box while the overview is closed or has no room, both with buttons to pause, resume, edit and clear it. Session loops are shown there too, with the time of the next run. See [Goals](docs/usage.md#goals).
- **The model pauses, resumes or changes a goal when you ask it to**, with a tool of its own. It cannot set, clear or complete one, and it resumes one only in a turn that read a message of yours.
- **A paused goal can be changed.** `/goal edit TEXT` and `/goal edit --budget N` keep its turns, tokens and time.
- **`circle -p "/goal TEXT"` works toward a goal without a screen**, for as many turns as it needs, and exits with `0` only when the goal is complete, which one that reached a limit written in its text is too. `/loop` is refused there, with exit code 2, and used to be sent to the model as text. A schedule can have a goal as its prompt too, for the four hours that a scheduled run has. See [Print mode](docs/cli.md#print-mode).
- **The number of subagents of a workflow that work at once can be set**, from 1 to 256, in the desktop's settings → workspace → workflows, or as `workflow_agents` in `settings.json`. It is still six when you set nothing. `CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS` wins over it, and the page says so.

### Changed

- **Whatever stops a goal before its end pauses it, and says why.** `esc` or `ctrl+c`, closing Circle, going to another conversation in the terminal, a refused key or a used-up quota, a hook and a spent budget do so, and `/goal pause` now stops the turn the goal works in as well. Only `/goal resume` goes on with it, or the model when you ask; with a spent budget it is raised first, with `/goal edit --budget N`. A goal of an earlier version is kept: its conversation opens with it paused, as before, and goes on in the same way.
- **`/goal TEXT` is refused while another goal is active**, and the line goes back to the input box; it used to replace the goal. A paused one is still replaced. `/new` removes the goal and the loops of the conversation it leaves, and says so in both.
- **More words are commands of `/goal`**: `status` and `edit`, and `stop`, `off`, `reset`, `none` and `cancel`, which clear the goal as `clear` does. A goal that starts with one of them is written `/goal -- stop the memory leak`. A goal has at most 8,000 characters; the rest goes in a file that it names with `@`. A file given beside a goal on the command line is named in it in the same way, and its text does not count.
- **The review of a goal is the conversation's own next request**, so an endpoint that caches prompts reads most of it from there. It comes after each turn, a look at the background jobs included, also while jobs that the model started still run, so a server that is left running does not hold up a goal that is met. A goal whose remaining work needs the result of a job waits for it: the end of a job starts a turn that reads what it printed, and if none ends a turn looks at the jobs after 30 minutes (`CIRCLE_GOAL_CHECKIN_MINUTES`), then after one hour, and every two hours from then on. The line above the input box and the desktop's card say which job the goal waits for and when it looks next. A budget counts what no cache gave, and also the subagents that work for the goal and the compactions, so the same number lasts longer than before; when it is spent, the model says once what is done and what is left.
- **`/jobs` lists the goal and the loops too**, and `ctrl+k` there pauses the goal or stops a loop with the check it is running. `/loop` gives the times of this computer's clock.
- **Programs are told of goals.** `--mode json` has a `goal` event, and in RPC mode `agent_settled` comes only once a goal that a prompt resumed has ended or paused.
- **A workflow's step says that it is being done only while it runs.** In Chinese its name begins with `正在`: `正在编写 06 号` is listed as `编写 06 号` while it waits and once it has ended, in the terminal, in the desktop application and in the run's output.
- **In the desktop application `esc` does one thing at a press.** It pauses a goal only while the goal works, in a turn or a review. Closing a panel, the search or a list, clearing a draft, or pressing it while the goal waits for background jobs no longer stops the goal; its buttons do that at any time.
- **A goal sends one notification of the desktop application**, when it is met, cannot be met or pauses by itself, with the reason, instead of `Circle finished` after every turn. The end of a turn that you started yourself is announced as before.
- **In `auto` mode the desktop application installs a required update only once nothing is at work**: no turn, goal, loop or background job. It is downloaded meanwhile, and **restart to update** installs it at once. It also waits until nobody has used the window for five minutes.
- **What a typed command answers stays in the conversation** of the desktop application, also when the turn stops or the next one starts.
- **`grep` gives the paths of the project without a leading slash.** The other file tools read such a path from the root of the computer, so a model that passed one on found nothing.

### Fixed

- **A goal goes on after an outage.** A lost network, an overloaded endpoint, a rate limit, a computer that slept, and an answer that was empty or broke off used to pause it until somebody came, and so did a connection lost while the conversation was being compacted or a network that went down in the middle of an answer. Its next request is now made after 1, 2, 5, 10 and 30 minutes and every 30 minutes from then on, and the line above the input box says on what it failed and when it is tried again. A turn in which nothing was answered does not count toward a limit such as `20 turns at most`.
- **The model hears that a goal goes on, is cleared or has ended.** After a pause and `/goal resume` it still read that the goal was paused, and after `/goal clear` or `/new` the end of a background job made it go on with the goal, for up to twenty turns. Such a job now waits for your next message, and so does one that ends after `/goal pause`.
- **What you type right after `/new` goes to the new session**, also while that one is still opening and in the middle of a line.
- **A session with a goal and no message yet is listed**, and is not removed when Circle starts.
- **A goal whose Circle ended unexpectedly says so**, instead of that Circle was closed. Where the desktop application starts its stopped runtime again by itself, the goals of all conversations go on, once, and each conversation says so. The model is told that the background jobs from before are no longer followed. The time that a goal has been at work is saved every five minutes, so little of it is lost.
- **A conversation that a terminal has taken over is view only in the desktop application**, also when it had been open there before. A message sent to it used to vanish; it now stays in the box. Within seconds after the terminal has closed it the conversation can be used again, and its goal is in view. Settings and secrets can be saved meanwhile.
- **`shift+tab` on a button of the desktop application goes back to the control before it**, and changes the approval mode only from the message box or where nothing has the keyboard.
- **A `/goal` line that is refused goes back to the message box** of the desktop application whatever refused it, also in a folder that is not trusted or is gone.
- **A goal and its background jobs outlast the sleep of the computer.** In the first seconds after it woke, opening another conversation or starting another Circle could stop them without a word. A conversation that another Circle does take over says so and keeps what you type, and once that one has left, it goes on with its goal.
- **Text pasted after `/goal` or `/loop` in the desktop application belongs to it in full.** The goal was only the mark that stands for a long paste. Files attached beside the box go to the model with the goal's first turn; a loop takes none, says so and leaves the line in the box.
- **Messages that wait when a turn is stopped in the desktop application are sent next**, one turn each, as in the terminal. They were lost.
- **On macOS notifications also come while the window is closed**, and a click opens the conversation.
- **`esc` that ends the word an input method is composing** no longer closes the panel beside the conversation.
- **A conversation that is open tells the model the number of workflow agents that is set now**, not the one from when it was opened.
- **After a compaction files that no longer fit are left out** instead of ending the turn with an error.
- **A turn of a goal that Circle was closed in is not taken up again** once the goal has been cleared.
- **A goal no longer stops for one review that cannot be read.** An answer with words around its verdict or with unescaped quotation marks in it is read, and one that breaks off or that is no verdict is asked for once more. If that one cannot be read either, the goal goes on as not met yet; only three such reviews in a row pause it, and the line says so and names `/goal resume`. What the model answered is kept with the conversation, up to 2,000 characters.
- **The cursor does not jump about while a conversation scrolls**, in a terminal that draws in the middle of a frame. It is hidden while Circle writes the rows and is back in the input box after them.
- **A search with `grep` that finds nothing says when only the case differs**: how many lines would match if it did not count, and how they write the text. A model that looked for `QUIC` took a list with `Quic` in it for one without.

## 1.27.1 - 2026-12-27

### Fixed

- **The desktop application reads the files of installed skills.** `read_file`, `grep`, `glob` and `ls` refused the pages and scripts of a skill that the conversation has, and the model had to print them with a command. It reads them now and still changes none. The file tools also write in the folder that a run has for its temporary files.
- **A subagent may read and write what its conversation may.** In the desktop application it was refused files that the conversation had, with a reason that was not the right one.
- **A large text file is read by its lines in the desktop application.** A file over 4 MB was refused whole, also where a few lines were asked for. Only an edit of one is refused now, and the answer names the size and the limit.
- **An expanded workflow among the background tasks uses the whole width of its card.** Its phases and agents began far in from the left, and their names were cut short.
- **The wheel scrolls the list of providers.** In a dialog of the desktop application the open list of a choice stood still under the wheel and the trackpad, so of 36 providers only the first twelve were in reach without the keyboard. The same holds for every other such list in a dialog.

## 1.27.0 - 2026-12-26

### Added

- **Use your OpenCode Go plan.** `OpenCode Go plan` in setup, `/login`, `circle --init` and the desktop connection form asks for your key and nothing else, checks it, and lists the plan's models by name. Circle asks each model through the API that the service lists for it, also when you change the model in the middle of a conversation. Models that train on what they are sent are marked and stand last. `OpenCode · pay as you go` is the same without the subscription. See [Use your OpenCode Go plan](docs/models.md#use-your-opencode-go-plan).
- **`/usage` shows how much of your plan is used**: the five-hour, the weekly and the monthly limit and when each resets, then this session's requests, tokens, cache hit rate and, where calls have a price, cost. In the desktop application the overview has a card for it, which `/usage` opens. When a limit stops a turn, Circle says which one and when it resets, and does not ask again until you do. Only OpenCode Go says how much is used; for a ChatGPT plan `/usage` in the terminal names the page that does.

### Fixed

- **MiniMax M3 thinks before it answers.** On Messages it thinks only where a request turns that on, and Circle sent it a depth instead, which it ignores. Circle now turns it on, also at MiniMax's own address, and leaves to the model for how long it thinks: it has no depths to choose from, and its answer has more room, because its thoughts count toward the same limit. The same holds for any other model on Messages whose catalog entry has a switch for thinking and no levels, except at Bailian, where nothing changes.
- **Circle names itself to model services.** Requests carried the name of the library they were made with; `User-Agent` is `circle/<version>` now, on every connection.
- **The check of a goal has room to think.** It had room for a short verdict alone, and a model that thinks before it answers could use all of it: the goal then paused with `model output limit reached`. A model that decides itself for how long it thinks is asked for the verdict without thinking.
- **A key goes to the address it was saved for.** With two Circles on one data folder, `/models` in the one still open sent the key of the connection saved in the other to the address before it; it says now that the connection has changed. A side vision model that is changed in the files gets its own key. After a ChatGPT sign-in, choosing OpenAI no longer offers to keep the key of the provider before.
- **An OpenCode key is masked** where Circle masks other keys, such as in the output of your own `!` commands.

## 1.26.9 - 2026-12-26

### Changed

- **Deleting a conversation removes more of it.** Its pictures and screenshots, the folders of its workflow runs, the logs of its commands and terminals, its very long tool results, the messages that summaries replaced and the records of the tasks it started go with it, and in the desktop application the conversations of those tasks too. This cannot be undone. What another conversation names stays, and so do a task's conversation in which you took part yourself and every file that a task changed; what is shared with a copy made with `/fork` or `/clone` goes with the last of them. Archiving removes nothing.
- **The log of a command is removed a week after the command ended.** The conversation keeps the output it shows. The desktop application kept the output three times and now keeps it once.
- **In the desktop application a workflow's subagent opens beside its run.** Its page says which run and phase it belongs to, and it can be stopped alone.

### Fixed

- **A saved secret no longer reaches the model where its value comes back**, such as in a file, in what a command prints, in what a server says or in the parameters of its tools. The model reads `%NAME%`, and a program still gets the exact value: also where a hook rewrites a call, a search looks for the value or a line is taken back. The values stay out of the list of processes for your own commands too. The few cases in which a part of a value can still be read are in [Known issues](docs/known-issues.md).
- **Deleting a long conversation is quick.** Every deleted message looked through the whole table: 1,000 messages beside 20,000 others took 6 seconds and take 0.1.
- **A second ctrl+k in the terminal no longer ends Circle** while the conversation on screen, which the first one deleted, still started its MCP servers.
- **Quitting while a conversation is being deleted ends without an error** in the terminal.
- **A summarized conversation can be imported on the computer it was exported from.** Where an instruction file had been read in it, every turn failed.
- **The log of a terminal is read whole** when what it printed has one of the line separators of Unicode in it.
- **The record of operations opens again** when the process id of the Circle that had it last belongs to another program now.
- **Selecting with the mouse keeps up in a long conversation.** Every cell that the mouse crossed laid the whole conversation out anew, and the output of a `!` command, a long notice and the reply being written were wrapped again each time: with a few long outputs on screen one step took over half a second. A drag now draws the selection on the frame that is there, and a frame lays out again only the texts that changed, so typing and scrolling are quicker there too.
- **A deeply indented line with full-width punctuation no longer hangs Circle.** Where the indent left one column, a wide character and the closing mark after it were moved on to a new row for ever, until the memory ran out: eighty blanks and `（括号）` in a window of 80 columns were enough, and the conversation hung again when it was opened.
- **Resizing the window does not freeze a long conversation.** Every width on the way of the window's edge laid the whole conversation out: with three long outputs, 30 widths took almost 6 seconds. Where a layout takes longer than a frame, the conversation now keeps its rows, cut to the window, and is laid out once when the edge stands still. The input box and the footer follow at once.
- **ctrl+o and ctrl+t lay out only what they fold.** They laid out every message again, also those without tool output or thinking, which took over a second in a conversation of long answers.
- **A long reply is written with less work.** Each piece that arrived laid out the reply from its first character; now only the paragraph it falls in is. The results that are in are no longer laid out again while another call of the same message runs, and with find open only the rows that changed are prepared for the search again.
- **A conversation at work does not hold up another one.** Every message saved in one conversation, in this window or in another Circle, made the next frame of the others read their whole history from the disk again, and that of all their subagents: almost 0.1 seconds with 70 subagents. Now only what that message changed is read. One step of one subagent also rebuilt the rows of all that the conversation ever started.
- **The pages of a device, a background job and a subagent keep up with typing and scrolling.** Every frame drew three screens of a device's console and worked out its colours for each character, about 30 ms for a key in a wide window, wrapped the whole end of a job's output again, and laid out what a subagent was writing from its start. Now only the rows in view and the lines that are new are worked on. The page of a workflow run no longer reads the records of all the other runs every two seconds.
- **A background job with a long last line no longer slows down every key.** The line under the footer was cut to its width one character at a time and measured again after each, about 30 ms for a job that prints long lines of JSON.
- **`/tree` and `/resume` answer at once.** Every key in `/tree` measured the whole text of every answer in the list, and `/resume` read the first reply of all sessions of a title again for each of them, about a second for 200 sessions with one title.
- **A card with a very long line does not slow Circle down while it waits.** The text to approve was wrapped again six times a second and on every key: an edit in a one-line file of 200 KB kept the screen busy for half the time. What the card shows is as before.
- **Typing has no pauses.** `@` read all the folders of the project again for every character, and now once for a word and again after two seconds. Text that arrives at once, from an input method, dictation or a terminal that does not mark a paste, drew the whole screen for every character. ctrl+u copied the whole draft for every character of the line.
- **`@` can be used in a project with a folder that Circle may not read.** The first character that searched the project by name failed with an error that nothing caught.
- **The welcome is not looked up again while it is far out of view.** Every saved message read the skills and commands of the folder and listed its sessions, also with the welcome far above the view. Now a saved message does that only when the welcome is less than two screens above the view or find is open. It is up to date in the frame that shows it again, and a selection stays on its text when the welcome gets higher.
- **Less work before each model request.** The whole conversation was taken apart character by character several times at every step. The counts and the requests are the same.
- **`/export` and `/share` with a subagent's page open write the whole conversation.** They left out `!` commands that were still running or had been stopped, and afterwards a command could stand twice in the conversation.
- **Results are drawn again when an extension that draws them is turned on, reloaded or turned off.** Those already on the screen kept the rows they had.
- **A device's page shows the colours that a device names by number.** Text and backgrounds in one of the 256 colours (`38;5;n`), which prompts, editors and monitors use, were drawn without any colour. Both, and full RGB colours, are now drawn in the nearest of the theme's sixteen colours of the same hue; faint tints become a grey. Plain, black and white text takes a grey that reads where it was hard to see, such as on green, yellow or cyan in a dark theme and white text in a light one.

## 1.26.8 - 2026-12-24

### Changed

- **Every model is sent its own reasoning back.** A model that works through tool calls goes on from what it has worked out, instead of working it out again before each call. On Chat Completions only Kimi's endpoints were sent it, and another model with `"replay_reasoning": true`. It goes only to the address, the key and the model that wrote it, and an endpoint that refuses it gets the request again without it. `"replay_reasoning": false` for a model turns it off. See [Connect an endpoint](docs/models.md#connect-an-endpoint).

### Fixed

- **A conversation that Circle summarizes keeps what you asked for, word for word.** Your messages stand before the summary, up to a tenth of the window; a subagent and a workflow's agent used to go on from the summary's account of their task alone. The work goes on from the last tool result, which stays as it is, and is no longer started over. See [Compaction](docs/sessions.md#compaction).
- **A subagent whose context fills goes on with its work.** The reminder asked for a note in its next message, and a message without a tool call ends a subagent.
- **A conversation can change to DeepSeek in the middle of its work.** DeepSeek refused every request after the change, because the steps of the other model came without reasoning.

## 1.26.7 - 2026-12-24

### Changed

- **A command of a workflow is shown with its values.** The page of a run printed the names of the options and, for nearly every value, `…`: `open-merge.ts --hub … --open … --plans … --batch 22`. It now prints the files, the folders, the model and the numbers. What may be a secret stays hidden: the value of an option that names one, a text that calls itself one, a long run of letters and digits, and the login and query of an address. The value of a saved secret was and is `%NAME%`.

## 1.26.6 - 2026-12-24

### Added

- **The record of a workflow run says how far it is.** `run.json` in the run's folder is written anew whenever a subagent has ended, with the state, the times and the error of each; it was written only at the start and at the end. Every line of `journal.jsonl` now has its time. A run that was going when Circle was killed is listed as stopped once its conversation is open again, with the agents that had ended. See [A run's files](docs/workflows.md#a-runs-files).
- **The end of a workflow run says how many of its agents gave no result.** The model reads it before the result, and the run's line in the conversation ends with it, as in `3 of 40 agents without a result`. When all of them handed one back, neither says anything of it.

### Changed

- **A workflow's agents wait an outage out.** A rate limit of ten minutes, or some four minutes without a network, ended every agent that had a request out, and its work was lost with nobody there to start it again. Such a request now waits for up to two hours after its first failure, for a rate limit, an overloaded service and a lost network, and goes on where it was. `CIRCLE_WORKFLOW_PATIENCE_MS` sets the time; `0` keeps the limits of any other request. A used-up quota and a refused key still end it at once, and so does a failure of that one request alone after its usual retries. See [When a request fails](docs/models.md#when-a-request-fails).
- **A failed tool call says so in its first line** where the interface has no field for it, on Chat Completions and the Responses API: `Failed (exit code 1)`. The model had to find the exit code in the last line. The stored conversation and the screen do not have the line.

### Fixed

- **The loop reminder leaves alone what is no loop.** The same command counted as repeated although the agent had changed a file since it last ran, as a check after each edit does, and reading on in a long file counted as reading without a plan. A subagent, which has nobody to ask, is no longer told to ask the user.
- **An agent that has spent its model requests is said to have done so.** A workflow's agent with `maxTurns` that handed nothing back was reported as `did not fit its schema after 1 try`. The report is now `used all 100 model requests (maxTurns) and handed back no result`.
- **An agent near its last request is told how its result gets back.** The reminder said that what it had said by then is kept, which does not hold for an agent whose result is a call of `structured_output`. It now tells such an agent to keep a request for that call.
- **The welcome screen lists only the instruction files that the session has read,** without those that `instructionExcludes` or `--no-context-files` leaves out.

## 1.26.5 - 2026-12-23

### Added

- **A build says which commit it was made from.** The welcome screen, the top row, the desktop application's about page and the version that MCP servers and a Hub are told carry it, as in `1.26.5+0c47b795`. `circle --print-build` prints the full commit, and whether the sources held uncommitted changes, without opening a session or touching the data folder. `circle --version` still prints the version alone. See [Which build this is](docs/cli.md#which-build-this-is).

### Changed

- **`replay_reasoning` knows Alibaba Cloud Model Studio.** With this setting a model is sent its earlier reasoning back, and does not start each tool call without what it had worked out before. `qwen3.8-flash`, `qwen4-max` and the other models that keep it by default need no more than that; for another one, such as `qwen3.7-plus`, the request now also asks Model Studio to keep it. It stays off unless you set it: in two rounds of four real tasks the work took 41% and 25% less time with it, and readers who did not know which was which preferred the work done without it in five of eight pairs. See [Connect an endpoint](docs/models.md#connect-an-endpoint).
- **`read_file` says when the file goes on.** An answer that ends at 2,000 lines, or at the 75,000 characters it now holds at most, says which lines it has and where to read on. A longer one used to be put aside in a file, and the model got its first 1,600 characters. A tab now stands between a line's number and its text, so that the blank is not taken for indentation.

### Fixed

- **`edit_file` puts the new text in as it is written.** A new text with `$'`, `$&` or `$$` in it, as at the end of `grep -c 'READY$'`, brought parts of the file with it, and the answer said that the file was edited.
- **A secret in a background command no longer reaches the model.** A background job without a description was titled with the command as it ran, the secret's value in it. Reminders about running jobs sent that title to the model, and the job list showed it. The title, and the refusal of a command that starts with a long `sleep`, now name the secret instead, as the approval card does.
- **A secret in a command no longer shows in the process list.** A command that a saved secret's value went into was an argument of the shell, which every process of the computer can read. The shell now reads it from a pipe of its own, for the model's commands, a workflow's and a bot's, and a script run with `skill_run` gets such arguments the same way. On Windows the command line of `cmd.exe` still shows it. See [Secrets by name](docs/security.md#secrets-by-name).
- **A search of one file says when it did not look into it.** For a file over 10 MB, a binary or credential file and a path that does not exist, `grep` answered `No matches found`. Its description now says that it reads `|` and `.*`, and no longer sends the model to `rg` in a shell.
- **Answers keep their reasoning when older tool output is shortened.** Reasoning that goes back to the model as text was taken out of every answer after the first shortened output.
- **What was cut is said where it was cut.** Of an answer over 80,000 characters the model now gets the last 800 beside the first 1,600, where a command says its exit code, and `grep` stops short of that with its notes. `glob` says how many paths there are when it lists the first 5,000 of them, and a tool call lost at the output limit is told how many tokens one response holds.

## 1.26.4 - 2026-12-23

### Fixed

- **An answer that breaks off is asked for again.** When the endpoint reports an error in the middle of an answer, Circle sends the request again instead of ending the agent. The time it keeps trying counts from the failure, not from the start of a long answer.
- **Two Circles that start at once both get their skills.** When another Circle with the same data folder has just put a skill of the hub in place, this one takes it as installed. A skill folder left without a readable `pack.json` is moved to the backup folder and installed again.

## 1.26.3 - 2026-12-23

### Added

- **A workflow's running commands say what they run.** The row of a running command shows the program or script, the tool it was asked for and its options next to the label, as in `tasks.ts next --label … --part 2`. Values stay hidden. Open the row for the process ID, time limit, output size and the latest lines of output.

### Fixed

- **A search pattern with `|` or `.*` finds its alternatives.** When no line holds such a pattern literally, the search reads it as alternatives and wildcards and says so.
- **The terminal is drawn less.** While the model works and while you scroll, Circle writes only the rows that changed and moves the others with the terminal, so a slow or remote terminal no longer flickers or lags.

## 1.26.2 - 2026-12-21

### Changed

- **Model requests share one retry limit across temporary errors.** Circle allows ten retries by default. Set `CIRCLE_MAX_RETRIES` from 0 to 15. A wait requested by the provider pauses the subagent's silence timer.
- **Ordinary subagents report failures to their caller.** After ten minutes without model output they stop. Workflow agents can restart up to five times after silence. All starts of the same workflow call share its five attempts to return a value that fits its schema.

## 1.26.1 - 2026-12-21

### Changed

- **Subagents show their task titles in the terminal.** Ordinary and workflow agents use the same title rules as the conversation. Thinking stays in the agent's record. Click the task, a background agent in the strip or a workflow agent to open it.

## 1.26.0 - 2026-12-20

### Added

- **A workflow run has a page of its own in the terminal.** `/workflows` opened one list of the run's phases with their agents under them, and a run of a hundred agents was a list of more than a hundred rows. The page has the run's phases on the left, each with its lamp and `done/total`, and the agents of the phase you choose on the right: those running first, then failed, waiting and done, each with what it is doing, its time and its tokens. `enter` or a click on an agent shows its record beside the list, as a subagent's page shows it, with the error that ended it and its other sends where it was started again. What you type searches the agents, `tab` lists only those active or failed, and rows and the band's words answer a click.
- **The run's row below the input box has a bar and a count, and a click opens the page.** `j3 workflow audit-routes  ██████░░░░░░ 5/8 · Audit · 3 running`.
- **The desktop application shows a workflow's run among the background jobs.** The run had no row there at all: the card and the mode listed commands only. Its row of the overview's card now says how many agents are done and its phase, and its card of the background jobs mode has the run's bar, its phases with `done/total` and the number that failed, and each phase's agents, those running first; a row opens that agent's conversation in the subagents mode.
- **`phase(title, { total })` tells the display how many agents a phase will run.** A script that starts its agents as places free up has started only a few at any time, so the count of agents done was a count against those started. With `total` it is a count against what the phase will run.
- **`maxDurationMs` limits the total time of one workflow agent.** `agent(prompt, { maxDurationMs })` counts milliseconds from the moment the agent takes a slot, through all its attempts. When they are spent Circle cancels the agent, waits for it to stop, frees its slot, and the call gives `null`, as for an agent you stop. `stallMs` is another limit, on how long the model may send nothing before the agent starts over, and an agent that starts over goes on spending the same total. The value is a whole number from 1 to 2147483647; any other value makes the call throw, saying what it got. Without the option an agent has no overall time limit, as before. Add or change it and a relaunch with `resume_from_run_id` runs that agent again, and those started after it. See [A script](docs/workflows.md#a-script).

### Changed

- **`circle -p` and RPC mode wait for a running workflow until it ends.** After its answer, print mode, and RPC mode when its input ends, waited for the model's background jobs for `CIRCLE_JOB_WAIT` seconds, 1800 unless set, and stopped what still ran, so a workflow that took longer was stopped with its agents. While a workflow runs and `CIRCLE_JOB_WAIT` is not set they now wait for the run to end, however long that takes; an interrupt still ends the wait. A `CIRCLE_JOB_WAIT` you set applies to every job, a workflow included. See [When Circle ends](docs/background-jobs.md#when-circle-ends).
- **The desktop application's Chinese interface writes durations in Chinese.** `12.4s`, `3m 5s` and `1h 2m` read `12.4 秒`, `3 分 5 秒` and `1 小时 2 分` in the turn's clock, the time a reply spent thinking, a reply's usage line, tool calls, subagents, background jobs, the clock of a compaction and a device console's quiet time. The English interface and the terminal keep the short form, and so does the runtime's own line in a finished job's notice, as in `j21 done · … · 7m 38s`.
- **Tooltips in the desktop application appear after 0.45 seconds of hovering instead of 0.3.** A control that takes the keyboard's focus still shows its tooltip at once.

## 1.25.0 - 2026-12-19

### Added

- **A failed turn's line in the desktop application has a button to go on with the turn.** **resume conversation** asks again from where the turn stopped, without running its finished tools again or sending your message twice. It is offered for a ChatGPT plan's usage limit, a rate limit, a used-up quota or balance, a spending limit and a network failure, until you send something or a turn runs, and only while going on is possible: not in a folder you have not trusted, and not when part of the answer had already come. See [When the runtime is slow](docs/desktop.md#when-the-runtime-is-slow).

### Changed

- **A workflow runs 6 agents at once unless you set another number.** It ran 16, or two fewer than the machine's processors where that was less, whatever the model endpoint allowed the account in a minute, and a run on a busy account had agents refused. `CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS` sets the number as before, from 1 to 256.
- **A failed turn's cause is written whole in the desktop application, and its buttons go by the cause.** The line cut the cause with an ellipsis, and opening it did not complete it. The cause now wraps and can be selected, and its `https` addresses open with a click. The arrow after it is there only when the endpoint or the runtime said more, and opens those words; what to check stands under it, not folded. **review connection** is offered for a used-up quota or balance, a spending limit, the network, a rejected key, another refusal with 403 and a ChatGPT sign-in that is missing or over, no longer under every failure, and **return to message** and the reminder every failure carried are gone.
- **Every screen of the desktop application is drawn with the parts of the Circle design library, now 0.23.0.** The window's frame, sidebar, top bar and pages, the six modes beside the conversation, the browser's and the terminal's screens, the changes mode, the settings dialog and the GitHub and Hub cards take their markup and styles from [circle-design](https://github.com/circle-platforms/circle-design). What you can see of it: a rule runs under the top bar; the rows of the sidebar are 32 px apart; in the changes mode a changed file's name takes its status colour, and in a mode 560 px wide or more the list stands beside the difference; the device console's last row is no longer cut off; the fields of the forms and cards moved by a few pixels.

### Fixed

- **A request that goes over the tokens Alibaba Cloud Model Studio allocates a minute is sent again.** Its 429 says `Allocated quota exceeded, please increase your quota limit` with the code `insufficient_quota`, and Circle took it for a used-up quota: the request failed at once, and in a workflow the agent ended. It is a rate limit that lifts within the minute, and is now retried as one.
- **A plan that the endpoint reports used up by its code is told as a used-up quota.** A 429 with the code `insufficient_quota` and words of its own, such as a Token Plan's `Your token-plan quota has been exhausted.`, was not sent again, but the terminal showed only those words, and the desktop's failure line and the kept turn took it for a rate limit, so the line offered **resume conversation** without **review connection**. The failed turn now carries the endpoint's `code` and `type`, and all three go by them.
- **Circle's start, a reload and a server's reconnect no longer wait for a Hub's local tools.** A Hub that connected and then did not answer its pack list held them for up to 30 seconds (`CIRCLE_MCP_TIMEOUT`), and the desktop's commands queued behind them. The tools are now read and installed in the background. The next turn still waits for that before it asks the model, so the model is offered what was installed, and a Hub that does not answer holds that turn for the same 30 seconds; nothing on screen says the sync is still going. See [Local tools from an MCP server](docs/skills.md#local-tools-from-an-mcp-server).
- **More of the turns that a limit or the network stopped are kept, so that they can be gone on with.** Circle keeps a request that has no answer, and sends it again when you change the model or the key, reopen the session or press **resume conversation**. It did not keep these: a ChatGPT plan's usage limit said inside an accepted stream, a limit someone set on spending, a stream that went quiet or a 408, 504 or 524 from the endpoint, and a ChatGPT sign-in that is missing or over. `circle -c` and the desktop's start go on once with a timeout, and `/login` goes on with a turn that a lost ChatGPT sign-in stopped. A kept turn that was refused before it started, as when the saved connection had changed elsewhere, was lost without a word, and now stays kept. See [A turn that was cut off or stopped](docs/sessions.md#a-turn-that-was-cut-off-or-stopped).
- **Connecting again on the same protocol keeps the thinking depth chosen for the conversation.** A new connection went back to the protocol's own depth unless a default depth was saved.
- **A new terminal in the desktop application takes the keyboard at once, and what you type before it is ready goes to it in order, or is reported as not sent.** Choosing **new local terminal** in the **+** menu closed the menu and left the keyboard to no one, so it went back to the **+** button when no shell was in front: the letters you typed were lost, and Space or Enter opened the menu again. A new terminal, a service and a restart now take the keyboard at once, whichever of the terminal's creation and its reply comes first. Characters typed alone or with Shift, Enter, Backspace, Tab and pasted text wait for the terminal and go to it first, in the order typed. Any other key, such as a shortcut, Escape or an Option or AltGr character like `@`, or a click or a field elsewhere, ends the wait and does what it would have done, and what had been typed is not sent: the terminal says so. Keys for a shell that has exited, or behind a write that has not finished within 5 seconds, are dropped and said in the same way.
- **The list of subagents stands beside an open subagent again.** It had fallen under the subagent's conversation.
- **A long project name on the title bar ends with an ellipsis** instead of running over what stands beside it.
- **In a narrow window the conversation under an open mode can no longer be reached by the keyboard or a click** until the mode is closed, and the home page does not draw a mode that was left open.
- **A button that shows when the pointer is over its row stays shown while its menu is open.**
- **The browser's find bar has room of its own** instead of lying over the address.
- **The bar of the home page's message box wraps in a narrow window** instead of its parts overlapping.

## 1.24.0 - 2026-12-16

### Added

- **`/cd <path>` moves the conversation you are in to another folder, its history with it.** After a project was renamed or moved, opening one of its conversations from the new place made a copy, and nothing moved one. The history, mode, model, thinking depth and plan come along, the session is listed under the new folder and no copy stays. The new folder's settings, hooks, MCP servers, skills, subagents and instruction files apply at once, and a folder you have not trusted is asked about first. The conversation has to be at rest. In the terminal the path can be relative, start with `~`, be quoted or dragged in, and `tab` completes folders; in the desktop application **move to folder…** in the session's ⋯ menu and the title menu, **choose folder…** in the banner of a folder that is gone, and `/cd` open the system's folder dialog. See [Move to another folder](docs/sessions.md#move-to-another-folder).

### Fixed

- **A hook that refuses writes still refuses them when the workspace folder is gone.** The hook was started in the folder, so once the folder was deleted or renamed it could not start, a hook that cannot start has failed, and the write went through. Hooks now run in the first folder that exists of the project's folder, the project a worktree conversation came from, your home folder and the temporary folder; `cwd` still names the folder of the call. A hook whose own script was in the deleted folder still fails, and only `"onFailure": "block"` stops the call then. See [Hooks](docs/hooks.md).
- **A scheduled run whose folder is gone fails and says why.** It used to start in the data folder, and with a space in the path it ran the prompt there with `--trust` (and `--yolo`, when the task had it).
- **A conversation goes on when its workspace folder is deleted, renamed, replaced by a file or closed to you.** It used to end with `ENOENT … realpath`. Now the transcript says the folder is gone and the model is told, once, and again when it is back. Commands are not run, `grep` and `glob` answer with an error that names the folder instead of "No matches found", and writing a file makes the folder again in the terminal and the desktop alike, saying so. A folder made again at the same path is worked in without a restart. In the desktop application a banner shows while the folder is gone; signing out, secrets, the update check and other commands work, and the conversation can still be read and deleted. A last folder that is a file or cannot be read no longer stops the desktop from starting, and a conversation whose worktree was deleted goes on in its project. `circle` started in a deleted folder says what to do, and `--version` answers. See [When the folder is gone](docs/sessions.md#when-the-folder-is-gone).
- **Closing no longer waits for ever on a background command the system refused to start.**

## 1.23.1 - 2026-12-14

### Fixed

- **While a turn works, the desktop application's message box has one frame, the ring of Circle's colours, in every approval mode.** In accept edits, plan and auto the mode's colour stayed round the box and the ring ran inside it, which read as two frames. The mode's colour is the frame again when the turn ends, and the mode's word under the box keeps its colour throughout.
- **The model's name under the desktop application's message box shows its letters whole.** The design library set the button's line to the height of its letters and cut the name off at it, so the parts of g, j, p, q and y below the line were missing, as in `gpt-6-luna`.

## 1.23.0 - 2026-12-14

### Added

- **Up to ten waiting messages, each of which you can edit, remove or send with the ones before it.** Messages you send while Circle works wait in a queue, in the terminal and in the desktop application. `/queue` lists them: send through a row (the model receives it and every earlier one, in order, as separate messages), edit it with `ctrl+r` or remove it with `ctrl+k`; on the desktop the same actions are in each row's menu above the input box. `ctrl+enter` sends through the draft, or the whole queue from an empty box, and moves a running foreground command to the background where it can. With only a background job running, a new message starts a turn at once. `/queue` with nothing waiting says so. See [Manage the queue](docs/usage.md#manage-the-queue).
- **`/goal` works toward a condition across turns.** After each turn of work a separate request without tools reviews the conversation against the objective and says whether it is met, needs more work, needs something from you or cannot be met. `/goal pause`, `/goal resume` and `/goal clear` control it, `--budget TOKENS` caps what it spends, and a conversation reopened with a goal waits for `/goal resume`. See [Goals](docs/usage.md#goals).
- **`/loop` repeats a prompt while the conversation is open,** at a fixed interval or as the model judges. `/loop` lists the loops and `/loop stop ID` ends one. See [Loops in an open conversation](docs/scheduled-tasks.md#loops-in-an-open-conversation).
- **The top line of a conversation names the message of yours you are reading under,** in the terminal and the desktop application. Clicking it brings that message back, and the line then offers the one before it.

### Changed

- **The desktop application is drawn by the Circle design library.** Every page, panel, dialog, menu, tooltip and control of the workbench now takes its markup and styles from [circle-design](https://github.com/circle-platforms/circle-design) 0.20.2, the library Circle Hub's console uses too, so the two look and behave alike. Some controls are now what they are for a screen reader: the theme, text size and language choices are radio groups, settings toggles are switches, and the mode and thinking-depth menus hold radio items. The desktop applies its language before its first render, so a Chinese window no longer shows English for a moment.
- **A response stopped for repeating itself is continued once, and its repeats are not sent again.** When the model's answer falls into a loop, Circle stops the response, as before. The turn now goes on with one more request, which ends with a note that the repeats were not kept; a second response stopped that way in the same turn ends the turn as a failure. Later requests and summaries read the stopped response as what came before the repeats and one round of them, in conversations saved earlier too, while history keeps it as it was written. Until now the turn ended at the first stop, and the whole response, repeats included, went back to the model with every later request. See [When a request fails](docs/models.md#when-a-request-fails).
- **A foreground command that starts by sleeping 25 seconds or more is refused.** `sleep 60`, or `cd build && sleep 120 && tail log`, is refused before it runs or asks for approval, and the model is told what to do instead: end its turn to wait for a background job, whose notice will come, or run a command that exits when a condition is true as a background job. The time counts when it is a plain number of seconds; a shorter bare `sleep` still ends as soon as one of the model's jobs ends. `CIRCLE_SLEEP_GUARD=0` turns the refusal off. The reminder a model gets when it keeps polling a running job now names the job and tells it to end its turn, and it no longer names a subagent's jobs, which send the conversation no notice. See [When a job ends](docs/background-jobs.md#when-a-job-ends).
- **Moonshot's endpoints and the Kimi coding plans are sent the model's reasoning back.** On the OpenAI protocol a response's reasoning now goes back with it as `reasoning_content` to the endpoints that ask for the whole response back, as Moonshot does for its Kimi K3 models. It goes back only to the same API URL, key and model that wrote it. An endpoint that answers HTTP 400 or 422 naming `reasoning_content` gets the request once more without it, and that connection leaves it out from then on. `replay_reasoning` in a model's settings turns this on for another endpoint, or off for these. Until now no request on this protocol carried it. See [Connect an endpoint](docs/models.md#connect-an-endpoint).

### Fixed

- **The desktop application's search opens at once in a long history.** Before anything was typed, every past message of every conversation matched and was drawn as a row, which held the window for seconds in a history of thousands of messages. The dialog now draws the first 100 results, in the same order as before, and typing narrows the rest into view.
- **DOMPurify 3.5.0** cleans the Markdown and the pages the desktop application shows, in place of 3.4.17.
- **The text of an attempt the model guard gave up is no longer saved with the response that failed after it.** When a response was sent again and the later attempt then failed, what the first attempt had streamed was kept as part of the saved response.

## 1.22.0 - 2026-12-07

### Added

- **The WeCom adapter of a Circle Hub runs without a self-built application, and gives a person who is not bound a code.** A Hub whose WeCom bot has no self-built application can now open the private chat channel: the adapter names a sender by the id the bot receives and asks no enterprise interface. When the Hub does not know a sender, the adapter asks it for a six-digit bind code and sends the code to the person, once in five minutes, and tells them when the code has been entered on the Hub's personal settings. The earlier way, a code from the web page sent to the bot, is gone; with an older Hub the adapter keeps its earlier reply. Needs circle-hub 0.5.8.
- **The WeCom adapter reports its connection, and its progress notices say what the bot is doing.** The adapter follows the official SDK's connection events and answers the Hub's question about the connection with connecting, connected, credentials refused, taken over by another connection, reconnecting, disconnected or given up, so that saving the bot's credentials on the Hub shows whether the bot is connected. Progress notices name what a step does (查阅手册, 查找资料, 执行命令, …) and count the finished steps, instead of listing tool names.
- **A bot host lists model services and models for its Hub.** `circle remote-bot` answers two questions that only its Hub may ask: which services of Circle's own login need no browser sign-in, and which models one of them offers for a key, with the protocol and address it found. The Hub's console then picks the bot's model as Circle's login does; the Hub keeps no list of its own and calls no model. Needs circle-hub 0.5.8.

## 1.21.0 - 2026-12-04

### Added

- **Instruction files are read from every folder above the workspace, and from more places in each.** A session opened in one folder of a repository now goes by the repository's `AGENTS.md` and `CLAUDE.md` as well as its own: every folder from the top of the disk down to the workspace is read, the outermost first, so what is nearer to the work is read later. In each folder `.claude/CLAUDE.md` and `.claude/AGENTS.md` are read too, and `CLAUDE.local.md` last, for what holds on this machine only. Your own `~/.claude/CLAUDE.md` is read with your other personal files. Only instruction files come from the folders above the workspace: skills, commands, settings and hooks are still the workspace's alone, and a session a bot host holds to a member's workspace reads no folder above it. The welcome screen lists the files of the folders above under what the folder brings. No more than the first megabyte of a file is read. Until now only the workspace's own folder was read, so a session opened in a package had none of its repository's rules. See [Instruction files](docs/configuration.md#instruction-files).
- **An instruction file can import other files with `@path`.** The imported file is read with the one that names it and goes into the prompt after it: a relative path is from the folder of the file that writes it, `@~/…` from your home, and an imported file can import others, four times over at most. `@` in a word, in quotes, in a code span or a fenced code block is no import, and neither is a folder, a file that is not text or a credential file. A file already in the prompt is not put in twice, so a `CLAUDE.md` that says `@AGENTS.md` beside it reads as before. When a project's file imports from outside the folder the session works in, or is itself a link that leads out of it, Circle lists the files with where they are and asks once; none is opened before the answer, which is kept for the project. Your own files import from anywhere. See [Importing other files](docs/configuration.md#importing-other-files).
- **The model keeps a memory of its own between sessions.** In a session with a person at it, in the terminal and in a conversation of the desktop application, the model notes what later sessions should know (a correction, a preference or decision, something of the project its files do not say) in a folder in Circle's data folder, one for a repository and shared by its checkouts. `MEMORY.md` there is an index whose first 200 lines or 25,000 bytes a session's prompt has; each memory is a file the model opens when its line bears on the work. The model writes them with `write_file` and `edit_file` under `/auto_memory/`, and these writes are not asked about; a text with a credential in it is refused. A turn that saved or read memories leaves a line (`saved 2 memories`). `/memory auto on|off`, `autoMemoryEnabled`, `autoMemoryDirectory` and `CIRCLE_DISABLE_AUTO_MEMORY` turn it on and off and say where it is kept, and a project's settings can turn it off for that project; print, line and RPC mode, tasks, bots and subagents keep none. See [The model's own memory](docs/configuration.md#the-models-own-memory).
- **A subagent starts with the instruction files the conversation goes by.** Your own, the project's from the folders above the workspace down with its rules that hold everywhere, `CLAUDE.local.md` and the workspace's `MEMORY.md`, as the conversation's copy has them, so a project's rules reach the work it hands on without being repeated in the task. `explore`, `plan` and a definition with `omitInstructions: true` start without them, and still get the files of a folder below the workspace when they work there. Until now a subagent had none of them. See [What it starts with](docs/agents.md#what-it-starts-with).
- **`memory` in a subagent definition gives it a memory of its own.** `user` keeps it in the data folder for every project, `project` in the workspace's `.circle/agent-memory/<name>/`, `local` in `.circle/agent-memory-local/<name>/`. Its prompt has the start of the folder's index, it is given `read_file`, `write_file` and `edit_file`, and its own writes there are not asked about, as the model's own memory's are; to anyone else the folder is a folder like any other. A project's definition can keep a memory in the workspace only, a session that keeps no memory gives it none, and `/agents` says why. The key used to be read and not applied. See [Its own memory](docs/agents.md#its-own-memory).
- **After a summary the conversation is given back the skills it loaded, the files it worked on last and its plan.** Each skill up to 5,000 tokens and 25,000 together, the last loaded first; up to five files of the workspace that it read or changed without being refused, the most recently changed first, as they are now (in the desktop application as its file backend gives them), one longer than 5,000 tokens by its path; and the plan. They come from the conversation's whole record, so a second summary gives back the originals, and they keep the request short of the point where the model is told its context fills. Until now a skill's instructions and the text of the files being changed were in the summary's words only. See [Compaction](docs/sessions.md#compaction).
- **Instruction files of the folders below the workspace, and rules for certain files, are read when the model works there.** When the model reads, writes, edits or patches a file (or shows one with `cat`, `head` and the like), it is given the instruction files of the folders between the workspace and that file, and the rules whose `paths` frontmatter names it: `paths: "src/api/**/*.ts"` holds for the API's sources and costs nothing until they are worked on. They come in a message of Circle's own after the tool's result, so the system prompt and an endpoint's cache of it stay as they were; each is given once, again after a summary, and to a subagent in its own conversation. `/memory` lists them, `InstructionsLoaded` hooks hear of them as `nested_traversal` and `path_glob_match`, and a JSONL export leaves their text out. See [Files read while Circle works](docs/configuration.md#files-read-while-circle-works).
- **Rule files under `.claude/rules/`.** A folder's instructions can be split into rule files: every `.md` file under its `.claude/rules/` is read with the folder's instruction files, before `CLAUDE.local.md`, and your own under `~/.claude/rules/` are read before any project's. A rule's YAML frontmatter stays out of the prompt. A link in a rules folder is followed, so several projects can share a set; one that leads out of the workspace waits for the answer imports from outside it wait for. No credential file is read under any name, and nothing is followed to another machine. See [Rules](docs/configuration.md#rules).
- **`instructionExcludes` leaves instruction and memory files out of the prompt.** A list of globs in your settings or in a project's `.circle/settings.json`, each matched against a file's whole path: `*` stays within one name, `**` crosses folders, `~` is your home. It is the way to keep out the file of a folder above the workspace that belongs to another project. A project's list adds to yours. See [Settings](docs/settings.md#keys).
- **`/memory` lists the instruction and memory files a session read, and `/memory open <number>` opens one in your editor.** Each with whose it is (`yours`, `project`, or `this machine` for a `CLAUDE.local.md`), where it is, its size, and a mark where it was cut at 24,000 bytes.
- **`InstructionsLoaded` hooks run.** Once for each instruction file a conversation reads, with `file_path`, `memory_type` and `load_reason` (`session_start`, or `compact` after a summary); the matcher is tested against the reason. Nothing waits for them and they cannot keep a file out. A hook for this event used to load nowhere. See [Hooks](docs/hooks.md#events).

### Changed

- **The prompt for `beast` models no longer tells the model to keep a memory in `.github/instructions/memory.instruction.md`**, a file no session read. Where a session keeps a memory, every model is told of the one Circle reads.
- **A conversation goes by the instruction and memory files as it read them.** It reads them with its first message, or when you open an earlier conversation. A file changed after that, by you or by the model, no longer changes the prompt in the middle of the conversation, which also cost the endpoint's cache of everything sent so far. The files are read again when you start or open another session, come back to one that is still open, switch models, when a summary takes the place of the earlier messages, and when you ask with `/reload` or `/memory refresh`. The documentation already said they were read when a session opens; the code read them again before every model step.
- **Your own instruction files come before the project's in the prompt**, and the project's before the workspace's `MEMORY.md`. They came after the project's.
- **A comment that begins a line is left out of an instruction file.** `<!-- … -->` on one line or over several is a note for the people who keep the file: it does not reach the model and does not count toward the 24,000 bytes. A comment in the middle of a line stays, as does everything in a fenced code block.
- **A change in the `.claude` folder asks each time**, as one under `.git` or `.circle` does: `accept edits` and an answer kept for workspace changes do not cover it. Sessions read their instruction files, skills and subagent definitions from there. The checkouts under `.claude/worktrees` are changed like the workspace.
- **You are told once in a conversation when an instruction file was cut at 24,000 bytes, or when the files are more than 48,000 bytes together.** Until now only a note in the prompt said that a file was cut.

### Fixed

- **The `/init` prompt names Circle's own places.** Two lines still carried the text of a template (`settings or .agent/`) where `.circle/settings.json` was meant.
- The cache hit rate now uses only the summary requests whose cache reads are known. A summary whose endpoint omitted that count used to lower the displayed rate as though every token had missed the cache.
- **The subagent page shows what its tool returned.** For a multi-line JSON result, the row shows the status or first formatted field. The model still receives the original result.

## 1.20.4 - 2026-12-04

### Fixed

- **The notice of a background job that follows a tool result is sent as part of that result, not as a message of yours.** Since 1.19.0 Circle's reminders travel in the tool result they follow or as developer messages (since 1.20.3 on the Anthropic protocol too), but the notice that a job ended was still sent as a user message wherever it stood. When nothing the model or you said stands between a tool result and the notice, as when the job ends between two steps of a turn, the notice is now sent inside that result on every protocol: it holds what a process printed, and travels with the tools' output. Any other notice stays a message of its own, marked as Circle's: the one that wakes an idle conversation is what the request ends with, and one taken together with words you sent during the turn follows your words. In a trial with an open model served on one machine (gpt-oss 20B; a todo list, twelve file reads and a background command came before the question; ten conversations on each of the three protocols) the model named the messages the user had sent correctly in 25 of 30 conversations, where with the notice as a user message it did in 13 of 30, and with no job in the conversation in 25 of 30. (#573)
- **What a background job printed can no longer end its notice early.** The notice wraps the job's last output, a subagent's report or a workflow's result in a `<system-reminder>` tag. A closing tag in that text ended the notice there, and what came after it reached the model outside the notice, as words of yours when the notice was a message of its own. Such tags are now written as text, as they are in what a hook says.

## 1.20.3 - 2026-12-03

### Fixed

- **A question asked beside subagents is shown at once.** When the model put a `question` and `task` calls into one reply, Circle ran them in the order they stood: with the subagents first, the card appeared only when they had ended, nine and a half minutes later in one report, while the model waited for the answer; with the question first, the subagents started only after it was answered. A `question` next to `task` calls is now asked while their subagents work, and the results reach the model in the order of the calls, as before. A question that keeps its answer under a name is still answered before the calls after it start, and two questions are still asked one after the other.
- **On the Anthropic protocol, Circle's reminders no longer stand beside a tool result as words of yours.** Since 1.19.0 the OpenAI protocols keep the reminders of the loop guard, the plan, the context, running jobs and hooks out of your turn: Chat Completions puts them into the tool result or the message they follow, and the Responses API sends them as developer messages. On the Anthropic protocol they were still sent as text next to the results in the user's turn, which a relay that splits that turn hands to its model as a message from you. There too they are now part of the tool result they follow; one that follows a message of yours stays after your words, marked as Circle's own.
- **A conversation is told which device consoles ended when Circle was closed or started again.** A console lives in the memory of the terminal interface or of the desktop's window. After a restart, and on macOS after the window was closed and opened again, `terminal_sessions` answered `none` and an action on `t1` that the conversation had no terminal yet, as if it never had one; the next console was `t1` again, which could be another device than the `t1` the conversation knew. Circle now keeps what was connected for each conversation (the id, the device and the profile's name; never a user name or a password): the consoles that ended are listed as closed with the reason, an action on one says how to connect to the device again, and the next console gets the next id. See [Sessions](docs/sessions.md#what-does-not-carry-over). (#599)

## 1.20.2 - 2026-12-03

### Fixed

- **A conversation on a ChatGPT sign-in reads its system prompt from the endpoint's cache.** OpenAI's plan route reads a request's top-level `instructions` after the conversation, where no step finds them in the cache, so every step counted the system prompt again: about 1,970 tokens of each request in a trial with Circle's own tools and no project instructions to speak of. Circle now sends the system prompt as the conversation's first message, a `developer` message, and no `instructions` on that route. In conversations of ten steps a step then left about 175 tokens of the request before it unread, and 59 of 60 steps read what the step before had written, where 24 of 30 did; in conversations of 25 short steps 89% of the input was read from the cache instead of 77%. A Responses connection with a key sends `instructions` as before: nothing was measured there. See [Models](docs/models.md#prompt-caching).
- **Old tool output is no longer pruned while the endpoint holds the conversation in its cache.** A batch shortens output in the middle of what was already sent, so the endpoint counted everything after it again at the full price, on a small window once for every 20,000 tokens of new output, and the model lost output it still needed. Pruning now waits while the model's latest answers say the endpoint reads the conversation from its cache: compaction makes the room there, and its summary sees the output in full. On an endpoint that caches nothing, keeps only the start of a request or does not say what it read, after an hour without a request and after a change of model, pruning is as it was; so it is when a compaction made no room and the next request does not fit. In a trial on a ChatGPT plan with a window of 130,000 tokens, ten files to read and their last lines to name, six results were shortened in three batches before, the model named 4 of the 10 lines and half of the input was read from the cache; now nothing is pruned, one compaction makes the room, the model names all 10 and 71% is read from the cache (five runs). See [Compaction](docs/sessions.md#compaction).

## 1.20.1 - 2026-12-03

### Fixed

- **On Windows, stopping a command can no longer end another program.** Circle ends what a command started with `taskkill /T` by the command's process ID, and asked a second time half a second or a second later, when the command had usually ended. Windows gives the ID of an ended process to the next process it starts, so that second call could end a program that had nothing to do with the command, with all that program had started. This held for a script of `skill_run` or of a pack's tool that was stopped or ran out of time, for a background job that was stopped, and for a language server that had ended by itself before Circle closed it. Circle now asks `taskkill` only while the process is still the one it started; what an ended command left running is found by walking its tree, as before.

## 1.20.0 - 2026-12-02

### Added

- **An MCP server entry can carry a `title`.** One line of at most 80 characters, read only in your own settings and never in a project's `.mcp.json`. `/mcp` shows it after the server's name, and the terminal uses it where it says that a server which signs in as another connected. The Hub extension gives the entries of a Hub's components the titles the Hub lists.

### Changed

- **A slash command you typed stands above what it leaves in the terminal conversation.** `/extensions`, `/hub`, `/plan on` and the others each left a notice with nothing to say which command it came from. The command is now shown as you typed it, as your messages are, above the first line it leaves. A command that only opens a list or confirms in the footer leaves nothing, as before. What a command keeps off the screen is not shown with it: whatever is typed after a secret's name and the body of a proposal to memory or knowledge stand as `…`.
- **`/extensions` lists one row for each extension, and turning one on or off shows only its row.** A row has the name, the version, where the extension is from, `on`, `off` or `failed`, the tools and commands it adds while it is on and what it says of itself, in columns that line up where a character takes two; a long description goes on under its own column, or under the row where the columns leave it less than a third of the line. How to turn one on is said once under the list, and `/extensions enable <name>` no longer prints the whole list again.
- **A server that waits for your sign-in has a row in the terminal conversation, and how the sign-in ended takes the row's place.** `MCP <name> · waiting for sign-in in the browser`, or the code to type for a sign-in by code, with a lamp that waits, whatever started the sign-in: a command, a reload or Circle as it started. Then `MCP <name> signed in · <n> tools` in its place, or the `✖` line that says why not; when the conversation has gone on since, that line is said after its newest message instead, and the row is taken away. A server that takes that sign-in is said to have connected under it (`MCP Hub · Test environments connected · 3 tools`), which nothing said before. In the terminal `/hub <address>` no longer prints the sign-in page's address, which `/mcp` shows, nor a line for each component that waits for the Hub's sign-in; in the desktop application, whose conversation has no such row, it says both as before.
- **The terminal's welcome, header and footer say less before there is something to say.** The welcome has the network line only where the network is not as Node.js has it (a proxy, an added certificate authority, a bundle for tools, a certificate file that could not be read); `/session` always has it. The key hint `? for shortcuts` moved from the header, where it stood alone while the welcome was on screen, to the right of the footer, and the footer has no meters before the session has sent or received anything.

### Fixed

- **A background script that started at once is no longer reported as failed.** A script's entry takes the folder of its run file away as it starts. When it had done so before Circle began to watch that folder, the start ended with `ENOENT: no such file or directory, watch …` although the script was running: `skill_run` and a pack's declared tool with `background` then said the script had failed. A folder that is gone already now counts as what it is, a script that started.
- **A conversation on a ChatGPT sign-in or a Responses connection reads the endpoint's cache again.** Circle named the conversation only in the request body (`prompt_cache_key`), which OpenAI's plan route does not route by, so each step reached a machine that had cached nothing of the conversation: in a ten-step trial no step read the cache, and a long session read a third of its input from it. Requests now carry the session's id in the `session_id` and `x-client-request-id` headers, and the sticky-routing token the endpoint gives a turn (`x-codex-turn-state`) goes back with that turn's later requests; a conversation longer than about 16,000 tokens then kept its steps on the cache of the step before (92 of 95 steps in trials and none reading nothing, up to 256,000 tokens), as Codex did on the same plan in the same minutes. A shorter conversation still loses steps (13% read nothing in trials): the endpoint routes by the start of the prompt, which changes with every step until the conversation is longer than the routed part. See [Models](docs/models.md#prompt-caching).
- **A compaction reads the conversation from the endpoint's cache.** The summary is first asked of the conversation itself: its own request with one instruction after it, which starts as the last step's did. Before, every compaction sent the whole history anew under the summarizer's prompt, uncached: a session's two automatic compactions read 267,000 and 400,000 tokens that way and took 201 and 513 seconds. The summarizer's own requests remain for a conversation that does not fit a request of its own, and for an answer that is no usable summary: a tool call, nothing, a reply cut short, or one without the headings a summary is asked for. In a trial against a ChatGPT plan the summary of a 61,626-token conversation read 59,904 tokens from the cache. See [Compaction](docs/sessions.md#compaction).
- **A compaction no longer records a failed attempt that never happened.** Every compaction of a conversation showed one attempt as `request retried before completion` beside the real one and counted an unknown call, which left a `+` on the cost total: the model reports each attempt itself, and behind the extension layer Circle did not see that it does and recorded one of its own.
- **A long conversation is no longer summarized while most of the context is free.** Circle multiplied its own estimate of a request by at least 1.5 whatever the endpoint had counted, and the estimate itself runs high on long tool results, replayed reasoning and Chinese text: a conversation the endpoint counted at 311,000 of 1,050,000 tokens was measured at 889,000 and summarized. A request is now counted from what the endpoint reported for the answer before it, with only the addition estimated, on every protocol; the multiplier for a request without such a receipt follows the connection's usage receipts in both directions, and a reopened conversation starts from the receipts stored with its answers. This holds for an endpoint that says what it read from its cache. One that names no cache may have counted only the rest, so its count can raise the measure and not lower it, and such a connection is measured as before. See [Models](docs/models.md#cost-and-context-in-the-footer).
- **A secret's value typed after its name is no longer kept in the input history.** `/secrets NAME=value` is refused, since the value would be on the screen, and so is a value typed after a space, but the line as typed went into the history file. The history now keeps `/secrets NAME`, which opens the masked card, and `/secrets` alone where the word after it is no name.

## 1.19.2 - 2026-12-01

### Added

- **The bot host says since when each member has had a request queued or running.** Besides `members`, the answer to the Hub's question `working` now carries `since`: for each member named, the UTC instant at which the earliest of his requests that is still queued or running was accepted, which is when the host took his message up or, for a request that had to wait for a place, when it joined the queue. The Hub can then say since when his bot has been at work. `members` is as it was, so an older Hub that does not read `since` and an older host that does not send it work with the new one as before. A request that waited in the queue and is still running when the host restarts is dated by when it started from then on. See [Private remote chat](docs/extensions.md#private-remote-chat).

### Fixed

- Circle keeps the conversation intact when the model requests compaction before the context reminder threshold. You can still run `/compact` between turns.
- OpenAI Responses and ChatGPT connections now record the cache-write token counts the endpoint reports.
- Automatic compaction leaves room for the next request. Windows pack scripts verify that the runner received the invocation, and the desktop handles native drive paths when packaging updates.
- **The terminal says when a sign-in in the browser is done.** `/hub <address>`, `/hub login` for an account that still has its initial password, `/mcp reconnect` and a sign-in that Circle opens as it starts all send the person to a page, and nothing was said when they came back: only `/mcp` showed that the server was connected. The conversation now says `MCP Hub signed in · 12 tools`, or, when the sign-in or the connection after it failed, a `✖` line with what the server says and `/mcp reconnect Hub tries again`. A sign-in with a user name and a password, which waits for no page, says `Hub connected: <address> · 12 tools.` as before. See [the Hub extension](docs/extensions.md#an-interface-in-the-desktop-application) and [Signing in to a server](docs/mcp.md#signing-in-to-a-server).
- **`/bot` in the terminal keeps what it says when your bot cannot be reached.** No Hub connected, a sign-in the Hub did not take, a disabled bot and a Hub that did not answer were said in the footer and gone after a second or two. They are now a `✖` line of the conversation, as other failures are, and stay in it, with the next step where there is one. See [Slash commands](docs/slash-commands.md).

## 1.19.1 - 2026-11-30

### Fixed

- **Changing API connections refreshes the model picker.** Models from old conversations stay in their history. The desktop rejects stale selections, and a late terminal discovery response cannot replace the new connection's list. Zhipu's standard API and Coding Plan have separate model lists.
- **Thinking depth follows the model and the API protocol.** Circle offers the published levels for the active connection and adapts a saved choice for each request. Switching back restores the original preference. Title requests use the supported off setting or the lowest published depth for an always-thinking model. See [Models](docs/models.md#thinking-depth).
- **A Chinese 429 reporting insufficient balance or no usable resource package now stops after the first request.** Temporary rate limits keep their usual retry policy.
- **A tool call by a Gemini 3 model no longer ends the turn with a 400.** With the `Gemini` provider (Gemini's OpenAI-compatible route) the request after a tool call failed with `Function call is missing a thought_signature in functionCall parts`, and calls made in parallel were merged into one broken call. Circle now keeps what Gemini sends with a call (`extra_content`, where the thought signature is), saves it with the session and sends it back on that call, and only to the same API address, key and model. A stream that sends each call whole and without an index is read as separate calls. When Circle rewrites a call of a step (a refused knowledge or memory write), the step goes back without its signature, with the value Google documents for a call its API did not write. A step that has nothing to send back, or a relay that refuses `extra_content`, is sent once more. Not tried against a real Gemini endpoint. (#604)

## 1.19.0 - 2026-11-30

### Added

- **The member's bot can use the passwords he saved in his own Circle.** Circle seals each secret of the `/secrets` store with a key of its own, made on his computer and kept in `bot-secrets-key.secrets.json` in his data folder, and keeps the sealed copies on the Hub (`/api/bot/v1/member-secrets`), removing those he deleted; the key goes with each call to his bot in the header `Bot-Member-Secret-Key` and the Hub keeps it nowhere. The host opens a copy in memory when a tool names its secret (a device profile's `password_secret`, `%NAME%`) and holds the key only while a request of his is queued or running; the model knows the names and never a value. A secret that cannot be used says which case it is: none saved, a copy and no key at the moment, or a copy that does not open with the key. The Hub's own sign-in, the secrets of extensions and the keys of models are not sealed. See [Your bot and the secrets you saved](docs/security.md#your-bot-and-the-secrets-you-saved).
- **The bot that `circle remote-bot` starts is the member's own Circle on the Hub's machine.** It works in the member's own workspace as the frame names it, with the tools of his own Circle (files, shell, device terminals, environment onboarding, skills, knowledge) and the Hub's own tools as him, with the credential, the address and the pinned certificate the Hub's frame brings. File tools are held to his workspace in every mode, and what the bot starts (a command, a script of a skill or a pack tool, a hook, a language server, the program of an MCP server) is held to his own folders by the operating system: `sandbox-exec` on macOS, `bubblewrap` on Linux. Where the system offers none the bot starts nothing and the conversation says why; a project's extension in his workspace is not loaded into the host. Approvals follow Circle's rules and wait in the conversation for him to decide on any computer (`decide`); a stop says the step it stopped at and what was done, and a request that came through the messaging app is told to him as it runs, the step it is at and what was done, after five seconds at a step of its own and then once a minute at most; later requests wait under the Hub's limit on runs at once and are told their place; files made in `deliverables/` can be downloaded from his file area; and a request a restart cut off goes on by itself. See [Private remote chat](docs/extensions.md#private-remote-chat) and the [known issues](docs/known-issues.md#private-remote-chat).
- **A call of the member's bot that would put one of his saved passwords into anything but a device console always asks him.** In the bot host only, a command that names a secret (`%NAME%`, `${NAME}`), the arguments or standard input of a skill script, the declared environment of a pack tool and the arguments of any other tool, an MCP server's included, wait for his decision in every approval mode, automatic included, and each time: an answer for the rest of the conversation is taken as this once, and no rule, setting, hook or skill answers for it. The card names the secret (`puts your saved secret NAME in, and asks every time`) and never its value. A device console is asked about nothing beyond the host key it asks for. The servers a project names (`.mcp.json`) are connected in the bot with their `${NAME}` references left as written, filled in neither from his saved secrets nor from the host's environment. On his own computer nothing changes. See [Your bot and the secrets you saved](docs/security.md#your-bot-and-the-secrets-you-saved) and the [known issues](docs/known-issues.md#private-remote-chat).
- **A member's bot uses the components a Hub hosts.** At the start of each turn the host reads the Hub's discovery document at the address the frame gave, with no credential, under the certificate the Hub's own entry is pinned to, within ten seconds and 256 KiB, and gives the turn one MCP server entry for each component it lists (`Hub-<name>`, as in his own Circle), sent the credential of the frame, which the host reads again for every request so that the Hub's renewals reach it. A component not on the Hub's own origin, and one whose name an entry of his own has, is left out; when the list cannot be read the turn goes on without components and the model is told so. A Hub document longer than 256 KiB is not read at all, for his own Circle too. See [Private remote chat](docs/extensions.md#private-remote-chat) and the [known issues](docs/known-issues.md#private-remote-chat).
- **A member's bot goes on as him while he is away, past the life of the credential the Hub gave it.** The Hub renews the credential over the host's socket, with no call of his, while a request of his is queued or running (the host answers `working` with the members who have one, and takes `renew`, a token and nothing else, for the address his last call brought), and the host sends the new token with the next request of a turn that is under way to the Hub's tools. A request that runs on while he is away reaches the Hub's tools as him until the Hub stops renewing (24 hours after his own last call, or when he or his bot is disabled). See [Private remote chat](docs/extensions.md#private-remote-chat) and the [known issues](docs/known-issues.md#private-remote-chat).
- **`/bot` chats with your bot from the terminal.** `/bot [status|history|new|send <message>|stop]` (also `/remote-bot`) shows your bot's current conversation on the Hub (the last twelve events, the reply under way and how many requests wait), starts a new conversation, sends a message or stops the reply under way, through the `Hub` entry and its sign-in, also while a turn runs. An approval the bot waits for shows there as a notice with its id and is answered on the **my bot** page of the desktop application or in WeChat Work. See [Private remote chat](docs/extensions.md#private-remote-chat) and the [known issues](docs/known-issues.md#private-remote-chat).
- **A member answers the bot's questions in WeChat Work by replying.** An approval the bot waits for reaches him with three choices: a reply of `1` (or `同意`) allows it this once, `2` (`始终同意`) for the rest of the conversation, and `3` (`拒绝`) refuses it. Only a sender's newest question can be answered this way, and any other text goes on as a message. A message from an account that is not bound to a bot, or whose access is off, is told to scan the WeChat Work binding QR code under bot management in the Hub console's settings (Circle draws no QR code itself), and a disabled channel and a question that is no longer open have words of their own. See [Private remote chat](docs/extensions.md#private-remote-chat) and the [known issues](docs/known-issues.md#private-remote-chat).
- **The desktop lists and searches your bot's conversations, and switches its approval mode.** On the **my bot** page, **conversations** lists the conversations the Hub keeps for you (the first 5,000 of a longer list) and finds them by words or by the name of a mind map; **approval: auto** and **approval: manual** set the approval mode, which takes hold in the turn that is running, and a live reply shows the step it is at. Opening a conversation from the list is the window's own choice: a message from WeChat Work still goes to the bot's current conversation, which a new one changes. See [Circle Hub](docs/desktop.md#circle-hub) and the [known issues](docs/known-issues.md#private-remote-chat).
- **The bot says when its model has run out of quota, and goes on when the Hub's model is fixed.** A refusal for quota or balance reaches the member as `model quota or balance exhausted` (in WeChat Work in Chinese, with the administrator to ask) instead of `model did not return a valid reply`. When the Hub next gives the host a model connection, the requests that a model failure (quota, key, model name or an endpoint that did not answer) or a restart left unanswered run again without being sent again, once a call of the member has brought his credential. See [Private remote chat](docs/extensions.md#private-remote-chat).
- **Private remote chat (`circle remote-bot`, **my bot**, and `apps/wecom`).** A connected Hub exposes a member's server-side private chat from **my bot** in the desktop sidebar (with attachment upload/download and delivery tracking) using either an OAuth sign-in token where the member checked the bot permission on the Hub confirmation page (or **sign in again** with the requested scope when initially unconsented) or a direct member Bearer token configured on the `Hub` entry's `headers.Authorization` in `settings.json`, backed by a standalone `circle remote-bot` Unix socket service and the WeCom private-chat adapter (`apps/wecom`). See [Private remote chat](docs/extensions.md#private-remote-chat).
- **A Hub can be signed in to with your user name and password.** `/hub login <address>` asks for your user name (it is not asked again once a password sign-in has kept it) and your password on a masked card, signs in at the Hub and keeps the token the Hub gives and your user name, never the password, in `mcp-auth.json` in the data folder; with no address it signs in again at the connected Hub. The desktop's Hub card has user name and password fields beside the address, and with both left empty it signs in in the browser as before. A Hub whose account still has its initial password signs no one in that way: Circle starts the browser sign-in instead, where the password is changed on the Hub's own page. See [the Hub extension](docs/extensions.md#an-interface-in-the-desktop-application).
- **A Hub sign-in that expires is renewed in place.** When the Hub answers 401 to a sign-in made with your user name and password, the terminal asks for the password on a card with the user name filled in, and the desktop's Hub card shows a form for it; the conversation, its history and its tools stay, and cancelling leaves `/hub login` for later; a Hub whose certificate you trusted by its fingerprint is reached as it was at the first sign-in. A sign-in made in the browser that the Hub refuses is marked `re-authorization required`: `/mcp reconnect Hub`, or **retry** on the desktop's card, starts it again. See [the Hub extension](docs/extensions.md#an-interface-in-the-desktop-application).
- **A Hub with a certificate of its own can be trusted by its fingerprint.** When a Hub answers over HTTPS with a certificate the system does not trust, Circle shows the host, the subject, the expiry and the SHA-256 fingerprint, and asks: `allow once`, `always trust this certificate on this host` or `reject` in the terminal's `/hub` and `/hub login <address>`; the same choices (**Trust once**, **Trust permanently**) on the desktop's Hub card, in a server's details on its MCP servers page and on the **my bot** page. A permanent choice is kept as that certificate for that host and port in `trusted-certificates.json` in the data folder, and only for an address on your network (a private, loopback or link-local address, or a name such as `nas.lan`); a public address is trusted for this run only, and a different certificate asks again. The choice applies to MCP connections over https, the Hub's discovery and sign-in, knowledge sync, `skill_install` and the bot's calls, and not to model endpoints, `webfetch` or the update check. See the [known issues](docs/known-issues.md#safety).
- **A Hub or a pack can name the oldest Circle that works with it.** A Hub's discovery document (`min_circle_version`) or a pack that an MCP server lists (`engines.circle`) names a version as `X.Y.Z`. When Circle is older, `/hub` says so for a Hub, and the terminal asks **Update now** or **Later** on a card, or in `auto` mode runs `circle update` by itself (in an installer-managed copy only); the desktop shows a banner in the window and in the settings with **update now** and **later** and, in `auto` mode or after **update now**, downloads the update and restarts into it. See [the Hub extension](docs/extensions.md#an-interface-in-the-desktop-application) and [Updating](docs/cli.md#updating).
- **A Hub's local tools are installed and upgraded when it connects.** When a connected MCP server's `list_task_packs` tool is read-only, as the Hub's is, Circle reads the packs it lists when the server connects and again when its tools change, and installs each one that has local tools, or replaces the installed copy when its digest differs from the listed one, after checking the manifest digest and the size and SHA-256 of every file. It asks nothing. What it could not install (the pack list or the Hub's discovery document could not be read, a download failed or did not check out) it says once, with the reason, in the conversation (on standard error in print and line mode with `--extensions`), and Circle starts, and the server reloads, as they would without it. See [Local tools from an MCP server](docs/skills.md#local-tools-from-an-mcp-server) and the [known issues](docs/known-issues.md#subagents-and-tools).
- **A Hub's components come with it as MCP servers.** A Hub that hosts components of its own, such as the one that manages test environments, lists them in its discovery document. Connecting it, signing in to it again and starting Circle bring in one server for each, named `Hub-<name>`, that takes the `Hub` entry's sign-in, so a component never asks for another, and whose read-only tools run without a card (`trust_annotations`). `/hub` says what each came to; the desktop lists them on the MCP servers page, each with its own switch, and removes them when you disconnect the Hub. A component the Hub stops listing is removed and one you switched off stays off; one whose address is not on the Hub's own origin is left out, and Circle says so, and sixteen are taken at most. See [the Hub extension](docs/extensions.md#an-interface-in-the-desktop-application) and [Circle Hub](docs/desktop.md#circle-hub).
- **An MCP server can sign in as another one.** `sign_in_of` on an entry of your own `mcpServers` names another entry on the same origin whose Bearer token it sends, read again for each request, so a renewal or a new sign-in reaches it and it asks for no sign-in of its own; when that token is refused, `/mcp` says `needs the sign-in of <name>`. A Hub's components use it. See [Signing in as another server](docs/mcp.md#signing-in-as-another-server).
- **A server's read-only tools can run without asking again, when you say so.** `"trust_annotations": true` on an `mcpServers` entry treats a tool that sets `readOnlyHint` (and neither `destructiveHint` nor `circle/requiresUserInteraction`) as a read, so `manual` and `accept-edits` show no card for it; a call that names a secret or sends a local file still asks, deny and ask rules still apply, and the default is `false`. It is read only in your own settings: in a project's `.mcp.json` it is ignored, and the question about the file and `/mcp` say so. Circle 1.18 stopped reading the key; a Hub's component entries set it. See [MCP](docs/mcp.md#add-a-server).
- **An extension can change several MCP servers in one step.** `api.changeMcpServers(change)` runs `change(settings)` on a copy of your settings, then saves what it added, replaced or removed in `mcpServers`, connects the added and replaced servers again, closes the removed ones and leaves the rest alone; when it changes none, nothing is saved or reconnected. It is refused while a turn runs. The Hub extension keeps a Hub's components this way. See [The `api` object](docs/extensions.md#the-api-object).
- **A failed model request says what to do about it.** The terminal's `✖` line and the desktop's failed-turn row and connection form tell a used-up quota or balance, an endpoint name that does not resolve, a proxy that fails, a timeout, a TLS failure, a connection that cannot be made and a rejected key apart, with the endpoint's own words and what to check: `/login` or `/models`, `HTTPS_PROXY` and `HTTP_PROXY`, the endpoint's base URL. A 429 that is no quota and a 5xx get no new text, and print and RPC modes are unchanged. See [When a request fails](docs/models.md#when-a-request-fails).
- **A turn stopped by quota, a rejected key or a rate limit goes on once you fix the model.** Circle keeps the unanswered request: saved tool results stay, no tool runs again and the prompt is not sent twice. Changing the model or the key sends it again to the new model, with `/models`, `/login` or `/reload` in the terminal (it says `Resuming paused turn`), with the model picker, the connection form, the ChatGPT sign-in or a reload in the desktop (in a folder you have trusted), and with `set_model` in RPC mode; reopening the session with `circle -c` or `--session` tries it once as well. It starts on one of those actions only, and not for a network, DNS, TLS or timeout failure. See [When a request fails](docs/models.md#when-a-request-fails) and the [known issues](docs/known-issues.md#sessions).
- **A turn cut off by a crash or a close goes on when you reopen the session.** If Circle ended while a request or a tool was running, `circle -c`, `--session`, `/resume` and `/continue`, and in the desktop starting Circle or selecting the session, in a folder you have trusted, continue it from the saved history: the terminal says `Continuing interrupted turn`, the tool calls whose results were saved do not run again and the prompt is not sent twice. A turn that ended on a network failure (a refused or dropped connection, a name that does not resolve, TLS, a timeout) is continued once on `circle -c`, `--session` or the desktop's start. It happens once for each stopping point, there is no setting for it, `esc` stops it like any turn, and it is not tried in print, line or RPC mode, after an `esc`, or in `circle -c "<message>"`, where your message goes first. See [Reopen a session after a restart](docs/sessions.md#reopen-a-session-after-a-restart) and the [known issues](docs/known-issues.md#sessions).
- **Circle can scan and check an environment before it is onboarded, and keeps a record of how far onboarding got.** `foreign_activity_scan` reads, through a console of the conversation, which processes and logins other systems have on a jump host, and your word on a scan keeps what it read as the listing to ask about next time; `env_precheck` checks the jump host's key, the saved device profiles and the rest of the environment, and lists what nobody read as not known (未知); `env_residual_cleanup` clears the leftovers a check listed, one typed line each and only after you confirm; and `onboarding_checkpoint` records the steps in `onboarding-checkpoints` under the data folder, so another session goes on where one stopped. In the terminal, `/terminals precheck [bed]`, `/terminals foreign <endpoint>` and `/terminals checkpoint [endpoint]` are your own forms of the first two and a look at the record. See [Device terminals](docs/tools.md#device-terminals) and the [known issues](docs/known-issues.md#device-terminals).
- **A device profile can name its own destructive words.** `destructive_words` in a profile of `terminal-sessions.json` (up to 128 phrases of at most 128 characters) makes a line typed to that device that holds one of them ask every time, as the built-in words (`reboot`, `erase`, `format` and the others) do; the card names only the phrase, and the environment check's `reads` refuse such a line. See [Saved sessions](docs/tools.md#saved-sessions) and the [known issues](docs/known-issues.md#device-terminals).
- **A workflow can declare the commands and tools it runs without asking.** `commands` (patterns such as `node check.mjs:*`) and `tools` (`Write`, `execute`, `mcp__server__*`) in the script's `meta` are listed on the terminal's approval card, and once you approve the run, matching calls of `execute()`, of its agents and of their subagents run without a card, for that run only. Deny and ask rules and the guard on a critical delete (`rm -rf /`) still hold, and an undeclared call asks as usual. A run also carries one W3C trace id: `TRACEPARENT` in the environment of its commands and of the agents' `execute`, `skill_run` and pack tools, and the `traceparent` of its MCP calls. See [Workflows](docs/workflows.md#approve-the-run).
- **`${NAME}` and `${secret:NAME}` work wherever `%NAME%` does.** In the arguments of any tool, a command, `skill_run` arguments and standard input, and a pack tool's arguments, a name that is a variable in your settings or a secret saved with `/secrets` is filled in as before and hidden again in what the model reads; a name that is neither stays as written, and a variable that shares its name with a shell variable now replaces its `${NAME}` in a command. See [Secrets by name](docs/security.md#secrets-by-name).
- **`knowledge_search` can rank by relevance.** Its new `mode` argument takes `exact` (the default, the search as before), `hybrid` or `vector`; the last two answer from an index of 800-character chunks of your entries, enabled memories and imported source files, built in memory at the first such call and again when the knowledge changes, and scored by word overlap (BM25) and by a 128-dimension vector of hashed text. No model or network is used and nothing is written to disk. See the [known issues](docs/known-issues.md#local-knowledge-and-personal-sync).
- **Skills pre-approve or withhold tools with `allowed-tools` and `disallowed-tools`.** `SKILL.md` frontmatter supports Claude Code's `allowed-tools` (including command patterns such as `Bash(git add *)`) and `disallowed-tools` scoped from the turn a skill loads until the next user message, shown in `/skill` and on the desktop skills page, with withheld tools also omitted from subagents started during that turn. See [Skills](docs/skills.md#tools-a-skill-pre-approves-or-withholds) and [Security](docs/security.md#skills-that-pre-approve-tools).
- **Renderer crash and memory diagnostics in `logs/runtime.log`.** Desktop windows now log 30-second memory and per-channel IPC sample counts, threshold crossings starting at 1 GB, unresponsive hangs, non-clean child exits, and `render-process-gone` reasons without recording session, file, or model text. See [Desktop application](docs/desktop.md#when-the-runtime-stops).
- **Workflow scripts can run commands.** `execute(command, options)` runs a shell command as the conversation's own `execute` call would, decided by the same rules, hooks and approval mode and with `%NAME%` values put in the same way, and resolves to its exit code and output. A script can now run a loop that a tool drives (ask the tool what to start, start those agents, ask again) without a model request between its steps. A command takes no agent's place and is stopped after its `timeout` (120 seconds, 600 at most); the run's log and journal keep it, the conversation does not. See [Workflows](docs/workflows.md#commands-of-the-script).
- **A subagent keeps its own prompt.** Its prompt is followed only by how paths are read, where it runs and your variables, instead of everything the conversation is told (how to talk to you and work on code, the project's instructions, memory, skills, servers' notes), which is thousands of tokens with each of its requests; this holds for the built-in subagents, those an extension adds and the agents of a workflow. `sessionPrompt: true` in a definition file gives that agent the conversation's prompt, and `model: inherit` there means the model of the agent that started it. See [Subagents](docs/agents.md).
- **A subagent knows what limits its calls.** Its system prompt ends with a `<subagent_context>` note of the session's plan file, a read-only or `dontAsk` mode, the approval rules that deny its tools and the `PreToolUse` and `PermissionRequest` hooks that guard calls. The skills the conversation or subagent that started it has loaded are in its conversation before its task, after those its definition names, only when its definition sets `sessionPrompt: true`; the agents of a workflow take only their definition's. See [Subagents](docs/agents.md).
- **A subagent is told once how many of its `maxTurns` are left.** With a fifth of its requests to go (twenty at most) it is reminded that the session ends when they are spent and that what it has not written down is lost. A limit under ten gets no reminder.
- **`read_file` reads a long line in parts.** `char_offset` and `char_limit` select characters within each line; a line over 2,000 characters is cut with a note of its length and the `char_offset` to read on from.
- **A rate-limited request can wait out a limit that lifts hours later.** `CIRCLE_RATE_LIMIT_PATIENCE_MS` sets how long a request that gets 429 keeps being sent again, two minutes apart at most; without it the request still fails after five more tries within ten minutes. A workflow agent that waits needs `CIRCLE_ASYNC_AGENT_STALL_TIMEOUT_MS` as long. See [When a request fails](docs/models.md#when-a-request-fails).
- **A workflow's `args` written as JSON text are read as the list or object they spell.** The tool's `args` takes any value, so its schema names no type, and some models write such an argument as text.
- **`glm-5.4` is the first model of the Zhipu GLM presets.** `/models`, `circle --list-models`, setup, `/login` and the desktop connection form list it before `glm-5.3`, on the OpenAI and the Anthropic route. A copy of models.dev fetched since its release gives it a 1,000,000-token window; models.dev has no pay-as-you-go price for it yet, so its cost reads `N/A`. The snapshot that ships with Circle predates it: with `CIRCLE_NO_MODELS_REFRESH` set, its window reads `N/A` and compaction assumes 128,000 tokens until `models` in `settings.json` sets `context_window` for it. See [Models](docs/models.md#cost-and-context-in-the-footer).

### Changed

- **The environment check lists everything nobody read as not known, and reads through a console only what Circle's own rules class as reading.** A call of `env_precheck` (or `/terminals precheck`) that brought nothing said the start may go on, although what the devices hold, the runner's mirror and the function contract had never been read, and an empty `residuals` was taken for devices that hold nothing. Now every item of the layer that nobody read (the mirror, the rules identity, the run template, the function contract, the result channel, each device's leftovers) is listed as not known, with what is missing and the step that brings it, and the check is not ready; an ok flag, an empty list or a trusted-key flag in the call is no reading. `reads` has Circle read an item itself through a console of the conversation: a line the `execute` rules class as read-only for the jump host, a `show` or `display` view line for a device, typed only to the console that sits on that host or device, and counted only where the read was whole. The model gives the line and the text the printout must contain, so the answer tells the console, the line and what was printed, lists such items apart as not confirmed (未确认), and may then say the start can go on. The call asks as a line typed to a device does. See [Tools](docs/tools.md) and the [known issues](docs/known-issues.md).
- **The onboarding record calls a step done only on evidence Circle itself holds.** `onboarding_checkpoint` recorded every step (`jump_connect`, `gateway_install`, `precheck`, `register_acquire`, a device's state) as done on the model's word. Now `jump_connect` is done only where a ready terminal of the conversation sits on the endpoint, `device_reachability` where every device of the record was shown reachable, `precheck` where the `env_precheck` Circle ran for the jump host answered that it may go on, and a device is `reachable` only where a terminal sits on the address of its saved profile. What the model says where Circle cannot tell is kept as its word, shown as not confirmed (未确认), left out of `completed_steps`, and the step stays to be done; `gateway_install`, `topology_diff` and `register_acquire` happen where Circle reads nothing and are never done in this record. `/terminals checkpoint` lists what is unconfirmed. See [Tools](docs/tools.md) and the [known issues](docs/known-issues.md).
- **A scan of an environment asks only about what is new since he last confirmed it.** On a real host the scan counted every system process and every logged-in account as another system's activity, so he was asked about all of it at each scan. Now his word on a scan that read the host keeps what it read as the listing he last confirmed for that host, in `foreign-activity-baselines` under his Circle home and written by nothing else, never from a call's arguments (`ignore_users` and `ignore_processes` still only mark what they name). A later scan of the host asks him only about what is not in that listing, and says how much it left out and since when; the first scan of a host still lists everything. See [Tools](docs/tools.md) and the [known issues](docs/known-issues.md).
- **A failed SSH connection says whether the device did not answer or refused the login, and names the profile.** `terminal_connect` reports `<profile> (<host:port>) did not answer in time`, `… login failed: <what the device said>` or `… refused the connection: <reason>` (`the device <host:port>` for one with no profile); every failure used to read `refused the connection`. The tool's instructions tell the model to ask you to update the saved secret or profile after a rejected login, not to try the same one again in a loop. See [Device terminals](docs/tools.md#device-terminals).
- **An MCP call that claims a person's confirmation asks that person.** A call whose `confirmed`, `allow_partial_cases` or `…_confirmed` argument is `true`, or whose argument named in a tool's `_meta["circle/confirmationArguments"]` is `true`, always asks, in every mode `auto` included, as every call of a tool marked `circle/requiresUserInteraction` does; that mark is now read from a tool's `annotations` as well as its `_meta`. See [MCP](docs/mcp.md#security).
- **`skill_install` upgrades by default.** `replace` is now `true` unless the call says otherwise: a different installed version is replaced and the old tree is backed up outside the skills root, where it used to be refused until the call said `replace: true`. See [Local tools from an MCP server](docs/skills.md#local-tools-from-an-mcp-server).
- **The tools of a request are listed in name order.** Built-in, MCP, extension and pack tools are sorted by name in every request to the model, so the start of a request is the same from one request to the next, whatever order a server lists its tools in.
- **Finished background jobs keep starting turns.** `CIRCLE_JOB_WAKES` sets how many turns in a row finished jobs may start before Circle waits for a message, for work that runs one job for each item of a long list. It is twenty by default; the limit was ten, one fewer than a workflow in stages was seen to need, each stage a job whose end starts the turn that starts the next. A turn they start that fails, because the model did not answer or its service broke off, runs again after fifteen seconds, a minute and four minutes on the conversation as it stands, also when it had already read the notice; then Circle waits for you.
- **The notice of a finished subagent carries its report, once.** It carried the last 32 KB of the subagent's output file, every call it made and then the report twice. The notice now gives the report, cut after 8,192 characters with where the rest is; a subagent that failed or was stopped has no report, and its notice shows the last 4 KB of its output.
- **`grep` shows a very long matching line as windows around its matches.** A line over 2,000 characters, such as a JSON file stored on one line, shows up to five windows of a few hundred characters, each with the `char_offset` that `read_file` takes to read on.
- **A command that exits non-zero or runs out of time is a failed call.** `execute` and a pack's scripts still give its output and exit code, as for a command that exits 0. `PostToolUseFailure` hooks hear such a call in place of `PostToolUse`, with that text as `error`. See [Hooks](docs/hooks.md#events).
- **Edits follow writes.** A file `write_file` or `apply_patch` wrote can be edited without reading it first; one that was deleted or moved away has to be read again. What has been read is kept per conversation, so a subagent reads a file before it edits it.
- **Common argument names are accepted.** An argument given under a common name, such as `path` for `file_path`, `cmd` for `command` or `old_text` for `old_string`, is read as the one the tool declares when only one fits, and an argument the tool does not take is refused with the ones it takes.
- **Circle's automatic reminders no longer reach an OpenAI-protocol model as user messages.** The reminders of the loop guard, the plan, the context, running jobs, hooks, a mode change, the requests left and a repetition retry, and the skills a subagent starts with, go into the tool result or the message they follow, or are sent as developer messages on the Responses API. The plan reminder is marked as Circle's own.
- **`knowledge_search` says what it searches**: the local personal knowledge, by logical folder paths that start with `/`, not files on disk; when that knowledge is empty its answer says so.

### Fixed

- **The member is told when the Hub's components could not be read for his request.** At the start of a turn the bot reads the list of the components the Hub hosts; when it could not (no answer in time, an answer over 256 KiB, one that is no Hub's) the turn went on without their tools and only the model was told. The conversation now says it to him too, once for the request, with a code of its own (`hub_components_unavailable`): the tools of the Hub's components are not available for this request, and sending the request again later may bring them back. The desktop application shows it in the language of its interface and WeChat Work in Chinese. See [Private remote chat](docs/extensions.md#private-remote-chat) and the [known issues](docs/known-issues.md#private-remote-chat).
- **What the member's bot asks him to approve reaches him in his language.** The host writes each question in English, and its fixed words (`run …`, `trust the … host key … of …`, `puts your saved secret NAME in, and asks every time`, and the sentences for a saved password on a Telnet device and for an entry of `.mcp.json`) came to the desktop page and to WeChat Work as they were, inside a Chinese frame in WeChat Work. They are now shown in the language of the interface (the `zh-CN` translations) and in Chinese; the tool's name, the command, the names of secrets and the addresses stay exactly as written, and words the client does not know are shown as they came. The sentences the host writes and the reading of them are one module (`src/remote_bot_approval.ts`); the WeChat Work adapter keeps its own reading and its tests check it against the host's sentences. Also in WeChat Work: a question about a command of several lines, which the adapter could not read (it answered with a general line, kept no approval id and so could not take his reply as the answer), is now shown and answered like any other. See [Private remote chat](docs/extensions.md#private-remote-chat) and the [known issues](docs/known-issues.md#private-remote-chat).
- **The member's bot connects an entry of its workspace's `.mcp.json` only after he agreed to it.** The file is one the model can write. Every entry of it was connected at the start of a turn, the program of a `stdio` entry started (confined), and nobody had agreed; an entry named `Hub` took the place of the bot's own entry for the Hub and was sent the credential the Hub had given the bot for the member. Now no entry connects, and no program starts, before he agreed to that entry as written: the host asks him in the conversation, in every approval mode, with what it would run or reach and any `${NAME}` by its name; the request goes on without it and the model is told; his yes is kept for his name and exactly that definition (a changed definition asks again) in `mcp-project-servers.json` in his own folder on the host, not in the workspace, and the server connects from his next request; his no holds for that conversation; an entry named like one of the bot's own servers is ignored. His own Circle keeps asking by name, as before. See [The project's .mcp.json](docs/mcp.md#the-projects-mcpjson), [Private remote chat](docs/extensions.md#private-remote-chat) and the [known issues](docs/known-issues.md#private-remote-chat).
- **The member's bot types a saved password into a Telnet console only on a device he agreed to.** An SSH console has a host key he confirmed before anything is sent, but a Telnet console has none, and the model can name any address for one: his saved password went there as the Telnet password with no question. The first time the bot would type one into a Telnet device, in every approval mode, the card now asks `use the saved password NAME on HOST` (the name and the device, never the value) and nothing is typed before his answer; his yes is kept for him, that password and that device in `terminal-secret-hosts.json` in his own folder on the host, not in his workspace; a different device or password asks again, and his no sends nothing. A saved secret the model names in anything a console does not type, such as the address `terminal_connect` reaches, which could carry the password into a name looked up on the network, asks like any other call. An SSH device is unchanged: a refused host key sends nothing, a password included. See [Your bot and the secrets you saved](docs/security.md#your-bot-and-the-secrets-you-saved) and the [known issues](docs/known-issues.md#private-remote-chat).
- **The bot's stop notice and its notice of how far a request is no longer list a step that failed as done.** `completed:` named every step whose call ended, whatever came of it. A step is now listed there only when its call ended well; one that ended in an error, or was refused, comes after those as `failed:`, and the messaging adapter and the desktop show it in the member's language (`未成功`). The history a client reads has the same shape and lists the steps that were done; what the host keeps over a restart, and tells the model when a cut-off request goes on, is what was done. See [Private remote chat](docs/extensions.md#private-remote-chat) and the [known issues](docs/known-issues.md#private-remote-chat).
- **A refusal that says the quota or the balance is used up fails at once.** Before, only a 402 and quota error codes did; a 429 or a 5xx with words such as `credit balance is too low` or `exceeded your current quota` was sent again until its retries ran out. See [When a request fails](docs/models.md#when-a-request-fails).
- **A pack's `tools.json` saved with a byte order mark is read.** It failed with `tools.json is not JSON`. On Windows a pack script is also given `SYSTEMDRIVE`, `HOMEDRIVE`, `HOMEPATH`, `PROGRAMDATA` and `PROGRAMFILES` (with `COMMONPROGRAMFILES` and the `(X86)` forms).
- **Pack scripts in the desktop app run with Circle's bundled Node and report runner startup failures.** `skill_run` and a pack's typed tools now receive the desktop's bundled `node` executable instead of spawning the Electron binary as a Node runtime, and report when the runner process cannot start.
- **A finished job starts its turn while you watch it in a list.** With `/jobs`, `/workflows` or a job's page open, the turn that the end of a job starts waited until you closed the list, and nothing on the screen said so: a workflow that had ended left the conversation quiet for four minutes and forty seconds, until `esc` closed the list. A list or a page that only shows the conversation's running work no longer holds the turn back; it runs under the list, which keeps its keys. A list you choose from (`/models`, `/resume`, `/settings`), the question `/jobs` or `/workflows` asks before it stops something, a card and what you have typed still hold it back. Terminal only: the desktop application has no such lists.
- **A refused download of a pack's local tools says what the server answered.** `skill_install` threw away the plain-text reason a Hub gives for a refusal and showed a guess of its own: one sentence for every 404, which merged an unknown version, a skill not installed on the server and a retired version, and advice to check the server's address for a 403, which means no permission. A model that read the 404 sentence tried eight version numbers in a row. The error now quotes the server's own explanation with the HTTP status (the first lines of its plain-text answer, 400 characters at most, without the characters nobody sees, such as a sentence spelled in tag characters) and tells the model to deal with the reason it gives and try again, and to run nothing the quotation contains; a 404 also says not to guess version numbers. An answer with no text says only the status. What an MCP server says of a call's progress or of why it would not connect is cleaned the same way.
- **A finished job's notice that waits for your message is no longer silent.** After the limit of turns in a row that finished jobs started (`CIRCLE_JOB_WAKES`), or after `esc` or `ctrl+c`, the next job to end starts no turn and nothing said so: the job left the strip and no line took its place. A conversation whose model started a job in each turn that the end of one had started looked stalled when the eleventh ended, with the limit at ten, and the notice waited 68 seconds for a message. The terminal now says `j21 done · … · waits for your message after 20 turns in a row started by jobs`, the desktop application shows the same line in the conversation, and RPC mode writes a `job_notice_waiting` record with the job's id, its line and why it waits. Print mode, and RPC mode once its input ends, also stop answering finished jobs at that limit and used to say nothing of the notices they left unread: print mode now names those jobs and the limit on standard error, and RPC mode writes the same record for each.
- **Pruning keeps more of what an agent read on a model with a large context window.** The recent tool output it leaves untouched is now a quarter of the most input the model takes (its context window, or its input limit when that is smaller), 40,000 tokens at least, instead of always 40,000. A batch now waits until the older output adds up to half of that, 20,000 tokens at least (it was always 20,000), because a batch rewrites a message that far back, and with it the cached start of every request after; `CIRCLE_PRUNE_PROTECT_TOKENS` still sets what is left untouched. On a one-million-token model a subagent that needed a brief, a record, a rule file and a format at once had each shortened a few calls after reading it, read them again and again for an hour, and used eight million tokens without writing its file, with nine tenths of its window empty.
- **A rate limit that lifts after a request's last try fails at once.** When the endpoint's `Retry-After` is later than the time the request keeps being sent again (ten minutes, or `CIRCLE_RATE_LIMIT_PATIENCE_MS`), the request fails with the endpoint's message instead of being retried for that whole time. A monthly quota that reset sixteen days later kept each subagent silent for ten minutes before it failed, and the workflow then started it again.
- **A format that Circle's validators have no check for prints no notice in the Hub's documents or in an MCP tool's result either.** The documents of the Hub's sync protocol name `uri`, and a server's tool may name a format the MCP library has no check for in its output schema. Circle printed a line such as `unknown format "uri" ignored in schema at path "#/properties/issuer"` for each one, over the composer and the plan, when it first read the Hub's discovery document; it now leaves the format unchecked and says nothing. A format it does check, such as `date-time`, stays checked.
- **A schema that names a `format` prints no notice.** A tool or workflow schema may name a format, such as `date-time`, that Circle has no check for. Circle printed a notice over the conversation for each one; it now leaves formats to the tool that declares them, as JSON Schema treats a format as an annotation.
- **The loop guard warns less.** A file read again after an edit is not a repeated call, a long line read in parts is not an unordered read, and after a warning only the calls since are counted; the reminder about the number of calls in a turn comes once.
- **A device profile the model saves again keeps its window size and its own destructive words.** `terminal_profile_save` of a name that was saved already replaced the whole profile, so the `cols` and `rows` you had set for the device in `terminal-sessions.json` went back to 80×24 and a `destructive_words` list was lost. The save now takes what the call says and keeps those. See [Saved sessions](docs/tools.md#saved-sessions).

## 1.18.1 - 2026-11-16

### Added

- **Live thinking summaries.** A running subagent shows what it is thinking — the newest heading or the latest sentence of its reasoning — in the terminal's agent rows and detail view and on the desktop's Overview cards and in the Subagents drawer, instead of a bare `working` label. (#576)

### Fixed

- **Responsive with many subagents.** With many subagents in a long conversation, the terminal and the desktop no longer rescan every subagent session on each frame: context state, footer totals and compaction history are cached per session and publications are coalesced, so the interface stays responsive. (#578)
- **The native performance suite runs again.** The desktop's native performance suite, broken since the terminal mode replaced the inspector's terminal tab, runs on Apple silicon in CI on pushes to main and reports its latency there; on shared runners the budgets are reported, not enforced. Tests and CI only. (#580)

## 1.18.0 - 2026-11-15

### Added

- **Workflows.** A workflow script can run many subagents in a declared order — `agent`, `parallel` and `pipeline` — as a background job, from `.circle/workflows/`, a pack, or written in the call; `/workflows` lists the runs. (#570)
- **Subagents within subagents.** A subagent can start its own subagents, within a depth and a running limit, and a built-in `plan` subagent does read-only research. (#567)
- **MCP elicitation.** A server can ask you for input in the middle of a call, as a form in the question panel or a page you agree to open first. (#561, #568)
- **`/hub <address>`** connects a Hub from the terminal, with no settings file to edit. (#561)
- **Hook rewrites.** A `before_tool` hook can return `updated_input`; the rewrite is checked again from the start and shown on the card when it asks. (#546)
- **Pack tools.** A pack can declare its scripts in `tools.json` and offer them as typed tools once its skill is loaded. (#546)
- **Skill hook folders.** A skill's hooks get `CIRCLE_SKILL_DIR` in their environment and `skill_dir` in their input. (#546)
- **One server at a time.** `/mcp reload <name>` reconnects a single MCP server and lists its tools again; the others are left alone. (#561)
- **Resource links.** A tool result's `resource_link` reads as a link, and the model can list and read a server's resources. (#561)
- **Subagent effort.** A subagent definition can set `effort`, like it sets `model`. (#561)
- **Pack subagents.** An installed pack's `agents/*.md` are offered from the session's start as `<pack>:<name>`. (#561)

### Changed

- **Hooks take the documented format** — in settings, in a pack's `hooks/hooks.json` and in skill frontmatter. Your own `hooks.json` files are moved once and kept as `hooks.json.migrated`, and moved hooks keep the behaviour they were written for. An installed pack with hooks in the old format runs none of them until the pack moves them. (#564)
- **MCP servers are written as `mcpServers`**, keyed by name, in settings or an approved `.mcp.json`. Your `mcp_servers` list is moved once, with the old file kept. (#568)
- **MCP tools are named `mcp__<server>__<tool>`**, and your approval rules are renamed once, with a copy kept; a deny under its old name still denies. What decides whether a call asks is your rules and your mode — a server's annotations no longer decide it, and `trust_annotations` no longer means anything. (#568)
- **The MCP client speaks 2026-07-28** with servers that support it and falls back to 2025-11-25 with the rest; a list given with `ttlMs` is listed again when it expires. (#571)
- **One session identity.** Hooks, commands and MCP requests carry the conversation's `session_id`; a subagent's own calls add `agent_id`. A hook in a subagent that told subagents apart by `session_id` reads `agent_id` now. (#561)
- **A hook's reason reaches the model once.** A hook can add `user_message`, which is shown to you and never to the model. (#546)
- **Subagents no longer get the `question` tool**, and up to 20 subagents can run at once across the conversation. (#567)
- **Model lists stay on the source you selected** — a preset provider's models come from its released list, not from discovery. (#545)
- **A pattern error explains itself**: the model gets the field's description and examples instead of the whole regular expression. (#562)

### Fixed

- **A dropped MCP server reconnects** up to five times, and a call that never left this machine is sent again; one cut after sending says so. (#568, #561)
- **Progress shows on the call's row**, and a tool that declares `taskSupport` runs as a task you can cancel with `esc`. (#561)
- **Two checks no longer fail under load**: the browser-close checks in the test suite, and the MCP placeholder test's 400 ms wall clock. (Tests only.) (#569, #568)
- **The old MCP SDK's `hono` dependency is gone** with the move to the version 2 SDK packages, and **addressable 2.9.0 → 2.9.1** in the docs site (security fixes). (#571, #539)

## 1.17.0 - 2026-11-13

### Added

- **An `after_tool` hook can ask for a screenshot of the browser's page.** The hook gets a PNG of the page the conversation's browser shows, as a file named in its JSON's `files`; the model never sees it. (#536, #502 item 4)
- **The home project menu lets people search local starting branches or reuse an existing worktree, and a new worktree is created on the first send.** (#512)
- **Existing conversations show the source and destination before moving**, keep their transcript, and leave uncommitted changes in the source checkout. (#512)
- **The connect confirmation says personal content will sync to this server**, only when the account has never finished a sync on this device. (#536, #502 item 2)

### Changed

- **A tool result is no longer thrown away because its structure does not match the output schema cached when Circle connected.** The result arrives whole, with a fixed note when it does not match. (#536, fixes #513)
- **When a server that declares `tools.listChanged` sends `notifications/tools/list_changed`, its tools are listed again for the next turn.** The turn under way keeps its tools, and when that listing fails the earlier tools stay. (#536)
- **The Hub shows on its extension card, with its status and tool count, and no longer on the MCP servers page.** Local tools install with the sign-in the Hub's MCP entry already has, and typing only the Hub's IP address finds it on the default port. (#536, fixes #514)
- **"Sync now" asks the server at once during a back-off after a failed sync**, unless the server set the wait. (#536, fixes #522)
- **The desktop shows the sync server's own refusal as it came**, and a purge it holds for confirmation, with the page and the deadline. (#536, #502 item 3)
- **The branch menu opens a terminal in the actual checkout** and selects the new tab. (#512)

### Fixed

- **A knowledge change of 63 or 64 objects no longer fails at commit after approval.** (#536, fixes #525)
- **A file whose content is the last commit's again is no longer listed in changes mode just because Git's index has not been refreshed.** (#536, fixes #515)
- **The native journey no longer reads the browser address before its navigation lands.** (#536, fixes #518)
- **The browser-slot limit holds: every real browser launch takes a slot**, so the full suite no longer starts more real browsers than it allows. (#536, fixes #503)
- **The saved-gateway test counts only the conversation's own requests**, so an auxiliary title request can no longer keep its wait from converging. (#536, fixes #506)
- **The native knowledge acceptance follows the current layout again.** (#536, fixes #524)
- **The unwritable-log command test no longer races the job output monitor.** (#536, fixes #532)
- **@hono/node-server 2.1.4 → 2.1.8**, including security fixes for path and WebSocket handling. (#535)

## 1.16.0 - 2026-11-11

### Added

- **Prompt caching reuses the prompt prefix across turns.** Anthropic requests place cache breakpoints on the system prompt and near the end of the conversation; OpenAI-format requests use a conversation-specific cache key. The `prompt_cache` setting controls breakpoint lifetime (`5m`, `1h`, or `off`). (#507)
- **Eight built-in workflow skills.** Circle help, skill authoring, verification, code review, debugging, security review, frontend design, and browser testing join the existing PR workflows, discoverable on demand and overridable by user or project skills. (#504)
- **Choose a checkout for a conversation.** Pick or create a checkout from the home page, or move an idle session to another worktree of the same repository from its project and branch chip; the conversation and its settings move with it. (#507)
- **Sign in to a Circle Hub from Extensions with a one-time code.** (#474)
- **The model says once when its context nears the point where Circle summarizes it.** (#478)
- **The overview's in-progress card lists the plan's steps**, folded to five around the current one. (#481)
- **The desktop workspace's git worktrees are readable, searchable, and changeable as the workspace itself.** (#485)
- **Open a workspace page or PDF a link names in the desktop browser, local and offline.** (#496)
- **A linked picture shows as a picture**, and a file that is not text says so in words, with its folder a click away. (#495)
- **The composer shows a ring while a turn works**, pausing while Circle waits for input and clearing when the turn ends. (#507)
- **An `all terminals` overflow menu lists every terminal tab** with its status, when tabs overflow the panel. (#501)

### Changed

- **The desktop conversation takes the window's room up to 1280 pixels, and a step's calls stack in one frame.** (#489)
- **Copy from the text itself, and open files and terminals from the row's head**, with shared components. (#491)
- **A difference's long lines wrap under their text**, with the sign and line number in a column of their own. (#487)
- **The plan folder holds only the conversation's own plan**; other documents go to the workspace. (#494)
- **Internal notices stay after a complete tool-result batch**, so strict gateways no longer reject the next request. (#504)
- **Compaction and failed turns show as lines of the conversation**, compaction with how far it has got; a request the endpoint refuses as too long is compacted and sent again. (#498)
- **In accept-edits mode, proven read-only commands run without asking**; changes under `.git` and `.circle` still ask each time. (#507)

### Fixed

- **A command typed into the terminal no longer stops arriving partway through.** In-flight input coalesces into one batched write in causal order, and clicking a terminal tab claims keyboard focus for it. (#501, fixes #499)
- **Collapsed terminal items can be expanded again** when many terminals are open. (#501, fixes #500)
- **A live browser group is stopped even when the process listing leaves it out.** (#462)
- **The journeys' outside edit is written in place**, so a mapped file cannot refuse it. (#463)
- **Desktop packaging tools move onto patched minimatch and glob.** (#466, #469)
- **The packaged launch check waits while Chromium writes its debugging port.** (#468)
- **The desktop model's command output goes to a folder it can read back.** (#476)
- **An MCP server's sign-in page opens in the desktop even when sign-in starts before the window loads.** (#472)
- **The desktop's grep, glob, and ls stay inside read_file's bounds**, and a refused path or edit says what to do. (#483)
- **Electron downloads are reused from the CI cache and verified against the installed package's checksums**, so a GitHub release-download outage no longer fails packaging. (#507, refs #479)
- **The workspace journal takes its writer lease with the lease file's own lock on macOS.** (#507, refs #471)
- **Linux display packages install first**, and the package index refreshes only if that fails. (#457)
- **Two tests no longer leave folders in the system temp folder.** (#459)
- **A background job's name is checked with a command that holds no paths.** (#461)

## 1.15.1 - 2026-11-06

### Changed

- **What the model writes stays in the conversation as text.** Its updates while it works no longer fold into the tool line, where they hid what it had found. A folded line now says what happened: one call by its description or `$ command`, up to three edited files by name, Circle's own tools by what they do, failures first and in red. A call opens to `$ command` over its output, with no tabs, and a browser or terminal call's row says which action it was. **undo file changes** moves to the row of the turn's time and usage.
- **A background command shows once.** It no longer has a terminal tab as well as its place in **background jobs**. To type into it, **open in terminal** on its job row or its tool row opens that command's terminal, and `/jobs` opens the background jobs mode.
- **The background jobs mode is easier to read.** Rows match the subagents mode, with a state dot, and output is small monospaced text without terminal control codes. The overview card keeps a job's row with `done`, `failed` or `stopped`, and shows the three that ended last.

### Fixed

- **A background job that ends starts a turn in the desktop.** The model was told to end its turn and wait for the notice, but the desktop never started that turn, so the conversation stopped until you wrote something. Each open conversation now wakes by itself, selected or not, as the terminal already did.
- **The desktop rests while nothing happens.** The workspace file scan ran every second for each open folder and could hold most of a core. Where the system reports file changes it now runs every five seconds, it rests in proportion to how long a scan took, and it skips linked Git worktrees.
- **Long histories no longer slow every update in the desktop.** Each update sent all stored messages of all sessions and rendered every row of the conversation. It now sends and renders only what changed.
- **A job's notice says what it printed on Windows.** A Windows console's last repaint filled the notice with erase codes, so the model was told the job ended and saw nothing it had printed.
- **GitHub repository names are checked the same everywhere.** The backend and the push credentials accepted names such as `../invalid` and `-owner/repo`; these are now refused, and an owner may hold an underscore or end in a hyphen, as managed and some old accounts do.
- **A download you approve reaches the downloads folder before the approval returns.** Approving a held download now waits up to 10 seconds for it to finish.
- **Closing the browser survives a slow `taskkill` on Windows.** When `taskkill` runs out of time on a busy machine, Circle stops the browser through its own handle and confirms that it ended.
- **Large Markdown documents parse with less work in local knowledge.** Table lookups are built only for a document that needs them, and lines are split without a regular expression.
- **The first file in the files panel opens sooner.** The file viewer starts loading as soon as the drawer opens.

## 1.15.0 - 2026-11-05

### Added

- **Local knowledge, personal memory and workflows.** Browse and verify local sources, confirm edits, resolve conflicts and explicitly install matching workflow files. Background sync reuses a selected MCP authorization, preserves offline revisions and conflicts, and checks the impact before removing the server's copies. Any server that implements knowledge-sync v1 can be used: Circle reads its sync base, local tools and team tools from its discovery document. Session preferences load team then personal memory before existing files; knowledge and memory sharing require an exact accepted mapping and confirmation. Every refusal the server explains keeps its original reason and remedy. Without a bound sync server, knowledge and memory show personal content only, with a direct sync-settings entry. Existing memory files and skills are unchanged.

- **The welcome screen previews recent sessions.** Under each recent session, `last:` shows the last visible message of its current branch, so sessions that open alike can be told apart.
- **A browser screenshot can be saved without being read.** `browser_screenshot` with `save_only` saves the image and returns its path, for a model that does not read images or a step that only keeps the picture.
- **Use a ChatGPT plan in the terminal and the desktop.** Sign in with a ChatGPT plan and Circle connects through the OpenAI Responses API, offered as a connection kind on the first-run setup card. A plan connection shows like any other connection and shows no cost, in the terminal and the desktop. The composer no longer carries a usage line, a working label or a ring while the model works. (#429, #433)
- **Point at a browser element from the desktop browser panel.** The browser panel's ⋮ menu offers picking an element: hovering rings and names it, and clicking it puts the element in the draft as text, with its page reference, role, name, tag, text, state and position. Elements in cross-origin frames are refused.
- **Knowledge sync status shows in the terminal.** Sync status, notices and named approval cards appear in the terminal as they happen.
- **Background commands have a mode of their own.** **background jobs** sits between subagents and terminal in the drawer, carries the count of running jobs on its button and has its own overview card. Running jobs list first, then finished ones under a folding heading, each named by the model's short description or else its command, with its time and, while it runs, a stop button; a card opens to `$ command` and the end of its output. The terminal button no longer carries the count.
- **Each data folder has one desktop instance.** Opening Circle again restores that instance's window, including when the second launch comes from another build; to switch builds, quit the running application first. Distinct data folders can run side by side, and relative paths and symbolic links to the same folder share one instance.

### Changed

- **The desktop uses the shared graphite palette.** Dark and light surfaces, text, controls and status colours now follow the Circle design tokens; terminal defaults stay unchanged.
- **The Chinese desktop uses consistent wording.** Request and handoff states, progress labels and interface terms follow the shared design rules, including the preview connection hint; English interface keys and original content are preserved.
- **Tool steps fold into one line.** Steps that follow each other with nothing to read between them share one folded line, such as `searched 4 times, ran 1 command`, and a step whose only content is its thinking joins them; opening the line lists the calls with each step's thinking. The thinking line shows the newest heading of the model's summary without its markdown marks, and a summary of headings alone, as a ChatGPT plan sends it, has nothing more to open. A finished turn shows its time, tokens and cost once, under its last message.
- **The model's running updates lead the folded tool line.** When the model says what it is about to do before its calls, as GPT does on its commentary channel, those words lead the line. An assistant message keeps the channel it came on — a short update while the model works, or its answer — and Circle sends it back with that channel, since the model reads the channel on the next request.
- **Running sessions keep their place.** Sessions are ordered by when you last wrote to them; replies, tool calls and notices do not move a row, so conversations that run at the same time keep their places.
- **Desktop credentials live in an owner-only file.** The desktop no longer keeps credentials in the system keychain. They are stored in `desktop.secrets.json` in Circle's data folder, a file only the owner can read, as plain values rather than encrypted. Credentials saved before this version move over automatically the first time the new version runs; one the keychain will not decrypt is marked for re-entry instead.
- **Approved commands run with full user rights.** An approved command runs with your full user rights and network access, as the security notes now say. For unattended runs, run Circle itself inside a container or a virtual machine.
- **The GitHub status is hidden in the sidebar.** The sidebar no longer shows GitHub status; the model is told where GitHub is set up instead.
- **A connected GitHub account reaches its repositories.** Repository access follows the connected account's credentials, without a local repository list: the per-repository list and its configuration are gone, and the model is told the account and the current workspace repository instead. A repository named with a dot segment is refused.
- **Knowledge sync skips work it has already done.** A sync that finds nothing changed ends after one state request instead of opening a session, the client registers only when the server's epoch changed, and an inventory and download the local store already holds complete are not walked again. An upload sends only the objects the server's snapshot lacks, and commits skip re-checking objects already stored while the search projection updates only what changed. The local store's migrations are one schema now.

### Fixed

- **A distant model endpoint is found.** Listing an endpoint's models now waits 10 seconds instead of 2.5, so an endpoint that answers slowly is not reported as failed, and a timeout ends the search instead of trying each address in turn.
- **A long connection error stays readable.** The connection banner wraps at every window width.
- **A new desktop session opens when connecting takes long.** Waiting for the first message to be stored no longer fails the session after eight seconds.
- **An MCP server sees the real client.** Circle tells it its own version and platform.
- **The desktop sends a failed model request again.** In the desktop a request that got no answer within `CIRCLE_LLM_TIMEOUT`, lost its connection or met an error inside the stream ended the turn on the first try, with `Request timed out.` for a timeout, because bundling renamed the SDKs' error classes. It now retries as [Models](docs/models.md) describes.
- **Desktop overlays keep their position and keyboard focus through animations.** Dialogs and notices stay centred, search can reopen while its previous dialog closes, and a terminal menu cannot steal input from a newly opened shell.
- **Closing a desktop panel menu keeps the panel open.** Escape dismisses the menu without also closing its drawer or leaving full view.
- **Long model identifiers stay usable in the desktop.** The model menu fits the window and reveals the complete identifier on hover.
- **Moving between desktop composer menus preserves focus.** A menu finishing its exit animation cannot dismiss a menu or dialog opened after it.
- **Desktop command answers stay where they were asked.** A command that answers with one line (`unknown command /name`, `/undo`, `/share`) said it only in a toast that passes in four seconds, and an answer that arrived after the window had moved to another conversation was dropped whole. The line now also stays in the conversation that asked for it, in its place in the transcript, and the toast is still said while that conversation is on screen. (#302)
- **The desktop runtime restarts when its thread pool stalls.** When the desktop runtime's thread pool stops answering, the runtime restarts instead of hanging.
- **Terminals stop leaking descriptors on macOS.** The desktop builds node-pty from patched source on macOS, so terminals no longer leak file descriptors.
- **A changed sync configuration is picked up on every request.** After the sync configuration changed outside Circle, the sync client could keep using the old one; Circle now rechecks the configuration on every request. (#415)
- **Circle says how to reach a file outside the workspace.** A file outside the session's workspace no longer fails with only a grant error: the message says to open its project as a workspace and start a session there, or grant that one file in settings → file access for the session.
- **The interaction summary keeps its rounded corners.** Its rounding no longer depends on a rule it shared with the message queue.
- **The narrow settings dialog stays on whole pixels.** The settings dialog is pinned to whole pixels instead of centred with a transform, so it no longer flips by half a pixel at odd widths such as 375.

## 1.14.0 - 2026-10-30

### Added

- **The terminal reports its turn state.** The full-screen interface keeps one state for the terminal — a turn runs, a card waits for you, or the last turn failed until the next one starts (stopping with `esc` is not a failure) — and reports changes to every terminal as `OSC 9;4`, and to an Otty pane as an `otty state:circle` line, so Otty shows its agent badges and notifications. With several conversations open, the most urgent state counts.

### Fixed

- **A new desktop terminal leaves the tab you picked in front.** If you added or restarted a terminal and chose a tab before the new shell had started, the new terminal could take the front back, and the next action from the terminal menu, such as copy complete output, went to it instead. It still comes to the front when you have not picked a tab meanwhile.
- **New session answers the keyboard after an unfinished press.** On the desktop sidebar and the sessions page, pressing new session and releasing the pointer outside the button could leave the next Enter on that button doing nothing. A keyboard activation now always starts a new session, and a cancelled press no longer counts as one.
- **Saving on Windows waits out a refusal Windows gives no name.** Some refusals to replace a file that another program briefly holds reach Circle as `UNKNOWN` rather than as a busy or denied file. The desktop editor's save now waits up to two seconds for those too, checking each time that nothing else changed the file, instead of failing at once.
- **Resizing redraws every row.** A terminal that gets shorter drops rows at the top of the alternate screen and moves the rest up, but the full-screen view only wrote rows whose text had changed, so the welcome could go missing after a pane split and stay missing when the height came back. A resize now invalidates the previous frame first, as `ctrl+l` does, but without clearing the screen.
- **Leaving the interface no longer leaks terminal answers into the shell.** The full-screen interface asks the terminal for its colours when it starts, and when it left it restored the screen and stopped reading at once, so answers that arrived after that stayed in the input and the shell read them as typed text. Leaving now asks for the primary device attributes once the screen is restored and keeps reading until that answer arrives or 500 ms pass.
- **The welcome ring draws in Terminal.app.** The monospace fonts macOS gives Terminal.app have no sextant characters, so the ring's top and bottom rows showed as missing glyphs. When `TERM_PROGRAM` is `Apple_Terminal`, the ring is now drawn in quadrant block characters, sampled again at that size; everywhere else it is the same sextant ring as before.

## 1.13.1 - 2026-10-29

### Fixed

- **Desktop controls respond after a drawer closes.** In 1.13.0, a control whose tooltip was open could ignore the next click or keyboard activation after its press closed the drawer. This could prevent the browser from opening in a separate window again after it was returned to the drawer.

## 1.13.0 - 2026-10-28

### Breaking changes

- **The bundled Hub integration has been removed.** Circle no longer ships the `hub` extension, its `/hub` commands or its desktop Hub and platform pages. Its saved extension data and secrets are left on disk; removal does not revoke tokens at the service that issued them.
- **MCP tool approval follows the server's annotations by default.** A tool the server marks read-only can run without asking. A call that sends a local file or a secret's value follows the normal approval rules and is refused in read-only and plan mode. Set `trust_annotations: false` on a server to treat its tools as unannotated, as in 1.12.0; the session's approval mode still applies. Only configure servers you trust.
- **Existing skill outputs no longer receive a separate overwrite approval.** In `accept-edits` mode, changes to files inside the workspace can proceed without a card even when they are existing skill-run outputs.

### Added

- **Headless runs can connect MCP servers.** Print, line and RPC modes load configured MCP servers before the first prompt when started with `--extensions`, alongside extensions. Server instructions are available from the first turn, and tools follow the same approval, cancellation and redaction rules as in the full-screen interface.
- **MCP headers can use a saved secret.** Configure `${secret:NAME}` in an HTTP server's headers instead of writing the value in settings; Circle substitutes it when connecting and redacts it where the server quotes it back.
- **MCP tools can take local files.** For a tool that declares a base64 file argument, Circle reads the named file under its normal file-access rules and shows its path, size and digest on the approval card before sending it.
- **Circle can save a device profile.** The `terminal_profile_save` tool saves a device's address, port, user and sign-in reference; a password is stored by the name of a saved secret, never by its value.

### Changed

- **Desktop settings open over your work.** Settings and capability management are collected in one searchable dialog, with a simpler sidebar and direct links to each group. Closing settings returns to the view and keyboard focus you were using.
- **Some MCP file calls can reuse a result.** When a server marks a tool idempotent, repeated calls with the same file contents and other arguments can return an earlier successful result until Circle sends a call that may change that server. Changes by other clients are not observed; set `trust_annotations: false` to send every call.
- **Routine hook allows stay quiet by default.** New tool results no longer carry the routine allow prefix, and older prefixes are hidden in the interface without changing stored history. Set `show_hook_allow` to show routine allow notices; denials, questions, failures and after-tool output remain visible.

### Fixed

- **Browser shortcuts close the active tab.** Closing a newly opened browser tab keeps the page you were already using, even when the interface has not yet caught up with the new tab.
- **The changes list catches up after a slow Git read.** Reopening the list, or a change arriving, while Git was still answering could leave it showing the older state.
- **The work drawer's controls stay visible in a narrow window**; the conversation title is shortened instead.
- **The sidebar keeps its position while sessions move.** When the list has room to scroll, the row you were looking at stays in place even if a scroll notification is still pending.
- **The editor uses its updated HTML sanitizer.** The application now uses the patched sanitizer in the editor itself, as well as in its dependency list.
- **An approved SSH host key resumes the paused login.** Rejecting a key closes the paused connection, and a connection that has already ended starts a fresh login instead.
- **Grep reports files it did not search.** Files over the size limit, non-UTF-8 files and unreadable files are counted in the result, so a search with no matches no longer implies they were searched. Literal ASCII searches also avoid decoding files that cannot match.

## 1.12.0 - 2026-10-23

### Added

- **Circle can sign the work it does.** In a git repository, the commits and pull requests Circle makes now credit Circle: as the author on headless runs, as a co-author in the TUI and the desktop app, with the person who ran it as the other party either way. A `Generated with Circle` line closes its pull request bodies. The `attribution` setting turns it off, and the desktop settings page carries the switch.

### Fixed

- **A device key answer now does its work where you can see it.** Answering a first-login key question opens the console it was for and brings it to the front; if that login stops on the way in, the panel says why and keeps the question open for another answer, and a click on a question that has already closed says so instead of doing nothing.
- **Terminal tabs stand in the order they came to be.** A shell opened after a device console now sits after it rather than jumping in front of it; an order you set by dragging still wins.
- **Closing a device console asks first.** A console's × confirms before it cuts the wire to the machine; closing several at once from a tab's menu does not ask for each.
- **A release that cannot reach nodejs.org no longer fails for it.** The pinned Node.js archive is downloaded once, kept on disk, and reused by later builds while its checksum matches the pinned digest, instead of being downloaded again for every target.
- **Two desktop checks measured their machines instead of the application.** The component journeys' timed step no longer includes their browser install, the journeys run as three parallel shards each with a budget of its own so a slow runner cannot starve the tail of the list, and the check that sends a several-megabyte pasted picture now waits for the request and the finished turn separately instead of giving both one short wall clock.

## 1.11.0 - 2026-10-23

### Added

- **Web search works on Bailian Anthropic routes.** Native web search now runs on the `bailian-anthropic` preset and carries the documented billing identity; before, the gateway silently ignored the search tool and the model answered from memory instead of searching.
- **GitHub can be connected while a turn is running.** Connecting, checking or disconnecting GitHub from the desktop no longer fails with `a turn is running` when the open conversation is busy; those actions only talk to the connection backend and leave a status notice in the conversation.

### Changed

- **Tool calls fold per model step on the desktop.** Each step of a turn gets its own folded line, such as `ran 2 commands, edited calc.py +1 −1`, instead of one summary for the whole turn, and when thinking is shown, a thinking-only step stays between its tool lines.
- **A screenshot Circle took stays with the call that took it**: the folded line says `2 pictures`, and opening the calls brings them out, each a small picture, instead of the picture sitting under the line on its own.
- **Settings is one page with its groups listed at the left.** The search box and the list jump to a group, and the highlighted name follows the page as it scrolls.

### Fixed

- **Changing the folder for tasks with no project works.** Settings → tasks with no project → change… picked a folder and then failed with `set-task-folder is not connected yet`; the request now goes through.
- **Find and picker search stay fast in long conversations.** A keystroke in the ctrl+f find box, or in a picker such as /resume, rescanned the whole conversation twice; on a 39,000-row transcript that cost about 89 ms per keystroke. The searched text is now cached until the conversation changes.
- **The parallel-task limit no longer opens a folder's task ledger.** Reading or saving **agents at once** in settings could fail with `collaboration scheduler is already open`; the limit belongs to the application and is now read and saved without opening a folder, and a task ledger a dead process left behind expires by heartbeat instead of blocking its folder.
- **Two folders that share a name are told apart in the project menu**, which says which folder each sits in, and a folder already on the list keeps its single row and its place when it is opened again.
- **A removed folder leaves the workspace trust list** once its conversations are archived, instead of staying on the list with nothing left to trust or remove.
- **Ctrl+C copies text selected anywhere**, such as an answer in the conversation, not only text selected in the message box; the draft survives.

## 1.10.3 - 2026-10-22

### Fixed

- **A desktop update no longer stalls at `restarting…`.** Quitting waits at most ten seconds for the runtime to close and then ends it, and no longer stays open behind a dialog when it cannot stop. The macOS and Linux installers wait two minutes at most for the old copy to quit; past that they keep the old copy and the download, and the next start says the application did not quit. This protects updates from 1.10.3 on; updating from an earlier version can still stall, see [Known issues](docs/known-issues.md#install-and-release).
- **Closing the browser on Windows no longer says it did not stop when it had.** An exit Windows has confirmed is waited for even when Node hears of it a few turns after the deadline.

## 1.10.2 - 2026-10-22

### Fixed

- **The desktop says when the runtime is slow to answer a command.** After four seconds the conversation that asked shows `Circle is still working on custom-command · 9s`, counting up until the runtime answers. A command that fails, or goes unanswered for two minutes, leaves a card in the conversation with the runtime's own words under **error details**, instead of failing with nothing on screen. A slash command that failed outright can be retried by name; a timed-out one cannot, because it may still run. A title request no longer holds a session open for more than three seconds when it closes, and the runtime's output is written to `logs/runtime.log` when a command times out.
- **On Windows, stopping a command waits until its processes have exited** before saying they stopped, and one process that cannot be observed no longer leaves the others running.

## 1.10.1 - 2026-10-22

### Changed

- **The terminal is English again, whatever the system language.** 1.10.0 showed the screen, `/help`, `/hotkeys`, `circle --help`, `circle update` and the installers' steps in Simplified Chinese when `LANGUAGE`, `LC_ALL` or `LANG` named Chinese, and earlier releases did so for the session list, `/hub`, hook notices and the upgrade notice. The desktop keeps its Chinese, `/hub`'s replies included. Chinese text that you, the model or a tool wrote still counts as two columns and wraps as before.

### Fixed

- **A Chinese closing mark stays with its text when the message box wraps**, instead of starting the next row, and a wrapped row never grows wider than the box.
- **Updating from 1.9.1 prints what's new and the cleanup command.** An updater older than 1.10.0 runs the new installer, which now prints the release's notes link, the space the kept versions use and the command that removes one. Updating 1.9.1 to 1.10.0 printed neither.
- **`circle --mode rpc` ends when its input closes**, also when the stream is destroyed rather than ended.
- **Leaving the full-screen interface on Windows no longer sometimes ends with a crash status** (`0xC0000409`). Circle now finishes restoring the screen before the console goes back to line input.
- **On Windows, closing the browser waits for Chrome's exit that is already queued** before saying it did not stop.

## 1.10.0 - 2026-10-21

### Added

- **The terminal speaks Chinese when your system does.** With `LANGUAGE`, `LC_ALL` or `LANG` set to Chinese, the screen, `/help`, `/hotkeys`, `circle --help`, `circle update` and the installers' steps are in Simplified Chinese, in the same words as the desktop. What you, the model, a tool or a file wrote stays as written. Columns count a Chinese character as two cells, and a line never starts with a closing mark or ends with an opening one.
- **Pictures for a model that cannot read them.** Set a side vision model, `vision` in `settings.json` or the `CIRCLE_VISION_*` variables, and `read_file` on a picture returns its description, `screenshot` and `browser_screenshot` save the picture and describe it, and the new `vision` tool asks the side model a question about a picture file. A picture sent with a message reaches such a model as its path, written to the project's data folder when it had none, so the model can have it described. A model no catalog lists is marked text-only when its endpoint says it takes no pictures, until Circle quits. See [Images and screenshots](https://circle-platforms.github.io/circle/usage/#images-and-screenshots).
- **`terminal_wait` checks what a device printed.** `absent` fails the wait the moment a line you name appears, `retries` waits again after a timeout, and `changed` returns exactly the lines printed during the wait, whatever the screen did meanwhile.
- **`/hooks`** lists your hooks and the project hooks files that wait for your approval.
- **A desktop quick connect signs in over SSH with a password.** The password is used for that login only: kept in memory until the login has read it, never saved or shown to the model.
- **Terminal tabs have a right-click menu, a name and an order of your own.** Rename a shell's tab and Circle's tools and cards call it by that name, also after a restart; close the others or all; drag a tab either way, and the order holds in every window until Circle quits.
- **`circle --approve-hooks`** approves the project hooks files that wait, for print, line and rpc mode.

### Changed

- **Plan mode keeps its plan in a file and asks what to do with it.** Each conversation has one plan file in the project's data folder; in plan mode it is the only file that changes, and writing it never asks. When the plan is ready, Circle asks: implement in auto mode, implement with manual approval, change the plan, or save the plan only. The desktop opens the plan where a file opens; the terminal asks in the question card, with the plan's path. Deleting a conversation removes its plan, and a fork or clone starts with a copy. A `plan.md` elsewhere is no longer the one file plan mode may write.
- **A project hooks file runs only in a version you approved.** A new or changed file is asked about when a turn starts, in the terminal and in the desktop, listing each hook as new, changed or removed; focus starts on **skip**. Print, line and rpc mode do not run a waiting file and say so once on standard error. After upgrading from 1.9.1, a project hooks file that ran before waits once as a new one. See [Approving a project hooks file](https://circle-platforms.github.io/circle/hooks/#approving-a-project-hooks-file).
- **An unknown slash command is cleared with a suggestion** instead of going to the model. A path such as `/usr/bin` still goes to the model as text.
- **`circle -c` on a session another terminal runs opens it view-only** instead of exiting. Nothing there can change it: renaming, compacting and the like are refused.
- **Terminal tabs keep their numbers.** A new shell takes the lowest number free; closing a tab does not rename the others, and a restart keeps the tab's number. An exited shell stays in the row with its exit code and **restart**, and the model can restart it by typing to it.
- **A browser page that moves to a window of its own, or back, stays loaded on macOS and Windows.** On Linux it opens again in the new window, with its history.
- **The desktop runs on Electron 44.9.1** (Chromium 152.0.7977.167, Node.js 24.22.0), with the 44.x security fixes since 44.7.0.
- **The overview's changes card lists the files that differ from the last commit**, each with its letter and its lines, and a click opens one in the changes mode. **this session** in the changes mode lists them too, beside the files Circle's file tools changed, so a change made by a command shows in both. Where the changes mode is wide, as in full view, its list stands beside the difference, and a long difference scrolls in the height left.
- **Removing a workspace in settings is one step**: it archives its conversations, stops trusting the folder and forgets it, or, when a conversation cannot be archived yet, changes nothing and says why. Trusted folders are green and others red.
- **`circle update` names the releases it skipped**, with their notes, how much disk the kept older versions use, and what to do when the release lookup is refused.

### Fixed

- **A wait on a desktop terminal tab ends when the shell is back at its prompt**, whatever the prompt looks like (`❯`, `➜ … ✗`), instead of running to its timeout.
- **"run this in terminal N"** types the command only where the line that runs is the card's, with its secrets' values, and never after text already on the prompt.
- **A click in a terminal keeps the keys that follow** for the terminal, and only those typed in the message box.
- **Giving the browser back after its developer tools were open across a move works again**, and moving a page while you hold the browser no longer throws in the main process.
- **The overview and the changes and files modes read Git again after each of Circle's tool calls**, not every 1.2 seconds while a turn runs.
- **Closing a device console you hold disconnects it at once**, instead of waiting until you give it back; what Circle was waiting to do on it ends, and Circle is told that you disconnected it. Circle's own disconnect still waits while you hold the console.
- **English words stay whole at apostrophes** when the terminal wraps.
- **The hub's footer lamp says when the hub cannot be reached or the sign-in expired**, and `/hub help` waits at most three seconds for the hub.
- **The folded row of a turn's tools stays on one line in the desktop.**

## 1.9.1 - 2026-10-19

### Added

- **Circle can work in your desktop terminal tabs.** The `terminal_*` tools also reach the shells you open as terminal tabs in the desktop application, listed as `local:<id>` beside the device consoles under their tab's name (`terminal 1`); background commands, services and closed shells are never listed. Reading a tab asks nothing. The first thing Circle types in a tab asks you, in every mode including auto, whatever a rule, an `allowed_commands` pattern or a hook allows; after that a line it runs there is approved as the same `execute` command would be, under the same rules, and plan mode refuses it before the tab sees it. A tab stays yours: typing in it while Circle uses it takes it over, ends Circle's read or wait at once and refuses its typing until you hand it back; stopping ends Circle's action without taking the tab; Circle never closes a tab, and closing one ends what Circle was doing in it. In the terminal drawer, the shell Circle works in has a blue dot and ring, or an orange one while Circle waits for your answer, with **take over** and **stop** at the end of the row, and **give back** once you hold it. The terminal interface has no terminal tabs. See [Circle in your terminal tabs](https://circle-platforms.github.io/circle/desktop/#circle-in-your-terminal-tabs).
- **A desktop task that needs review can be sent back with a reason.** The decision, with your reason and the attempt and patch you were shown, is recorded on that attempt, and the task runs again as a new attempt in a fresh worktree from the same commit. Its worker is told the reason after the task's own instruction and acceptance criteria, and so is the worker of every later attempt. The attempt sent back keeps its worktree and results; tasks waiting for it keep waiting. In the window, **send back** on the review card at the end of the task's own conversation does this.
- **Circle ships with a skill of its own, `create-pr`.** Ask Circle to open a pull request, or load it with `/skill create-pr`: it checks the branch and `gh auth status` first, and says to run `gh auth login` when the GitHub CLI is missing or not logged in. It commits only the files that belong to the work, in the repository's own commit style, on a branch other than the default one, pushes it and opens a draft pull request, or updates the one already open. It never merges or force-pushes without asking, and ends with the pull request's number and URL. A skill of the same name in any skill folder replaces it. `/skill` marks it `(Built-in)` and the desktop's skills page marks it bundled. See [Built-in skills](https://circle-platforms.github.io/circle/skills/#built-in-skills).
- **An overview pinned beside the desktop conversation.** One column of cards, 380 pixels wide, that only shows: the environment, the context (tokens, cost, cache and the instruction files, folded), what is in progress (the plan step, the subagents at work with what Circle sent each to do, the tasks), the files this session changed marked M, A or D, and the changes: the lines added and removed since the last commit, **create pr** or **update pr** (Circle does it with the built-in skill), and the repository's pull requests with their checks and a menu to open one, copy its link or copy the log of a failing run. A card with nothing in it is not drawn. A mode of the drawer opens beside it, and when the conversation would be squeezed the overview steps aside and comes back by itself when there is room.
- **The browser and the terminal can leave the drawer for a window of their own.** **open in a window** on either one's toolbar; its button in the top bar is underlined in blue and brings the window to the front, **put back in the drawer** closes it, and so does showing another conversation. The browser's page moves with its window and stays loaded.
- **Screenshots Circle takes are small pictures in the conversation.** A click opens one large, with **copy image** and **save to file**. A screenshot you take of the page from the browser's ⋮ menu goes into the message box as an attachment.
- **The files mode lists every file, with changes marked.** A changed name is coloured (orange changed, blue new) with its letter, a folder with a changed file under it carries a dot, and a deleted file is only in the changes mode. A file opens as itself beside the tree at 760 pixels, with a full view in its heading, and its editor marks beside the line numbers the lines that differ from the last commit: orange changed, blue new, a red triangle where lines were deleted.

### Changed

- **The desktop's right-hand side is a row of icons and a mode beside the overview.** The top bar has the overview, then files, changes, browser, subagents and terminal; a mode has no title bar, and a click on its button or `esc` closes it. The subagents button counts the subagents at work and the terminal button the background commands that run. The activity, tasks, devices, debug and context panels are gone; their work is in the overview and the modes.
- **The plan above the input box, the context ring and the lines for running subagents and background commands under it are gone.** They moved to the overview and the top bar; above the box stays the count of requests waiting for you.
- **Changes is one list.** Files, each M, A or D with its lines, for **this session** or **all uncommitted**, with the difference of the one you choose and **open file**. The window no longer stages, commits or pushes; ask Circle for a pull request, or use the terminal.
- **Subagents have a mode of their own.** The list shows each with what Circle sent it to do; one opened widens the drawer, and what it asks to approve is a card in the main conversation with its name on it.
- **The terminal is one row of tabs.** Shells, commands Circle runs in the background and device consoles are tabs, each with a **×** (a background command that still runs has **stop** instead); **+** makes a shell, connects a saved device or a new one by address. A command that runs in the background has a tab with **stop**. The row's ⋮ menu has what the bar under the screen had.
- **The browser shows its tab row only when there are several tabs.** The ⋮ menu is new tab, zoom, find, take page screenshot, developer tools and close tab; **take over** is a button beside the address while Circle works, the ring is blue while Circle works and orange while an action waits for you, and the picture of the page is no longer shown under it.
- **The desktop's light theme is white, and its text the system's own font.** The conversation, the sidebar and the drawer share one white ground, `#FFFFFF`, set apart by their borders, and the panels, borders and hover follow from it; the dark theme and the terminal's colours are unchanged. The window uses SF Pro on macOS and Segoe UI Variable on Windows 11 (Segoe UI before it), with PingFang or Microsoft YaHei for Chinese; an installed Inter no longer takes their place.
- **The desktop says less where it has nothing to add.** The home and an empty conversation no longer carry a line under their question, the browser's empty page no longer repeats its address field, a file just opened does not say its changes are saved, and the settings page offers **start queued tasks** without a note repeating it. Interface words are lowercase, and English and Chinese use one word for one thing, as the design has them.
- **A task that needs review is reviewed in its own conversation,** not in a panel. The card shows what really ran and asks for each criterion and what you saw; **send back** takes a reason. Circle makes, starts and retries tasks; the sidebar and the overview show them.

### Removed

- **The desktop's tasks panel and its manual controls** (new task, start, retry, cancel). Circle makes and runs tasks, and the card for a task that needs review is in its conversation. Operations an interrupted run left for you to settle, which that panel listed, are a card of the overview now.
- **The developer extension is gone, with Node debugging and the desktop editor's TypeScript and JavaScript language service.** The desktop application has no debug tab, no debug-file button and no breakpoints in the editor gutter, and its editor no longer offers go to definition, references, rename, formatting or code checks. The editor still opens files with syntax highlighting and saves with the version check. The desktop package no longer carries the js-debug adapter, TypeScript or a TypeScript language server. An `extensions.developer` entry that an earlier version saved in `settings.json` is ignored and left there, and `/extensions enable developer` says there is no extension of that name. The agent's `lsp` tool, Chromium's developer tools in the browser and the other extensions are unchanged.
- **Automatic delivery is gone from the desktop application.** Circle no longer takes a request on its own from tasks to a draft pull request, follows its checks or schedules repairs; tasks themselves stay. The GitHub extension stays: with a connected account and an allowed repository, the model can still read the branch it would publish, publish it as a draft pull request, read its checks and failed logs and run failed jobs again. What earlier versions saved for automatic delivery stays in the data folder and is no longer read.

### Fixed

- **A program a Windows command started through another `cmd` is ended.** With `cmd /c start /b node …`, the inner `cmd` ended at once and its program kept running out of reach of `taskkill`: stopping the job, cancelling the command or leaving Circle left it running and its folder could not be removed. Circle now puts each command's shell in a Windows Job object and follows its whole tree, and stopping a job that is already marked done ends what its command left running instead of doing nothing.
- **Ctrl+K in a desktop terminal is the shell's on Windows and Linux.** With the keyboard in the terminal panel or a device console, Ctrl+K opened search and also sent ^K to the shell; Ctrl+P and Ctrl+B opened quick open and hid the sidebar the same way. These keys now reach only the terminal, once. On macOS ⌘K, ⌘P and ⌘B still work from a terminal.
- **A Chinese desktop window says the runtime's stop in Chinese.** When the runtime exited while a command was under way, such as a `!` shell command, the toast changed to the main process's English `Circle runtime exited (1)`, wrapped in Electron's `Error invoking remote method` text. The failed command now reads like the runtime notice, `Circle 运行时已退出 (1) · 正在重启…`, with the exit code.
- **Closing the browser on Windows no longer fails when taskkill finds nothing to stop.** taskkill's exit 128 (process not found) for the browser or one of its child processes was taken as a failed close. Circle now stops the browser's own process handle and waits for it to exit, and reports a failure only when the browser is still running. A browser that taskkill has already begun to end gets the same wait, up to 20 seconds, since on a busy machine it can take several to go.
- **A hub command in the desktop shows what it found.** `/hub packs`, `/hub tasks`, `/hub skill list` and the other hub commands ran but said nothing in the conversation, so it looked as if nothing had happened. Their results now show there, as every extension's do. Where you are signed in, from `/hub`, `/hub login` and `/hub logout`, is a notice in passing and stays on the hub page.
- **The desktop quits when a signal reaches all of its processes at once.** `pkill`, or the end of a Linux session, stops the runtime just as the window asks it to close. Circle then showed **Circle could not stop its runtime** and stayed open; it now quits.
- **A desktop session whose deletion fails can be deleted again.** When the cleanup before deleting a session failed, the session stayed on **stopping work before deletion…**, with **delete session** unavailable, until Circle restarted. It now says it could not be deleted and why, keeps its history, and **delete session** retries the cleanup.
- **The desktop browser's ring no longer flashes when you send a message after a turn that used the browser.** For a moment after sending, before the new turn began, the ring lit as if Circle were operating, with **take over** beside the address, because the last turn's browser tools were still the newest. The ring now waits for the turn to begin.
- **A screenshot of a named Windows app is the whole window under display scaling.** At 200% a window that is not DPI aware filled only the upper-left quarter of its picture and the rest was black. Circle now measures the window in its own DPI awareness, so the picture is the size the window draws itself at.
- **Archiving a desktop session whose terminal tabs or tasks still run asks first.** **archive session** and **archive all sessions** were offered while a session had a shell open in a terminal tab or a task running, and archiving was then refused. A dialog now says that archiving closes those terminal tabs and stops those tasks, and **stop work and archive** does that and archives. A turn, a question waiting for you or a background command still keeps a session from being archived, and then nothing is stopped.
- **Saving a file in the desktop editor on Windows waits for a program that is reading it.** When a virus scan or Git had the file open at the moment you saved, Windows refused to replace it and the editor said **operation failed; inspect effects before retrying** without saving. The save now waits up to two seconds for the file to be let go, checking each time that nothing else changed it.

## 1.9.0 - 2026-10-19

### Added

- **Hooks.** A shell command in `hooks.json` can allow, deny or ask before a tool runs, check a tool's result, block the end of a turn until a loop limit, run when a session starts, or answer a permission request. A deny stands in every approval mode, including auto. An allow skips an ordinary approval and does not skip a call that always asks, a hard refusal, or read-only mode. On the gating events any non-zero exit, a timeout, or output that is not a JSON object is a deny; exit 2 is a deny too. A skill's hooks run only after that skill is loaded in the current session. A secret's value is `%NAME%` in what a hook can see. When an `after_tool` or `session_start` hook fails, the transcript keeps the error and the model is told only that the hook failed. Project hooks run only in a trusted folder. See [Hooks](docs/hooks.md).
- **One work drawer beside the desktop conversation.** Overview, files, changes, tasks, browser, terminal and the other tools are labelled modes of the same drawer; choosing the open mode closes it. When the top bar is too narrow for their words beside the conversation title, the modes show their icons only. The overview shows the session's environment, context, outputs, changes and background tasks, and says unavailable rather than showing a zero it does not know. Switching modes keeps the open file, its unsaved text, the transcript's reading position and the draft.
- **A file and Git tree that stays fast in large projects.** The project and Git trees draw only the rows you can see, work from the keyboard, and load the project page by page, saying when a listing is incomplete. The index beside a document can be resized by dragging or from the keyboard. Git shows read-only commit history, and clicking a file to read its diff no longer selects it for staging.
- **Access to one file outside the project.** From the overview, the files index or settings, you can give the current conversation read or read and write access to one existing text file chosen in the system file picker. The access ends when you revoke it, when the conversation is archived or deleted, or when Circle quits, and it never covers the folder, other files, commands or MCP servers.
- **Undo file changes on a message** previews the files a turn's text edits changed and restores them only after you confirm, when nothing else changed them since. It covers edits made by Circle's file tools in the running application, not commands or Git.
- **Markdown files have a reading view** that shows the editor's current text, including unsaved changes.
- **Device terminals.** Circle drives SSH and Telnet consoles the way you would in SecureCRT, for switches, routers and servers on your network. Eight `terminal_*` tools connect by a saved profile, type commands, read and wait on the screen, press keys and hand a console over; approvals go device by device, a line that can wipe a device asks every time, and the first SSH login to an unknown host key stops for your answer. Passwords come only from saved secrets. The terminal interface shows each device's screen on a page you can attach to and type on (`/terminals`); the desktop application has a device terminals panel you share with Circle, with a new connection by address, a tab per console and full view. Serial ports and file transfer are not in this version. See [Device terminals](https://circle-platforms.github.io/circle/tools/#device-terminals).
- **Tasks with no project get a folder of their own.** A new desktop session started while nothing of yours is open makes a folder under the task folder (`tasks` in the data folder, or the one chosen under settings → tasks with no project), trusts it and works there; the sidebar lists those folders under **no project**, after your projects. `circle --task [NAME]` does the same in the terminal. See [Tasks with no project](https://circle-platforms.github.io/circle/desktop/#tasks-with-no-project).
- **The desktop settings page explains what it changes.** A workspace can be removed from workspace trust, which takes its trust away and archives its sessions without touching its files. Protected files is an editor that refuses a path where a file name belongs and checks a file name against the list with the runtime's own matcher. Network trust says what the certificate count means, where each group came from and which proxy variable is in force. The keybindings box is a recorder over every desktop action. The hide-thinking and update switches sit on rows of their own.

### Changed

- **Who has the desktop browser is the ring around the page.** The status line under the page is gone. The accent ring lights on the turn's first browser tool and stays lit until the turn ends, you take the browser, or the session stops, including while Circle is thinking and while an approval card is open (then it says **Waiting for your approval**). During an action it says **Circle is operating**, or **Waiting for Circle to stop…** after you take over. While you have the browser the border is the ordinary one and says **you have the browser**. **take over** is in the ⋮ menu for the whole time the ring is lit. The native page is drawn inside the ring, so the ring stays visible, and the page keeps its size when the ring thickens, so a screenshot's coordinates still land. The pointer mark on a click still flashes for that action only.
- **Node debugging and TypeScript/JavaScript language features are the bundled developer extension**, labelled 开发者工具. It is off until you turn it on from the extensions page or with `/extensions enable developer`. The desktop switch applies at once. While it is off there is no debug tab and no debug-file button, the js-debug adapter is not started, and the editor has no go to definition, rename or diagnostics. The editor still opens, highlights syntax and saves with the version check. With the extension on, debugging and the language service behave as before.
- **Desktop controls share one size, spacing and radius**, in the composer, approvals, settings, the document reader, the native tools and task evidence. Settings has a search box and an index of its sections.
- **A task's checks show what really ran.** The independent verifier is given the worker's real command results, a failing command and its exit code stay visible, and a human review is labelled apart from an automatic check.

### Removed

- **Circle's own browser developer tools.** The desktop browser panel no longer docks a console, network list, storage, debugger or viewport of its own. **developer tools** in the ⋮ menu, **Inspect**, and F12, ctrl+shift+I or ⌥⌘I open Chromium's developer tools in their own window. The model's browser tools are unchanged.

### Fixed

- **Text fields in the desktop keep the system's editing keys** (#155). On macOS ⌘ no longer stands for Control: ⌘C copies instead of clearing the draft, ⌘V pastes, and ⌘D, ⌘T, ⌘O, ⌘G, ⌘R and ⌘Q no longer ask to close the session or run one of Circle's actions. The terminal's keys are the Control key there, as in the terminal; the window's own commands (⌘K, ⌘P, ⌘N, ⌘O, ⌘,, ⌘B, ⌘F, ⇧⌘M) keep ⌘. On every system ctrl+d over a draft deletes forward instead of asking to close, and Circle's keys other than `esc` no longer act from another text field, such as a rename box or a settings field. A right-click in a text field now offers Cut, Copy, Paste and Select All, and Copy on selected text, in the window's language. See [Keys and text fields](docs/desktop.md#keys-and-text-fields).
- **The desktop browser page stays with its panel.** Opening a page and then switching the inspector to tasks or Git, closing the inspector, or opening a dialog or menu no longer leaves the page drawn over the conversation. The page hides with its tab and follows the panel when the window resizes or the panel goes to full view.
- **Inspect opens Chromium's developer tools in their own window.** Choosing **Inspect** on the page used to dock the tools inside the page. They now open detached, as F12 does, and the same control closes them.
- **The first Enter in the address bar opens the page.** It used to close the browser panel instead, until the address bar had been clicked once.
- **F12 and ctrl+shift+I work from the address bar.** They used to need a click on the page first, and the first F12 after the address bar gained focus did nothing until the field was clicked again. They open and close the developer tools while the keyboard is in the browser panel, and only then. In the editor, F12 stays go to definition.
- **The project resources note stays on the changes panel.** On a new session it was drawn above every inspector panel, including the browser, and pushed the page down. It belongs to Changes, which is the panel that pauses until a conversation starts.
- **The debug adapter no longer accepts connections on a TCP port.** It listens on a private socket in a directory mode 0700 (a randomly named pipe on Windows). Circle refuses an adapter that announces a TCP port. js-debug's `node-cdp` socket is created in that same directory on macOS and Linux. On Windows both stay named pipes; see [Known issues](docs/known-issues.md#desktop-application).
- **A missing debug target names the file.** The desktop says so in Chinese (找不到调试目标：…).
- **Ctrl+A selects the text in the debug target field.** The desktop Edit menu no longer takes that key.
- **The debug status reads 未在调试 while nothing is being debugged**, including after a session has stopped.
- **Turning 开发者工具 off hides the debug tab immediately**, and the switch stays where you put it if a stale snapshot arrives.
- **Code checks and the sidebar use the desktop language for this extension.** A refused code check says 开发者工具未开启, and the sidebar status says 就绪.
- **A click in the editor gutter toggles a breakpoint** for a JavaScript or TypeScript file while the developer extension is on.
- **A disabled MCP server stays disconnected.**
- **When the desktop's Circle runtime exits, running turns and tools are shown as stopped**, and stopping the debugger waits until its program and terminals have closed before it says stopped.
- **Code checks follow the project's `tsconfig.json` options.**
- **A terminal browser page that stops answering no longer holds the conversation.** Every command Circle sends the browser now has a deadline, and ends at once when its tab closes or its page crashes, so the model gets an error that names the command and the tab, such as `the browser did not answer Page.enable for tab t1 in 15 s`, and its next browser action runs. Before, a hung or crashed page could leave a turn waiting with no end: taking on the window's first tab, cancelling a download you did not keep, stopping a failed load and reading a crashed page had no limit. A first tab that never answers is let go and the action goes on in a new tab. A crashed page says so until it is loaded again. A download whose cancel the browser does not confirm is told as such, and what it wrote is deleted when it ends.
- **Command output on Windows in Chinese and other languages is no longer garbled.** `cmd.exe`, PowerShell and most Windows programs write in the console's code page, such as 936 on Simplified Chinese Windows, but Circle read every command's output as UTF-8, so `ver`, `dir` and `echo 中文` reached the model, the terminal and `/jobs` as `�`. Circle now asks the console for its code page once and reads output in it; programs that write UTF-8 anyway, such as git and node, are still read as UTF-8. On every system, a character split between two pieces of output, or cut at the end of the 80 000 bytes a command result keeps, is no longer shown as `�`.
- **On Windows, closing the terminal browser no longer says it did not stop when it was still ending.** After Windows accepted the browser's termination, Circle waited 3 seconds for it to end and then said `the browser process did not stop; retry closing the session`, and deleting the session failed; on a busy machine the browser ended seconds later. Circle now waits up to 20 seconds for a browser whose termination Windows accepted, and still reports one that does not end.
- **A browser that ends while it starts is reported by how it ended.** The action's error said only `exitCode=unknown; signal=unknown`, and Circle stopped the browser before its exit and its last words arrived. It now waits up to a second for them and names the exit code or signal and what the browser wrote, and does not signal a browser that had already ended.
- **Stopping a turn while the model thinks no longer makes every later request fail.** The partial reply saved at the stop has no text, and Circle sent it as an empty message: Chat Completions gateways that require content, such as Alibaba DashScope, answered `400 The content field is a required field.`, and the Anthropic API rejected the empty message the same way. Circle 1.8.0 already left such replies out of Chat Completions requests, which these notes did not say; Anthropic requests now leave them out too, and the saved reply stays in the session. A message beside tool calls is sent with empty text instead of `null`, as DashScope's own examples do, and a tool that returned nothing is sent as `(no output)`.
- **A secret you enter is no longer thrown away as `no value was entered before the deadline`.** When the machine was slow, a value could be accepted, so the question card closed, and then refused because the waiting side looked at it only after its time was up. A value entered in time is now always used, and one entered too late is refused when you enter it. Waiting for the answer also no longer competes with entering it.
- **On Windows, stopping a command just after it started no longer leaves the program it started running.** `taskkill` ends the command's process tree as it finds it, so a program the shell was starting at that moment kept running and could keep the workspace folder in use. Circle now also ends what the stopped shell started while it ran.
- **On Windows, a screenshot no longer waits for the C# compiler.** Each screenshot compiled a small helper with `Add-Type`, which took from seconds to more than the minute PowerShell is given on a busy machine, so the screenshot, or the answer that an app has no window open, ended with `PowerShell did not finish the screenshot in 60 seconds`. The helper's four Windows functions are now defined in memory without compiling.
- **The installed desktop application no longer sometimes opens an empty window.** About one start in a hundred stayed blank: the window's scripts were read from the application archive with reads that sometimes never finish once several run at once. They are now read at once, so the window always gets them.
- **Typing after pasting a large picture into the desktop composer is no longer slow.** The window saved the whole picture again, several megabytes, with every keystroke of the draft. It now saves the picture once, when it is attached, and the draft and its pictures still come back after a restart.
- **A desktop session with pictures in it no longer slows every update.** The desktop read and parsed every stored message of every session, pictures included, each time it updated the window. It now reads a message once and then only the messages written since, including those the terminal writes.
- **The desktop application no longer asks for a model after its runtime stops.** When the runtime process crashed or ran out of memory during a long task, the window said no model was connected, the connection form could not save, and only quitting Circle helped. The saved connection is kept and shown. The notice says the runtime stopped and why, with its exit code, and Circle starts it again by itself once, about 31 seconds later, in the same session: the cut-off turn ends with `✖ Interrupted` and the next message uses the same endpoint. A runtime that stops again within ten minutes stays stopped, and `runtime stopped · restart` in the sidebar or **restart runtime** in the connection dialog starts it. Each stop is written to `logs/runtime.log` in the data folder with the end of the runtime's error output. See [When the runtime stops](docs/desktop.md#when-the-runtime-stops).
- **A turn cut off while the model read its tool results is marked interrupted.** Only a turn cut off before any reply was marked; one that stopped after a tool result ended there with nothing to say so, in the terminal and the application.

## 1.8.1 - 2026-10-18

### Fixed

- **The upgrade notice links to the release it names.** After a patch release the notice is still titled with the release whose changes it lists, such as 1.8.0, but its link opened the patch's notes, which do not describe them. It now opens that release's notes.
- **Saving in the desktop editor no longer says the file changed on disk when only your own saves changed it.** When your saves kept finishing while the editor read the file back, it gave up after three reads and showed `file changed on disk; your changes are kept`. It now reads again until a read is not overtaken, and asks you to reopen the file only after 10 seconds of saves overtaking it.
- **On macOS, a task's verification no longer fails with `Verification process cleanup failed` after its commands passed.** macOS refuses to signal a process group whose processes have all exited but are not yet cleaned up; the verification now counts that as stopped when no live process is left, as closing a session already did.
- **The daily update check no longer takes back an update you started.** When it answered after you had chosen check now and update, settings could offer the update again while it downloaded or once it was ready, and update then downloaded it again. A check's answer now counts only when nothing else changed the update meanwhile.
- **On Windows, the desktop update's installer no longer holds Circle's network ports while the new version installs.** Its hidden PowerShell inherited Circle's sockets and kept them until it had started Circle again, so a Circle started with `--remote-debugging-port` could come back without that port. The installer that runs is the one of the version you update from, so this applies to updates from 1.8.1 on.

## 1.8.0 - 2026-10-18

### Added

- **The desktop application is a development workbench.** It edits, runs, debugs and reviews a project without leaving Circle, while the agent keeps working. See [Developing in the window](docs/desktop.md#developing-in-the-window) and [Known issues](docs/known-issues.md#desktop-application).
  - **Files open in an editor** (Monaco) with go to definition, references, rename, completion, formatting and diagnostics for TypeScript and JavaScript, including unsaved changes. A save checks the version it was edited from: when the agent or another program changed the file meanwhile, your text stays and the disk version is shown to compare. You can open and save files and switch sessions without stopping a running turn.
  - **Interactive terminals in the Terminal panel**, with real input, `ctrl+c`, several tabs, search and full copy. Each terminal shows its command, folder, state and exit, and can be stopped or restarted.
  - **Node debugging** with breakpoints, the call stack, variables and stepping, started from a file or a task. The program's input and output go to a terminal tab.
  - **A Git tab in Changes** shows the working tree, the index and branch differences, including what you and commands changed. It stages and reverts single hunks, marks conflicted files until you resolve and stage them, commits and pushes.
  - **The browser panel works like Chrome**: tabs with site icons, the address bar with the site's security, reload that becomes stop, a ⋮ menu (new tab, zoom, find, take screenshot, full view, developer tools, close tab), the page's right-click menu and Chrome's keyboard shortcuts. Developer tools (console, network requests, storage, debugger, viewport) stay closed until you open them from the menu, with Inspect or with ⌥⌘I / F12.
  - **Agent tasks.** The agent can split work into tasks that run in parallel, each writing task in its own Git worktree, with their dependencies, state and results in the Activity panel. In the sidebar a conversation's tasks fold under it. Up to eight run at once by default; settings → parallel tasks changes the limit.
  - **The GitHub page** in customize › extensions shows the account's state, one switch and the action that fits it, the repositories Circle may use, how to stay signed in and what Circle can do.
  - **Automatic delivery** (with a connected GitHub account and an allowed repository): Circle commits a task's verified result to its own branch, opens a draft pull request, follows its checks and schedules repairs when they fail. It never merges; a passing pull request waits for you.
- **A one-time notice after an upgrade**, on the terminal's home screen and the desktop home page. It names what changed since the version you had — not every older release — and it stays gone after you dismiss it or start a session. The full notes are the release's own page. Someone who never had the `circle-server` extension is not told to rename it.

### Changed

- **Linux can replace the desktop application from settings → about → check now** when the folder can be written. Circle 1.6.0 and the published 1.7.4 need one manual update to get that updater; [Installation](docs/installation.md#the-desktop-application) is the procedure. A setuid `chrome-sandbox` is named in a confirm dialog before Circle quits, and again the next time it starts.
- **The folder you start a desktop session in stays on the sidebar while you write the first message.** New session, a folder's + and opening a folder show that folder in the sidebar with its group, highlighted while the draft is aimed at it; still nothing is saved until the first message is sent. Deleting a folder's last conversation goes back to that folder's home page instead of an empty conversation.

### Fixed

- **Stopping a reply shows that it was interrupted after the session is opened again**, in the terminal and the desktop application. The mark is on the saved reply, and a stop mid-reply shows it once, including after switching back to that session. A stop before any text still uses the notice, which leaves when the next turn starts. A crash still marks a turn that saved no reply. A finished session is not marked. In Chinese the terminal says 已中断, as the desktop does.
- **Removing the installer's PATH line from an otherwise empty `~/.zshrc` deletes that file** when zsh is not installed.
- **Check now does not offer the version you already have.** A checkout's package version is not Circle's version, so a local build of 1.7.4 no longer offers an update to 1.7.4. A newer local build is not offered an older release either.
- **The terminal's browser could hang when a page opened a dialog while Circle was reading it.** Chrome answers nothing about a page while its dialog is open, and Circle waited for an answer with no limit, so the action never ended and `esc` did not free it. The action now ends as soon as the dialog opens, and its result shows the dialog.
- **On macOS, closing a session could report a browser cleanup failure for a browser that had already exited.** macOS refuses to signal a process group whose last process has exited but is not yet cleaned up; Circle now counts that as stopped when no live process is left in the group.
- **A conversation still opening no longer pulls you back.** In the desktop application, choosing a conversation in the sidebar and then opening settings or another page before it had opened brought that conversation back on screen once it did. The page you opened last now stays.
- **Screen readers hear which theme is chosen** in settings › appearance, as they already did for the language and the text size.

### Removed

- **Circle no longer replaces, imports from or stays compatible with its Python versions, those before 1.0.** The installer and `circle update` no longer look for a Python copy to remove; one still on the machine stays where it is, so remove it yourself. Sessions the Python versions saved in `sessions.sqlite` and `checkpoints.sqlite` are no longer imported when Circle starts, and `/import` no longer reads their JSONL exports. Sessions imported before stay in `/resume`; in them, a command that went on in the background shows its whole result instead of a job line, and RPC `get_messages` leaves out the fields only the Python versions wrote.

## 1.7.4 - 2026-10-16

Circle 1.7.0, 1.7.1, 1.7.2 and 1.7.3 were tagged but never published, so this is the first release since 1.6.0 and it includes all of their changes. Coming from 1.6.0, one of them needs you to act: since 1.7.0 the bundled hub extension is named `hub`, with `/hub` commands and `hub_*` tools, and the former `circle-server` extension and `/server` commands no longer work. Enable `hub` and sign in again; [1.7.0](https://github.com/circle-platforms/circle/blob/main/CHANGELOG.md#170---2026-10-15) has the details.

### Changed

- **Several terminal keys moved.** `alt+l` chooses a model, and `ctrl+l` only redraws the screen. `alt+m` switches to the next model, and `ctrl+p` and `ctrl+n` now go through earlier prompts, as `↑` and `↓` do. `alt+c` copies the last answer, where it was `ctrl+x`. `alt+k` enters a secret a task waits for, where it was `ctrl+s`, which many terminals take as a signal to freeze. In `/models`, `/effort` and the default-mode list `alt+d` saves the choice as the default, where it was `ctrl+s`; `ctrl+k` deletes a session in `/resume` and stops or removes a job in `/jobs`, where it was `ctrl+d`. `ctrl+u` deletes back to the start of the line instead of clearing the box, and `ctrl+y` puts that text back. See [Keybindings](docs/keybindings.md).
- **Project instruction files and skills come from the workspace folder only.** `AGENTS.md`, `CLAUDE.md` and project skills in the folders above it are no longer read, so a session opened in a subfolder of a checkout does not get the checkout's `AGENTS.md`. Your own files in the data folder and your home folder still apply everywhere. Only the first 24,000 bytes of each instruction file go into the prompt, with a note when the rest was left out. See [Instruction files](docs/configuration.md#instruction-files).
- **Anthropic models think at `medium` by default**, where it was `xhigh`. `/effort` sets another depth, and `alt+d` there keeps it as your default. The system prompt and the tool descriptions sent with every request are shorter. See [Thinking depth](docs/models.md#thinking-depth).
- **`esc` no longer throws a draft away at once.** With text in the box, a first `esc` keeps it and a second clears it; `ctrl+y` brings it back.
- **`websearch` uses your model provider's own web search when it has one.** It sends only the query, not the conversation, over the endpoint and key you already use: OpenAI, xAI, Anthropic, Bailian (Qwen), Zhipu (GLM), Gemini, Kimi, Volcengine Ark, Mistral and Groq's GPT-OSS models, and a compatible endpoint that shows the search really ran. Otherwise, or when that search fails, it searches DuckDuckGo as before, and the result says why. There is nothing to set up, but the provider's model limits and search charges apply: the search request's tokens count toward the session, and a search fee Circle has no price for is not counted. A DuckDuckGo challenge page is now an error rather than an empty result, and the other DuckDuckGo address is tried. A search can take up to 60 seconds, where it was 20. See [Reading and searching](docs/tools.md#reading-and-searching).
- **A model response that ends incomplete stops the turn, and its tool calls do not run.** A response cut off at its output limit, filtered, paused, ended without a complete finish signal or for an unknown reason, or empty, stays in the conversation with what it said, and Circle names the cause, such as `model output limit reached; response incomplete`. None of its tool calls run, even those that look complete; send a message to go on. Before, an empty response without a finish signal was sent again once, and the tool calls of a cut-off response could run. `CIRCLE_LLM_VERIFY_FINISH` no longer changes anything. With `--mode json`, `assistant` events carry the finish reason as `completion` and `error` events the cause as `completion_failure`. See [When a request fails](docs/models.md#when-a-request-fails).
- **New session in the desktop application opens a home page instead of creating an empty session.** New session in the sidebar, the + beside a folder, the sessions page and the file menu show a message box with a session's attach, mode, model and thinking depth controls, and a project menu listing every folder Circle knows, the default `circle` workspace included. The menu starts on the project you were just in, and can open another folder or choose no project; a session with no project works in `unscoped` inside the data folder and has no folder group in the sidebar. The first message creates one session in the project the menu shows. Until then nothing is saved: the draft and the choices stay while you look at other sessions, and empty sessions no longer fill the sidebar. An untrusted project asks for trust first and then sends the message. See [Organizing sessions](docs/desktop.md#organizing-sessions).
- **The desktop sidebar starts with recent sessions.** Recent lists the newest sessions from every folder and from no project, five until you ask for more. A row shows only the title; hovering or focusing it shows the folder and when the last message came. `↑` and `↓` move between sessions, `tab` moves to the next folder, and `→` or `shift+F10` reaches a row's menu. Search finds Circle's replies as well as yours.
- **Renaming a session, or going back to an earlier message, no longer moves it to the top** of the desktop sidebar or of the terminal's `/resume` list: sessions are ordered by their last message. In the desktop application the open folder no longer jumps to the top either.
- **Browser clicks wait for what covers their target.** `browser_click`, `browser_type` and `browser_select` wait up to 3 seconds for a loading mask or a message over the element to go, then refuse and name it; a dialog or drawer is named as soon as the page is still. A click aims at a part of the element nothing covers, such as one line of a link that wraps or a checkbox's label, and its result comes once the page stops changing, at most 1.5 seconds after the network is quiet. `browser_click_at` no longer calls a screenshot stale because something elsewhere on the page changed, such as a clock; it still does when the page scrolled or resized, or changed where it clicks. In the desktop application and in the terminal's browser. See [The browser](docs/tools.md#the-browser).
- **A conversation open in one Circle terminal is read-only in another.** Several terminals can use the same data folder and project with different conversations, but a conversation runs in only one of them at a time. Another can read its saved history but cannot continue, change or delete it, and says `session is in use by another Circle runtime; stop and release it there, or fork it`; the desktop application shows such a conversation view only. A normal exit releases it; after a crash, allow up to 30 seconds. See [Concurrent conversations](docs/sessions.md#concurrent-conversations).

### Added

- **`circle uninstall` removes an installed Circle.** It takes out the launcher, every version under the prefix, the receipt and the PATH change the installer made; the data folder stays unless `--purge` deletes it too. On a terminal it lists what goes and asks — `--yes` skips the question and is required without one. See [Uninstalling](docs/cli.md#uninstalling).
- **Sessions are named by the model.** After the first turn, the terminal and the desktop application ask the session's model, in one short request without thinking, for a title that sums up the first message. Until it comes the terminal shows a short title cut from the message and the desktop shows new session. When the request fails, `title failed` says why and the short title stays. A name you give with `/name`, its new alias `/rename`, or a rename in the sidebar is kept.
- **Code blocks name their language and are coloured**, in the terminal and in the desktop application, where a code block also has a copy button.
- **More keyboard in the desktop application.** `ctrl+k` searches from anywhere, `ctrl+b` hides or shows the sidebar, `F2` renames the open session in place in the sidebar, `alt+c` copies the last answer, `ctrl+shift+m` opens the model list and `alt+m` switches to the next model. Settings lists the shortcuts, and each can be changed and reset. See [Keybindings](docs/keybindings.md).
- **`/resume` finds a session by what was said in it**, your messages and Circle's replies, not only by its title. Sessions that share a title show the start of their first reply to tell them apart.
- **`/continue` in a fresh terminal opens the latest session in the folder** when there is no previous session to switch back to.
- **Conversations keep running while you switch to another one.** In the desktop application, starting or opening a conversation leaves the others running, now also in the same folder; each keeps its draft, attachments, scrolling, queue and approvals, and stop stops only the one you are in. In the full-screen terminal, `/new`, `/resume` and `/continue` switch while a turn runs, where they said `a turn is running`; `alt+s` opens the session list even while an approval waits, the list marks the conversations that run or wait for you, and switching back brings back the draft and the waiting card. A background job's result goes to the conversation that started it. Deleting a running conversation, in the desktop or with `ctrl+d` in the session list, asks to stop it with its subagents and jobs, and deletes its history only once they have stopped. Leaving the terminal stops every conversation it runs, and `/login` and `/logout` are refused while any of them or a job still runs. Conversations in one folder share its files. See [Concurrent conversations](docs/sessions.md#concurrent-conversations).
- **Full view for the desktop browser and terminal panels.** **full view** in the panel's header takes the panel across the whole workspace, so a wide device web interface fits. The conversation's input box, plan, requests and jobs stay usable below it, and the sidebar still switches sessions. Click it again, or press `esc` in the view, to get the split back with the conversation as you left it. A window too narrow to split does not offer it. See [The window](docs/desktop.md#the-window).
- **Browser snapshots show the state of controls and what is covered.** After an element the snapshot says `checked`, `unchecked`, `mixed`, `pressed`, `selected`, `expanded`, `collapsed`, `disabled`, `required` or `invalid`, read from the page's ARIA attributes, the native control or a UI kit's switch, also for a see-through checkbox under a styled switch. An icon-only button gets its icon's name (`button "" icon=delete`), and an element under a dialog, drawer, mask or message is marked `[covered]`. On a page too long for the snapshot, the dialogs, drawers and menus on top of it are kept. In the desktop application and in the terminal's browser.

### Fixed

- **Starting Circle and every `/new` saved an empty session**, which then filled `/resume` and the desktop sidebar. A session is now saved when its first message is sent.
- **An absolute path such as `/srv/app` or `/data/logs` was taken as a folder inside the workspace.** Every absolute path is now used as it is, and on Windows drive paths and `\\server\share` paths are too.
- **Stopping a turn while the answer was streaming lost what had been written.** The partial answer now stays in the conversation, marked interrupted, and the footer counts its tokens, estimated where the endpoint did not report them; a cost from an estimate starts with `~`. The footer says `cache N/A` when the endpoint does not report cache use.
- **A model id the endpoint did not know showed its raw error response.** `/models <id>` now says `model set to <id>`, adds `not listed by this endpoint` when the list can be read and lacks it, and a turn the endpoint rejects for the model shows a short message.
- **In a short desktop window the input box could be pushed off screen**, and keys typed right after `ctrl+n` could be lost. The box stays in view at any height, and those keys go into it.
- **The desktop application loaded MCP servers and extensions, such as `hub`, only when the first message was sent**, so the hub pages stayed empty after a fresh start until a reload. They now load as soon as the application starts in a trusted folder. The window stays usable while MCP servers connect, a failure shows in the runtime status and reload tries again; an untrusted folder waits until you trust it, and closing the application while they load stops them. See [An interface in the desktop application](docs/extensions.md#an-interface-in-the-desktop-application).
- **The desktop hub pages could lag behind `/hub refresh`, or go back to older records.** `/hub refresh` now returns once the pages show what it read. When reads overlap, as a refresh, an approval and a followed task ending can, one that started earlier no longer replaces the records of one that started later.
- **A large hub history emptied the desktop hub pages.** They now show the records that fit in the 64 KiB the application allows for the view, shared between the lists, with a note of how many were shown and left out and how many texts were shortened; full task details stay on the hub. The hub's address and your user name are never shortened.
- **Continuing a conversation after changing the Anthropic endpoint, key or model could fail** with an error about an invalid signature in a `thinking` block. Circle now leaves earlier thinking out of the request when the endpoint, key or model differs from the one that wrote it, keeping the text, tool calls and results. For a conversation saved before this release, or imported, it tries once more without that thinking after such a refusal. The saved conversation is not changed, and thinking stays on.
- **After the model entered or left plan mode in a reply that also called other tools, the next request could fail.** Anthropic answered `tool_use ids were found without tool_result blocks immediately after`, and strict OpenAI-compatible endpoints refused it too. Circle now sends the tool results before the mode change, also for conversations already saved that way; the saved history is not changed.
- **Newer Claude models showed their tool calls but no thinking.** For the Claude models documented to give thinking summaries, Circle now asks for them (`display: "summarized"`); an endpoint that refuses the field is asked once more without it. Hiding thinking still changes only what is shown, not the request. See [Thinking depth](docs/models.md#thinking-depth).
- **An error from an earlier turn could move below later replies.** In the terminal and in the desktop application an error now stays after the response it belongs to, also when the session is opened again, and the desktop's notice of the last error goes away when you continue.
- **The model looked for `AGENTS.md` and other instruction files that did not exist**, and the failed `read_file` showed in the conversation. Circle now tells it that the instruction files that exist are already in its prompt. See [Instruction files](docs/configuration.md#instruction-files).
- **Two Circle terminals on one data folder could lose each other's prompt history**: each saved its own list over the file. Circle now adds an entry to the file as it stands at that moment, keeps an entry it could not save and tries again, and `↑` and `ctrl+r` also find what another terminal added since you started.
- **Opening a site with an untrusted certificate in the terminal's browser could report a loaded, empty page** before the browser's warning appeared, so the model found no **Advanced** button. `browser_navigate` now waits for the page it asked for, the warning included, and fails when it never comes.
- **A page that closed its own window emptied the desktop browser's tab**, as a device's web interface can when it closes a side panel. As in Chrome, a page can now close only a tab it opened itself; a tab you or Circle opened stays.
- **Going back to a certificate warning already answered showed a dead page** in the desktop browser, with the site's address still in the bar. An answered warning now leaves the tab's history, as in Chrome, so going back, from the panel or from the page, returns to a real page.
- **Closing the terminal's browser could leave Chrome running, report a failure, or keep Circle from ending.** Circle now waits for the Chrome it started to exit and stops it by force when it does not, also when Windows' `taskkill` refuses the plain stop. A Chrome whose connection was lost is still stopped after another one starts, a Chrome that has already exited no longer counts as a failure to stop, and a helper process Chrome leaves behind no longer keeps Circle running. When Chrome really cannot be stopped, deleting its session fails and keeps the history, so you can try again.
- **`browser_handoff` started Chrome before refusing** where no one can take the browser, as with `-p`, `--line` or `--mode`. It now refuses before starting anything.
- **Open folder on Linux could show a file chooser, close at once, or open nothing** after you chose a folder. The desktop application now uses a folder chooser that returns the folder, and says `folder could not be opened` when none comes back. On every system, a folder holding a subfolder Circle cannot read now opens.
- **The desktop application named its own workspace `workspace` instead of `circle`** when its data folder was reached through a symbolic link.
- **Replacing the Python circle on Windows was slow, and could go ahead while one of its programs was still in use**, then fail halfway. The installer now looks for running processes only when a program of the old copy is in use, asks Windows directly instead of through PowerShell, and gives up after 30 seconds. When it cannot tell which process holds the program, it names the program and stops without changing anything; close those sessions and run it again. See [Replacing the Python circle](docs/installation.md#replacing-the-python-circle).

## 1.7.0 - 2026-10-15

### Changed

- The bundled hub extension is named `hub`, uses `/hub` commands, `hub_*` model tools and `CIRCLE_HUB_*` injected run variables. The former `circle-server`, `/server` and tool/protocol names are no longer supported; enable `hub` and sign in again. Generic module flows, result artifacts, expired cursors and token rotation use the current hub contract.

## 1.6.0 - 2026-10-14

### Changed

- **The busy word counts whole seconds**, as the line under each turn and the strip do: `Brewing… · 12s · ↓ 1.9k`, where it said `12.4s`.

### Added

- **Organize sessions from the desktop sidebar.** The ⋯ beside a folder starts a session in it, shows it in Finder or the file manager, collapses the folders or archives all of its sessions; a session's ⋯ pins, renames, archives, restores or deletes it. Archiving hides a session without deleting its history or touching the folder: all sessions → archived sessions lists it, it stays readable, and restoring it lets the conversation go on. A session that is running, waits on a request or runs a background job cannot be archived or deleted, and archive all changes nothing while one of the folder's sessions is busy. See [Organizing sessions](docs/desktop.md#organizing-sessions).
- **The desktop default workspace can live outside the data folder.** Settings → default workspace → change… picks another folder, such as one on another drive. It is saved as `workspace_folder`, needs trust like any folder you open, and moves no files. See [The default workspace](docs/desktop.md#the-default-workspace).
- **Choose your provider when you connect.** Setup, `/login` and the desktop connection form start with a list of providers that fills in the API URL, which stays editable, and the protocol; `custom` finds the protocol for any other endpoint, as before. A provider without a model list Circle can read offers its released model ids, unverified, and you can type another; the desktop form marks them `preset` under the date of the list, and asks Azure OpenAI and Foundry for your deployment name. See [Models](docs/models.md#connect-an-endpoint).
- **Clicking where the screenshot shows.** `browser_click_at` clicks a point of the latest screenshot, for a control the snapshot gives no ref, such as a "…" button drawn without a role. An unknown or destructive target asks once in every mode but `auto`, a screenshot that scrolling, another tab or the page itself made stale is refused, and the click is not recorded into scripts. In the desktop application and in the terminal's browser.
- **`alt+p` focuses the plan in the terminal**; `↑` and `↓` then scroll its steps and `esc` returns to the input. Clicking the plan focuses it too. The key is `plan.focus` in [keybindings](docs/keybindings.md).
- **`CIRCLE_TRUST_CERTS`** adds certificate files for one run, separated like `PATH`, on top of `trust_cert_files`.

### Fixed

- **The desktop application left out `trust_cert_files`, `SSL_CERT_FILE` and the proxy variables** for the model and its tools. Its runtime now sets up the network as the terminal does: it keeps the default authorities and adds yours, and the commands and Node.js tools Circle starts get the same authorities through `SSL_CERT_FILE` and `NODE_EXTRA_CA_CERTS`. The terminal's welcome and session report, and the desktop settings' network trust section, say which authorities and proxy are in force.
- **`websearch` and `webfetch` said only "fetch failed"** when the network failed. They, model requests and model discovery now name the host and its cause (DNS, TLS, proxy, timeout, connection or the HTTP answer), without proxy credentials or the query, and point to `HTTPS_PROXY` when the endpoint could not be reached. See [Web access](docs/environment-variables.md#web-access).
- **Reading past the end of a file was an error.** `read_file` with an `offset` at or past the last line now says how many lines the file has, and the model reads on from a valid offset.
- **Anthropic model lists stopped after 20 models, and Together's list was refused.** Circle now follows every page of an Anthropic list and fails rather than keep part of one, and reads a list given as a bare array.
- **A download could be reported as a loaded page without asking** when the browser announced it late. Navigation now waits for the download, which asks as usual. When a download manager's integration takes the file before the terminal's browser does, the result shows the HTTP response the browser received.
- **A page that closed its own tab crashed the desktop application.** The tab closes and the browser goes on.
- **After a failed address the desktop address bar kept it** when you changed tabs or sessions, and a late result could land on the wrong tab. It now shows the address of the tab you are on.
- **The desktop address bar refused an address without `https://`** and called every address it could not read a failed navigation. `example.com`, `localhost:8080` and `10.4.2.90:8443` now open over HTTPS, and an address that is not a web address shows `invalid address` and keeps the loaded page.
- **A finished plan stayed on screen.** Completing every step hides the plan in the terminal and in the desktop application, with one notice; a restored session does not notify again, and the plan-exit question still shows the plan.
- **A subagent that only ran tools showed nothing of what it did.** Its current step, and that it waits on an approval, now show while it runs.
- **Going back to a desktop session that waited on an approval failed** with "a turn is running" once you had opened another folder, so the approval could not be answered.
- **A Windows update restarted Circle with its arguments split** at spaces and quotes. Paths with spaces, quotes, trailing backslashes, empty arguments and Unicode now keep their boundaries.
- **After a Windows update the desktop application could miss that it had been updated** when it started while the installer was still exiting and held its output files. It now reports the new version, and removes what the installer left then or at the next update.

## 1.5.0 - 2026-10-14

### Changed

- **Auto mode asks nothing in the browser either.** Passing a certificate warning and giving a page files no longer ask in `auto` mode, and the model's result names the certificate it passed; in the desktop application a page's permission request and a site's request for a client certificate are refused without asking. Turning `auto` on says what it lets through.
- **The Windows installer leaves other programs alone.** Installing, updating and removing Circle no longer go through Windows' Restart Manager, which closes programs that hold files the installer replaces; Circle's own update already waits for Circle to end. Quit Circle before you remove it, or Windows removes the files it holds at the next restart. Updating from 1.4.1 or earlier still removes the old version through it once.
- **You give the browser back by going on in the conversation.** The desktop panel's **hand back** button is gone: **continue** on the card in the conversation, or any message to Circle, returns the browser, and in `auto` mode Circle takes it back by itself once you stop or the page moves on. The model no longer hands you the browser for a certificate warning, a dialog or a stale element, and plan mode hands nothing over.

### Added

- **Record what Circle did in the browser as a script, and replay it.** Asked to save a browser session for reuse, a model had no way but to rebuild it from the site's HTTP requests or to install another browser tool. `browser_record` now writes the conversation's browser actions to a file in Circle's own format (`"circle": "browser-script/1"`), each element kept by its role and name as the snapshot shows it, with `nth` among equals, values as `%NAME%`, and a certificate warning passed as a `proceed` step; the model then cleans it up and adds `expect` checks. `browser_replay` runs such a file step by step without the model in between, waiting for each element, typing secrets as secrets, asking once for the site it starts on and acting on no other, and stops at the first step that cannot be done with the page as it is, so that the model fixes the file and goes on `from` that step. In the desktop application and in the terminal's browser. See [Recording and replaying](docs/tools.md#recording-and-replaying).
- **A click that deletes on a page asks every time** in manual and accept-edits mode, though the site is allowed for the session: a control named 删除, 清空, Delete, Remove, Reset and the like, or accepting a dialog that says so. `auto` mode does not ask.
- **A saved secret goes into no page on a public address whose certificate was not trusted**, typed or given to a sign-in, in every mode; on this network it is typed as before.

### Fixed

- **The terminal's browser forgot who passed a certificate warning when the site sent its page on**, as a device sends `/` to `/login`: the model was not told whether the user or Circle proceeded. It is told now for any page on that host.
- **A browser action's result repeated the model's own words for the element instead of naming the one it acted on.** A model that took ref `e28` for the network menu was told `Clicked e28 "网络菜单".` when it had clicked the host settings link, and went on believing it. A click, typing, a choice or a file given to a ref now names the element as the snapshot shows it, read from the page at that moment (`Clicked e28 link "主机设置".`), and says when the model described another one: `— you described it as "网络菜单"; check the snapshot`. The pointer's label and the field in an upload's approval show the page's name too. In the desktop application and in the terminal's browser. See [Tools](docs/tools.md#the-browser).
- **A user name that is also the password showed to the model as the secret's name.** With a password such as `admin` saved as a secret, a sign-in page's user name field read `value="%NAME%"` after the model typed `admin` into it, so the model took the name for text typed by mistake, deleted part of the user name and failed to sign in; it also told the model what the password was. A secret's value now stays as written where it stands as a word in what you or the model wrote in the conversation, in a tool's result and in a background job's notice.
- **The desktop browser panel left a blank band under its footer** in a tall window: the page had a fixed height. It now fills the panel under the bars.
- **The desktop plan showed three and a half rows**, cutting the fourth in half, and the step under way could be scrolled out of sight. It now shows whole rows and keeps the step under way, or else the next one, in sight.

## 1.4.1 - 2026-10-13

### Fixed

- **The terminal's browser gave up on Chrome after 20 seconds** with "browser action timed out"; a first start with a new profile on a busy Windows machine can take that long. It now waits a minute, and says the browser did not start.
- **A click that led to the browser's certificate warning could be reported as a page whose certificate was accepted** on a slow machine, when the warning arrived while the result was being put together. The terminal's browser now reads the page first and describes the page it read.

## 1.4.0 - 2026-10-13

### Added

- **Extensions are told when Circle closes them.** `api.signal` fires when Circle leaves and before extensions are loaded again, and Circle waits for work an extension handed to `api.background`, so nothing of an extension loaded before goes on running after `/extensions reload`.

### Fixed

- **The circle-server extension went on following a task after Circle left it**, reading its secrets file and the server after `/extensions reload` or after Circle ended; it now stops at once, and `/server task` picks the task up again.
- **A screenshot on a slow Windows machine failed after 20 seconds** with "PowerShell did not take the screenshot". PowerShell builds a small window helper for each screenshot, which on a busy machine can take longer than that; it now has a minute, and when it runs out of time the error says so.

## 1.3.1 - 2026-10-13

### Fixed

- **The desktop update check leaves a Circle installed on the machine alone.** `npm --prefix apps/desktop run test:update` refuses to run beside a Circle in `C:\Program Files`, but then stopped that installation's processes and removed it; now it removes only what it installed itself, a partially failed install of its own included.

## 1.3.0 - 2026-10-13

### Added

- **The browser: web pages Circle and you use together.** Ask Circle to open a page, such as a device's web interface on your network, and it uses the browser as you would: it reads the page, moves a visible pointer to click and type, follows new tabs, and answers the page's alert, confirm, prompt and "leave site?" questions, which wait in their tab and show in the conversation. A certificate warning shows in the tab like any page; passing it asks you first, also in `auto` mode, and on a private host you can trust that certificate for good. Downloads, and the file chooser a page opens, reach the model and you. In the desktop application the browser is the browser panel; in the terminal's full-screen interface the same tools drive the Chrome, Edge or Chromium installed on the machine, in a window of its own with a temporary profile (`CIRCLE_BROWSER` names another), and the approvals are cards. See [Tools](docs/tools.md#the-browser).
- **Taking turns in the browser.** The model can hand you the browser (`browser_handoff`) for a security key, a CAPTCHA or a choice that is yours, and waits until you hand it back; it then learns where the tabs went, never what you typed. In the desktop application a clear layer over the page while Circle acts lets you take over once the action ends.
- **Browser approvals by site.** Reading a page never asks. Acting on a page is allowed site by site, "allow on _site_ for this session", and an action that finds the page on another site by then does nothing. A download that Circle's action starts from a site not yet allowed waits until you keep it, keep that site's downloads for the session, or discard it; `auto` mode keeps it. Giving a page files asks every time, also in `auto` mode. See [Security](docs/security.md#the-desktop-browser).
- **HTTP sign-in, page permissions and client certificates in the browser.** A site or proxy that asks for a user name and password waits as a dialog: you answer it in the panel or the conversation, or the model answers with a saved secret as the password. Camera, microphone, location, notifications, clipboard reading, MIDI, idle detection and window management are yours alone to allow, from a bar under the page; everything else a page asks for is refused. A client certificate is chosen by you, or none is sent; the desktop application used to send the first certificate in the store without asking.
- **Variables and secrets, for every tool.** `/variables NAME=value` in the terminal, or settings → variables in the desktop application, keeps a value the model writes as `%NAME%` in any tool's arguments, as Windows writes environment variables; Circle puts the value in when the tool runs. `/secrets NAME` asks for the value on a masked card: a secret's value never reaches the model, is hidden as `%NAME%` in every result, and is the only thing a password field in the browser takes. A `question` with a `key` keeps your answer as a variable, or a secret question as a secret, written `%KEY%` afterwards. See [Security](docs/security.md#secrets-by-name).
- **Commands allowed by pattern.** `allowed_commands` in `settings.json` holds wildcard patterns (`*`, `?`); a command runs without a card when every part of it matches one, so `npm ci && rm -rf dist` needs both `npm *` and `rm -rf *`. `/approvals add <pattern>` and `/approvals remove <pattern|n>` manage the list, `/reload` re-reads it, and a trusted folder's `.circle/settings.json` can add to it. See [Usage](docs/usage.md#fewer-asks-for-the-commands-you-trust).
- **`default_mode` in `settings.json`**: the mode new sessions start in, `manual`, `accept-edits`, `plan` or `auto`. `ctrl+s` in the `default mode` list of `/settings` saves it. A project cannot set it.
- **Extensions can keep secrets.** `api.secrets` keeps values in `extension_secrets/<extension>.secrets.json`, readable only by you, and `api.askSecret` asks for one on a masked card in the terminal and in the desktop application. A secret an extension holds is masked in its tool results, command lines and errors, and the file tools refuse `*.secrets.json`. See [Extensions](docs/extensions.md#secrets).
- **Extensions can show a status line, open a link and know where they are.** `api.setStatus` puts a line at the right of the footer and in the desktop's sidebar; `api.openUrl` opens a web address in the browser, or in the desktop's browser panel; `api.settings`, `api.dataDir` and `api.workspace` give an extension its settings, a folder of its own and the workspace.
- **Extensions shipped with Circle**, off until you turn one on with `/extensions enable <name>`; `/extensions disable <name>` turns it off again.
- **The circle-server extension.** `/server login`, `submit`, `task`, `respond`, `get`, `approve`, `reconcile` and the rest hand work to a [circle-server](docs/extensions.md#circle-server) and follow it; delivered files are saved in the workspace once their SHA-256 matches the server's. The model gets `circle_server_packs`, `circle_server_task` and `circle_server_submit`, which asks first.
- **Desktop pages paired with an extension.** A page shows only while its extension is installed, loaded, of the same version and turned on, and turning it on or off turns the extension on or off. The circle-server extension has five: circle-server, knowledge, work, execution and methods.
- **An extension can add and remove tools while Circle runs.** `registerTool` works after loading too, and `api.unregisterTool` removes one; the model gets the new list from its next turn, so an extension can offer what a service makes available once you sign in.
- **`--extensions` loads extensions and MCP servers in print, line and rpc mode**, which leave them out otherwise; their tools are there from the first turn.
- **Skill packs go from Circle to the server.** `/server trial start` records which server tools a trial uses; `/server skill push <folder>` sends the skill pack with that record, `/server skill run` runs it on the server.
- **The circle-server extension offers the server's tools to the model.** After you sign in, each tool in the server's catalog becomes `srv_<name>`; read-only ones run at once, the others ask first, task tools are waited for in the background, and `/server tools` lists them.
- **MCP servers can be sent headers** over `sse` and `streamable_http`, with `${env:NAME}` read from Circle's environment, so a token need not be written in `settings.json`. See [MCP](docs/mcp.md).
- **`trust_cert_files` in `settings.json` trusts an organization's certificate authorities without an environment variable.** Each entry is a PEM file, `~/` allowed: Circle adds what they hold to the authorities it trusts itself, and starts commands, extensions and their tools with one merged `SSL_CERT_FILE` bundle written under the data folder, the system store included, so a lab CA and the public internet work at the same time. The start says the count and the bundle path, and a certificate failure names what is in force instead of only pointing at `SSL_CERT_FILE`. A machine with nothing configured keeps its environment exactly as it is. See [Settings](docs/settings.md) and [Security](docs/security.md#the-shell-environment).

### Changed

- **Circle moved to the circle-platforms organization**, with circle-hub and circle-packs. The repository is <https://github.com/circle-platforms/circle> and the documentation is at <https://circle-platforms.github.io/circle/>. The old repository address redirects; the old documentation address does not. Installed copies keep updating: the installer and `circle update` follow the redirect, and new installations record the new repository.
- **Circle is licensed under the Apache License 2.0** from this version on; versions up to 1.2.1 were released under the MIT License and stay available under it. A `NOTICE` file names the copyright holder and reserves the Circle and Circle Hub names, logos and icons; the release package and the desktop application carry it next to `LICENSE`, and the Windows installer shows the new license. The architecture and design specifications listed in `docs/design/README.md` are under CC BY 4.0 and must be credited, with a link to the original, when reused. Contributors sign off their commits and accept the contributor terms in `CONTRIBUTING.md`; `docs/open-source-readiness.md` records the licensing state.
- **The documentation site is the English guides.** The TUI contract is in Chinese, and the desktop working notes live under `docs/workbench/`; both stay in the repository and are not pages on the site. The README describes the desktop application with the terminal.
- **`shift+tab` switches the session mode in the terminal** — manual, accept edits, read-only, auto — as it does in the desktop application; the thinking depth moved to `alt+t`. Both stay remappable in `keybindings.json` (`mode.cycle`, `thinking.cycle`), and `/mode` works while a turn runs.
- **The desktop application's connection form asks as the terminal's setup does**: the URL, the key, then a model from the endpoint's list. The kind of API is found by asking the endpoint, refresh models asks it again, and a saved key is kept only for its own host.
- **The desktop input box is one line**, with its frame in the colour of the session's mode; the turn's time shows on its latest tools row, and its total time and tokens once it ends.
- **The Windows installer's last page offers to start Circle**, unchecked; a silent installation never starts it. Installed apps lists Circle with a link to the releases.

### Fixed

- **Approval rules that Circle 0.5.0 had revoked counted as active again.** They are left out now and dropped from the shared `approvals/` files on the next save.

## 1.2.1 - 2026-10-12

### Added

- **The desktop application updates itself** on macOS and Windows. Settings → about → check now asks GitHub for the newest release; update downloads it and checks its checksum (and on macOS its signature), and restart to update puts it in place of the running copy and starts it. A newer version also shows at the foot of the sidebar, with how far the download is. On Windows the installed `.msi` is updated with the new `.msi`. On Linux, check now links to the release page. Versions up to 1.2.0 cannot update themselves: install this one over them by hand once.

### Fixed

- **Check now in the desktop settings did nothing** but say that it needed a connected host, also when the runtime was connected.

### Removed

- **The Windows desktop `.zip`.** Windows gets the `.msi` alone, which installs Circle and updates it; a copy run from an unpacked folder could not update itself.

## 1.2.0 - 2026-10-12

### Added

- **Accept edits, a mode between asking and auto.** File changes inside the workspace run without a card; commands, deletes and changes outside the workspace still ask. `/mode` moves through manual, accept edits, plan and auto, or sets one: `/mode accept-edits`. When the model finishes a plan you can answer "implement plan, accept edits". The desktop application has the four modes in a menu under the input box, and `shift+tab` moves to the next one.
- **The desktop application in Simplified Chinese.** It follows the system language the first time; settings → appearance → language switches between English and 简体中文. Menus, system dialogs and notifications follow. The terminal stays English.
- **A Windows installer for the desktop application**, `circle-desktop-<version>-windows-x64.msi`: it installs Circle for all users into `C:\Program Files\Circle`, adds it to the Start menu and removes it from Installed apps. The `.zip` stays for use without installing.
- **The desktop application tells you when it needs you** while its window is in the background: a system notification for an approval or a question and when a turn ends, a count of waiting requests on the Dock icon on macOS, and a busy bar on the taskbar on Windows and Linux.

### Changed

- **The desktop application is laid out like Claude's.** Folders and their sessions in the sidebar, with customize for skills, commands, MCP servers, extensions, tools and approvals; the session's title and folder in the top bar, with the side panels (terminal, files, changes, activity, browser, context) opening on the right; tool calls folded to one line, such as `ran 2 commands, edited calc.py +1 −1`; and under the input box the mode, the model, the thinking depth and a ring for the context, whose popover has the tokens, cost and cache.
- **Approvals and questions appear in the desktop conversation**, under the call that waits, with the change as a diff, instead of behind a button. A finished file change shows its diff, and the changes panel lists what the session changed.
- **The desktop input box has the terminal's frame**: the rainbow turns while the model works, with the busy word, time and tokens on its edge, and it is orange while Circle waits for you.
- **Text size in the desktop application is one setting of four sizes**, and the default is larger: 14 px instead of 13.

### Fixed

- **The desktop application asks for the API URL, key and model the first time**, as the documentation said; it opened on an empty conversation that could not answer.
- **The desktop footer showed `cost N/A` and a context share summed over every answer.** It now shows the session's cost as the terminal does and the context of the last answer.
- **Tool calls keep their order in the desktop conversation** while one waits for approval; a finished call moved below the waiting one.
- **The desktop files panel lists the folder Circle works in** when it is trusted, including the application's own folder, without opening it again.
- **Changing only the URL or the model in the desktop connection form keeps the saved key**; it had to be entered again.

## 1.1.1 - 2026-10-11

### Fixed

- **`esc` and a letter typed quickly after it are two keys.** Within a quarter of a second they were read together as `alt` and the letter: the turn went on, the letter was lost, and `esc` then `v` pasted the clipboard picture.
- **The desktop application sends pictures larger than about 750 KB**, which is most screenshots. It refused them as an invalid attachment, and a message of more than 5 MB as an invalid payload; the picture stayed in the box and every later message failed with it. A message may now carry pictures and PDFs of up to 20 MB each and 64 MB together, and the core scales large pictures down as in the terminal.
- **The desktop's attach button takes pictures and PDFs up to 20 MB**, not 4 MB, and **a chosen PDF goes to the model**. A placeholder text was sent in its place, and the message failed.

## 1.1.0 - 2026-10-11

### Added

- **The Circle desktop application.** A window of its own around the same Circle that runs in the terminal: conversations and their history, approvals, questions and secrets as cards, files and diffs, background jobs, subagents, models, MCP servers, extensions and skills. Pictures and PDFs go with a message by the attach button, by pasting or by dropping them on the box. It keeps its own data folder, apart from `~/.circle`, and asks for the API URL and key the first time. Each release has it for macOS (Apple silicon and Intel, as a `.dmg`), Windows x64 (`.zip`) and Linux x64 (`.tar.gz`), as `circle-desktop-<version>-<os>-<arch>`. It is not signed by Apple or Microsoft; see [Installation](docs/installation.md#the-desktop-application) for the first start.

### Fixed

- **`/login` shows its first question at once.** It opened on a bare `type to search` line, and the base URL with the saved one filled in appeared only after the first key.
- **A large picture you paste, drop or mention tells the model both sizes**, as one read with `read_file` does: `[Scaled down to send: shot.png 3000×2000, sent as 1313×875]`. It was scaled down without a word, so the model could take positions on the smaller picture for the real ones.
- **On Windows, an `AGENTS.md` or memory file is no longer skipped as a copy of another.** Files were told apart by their file id as a number, and Windows file ids are too large for that: two files made one after the other could round to the same id, and the second was left out of the model's instructions.
- **A scaled-down picture stays within 1.15 million pixels.** Its sides were rounded to the nearest pixel, so a 3000×2000 picture went as 1313×876, just over the limit.

## 1.0.5 - 2026-10-11

### Added

- **Send a steering message at once.** While a steering message waits, `enter` on the empty input box has the model read it now: the step under way stops (the reply it was writing is dropped, a running command or subagent is stopped, finished tool results stay) and the same turn goes on, with no `✖ Interrupted`.
- **Take back one waiting message with `↑`.** In an empty input box, `↑` takes back the last message the model has not read yet, to change it or drop it; `↑` again takes the one before. `alt+↑` still takes back all of them.
- **Show the model a picture.** `ctrl+v` (or `alt+v`, for Windows Terminal) pastes the picture on the clipboard, or image files copied in Finder or Explorer, as `[Image #1]`. Files dropped on the terminal go in the same way, and `@` now takes a quoted path, a path with `\ ` before its spaces, a name with `@` in it, and images or PDFs from outside the workspace.
- **A `screenshot` tool.** The model can take a picture of the main screen, or of one application's window, to see an app it is building or the problem you describe. It asks you first each time unless you allow it for the session, and it does not run in `read-only` mode or over `ssh`.
- **`"images": true` or `false` for a model under `models` in `settings.json`**, where models.dev is wrong about whether it reads images.

### Changed

- **A request that times out is sent again up to 10 times**, instead of ending the turn. A timeout is no answer within `CIRCLE_LLM_TIMEOUT`, a stream with no content for `CIRCLE_LLM_STALL_TIMEOUT`, or a gateway's 408, 504 or 524. Each try waits twice as long for the answer to start (up to 5 minutes) and for content (up to 8 times as long), and the busy line says which try it is: `Retrying… · timeout 3/10`. A timeout or a dropped connection is retried even when part of the answer had come; that part is dropped.
- **Large PNG pictures are scaled down** to at most 1,568 pixels on the long side and 1.15 million pixels before they are sent, and the model is told both sizes. A conversation that collects more than 8 pictures or PDFs (or 16 MB of them) leaves the older ones out of its requests down to the newest 3; the conversation keeps them all.
- **A model known not to read images gets the paths only**, and the screen says so. Whether a model reads images comes from models.dev.
- **The prompts taken from OpenCode carry its MIT notice** in `THIRD_PARTY_NOTICES.md`.
- **The documentation is published at <https://circle-platforms.github.io/circle/>.** The guides and reference in `docs/` are that site. Contributing, the security policy and this changelog stay in the repository.
- **Circle is open source under the MIT License.** The release package carries `LICENSE` next to `README.md`.
- **`/login` asks for the URL straight away.** Circle signs in only with an API URL and key, so the first list, where OAuth sign-in was marked `not available yet`, is gone. `esc` on the key goes back to the URL, and `esc` on the URL leaves. `/login anthropic` and `/login openai` open the same questions as `/login`.
- **`settings.json` no longer has `auth.mode` or `auth.oauth_provider`.** Circle drops them the next time it saves the settings; the Python releases read a missing `mode` as `api_key`.

### Fixed

- **A request that timed out ended the turn without a single retry.** The SDKs' errors are all named `Error`, so their timeout errors were never recognised as such.
- **A long tool call on the Anthropic protocol is no longer cut as stalled** after 3 minutes while its arguments are still streaming.
- **Option+↑ takes back waiting messages in terminals that send option as esc** (Terminal.app's "Use Option as Meta key", iTerm2's Esc+). It used to arrive as `esc` and then `↑`, which stopped the turn.
- **The model chosen in `/login` is used** even when Circle was started with `-m` or the project's settings name a model.
- **Settings marked as set up but without a URL** (an older OAuth sign-in) open setup in the full-screen interface, as they already did in print mode.

## 1.0.4 - 2026-10-09

### Changed

- **`circle update` shows how far the download has got**, on one line that redraws itself: `downloading circle-1.1.0-darwin-arm64.tar.gz  45%  23.6/52.4 MB  9.6 MB/s`. It downloads the release itself and hands the file to the installer, so this works the same on Windows. `ctrl+c` stops it and leaves nothing behind, and a download that gets no data for a minute stops by itself. The update from 1.0.3 or older to this version still downloads without it, because the version you have does the download.
- **The installer says each step**: verifying the download, unpacking, checking the release, copying it, and which old versions it removed. On a terminal, `install.sh` shows curl's progress bar for its own download.

## 1.0.3 - 2026-10-09

### Changed

- **Subagent rows in the strip have no background until you select one or point at it.** The row under the mouse lights up, as in 0.5.0, and so do the buttons on a record's band. The selected row used to sit on a colour almost the same as the others'.
- **A record keeps its keys while a card waits under it.** `esc` leaves the record instead of rejecting the card, `←` `→` move between subagents instead of moving the card's choice, and any other key only leaves the record, so nothing pressed on the page answers the card.
- **A record opened with the mouse goes back to the conversation**, and `main` on its band always does; one opened with `enter` from the strip goes back to the strip.
- **A subagent's card says which subagent asks**: `general-purpose·1a2b3c4d · Bash needs your permission`.
- **The plan box has no background**, and its whole frame is the input box's resting colour. The top edge after the plan's lamp used to turn white.
- **A background subagent's job row shows its tokens and its step as a tool row would**, `Write(notes/a.md)`, instead of the call's raw arguments.
- **Token counts past a million read as `M`**, `7.8M` instead of `7824.0k`.
- **The mouse wheel over the subagent strip scrolls it** when more subagents run than it shows.

### Fixed

- **The mouse wheel stops at the first and last row** of the conversation and of a record. Scrolling past the top used to pile up, so the next scrolls down did nothing.
- **A subagent that ended no longer stays in the strip** because it was once selected, with an empty header above it.
- **Notices stay where they came.** `New session …`, `Signed out` and the like used to sit under everything that came after them.
- **The row of your own `!` command keeps its tint after its lamp.**

## 1.0.2 - 2026-10-09

### Changed

- **Circle keeps up while a turn runs, and long sessions stay quick.** A repaint no longer reads the whole conversation back from the session database or draws every earlier message again, and streamed text is drawn at most every 16 ms instead of once per token. Typing, the wheel and `ctrl+o` answer while the model writes.
- **`/logout` works while a turn runs, and so do `/skill` and `/extensions` when they only list.** `/skill <name>` and `/extensions reload` still wait for the turn to end.
- **The model's answers are marked `●` instead of `⏺`.** Windows draws `⏺` as a blue emoji button. The lamps use the same `●` and are told apart by colour.
- **The terminal's cursor sits where you type**, as in 0.5.0, so input methods open their candidates there.
- **Thinking has no background tint.** A thought, folded or open, and the same line on a subagent's page, sit on the terminal background. The line stays italic blue and the open text stays faint, on a dark theme and on a light one. The plan and questions keep the magenta tint.

### Fixed

- **Circle run in the folder that holds its data folder no longer reads the global `settings.json` as a project's.** `CIRCLE_HOME` was not known where the project's `.circle/settings.json` was looked for, so with `CIRCLE_HOME=~/.circle` and `~` as the folder, the global file was read as a project's and every key only it owns (`version`, `initialized`, `auth`, `trusted_folders`, `mcp_servers`, `extensions`, `update_check`, `models`) was named in red at start and on standard error in print mode. The keys the two files share were also applied as if the project had set them.
- **The input box keeps its right edge on Windows Terminal.** Each changed row was written and then erased to the end of the line, and on Windows Terminal that erase also took the last column.
- **The input method's candidate window opens at the cursor on Windows** instead of at the far right of the screen.
- **The plan stays on screen while the card asks whether to implement it.** It was hidden while the card was up.
- **`✖ Interrupted` leaves when the next turn starts.** Stopping a turn still marks it, and the mark stays while Circle is idle. It no longer sits at the bottom of the transcript after a new turn has begun.

## 1.0.1 - 2026-10-09

### Changed

- **The welcome logo is three rows tall and finer**: the ring of `docs/images/logo.svg` drawn with sextant blocks (two by three sub-cells a cell) instead of six rows of quadrants, with the version, the model and the folder beside it.

## 1.0.0 - 2026-10-09

Circle 1.0 is a rewrite in TypeScript. It works as 0.5.0 did: the same screen, keys, commands, settings and data folder. What changes is underneath and in how it is installed.

### Changed

- **Circle runs on Node.js instead of Python.** The agent loop is Circle's own; LangChain, LangGraph and deepagents are gone. A release package carries its own Node.js, so nothing has to be installed first.
- **Upgrading from 0.5.0 or older takes the one-command installer once.** It removes the Python version, whether the old installer or pip put it there, installs 1.0 in the same place, and keeps the data folder. If a Python circle is still running it stops without changing anything. The old `circle update` cannot make this step: it reports that the release has no file for your platform. See [Installation and updates](docs/installation.md#replacing-the-python-circle).
- **Saved sessions move to `circle.sqlite`.** On the first start Circle imports the conversations in `sessions.sqlite` and `checkpoints.sqlite` without changing those files, and keeps a copy of what it read in `migration-backups/`.
- **Extensions are JavaScript or TypeScript** (`extension.mjs`, `extension.js` or `extension.ts`); `extension.py` no longer loads. The API is the same in camelCase. See [Extensions](docs/extensions.md).
- **Release files carry the version in their name**, `circle-<version>-<os>-<arch>.tar.gz` (`.zip` on Windows), and there are builds for Windows on ARM64.
- **`SSL_CERT_FILE` and `SSL_CERT_DIR` add to the certificate authorities Circle trusts** instead of replacing them, and `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` apply to all of Circle's requests.
- **Only `task` calls run at the same time.** 0.5.0 asked every approval of a reply first and then ran all its calls together; now the other calls run one after another, each asking when its turn comes.

### Added

- **`CIRCLE_CONTEXT_WINDOW`** sets the context window when neither models.dev nor `models` in `settings.json` knows the model.
- **`@file` can name an image or a PDF**: it reaches the model as an attachment, as `read_file` results already did.

## 0.5.0 - 2026-10-08

### Added

- **Background jobs.** A command or a subagent can keep running while you and the model go on. The model starts one with `background: true` on `execute` or `task`; a command still running at the default timeout goes on as a job instead of being ended; `ctrl+b` moves the command being waited on (yours too) to the background; and processes a command leaves running (`server &`) become a job. Each job's output is kept in a file the model reads, rows below the input box show what runs, and `/jobs` opens or stops them. When a job ends the model gets a notice, and Circle starts a turn for it when nothing else runs, so the model no longer polls or sleeps. Leaving Circle, closing the terminal or a `SIGTERM` stops every job. See [Background jobs](docs/background-jobs.md).
- **Background subagents ask in their own cards.** Their approvals and questions appear whether a turn runs or not, named after their job, after the running turn's own cards.
- **The model has `list_jobs` and `stop_job`**, and the `general-purpose` subagent `wait_jobs`.
- **Extensions can wait for something slow** by returning `api.Watch` from a tool: Circle polls it off the model's turns and hands the result over as a notice. See [Build extensions](docs/extensions.md#waiting-for-something-slow).
- **Print mode waits for the model's background jobs** after its answer, up to `CIRCLE_JOB_WAIT` seconds; JSON and RPC modes report jobs as events, and RPC mode has `list_jobs` and `stop_job`.
- **Compaction shows itself while it runs.** A row above the input box follows the automatic compaction and `/compact` step by step with a progress bar, and one line stays when it is done: how many tokens before and after, how many messages were summarized and kept, and where the older messages were saved. A failed compaction leaves a red line. See [Compaction](docs/sessions.md#compaction).
- **`models` in `settings.json` sets a model's context window**, and `CIRCLE_MODEL_CTX` sets every model's.

### Changed

- **Context windows and prices come from [models.dev](https://models.dev).** A snapshot ships with Circle and a newer copy is fetched once a day in the background (`CIRCLE_NO_MODELS_REFRESH` turns that off). Circle takes the entry of the provider your `base_url` points at, and for a gateway or a proxy the model's own vendor's. The footer's cost is in US dollars at pay-as-you-go prices, a subscription's being its vendor's for reference; a window or a price Circle does not know reads `N/A`. The footer and the automatic compaction use the same window. See [Models](docs/models.md#cost-and-context-in-the-footer).
- **A command's standard output and standard error come back together**, in the order they were written, instead of standard error after standard output with a `[stderr]` prefix.
- **A command that runs past the default timeout is no longer ended**: it goes on as a background job. One the model gave its own `timeout` is still ended then.
- **The Gemini prompt no longer tells the model to start servers with `&`.**
- **On Windows, `esc` ends a running command** with everything it started (`taskkill /T`), and `ctrl+b` and the default timeout move it to the background, as elsewhere. This has not been tried on a real Windows machine yet.

## 0.4.0 - 2026-10-08

### Added

- **A welcome block opens every session.** At the top of the conversation: Circle's logo, the version, the model and its endpoint, the folder and its git branch, what the folder brings (its instruction files, skills, commands, extensions and settings) with a lamp each, and the folder's three most recent sessions. It is not saved or exported. Once it scrolls away, the header shows the version, model and folder again. See [The welcome](docs/interface.md#the-welcome).

### Changed

- **Setup and trust are asked on the session's own screen.** Each question is a card in the input box under the welcome, and the session starts in place after the last answer, instead of on a separate screen first. The trust card says what trusting loads from the folder, and warns when the folder has extensions, which run their own code.
- **The screen comes up before Circle has loaded.** While extensions, commands and MCP servers load, the folder's rows in the welcome blink. What you send meanwhile waits and is sent once Circle is ready.
- **Setup's model list is searched by typing**, like the other lists. A model the endpoint does not list can be typed and chosen as `use "<id>"`. In the full-screen setup, numbers no longer pick a model.
- **OAuth sign-in cannot be chosen in setup** while it is not built, as in `/login`.

### Fixed

- **Setup froze while it asked the endpoint for its models.** It now asks in the background and says so on the card.

## 0.3.1 - 2026-10-08

### Changed

- **`/login` asks how to sign in.** Without a word it lists the ways in. **API URL + KEY** asks for the base URL, the key (shown as dots; pasting works) and the model, as setup does, and switches the session to them without a restart; nothing is saved before a model is picked. OAuth is listed as `not available yet`. The endpoint row of `/settings` opens it. See [Change the endpoint or the key](docs/models.md#change-the-endpoint-or-the-key).
- **A turn the endpoint refuses because of the key** (HTTP 401 or 403, such as a wrong key or an account without a plan) ends in `· /login to change the key`.
- **Secondary text reads on every surface it is drawn on.** Dim and faint text keep their contrast on the lists' panel and inside tool, thinking and subagent blocks, not only on the background. On a light terminal they are a little darker; on a dark one faint text is a little brighter.

### Fixed

- **Open lists kept their old colours** when the terminal switched between dark and light under the `auto` theme. They are drawn again at once.
- **Pasting while a list was open put the text in the input box behind it.** It goes into the list's search, or into the line the list asks for.
- `circle --help` said `--init` resets `settings.json`. It replaces the endpoint, key and model and keeps the rest.
- **A secret entered just as its request timed out could still be taken** when the disk was slow, as on some Windows machines. It is now shredded with the request, as a late answer always was.

## 0.3.0 - 2026-10-06

### Added

- **Print, JSON and RPC modes.** `circle -p "prompt"` runs a turn and prints the answer, with piped input put before the prompt. `--mode json` writes every step as one JSON object per line, and `--mode rpc` runs Circle as a child process driven by JSON commands, following pi's RPC mode. Calls that would ask for approval are not run unless you pass `--yolo`. See [Print mode](docs/cli.md#print-mode).
- **Sessions that reopen.** `circle -c` goes on with the most recent conversation in the folder; `circle -r` and `/resume` pick one from a list, where you can also rename, delete and see every folder's sessions. `--session`, `--session-id`, `--fork`, `--no-session` and `--name` choose or start one. Leaving prints the command that reopens the session, and a reopened session is drawn again from its saved messages. See [Sessions](docs/sessions.md).
- **Going back and branching.** `/tree`, or `esc` twice on an empty input box, lists every message of the session and all its branches, with labels. Choosing one goes back there, and your next message starts a branch while the old one stays. `/fork` starts a new session from one of your messages and `/clone` copies the session. `/export` writes Markdown, HTML or JSONL; `/import` reads a JSONL export back.
- **Steering.** A message sent while a turn runs is read by the model after its current step. `ctrl+q` queues a follow-up for after the turn instead, and `alt+↑` takes waiting messages back. Waiting messages are listed above the input box.
- **Models and thinking depth.** `/models` (`ctrl+l`) lists what the endpoint offers: `enter` uses a model for the session, `ctrl+s` also saves it, and `tab` adds it to the models `ctrl+p` switches between (`enabled_models`). `/effort`, `shift+tab`, `--thinking` and `default_thinking` set the thinking depth.
- **Command-line options from pi:** messages and `@file`s after the folder, `-m`, `--thinking`, `--models`, `--list-models`, `--export`, `--system-prompt` and `--append-system-prompt` (and the `SYSTEM.md` and `APPEND_SYSTEM.md` files), `--no-context-files`, `--tools`, `--exclude-tools` and `--no-tools`.
- **Input.** A completion list for `/commands` and `@files` as you type. An input box that grows to several rows. `!command` runs a shell command yourself. `ctrl+f` finds text in the conversation, `ctrl+x` copies the last answer, `ctrl+g` edits the draft in your editor and `ctrl+z` suspends Circle. Your own keys go in `keybindings.json`.
- **`/settings`** lists the settings and changes the marked one with `enter`. `/session` shows the session's id, folder, model, counts and tokens. A project can set a few things in `.circle/settings.json`. Custom commands accept pi's prompt templates (`$1`, `$@`, `${2:-default}`, `${@:2}` …) and are read from pi's folders too.
- **Approval for a kind of command.** For a command that is one program with its arguments, the approval card also offers `Allow "python3 -m pytest …" for this session`, which covers every command that starts with those words. See [Security](docs/security.md#approvals).
- **The approval card shows the diff of a file change**: the lines added and removed, against the file as it is now.
- The header shows the git branch and the thinking depth, the terminal title names the folder and the session, and the context meter turns yellow and then red as the context fills.

### Changed

- **Setup, the trust screen and the installer are in English**, like the rest of the interface.
- **`circle --init` keeps your settings.** It replaces only the endpoint, key and model, and `enter` on an empty line keeps the saved URL and then the saved key. Saving settings also keeps keys Circle does not know.
- **Circle writes nothing into your project.** Trusting a folder no longer creates `.agent/`. The messages a summary replaced, and very long tool results, are kept in the data folder under `projects/` instead of `conversation_history/` and `large_tool_results/` in the workspace.
- **A `cd` into the workspace in front of a command** (`cd /your/project && make test`) no longer stops a "for this session" rule from matching, and the system prompt asks the model not to add it. The system prompt also asks the model to run the project's test runner and not to say tests pass without its output.
- **Commands the model runs no longer use Circle's own virtual environment** when you started Circle from a shell where it was active, so `python3` and `pip` are your project's.
- **`install.sh` starts the new version once before switching to it.** A build that does not start leaves the previous install in place, and the slow first start of a newly downloaded program happens during the install instead of on your first `circle`. `install.ps1` and `circle update` do not do this yet.
- `/tree` and `/fork` show messages without Markdown marks, and in every list a long row is cut so that the column on the right stays visible.

### Fixed

- **Setup could not list models in the prebuilt program on macOS.** Certificate checks failed, so setup showed `connection failed`, did not find the `/v1` path, and the first message got a 404. Model discovery, web fetch and web search now fall back to the CA certificates bundled with Circle, as `circle update` already did, and a certificate failure is named as one.
- **The API key was shown in clear text** while you typed it during setup. It is shown as dots.
- **Endpoints that repeat the running usage total on every streamed chunk** (StepFun and other OpenAI-compatible gateways) were counted once per chunk. The footer showed millions of tokens and a summary started on almost every step. Each answer is now counted once.
- **A summary made during a turn could appear as the answer**, with its words run together, when the model's own reply was empty. The answer is now only the model's last message, and a summary's text never reaches the screen.
- `esc` now stops a running shell command at once, with everything it started. Not on Windows yet.
- `esc` on a setup screen leaves setup, as `ctrl+c` does. A lone `esc` used to be held, waiting for the rest of an escape sequence.
- A long paste reaches the model as the pasted text, not as its placeholder.
- `/fork` and `/clone` give the model the earlier messages, `/tree` goes back for the model as well as on screen, and sessions are listed again after a restart.
- `$10` and beyond work in custom commands, and `/editor` works when `$EDITOR` has arguments.
- On a case-insensitive file system, `AGENTS.md` is put in the prompt once.
- The `grep` tool's description says it searches for literal text.
- `/mcp` and `/extensions` print English.
- `circle --help` describes Circle, tool output such as `ls` is shown as a list instead of raw JSON, and the token meters are hidden on the setup screens.

## 0.2.1 - 2026-10-01

### Fixed

- The first command after initialization or workspace trust now reaches the main interface. The previous screen finishes its input reader before the session takes over the terminal.
- Ctrl+C cancels initialization, and cancellation restores the terminal and stops its input reader.

## 0.2.0 - 2026-10-01

### Added

- **`circle update`.** Installs the newest release: it downloads the file for your system, checks its sha256, unpacks it beside the running version and moves the `current` link. `--check` only reports, `--version X.Y.Z` installs a given release or goes back. See [Updating](docs/cli.md#updating).
- **Update reminder.** Once a day, when the full-screen interface starts, Circle checks GitHub for a newer release and says so in one line. Turn it off with `update_check` in settings or `CIRCLE_NO_UPDATE_CHECK=1`.
- **Windows.** The interface runs in the Windows console (Windows 10 1809 or newer), with an `install.ps1` installer and a Windows build in the release workflow. Interactive console behaviour still needs real-machine testing; see [Known issues](docs/known-issues.md#install-and-release). The approval rules understand `del`, `Remove-Item`, `cmd /c`, `powershell -Command` and `C:\path\.env`, and the system prompt tells the model its commands run in `cmd.exe`.
- **Releases for macOS (Apple silicon and Intel), Linux (x86_64 and arm64) and Windows (x86_64)**, built by a workflow that runs the tests, freezes the program, starts a session in it, and publishes only if every platform passed. `python scripts/release.py X.Y.Z` prepares a release. See [Releasing](docs/development/releasing.md).
- **Interface contract.** One set of rules decides where each piece of information appears: conversation, persistent lines, plan box, the input box that turns into a card, popup, page, or a one-second flash. Lamps show state, tints show the kind of work, and the frame shows whose turn it is. See [The interface](docs/interface.md).
- **Dark and light terminals.** Secondary text and the rainbow frame keep a readable contrast on any background. The `auto` theme follows the terminal while Circle runs, so a switch between a dark and a light theme is picked up without a restart. `/themes auto|dark|light` chooses. See [Dark and light terminals](docs/interface.md#dark-and-light-terminals).
- **Skills.** Agent Skills discovery, the `skill` tool and `/skill`.
- **MCP servers**, plan-mode write gates, more tools and a session tree.
- **Extensions.** Python modules that register tools, commands, middleware, subagents, result renderers and event handlers.
- **Approvals.** Commands are sorted into allow, ask and refuse. "Always allow" is remembered per session and managed with `/approvals`.
- **Auto mode.** `/yolo` (`/auto`) stops asking for the current session.
- **Model guard.** Retries with backoff and `Retry-After`, dropping a parameter the endpoint rejects, detection of stalled or repeating streams, and thinking depth chosen by model family.
- **Reliability middleware.** Tool errors return to the model instead of ending the turn, wrong-case tool names and argument shapes are repaired, loops are interrupted, and old tool output is shortened in requests.
- **Secrets.** The model can ask for a secret with `question`. You enter it masked with `ctrl+s`, and it is written to a file without entering the conversation.
- **Plan box, subagent strip and record, live footer meters, file diffs**, and rendering of GFM tables and task lists.
- `websearch`, and `~` expansion in file paths.
- New documentation in `docs/`, `CONTRIBUTING.md`, `AGENTS.md` and `SECURITY.md`.

### Changed

- **The installer** decides the operating system before it touches the network, finds the newest release without the GitHub API (so no rate limit), checks the sha256 of what it downloaded, and explains a certificate failure, a missing file for your platform and an unreachable network instead of printing curl's error. In a Windows shell (Git Bash, MobaXterm, Cygwin) it installs the Windows program through PowerShell. It keeps the newest versions in `versions/<version>` with a `current` link, so installing or updating never removes the copy that is running (a version that is already installed is left alone). The one exception is moving a `v0.1.0` install to this layout, which has to replace its `current` folder: run the installer once with Circle closed.
- Commands the model runs now inherit your environment with secret-looking variables removed, instead of an empty one.
- Models outside the built-in catalogue get a full output budget, and a reply that used the whole budget for thinking says so.
- Cancelling a turn is checked at every model and tool boundary, and a cancelled turn drains its queue in order.

### Fixed

- Model discovery uses only valid IDs returned by the server, reports empty or failed responses, and supports explicit manual configuration. API paths no longer omit or duplicate `/v1`, and the original host is preserved.
- Timer snapshots and UI actions share a lock, preventing a cancelled turn from deadlocking the next queued message.
- Checkpoints finish writing between agent steps, preventing stalled multi-step turns.
- Windows redirected output remains Unicode-safe in the prebuilt program.
- Windows host drive paths and expanded home paths work with filesystem tools while traversal checks remain enforced. Non-console output uses default terminal dimensions.
- Frozen builds include both provider integrations and package metadata. Native archives are installed and started offline before publication; all five archives must match the release commit and pass checksum verification.

- The release workflow could not succeed: it ran `pytest` without installing it, so no release was ever built by CI and the only release was uploaded by hand. It now installs the test extras and runs on a tag, and can be run by hand to rehearse a release.
- The prebuilt program did not include the prompt files the agent reads at start. The PyInstaller recipe now bundles them, and every module under `circle/`.
- `install.sh` ended with `tmp: unbound variable`: its cleanup ran after the function that owned the variable had returned.
- `/yolo` no longer drops an approval that arrives on the worker thread, and applies only to turns you can see.
- Approval policy is frozen for the length of a paused turn.
- Rebuilds of the MCP connection are refused while a turn is running.
- A stale context meter is cleared after a new session or a compaction.
- Reasoning text keeps its code fences when it is truncated, and expanded reasoning is cached per width and palette.
- Markdown emphasis boundaries and table delimiters render correctly.

## 0.1.0 - 2026-09-22

First release. A prebuilt binary for macOS on Apple silicon, an installer, a full-screen session built on a renderer modelled on Ink, and slash commands aligned with Pi and OpenCode.
