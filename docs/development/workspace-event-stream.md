# Workspace event streams

`WorkspaceEventStream` writes one JSONL journal per granted workspace. `append`
and `appendBatch` resolve only after append and fsync; subscribers are notified
afterwards. A persistence failure rejects writes and requires reopening the
journal. Producers must await append: exceeding the pending-byte limit is an
explicit backpressure error, not a dropped successful event.

Each writer holds a separate `.owner.sqlite` SQLite write lease until close.
A second owner, including another connection in the same process, fails before
changing JSONL evidence. The operating system releases the lease when a process
dies, so recovery does not depend on PID reuse or stale lock-file deletion.
Concurrent close callers await the same cleanup operation.

A journal serves the windows of one run of the application.
`EventStreamOptions.run` names that run, and the epoch of every record begins
with the name. The supervisor gives the same name to each runtime it starts
(`CIRCLE_DESKTOP_APP_RUN`), so a runtime started anew after a crash goes on with
the journal its windows follow. The next run of the application starts the
journal over: no window is left that holds a cursor into it. So it does with a
journal of an earlier version and with one whose first record cannot be read.
Without `run` a journal goes on for ever.

Use `replay({offset, seq}, limit)` to recover a disconnected renderer. Limits are
1–4096 records. Cursor offsets are byte boundaries, sequence numbers are globally
contiguous within the journal, and epochs change when a producer restarts. Opening
a journal of the same run retains complete records and truncates an unterminated
final record; complete corrupt records fail closed. Neither the ring nor renderer cache is a
history archive: all events of the run remain in the journal.

Host integration:

- Derive the journal path from the authorized workspace, never a renderer path.
- Create one stream per workspace. Use a single producer owner and close it when
  shutting down workspace services, not when switching conversation tabs.
- Forward committed events with their `cursor`. Keep journal sequence ordering;
  filtering by session before delivery creates intentional gaps. Use one
  `WorkspaceStreamStore` per journal, then subscribe by resource key in React.
- Use `appendSource(event)` for already sequenced service events. `seq`/`epoch`
  on the persisted event belong to the workspace journal; `sourceSeq` and
  `sourceEpoch` retain the original service cursor. PTY byte replay must keep
  using the terminal's raw sequence, never the global journal sequence. Duplicate
  raw chunks are suppressed by the raw terminal replay cursor, while duplicate
  journal deliveries are suppressed by the renderer store cursor.
- Replay requests must recheck the requesting window's workspace grant. Install
  the live listener first, fetch bounded pages, and deduplicate buffered live
  events after replay. On `gap`, replay from the last applied cursor; do not
  reset to the incoming event or invent successful delivery.
- Terminal services keep their original output logs, and the journal does not
  repeat the text: it tells that a terminal has new output, and the window
  replays the terminal from its own cursor. The terminal still waits for each
  notice to be written, which holds a program that prints without end to the
  speed of the disk; a window that is slower than that falls behind. When the
  program has ended, notices of output that still wait are left out: the notice
  of the end says as much.
- A change of files is told by path (`changedFiles`), without the listing of the
  folder. An event of a task is told by its kind: its records have the rest.
- Surface persistence/backpressure errors in the owning task. Pause the producer
  instead of continuing a task whose evidence cannot be stored.

`CommandLogs` (`apps/desktop/src/workspace/log-cleanup.ts`) removes terminal logs:
those of a deleted conversation, and a week after its end that of a command or
of a tab the person closed. A deletion first writes the conversation's id to
`missing-conversations.json`, so that the next sweep finishes one that failed or
was cut short. A sweep that misses a conversation without that writes it there
too, and only a sweep half a day later or more removes its logs: its database
could have been set aside for one start. An open folder is cleaned by its own
`TerminalManager`. A closed one is cleaned under its writer lease, without
waiting while it holds the lease, so that the folder's service can open at any
time. There the record of a tab that was closed or restarted stays when its log
goes: the tab that replaced it can need it for its place in the row. It goes at a
sweep that finds the folder open. An earlier run's journal in a closed folder is
emptied.

`WorkspaceStreamStore` keeps bounded resource histories and coalesces subscriber
notifications. `snapshot(key)` is stable until that resource changes and can be
used with `useSyncExternalStore`. Full logs must be retrieved by replay, not by
concatenating the bounded cache.

`WindowedList` shares the existing transcript scroll element. The caller owns
durable row UI state and sets `revealIndex` before navigating to an unmounted
search result. Measured heights are retained by stable row key. The helper does
not make browser find-in-page discover unmounted rows.

Run `node apps/desktop/scripts/benchmark-workspace-stream.ts` for a synthetic
10,000-event, eight-resource durable-storage/store microbenchmark. Reported p50
and p95 exclude IPC, native rendering/input and model/network wait; they are not
end-to-end UI acceptance results.
