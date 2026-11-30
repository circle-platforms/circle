# Story tests

Acceptance tests written from the owner's goal page before the implementation exists. The page tells one story in 19
steps, from installing Circle to a member's bot compiling on the Hub machine, and lists the situations each step can meet
with the effect the person should see. These files hold Circle's side of it; the Hub's side lives in the Hub repository.
Every test name starts with the case number of its situation, `S<step>-<ordinal>`, so a red test names the situation
that is not delivered yet.

A test is in one of three states:

- it passes today: the effect exists and must not regress;
- it fails today: the effect is decided and not built yet, and the test turns green when its task is delivered;
- `test.todo`: the effect waits for a design or an interface that is not fixed, and the name says what it waits for.

## Rules

- Assertions come from the goal page, never from an implementation. Each test goes through an entry a person or the
  model really uses: a slash command, a tool, a session.
- Whoever implements a step does not edit these files. A test that looks wrong is reported to the integrator with the
  test's name and the reason.
- The stand-in Hub in `support/fake-hub.ts` answers in the shapes of the Hub's own contracts. When the Hub's contract
  changes, change the stand-in from the contract, not from a client's reading of it.
- A test that can reach a sign-in page shims the browser first (`support/browser-shim.ts`); no test opens the system
  browser, a real device or a deployed Hub. Homes are scratch folders.

## Running

```sh
node node_modules/tsx/dist/cli.mjs --test tests/story/step-07-connect-hub.test.ts
```

`npm test` does not run these files (it takes `tests/*.test.ts`), because most of them are red until their step is
built. A file joins `scripts/test.ts` in the change that makes all of its tests pass.
