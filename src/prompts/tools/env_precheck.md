Run Circle's read-only pre-compile or pre-dispatch environment precheck across the jump host, devices, result channel, and residual state.

Usage:

- Strictly read-only: never clears device configuration or mutates hosts.
- Collects all blocking and warning items across devices at once without failing fast, redacting secret values while checking credential references and host key trust.
- When residual items are detected, present the full list across all devices first and wait for explicit user confirmation before calling `env_residual_cleanup`.
