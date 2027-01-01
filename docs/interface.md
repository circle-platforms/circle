---
nav_order: 6
---

# The interface

Circle's screen has a few parts, and each kind of information always goes to the same part. Once you know the parts and the three signals (lamps, tints, and the colour of the frame), you can read any screen at a glance.

```text
 circle 1.0.0 · qwen3.8-flash · ~/code/my-project

 › add type hints to quicksort.py and write tests for it
 ∴ Thought 6.3s · read the file first  ctrl+t
 ● Read(quicksort.py)
   ⎿ Read 31 lines · ctrl+o
 ● It is a three-way partition. I'll annotate it and add tests.
 ● Edit(quicksort.py)
   ⎿ Edited /home/me/code/my-project/quicksort.py
 ● Write(tests/test_quicksort.py)
   ⎿ Wrote /home/me/code/my-project/tests/test_quicksort.py
   12s · ↑ 24.1k · ↓ 451 · $0.0145

┌─ Plan 3/8 ─────────────────────────────────────────────────────────────────┐
│ ●  2  Read existing code                                                   │
│ ●  3  Add annotations                                                      │
│    4  Write tests                                                          │
│    5  Run the tests                                                        │
│    6  Fix what fails                                                       │
└────────────────────────────────────────────────────────────────── 2–6 / 8 ─┘
╭────────────────────────────────────────────────────────────────────────────╮
│ ›                                                                          │
╰──────────────────────────────────────────────────────────────── read-only ─╯
 ↑ 36.6k · ↓ 560 · $0.0145 · cache 63.7% · ctx 12.5k/1.0M (1%)
```

## The parts

The top line of the transcript follows the user message for the part you are reading. Click it to bring the original to the top and put the preceding message on the line. For A, B and C, clicking C and then B takes you back through those two turns. A streaming reply can continue while you read earlier messages.

| Part                 | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Header**           | Version (with [the commit it was built from](cli.md#which-build-this-is)), model (with the thinking depth when it has one, such as `step-3.7-flash • high`), folder, and the git branch in brackets when the folder is in a repository, once the welcome has scrolled off the screen. While the welcome is on screen, and while setup or the trust question is asking, it is empty.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Welcome**          | The first block of the conversation. See [The welcome](#the-welcome).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Conversation**     | Everything that happened: your messages, Circle's answers, thinking, tool calls and their results, notices, and after each turn a line with its time, tokens and cost. The time leaves out what the turn spent waiting for your answer on a card. A notice stays where it came, after the message before it, and later turns go under it. A slash command that leaves a line here has itself above that line, as you typed it; one that only opens a list or confirms in the footer leaves nothing. What a command keeps off the screen is not shown with it: whatever is typed after a secret's name (`/secrets NAME=value`, or a value after a space), and the body of a proposal to memory or knowledge, stand as `…`. A line about something that is there now opens with a lamp: a server that waits for your sign-in has a row whose lamp waits, and how the sign-in ended takes the row's place, or is said after the newest message when the conversation has gone on since (see [Signing in to a server](mcp.md#signing-in-to-a-server)). Answers are drawn from their Markdown: headings, emphasis, links, code, lists, quotations and tables. It scrolls and never loses anything.                                                                                                                                                                    |
| **Lists**            | The lists that commands and keys open, such as `/models` or `/resume`, appear above the plan box and the input box. They close when you choose or press `esc`. A list that needs a line of text or a yes or no, such as a new name in `/resume`, asks on the line under its title.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Plan box**         | Circle's own unfinished plan: five steps at a time, following the current step, with the range at the bottom right (`2–6 / 8`) when there are more. Nothing is drawn behind the steps. The mouse wheel scrolls it; `alt+p` or a click focuses it, and `↑` / `↓` scroll its steps until `esc` returns to input. The focused frame uses the palette's emphasis colour. Completing the plan hides the box and leaves one notice; the runtime retains the steps. It stays above a plan-exit card even when completed, so the question has the plan right above it. `/new` starts without one; a resumed unfinished plan comes back without a new completion notice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Waiting messages** | Above the input box, while a turn runs: a compaction under way, with its progress bar (see [Compaction](sessions.md#compaction)); each message you sent that the model has not read yet, `steering: …`; and each that waits for the turn to end, `follow-up: …`. More than fit end in `+N queued · alt+up edits all`. See [Steer a running turn](usage.md#steer-a-running-turn).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Goal and loops**   | One line directly above the input box, while there is a [goal](usage.md#goals) or a [loop](scheduled-tasks.md#loops-in-an-open-conversation): `◎ goal active · 2m 14s   ↻ 2 loops active · next run 15:52`. A goal is `active`, also while it is reviewed or waits for background jobs, or `paused`. While it waits the line says for which job and when a turn looks at it: `· waits for j3 npm test and 2 more · next look 15:33`. After a request that failed it says on what, and when it is made again: `· Connection error. · tries again 15:33`. At the right end of the box's top edge stand the goal in a few words and what to press or type now: `esc pauses` where the key does that, `/goal resume`, or `/goal edit --budget N` when its budget is spent; with loops alone, `/loop lists them`. The words for a long goal come a moment later. On a narrow screen the times leave first, and the hint of an active goal; of what it waits for the number of the job and the time stay longest; that of a paused one stays, and the words are cut.                                                                                                                                                                                                                                                                                                   |
| **Input box**        | The one framed box on the screen. It is where you type, and where questions appear. Above it, while you type `/` or `@`, the completion list.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **Search line**      | Under the input box, only while you search your history (`ctrl+r`) or find text in the conversation (`ctrl+f`): what you typed and, for find, which match you are at, such as `2/5`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Footer**           | One line of numbers, once the session has sent or received something: tokens sent and received, estimated cost in US dollars, cache hit rate, how full the context is (yellow from 70%, red from 90%). A cost or context window Circle does not know reads `N/A`; see [Models](models.md#cost-and-context-in-the-footer). A stopped turn's cost ends with `~`. Cache reads `cache N/A` when the endpoint omitted cache fields, and `cache 0.0%` when it reported zero. While a turn is streaming and no usage has been reported yet, the input and the cache both read `N/A`. A short confirmation such as `Copied 120 chars` shows at its right for a second or two, then goes. It is a separate segment: the numbers give way on a `·` boundary, so a narrow row does not cut a word in half. An [extension's status line](extensions.md#the-api-object), such as `● notes · synced`, stays at its right while it holds; a confirmation covers it while it shows, and when the footer is too narrow for both the numbers and every status line, the status lines are left out. At the far right is the one general key hint, `? for shortcuts`, on a screen of 60 columns or more and where it fits beside the numbers: it is the first to give way, to the numbers, to a status line and to a confirmation. Before a session is connected there is no footer. |
| **Subagent strip**   | Below the footer, only while subagents or [background jobs](background-jobs.md) or [device terminals](tools.md#device-terminals) run: a header such as `Agents · 2 · Jobs · 1`, a row per running subagent (lamp, name, what it is doing, time and tokens), then a row per job with its lamp, id, command or agent, what it is doing, and how long it has run; a background subagent's row adds its tokens. A subagent row has no background until you select it or point at it with the mouse. Six subagents are shown at a time and the rest counted as `… +N more`; the mouse wheel over the strip scrolls through them. At most four jobs are listed; the rest are counted as `… +N more jobs`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

A few things appear briefly and are not kept: the confirmations in the footer, the completion list, and the lists of `/models`, `/effort`, `/resume`, `/tree`, `/fork`, `/jobs`, `/terminals`, `/settings`, `/login` and `/approvals`. Some views take over the whole conversation area: a subagent's record, a background job's page, and a device terminal's page (see [Device terminals](tools.md#device-terminals)).

Circle also sets the terminal window's title to `circle - <folder>`, or `circle - <session title> - <folder>` once the session has a title (the short title from the first message, a model title, or what `/name` set), and gives the old title back when it exits, in terminals that keep a title stack.

## The welcome

Every session starts with a welcome block at the top of the conversation. It is the folder's home page:

```text
    ▄▟████▙▄
  ▗██▀    ▀██▖   circle 1.0.0
  ██▘      ▝██   glm-5.3 · open.bigmodel.cn
  ██▖      ▗██   ~/code/compile-excel-skills (main)
  ▝██▄    ▄██▘
    ▀▜████▛▀

 ● instructions  AGENTS.md
 ● skills        3 in .circle/skills
 ● commands      2 in .circle/commands
 ● extensions    1 in .circle/extensions

   recent
   why does the export test fail on windows?    2h
     last: The path separator is the cause.
   add the sheet diff to compile-excel          1d
     last: Added the diff and its regression tests.
   clean up the adapters folder                 3d
     last: Removed the unused adapter.
   … +6 more · /resume
```

- **The logo** is Circle's mark, three brush strokes round a face, eight rows tall, drawn with the sextant block characters of Unicode 13 (a font without them shows boxes instead), or coarser with quadrant characters in macOS Terminal. In a low window what the folder brings moves up beside it. In a window narrower than 60 columns, or still too low for the whole block, there is text only. Beside it: the version, the model and the endpoint it runs on (`not connected yet` while setup is asking), the folder and its git branch.
- **What the folder brings**: its instruction files (`AGENTS.md`, `CLAUDE.md` and the like), skills, custom commands, extensions and project settings. Each row has a lamp: unlit before you trust the folder, yellow and blinking while Circle loads it, green once loaded. The extensions row turns red when one failed to load, with the reason under it. The instruction files of the folders above it are listed after its own, each with its folder, because a session reads them too. One that [`instructionExcludes`](settings.md#keys) leaves out is not listed. Once loaded, the row names the files the session has read. A rule that [waits for a file](configuration.md#files-read-while-circle-works), a link that waits for your answer and, with `--no-context-files`, everything but `MEMORY.md` are not among them. Nothing else of a parent folder is listed, and neither are your own instruction files, skills, commands or extensions. A folder that holds none of these shows no rows.
- **recent**: the folder's three other sessions with the latest messages, and how long ago that message was. Under each, `last:` previews the last visible message of its current branch, so sessions that open alike can be told apart; tool results and internal notes are not shown. Opening a session or repairing its title does not move a row. An empty session with no title is left out. A short title such as `hi` and an untitled session that has a message are included. When two rows share a title, each adds the start of its first reply (`hi · hello there`); if that reply is missing or also shared, the row adds the short id (`hi · 3f9a1c2e`). `/resume` uses the same line, including in search results, and lines the times up by display width. At startup those three rows are asked for a new title in the background when a reply is already stored and the name is not locked. More are folded into `… +N more · /resume`.
- **The network line**, dim, at the bottom, only where the network is not as Node.js has it: Circle goes through a proxy, trusts certificate authorities added to the default ones, gives the tools it starts a bundle, or could not read a certificate file. It says whether Circle goes through a proxy and how many certificate authorities it trusts, by where they come from. `/session` always shows the line (`network: proxy off; trust 121 authorities (default: 121)` where nothing was changed).

The welcome is not part of the conversation's record: it is not saved and not exported, and `/new` draws a fresh one. Your first message goes right under it. Once the welcome scrolls away, the header takes over the version, model and folder.

## The frame says whose turn it is

The input box changes colour and behaviour depending on who has to act.

| Frame            | Meaning                                                                                                                                                                                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Faint and still  | Idle. Type. Before a turn Circle may first read the local tools of a server: the label then says so, with the time it has taken.                                                                                                                                               |
| Rainbow, moving  | The model is working. A label on the top edge shows the busy word, elapsed time and tokens: `Brewing… · 12s · ↓ 1.9k`. While a model request is tried again it says why and which try: `Retrying… · timeout 3/10 · 4m 2s · ↓ 0`. `CIRCLE_TUI_SHIMMER=0` keeps the frame still. |
| Yellow and still | It is your turn. A card is showing and Circle is waiting for you.                                                                                                                                                                                                              |

A card that only says what Circle is doing, such as `Looking for models…` during setup, keeps a faint frame.

At the bottom-right corner a word shows the mode, but only when it is not the default: `accept edits`, `read-only` or `auto`. See [Use Circle in the terminal](usage.md#modes).

## Lamps

Every row that has a state gets one round lamp `●`.

| Lamp             | Meaning         |
| ---------------- | --------------- |
| Yellow, blinking | Running         |
| Green            | Finished        |
| Red              | Failed          |
| Cyan, steady     | Waiting for you |
| None             | Not running     |

The mark of a goal (`◎`) and of loops (`↻`) takes the colour of a lamp: yellow at work, blinking only while a turn runs for it, cyan for a goal that is paused, green for loops that wait for their next run.

Lamps appear on tool calls, subagents, background jobs, the plan and its steps, the title of a card, the folder's rows in the welcome, and the band of a subagent's page or a job's page. A plan step or a call is lit only while a turn works on it: when nothing runs, a step in progress and a call that an interrupted turn left without a result stay unlit. Cyan, the "waiting for you" lamp, is the one to look for when nothing seems to be happening: something is waiting for your answer.

## Outside the window

The full-screen interface also tells the terminal what the lamps say, so that its tab, taskbar or Dock can show it while you look at another window. With several conversations open, the most urgent counts: a card waiting for you in any of them, then this conversation's failed turn, then a turn running in any of them.

| State                | Sent to the terminal                                                                |
| -------------------- | ----------------------------------------------------------------------------------- |
| A turn runs          | `OSC 9;4;3`: progress without a number                                              |
| A card waits for you | `OSC 9;4;4`: paused. The bell rings once if the card has waited 10 seconds.         |
| The last turn failed | `OSC 9;4;2`: error, until the next turn starts. A stop with `esc` is not a failure. |
| None of these        | `OSC 9;4;0`: cleared                                                                |

Windows Terminal, Ghostty and other terminals show this progress on the tab or the taskbar; a terminal that does not know the sequence ignores it. What the bell does is the terminal's setting: Terminal.app marks the tab and the Dock icon, Windows Terminal plays a sound or flashes the taskbar, and others can show a notification. While the screen is lent out (`ctrl+z`, `/editor`) the progress is cleared, and it is cleared again when Circle leaves.

In an Otty pane (`OTTY_PANE_ID` is set) Circle reports the state to Otty as an agent instead, with `otty state:circle`: `processing`, `awaiting`, `error` or `idle`, with its process id and the conversation's id. Otty then shows its badges on the tab, notifies when Circle waits for you or is done, and keeps the Mac awake during a turn; Circle sends no progress sequence and rings no bell there. `otty` runs in the background without the variables whose names look secret, and Circle never waits for it; when it cannot be started, Circle sends the progress sequence instead. Otty ignores a report it gets before it has matched Circle's process to the pane, which happens right after Circle starts, so Circle sends its state again 3 and 10 seconds after the first report.

Line mode, print mode and RPC mode tell the terminal nothing.

## Tints

A tinted background says what kind of work a block is.

| Tint    | Kind                                                           |
| ------- | -------------------------------------------------------------- |
| Blue    | Reading: files, searches, the web, skills, the language server |
| Green   | Changing: files and commands, including Bash                   |
| Magenta | Questions the model asks you                                   |
| Cyan    | Subagents                                                      |

Thinking and the plan box are not tinted. The folded line is italic blue, the terminal's own blue, and the text behind `ctrl+t` is faint. Both sit on the terminal background, so they read on a dark theme and on a light one. Answers from the model are never tinted.

## Marks at the start of a line

| Mark       | Meaning                                                                                                                                                                                      |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `›` (blue) | You, including a `!command` you ran                                                                                                                                                          |
| `●`        | The model speaking                                                                                                                                                                           |
| `∴`        | Thinking                                                                                                                                                                                     |
| `⎿`        | The result of the row above it. Under a call that went on as a background job: `in background · j3`, `moved to background · j4`, or `left running · j5` for processes a command left running |
| `◆`        | A background job ended: ` ◆ j3 done · npm test · 12s`, green when it is done, red when it failed, dim when it was stopped. When it opens a turn, it stands where your message would          |
| `✖`        | An error (red) or a stop (dim, `Interrupted`)                                                                                                                                                |

## What is shown, and what is hidden

Circle folds what is long or rarely needed, and always says how to open it:

- Long tool output ends with `… +N lines (M chars) · ctrl+o`, and a very long line with `… +N chars · ctrl+o`.
- A folded thought ends with `ctrl+t`.
- A file read shows `Read 31 lines · ctrl+o`.
- A running subagent shows its last calls under its row, and `… +N earlier · ctrl+o` for the others. Open its record to see a summary beside each completed call. For example, a multi-line JSON result can show `status: rejected`. Plain text shows its first nonempty line.

Elsewhere, keys are named only where you entered something with keys of its own: under a list's title, on the line where a list asks for text or a yes or no, and on the search line. The footer's `? for shortcuts` lists the keys; [Keyboard and mouse](keybindings.md) has them all.

## Questions in the frame

A tool approval, a question from the model, a secret a task asks for, and the first run's setup and trust questions do not open a second box. The input box itself changes: the frame turns yellow and still, the plan box stays above it, and the box shows a title with a cyan lamp, what is being asked, and numbered options. When a subagent asks, the title starts with the subagent's name as the strip shows it, such as `general-purpose·1a2b3c4d · Bash needs your permission`. For a file change, what is being asked includes the lines it would add and remove, up to 40 of them. A short screen keeps the start and the end of a command and folds the diff first, so the end of the command stays on the card. The tool row above it, in the conversation, carries the same lamp and tint, so you can see which call is asking. A card does not appear while you are typing: it waits until you have paused for a second. When you answer, the box returns to normal and your draft is put back.

If your screen is too short for a long command, the card shows the start of it and how many lines are hidden. Reject if you cannot see enough to approve.

Setup asks one thing at a time on its card. The URL and the key are typed in the card's input row, the key as dots; when Circle was set up before, the empty row says `enter keeps …` and an empty `enter` keeps the saved one. The saved key is kept only while the URL stays on the saved endpoint's host and port; for another host the row is empty and an empty `enter` asks for the key. The model is a list of what the endpoint offers, with no numbers: type to search it, and a model it does not list gets a row of its own, `use "…"`, marked `not listed`.

## Dark and light terminals

The screen follows your terminal, and keeps following it. At start Circle asks the terminal for its foreground and background colours and for four of its palette colours, and derives every other colour from them. The tints are your terminal's own blue, green, magenta and cyan mixed into its background, and the lamps use its yellow, green, red and cyan. The same design therefore reads on a dark theme and on a light one.

When your terminal switches between a dark and a light theme while Circle is running, for example when the system changes appearance at sunset, Circle follows within a couple of seconds and shows `Theme → light` or `Theme → dark` at the right of the footer. Nothing has to be restarted. It works by asking the terminal for its colours every two seconds, and by listening when the terminal announces the change itself. The question is a few dozen bytes and changes nothing on screen.

Two things adapt to how light the background is. Secondary text (the footer, the header hint, dimmed lines) is kept at a readable contrast instead of a fixed fade. The colours of the rainbow frame and of the logo in the welcome are darkened just enough to stay visible on a light background. On a dark one they are unchanged, or lightened where one of them would not be visible.

`/themes` chooses how Circle decides:

| Command                         | Effect                                                                                                               |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `/themes`                       | Show the current setting.                                                                                            |
| `/themes auto`                  | Follow the terminal, live. This is the default.                                                                      |
| `/themes dark`, `/themes light` | Assume that background and stop asking the terminal. Colours the terminal reported are kept when they already match. |

The change applies at once and is saved in [settings](settings.md).

Use `dark` or `light` when the terminal cannot be asked. Some `ssh` and `tmux` setups do not pass the question through, and Circle then reads `COLORFGBG`, or assumes dark. A terminal that never answers is asked three times and then left alone. Choosing `light` in a dark terminal does not paint the terminal light: it only makes Circle choose colours for a light background, which will be hard to read on a dark one.

## Narrow terminals

Circle reads the size of the terminal on every redraw. While you drag the edge of the window, a long conversation that takes time to lay out keeps its rows, cut to the window, and is wrapped to the new width once the edge stands still. On a narrow screen the header drops its shortcut hint (below 60 columns, or when it does not fit), then shortens the folder path from the left, then the model name. Below 50 columns the welcome leaves out the logo. In the subagent strip the task column shrinks first, then the `tokens` word, and last the name; a job's row gives up the last line it printed first. Text you and Circle wrote wraps rather than being cut; only rows that summarise something are shortened, and never the lamp, the name or the numbers.
