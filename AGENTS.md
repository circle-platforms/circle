# Instructions for coding agents

Circle is a terminal coding agent written in TypeScript and run on Node.js 24. This file is for agents working on its source. Read [CONTRIBUTING.md](CONTRIBUTING.md) for the human version.

## Commands

```bash
npm ci                                   # once; the compiler and tools are local
npm run check                            # type check, the whole suite and the build, about three minutes, no network
npx tsx --test tests/x.test.ts           # one file
npm run format                           # prettier; CI runs npm run format:check
npm run dev -- --version
CIRCLE_HOME=$(mktemp -d) npm run dev -- <folder>    # run with a scratch data folder
```

Never run Circle, a test or a trial against the real `~/.circle`. Use a scratch `CIRCLE_HOME`.

Never run `install.sh`, `install.ps1` or `src/install_manager.ts` by hand on a real machine: without a prefix they install into the default location under `HOME` and add a line to the shell's startup file. The tests and `npm run release:smoke` give them a home and PATH of their own.

## Where things are

`src/` is the program. `src/tui/` and `src/ink/` are the interface, `src/knowledge/` is local knowledge storage and personal sync (`docs/development/local-knowledge.md`), `src/middleware/` and `src/model_guard.ts` are the reliability layers, `src/approvals.ts` is the safety policy. `docs/development/architecture.md` has the full map.

## Rules for the interface

Read `docs/development/tui-contract.md` before you change anything on screen. Where the code differs from it, the contract is the target unless the user decided otherwise.

- Take colours only from `palette()` in `src/ink/theme.ts`. Do not write a hex value, a truecolor code or a raw colour SGR string anywhere else. `tests/render-colors.test.ts` fails if you do.
- When you join a background with a foreground, use `sgrJoin`.
- Interface words are English, short, lowercase. Never translate content. The desktop application also shows them in Simplified Chinese, by the owner's decision (2026-10-12): write its words as `t('…')` and add the Chinese, as [docs/development/desktop-i18n.md](docs/development/desktop-i18n.md) says. The terminal stays English whatever the system language, by the owner's decision (2026-10-21). Text that a channel adapter sends to members on an external platform is not interface text: it is written in that platform's language (the WeCom adapter under `apps/wecom` writes Simplified Chinese) and does not go through `t()`, by the owner's decision (2026-11-24).
- Check a change on a dark and on a light palette. The `auto` theme follows the terminal while Circle runs (`src/ink/theme_watch.ts`), so nothing may cache a colour past a repaint.
- Do not add key hints except where something is folded.

## Rules for tests

- Two kinds of tests stay: replays of recorded sessions, and story tests. Write another one only for a fault that has been shown to happen, on the module or the data that had it. A change of what a screen looks like is tested in circle-design, not here.
- Drive `ScriptedModel` from `src/testing.ts` or a local HTTP gateway; do not call a real model.
- Check real effects: the next model request, stored history, files and processes. Text on screen alone does not show that the runtime is right.
- Do not weaken or delete a failing test to get green. Fix the code or say why the test is wrong.
- A check that fails only sometimes gets an issue that decides which of three it is, with evidence, and acts on it:
  - **A product fault** a user could meet: fix the product and keep the check.
  - **A needed check measured unreliably**, by wall-clock waits, the runner's screen or input timing: check the same real effect another way, such as waiting on state or events or a deterministic unit test. A longer timeout or a retry is not another way.
  - **A check that is not needed**, because it repeats other coverage or tests the CI machine: take it out of the required path, saying why in the issue.
- Say what you ran. Do not report that tests pass unless you ran them.
- Keep unit tests fast and deterministic: use in-process fault injection (`onPhase` hooks) rather than spawning child processes, parameterize cache/size limits rather than allocating multi-megabyte buffers, and close every `KnowledgeStore` and `KnowledgeSync` handle (`CIRCLE_KNOWLEDGE_TEST_STRICT_CLEANUP=1` fails on leaks). Follow [docs/development/testing.md](docs/development/testing.md) for avoiding wall-clock races, premature timeout overrides, and unbounded browser process concurrency.

## Rules for docs

`docs/` describes what the code does now. Check a claim against the code before you write it. If something does not work, write it in `docs/known-issues.md` rather than describing it as working. Do not commit changelog entries for things that are not merged.

## Rules for git

Several agents and people may work in this checkout at once.

- Do not commit or push unless the user asked you to.
- Pushing your own task branch to the owner's private `nas` remote is already allowed. Pushing to GitHub still needs the user's request.
- Everything pushed to GitHub is public, and a merged branch keeps its earlier commits. Replace the names of companies and customers before that, in files, commit messages, pull requests and issues. If earlier commits contain such a name, squash the work onto a new branch from `origin/main`. Such names may stay in a branch that goes only to `nas`.
- Use `gh pr merge <number> --merge` to merge through the merge queue. Use `--admin` only for releases.
- Do not cancel and rerun queued CI runs; rerunning sends them to the back of the queue.
- When main turns red, revert the commit confirmed to have caused the failure before merging other work. Do not guess which commit caused it.
- Do not rerun CI until a flaky check passes. Give it an owner and decide it as [Rules for tests](#rules-for-tests) says; until then a rerun is only for a failure already tracked in an issue, and the PR says so.
- Stage explicit paths. Never `git add -A` or `git add .`, and never `git commit -a`.
- Do not reset, checkout over, stash or delete files you did not create. Look at `git status` and `git diff` before you touch a file that is already modified.
- For a separate line of work, use a worktree (`git worktree add ../circle-<topic> -b <branch>`) rather than switching branches in a shared checkout.
- Commit messages: one imperative English sentence, capitalised, no prefix, no full stop.

## Things that are easy to get wrong

- `circle --init` and `/login` are not safe places to experiment: both replace the saved endpoint, key and model.
- The version is in `package.json`, `package-lock.json` and `src/version.ts`. Change all three; `tests/version.test.ts` fails if they differ. Do not tag or publish a release unless the user asked.
- `install.sh`, `install.ps1`, `src/install_layout.ts`, `src/install_manager.ts` and `src/update.ts` share one install layout (`versions/<version>/`, `current.ref`, `installation.json`) and one asset naming (`circle-<version>-<os>-<arch>`). Change them together; `tests/install-layout.test.ts`, `tests/install-manager.test.ts` and `npm run release:smoke` pin it.
- Never write values that were given for one run only (`-m`, `--thinking`) into `settings.json`.
- When updating adapted `src/knowledge/` or `tests/knowledge-scan.test.ts` files listed as `derived` in `src/data/knowledge-sync/v1/provenance.json`, run `npx tsx scripts/verify-knowledge-sync.ts --refresh-derived` and verify with `npx tsx scripts/verify-knowledge-sync.ts`.
- Validate schemas, normalization and SHA-256 digests once at external I/O boundaries; do not re-encode, re-parse or re-hash already validated in-memory envelopes along internal call chains.

## Desktop workbench

The graphical application lives in `apps/desktop`; `apps/workbench` is its shared renderer. Start the native app with `npm --prefix apps/desktop run dev`. The browser layout server is development tooling, not the application deliverable.

Before you change the window, sidebar, composer, overview or drawer modes, read [the owner's layout rules](docs/development/workbench-unification.md#the-owners-layout-rules) and keep to them. A change to one drawer mode is made to all six.

The desktop application runs on Circle's interactive AgentRuntime: reuse its commands, events and interactions ([docs/workbench/native-runtime.md](docs/workbench/native-runtime.md)). B/C/D/E production service integration is a later phase. Use scripted models and isolated Circle home/workspaces; do not access real Circle data, production equipment or paid model endpoints for development verification.

Use `CIRCLE_WORKBENCH_DATA_DIR` and synthetic resources for native checks. Do not open real Circle user data. Keep the renderer sandboxed and the preload bridge restricted; workspace file access uses granted handles. Validate both the development app and the packaged app.

Run the application package checks in addition to the CLI checks when changing these files. Do not tag a desktop release or install into Applications unless requested.
