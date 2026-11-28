Read or persist onboarding checkpoint progress (`onboarding-checkpoint@1`) keyed by `bed_endpoint` so interrupted setup resumes without repeating finished steps or reachable devices.

Usage:

- `load` and `pending_devices` are read-only; `begin_or_resume`, `complete_step`, and `record_device` update the private checkpoint under `CIRCLE_HOME`.
- Never stores secret values; redacts secrets from recorded device probe details.
- `complete_step` records a step you have done yourself. `foreign_scan` and `foreign_activity_confirmed` are not yours to write: `foreign_activity_scan` records them, after it read the environment and, where others are active, after the person approved the call that carries `confirmed: true`. Here they are refused.
