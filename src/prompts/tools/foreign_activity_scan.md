Run a strictly read-only scan for foreign processes, user sessions, locks, or active gateways on an existing jump host or environment.

Usage:

- Give `terminal_session`: the console of this conversation that is connected to the environment (open it with `terminal_connect` first); when `endpoint` is a plain address (`host` or `host:port`) the console must sit on it. The scan reads its process and login listings through that console and tells the whole answer, not the last lines of the screen.
- Without a console that answers, nothing is looked at: the result says `looked: false` and why, never says that nothing runs there, and does not let onboarding go on. What you pass in `observed` is shown as your own claim and never counts as a read.
- Refuses mutating commands and never touches another user's or system's processes or locks.
- Everything the scan read is told, and counts. `ignore_users` and `ignore_processes` leave nothing out: what they name is listed, marked as asked to leave out, and still waits for the person. Only what the console itself shows to be the conversation's own is not counted: the login it made, which the scan asks it for (`who am i`), and the scan's own `ps`.
- If foreign activity is detected, disclose every finding verbatim (with secrets redacted) and wait for explicit user confirmation; passing `confirmed: true` always prompts the user first.
- Only this scan records the `foreign_scan` step and the person's agreement in the onboarding checkpoint: after a read that found nobody else, or one that found others and a call with `confirmed: true` he approved.
