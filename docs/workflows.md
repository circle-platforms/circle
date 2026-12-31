---
nav_order: 12.45
---

# Workflows

A workflow is a JavaScript script that starts [subagents](agents.md) and decides itself what runs next: which agents, how many, in what order, and what to do with what they return. The model writes one for your task, or runs one that you or a pack saved. Circle runs it in the background as a [background job](background-jobs.md), and the model gets one result when it ends, not every agent's report.

The script format follows Claude Code's workflows, so a script written for them runs here, as far as the parts Circle has go (see [What is not here](#what-is-not-here)).

## Ask for one

Say so in your message: "use a workflow to audit every route handler under `src/routes/`, and check each finding before you report it". The model writes the script and calls `workflow` with it. To run a saved one, name it: "run the release-audit workflow on 1.18.0". The model starts a workflow only when you ask for one or name a saved one; otherwise it works as before, by itself or with `task`.

The call returns at once. The conversation shows `⎿ in background · j3`, and the model is told the run's id and where its script is. When the run ends, its result reaches the model as a background-job notice, and starts a turn if nothing else runs, as any job's notice does.

## Approve the run

Before a run starts, the card shows the workflow's name and description, its phases, in the terminal any `commands` and `tools` its `meta` declares (`approves commands: …`, `approves tools: …`), which the run would then run without further prompts, where the script comes from (a saved file, a path, or written in the call), the `args` it is given, and the first 40 lines of the script. It offers to allow it once or to reject it. A workflow run by its name, saved or from a pack, can also be allowed for the rest of the conversation (**Allow the workflow _name_ for this session**). A script written in the call is new each time, so no yes covers the next one.

| Mode                                                    | When you are asked                                                                                                                                                                               |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `manual`, `accept-edits`                                | before every run, unless you allowed that workflow for this session                                                                                                                              |
| `auto`                                                  | never: the run starts at once                                                                                                                                                                    |
| read-only (`/plan`)                                     | before every run, in `auto` mode too, unless a rule allows it. A hook's allow alone does not start it. The run's agents work in read-only mode as well, so they read and plan and change nothing |
| print, line and RPC mode (`-p`, `--line`, `--mode rpc`) | never: nobody can answer a card, so a run starts only with an allow rule, a `PreToolUse` hook that allows it, or `--yolo`. In read-only mode only a rule starts it                               |

A rule in your `approvals.json` decides as it does for any tool:

```json
{
  "rules": [
    { "tool": "workflow", "pattern": "*", "effect": "allow" },
    { "tool": "workflow", "pattern": "release-audit", "effect": "allow" }
  ]
}
```

`*` allows every workflow; a name allows that saved workflow when it is run by name, and no script written in the call. A rule that denies `workflow` refuses it in every mode, `auto` included. A `PreToolUse` hook on `workflow` hears the call and can allow, ask or deny it; in read-only mode its allow does not start the run.

Approving a workflow that declares `commands` or `tools` in `meta` grants run-level approval for those entries across `execute()` and its subagents for that run only; `deny` rules, `ask` rules, and critical-path guards still apply, and undeclared calls ask as usual (`j3 workflow · Bash needs your permission`).

## A script

```js
export const meta = {
  name: 'audit-routes',
  description: 'Audit every route handler for missing auth checks',
  phases: [{ title: 'Find' }, { title: 'Audit' }],
};

phase('Find');
const found = await agent('List every .ts file under src/routes/.', {
  schema: {
    type: 'object',
    required: ['files'],
    properties: { files: { type: 'array', items: { type: 'string' } } },
  },
});

phase('Audit');
const audits = await pipeline(found.files, (file) =>
  agent(`Audit ${file} for missing authentication checks.`, { label: file }),
);

return audits.filter(Boolean);
```

`meta` is the first statement, and a plain literal: no variables, calls, spreads or `${…}`. It needs a `name` (letters, digits, `_` and `-`, up to 64) and a one-line `description`; `phases` lists the titles the script passes to `phase()`, each `{ title, detail, model }` or a bare string, `commands` and `tools` declare command patterns and tools covered by the run-start approval card, and `whenToUse` says when a saved workflow fits. A phase's `model` is the model of its agents that name none.

The body is plain JavaScript, not TypeScript, run as an async function: it can `await` and `return` at its top level. What it returns is the run's result: a string as it is, anything else as JSON.

| Name                                 | What it is                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agent(prompt, options)`             | Starts one subagent and resolves to its final text, or, with `schema`, to the object it returned. Resolves to `null` when you stopped the agent or its model failed for good.                                                                                                                                                                                                  |
| `execute(command, options)`          | Runs a shell command in the workspace and resolves, once it has ended, to `{ code, output, timedOut? }`: its exit code, what it printed, and `timedOut: true` when stopped by timeout. One stopped when its seconds were over has a non-zero code, `timedOut: true`, and its output ends with `Command ended: timeout`. See [Commands of the script](#commands-of-the-script). |
| `parallel(tasks)`                    | Runs a list of functions at once and resolves when all have ended, to their results in order; one that throws gives `null`. A value that is not a function is taken as it is.                                                                                                                                                                                                  |
| `pipeline(items, stage1, stage2, …)` | Runs each item through the stages without waiting for the other items. A stage gets the previous stage's result, the item and its index; one that throws gives `null` for that item and skips its later stages.                                                                                                                                                                |
| `phase(title, options)`              | The agents started after it are grouped under that title. `total` in the options says how many agents the phase will run, when the script knows: the run's bar and its `done/total` count against it, and against the agents started where a phase has started more or said nothing. A total that is not a whole number, 0 or more, throws.                                    |
| `log(message, …)`                    | A line for `/workflows` and the run's output; extra arguments are joined with spaces. `console.log` does the same.                                                                                                                                                                                                                                                             |
| `args`                               | The `args` the call gave, as data, or `undefined`. A list or an object the model wrote as JSON text is read as that list or object: some models write a tool argument that has no type as text.                                                                                                                                                                                |
| `budget`                             | `budget.spent()` is the output tokens this run's agents have used; `budget.total` is `null` and `budget.remaining()` is `Infinity`.                                                                                                                                                                                                                                            |

The options of `agent()`:

| Option          | What it does                                                                                                                                                                                                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `label`         | the name it has in `/workflows`, best what it does; without it, the start of the prompt                                                                                                                                                                                                       |
| `phase`         | the group it belongs to, whatever `phase()` last said; use it inside `parallel()` and `pipeline()`                                                                                                                                                                                            |
| `schema`        | a JSON Schema whose root is `type: 'object'`: the agent returns an object that fits it. See [Results with a schema](#results-with-a-schema)                                                                                                                                                   |
| `model`         | the model it uses, on the same endpoint                                                                                                                                                                                                                                                       |
| `effort`        | its thinking depth: `minimal`, `low`, `medium`, `high`, `xhigh` or `max`                                                                                                                                                                                                                      |
| `agentType`     | a subagent type `task` takes, such as `explore` or one of [yours](agents.md); without it, a workflow agent                                                                                                                                                                                    |
| `continue`      | a conversation-scoped key: looks up the latest saved subagent session in this conversation with the same key and `agentType` (across workflow runs), resumes it with this prompt appended, or starts a new session tagged with this key if none exists. Included in the relaunch replay hash. |
| `maxDurationMs` | total time in milliseconds from taking a slot through all attempts (a whole number from 1 to 2147483647, the longest delay a timer takes). On expiry Circle requests cancellation, waits for the agent to stop and returns `null`. Omit it for no overall limit.                              |
| `stallMs`       | how long its model may send nothing before it starts over; see [When an agent stalls](#when-an-agent-stalls)                                                                                                                                                                                  |

A run is meant to be repeatable: `Date.now()`, `Math.random()`, `Date()` and `new Date()` without an argument throw, and so does formatting the current time with `Intl`. Pass a time in through `args`. A script cannot read or write files, reach the network, `import` anything or make code from strings: its agents do that work, and `execute()` runs a command for it. A script that imports is refused before it runs, and so is one that does not parse, with the line.

### Commands of the script

`execute(command, options)` is for the script's own bookkeeping: a tool that keeps the state of a long job and says what to start next, a check of what an agent wrote. Work that needs judgment stays with agents. With it a script can run a loop that needs no model between its steps: ask the tool, start the agents it names, ask again when one ends.

A command runs as the conversation's own `execute` call would. The same rules, hooks and approval mode decide it (unless pre-approved in `meta.commands`), `%NAME%` / `${NAME}` expand from your variables and secrets while hiding secret values in outputs, and its process environment carries a run-wide W3C `TRACEPARENT` shared with the run's MCP calls (`CIRCLE_SESSION_ID` and `CIRCLE_AGENT_ID` remain unchanged). It is not shown in the conversation and its result is not kept there: the run's log records start/end, and its journal stores what it returned (`PostToolUse` rewrites do not reach the script).

The call rejects when the command did not run: a rule or a hook refused it, or you did. A command that ran and failed is a result, with its exit code. A command takes no agent's place, so it runs while every place is taken. It has 120 seconds unless `timeout` names others (up to 2147483 seconds, the Node.js 32-bit timer ceiling), and is stopped when they are over with `timedOut: true`; a job that takes longer is an agent's to start in the background, or the conversation's.

| Option    | What it does                                                                   |
| --------- | ------------------------------------------------------------------------------ |
| `label`   | the name it has in the run's log; without it, `$` and the start of the command |
| `phase`   | the group it belongs to                                                        |
| `timeout` | the seconds it may take, from 1 to 2147483                                     |

A [relaunch](#relaunch-a-run) hands back a command's saved result as it does an agent's, without running it again, as long as the command and its seconds are the same. A script whose commands change something outside the run, such as a state file, is better started anew than relaunched: the saved results are of the state as it was.

## How a run goes

Each `agent()` call starts a subagent on the path `task` takes. It is a session of its own under your conversation, your hooks hear it (`SubagentStart` and `SubagentStop`, with `agent_type` set to `workflow` or the `agentType`), its calls are decided by your rules and the conversation's mode, and commands and MCP servers are told your conversation's session with the agent's own as `CIRCLE_AGENT_ID`. A workflow agent works from a prompt that tells it its final text is data for the script: no greeting and no account of its steps. With `agentType`, the agent has that type's prompt and tools, as with `task`.

- **Order.** Agents start in the order the script calls `agent()`. At most 6 run at once; the others wait their turn. Settings → workspace → workflows in the desktop application sets the number (any positive integer), which is `workflow_agents` in [settings.json](settings.md#keys); `CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS` wins over it. A run keeps the number that it started with. A run's agents do not count toward the 20 subagents `task` may run at once.
- **Failure.** An agent whose model failed after its retries, or that you stopped, gives `null`. A call that cannot be made fails: an option it cannot take (an unknown `agentType` or `effort`, `isolation`), a schema that contradicts itself, a schema still not met, an agent that spent its model requests before it met one, an agent that stalled every time, an agent of a run that works for a [goal](usage.md#goals) whose token budget is spent (`not run: goal token budget reached`). Inside `parallel()` or `pipeline()` that is a `null` too; a call the script awaits directly ends the run with the error, unless the script catches it.
- **No questions.** A run asks you nothing in the middle: the script has no way to, and its agents have no `question` tool. Only their approval cards wait for you, and MCP `elicitation/create` or task `input_required` requests, which follow `Elicitation` hooks or the conversation's question panel when interactive (and are cancelled where no one can be asked).
- **No workflows within.** A subagent, a workflow's agents included, cannot start a workflow: it is not offered `workflow`, and `workflow()` in a script fails with a note.
- **Agents the script did not wait for** stop when it returns.

### Results with a schema

With `schema`, the agent gets a `structured_output` tool whose arguments are the schema, and is told to call it once with its result. A call that does not fit is refused before it runs, with the reason, and the agent tries again; ending without calling it counts as a try too. After 5 tries (`CIRCLE_MAX_STRUCTURED_OUTPUT_RETRIES`) the `agent()` call fails with the last reason. A restart after silence keeps the same count. An agent whose definition limits its model requests ([`maxTurns`](agents.md)) and that spends them first fails the call as well, with their number: `the agent used all 100 model requests (maxTurns) and handed back no result`, followed by the count of its tries and the last reason where it made any. So does one that works for a [goal](usage.md#goals) whose token budget is spent first. The call that fits ends the agent's turn.

A schema that cannot be met as written fails the call before any agent starts: one whose root is not `type: 'object'`, one that is not valid JSON Schema, a `required` key that `additionalProperties: false` rules out, a minimum above its maximum, or an empty `enum`.

### When an agent stalls

An agent whose model sends nothing for 10 minutes while a request is out (`CIRCLE_ASYNC_AGENT_STALL_TIMEOUT_MS`, or `stallMs` on the call) starts over from its prompt, in a new session without the stalled attempt's conversation. Tool calls, approval waits and waits between provider requests do not count. The silence window is a whole number of milliseconds from 1 through 2147483647. A stream the model layer itself gave up on (`CIRCLE_LLM_STALL_TIMEOUT`, after its retries) also starts the agent over. Files the stalled attempt changed stay changed. `/workflows` shows `(retry 1)` after its label.

An outage is no stall. While the model service limits the rate, is overloaded or cannot be reached, an agent waits for up to two hours and then goes on where it was. See [When a request fails](models.md#when-a-request-fails).

An agent starts over five times at most. When its sixth attempt ends the same way, its call fails with `agent stalled on all 6 attempts`, `agent lost its reply on all 6 attempts`, or, when the attempts ended in different ways, `agent abandoned after 6 attempts:` and the list.

### The result

When the script returns, the model's notice carries the result, up to 32 KB; a longer one is in `/workflow_runs/<run>/result.txt`, which the notice names. A run that failed ends with `failed · script error` and the reason; one you stopped ends `stopped`.

When some of the run's agents ended without a result, because they failed or were stopped, the notice says so before the result, however the run ended: how many handed back a result, how many ended without one, and that `/workflow_runs/<run>/run.json` has the state and error of each. The conversation's line for the run says it at its end: `◆ j3 done · workflow audit-routes · 2h 4m · 3 of 40 agents without a result`. When every agent handed back a result, neither says anything of it. Commands are not counted.

## Watch a run

- **Below the input box**, the run is a job row, `j3 workflow audit-routes`, with a bar, the agents done of those it will run, its phase and how the others stand: `██████░░░░░░ 5/8 · Audit · 3 running`. Point at the row and it lights up; a click opens the run's page.
- **`/workflows`** lists this conversation's runs, newest first; with one run, or `/workflows <id or name>`, it opens that run's page. The page has a band and two columns.
  - The band says where the run stands (`j3 workflow audit-routes  ██████░░░░░░ 5/8 · running · ↑1.2M · 4m 10s`) and, under it, its last `log()` line. At its right are words to click: `show all` changes which agents are listed (all, those running or waiting, those failed or stopped; `tab` does the same), `stop` stops the run after a card asks (`ctrl+k`), `main` goes back to the conversation.
  - On the left are the phases, each with a lamp and `done/total`, and the number that failed, stopped ones included; `↑` `↓` or a click chooses one. On the right are that phase's agents: those running first, then failed, waiting, stopped and done. A row has the agent's lamp, its label, its task title or the error that ended it and its time and tokens. A label that says what the step is doing, in Chinese one that begins with `正在`, keeps that word only while the step runs: `正在审核 06 号` is listed as `审核 06 号` while it waits for its turn and once it has ended. When the phase lists a label more than once, each agent with it has its number, `#1`, `#2` and so on, in the order the script sent them; one that started over after a stall is `(retry 1)`.
  - `enter`, or a click on an agent, puts the phase's agents on the left and that agent's record on the right, as a subagent's page shows it: its task, its thinking and calls in order (`ctrl+t` shows the thinking), and its result. An agent that failed has the error under its record, and one sent again has a row for each other send, which a click opens. `↑` `↓`, `←` `→` or `prev` and `next` step through the agents; `pageup` `pagedown` `home` `end` or the wheel scroll the record; `ctrl+k` stops the agent in focus after a card asks (the script gets `null`); `esc` or `phases` goes back.
  - The wheel scrolls the list or record under the pointer. A click after scrolling opens the row now under the pointer.
  - A running `execute()` keeps its label and shows a compact command next to it. Open it to see the command, time limit, process ID, output size and recent complete lines of output as they become available. Long paths, free-form arguments and standard input are omitted from the command summary. Output is masked and read only for the selected command. The live tail is not added to the conversation or the saved run.
  - What you type searches the phase's agents by label, command summary, result and error (every word must be there), and the phases then say how many each has found; `esc` clears the search before it goes back.
- **`/jobs`** and `stop_job` treat the run as any job: its output file holds the progress lines and, at the end, the result.
- **In the desktop application** the run is a job of the background jobs. Its row of the overview's card says how many of its agents are done and the phase it is in (`5/8 · Audit`), and a click on it opens the background jobs mode on the run. `/workflows` opens that mode too.
  - The run's card there has its bar, then its phases, each a folding heading on one line with `done/total`, how many failed and how many were stopped (`Audit 7/18 · 1 failed · 1 stopped`); a title too long for the line is cut short, and whole when the pointer rests on it. The phases with agents running or waiting are open. The card's stop button stops the run.
  - A phase's agents are rows as a subagent's: its dot, its name as the terminal has it (its label, with the number and the retry), what it is doing or that it waits for you (an orange dot and **needs approval**), what it returned or the error that ended it, its time and tokens, those running first, then failed, waiting, stopped and done. What an agent did before it started over has a row of its own directly over the agent's, with a grey dot and **did not finish; started again**, and opens as the others do. A [secret](security.md#secrets-by-name)'s value in a label or a title shows as `%NAME%`.
  - A click on the row of an agent that has started opens its conversation [beside the list](desktop.md#subagents), in the same mode, under a heading with the agent's name over its run and phase (`audit-routes › Audit`). A click on another row shows that agent instead, and **×** closes it.
  - **stop subagent** in that heading stops the agent alone, after a dialog asks: the others go on, the script gets `null` for it, and a request it was waiting on is withdrawn. The button is there while the agent and the run are running, and not while the whole run is being stopped.
  - Searching the agents, listing only those active or failed, the last `log()` line and a running command's output are in the terminal only ([known issues](known-issues.md#workflows)).

Stopping a run in `/workflows`, `/jobs` or with `stop_job`, or leaving Circle (`/exit`, `ctrl+d`, closing the terminal, `SIGTERM` or `SIGHUP`), terminates the script's worker at once and stops its local agents and commands. The script's `catch` and `finally` blocks do not run, and Circle does not release external resources, leases, locks or remote jobs that the workflow's commands acquired; release or settle those separately. If Circle is killed with `SIGKILL`, local commands keep running too.

## Relaunch a run

`workflow` with `resume_from_run_id` relaunches an earlier run of this conversation, with its own script (`/workflow_runs/<run>/script.js`, which you or the model may have edited) or with `script_path` or `script`. The relaunch replays the earlier run in the order things happened then:

- An agent called as it was then returns its saved result at once.
- The first agent whose call differs, because the script was edited or an earlier result differs, runs, and so does every agent started after it.
- An agent that failed then, or that you stopped on its own, runs again, and so does every agent started after it.
- An agent that was still running when the run stopped starts over; the others keep their saved results.

Results come back in the order they came in the earlier run, so agents started side by side that ended in another order than they started are all handed back when nothing changed. A call counts as the same when its prompt, `schema`, `model`, `effort`, `agentType` and, where it gives one, `maxDurationMs` are; a new `label` or `phase` does not make it differ.

A relaunch is refused while the run is still running or its agents are still stopping, and fails with `nothing to resume` for a run this conversation does not have or one that saved no results. A run's files stay in the project's data folder, so a conversation you reopen later can relaunch its runs. A run that was going when Circle was killed is listed as `stopped` then, with every agent that had ended as it ended, and is relaunched as a stopped one is.

## Saved workflows

A saved workflow is a `.js` file with its `meta` at the top, in one of these folders:

| Folder                                                                        | Runs as                           |
| ----------------------------------------------------------------------------- | --------------------------------- |
| `<workspace>/.circle/workflows/`                                              | its `meta.name`, for this project |
| `workflows/` in the [data folder](configuration.md#where-circle-keeps-things) | its `meta.name`, in every project |
| `workflows/` in an installed pack                                             | `<pack>:<meta.name>`              |

A project's workflow replaces one of yours with the same name. A file whose `meta` cannot be read is not offered. The model sees each saved workflow's name, description and `whenToUse` in the `workflow` tool's description, read when the session starts and when it reloads (`/reload`); the folders are read again whenever a workflow is run by name, so one saved since can be run at once. To save a run's script, copy `/workflow_runs/<run>/script.js` into one of these folders, or ask the model to.

## A run's files

Each run has a folder in the project's data folder, `projects/<folder>-<id>/workflow_runs/<run>/`, which the model reads as `/workflow_runs/<run>/`:

| File            | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `script.js`     | the script as the run started it                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `journal.jsonl` | a line when the script calls an agent and one when it has ended, with what it returned: what a relaunch replays. `ts` is when the line was written, in UTC. An agent that waited for a place began after its first line; `run.json` says when                                                                                                                                                                                                                                                       |
| `run.json`      | the run as `/workflows` shows it after Circle restarts: its state, its times in milliseconds since 1970, and the same of each agent, with what it returned (the start) or the error that ended it. It is written when the run starts, whenever an agent has ended (a command's end goes in with the next agent's) and when the run ends. As long as `status` is `running` and there is no `ended`, the run had not ended when the file was written: it goes on, or Circle was killed before its end |
| `result.txt`    | the result, once the run has returned one                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

A run's folder is removed with the conversation, or with the last copy of it that was told of the run. Until then it stays, however old: delete old ones by hand.

## How far the script is kept apart

The script runs in a worker thread of its own, inside a `node:vm` context made without any of Node's objects: no `require`, `process`, `fs`, timers or network, and code generation from strings is off. Values pass between the script and Circle as JSON text, so the script holds nothing of Circle's. The worker has its own heap, of at most 256 MB, and a stretch of script that runs for 5 seconds without waiting for an agent ends the run, as does running out of memory; neither stops Circle.

This keeps a script from doing anything but orchestrate by accident or by mistake. It is not a security boundary: Node says of `node:vm` that it is not a security mechanism, and a flaw in Node or V8 could let a script out of its context into the worker, which has Node's APIs. Treat a workflow script as code you run: read a saved or a pack's workflow before you allow it, as you would a pack's scripts. What a run changes, it changes through its agents and its commands, and their calls ask as any call does.

## What is not here

- **Refusing calls outside a declaration** ([#558](https://github.com/circle-platforms/circle/issues/558)'s second request) is not built: scripts decide control flow themselves, and main-conversation calls are not checked against a workflow.
- **Omitted features:** `workflow()` cannot nest inside a script, `isolation: 'worktree'` is rejected, `/workflows` cannot pause/restart individual running agents or save scripts, and there is no `ultracode` setting, bundled deep-research workflow, `/<name>` command for saved workflows, or setting that disables workflows. See [Known issues](known-issues.md#workflows).
