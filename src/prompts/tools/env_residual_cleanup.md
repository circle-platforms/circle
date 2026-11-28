Clear previously disclosed residual device configurations after explicit user confirmation.

Usage:

- Always requires interactive person confirmation in every mode (including auto mode).
- Only clears items disclosed in the precheck residual report and refuses if `confirmed` is not `true`.
- `terminal_session` is the console of the device the items are on: its saved profile or listed address must be the one the console sits on. `cleanup_commands` are the lines to type, one per listed item: a one-word verb, then the item exactly as it was listed. Any other line, and any line for an item that was not listed, is refused and never typed; the result names it.
- `verify_command` is a read-only line that prints what the device holds, such as its configuration. It is read before anything is typed and again afterwards, and only an item the first read showed and the second no longer shows is listed in `cleared`. Without it, or when a read is not whole, nothing is reported as cleared: `not_cleared` says for each item whether it is still there, not known, or was never typed.
