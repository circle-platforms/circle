---
parent: Development
nav_order: 10
---

# Desktop workbench interaction model

The desktop's right-hand side is the overview, a column of cards pinned beside the conversation that only show, except the goal's, and a work drawer beside it whose modes are files, changes, browser, subagents, background jobs and terminal. A file or change index belongs inside its mode; it is not another application sidebar. The renderer keeps Circle's theme, text-size preferences and bilingual interface words.

This page describes the source in this checkout. It does not establish that an older installed application contains these changes, or that a candidate has passed native or packaged acceptance.

## The owner's layout rules

The owner set these rules on 2026-11-05, after the graphite restyle of #405 was taken back to the layout before it. A later change to the window, the sidebar, the composer or the right-hand side keeps to them unless the owner decides otherwise, and records the decision here.

**Window and top bar**

- On macOS there is no empty strip above the content. The window's own buttons sit in the first row, which is also the top bar's row (52 pixels). Those rows move the window, and the controls inside them do not.
- One 1px rule runs under the top bar, across the conversation and the right-hand side.
- The top bar's project and branch chip shows the conversation's execution checkout. Its menu offers copying the branch name, opening a terminal there and **continue in worktree…**, which lets the person choose and confirm a destination. The conversation title menu offers the move on narrow windows. The composer of an existing conversation keeps its single row of controls. On the home page the project menu offers a searchable starting branch and existing worktree list, and the composer footer shows the worktree choice. (Owner's decisions, 2026-11-11 and 2026-11-12.)

**Sidebar**

- The first row of the sidebar is left to the window's buttons. Circle's logo and name are at the left of the sidebar's foot, before search, settings and hide sidebar.
- The foot shows no model and no connection state. The connection light is beside the model under the message box. When the runtime has stopped or is restarting, that button says so and restarts it. Without a model, the message box offers to connect one.
- A session row's highlight covers the whole row, its ⋯ included. The ⋯ shows on hover and has no tooltip; its accessible name stays.
- Sessions are ordered by when the person last wrote to them. Replies, tool calls and notices do not move a row, so conversations that run at the same time keep their places.

**Composer**

- The composer keeps its fixed permission-mode frame and overlays a flowing palette rainbow during the actual model turn, including streaming text and tool gaps. Pending interactions and browser/terminal user control pause the rainbow at its current phase; turn completion, cancellation or failure removes it. Reduced motion uses a static rainbow. The tool-row clock stays in place. There is no "waiting for Circle" line while a turn runs, and there is no usage line (tokens, context, cache) under it. Those figures are in the overview's context card.
- A ChatGPT plan is not marked apart from other connections and shows no cost anywhere.
- Tool calls of steps with nothing to read between them fold into one line; a thinking-only step joins them. Opened, the line lists the calls with each step's thinking; a call opens to its command and output. A step's calls stack in one frame with a rule between them and no room around each, and the opened list sits under the line with no rule or indent on its left. A call's difference keeps the row's 12-pixel margins on both sides and has no header of its own, since the row already says what changed; a difference's summary reads the same in every place, a new or deleted file's lines in the interface language and added and removed lines in the folded line's colours (`+3 −1`) (owner's decisions, 2026-11-09).
- The conversation and the input box take the room the window gives them, up to 1280 pixels, with 28-pixel margins; they no longer stop at 780 (owner's decision, 2026-11-09).
- The thinking line shows the newest heading of the summary without markdown marks; headings alone do not open.
- Words written for the person always show. The model's updates (its `commentary` channel) are ordinary text and each starts a new folded line, so every model shows a run the same way, with or without that channel. The owner decided this on 2026-11-06, after #441 folded the updates into the tool line and hid what the model had found. A ChatGPT plan's reasoning summary is often headings alone (openai/codex#34873); these updates are how a step says what it does.
- The folded line says what happened: one finished call by its description or `$ command`, up to three edited files by name, Circle's own tools by what they do, and a failure first and in red. Opened, a browser or terminal call's row says which action it was. A subagent's link shows under the line however it is folded. A plan update alone is the only time `write_todos` gets a word, and that word is not its name.
- A call opens to `$ command` over its output, with no tabs, as a background job's card does; another tool's arguments are folded under its output. A line of one call opens that call.
- Text copies itself. A command, an output, a code block, an attachment's text and a one-time sign-in code each carry the same copy icon in their top right corner, and a text that is folded or not shown (a failure's details, an operation's diagnostic, a sign-in link) is copied from the right end of its head or beside what opens it; a message copies from its time row. A file opens by its own path, and nothing beside it opens it: a call's path, an approval's target, a change's path and a plan's file name are links. A call's path opens the file at its difference in the changes mode while the session's changes hold it, and as the file otherwise; the rest of the call's row still opens and folds it. A subagent's link under a call is its name, with no arrow. A command's terminal opens from an icon at the right end of an open call's or job's head. No row holds buttons alone, and outside menus no text's copy is a word. The pieces are shared, `CopyButton`, `CopyableText`, `DeviceCode`, `PathLink`, `RowActions` and `OpenInTerminalButton` in [ui.tsx](../../apps/workbench/src/components/ui.tsx), and a new place uses them rather than its own (owner's decisions, 2026-11-09).
- **Undo file changes** is a text action on the row of the time and usage at the end of a finished turn, shown on the newest turn and on hover on older ones. A session at work offers none.
- A turn's time, tokens and cost show once, under its last message, as the turn's total.
- Switching the mode raises no notice; the mode button names the mode and its menu explains each one.
- Queued messages are one panel above the message box, as Claude shows them: a folding `N messages queued` heading, up to ten rows in submission order, each with a ⋯ menu (send through here, edit, remove) and **clear all** at the foot. With too little room for them all the rows scroll, and the heading and **clear all** stay. While a goal is edited above the box they give way before its form does, whose error and buttons are always in sight; one message and **clear all** stay in a window at least 660 pixels high. The rows carry no steering or follow-up label, and the word 插话 is not used. They cannot be reordered, since the runtime keeps their order.
- Above the message box is only what waits for the person: inputs to recover, the count of requests, an edit of a queued message that was sent meanwhile, the queued messages and, directly above the box, the row of the goal and the loops. That row is there only while the overview is not drawn (owner's decision, 2026-12-24, below). Nothing for the goal is in the top bar, in the sidebar or under the box.

**The overview**

- The overview belongs with the conversation, not with the modes. There is no rule between the conversation and the overview, and its cards keep their own frames. It is not restyled with the modes.
- The cards show, and a row of a card leads to where something is done. The **goal** card is the exception: it has the goal's own buttons, because a goal could not be paused between its turns without typing `/goal pause` (owner's decision, 2026-12-24, from three pictures: a row above the message box, a label above it, and this card). It stands after environment and before context.
- When the card cannot be seen, because the person closed the overview, a mode took its room or the window is too narrow, a **row** directly above the message box takes its place, in a frame like the one of the queued messages (owner's decision, 2026-12-24). There is always exactly one of the two while the conversation has an active or a paused goal, or loops, except where another Circle has the conversation open: what is saved says nothing about how they stand now, so there is neither, until the conversation is opened here again. In a narrow window the overview lies over the conversation when it is opened: then the card is there and the row is not.
- The card and the row say and offer the same. An active goal: **pause** and **clear**. A paused one: **resume**, **edit** and **clear**, with **raise budget…** in the place of resume while its budget is spent. The text of an active goal cannot be changed, so nothing offers to. In an archived conversation, which is only read, they show the goal and offer nothing. The state is only ever active or paused, and no token figure is shown. Loops have no button.
- The row gives way in this order when there is little room: the loops, the reason of a pause, the title. The state, the time and the button stay.

The first line of the transcript links to the user message for the current reading position. Clicking it reveals the original and offers the preceding message. Navigation follows stable message IDs across virtualized rows and reflow.

**The modes: files, changes, browser, subagents, background jobs and terminal**

They share one frame, and a change to one is made to all six:

- the same surface (`--bg`), with no tint of their own;
- the same opening width, 380 pixels, the overview's width; an opened file, subagent or workflow's agent widens to 760;
- a first row 44 pixels high with a 1px rule under it, its controls 16 pixels in from the left edge; the subagents list has this row too, and so has an open agent, whose name and the line under it fit those 44 pixels at every text size;
- every rule between columns is the same 1px line in `--border`, including the drawer's resize handle, whose grip is wider than the line it draws.

An empty mode uses [PaneEmpty](../../apps/workbench/src/components/ui.tsx) and nothing else: the mode's icon, its name and one line saying what it is for, at the same height in every mode, whatever else the mode has. It has no buttons. A mode's own toolbar already has its actions; the terminal's **+** opens a terminal.

| Mode            | Name (zh-CN) | Line (zh-CN)                   |
| --------------- | ------------ | ------------------------------ |
| files           | 文件         | 显示当前工作文件夹中的文件     |
| changes         | 改动         | 显示当前工作文件夹中的所有改动 |
| browser         | 网页         | 使用内置浏览器进行控制和访问   |
| terminal        | 终端         | 创建新终端或连接设备           |
| subagents       | 子代理       | 控制和查看当前运行的子代理     |
| background jobs | 后台任务     | 显示 Circle 在后台运行的命令   |

**Background jobs** are Circle's own background commands, apart from the terminals the person opens. They have their own mode and icon, between subagents and terminal, which carries the count of running jobs, and their own overview card, which lists the running jobs, then the three that ended last, each saying how it ended; a row of the card opens the mode on that job. The mode lists running jobs, then finished ones under a folding heading, each a row named by the model's short `description` (or else its command), with its state's dot, its time and, while it runs, a stop button, as a subagent's row. A row opens to `$ command` over the end of its output, in small monospaced text without terminal control codes. A background command has no terminal tab, so the same thing is not shown twice; **open in terminal** on its row opens the terminal of that one command. The terminal carries no count. A workflow's run is a job among them (the owner, 2026-12-19: the run's view on the desktop follows the terminal's page): its row of the card adds `done/total` and its phase under its name, as a subagent's row has its description, and its row of the mode opens to the run's bar, then its phases as folding headings with `done/total`, how many failed and how many were stopped, each phase's agents as the subagents list's rows, in that list's type. A phase's heading stays on one line however wide the list is, so that the rows under it do not move when the list gets narrower: its title gives way before its counts do, and is whole in its tooltip. A run is no command, so its row opens with no command box. A row of a run has the dot and the words a subagent's row has in the subagents mode, also while the agent waits for the person. What an agent did before it started over after a stall is a conversation of its own, and has a row of its own directly over the agent's; the copy that a fork or a clone of the conversation has of it is not listed there. The pieces are the library's: the progress bar, the jobs' group toggle, the subagents' list and rows, the overview's two-line row.

**A workflow's agent** opens beside its run, in the background jobs mode (the owner, 2026-12-23), so that one always sees which run and phase it belongs to: its conversation at the left and the list in a 340-pixel column at the drawer's end, where the row that was clicked stays under the pointer at every text size. This replaces the part of the 2026-12-19 decision that opened it in the subagents mode. It holds for a workflow's agents only; an ordinary subagent opens in the subagents mode, its row in view each time it is chosen elsewhere. An agent opened from elsewhere, such as the overview, unfolds its run and phase and brings its row into view. The keyboard follows an open agent between its row and the link under its name as the drawer gets or loses the room for the list, and stays on the row when the run ends and its card moves to the finished ones. Enter or Space on that row goes on to the first button over the agent, and closing the agent gives the keyboard back to the row, or to the heading the row is folded under. An agent whose run is no longer among the background jobs is closed for good: a later run that gets the same job number does not open it again. The subagents mode, and the count on its button, leave out a workflow's agents while their run is among the background jobs; those of a run that is not, such as after Circle was started again or in a fork or a clone of the conversation, are listed there after the others, in groups by run and phase. An agent can be stopped by itself (the owner, 2026-12-23), from its heading and after a confirmation; the run goes on without its result. The confirmation's words are the owner's too: one sentence, `注意：终止当前子代理可能会导致 workflow 出错，是否继续？`, answered with `否` or `是`. The button is there while the agent, its run and the run's job are all running: not while the whole run is being stopped, nor when the runtime is lost. The confirmation wraps a name of any length and is described (`aria-describedby`) by what it says, as every confirmation is. When the agent ends while that button has the keyboard, or while the confirmation is open and whatever the answer, the keyboard goes to **×**.

An agent has to say which workflow and which phase it belongs to wherever it is listed (the owner, 2026-12-23): an open one has both under its name (`audit-routes › Audit`), the overview's in progress card has them on a second line, a request's card has them before the label, and the subagents mode has them in its groups' headings. Beside a run's list they are plain text under the name; in a drawer narrower than 620 pixels, where the agent has the room and the list keeps its scroll position out of sight, they are a quiet link that closes the agent and so leads back to the list. What the heading or the overview's lines have no room for is whole in a tooltip. The agent's session keeps them from its start, so they do not depend on the run's record.

An agent has one name wherever it is listed, on its row, in its heading, on its request's card and in the overview: its label, the number of the send when its phase lists that label more than once, and the retry when it started over. The number comes from one place, the [runtime controller](../../apps/desktop/src/runtime-controller.ts): it numbers the agents a phase lists under one label in the order the script sent them, saved results, queued agents and commands included, and an agent's record, also that of an earlier attempt, has the number of its row. An agent whose run has no job in its conversation has the number it was started with. A secret's value in a label or a phase's title is masked in the run's rows, as it is in the agents' records.

Status lines that say nothing useful are not shown, such as a loaded-file count. A field shows its whole text; an input is as tall as its field.

**Responsiveness**

- Opening a mode does not wait visibly. The terminal's code is loaded while the window is idle and, once loaded, rendered without a suspense fallback, which React would otherwise keep up for about 300ms.

## Layout and ownership

[PanelButtons and Inspector](../../apps/workbench/src/features/Panels.tsx) provide the top bar's icon buttons (named `overview panel`, `files panel` and so on, with the count of running subagents, a workflow's agents left out, and of running background jobs on theirs) and the drawer, which has no heading of its own. Selecting the active mode, or `esc`, closes the drawer; selecting another mode opens it in the same container. Each mode ends its own toolbar with what [mode-chrome](../../apps/workbench/src/features/mode-chrome.tsx) offers: full view, and for the browser and the terminal a window of their own. The [application shell](../../apps/workbench/src/app/App.tsx) places the overview and the drawer with the rules in [workspace-layout](../../apps/workbench/src/app/workspace-layout.ts): the overview is 380 pixels, the conversation keeps 420, a mode opens at its last width (every mode at 380, the overview's width, and files, subagents and background jobs at 760 with a document open), the overview steps aside when the conversation would be squeezed and comes back with the room, the open mode gets narrower, or closes, when the person brings the overview back sooner, and has its width again once the overview is gone, put away or stepped aside again, unless they have dragged it since, and the sidebar folds for a document that needs its room. The render that draws the overview or leaves it out also decides between the goal's card and its row. [Goal](../../apps/workbench/src/features/Goal.tsx) draws both from one set of controls that the shell holds for each conversation, so an edit under way goes to the other place with its words, its caret and the keyboard. How the card, the row and their form look, and what gives way in the row, is the design library's `goal`. The share of the conversation that the message box and what stands above it may take is the library's `workbench-shell`, and the queued messages that scroll there are its `composer`; the workbench has no rules of its own for these. Full view keeps the composer and pending interactions available.

`InspectorResources` retains visited resource subtrees while switching modes. `DrawerFiles` puts the file index beside the document and hides it when appropriate for the available width. Hiding the index does not recreate the document editor. [AgentDetail](../../apps/workbench/src/features/AgentDetail.tsx) is an open agent's heading and conversation, in the subagents mode and beside a workflow's run. Closing or hiding a resource surface is a navigation action, not a request to cancel the task or process it displays. Actual resource lifetime is owned by the host and its session, not the position of a tab.

The [overview](../../apps/workbench/src/features/Overview.tsx) has these cards, projected from the active session ([model](../../apps/workbench/src/model/overview.ts)); a card with nothing in it is not drawn, except environment and context:

| Card              | Source and meaning                                                                                                                                          |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Needs your review | Operations an interrupted run left for the person to settle ([PendingOperations](../../apps/workbench/src/features/PendingOperations.tsx))                  |
| Environment       | This machine, the workspace folder and its branch                                                                                                           |
| Goal              | The goal while it is active or paused, with its buttons, and the session's loops ([model](../../apps/workbench/src/model/goal.ts)); with loops alone, the card is theirs. The runtime projects them for the conversation on screen ([goal-state](../../apps/desktop/src/goal-state.ts)); the window counts the time itself |
| Context           | The [context usage](../../apps/workbench/src/model/context-usage.ts) of the last answer, with tokens, cost, cache and the instruction files folded under it |
| In progress       | The plan's steps (five around the current one, the rest folded), the subagents at work with what Circle sent each to do (a workflow's agent with its run and phase), and unfinished tasks              |
| Outputs           | The session's recorded text-tool file changes, M, A or D                                                                                                    |
| Changes           | The repository's lines changed since the last commit, the create or update pull request button and the pull requests, read by the `pulls` service           |

Unavailable context usage is shown as unavailable. It is not a fabricated zero. The outputs card is not the repository's Git status; the two sources have different coverage. The pull request button only asks Circle to run the built-in `create-pr` skill in the conversation.

## Resource indexes and search scopes

The project and Git file trees use the shared [VirtualFileTree](../../apps/workbench/src/components/VirtualFileTree.tsx). It renders the visible window plus the active keyboard row rather than mounting the entire expanded tree. Arrow keys, page navigation, parent/child navigation and selection work against the full flattened tree. Selection, expansion, filtering and scroll restoration remain tied to their resource owner.

Both indexes use [ResizableContextIndex](../../apps/workbench/src/components/ResizableContextIndex.tsx). Dragging its separator resizes the internal index, not the whole work drawer. The same separator accepts keyboard resizing and exposes its orientation, current width and bounds to assistive technology. Width preferences are stored by owner and resource; a failed storage write does not prevent in-memory use. The preferred width is clamped to the available space. In a narrow resource surface the index becomes an internal overlay, and hiding it leaves the document/resource mounted.

The files index filters workspace file paths. It opens a document through the granted workspace and preserves the current document when the index is hidden. Global conversation search, the file filter, editor text search and the Git changed-file locator are separate searches. Local resource search does not send a message to the model.

[ChangesMode](../../apps/workbench/src/features/ChangesMode.tsx) is one list of changed files, M, A or D with their lines, for this session or for everything uncommitted, with the difference of the selected file and **open file**. It reads; the window cannot stage, commit, push or merge, and the [workspace protocol](../../apps/desktop/src/workspace-protocol.ts) refuses those requests from the renderer. The native [Git workspace service](../../apps/desktop/src/workspace/git.ts) supplies the changed files and each file's patch against the last commit; the same patch gives the [change marks](../../apps/workbench/src/model/gutter-marks.ts) beside an open file's line numbers, and the [changed files](../../apps/workbench/src/model/changed-files.ts) colour the files tree. A stale response must not replace the current selection.

Session changes remain a different view from Git changes. Session changes cover the text-tool observations recorded during the running application; Git can also report changes made by commands or another program.

## Incremental native file discovery

The native [Files.open / nextPage](../../apps/desktop/src/files.ts) path discovers metadata incrementally through [discoverWorkspace](../../apps/desktop/src/workspace-discovery.ts). A page contains at most 2,000 file records and an opaque continuation cursor while more discovery remains. Each continuation rechecks the captured workspace root identity and the active grant. A continuation is consumed once; cancellation closes its iterator. File IDs remain host-owned handles, not renderer-supplied filesystem authority.

Discovery is explicitly bounded to 100,000 files, 250,000 visited directory entries and depth 128. Credential names, application-private/build/dependency directories, symbolic links and multiply linked files are excluded. A stopped or inaccessible traversal marks the listing incomplete; the files panel shows a line only while loading, or when the listing is incomplete or failed; it shows no loaded count. Filtering searches the currently discovered records and does not imply that an incomplete repository listing is exhaustive.

These are discovery and renderer bounds. Pagination and a virtualized tree do not establish a 100,000-file live watcher or a complete large-repository performance guarantee. The document service's watcher and transaction limits remain independent.

## One document, multiple presentations

[FileViewer](../../apps/workbench/src/features/FileViewer.tsx) owns the document identity, editor buffer, revision and save/conflict state. Markdown reading renders the same retained buffer through `Markdown`; it does not fetch a separate saved copy. Source, diff and reading are presentation choices. Selecting reading neither saves a draft nor overwrites a file, and the native editor stays mounted while hidden.

Save and conflict controls keep their real meaning. An unsaved buffer is different from disk content. A changed revision is handled as a conflict rather than silently replacing the other writer's version. Workspace paths and document identities remain host-bound even when the selected project or visible panel changes.

## Controls, task states and review evidence

[workbench-unified.css](../../apps/workbench/src/styles/workbench-unified.css) supplies spacing, control height and radius tokens using the existing theme semantics. It does not replace terminal or Monaco syntax colours. Labelled controls are used for resource modes and local tabs; compact icon controls retain accessible names and focused/hovered explanations. English labels remain short and lowercase, and the desktop translations use `t()`.

Tasks are made, started and retried by Circle; the sidebar lists them under their conversation and the overview shows those in progress. A task that needs review shows [TaskReviewCard](../../apps/workbench/src/features/TaskReviewCard.tsx) at the end of its own conversation. [TaskEvidence](../../apps/workbench/src/features/TaskEvidence.tsx) only projects checks for the exact persisted task and attempt. A command failure and its exit code remain visible; a human review is labelled separately from an independent reviewer or command check. Missing checks are not synthesized from a worker's completion answer.

The [independent verifier](../../apps/desktop/src/workspace/task-verification.ts) includes bounded, redacted actual worker process evidence in its request. It retains failures and command execution results and treats the worker answer as an unverified claim. A command returning zero, a test check passing and every task acceptance criterion passing are different facts. The review card requires explicit evidence for every criterion and pins the attempt and patch hash; sending a task back requires a reason and pins the same identity. Viewing an artifact does not by itself record a passing review.

## File undo is a separate, bounded operation

The turn's **undo file changes** action uses [SafeFileUndo](../../apps/workbench/src/features/SafeFileUndo.tsx), the controller's `preview-file-undo` / `restore-turn-files` requests, and [FileRewindJournal](../../src/file_rewind.ts). It is separate from `/undo` and conversation-tree navigation.

The journal records before/after versions only for text-tool mutations attached to an actual turn in the current runtime. The user first previews the affected paths, then explicitly confirms restoration. The host checks every current revision again before restoring. External changes, an incomplete journal or an unsupported backend prevent restoration. Plan mode allows preview but refuses restoration.

The journal is in memory and bound to its runtime. It is not reconstructed from historical messages after restart. Shell commands, Git commands, external services and other unrecorded effects are not covered. This is not full historical rollback or general Bash undo. The original conversation remains intact after a file restore. The terminal uses the same journal class with its receipts in the session's database, so `/rewind` there survives a restart; the application's journal above is still the in-memory one.

## Exact external text-file grants

The settings entry (settings → file access → manage external file access) opens [ExternalFileAccessPanel](../../apps/workbench/src/features/ExternalFileAccess.tsx) for the current conversation. The user chooses read or read/write access, then selects one existing file in the native operating-system picker. A path typed by the renderer or model cannot mint authority. [NativeExternalFilePicker](../../apps/desktop/src/external-file-picker.ts) rechecks the active session after asynchronous picker and worker boundaries; a late selection is rejected or revoked.

The [runtime controller](../../apps/desktop/src/runtime-controller.ts) mints grants only through its private native capability path, binds them to the exact runtime/session owner, and dispatches authorized external reads, mutations and undo to [ExternalFileGrants](../../apps/desktop/src/workspace/external-file-grants.ts). Grants are held in memory. They are not inherited by another conversation, fork or task session, and they do not survive application restart. A subagent works in the runtime of its conversation and has them while it works (`AgentRuntime.conversationOf`). Archiving/deleting or retiring the owner removes its authority. A read grant does not allow writes; plan mode permits authorized reads but refuses writes.

The files of a skill that the conversation has, and the scratch folder of its run, need no grant: `Sandbox.isSkillFile` lets the file tools read the one, `Sandbox.isScratchFile` read and write the other, and the native backend has no part in either.

The core path is `read_file` in [tools.ts](../../src/tools.ts) and `FileMutationTools.authorize / read / snapshot / commit` in [file_mutations.ts](../../src/file_mutations.ts). Native external text reads use the same session-specific version tracker as edits. An ordinary tool approval never creates a file grant or extends its scope. Preparation and commit check authority and expected revisions; the backend rechecks exact-file identity and grant state at its own transaction boundary. Revocation denies new calls immediately and drains already dispatched filesystem work before acknowledging completion. Re-granting a file does not revive an old preview.

Scope remains exact and conservative:

- In auto mode `read_file` reads an existing regular text file without a grant (`FileAccess` `text`): `authorizeExternal` looks at the conversation's mode for each read, and `assertExternalSelectionPath` closes the same paths as to a grant. Search, media, MCP file parameters, workflow scripts and writes ask for `read` or `write` and get nothing from the mode.
- Only an existing regular text file may be granted. A parent directory, sibling file, new file, symbolic/hard link, credential file or protected application-data path is not covered.
- Native external directory and media reads are unsupported. A shell command, MCP server, editor workspace or external service does not inherit this capability.
- A patch or undo batch cannot mix workspace and external-file transaction domains. Split the work explicitly; rejection occurs before that mixed batch writes files.
- External undo still requires the current grant and the recorded revisions. Revocation, file replacement or changed revisions prevent it.

These checks do not provide a portable filesystem compare-and-swap against an unrelated process that does not participate in Circle's queue. The existing [native multi-file save limitation](../known-issues.md#desktop-application) still applies. CLI tools without the injected native backend retain their existing external-path behavior. This grant flow addresses the native Read/Edit scope mismatch recorded as G06 without claiming generic access to every external operation.

## Validation boundaries

The focused `task-evidence.test.ts` checks exact task/attempt identity, rejected worker claims and the distinction between failure, missing verification and human evidence. The `task-review-ui.mjs` fixture drives the review card and the send-back with their actual outgoing payloads in headless Chrome. This is renderer fixture evidence; it is not a native application or packaged acceptance result.

The core `external-file-mutations.test.ts` and existing `file-mutations.test.ts` passed 15 focused tests during this implementation, including real temporary-file effects, session isolation, a grant revoked during an actual scripted approval, the next model request and balanced stored tool history. Those tests use a scripted model and an injected backend; they do not establish the native picker or packaged bridge by themselves.

Other useful regression entry points include `drawer-shell.test.ts`, `workspace-layout.test.ts`, `workspace-shell-ui.mjs`, `workspace-layout-ui.mjs`, `editor-ui.mjs`, `runtime-file-rewind.test.ts`, `safe-file-undo-ui.mjs` and `task-verification.test.ts`. Their presence does not assert they passed for the current candidate. Consult the candidate's recorded CLI, workbench, native and packaged run results before making a release claim.
