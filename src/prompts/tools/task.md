Launch a subagent with an isolated context for a complex, multi-step task.

Choose one with the required tools from the subagents listed below. The general-purpose
agent has the main agent's tools, including registered extension tools. The built-in
explore and plan only read: explore finds things, plan researches how the code works
before a plan is written. A definition that replaces one of them does what its own
description says.

Use description and subagent_type to start a new subagent. Include the needed context,
the allowed work, and the expected result in description: a subagent does not see this
conversation or your memory. Each non-workflow subagent returns its agent_id (in
foreground results as `agent_id: ...`, and in background launches and notices as
`agent ...`). Pass `resume` with that agent_id (and your follow-up in description;
subagent_type is optional) to continue a finished, partial, stopped, or errored
subagent of this conversation with its prior context, role, and system prompt prefix.
If a subagent is still running in the background, use send_to_job instead.
It starts with the project's instruction files (explore,
plan, and a definition that sets omitInstructions start without them, so restate a rule
they must keep), and with the skills its own definition names, not those you have loaded
(unless its definition sets sessionPrompt: true, which gives it the conversation's prompt
and your loaded skills).
Its prompt lists the deny rules and guard hooks that apply to its calls, so do not
repeat those in description. Foreground calls wait for one report and pause for
approval when needed. With background: true, the call returns a
job id and output path immediately. The report arrives as a completion notice; do not
poll or sleep. Processes a subagent starts are stopped when it finishes. The report is
visible to you; summarize relevant findings for the user.

A subagent can start subagents of its own, a few layers deep: those run in the
foreground, and only its own report comes back. Only so many subagents run at once;
when a call fails with the concurrent limit, do not retry it: do the work yourself.

Use read_file, glob, or grep directly for a known file or a narrow search.
Independent tasks can be delegated in parallel with multiple task calls in one
message. Do not duplicate the delegated work while waiting for their results.
