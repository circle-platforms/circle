---
nav_order: 19
---

# Keyboard and mouse

Press `?` in an empty input box, or run `/hotkeys`, to see the shortcuts in the terminal. That list leaves out a few keys, so this page is the complete one.

## Input box

| Key                                                 | Action                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enter`                                             | Send. While Circle works, the model reads the message after its current step, without stopping. On an empty box while a steering message waits: send through the last steering message now. A foreground shell can keep running in the background. See [Steer a running turn](usage.md#steer-a-running-turn).                     |
| `ctrl+enter`                                        | Send through the draft, or through the last queued message when the box is empty. For an earlier row or a terminal that cannot distinguish this key, open `/queue`.                                                                                                                                                               |
| `ctrl+q`                                            | Queue the message as a follow-up: it is sent when the running turn ends, as a new turn. When Circle is idle it is sent at once. `/goal` and `/loop` run at once, as with `enter`.                                                                                                                                                 |
| `alt+↑`                                             | Take back the messages the model has not read yet, steering and follow-ups. They return to the input box, ahead of what you were typing. Also works where option+↑ arrives as `esc` and `↑` (Terminal.app's "Use Option as Meta key", iTerm2's Esc+).                                                                             |
| `ctrl+v`, `alt+v`                                   | Paste the picture on the clipboard, or image files copied in the file manager, as `[Image #N]`. See [Images and screenshots](usage.md#images-and-screenshots). `alt+v` is for terminals that keep `ctrl+v` for their own paste, such as Windows Terminal.                                                                         |
| `shift+enter`, `ctrl+j`                             | Insert a line break.                                                                                                                                                                                                                                                                                                              |
| `\` then `enter`                                    | Also a line break, for terminals that send `shift+enter` as `enter`.                                                                                                                                                                                                                                                              |
| `ctrl+g`                                            | Edit the draft in `$VISUAL` or `$EDITOR`, the same as `/editor`.                                                                                                                                                                                                                                                                  |
| `esc`                                               | While Circle works: stop the turn. Messages it had not read yet are sent next, one turn each. An active [goal](usage.md#goals) pauses, also between its turns; there a draft is cleared first. With a draft: press `esc` again to clear it (`ctrl+y` puts that draft back). One press leaves the draft.                           |
| `esc` `esc`                                         | Twice quickly with an empty input box: open the session tree, the same as `/tree`. The `double_escape` setting can make it open `/fork` instead, or nothing. With a draft, the second press clears the draft instead.                                                                                                             |
| `ctrl+c`                                            | While Circle works: stop the turn. An active [goal](usage.md#goals) pauses, as with `esc`, and a press that paused one does not count toward leaving. With text in the box: clear it (it stays in the history). With an empty box: press twice within 1.5 seconds to exit; a second press right after stopping a turn also exits. |
| `ctrl+d`                                            | With an empty box: exit at once. With text: delete the character after the cursor.                                                                                                                                                                                                                                                |
| `ctrl+z`                                            | Suspend Circle and go back to the shell. `fg` brings it back as it was. Not on Windows.                                                                                                                                                                                                                                           |
| `ctrl+b`                                            | Move the command being waited on to the [background](background-jobs.md): the model's, a subagent's, or your own `!command`. It goes on as a job. In tmux, `ctrl+b` is tmux's prefix: press it twice, or give the action another key (`job.background`, below).                                                                   |
| `←` `→`                                             | Move the cursor.                                                                                                                                                                                                                                                                                                                  |
| `alt+←` `alt+→`, `ctrl+←` `ctrl+→`, `alt+b` `alt+f` | Move by word. On macOS, option+arrow sends `alt+b` and `alt+f`.                                                                                                                                                                                                                                                                   |
| `ctrl+w`, `alt+backspace`                           | Delete the word before the cursor.                                                                                                                                                                                                                                                                                                |
| `alt+d`, `alt+delete`                               | Delete the word after the cursor.                                                                                                                                                                                                                                                                                                 |
| `ctrl+k`                                            | Delete to the end of the draft.                                                                                                                                                                                                                                                                                                   |
| `ctrl+y`                                            | Put back what the last of these deleted.                                                                                                                                                                                                                                                                                          |
| `home` or `ctrl+a`, `end` or `ctrl+e`               | Go to the start or end of the draft. With an empty input box, `home` and `end` scroll the conversation instead.                                                                                                                                                                                                                   |
| `backspace`, `delete`                               | Delete.                                                                                                                                                                                                                                                                                                                           |
| `ctrl+u`                                            | Delete back to the start of the current line. `ctrl+y` puts that text back.                                                                                                                                                                                                                                                       |
| `↑` `↓`                                             | Walk through earlier messages. With an empty input box and no more history, they scroll the conversation by 3 rows. While messages wait for the model, `↑` in an empty box takes back the last one instead.                                                                                                                       |
| `tab`                                               | Take the marked entry of the completion list, or, with the list closed, complete a `/command` name or the `@path` before the cursor.                                                                                                                                                                                              |
| `?`                                                 | With an empty input box: show the shortcuts.                                                                                                                                                                                                                                                                                      |
| `ctrl+r`                                            | Search earlier messages. See [Search](#search).                                                                                                                                                                                                                                                                                   |
| `alt+k`                                             | Enter a secret that a task is waiting for. See [Secret entry](#secret-entry). `ctrl+s` is not used: many terminals treat it as XOFF and freeze.                                                                                                                                                                                   |
| `ctrl+l`                                            | Redraw the screen.                                                                                                                                                                                                                                                                                                                |
| `alt+l`                                             | Choose a model, the same as `/models`.                                                                                                                                                                                                                                                                                            |
| `alt+s`                                             | Choose a session, including while a turn or approval is waiting.                                                                                                                                                                                                                                                                  |
| `alt+c`                                             | Copy the last answer, the same as `/copy`.                                                                                                                                                                                                                                                                                        |
| `ctrl+f`                                            | Find text in the conversation. See [Find](#find).                                                                                                                                                                                                                                                                                 |
| `alt+m`                                             | Switch to the next model for this session. See [Choose a model](models.md#switch-models).                                                                                                                                                                                                                                         |
| `ctrl+p`, `ctrl+n`                                  | Earlier or next prompt, the same as `↑` and `↓`.                                                                                                                                                                                                                                                                                  |
| `shift+tab`                                         | Switch to the next session mode: manual, accept edits, read-only, auto. See [Modes](usage.md#modes).                                                                                                                                                                                                                              |
| `alt+t`                                             | Switch to the next thinking depth for this session.                                                                                                                                                                                                                                                                               |
| `alt+p`                                             | Focus the plan. `↑` / `↓` scroll its steps; `esc` returns to the input without stopping the turn. Clicking the plan also focuses it. Cards and lists keep their own keys.                                                                                                                                                         |

The input box grows with what you type: a line break starts a new row and a long line wraps at a space. It grows to 30% of the screen's height (at least five rows), then scrolls to keep the cursor in view. In a draft of several rows, `↑` and `↓` move between the rows; on the first row `↑` goes to earlier messages, and once you are going through them, `↑` and `↓` keep doing that.

**Pasting.** A short paste goes in as it is, line breaks included. A paste of more than 800 characters or more than two line breaks becomes a placeholder such as `[Pasted text #1 +9 lines]`. The model gets the pasted text in place of the placeholder; the conversation on screen keeps the placeholder.

**Queue a follow-up.** `ctrl+q` queues a message for after the current turn. `alt+enter` does the same in the few terminals that send it as its own key; most send it as `shift+enter`, so it inserts a line break instead.

## Reading

| Key                  | Action                                                      |
| -------------------- | ----------------------------------------------------------- |
| `ctrl+o`             | Expand or collapse tool output.                             |
| `ctrl+t`             | Expand or collapse the model's thinking.                    |
| `pageup`, `pagedown` | Scroll the conversation by half a screen (empty input box). |
| `home`, `end`        | Jump to the top or bottom (empty input box).                |

## Cards

A card asks you to approve a tool call, answer the model's questions, give a secret, or answer setup and the trust question. Printable keys other than the ones below are ignored while a card is showing, so a key you were typing cannot answer for you.

An approval:

| Key                                                        | Action                                                                                                                                        |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `1`-`9`                                                    | Choose that option.                                                                                                                           |
| `y`                                                        | The first option, `Allow once`. Not shown on screen.                                                                                          |
| `a`                                                        | The first "for this session" option (this command, or this kind of call), when offered. Not shown on screen.                                  |
| `n`, `esc`                                                 | Reject.                                                                                                                                       |
| `↑` `↓` `←` `→`, `tab`, `ctrl+p` `ctrl+n`, `k` `j` `h` `l` | Move between options.                                                                                                                         |
| `enter`                                                    | Confirm the marked option.                                                                                                                    |
| `pageup`, `pagedown`                                       | Scroll the conversation behind the card.                                                                                                      |
| `ctrl+c`                                                   | Stop the turn. It does not answer a background subagent's card (its title starts with the job, such as `j3 general-purpose`): the card stays. |

In the row `Reject and explain`, type the reason and press `enter`; an empty reason is a plain rejection. The empty row says so. `esc` returns to the options and keeps what you typed. A `/command` runs, and the approval stays.

Questions from the model:

| Key                         | Action                                                                                                                  |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `1`-`9`                     | Choose that answer and go on to the next question; when several are allowed, tick it instead.                           |
| `↑` `↓`, `ctrl+p` `ctrl+n`  | Move between answers.                                                                                                   |
| `space`                     | Tick or untick an answer, when several are allowed.                                                                     |
| `o`                         | Type your own answer, when the question allows one. `enter` sends it, `esc` goes back.                                  |
| `←` `→`, `shift+tab`, `tab` | Move between several questions.                                                                                         |
| `enter`                     | Choose the marked answer; on the last question, send them all.                                                          |
| `ctrl+o`, `ctrl+t`          | Show or fold a long question.                                                                                           |
| `esc`                       | Cancel the questions. When you had already chosen or typed something, the first press warns you and the second cancels. |

Setup, at the first start and with `circle --init`:

| Key                           | Action                                                                                                            |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| typing, `backspace`, `ctrl+u` | The URL or the key (shown as dots), in the input row. A paste goes there too.                                     |
| `enter`                       | Go on. With nothing typed, keep the saved URL or key, as the input row says (`enter keeps …`).                    |
| `↑` `↓`, `1` `2`, `enter`     | Choose the kind of API, when the endpoint could not tell.                                                         |
| typing, `↑` `↓`, `enter`      | In the model list: search it, move, and take the marked model, or `use "…"` for an id the endpoint does not list. |
| `esc`, `ctrl+c`, `ctrl+d`     | Leave setup without saving. Circle exits.                                                                         |

Other cards, such as the trust question or `stop j3` on a job's page: `↑` `↓` move, a digit or `enter` chooses, `y` takes the first option and `n` the last, and `esc` or `ctrl+c` take the last (`quit`, `keep running`, `cancel`).

## Completion list

Typing `/` at the start of the input box, or `@` at the start of a word, lists what it can become above the box, six entries at a time.

| Key     | Action                                                                  |
| ------- | ----------------------------------------------------------------------- |
| `↑` `↓` | Move. The list wraps around.                                            |
| `tab`   | Take the marked entry.                                                  |
| `enter` | Take the marked entry. For a command, also run it.                      |
| `esc`   | Close the list and keep the text. It opens again when the text changes. |

Any other key goes to the input box and narrows the list.

## Lists

`/models`, `/effort`, `/resume`, `/tree`, `/fork`, `/jobs`, `/settings`, `/login` and `/approvals` open a list above the input box.

| Key                        | Action                                                                        |
| -------------------------- | ----------------------------------------------------------------------------- |
| typing                     | Search. Every word you type must appear in the row.                           |
| `backspace`                | Delete a character of the search.                                             |
| `ctrl+u`                   | Clear the search.                                                             |
| `↑` `↓`, `ctrl+p` `ctrl+n` | Move. The list wraps around.                                                  |
| `pageup`, `pagedown`       | Move by as many rows as the list shows. These stop at the first and last row. |
| `enter`                    | Choose the marked row.                                                        |
| `esc`                      | Clear the search, or close the list.                                          |

A paste goes where typing goes, into the search or the line the list asks for, never into the input box.

`ctrl+c` is not the list's: it does what it does in the input box, and the list stays open. `ctrl+d` exits from an empty input box unless the list uses it.

When a list needs a line of text or a yes or no, such as a new name in `/resume` or `Stop j3 npm test?` in `/jobs`, it asks on the line under its title, in place of the search. Type the text (`backspace`, `ctrl+u` and a paste work) and press `enter`, or press `enter` to confirm. `esc` or `ctrl+c` cancel and change nothing; the list stays open.

Some lists add keys, shown under their title: `alt+d` in `/models`, `/effort` and the default-mode list also saves the choice as the default; `tab` in `/models` adds the model to the ones `alt+m` goes through or takes it out; `tab`, `ctrl+r` and `ctrl+k` in `/resume` switch folders, rename and delete (`ctrl+r` starts with the old name selected, so typing replaces it); `L` and `ctrl+u` in `/tree` label a message and show only yours; `ctrl+k` in `/jobs` stops a job or a loop or pauses the goal (after asking), or removes a job that has ended. `/resume` searches titles and message text. A search that matches nothing says `No matches`. The every-folder list names each session's folder, and the hint line says whether `tab` returns to this folder. The marked row starts with `>`.

`/approvals` has no search. `↑` `↓`, `k` `j` and `tab` move, a digit picks its row at once, `enter` picks the marked one and `esc` closes it. Other keys, and a paste, go to the input box. `ctrl+c` closes the list and then does what it does in the input box.

## Search

`ctrl+r` opens a search over your earlier messages, newest first, starting with what is in the input box. The line under the input box shows what you typed.

| Key                 | Action                                    |
| ------------------- | ----------------------------------------- |
| typing, `backspace` | Change what is searched for.              |
| `ctrl+r`            | Next match.                               |
| `enter`             | Send the match.                           |
| `esc`, `ctrl+c`     | Leave, and put back what you were typing. |

Any other key leaves the search with the match in the box and does what it normally does.

## Find

`ctrl+f` looks for text in the conversation, or in a subagent's record when one is open. The line under the input box shows what you typed and `2/5` for the match you are at; the row with the match is shown in reverse video and scrolled a third of the way down the view. Case and runs of spaces are ignored. It starts at the first match from the top.

| Key                       | Action                                     |
| ------------------------- | ------------------------------------------ |
| typing, `backspace`       | Change what is looked for.                 |
| `enter`, `↓`              | Next match.                                |
| `shift+enter`, `↑`        | Match before.                              |
| `esc`, `ctrl+f`, `ctrl+c` | Close. The view goes back to where it was. |

## Secret entry

When a task asks for a secret, a card names the variable and the file it goes to. Choose `enter secret`, and a second card takes the value: masked, `enter` to submit, `esc` or `ctrl+c` to cancel. An empty value is refused. `alt+k` in the input box opens the oldest secret a task is waiting for. Nothing happens when none is waiting.

## Subagents

While subagents run, `↓` in an empty input box selects the strip below the footer. Background jobs are listed under the subagents in the same strip, but are not selected there: `/jobs` opens them.

| Key      | Action                               |
| -------- | ------------------------------------ |
| `↑` `↓`  | Move between subagents.              |
| `enter`  | Open the selected subagent's record. |
| `esc`    | Leave the strip.                     |
| A letter | Leave the strip and start typing.    |

In a subagent's record: `esc` or `backspace` go back, `←` `→` move to the previous or next subagent, and `pageup` `pagedown` `home` `end` scroll. Back means the strip when you opened the record from it with `enter`, and the conversation when you opened it with the mouse. The band at its top has `main`, `prev` and `next` to click; `main` always goes back to the conversation. Typing a letter leaves the record and starts a message.

A record keeps these keys while a card waits under it: `esc` leaves the record instead of answering the card, and any other key only leaves the record, so nothing you press on the page answers the card. Answer the card once you are back. `ctrl+c` still stops the turn.

On a job's page (from `/jobs`): `esc` goes back to the list, `ctrl+k` stops the job (after a card asks) or removes one that has ended, and the mouse wheel scrolls. Other keys do nothing there, except `ctrl+c` and `ctrl+z`.

On a workflow run's page (from `/workflows`, or a click on the run's row in the strip): `↑` `↓` choose a phase, `enter` opens its agents with the record of the first, and there `↑` `↓` or `←` `→` step through the agents and `pageup` `pagedown` `home` `end` scroll the record. `tab` changes which agents are listed (all, those running or waiting, those failed or stopped). Typing searches the phase's agents; `esc` clears the search, then goes back to the phases, then to the conversation, and `backspace` does the same once the search is empty. `ctrl+k` stops the agent in focus, or with the phases in view the whole run, after a card asks. `ctrl+o` and `ctrl+t` fold and unfold as anywhere, and so do `ctrl+c`, `ctrl+z` and `ctrl+l`. See [Watch a run](workflows.md#watch-a-run).

## Device terminals

A device terminal's page (from `/terminals`, or one the model hands you) has two states.

While you are only looking at it: `enter` or `a` attaches and hands the keys to the device, `pageup` `pagedown` `home` `end` scroll its screen, `esc` leaves the page, `ctrl+d` cuts the console after a card asks, and the mouse wheel scrolls. `ctrl+c` and `ctrl+z` work there as anywhere.

While you are attached, every key goes to the device — `enter`, `esc`, its arrows, its `ctrl+c` — and only **`ctrl+]`** gives the keys back to Circle; the page stays open. A paste reaches the device too. While you hold the console the model's actions on it wait. When a card other than the handoff's own needs you, the page lets go of the keys and closes until you answer. See [Device terminals](tools.md#device-terminals).

## Mouse

Click the user message at the top of the conversation to jump to its full text. The top line then offers the preceding user message. Click again to keep going back.

| Action                                                                                                                                          | Effect                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wheel                                                                                                                                           | Scroll the conversation by 3 rows, never past its first or last row. Over the plan box, scroll the plan. Over the subagent strip, when it has more subagents than it shows, scroll the strip. On a workflow run's page, scroll the list or the record the pointer is over. |
| Point at a subagent's row in the strip, a workflow's row there, a button on a page's band, or a row of a workflow run's page that a click opens | It lights up.                                                                                                                                                                                                                                                              |
| Drag                                                                                                                                            | Select text and copy it when you let go.                                                                                                                                                                                                                                   |
| Drag to the top or bottom edge                                                                                                                  | Scroll while selecting.                                                                                                                                                                                                                                                    |
| Double-click                                                                                                                                    | Select a word.                                                                                                                                                                                                                                                             |
| Triple-click                                                                                                                                    | Select a line.                                                                                                                                                                                                                                                             |
| Click an `Agent(…)` row                                                                                                                         | Open that subagent's record; with several subagents, a list to choose from.                                                                                                                                                                                                |
| Click a subagent's row in the strip                                                                                                             | Open that subagent's record.                                                                                                                                                                                                                                               |
| Click a workflow's row in the strip                                                                                                             | Open that run's page.                                                                                                                                                                                                                                                      |
| Click a phase, an agent or a word on the band of a workflow run's page                                                                          | Choose the phase, open the agent's record, or do what the word says.                                                                                                                                                                                                       |
| `ctrl+c` with a selection                                                                                                                       | Copy it again.                                                                                                                                                                                                                                                             |
| `esc` with a selection                                                                                                                          | Clear the selection.                                                                                                                                                                                                                                                       |

A selection is copied with the OSC 52 escape sequence, which some terminals ask permission for or ignore. Outside `ssh`, Circle also hands it to the system's clipboard tool (`pbcopy`; `wl-copy`, `xclip` or `xsel`; `clip` on Windows), and inside tmux to tmux's buffer.

## Your own keys

`keybindings.json` in the data folder gives Circle's actions other keys, as pi's file does. It maps an action to a key or to a list of keys:

```json
{ "model.select": "ctrl+k", "find": ["ctrl+f", "f3"] }
```

A key named there does that action everywhere, in a card or a list too, and no longer does what it did before. The action's own key keeps working unless the file gives it to another action, so a binding cannot leave you without a way to stop a turn or close a list. Circle reads the file at start and on `/reload`, and names any action it does not know.

| Action             | Default key                    |
| ------------------ | ------------------------------ |
| `interrupt`        | `escape`                       |
| `clear`            | `ctrl+c`                       |
| `exit`             | `ctrl+d`                       |
| `suspend`          | `ctrl+z`                       |
| `model.select`     | `alt+l`                        |
| `session.select`   | `alt+s`                        |
| `model.cycle`      | `alt+m`                        |
| `mode.cycle`       | `shift+tab`                    |
| `thinking.cycle`   | `alt+t`                        |
| `plan.focus`       | `alt+p`                        |
| `thinking.toggle`  | `ctrl+t`                       |
| `tools.expand`     | `ctrl+o`                       |
| `editor.external`  | `ctrl+g`                       |
| `message.copy`     | `alt+c`                        |
| `message.dequeue`  | `alt+up`                       |
| `message.followup` | `ctrl+q`                       |
| `image.paste`      | `ctrl+v`                       |
| `find`             | `ctrl+f`                       |
| `history.search`   | `ctrl+r`                       |
| `secret.enter`     | `alt+k`                        |
| `newline`          | `ctrl+j`                       |
| `job.background`   | `ctrl+b`                       |
| `sidebar.toggle`   | desktop `ctrl+b` (⌘B on macOS) |

Key names are written as on this page: `ctrl+k`, `alt+up`, `shift+tab`, `f1` to `f12`. `/hotkeys` lists the default keys.

The desktop application uses its own defaults for a few actions: `ctrl+b` shows or hides the sidebar, `alt+b` backgrounds a job, `ctrl+alt+s` enters a secret, `alt+c` copies the last answer, `ctrl+shift+m` opens the model list and `alt+m` cycles models. `esc` there does one thing at a press: it closes what is open, or clears the draft while no turn runs, or stops the turn, or pauses an active goal (including while it waits for background jobs). Search is `ctrl+k` from anywhere except a terminal, where on Windows and Linux the key is the shell's. On macOS the desktop keeps ⌘ and Control apart: the terminal's `ctrl` keys are the Control key there, as in the terminal, while the sidebar, find, the model list and search take ⌘ (⌘B, ⌘F, ⇧⌘M, ⌘K), and every other ⌘ key is the system's, such as ⌘C to copy and ⌘V to paste. Text fields keep their own editing keys; see [Keys and text fields](desktop.md#keys-and-text-fields). `ctrl+r` (`history.search`) opens that same search; it is the terminal's history-search key and is kept on the desktop on purpose. The keys in the table above are the terminal's, except `sidebar.toggle`, which is desktop only. The desktop browser has Chrome's keys while it or its page has the keyboard; they are listed under [Using the browser](desktop.md#using-the-browser) and cannot be changed.

The desktop application records these keys for you instead: settings → shortcuts lists every action, and [the page there](desktop.md#keyboard) keeps its own copy of what you record. It does not read or write `keybindings.json`.

## Which key wins

When several places could take a key, the first of these does: an attached device terminal, a subagent's record, a card, a list, find, search, a selection, the subagent strip, a job's page, `alt+k`, `ctrl+d` on an empty box, the completion list, the other global keys, then the input box. A card passes on the control keys it does not use, which is why `ctrl+c` still stops a turn while a card is up and plain letters do not.
