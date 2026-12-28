---
nav_order: 11
---

# Configuration

Circle is configured by files: a data folder for your account-level settings and resources, and folders inside each project for things that belong to that project.

## Where Circle keeps things

The data folder is `~/.circle`. Set `CIRCLE_HOME` to use another location, and run `circle --print-home` to see which one is in use.

| Path                      | What it is                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `settings.json`           | Model, endpoint, trusted folders, your MCP servers (`mcpServers`, and `projects` for one project's). See [Settings](settings.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `credentials.json`        | Your API key. Readable only by you.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `chatgpt-accounts.json`   | Your [ChatGPT sign-in](models.md#use-your-chatgpt-plan): the account, the client OpenAI issued for Circle, and its tokens. Readable only by you.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `history`                 | Your prompt history, last 1,000 messages.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `circle.sqlite`           | Every session: its messages, branches and titles, for `/resume` and `circle -c`. See [Sessions](sessions.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `approvals.json`          | Your own [approval rules](security.md#rules-in-a-file): a tool, a pattern, and `allow` or `deny`. Readable only by you.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `migrations.json`         | Which one-time moves Circle has made in this data folder, such as renaming your approval rules for MCP tools to `mcp__<server>__<tool>` names. Circle writes it; delete an entry to have that move made again. |
| `approvals/`              | "Allow for this session" rules, one file per session.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `schedules/`              | [Scheduled tasks](scheduled-tasks.md): one folder per schedule (`schedule.json`, run logs under `runs/`, `history.jsonl`), plus the background scheduler's `daemon.json` and `daemon.log`.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `projects/<folder>-<id>/` | Per project: the messages a summary replaced (`conversation_history/`) and tool output too long for the conversation (`large_tool_results/`), both removed with the conversation, the output of commands and [background jobs](background-jobs.md) (`background_jobs/`, one folder per run of Circle, removed once that run has ended and a day has passed since it began), plan mode's plans (`session_plans/`, one per conversation, removed with it), in the desktop application what the model's commands write for it to read back (`scratch/`, one folder per run of Circle, removed as that of `background_jobs/` is), the certificates and keys that its commands generate (`keys/`, one folder per run of Circle, removed when that run ends, or as that of `background_jobs/` after a crash; see [Credential files](security.md#credential-files)), the folder of each [workflow run](workflows.md#a-runs-files) (`workflow_runs/`), and pictures: screenshots (`screenshots/`), pictures pasted in the terminal (`pasted_images/`) and pictures sent with a message for a model that does not read images (`images/`). Runs and pictures are removed with their conversation too. See [Images and screenshots](usage.md#images-and-screenshots). |
| `cache/models-dev.json`   | The copy of models.dev that context windows and prices come from. See [Models](models.md#cost-and-context-in-the-footer).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `cache/opencode-models.json` | The model lists of [OpenCode](models.md#use-your-opencode-go-plan), which say how each model is asked. `/logout` removes it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `update-check.json`       | The answer of the daily [update check](cli.md#the-reminder).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `secret_requests/`        | Requests for secrets waiting to be typed; each is removed once collected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `extension_secrets/`      | Values extensions keep with `api.secrets`, one `<extension>.secrets.json` each, readable only by you.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `extension_data/`         | A folder for each extension that asked for one (`api.dataDir`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `exports/`, `shares/`     | Output of `/export`, `/copy` (fallback) and `/share`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `skills/`                 | Your [skills](skills.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `hooks.json.migrated`     | Your hooks in the format before this one, kept after Circle moved them into `hooks` in `settings.json`. See [Hooks](hooks.md#moving-from-the-format-before).                                                                                                                                                                                                                                                                                                                                                                    |
| `commands/`, `prompts/`   | Your [custom commands](custom-commands.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `extensions/`             | Your [extensions](extensions.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `AGENTS.md` and friends   | Your personal [instruction files](#instruction-files).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `keybindings.json`        | Your own keys for Circle's actions. See [Keyboard and mouse](keybindings.md#your-own-keys).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

Circle creates most of these when it first needs them. Hook runs are appended to `hooks.log`; see [Hooks](hooks.md#the-log).

## Instruction files

Instruction files tell Circle how to work: build commands, conventions, things to avoid. Circle reads them when a conversation starts and puts them in the system prompt, in this order:

| Where                                                      | Which files                                                                                                           |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| The data folder                                            | `AGENTS.md`, `CLAUDE.md`, `MEMORY.md`, `agents.md`, `memory/AGENTS.md`                                                |
| Your home                                                  | `~/.agents/AGENTS.md`, `CLAUDE.md`, `MEMORY.md`, `agents.md` there, `~/.deepagents/AGENTS.md`, `~/.claude/CLAUDE.md`, the [rules](#rules) under `~/.claude/rules/` |
| Every folder from the top of the disk down to the workspace | `AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`, `.claude/AGENTS.md`, the [rules](#rules) under `.claude/rules/`, then `CLAUDE.local.md` |
| The workspace                                              | `MEMORY.md`, `agents.md`, `.agent/AGENTS.md`, `.circle/AGENTS.md`, `.deepagents/AGENTS.md`                            |

Your own files, in the data folder and under your home, come first and apply in every folder. Then come the project's: the instruction files of every folder above the workspace, the outermost first, and the workspace's own last. What a repository says in its `AGENTS.md` therefore holds for a session opened in one of its packages, and what is nearer to the work is read later. In each folder `CLAUDE.local.md` comes last: it is for what holds on this machine only, and you keep it out of version control yourself. Only instruction files are read from the folders above the workspace; skills, commands, settings and hooks come from the workspace alone. A session a bot host holds to one member's workspace reads no folder above it.

All of them go in, one after another; none replaces another. To leave one out, name it in `instructionExcludes` in your settings or the project's ([Settings](settings.md#keys)): a folder above the workspace that belongs to another project, or a package's file in a repository you work in elsewhere. `/reload` reads the setting and the files again. `/memory` lists the files a session read, with whose each is and its size, and `/memory open <number>` opens one in your editor. Each file goes into the prompt once: a file reached under two names (as `AGENTS.md` and `agents.md` are on macOS, or through a link) is read once, and a file that is your own is read as yours even when a folder above the workspace reaches it too. Only the first 24,000 bytes of each file go in; a note in the prompt says when the rest was left out. No more than the first megabyte of a file is read at all. You are told too, once in a conversation, as its first message is sent: which file was cut, and how much the files are together when that is more than 48,000 bytes, since every request carries them.

A comment that begins a line (`<!-- … -->`, on one line or over several) is left out before the file goes in, and does not count toward the 24,000 bytes: it is the place for notes to the people who keep the file. A comment in the middle of a line stays, and so does everything inside a fenced code block. `read_file` shows the file as it is.

A conversation reads the files with its first message, or when you open an earlier conversation, and goes by them as it read them. Changing one in the middle of a conversation, whether you do it or the model does, does not change the prompt of that conversation: the start of every request stays the same, which is what an endpoint keeps in its cache. Circle reads the files again when you start a new session, open another one (also when you come back to one that is still open, unless a turn of it is running) or switch models, when a summary takes the place of the earlier messages (see [Compaction](sessions.md#compaction)), and when you ask for it with `/reload` or `/memory refresh`. The prompt tells the model that any of those files that exist are already included, and not to call `read_file` to look for one that is not.

To have Circle write a starting `AGENTS.md` for a project, run `/init`. It reads the repository and drafts one. Add a focus after it, for example `/init testing conventions`.

`circle --no-context-files` (`-nc`) leaves out every `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md` and `CLAUDE.local.md` for one run, wherever it is. `MEMORY.md` is still read.

### Importing other files

An instruction file can bring in other files with `@path`. `See @docs/conventions.md` reads that file with the one that names it and puts it into the prompt after it, as a file of its own:

```markdown
# Rules

- git workflow @docs/git-instructions.md
- what I keep for myself @~/notes/this-project.md
```

A relative path is from the folder of the file that writes it, `@~/…` is from your home, and an absolute path is taken as it is. A path ends at the first space; a space that belongs to it is written with a backslash before it (`@Design\ Docs/api.md`). An imported file can import others, four times over at most.

What is no import: `@` inside a word (an address), a path in quotes, anything in a code span or a fenced code block (write `` `@README` `` to keep it as text), a folder, a file that is not text, and a [credential file](security.md#credential-files) whatever names it. A file that is already in the prompt is not put in a second time, so `@AGENTS.md` in a `CLAUDE.md` beside it adds nothing. Each imported file has 24,000 bytes of its own, `instructionExcludes` leaves one out, and `MEMORY.md` imports nothing.

A project's file reads from outside the project only when you agree. Outside is any place that is not in the workspace, the folder the session works in: a repository's `CLAUDE.md` that imports `@docs/git.md` reads it in a session opened at the top of the repository, and waits for your word in a session opened in one of its packages. Circle asks once, with a list of the files; it opens none of them before you answer. The answer is kept for the project in your settings (`externalInstructionImports` under the folder in `projects`), a no is not asked about again, and a yes also holds for what the project's files import later: take it back by setting the key to `false`. Without an answer the files are not read, and print, line and RPC mode do not ask: answer once in the terminal, and they read the files from then on. Your own instruction files, in the data folder and under your home, import from anywhere without a question: nobody else wrote them. A file of the project that one of them imports is still the project's, and what it imports in turn is asked about.

A link is treated as an import is. An instruction file, a rule or a `.claude` folder that is a link is followed, and read without a question while it leads to a place in the workspace. Where it leads out of it, the question names the link and where it leads. The instruction files and rules of a folder above the workspace are read by their own names; a link among them asks. A link to a credential file is never read, under whatever name. Nothing is followed to another machine, neither a link nor an import: a Windows share (`\\server\share`), a device, or a path under `/net` or `/Network` is not looked at, since looking already reaches out to the machine it names. A person who works on a share, or whose home is on one, is read on that share.

### Rules

A folder's instructions can be split into rule files: every `.md` file under its `.claude/rules/` folder, one topic to a file, to twelve folders deep and five hundred files. Circle reads them with the folder's instruction files, after `.claude/AGENTS.md` and before `CLAUDE.local.md`, in the order of their names. Your own rules, in `~/.claude/rules/`, are read after your own instruction files and before anything of a project.

A rule file may begin with YAML frontmatter between `---` lines. Circle reads one field of it, `paths`, and leaves the frontmatter out of the prompt; frontmatter that cannot be read as YAML, or that is longer than 64 KiB, is left out too, and the rule is read as one without `paths`. A rule without `paths` holds everywhere and is in the prompt from the start of a conversation. A rule with `paths` waits for a file it names: see [Files read while Circle works](#files-read-while-circle-works).

A rule file imports other files with `@path`, is cut at 24,000 bytes and is left out by `instructionExcludes`, as any instruction file is. `/memory` lists the rules a session read, and the list of what a folder brings, shown before you trust it, names every rule file in it.

A link in a rules folder is followed, to a file or to a folder of rules, so that several projects can share one set. When a link leads out of the workspace, the rules it leads to wait for the same answer as [imports from outside the project](#importing-other-files): one question lists both, a folder of rules by its link, and nothing in such a folder is looked at before you agree. After a yes, those of them without `paths` are read; a rule with `paths` that a link leads out of the workspace to is not read at all. Rules you keep in `~/.claude/rules/` need no answer.

### Files read while Circle works

Two kinds of instruction files are not in the prompt from the start. The model is given them when it works on a file they hold for:

- **The instruction files of a folder below the workspace.** When the model reads, writes, edits or patches a file, Circle reads the instruction files of the folders between the workspace and that file, the outermost first: the same names as in the table above, each folder's rules, then its `CLAUDE.local.md`, with what they import.
- **Rules with `paths`.** A rule whose frontmatter names files is read when the model works on a file one of its patterns matches:

  ```markdown
  ---
  paths:
    - "src/api/**/*.ts"
    - "lib/**/*.{ts,tsx}"
  ---

  # API rules

  - every endpoint validates its input
  ```

`paths` is a YAML list, or one line with commas between the patterns; the first thousand patterns are read, each up to 1,024 characters. A pattern is written from the folder that holds the rule's `.claude` folder; in a rule of your own, from the workspace:

| Pattern                | Matches                                           |
| ---------------------- | ------------------------------------------------- |
| `**/*.ts`              | `.ts` files anywhere under the folder             |
| `src/**/*`             | every file under the folder's `src/`              |
| `*.md`                 | `.md` files anywhere under the folder             |
| `/*.md`                | `.md` files in the folder itself, not below it    |
| `src/components/*.tsx` | `.tsx` files in `src/components/` itself          |
| `src/api`              | every file under `src/api/`                       |

`?` is one character and `[abc]` one of those. A `[` that no `]` closes makes the pattern match nothing, while the rule's other patterns still hold; write `\[` for the character itself. Braces give choices: `*.{ts,tsx}` is two patterns. A rule's whole list may come to 1,000 patterns once its braces are written out; a pattern that would take it past that is used as it is written, and its braces then match no file; after four such patterns the braces of the rest of the list are not written out either. Quote a pattern that begins with `*` (YAML reads a bare `*` as something else, and frontmatter that cannot be read leaves the rule without `paths`). Names differ by case where the system's files do: not on Windows or macOS. A file reached through a link is matched by the name it was given and by the one the link leads to.

What counts as working on a file: `read_file`, `write_file`, `edit_file` and `apply_patch`, and a command that only shows one file: `cat`, `nl`, `bat`, `batcat`, `head`, `tail`, `sed -n '3,9p'`, `grep`, `egrep`, `fgrep` or `rg` on one file, with no pipe and no redirect (not on Windows, whose shells read a command another way). A search through folders or over several files, a folder's listing, and what a script or an MCP tool reads do not count.

The files go into the conversation in a message of Circle's own after the tool's result, which no transcript shows. The system prompt does not change, so what an endpoint keeps in its cache of the conversation stays good. Each file is given once while that message is in the conversation, as it was when it was given: a change to it does not reach the conversation by itself. A file is given again, when the model next works on a file it holds for, after a summary took the place of the earlier messages, after you went back to an earlier message, and after `/reload` or `/memory refresh`, which read every file again. A subagent is given them in its own conversation, and what one subagent was given is not in another's or in yours. The rules folder of a folder below the workspace is listed once in a conversation, when the model first works there; a rule file added to it later is found when the conversation reads its files again.

Each file is cut at 24,000 bytes, with a line that tells the model to read the rest when the work needs it. One message carries 48,000 bytes of them: what does not fit is named, and the model is told to read it before it changes what it holds for.

Left out:

- a file in a folder named `node_modules`, `site-packages` or `.git` brings no instruction files of the folders below the workspace: a package's `AGENTS.md` is not the project's (rules with `paths` still hold for it). For other folders of other people's code, such as `vendor`, name them in `instructionExcludes`;
- the instruction files and rules at the top of a checkout kept under `.claude/worktrees/<name>/`, which the workspace has its own of; the folders below that top bring theirs;
- the file the model is working on itself: reading `src/api/CLAUDE.md` does not give it back as an instruction, and the next other file of that folder does;
- what `instructionExcludes` names, and everything in a run with `--no-context-files`.

An import or a link that leads out of the workspace from one of these files is not read with it. You are asked about it when the next turn starts, by the question [imports from outside the project](#importing-other-files) are asked with; after a yes the conversation is given its files again as it works, so that what waited comes.

`/memory` lists these files after the ones in the prompt, with the patterns of a rule. A session written with `/export jsonl` leaves their text out, since a `CLAUDE.local.md` and your own rules are among them; where it is imported, the conversation is given the files of that folder again as it works.

## Memory Circle writes

`MEMORY.md` is read like the files above and, unlike them, Circle can write it too: one dated line per fact, for what a session learns and the next one should not have to find out again.

```text
# Memory

- 2026-10-30 · the release branch is 9.3
```

`/memory` lists those lines, `/memory add <note>` writes one, `/memory remove <number>` takes one back. `/memory add account <note>` writes to the data folder's `MEMORY.md`, for what applies to anything you work on rather than this repository alone. The list counts the workspace's lines first and the data folder's after, and only lines Circle wrote: text you put in the same file stays yours, is not offered for removal, and is not rewritten by one. A line about the project waits for the folder to be trusted (`/trust`), the same as any other write into it; the account file needs no trust, being Circle's own folder.

Three limits, each with its reason:

| Limit                                                                       | Why                                                                                                              |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| one line per `add`, with runs of whitespace and newlines folded to one line | the note has to stay one line, so the list can show it and a removal can find it again                           |
| 240 characters at most, counting the date                                   | one fact per line; the refusal says how far over it came                                                         |
| the file is never grown past 24,000 bytes                                   | that is all the prompt reads, so a line past the end would be written and never seen · trim it, or remove a line |

Nothing is added to these files on its own: a line appears when you say so. What the model decides to keep for itself goes into [its own memory](#the-models-own-memory), which is another place. The `add` notice carries the number that takes it back, because removing a line moves the ones under it up.

`-nc` does not leave these out. `--no-context-files` is about instructions; a dated note is memory, and both `MEMORY.md` files are still read with it.

## The model's own memory

In a session with a person at it, the model keeps notes for later sessions without being asked: a correction you gave it, a preference or a decision you stated, something of the project that its files do not say. It does not note what it can read from the code or from your instruction files.

The notes are in a folder in Circle's data folder, `projects/<repository>-<id>/memory/`, one folder for a repository: every checkout of it and every folder inside it has the same one, also for a bare repository and its checkouts. Outside a repository the folder is the workspace's. It stays on this machine and is not synchronized.

```text
memory/
├── MEMORY.md             the index: one line a memory
├── build-with-make.md    one memory
└── who-decides.md        another
```

Each memory is a markdown file that begins with frontmatter: `name`, `description`, and `type`, which is `user` (who you are and how you work), `feedback` (a correction, or a way of working you confirmed, with the reason), `project` (work, decisions and dates the code does not show) or `reference` (where something outside the project is found). Circle adds `modified`, the time of the last write.

What a session reads of it:

- **The start of the index is in the prompt**: its first 200 lines or 25,000 bytes, whichever ends first, read when the conversation reads its instruction files and kept as it was then, also when you come back to the conversation from another one: what the model wrote since is in the conversation already. A new conversation, a summary and `/memory refresh` read it anew. Frontmatter, comments that begin a line, and characters that cannot be seen are left out. Circle reads up to 200,000 bytes of the file to find those entries. If more remains on disk, the prompt marks the index as partial and the model must call `read_file` before editing it.
- **A memory itself is not.** The model opens one with `read_file` when its line in the index bears on the work. It is told to check that a file, a command or a setting a memory names still exists before it relies on it.

How it is written:

- The model reaches the folder as `/auto_memory/` and writes there with `write_file` and `edit_file`. **These writes are not asked about** in any mode, and `/rewind` does not record them: they are the model's notes, not your files. Read-only (plan) mode writes none.
- Only markdown files, and only by those two tools. A delete, another kind of file and a command ask as any change outside the workspace does, and a patch that touches a memory is refused: what goes into a memory is checked where it is written whole or edited.
- A text that holds a credential is refused and not written. The result of a write tells the model the `modified` line its memory was given, so that an edit after it can match it.
- When the index nears what a session reads, the result of the write tells the model to shorten it; past that, the write still stands and the model is told that what lies beyond is lost to the next session.

A turn in which the model saved or read memories leaves one line in the conversation: `saved 2 memories`, `recalled 1 memory`. `/memory` says whether the session keeps a memory, where the folder is and how many memories it holds. They are plain files: read, change or delete them as you like.

Turning it on and off:

| What | Effect |
| --- | --- |
| `/memory auto off`, `/memory auto on` | Off writes `autoMemoryEnabled: false` to your settings; on takes that away, so that the memory is on where a person is at the session and off where nobody is, as without a setting. For every session from then on: the conversations open in the same terminal from their next message |
| `autoMemoryEnabled` in your [settings](settings.md#keys) | `false` turns it off; `true` keeps it also in a run nobody attends. In a project's `.circle/settings.json` only `false` is read: a project turns the memory off for itself, and `/memory` says so |
| `autoMemoryDirectory` in your settings | Keeps the folder elsewhere: an absolute path or one from your home. It is then one memory for every project, and the model is told to say in a memory which project it is about. A folder that is or holds your home, the data folder or the workspace, or that lies in the data folder, `~/.claude`, `~/.agents` or `~/.deepagents`, is not used: the repository's usual folder is, and `/memory` says why. A folder that cannot be reached leaves the session without a memory. A project cannot set it, since it names a place that is written without a question |
| `CIRCLE_DISABLE_AUTO_MEMORY` | `1` turns it off whatever else says, `0` on |

Without a setting, a session keeps a memory where a person is at it: in the terminal and in a conversation of the desktop application. It keeps none in print, line and RPC mode, in a desktop task, in a bot's session, and in a session that a command of another Circle session started. A subagent has none of it: the index is not in its prompt, also when it asks for the conversation's whole prompt, and its writes there ask.

Three things are called memory, and they are kept apart:

| | Who writes it | Where it is | What a session reads |
| --- | --- | --- | --- |
| `MEMORY.md` ([above](#memory-circle-writes)) | You, with `/memory add` | The workspace, and the data folder for every project | The whole file, up to 24,000 bytes |
| The model's own memory | The model, with its file tools | The data folder, a folder for a repository | The start of the index; a memory when the model opens it |
| Personal and team memory (`/memory personal`, `/memory team`) | You, or the model with `memory_write` and your confirmation each time | The data folder, synchronized to your other machines | The preferences that are enabled |

## System prompt

Circle's system prompt starts with its own instructions, then the instruction files, the environment (folder, platform, date) and anything appended. Two files change it, the way pi's do, in a project's `.circle/` folder or in the data folder:

| File               | What it does                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `SYSTEM.md`        | Replaces Circle's own instructions and guidelines. The instruction files and the environment still follow. |
| `APPEND_SYSTEM.md` | Is added at the end of the prompt.                                                                         |

The project's file wins over the data folder's. On the command line, `--system-prompt` wins over both `SYSTEM.md` files and `--append-system-prompt` over both `APPEND_SYSTEM.md` files, for that run. An empty file, or an empty `--system-prompt ""`, leaves Circle's own. See [CLI](cli.md#arguments-and-options).

Replacing the instructions also removes what they say about approvals, plans and tools, so the model may use its tools less well. Start from a copy of what you replace: Circle's own are in `src/prompts/session/` and `src/prompts/circle_guidelines.md` in its repository.

## Project folders

Inside a project, Circle looks in these folders. Circle works only in a folder you have [trusted](security.md#workspace-trust), and trusting it is what lets these apply.

| Folder                                                      | What                                                                                                          |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `.circle/skills`, `.agent/skills`, `.agents/skills`         | Skills. See [Skills](skills.md) for all locations and their order.                                            |
| `.circle/agents`, `.agents/agents`, `.claude/agents`        | [Subagents](agents.md) the model can call with `task`.                                                        |
| `.circle/commands`, `.circle/prompts`                       | Custom commands                                                                                               |
| `.circle/extensions/<name>/extension.ts` (or `.mjs`, `.js`) | Extensions                                                                                                    |
| `.circle/AGENTS.md`, `.agent/AGENTS.md`                     | Instructions                                                                                                  |
| `.circle/SYSTEM.md`, `.circle/APPEND_SYSTEM.md`             | The [system prompt](#system-prompt) for this project                                                          |
| `.circle/settings.json`                                     | [Settings for this project](settings.md#project-settings)                                                     |
| `.circle/settings.local.json`                               | [Hooks](hooks.md) for this project that are yours only (`hooks`, `disableAllHooks`). A project's shared hooks are `hooks` in `.circle/settings.json`. Both run once the folder is trusted. |
| `.circle/approvals.json`                                    | [Approval rules for this project](security.md#rules-in-a-file). A project's rule can only deny.               |
| `.mcp.json`                                                 | [MCP servers this project shares](mcp.md#the-projects-mcpjson), read once the folder is trusted; each connects in an interactive session once you approved it. |

Trusting a folder writes nothing into it. The trusted folders are listed in `settings.json` in the data folder.

## Other tools' folders

Circle reads the folders of other agents, so what you set up once works in several tools: `.claude`, `.opencode`, `.pi` and `.agents` for skills, `.opencode` and `.pi` for commands. The exact list is in [Skills](skills.md#where-skills-live) and [Custom commands](custom-commands.md#where-commands-live).

## Reload

`/reload` re-reads `settings.json` with its hooks, the project's settings, `keybindings.json` and the model credentials, reconnects MCP servers, reloads extensions, and rebuilds the model and the system prompt, which re-reads the instruction files and the skills. It does not run `SessionStart` hooks again, and it does not re-read `credential_files`. It is refused while a turn is running.
