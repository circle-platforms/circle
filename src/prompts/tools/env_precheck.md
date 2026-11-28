Run Circle's read-only pre-compile or pre-dispatch environment precheck across the jump host, devices, result channel, and residual state.

Usage:

- Strictly read-only: never clears device configuration or mutates hosts.
- Collects all blocking and warning items across devices at once without failing fast, redacting secret values while checking credential references and host key trust.
- Only what Circle read counts as checked. The jump host's host key is read from Circle's own record of the keys the person trusted when he connected: a `host_key_trusted` in your call is not looked at. What your call only says (`auto_fix_checks`, `result_channel`, `serial_reset_configured`) is not a reading either: that item is listed as not known (未知) with what is missing, and the check is not ready.
- `check_residuals` reads no device by itself. Read each device through its console and give one entry per device in `residuals`, empty for a device that holds nothing; a device without an entry is listed as not known.
- When residual items are detected, present the full list across all devices first and wait for explicit user confirmation before calling `env_residual_cleanup`.
