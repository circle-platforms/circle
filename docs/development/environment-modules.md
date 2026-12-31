---
parent: Development
nav_order: 2
---

# Environment modules

Circle splits environment precheck responsibilities between pack-declared checklists and local runtime modules that require direct access to the user's consoles, approvals, and local state.

## Single source of truth for the precheck checklist

The precheck checklist is declared once by the Hub / installed pack, never duplicated inside Circle:

- Pack checklists live in `<home|workspace>/.agents/skills/<pack>/precheck-checklist.json` (or `references/precheck-checklist.json` under the same pack directory), or can be supplied per call through `checklist_path` or an inline `checklist` object.
- Circle (`src/env_precheck.ts`) reads and validates that checklist with `parsePrecheckChecklist` and `loadPrecheckChecklist`, reporting unreadable files, invalid schemas, and undeclared layer names as blocking `not_read` findings (`precheck_checklist` / `precheck_layer`).
- When no pack checklist is installed or supplied, Circle runs only its three universal built-in local checks: `jumphost`, `device_env`, and `residual_config` (when devices are present).
- Domain-specific layers, item names, `read_scope`, and `auto_fix` bindings are declared strictly by the checklist (`env-precheck-contract@2`, default layer `pre_run`); Circle carries no duplicated domain checklist or legacy item names.

## Why these five modules stay in Circle

| Module                             | Responsibility                                                                                                                                                                                                             | Why it stays in Circle                                                                                                                                                                                              |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/precheck_reads.ts`            | Parses `reads` against the active checklist's `read_scope` map (`jump_host` or `device`), verifies console identity, and runs read-only commands through `readThroughConsole`.                                             | Needs direct access to Circle's conversation-owned SSH/Telnet consoles (`TerminalPort`), approval shell classifier (`classifyCommand` + `readOnlyExecution`), and device view-command guard (`classifyDeviceLine`). |
| `src/onboarding_tools.ts`          | Registers `env_precheck`, `env_residual_cleanup`, `foreign_activity_scan`, and `onboarding_checkpoint` on the runtime and wires checklist loading, console reads, residual cleanup confirmation, and checkpoint recording. | Needs Circle's tool policy hooks (`callEffect`, `personApproval`, `personConfirmation`), local `TrustedHostKeys`, saved `TerminalProfile` records, and secret storage.                                              |
| `src/onboarding_checkpoint.ts`     | Persists `onboarding-checkpoint@1` progress under `CIRCLE_HOME`, keeping unconfirmed model claims separate from Circle-verified evidence (`last_precheck`, ready terminals, device states).                                | Tracks local runtime evidence tied to interactive terminal sessions so interrupted onboarding resumes cleanly without trusting remote claims.                                                                       |
| `src/foreign_activity.ts`          | Scans processes, sessions, locks, and gateway activity over a read-only console session, distinguishes the console's own login from other activity, and discloses call-supplied ignore lists without hiding them.          | Requires live read-only access to the jump host console of the current conversation and keeps confirmation gating inside Circle's interactive card flow.                                                            |
| `src/foreign_activity_baseline.ts` | Persists the per-host foreign-activity baseline (`foreign-activity-baseline@1`) under `CIRCLE_HOME` only after user confirmation of a live scan.                                                                           | Stores local per-user confirmation state tied to Circle's console read so subsequent scans only prompt about newly appeared activity.                                                                               |
