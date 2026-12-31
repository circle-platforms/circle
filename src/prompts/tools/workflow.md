Run a workflow: a JavaScript script that starts subagents and decides itself what runs next.
Start one when the user asks for a workflow, or names a saved one; otherwise do the work
yourself, or delegate it with task. The run goes on in the background: the call returns at
once with the run id and the script's path, and the result arrives as a notice when the run
ends. Do not poll or sleep. The user approves a run before it starts, unless a rule allows it.

Give one of name (a saved workflow listed below, with args when it takes input), script (a
script written for this task) or script_path (a script file, such as an earlier run's script
after you edited it). resume_from_run_id relaunches an earlier run of this conversation: the
agent() and execute() calls made as before return that run's saved results at once; the first
call that differs, failed or did not finish, and every call after it, runs again.

A script:

    export const meta = {
      name: 'audit-routes',
      description: 'Audit route handlers for missing auth checks',
      phases: [{ title: 'Find' }, { title: 'Audit' }],
    }
    phase('Find')
    const found = await agent('List every .ts file under src/routes/.', {
      schema: { type: 'object', required: ['files'],
        properties: { files: { type: 'array', items: { type: 'string' } } } },
    })
    phase('Audit')
    const audits = await pipeline(found.files, (file) =>
      agent(`Audit ${file} for missing auth checks.`, { label: file }))
    return audits.filter(Boolean)

meta is the first statement and a plain literal: a name (letters, digits, _ and -), a
one-line description, and the phase titles the script uses. The body is plain JavaScript,
not TypeScript, with top-level await and return. What it returns is the run's result.

- agent(prompt, options) starts one subagent and resolves to its final text. With schema, a
  JSON Schema whose root is type 'object', it resolves to an object that fits it. It resolves
  to null when the agent was stopped or its model failed. Options: label, phase (its progress
  group; use it inside parallel work instead of phase()), schema, model, effort, agentType (a
  subagent type task takes; the default is a workflow agent whose final text is data), continue
  (conversation-scoped key: resumes the latest saved subagent of this conversation with the same
  key and agentType across runs, or starts one if none exists), stallMs, maxDurationMs
  (milliseconds, a whole number from 1 to 2147483647: how long the agent may take across all its
  attempts once it starts).
- execute(command, options) runs a shell command as your own execute call would run: the same
  rules and hooks decide it. It resolves to { code, output, timedOut? } once the command has
  ended (with timedOut: true when stopped by timeout), and rejects when the command was not
  allowed to run. Options: label, phase, timeout (seconds, 120 unless given, up to 2147483). It
  is for the script's own bookkeeping, such as a tool that says what to start next; work that
  needs judgment is an agent's.
- parallel(tasks) runs a list of functions at once and waits for all of them; one that throws
  gives null in its place.
- pipeline(items, stage1, stage2, ...) runs each item through the stages without waiting for
  the other items; a stage gets (previous result, item, index); one that throws gives null for
  its item. Prefer it to parallel() between stages unless a stage needs every earlier result.
- phase(title, { total }) groups the agents started after it; total, when you know it, is how
  many agents the phase will run, and the person's progress display counts against it.
- log(message), args (the args of this call, as given) and budget.spent().

Date.now(), Math.random() and new Date() without an argument throw, so that a relaunch repeats
the same calls: pass a time in through args. The script cannot read or write files or import;
its agents and execute() do that. At most 6 agents run at once (configurable). An agent whose
model sends nothing for a long time starts over, five times at most; a schema still not met
after five tries fails the call. A run asks the user nothing, though the calls of its agents and
commands can wait for approval.
