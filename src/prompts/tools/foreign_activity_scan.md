Run a strictly read-only scan for foreign processes, user sessions, locks, or active gateways on an existing jump host or environment.

Usage:

- Refuses mutating commands and never touches another user's or system's processes or locks.
- If foreign activity is detected, disclose every finding verbatim (with secrets redacted) and wait for explicit user confirmation; passing `confirmed: true` always prompts the user first.
