Open a terminal session to a device: SSH or Telnet, like a SecureCRT console.

Usage:
- Prefer a saved `profile`: it carries the host, the user and how to sign in. See the names with terminal_sessions.
- A bare `host` (with `transport`, `port`, `user`) is for devices with no profile: a Telnet console answers its own login, so send the user name and password at its prompt. SSH sign-in comes only from a profile; passwords are the user's saved secrets, which you never see. To reach a new SSH device, ask the user to save its password as a secret, save a profile with terminal_profile_save naming that secret, and connect by it.
- The first connect to a device whose host key nobody has trusted stops and asks the user; nothing is sent until they answer.
- The result gives the new terminal's id and what the device showed first: its banner or prompt.
- Terminal tools may be used for environment onboarding, jump-host troubleshooting, and configuration checks. When a jump host has no Internet access, transfer packages from the user's computer using `scp` via `execute` (with a key file / SSH authentication and pinned host key — never put passwords or secret values in the command line), then install and verify gateway rules over SSH. Official test execution still runs exclusively through Hub verification and dispatch.
- If `terminal_connect` fails with `login failed` (authentication error), do not retry the same credentials in a loop: ask the user to update the referenced secret (via secret prompt or `/secrets <NAME>`) when a password or passphrase changed, or update the saved profile via `terminal_profile_save` when the host/IP, port, username, or secret name changed.
