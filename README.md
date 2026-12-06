# Swarm (local OpenCode plugin)

A lead agent that builds its own team of persistent, named specialists.

- The lead (`swarm`) cannot edit files or run arbitrary commands. Permissions enforce it.
- It invents member names itself and creates persistent members: each member is a real
  subagent plus its own conversation that survives across waves and sessions.
- No fixed roster size. New name = new member, existing name = wake that member with
  its history. Retire members with `swarm_kill`.
- Every session owns its own swarm. Nothing is shared between sessions: a new
  session starts with an empty hive, its own board and its own dashboard.
- A shared append-only board (`.swarm/<session>/board.jsonl`) lets the lead and
  members coordinate — and members talk to **each other**: `@name` / `@all`
  mentions, peer questions (`swarm_ask`), waiting on a teammate (`swarm_wait`),
  unread cursors and wake modes.
- Every member ends with `RESULT: DONE | BLOCKED | FAILED`. Anything that is not
  DONE is continued once automatically, and `swarm_run` tells the lead what is
  still open, so the lead keeps going until the goal is verified.
- Full reports are written to `.swarm/<session>/runs/<run-id>/`, the roster lives
  in `.swarm/<session>/members.json`.

## Install

One command (Termux, Linux, macOS):

```sh
curl -fsSL https://raw.githubusercontent.com/ash-iir/opencode-swarm/main/install.sh | bash
```

It clones the plugin into `~/.config/opencode/plugins/swarm`, runs
`npm install`, adds the path to `plugins` and sets `default_agent` to `swarm`,
keeping the rest of your config. Re-run the same command to update.

Then reload OpenCode (`/reload`) and type `/swarm` in any session.

Manual install:

```sh
git clone https://github.com/ash-iir/opencode-swarm.git ~/.config/opencode/plugins/swarm
cd ~/.config/opencode/plugins/swarm && npm install
```

Add the absolute plugin path to `plugins` in `~/.config/opencode/opencode.json`
and set `"default_agent": "swarm"`.

Options: `SWARM_SET_DEFAULT=0` keeps your current default agent,
`SWARM_BRANCH=<branch>` and `SWARM_URL=<git-url>` override the source.

## Tools

| Tool | Who | Purpose |
| --- | --- | --- |
| `swarm_run` | lead | Spawn or wake named members in parallel with tasks. Returns a wave summary: done, OPEN items, peer turns, next step, compact reports. |
| `swarm_send` | lead | Post to the board and wake one member or `@all`. A member parked in `swarm_wait` gets it in its current turn. |
| `swarm_board` | all | Read the shared board (long posts cut at 600 chars unless `full: true`). |
| `swarm_post` | all | Post as yourself. `@name` / `@all` notify those members and wake idle ones; optional `to`. |
| `swarm_read` | members | Posts you have not read yet (★ = for you); advances your read cursor. |
| `swarm_wait` | members | Park until a post mentions you (or `@all`; any post in wake mode `any`), optionally only `from` one member, or until `timeout` seconds. |
| `swarm_ask` | members | Ask one teammate (`to`, `question`); wakes it if idle and returns its answer. |
| `swarm_status` | all | Roster: role, runs, state, wake mode, unread, last result, plus NEEDS ATTENTION (stuck / failed / blocked / no result). |
| `swarm_ui` | lead | Open the live web dashboard in Chrome (`/swarm`). |
| `swarm_view` | lead | Plain-text dashboard. |
| `swarm_kill` | lead | Delete a member's conversation and unregister it. |

`swarm_run` tasks take `name`, `role`, `prompt`, optional `model` and optional
`wakeMode` (`mentions`, the default, or `any`).

## Coordination

Members coordinate on the board:

- **Mentions.** `@name` or `@all` at the start of a word, case-insensitive, not followed
  by more name characters (`a@b.com` is not a mention). The first member mentioned is the
  row's `to`; all of them are in its `mentions`. Mentioning yourself addresses nobody.
- **Waking.** A member post that mentions an idle member starts a new turn for it with the
  unread posts for it. A member that is parked in `swarm_wait` / `swarm_ask` gets the post in
  its current turn instead. A busy member sees it when its turn ends (and is woken then if it
  has not read it yet). Members in wake mode `any` are woken by any member post.
- **No ping-pong.** The sender is never woken, a member has at most one queued wake, and
  auto-wakes are capped per wave (`maxAutoWakes`, default 6) and per member per wave
  (`maxWakesPerMember`, default 2). Turn-end reports and system rows never wake anyone.
  When the cap is hit, the wave summary says whose mentions were left unread.
- **Unread cursors.** Each member has a `lastReadSeq`. Turn prompts include the new posts
  for the member, `swarm_read` / `swarm_wait` show the rest and advance the cursor.
- **Asking.** `swarm_ask` posts `@peer question` and parks the asker until the peer
  answers with a post that mentions it, or until its woken turn ends (its final message is
  posted back as a reply to whoever woke it). A parked member hands its concurrency slot
  to others, so asks do not deadlock even with `concurrency: 1`.
- **Peer turns** caused by mentions run inside the lead's wave: `swarm_run` waits for them
  and lists them under "peer turns".
- Member prompts explain all of this: read the board first, `CLAIM:` overlapping work,
  share findings with file:line, ask instead of guessing, report blockers with an
  @mention, and never redo claimed work.

## Roles

`research`, `code`, `test`, `review`, `docs` — each with its own permissions.
Optional per-member model override: `provider/model` or `provider/model#variant`.

## Config

`~/.config/opencode/opencode.json`:

```json
{
  "default_agent": "swarm",
  "plugins": ["/absolute/path/to/plugins/swarm"]
}
```

Plugin options:

| Option | Default | Meaning |
| --- | --- | --- |
| `timeoutMs` | 1 200 000 (20 min) | Per member turn. |
| `concurrency` | 4 | Parallel member turns (total members are unlimited). |
| `ui` | `mission-control` | Default dashboard design, see below. |
| `retries` | 1 | Continue-turns for a member that ends without DONE. `0` disables. |
| `stuckMinutes` | 10 | A working member with no activity for this long is flagged stuck. |
| `maxAutoWakes` / `maxWakesPerMember` | 6 / 2 | Peer auto-wake caps per wave. |
| `waitSeconds` / `askSeconds` | 120 / 300 | Default `swarm_wait` / `swarm_ask` timeouts (capped at `timeoutMs`). |
| `reportChars` / `outputChars` | 1500 / 9000 | Report characters per member, and per wave, in the lead's tool output. |
| `notify` | false | Send a phone notification (OpenCode push) when a wave ends. |

## Dashboard

`/swarm` is a plugin command: it starts a local web dashboard on `127.0.0.1` and
opens it in Chrome directly — no model turn, no prompt, no tokens.

It ships with **five designs**, all built from scratch on the same live data. Switch
with the small tab on the left edge of the screen, or open `/designs`. Your choice is
remembered in the browser (cookie); `/?ui=<id>` opens one directly.

| id | Design | Feel |
| --- | --- | --- |
| `mission-control` (default) | Mission Control | Calm ops console: roster table, run timeline bars, radial hive, log board |
| `material-feed` | Team Chat | Material 3, light/dark: the board reads like a group chat, working members "typing" |
| `spatial-hive` | Living Hive | Full-screen hive graph, live wires with particles, pan / pinch-zoom |
| `kanban-board` | Work Board | Queued / Working / Done / Failed columns, swipeable on phone |
| `editorial-terminal` | Terminal | Monospace, keyboard-first, command palette (Ctrl/Cmd+K), markdown reports |

Set the default with the plugin option `"ui": "kanban-board"`.

Every design shows the mission and live wave progress, totals (members, working,
messages, tokens), every member's task and live activity (`tool · edit`, `$ npm test`,
`thinking`, taken from OpenCode's event stream), a member detail view with the full task
and last report (copy button) and its messages, the hive of who talks to whom, recent
runs, and the shared board with search and filters. All are single offline HTML files
in `ui/`, mobile-first and checked at 360 px, 390 px and desktop widths.

Updates are pushed over Server-Sent Events (`/api/events`), with automatic fallback
to polling `/api/state` every 2 s; the header pill shows LIVE / RECONNECTING / OFFLINE.
The server only answers requests whose `Host` is `127.0.0.1`/`localhost`.
`swarm_view` still prints the plain-text version, and `swarm_ui` is the model-callable
equivalent.

`/api/state` additionally carries, per member, `wakeMode`, `unread`, `lastReadSeq`,
`waiting`, `waitingSince`, `waitingFor`, `outcome`, `result`, `retries` and `stuck`; board
rows carry `mentions` and `kind`; and `attention` lists stuck, error/quota, blocked and
unverified members. All existing fields are unchanged.

The port is written to `.swarm/<session>/ui.port` for manual opening. Each
session gets its own dashboard server and its own data — two sessions are never
mixed in one view. Servers and the event subscription are closed when the plugin unloads.

Old single-directory swarms (`.swarm/members.json` at the project root) are moved
once, automatically, into the coordinator session that owned them.

## Reliability

- **Result markers.** Every member's last line is `RESULT: DONE — …`, `RESULT: BLOCKED — …`
  or `RESULT: FAILED — …`. A member that ends without one, reports BLOCKED or FAILED,
  errors, or times out is continued **once** (`retries`) on the same session with a
  targeted nudge (verify and mark it; try another approach or ask a peer; continue after
  the error). Still not DONE → it is listed under **OPEN** with what to do next.
- **Wave summary.** `swarm_run` returns a status table (✓ done ◐ blocked ✕ failed ? no
  result), peer turns, the OPEN list and a NEXT line telling the lead not to finish until
  open items are resolved and the goal is verified. The lead prompt enforces
  plan → dispatch → verify → re-dispatch → finish only when verified.
- **Stuck detection.** A working member that is not parked and shows no activity for
  `stuckMinutes` is flagged in `swarm_status`, `swarm_view`, the live TUI progress and
  `/api/state.attention`.
- **Stop.** Stopping a `swarm_run` / `swarm_send` call interrupts that wave's members,
  starts nothing new and still returns the summary of what finished.
- A member runs one turn at a time: a `swarm_send` to a member that is still busy waits
  for its current turn instead of prompting the same session twice.
- `concurrency` limits parallel member turns across `swarm_run`, `swarm_send @all` and
  peer wakes; parked members release their slot.
- The same name twice in one `swarm_run` is merged into one turn (and reported).
- A timed-out turn is interrupted and continued once on the same session; it is never
  restarted in a fresh session. Only a member whose session was deleted outside the swarm
  (the prompt cannot be delivered) gets a fresh session.
- Board rows are written in order; the roster is written atomically and keeps each
  member's last task, last report, result, cursor, duration and token use across restarts.

## Inside OpenCode

- `swarm_run` and `swarm_send` stream live tool metadata while they run (the plugin
  API's `progress`): a `title` like `⬢ swarm · 2/3 done · 1 running · 1m04s` and an
  `output` with one line per member — glyph, name, role, elapsed time and current activity
  (`tool · edit`, `$ npm test`, `waiting for @scout`, `retry 1 · …`, `stuck · …`).
- Final outputs are compact aligned tables; long reports are cut to a budget with a
  pointer to the full report file, so the lead's context stays small.
- Toasts are a TUI-plugin API in OpenCode; this server plugin cannot raise them. With
  `notify: true` it sends a phone notification instead (`experimental.push`).

## Performance

- The board and roster live in memory; files are written through and never re-read
  per call. Roster writes are coalesced; `/api/state` builds are cached for a second per
  change version, so several dashboard tabs cost one build.
- Members are created in parallel and all task rows are posted before turns start.

## Development

Requires Node 22.18+ for the tests (they import `index.ts` directly).

```sh
npm install
npm test          # end-to-end tests against an in-memory OpenCode context
npm run typecheck # tsc against @opencode/plugin types
npm run demo      # fake swarm + live dashboard without OpenCode; open the printed URL
```

