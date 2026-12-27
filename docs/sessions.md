---
nav_order: 8
---

# Sessions and context

A session is one conversation: its messages, tool calls and results. Circle keeps every session in `circle.sqlite` in the data folder, saved after every message, so the model's memory of a conversation survives a crash and a restart. The same file lists each folder's sessions with their titles, so they can be reopened.

This page also lists what the current version does not do. Read [What does not carry over](#what-does-not-carry-over) before you rely on it.

## Start, name and switch

| Command | What it does |
|---|---|
| `/new` (`/clear`) | Start a new session. What you type from then on is for the new one, also while it still opens. The old one stays in the folder's list once it has a message. A session with no messages yet is kept only in this terminal, and it is written when the first message is sent. |
| `/resume` (`/sessions`) | Pick a session from a list. See [Pick a session](#pick-a-session). |
| `/resume <n or id>` | Open a session by its place in that list or by the end of its id. |
| `/continue` | Switch back to the previous session. With none remembered and this session still empty, open the latest saved session in this folder. |
| `/cd <path>` | Move this session to another folder. See [Move to another folder](#move-to-another-folder). |
| `/name <title>` | Give the session a title. `/rename` does the same. Until you do, Circle uses a short title from the first message (a leading "please" is dropped, `@file` mentions are left out, and a long line is cut without splitting a number such as `1500`). A model may replace that title once the message is three units or more, counted together: each Chinese character is one unit and each other word is one, so `what is TCP`, `解释 React hooks`, and `什么是 Rust` are sent. Two units or fewer stay as typed, and so does a greeting or acknowledgement such as `hi`, `hi there`, `thanks`, or `你好`. The title request asks for a short answer and uses the lowest listed depth on an always-thinking model. On a Messages endpoint that allows disabling thinking it requests that instead. It wraps the message in `<conversation>` tags, asks for the title in the user's language, and uses only the answer text; reasoning is never the title. A Chinese sentence is counted by characters, so a prompt without spaces is still sent. A reply that answers the person, asks a question, is more than one sentence, or runs past 6 English words, 12 CJK characters, or 60 characters is discarded and the short title stays. A reply that is only digits, or that cuts a longer number from the message (`150` from `1500`), is discarded too. A prompt that is too short to title keeps that short title and says nothing; the skip is logged only when debugging. After every other rejection or failure, also when no answer came within ten seconds, the short title stays and Circle asks once more after the next turn. Nothing of it is said in the conversation: the reason is logged, by the terminal with [`CIRCLE_DEBUG`](environment-variables.md) set and by the desktop application in `logs/runtime.log`. The title is a natural topic, such as `尾递归解释` or `罗马帝国简介`, with no parentheses. A reply that only changes capitalization or punctuation, such as `What is TCP` for `what is TCP`, is asked once more for a noun phrase such as `TCP overview`. If that reply is the same kind of copy, the short title stays. It uses `请求` or `request` only when a plain title would read as if a rejected or unfinished action were already done, as in `hello.txt creation request`. A stopped turn is still titled. Opening a session replaces a stored title that is reasoning text (`The user wants me to generate a title…`, `The user is asking…`) or a bare number such as `150` with the short title from the first message. Opening one that already has an assistant reply asks again when the stored title is still that short title, a prefix or cut of the first message (including a cut that lands inside a word, a cut that matches only after case and punctuation are folded and a leading please is dropped, or the shown line when the stored prompt is longer), several of your messages stuck together (including a first message glued on, such as `hi` stored as `hiFib demo`), or a title that reads as done such as `Creating hello.txt with hi`. At startup the three recent rows are asked in the background, one at a time, when they already have a reply and the name is not locked. A title set with `/name` is left as it is, including when it looks like one of those. |
| `/session` | Show the session's id and title, its folder and model, where it is kept, how many messages and tool calls it holds, and the tokens this run has used. |

Session ids look like `circle-3f9a1c2e`. `circle --session-id <id>` opens or starts a session with an id you choose, `--name` gives it a title from the start, and `--no-session` keeps a conversation in memory only. See [CLI](cli.md#arguments-and-options).

## Pick a session

`/resume` and `circle -r` open a list of this folder's sessions, by the time of the last message, with how long ago that message was. Opening a session or repairing its title does not move it. Renaming a session does not move it either. A session that was never sent a message, or whose only turn failed before any reply, is not listed. Rows that share a title show the start of the first reply (`hi · hello there`), or the short id when that reply is shared too (`hi · 3f9a1c2e`); a search hit keeps the same line. The time lines up in one column, counting a CJK character as two columns. Type to narrow the list: the search matches titles and the text of your messages and the model's replies, and a match that is not the title is quoted beside the row. When nothing matches, the list says `No matches`. When the folder has no sessions, it says so. The list opens on the newest sessions. The marked row starts with `>`, on the session that is open. When that session sits further down than the window, the list says how many are above it, on the line directly above the rows. The `Resumed <id> · <title>` line uses the title after a repair, including when the repair finishes after the line was drawn.

| Key | What it does |
|---|---|
| `enter` | Open the session. |
| `tab` | Switch between this folder's sessions and every folder's. The hint under the title changes with the switch, and every folder's rows name the folder. |
| `ctrl+r` | Rename the session. The old name is selected, so typing replaces it. |
| `ctrl+k` | Delete the session and its messages after confirmation, stopping its turn and tasks first. |
| `esc` | Clear the search, or close the list. |

A session from another folder is not moved. Picking one copies it into a new session in this folder, and the original stays where it was.

## Concurrent conversations

In the full-screen terminal, `/new`, `/resume` and `/continue` switch the view while other conversations keep running. A [goal](usage.md#goals) does not go on unseen: it pauses when you leave its conversation, and `/new` removes it together with the [loops](scheduled-tasks.md#loops-in-an-open-conversation) of that conversation. `alt+s` opens the session list even while an approval card is waiting. The list marks running conversations and requests waiting for you. Switching back restores the draft, attachments, scroll position and pending card. Interrupt stops the selected conversation; leaving Circle stops every conversation and job owned by that terminal.

Changing the connection or signing out waits for every session and background task in that terminal to finish. A completed connection change refreshes the clients of all its open conversations; signing out prevents their next request. Work already running in other terminals keeps its existing client; their next turn, model change or manual compaction requires reconnecting when the saved endpoint or credentials changed.

Several Circle terminals can use the same data folder and workspace with different conversations. One conversation has one executable owner. Another terminal that continues it (`circle -c`, `/continue`, `/resume`) opens that conversation view only: it shows the saved history and cannot continue, change or delete it. The screen says to close it in the original terminal, or to copy it with `circle --fork <id>`. That terminal keeps watching the lock. When the other one releases it, this one becomes writable and says `this session is writable again`. The desktop's window does the same within seconds, and shows the conversation's goal again. Print mode (`circle -c -p`) does not open that screen: it exits with the same explanation. Enter, including on an empty line, and picking the session again check at once. Switching away during a turn keeps that session's lock until the turn and its queue finish, then releases it. The session on screen keeps its own lock. Ownership uses heartbeat locks; after an abrupt process death, allow up to 30 seconds before resuming. A lock that looks old because the computer slept is left to its owner: it is cleared only when the process that took it has ended, or, where that cannot be told, when nobody has renewed it for another seven seconds. A conversation that another Circle takes over all the same says so: its turn and its background jobs stop here, it becomes view only, and what you type stays in the box. When the other one leaves, it is opened again here, and a goal that was at work goes on. A start that finds the database locked waits, and the screen says so; if it is still locked, the exit says another Circle is using the data folder. A normal exit releases ownership after cleanup.

Deleting a running conversation requires confirmation to stop its turn, subagents and tasks. History is deleted only after cleanup succeeds; a failed cleanup keeps it for retry. Deleting the selected conversation chooses another available conversation in the same folder or creates an empty one. Deleting a background conversation leaves the current view alone. Actual files in the workspace remain shared, and deleting a conversation does not revert or delete them. What Circle kept of it in the data folder is removed with it: the [output of its commands](background-jobs.md), its very long tool results, the messages that summaries replaced, its pictures and screenshots, and the folders of its [workflow runs](workflows.md#a-runs-files); in the desktop application also the [logs of its terminals and its tasks](desktop.md#what-a-terminal-leaves). A picture is removed from the data folder only: the file you attached stays where it was. What it shares with a copy made with `/fork` or `/clone` goes with the last of them. A file that another conversation names stays, and so do exports and shared copies: see [Known issues](known-issues.md#sessions).

## Reopen a session after a restart

When you leave the full-screen interface, Circle prints the command that reopens the session, for example `To resume this session: circle --session circle-3f9a1c2e` (with the folder when you started Circle somewhere else), unless nothing was said in it.

```bash
circle -c                      # the most recent session in this folder
circle -r                      # pick one from the list
circle --session 3f9a1c2e      # a session by its id, or the end of it
circle --fork 3f9a1c2e         # a copy of it, as a new session here
circle -p -c "and now the tests"   # go on with it in print mode
```

A reopened session is drawn again from its saved messages: your messages, the answers, thinking and tool calls, folded as they were, and `ctrl+o` and `ctrl+t` work on them. A thought line keeps the seconds it took. A rejection that did not think does not add `∴ Thought 0.0s`. Tools are never run again. A turn cut off while the assistant was still writing, or that ended on your message with no reply, is marked `✖ Interrupted` when the session is opened again, and Circle then goes on with it, as [below](#a-turn-that-was-cut-off-or-stopped) says. A tool call that was cut off before its result was saved (Circle was killed, or the terminal closed) gets the result `Interrupted before a tool result was saved`, so the model knows it did not finish. Sessions from `circle -p`, line mode and RPC mode are in the list too, so `circle -c` can pick up a scripted run in the full-screen interface.

### A turn that was cut off or stopped

**Cut off.** When Circle ended while a request or a tool was running, the session is marked `✖ Interrupted` when it is opened again, and Circle then goes on with the turn by itself: with `circle -c`, `circle --session <id>`, `/resume` and `/continue` in the terminal, and when the desktop application starts or you select the session there, in a folder you have trusted. The terminal says `Continuing interrupted turn`. The model gets the conversation as it was saved: a tool call whose result was saved is not run again, and neither is one that was cut off before its result was saved, which has the result `Interrupted before a tool result was saved`. A session that another Circle holds waits until it is writable again. Circle does this once for each place a conversation was cut off. It does not do it in print, line or RPC mode, after a stop with `esc` (which is not a cut), or for `circle -c "<message>"`, where your message goes first; no setting turns it off, and `esc` stops it as it stops any turn.

**Stopped for the model.** When a request fails for a used-up quota, a rejected key or a rate limit that outlasts the retries (see [When a request fails](models.md#when-a-request-fails)), Circle keeps the request that has no answer. Changing the model or the key sends it again to the new model, without running the saved tool calls again or sending your message twice: `/models` (a model chosen from the list, or `/models <id>`), `/login` once it is done and `/reload` in the terminal, which says `Resuming paused turn`; the model picker, the connection form, signing in with ChatGPT and a reload in the desktop application, for the conversation that is open, and **resume conversation** on its [failure line](desktop.md#when-the-runtime-is-slow), which asks the same model again, for a quota that is topped up or a limit that has reset; `set_model` in [RPC mode](rpc.md). Reopening the session with `circle -c` or `--session` tries it too. Nothing else starts it: not a timer, and not a new message of yours, which makes the pause stale since the request is no longer the end of the conversation.

**The network.** A turn that ended on a network failure (a refused or dropped connection, a name that does not resolve, TLS, a timeout) is not a pause for a model change. It is continued once when you reopen the session with `circle -c` or `--session`, or when the desktop application starts, and not with `/resume` or `/continue` or when you select it there. In the desktop application **resume conversation** on its failure line goes on with it too. A timeout is any the retries did not get past: no connection, no answer, a stream that went quiet, or a 408, 504 or 524 from the endpoint.

A turn that a [loop](scheduled-tasks.md#loops-in-an-open-conversation) started is in none of these cases taken up again by itself, and neither is one of a [goal](usage.md#goals), also when it had read a message of yours: the goal is paused, and `/goal resume` goes on with it. The desktop application goes on with a goal by itself in one case, after it [started its stopped runtime again](desktop.md#when-the-runtime-stops).

A failed turn does not go on either when the last try had already written part of an answer or its thinking. That part stays in the conversation as an interrupted reply, and your next message goes on from it.

The terminal starts none of these while any session is working or a background job runs.

## Move to another folder

`/cd <path>` moves the conversation you are in to another folder, for example after a project was renamed or when the work turns out to belong elsewhere. The path can be relative, start with `~`, be in quotes or be dragged into the terminal; a list offers the folders under what you typed, and `tab` takes one.

- The history, mode, model, thinking depth and plan come along. The session is listed under the new folder from then on, and no copy stays behind. Files and uncommitted changes stay where they are.
- The new folder's settings, hooks, MCP servers, skills, subagents and instruction files apply at once, and those of the old folder no longer do. The model is told that it moved.
- A folder you have not trusted is asked about first, with what it holds. Staying changes nothing.
- The session has to be at rest: no turn, background job, active goal, loop or queued message. A paused goal comes along. What you allowed for this session is asked again.

In the desktop application, **move to folder…** is in the session's ⋯ menu and in the conversation's title menu, and `/cd` opens the same dialog. The folder is always chosen in the system's dialog; a path typed after `/cd` there is not used.

Other sessions of the old folder stay in its list; move each one that should come along.

## When the folder is gone

A conversation outlives its folder. When the workspace folder is deleted, renamed, replaced by a file or closed to you while the conversation is open, the conversation goes on:

- The transcript says `workspace folder is gone`, and the model is told once. Both are told again when the folder is back.
- Commands are not run, and reading or searching the folder is an error that names it, not an empty result.
- Writing a file inside a deleted folder makes the folder again, with nothing in it but that file, and the answer says so.
- Hooks still run, from [another folder](hooks.md#what-a-hook-receives).
- A [loop](scheduled-tasks.md#loops-in-an-open-conversation) stops and a goal pauses at their next turn, with the reason.

When a folder is back under the same path, the conversation works in it again, without a question and without a restart. Trust goes by the path, so another folder made there is worked in too. A path that now leads to a different folder, through a link, is not followed by the desktop application.

The desktop application shows a banner over the message box for as long as the folder is gone. Its other commands, such as settings, secrets and signing out, do not depend on the folder, and the conversation can still be read, renamed, archived and deleted. **choose folder…** in the banner [moves the conversation](#move-to-another-folder) to where the project is now. A conversation whose [worktree](desktop.md#another-checkout-of-the-project) was deleted goes back to its project's own folder and says so.

## Undo and redo

`/undo` removes your last message and Circle's reply from the screen and puts the screen back as it was. `/redo` brings them back. You can undo up to 40 turns.

`/undo` only changes what the screen shows. **The model still remembers the turn**, and files it changed stay changed. Use it to tidy the view.

## Rewind a turn's files

`/undo` tidies the view. `/rewind` changes the files back: it lists the turns whose text-tool changes Circle recorded, newest first, each labelled with the message that opened it and how many files it touched. `enter` on a turn asks, by name, which files it would put back; `esc` at that question answers nothing and leaves the list as it was.

Only `write_file`, `edit_file` and `apply_patch` are recorded, the last 40 turns of them, in the session's own database. So the list is still there after a restart, and a session another terminal runs is read-only here.

| What happened | What `/rewind` does |
|---|---|
| a file changed after that turn — by you, by a later turn, or by another program | says `<file> changed since that turn · nothing rewound` and touches nothing |
| a turn that touched a binary, or a file over 2 MB | does not offer the turn at all, and keeps nothing for it: half a turn is not a rewind |
| `read-only` mode, or a session another terminal holds | refuses; leave the plan first |

What is outside the journal stays as it is: commands from `execute`, the `delete` tool, an MCP server or another program, and a background subagent that reports after its turn ended. Rewinding changes files only. The model still remembers the turn, so use `/tree` to go back for the model.

## Branches

You can go back to an earlier point of a session and continue from there. Nothing is lost: the earlier continuation stays in the session as another branch, and you can go back to it.

`/tree`, or `esc` twice on an empty input box, lists every message of the session, all branches, oldest first. `/tree <words>` opens the list searching for those words. Going back stops a running turn first.

| Key | What it does |
|---|---|
| `enter` | Go back to that message. |
| `L` | Give the message a label, shown as `[label]`. An empty label removes it. |
| `ctrl+u` | Show only your messages. |
| type | Search. |

Going back to one of Circle's answers shows the conversation up to that answer. Going back to one of your messages shows the conversation before it and puts the message back in the input box, so you can change it and send it again. Your next message starts a new branch from that point, and the model sees only the history up to it.

Circle remembers the point you went back to. Reopen the session after a restart and it is still there; send a message and the branch continues from it.

A point where a turn stopped on an approval card cannot be gone back to. Choose the message before it.

`/fork` and `/clone` make a new session instead:

- `/fork` lists your messages. Pick one and a new session starts with everything before it; the message is put back in the input box. `/fork <words>` opens the list searching for those words.
- `/clone` starts a new session with the current branch, up to the point you went back to if you did.

A fork or clone takes the branch with what Circle knows about it: an earlier compaction, the plan and the subagents' records. It starts with a copy of plan mode's plan, which it then changes on its own. It has no [goal](usage.md#goals); the goal of the original stays with it: paused in the terminal, and at work as before in the desktop application. The original session stays in `/resume`. `esc` twice opens `/fork` instead of `/tree`, or nothing, when you set `double_escape` in [settings](settings.md#keys).

Before sending a complete tool-call batch to the model, Circle places its mode changes, hook notices and background-job notices after all matching tool results. The stored history keeps their original order. Missing or duplicate results and ordinary user input are left as stored; Circle does not invent results to repair an incomplete batch.

A result of a call that failed is marked as an error on Anthropic Messages, whose results have a field for it. Chat Completions and the Responses API have none: there the text of such a result starts with the line `Failed (exit code 1)`, or `Failed` where there is no exit code. The line is made for each request, the same every time; the stored result and the screen do not have it.

## Compaction

Long conversations are summarized when the estimated next request reaches 85% of the model's context window, or sooner when its input, output reservation and safety margin would not fit (see [Models](models.md#cost-and-context-in-the-footer)). One message then stands in the request for the earlier part of the conversation. It holds, in this order:

- **Your messages so far, word for word**, without the commands you ran yourself. They take a tenth of the window at most, and never more than 20,000 tokens. When they come to more, the last one and the first one go before the others, and of these the latest. None takes more than half of what is left while others wait; one that is given in part gives its start and its end, and a line says how many are left out. In a request with little room they leave most of it to the summary. Of a text file you named with `@` they give the path, not the text it had then. Pictures and PDFs are named, but those that came with the last prompt of the turn under way are shown again while there is room for them. A `/goal` or `/loop` prompt counts while its turn runs. Where they do not have the text of the [goal](usage.md#goals) that a turn of it works toward, whole and as it is now, the model is told it again after the summary.
- **The summary** of all of it.
- **Where the originals are.** They are saved under `projects/<folder>-<id>/conversation_history/`, and the model can read them at `/conversation_history/`. Stored messages are never rewritten.
- **That the work goes on**, when the summary was made in the middle of a turn: from where it stopped, without starting over.

The most recent messages follow it as they are, as many as fit in a tenth of the window. While a turn runs, its last calls stay with their results however long these are, since the model has not read them yet, and so do the prompts that nothing has answered yet. When they leave no room for a whole summary, the calls and results go into it first, then everything but a prompt at the very end. Circle cuts only between balanced tool rounds.

When the next request reaches 80% of the point where Circle would summarize, the model is told once, in a reminder the conversation does not show: about how many tokens the request carries, the model's window, and where summarizing starts. It is asked to keep what it still needs (open steps, decisions, file paths) in the todo list or a file, or to call `compact_conversation` at a good stopping point; a subagent, which has no `compact_conversation`, is asked to state it beside its next tool call, since a message without one ends its work. After a summary the new context is told again when it fills up, and it starts from the instruction and memory files as they are then: a compaction is one of the points where a conversation reads them again. A tool call below the reminder threshold leaves the context intact. You can run `/compact` between turns at any usage level.

What the summary keeps in words, some things come back whole. Right after a summary the conversation is given, in a message of Circle's own after it that the conversation does not show:

- **The skills it loaded**, the last load of each: each up to 5,000 tokens, the start of a longer one with a word that it goes on, and those loaded last first until they come to 25,000 tokens together.
- **The files it read or changed last**, up to five, the most recently changed first, as they are on disk now: a file of more than 5,000 tokens by its path alone, with a word to read it before changing it. Only files of the workspace that a call of the conversation read or changed without being refused, and that are still there: no credential file, and in the desktop application only what its file backend gives, as `read_file` there would. They count as read, so the model can edit one without reading it again.
- **Its plan**, when the conversation has one.

They are found in the conversation's whole record, not in what the request still has, so a second summary gives back the skills and files themselves again, not the first summary's account of them; the message of an earlier summary keeps its place and says no more once a later one gives them back. A subagent, a workflow's agent among them, is given back the skills it loaded and the names of the last five files it worked on, without their text. A session written with `/export jsonl` leaves the message's text out, as it does for the instruction files given while the conversation worked. The files keep the request short of the point at which the model would be told its context fills; the skills and the plan may take it up to nine tenths of the point where it would be summarized again. What does not fit is left out: the file changed longest ago first, then the skill loaded longest ago, the plan last. When the endpoint then refuses the request as too long, what was given back is left out before anything that was said. The instruction files of the folders below the workspace and rules for certain files are not among them: they come again when the model works where they hold.

Both the terminal and desktop show compaction progress above the input. The desktop keeps one short line aligned with the input, such as `compacting 2/3`, changing to merging or recovery when needed. Manual compaction has its own progress and cancellation even though no assistant turn is running. Completion and failure records belong to their session and survive reopening it. Automatic compaction usage is included in the turn; manual compaction has its own usage, and both count toward session totals. Missing usage is marked unreported, not treated as a known zero.

A summary is first asked of the conversation itself: the request the next step would send (its system prompt, its tools and its messages, as far as every tool call in them has its result) with one instruction after it, to write the summary instead of going on, and named as the conversation is. That request starts as the last step's did, so an endpoint that caches reads the conversation from its cache instead of being sent it anew under another prompt, which for a long conversation is most of what a compaction costs and waits for. When the next step no longer fits beside a whole answer, the summary is asked with less room for its answer, at least twice the length it is asked to keep to. The request shows the conversation as the next step would see it: older tool output that was pruned or moved to a file is in it as it stands in the context, not in full, and the instruction says whether the most recent messages stay after the summary, and that your messages are given again and need no copy. The summarizer described below takes over when the conversation does not fit a request of its own even so, when the endpoint finds the request too long or refuses it as written, when the answer is no summary (a tool call, nothing, a reply cut off at the output limit, paused or stopped for repeating itself, a reply without the headings a summary is asked for, or one twice too long), and when a compaction is started without the conversation's own prompt and tools. An output limit the endpoint names in refusing the request is kept by asking the same request again within it. A refusal to answer, and a failure of the connection or the account, end the compaction as they do for the summarizer's own request. A summary written this way has seen the messages that stay, so a later compaction of the same records takes it again only when the same messages follow them. Tried against a ChatGPT plan on 2026-12-02: the summary of a conversation of 61,626 tokens read 59,904 of them from the cache, where the summarizer's own request read none of 65,294.

The summarizer receives conversation content, tool calls, complete saved tool results and source references, and of an earlier summary its text. Billing metadata and provider reasoning are left out. A request that fits uses one summary call. Longer input is split at complete conversation turns and tool-call/result rounds wherever they fit; only an oversized group or message is fragmented. Replanning a cached summary for a smaller window preserves those boundaries too. Complete parts are merged under the same request limits. Models that allow concurrent requests can summarize two independent parts at a time. Source ranges are checked and retained in SQLite; full range lists are not sent in each merge prompt. Media that the summarizer has not read is identified as such. Covering every text fragment does not guarantee a semantically lossless model summary.

An explicit context-limit error reduces the next request; an output-limit error can increase the requested output within the model's limits once before reducing the input. There are at most eight additional recovery attempts per operation, shared with transport retries. When transport retries have used them up, the compaction ends with the network's or the service's own error, so a [goal](usage.md#goals) waits and tries again as after any failure that passes. A known capacity failure is not automatically resent with identical input and settings. Complete intermediate results are reused after interruption and when compatible with a different model's budget. An explicit `/compact` permits another attempt; merely reopening a session never calls the model.

`esc` or the desktop stop control cancels the selected operation and keeps completed parts. The current context is replaced only when the final summary is complete, its next request fits below the point that would trigger another automatic compaction, and the conversation is still the one that started the operation. Where the endpoint has named a smaller limit meanwhile and the summary no longer fits beside the messages that were to stay, it is written again with fewer of them. If even the smallest tail cannot get below that point, the operation fails instead of repeatedly committing contexts that immediately need compacting again. The replacement and the successful operation record commit together. Failure, cancellation or a crash leaves the prior projection usable; a restarted worker exposes interrupted work for an explicit continuation.

`/compact [hint]` does it now, with the same row and closing line, reading `compacting` and `compacted`. The hint is added to the summarizer's instructions, for example `/compact keep the API decisions`. When everything still fits in the part that is kept, the footer says `Nothing to compact yet`. A compaction cannot start while a turn runs.

The footer shows the last applicable input receipt, for example `ctx 12.5k/1.0M (1%)`. After compaction or a model/connection change invalidates that receipt, `~` identifies the estimated replacement context. An unknown window remains `N/A`.

Circle also trims what it sends, without touching the stored conversation:

- A tool result over 80,000 characters is saved in the data folder (`large_tool_results/`), and the model gets its first 1,600 and its last 800 characters, where a command says how it ended, and a path to read the rest with `read_file`. `read_file` and `grep` themselves stop short of that and say so.
- Tool output older than the most recent quarter of what the model takes as input (its context window, or its input limit when that is smaller; 40,000 tokens at least) is shortened to its first 160 characters and a note, in one batch, once it adds up to at least half of that quarter (20,000 tokens at least) and the endpoint does not hold the conversation in its prompt cache. A batch changes the request from the first output it shortens, so an endpoint that had cached the conversation counts everything after that again at the full price, which is more than the batch saves; there compaction makes the room, and its summary reads the conversation from the cache with the output in full. The cache is taken to hold when the latest answer came from the connection and model the next request goes to, less than an hour ago, unless that connection's latest answers (four at most, two at least) each read less than half of their request from a cache, counting what they wrote to it. Old output is therefore pruned on an endpoint that caches nothing, keeps only the start of a request or does not say what it read, after an hour without a request, and after a change of model; and whatever the cache holds when a compaction made no room and the next request does not fit. A larger window prunes later and in larger batches. Answers to questions, loaded skills, results that are a whole JSON document, attachments and the latest plan are kept. Images and PDFs are left out of requests by their own rule: see [Images and screenshots](usage.md#images-and-screenshots). `CIRCLE_PRUNE_TOOL_OUTPUTS=0` stops new batches; `CIRCLE_PRUNE_PROTECT_TOKENS` sets how much stays untouched. Tried against a ChatGPT plan on 2026-12-03, with a window of 130,000 tokens, ten files of 10,700 tokens to read and their last lines to name: pruning whatever the cache held shortened six results in three batches, the model named 4 of the 10 lines, and 51% and 49% of the input was read from the cache in two runs; held back, nothing was pruned, one compaction made the room, the model named all 10, and 67% to 74% was read from the cache in five runs.

Reminders Circle adds for the model (about the plan, a loop, waiting jobs, a response stopped for repeating itself, and the [instruction files a tool call brings](configuration.md#files-read-while-circle-works)) are kept apart from your messages and are not shown in the conversation or in Markdown and HTML exports. They reach the model marked as Circle's own (`<system-reminder>`, or `[Circle system]` for a change of mode and for a skill loaded by `/skill` or given to a subagent to start with), inside the tool result they follow, or after your words when they follow a message of yours; on the Responses API they are developer messages. The notice that a background job ended is marked the same way. When nothing the model or you said stands between a tool result and the notice, as when the job ends while a turn runs, the notice reaches the model as part of that result, on every protocol: it holds what the job printed, and travels with the tools' output. Otherwise it is a message of its own: the request ends with the notice that wakes an idle conversation, and one taken together with words you sent during the turn follows your words. A reminder tag in what the job printed or reported is written as text, so it cannot end the notice.

## Export and import

| Command | What it does |
|---|---|
| `/export [path]` | Write the conversation as Markdown, as it is on screen but without what a `!!command` showed. Default: `exports/` in the data folder. A relative path is inside the workspace. |
| `/export html`, `/export <file>.html` | Write it as one web page: your messages, the answers, and thinking and tool calls folded. It follows the browser's light or dark setting, and shows images. |
| `/export jsonl`, `/export <file>.jsonl` | Write the whole session for `/import`: every branch, the point you are at, labels, compactions, costs and the subagents' records. A checksum at its end detects a changed file. Not while a turn or a background subagent runs. |
| `/import <file>.jsonl` | Start a new session from a JSONL export. The model remembers it exactly, and `/tree`, `/fork` and `ctrl+o` work on it. Nothing runs: no model call, tool or job. A [result of an MCP server kept in a file](mcp.md#long-calls-and-large-results) is not in the export: the model can read that file only in the same workspace and data folder, while the first session or a copy of it is there. |
| `/import <file>` | Any other text file starts a new session with its text on screen; the first 8,000 characters are given to the model as earlier context. |
| `/share` | Write the same Markdown copy under `shares/` in the data folder and copy its path. Nothing is uploaded. |
| `/unshare` | Delete that copy. |

`circle --export <id> [file]` writes a saved session without opening it: HTML by default, as `<id>.html` in the current folder, or a JSONL bundle when the file name ends in `.jsonl`.

## Prompt history

Your messages are saved in `history` in the data folder (last 1,000). `↑` and `↓` walk through them and `ctrl+r` searches. `CIRCLE_HISTORY_PATH` keeps it somewhere else.

## Subagent records

While subagents run, a strip below the footer lists them. Press `↓` in an empty prompt to select one, `enter` to open its record, `←` `→` to switch between subagents and `esc` to go back. Clicking a subagent's row in the conversation opens its saved record, also after a restart. A record only shows what the subagent did; it does not start it again.

## What does not carry over

These are limits of the current version:

- **Going back does not undo file changes.** `/tree` and `/fork` change the conversation, not your files; [`/rewind`](#rewind-a-turns-files) is the command that changes files back.
- **`/undo` and `/redo` do not change the model's memory or your files.** Use `/tree` to go back for the model.
- **The `/undo` history is kept in memory only.** The tree is read from the saved messages, so it survives a restart; `/undo` does not. `/rewind` reads its journal from the session's database, so it does.
- **`/rewind` covers the text tools only.** `write_file`, `edit_file` and `apply_patch` are recorded; what `execute`, `delete`, an MCP server or another program changed is not, and neither is a subagent that writes after its turn ended. See [Rewind a turn's files](#rewind-a-turns-files).
- **A session closed while a card was waiting** reopens without the card. Send a message to go on.
- **`auto` mode is not saved** with the session. See [Security](security.md#auto-mode).
- **Device consoles end with Circle.** A console is a live connection held by the terminal interface or, in the desktop application, by its window: it ends when Circle is closed, and on macOS when the window is closed, where the application goes on without it. Circle keeps for each conversation what was connected (the console's id, the device and the profile's name; never a user name, a password or a secret's name), in `terminal-consoles/` beside the saved profiles. When the conversation is opened again, `terminal_sessions` lists those consoles as closed with the reason, an action on one says how to connect to the device again, and the next console gets the next id instead of an id the conversation already knows. A console that had ended before, by your hand, the model's or the device's, is not listed. A fork or an imported copy is a conversation of its own: it has no consoles and numbers its own from `t1`. A member's bot keeps consoles only for the request that connected them, and no record.
- **Background jobs end with Circle.** A reopened session has none running; when you left normally, the conversation has a note naming the jobs that were stopped. A job of another session goes on while you switch with `/resume` or `/new`. Its completion stays with the originating session and can continue that session in the background when its queue and input permit; it does not switch the view. See [Background jobs](background-jobs.md).
