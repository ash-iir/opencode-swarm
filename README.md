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
  DONE is continued once automatically (except a refused permission, which needs
  you, not a retry), and `swarm_run` tells the lead what is still open, so the lead
  keeps going until the goal is verified.
- Inside OpenCode's terminal UI the swarm is live: a strip above the prompt, a roster
  in the sidebar, the full hive with `/hive`, and toasts (see [Inside OpenCode](#inside-opencode)).
- **Ownership, not hope.** Every brief can say which files the member `owns`. Briefs
  are posted in full on the board, every member sees the ownership map, and an edit of
  a file another member owns is refused before it happens (option `ownership`).
- **Verifiers.** Role `verify` never edits: it reads the diff, runs the real checks and
  sends defects straight to the author (`@author [fix] …` / `[pass]`). Authors hand off
  with `@verifier [ready] …`, so author → verifier → author loops run inside one wave
  without the lead. Code that changed with no checker passing it is flagged UNVERIFIED.
- **Zero-token stall watch.** Posts that addressed nobody are listed as UNROUTED in the
  wave summary, so a result never sits unread; no extra monitor agent burns tokens.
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

Then reload OpenCode (`/reload`) and type `/swarm` in any session. The TUI part
(live strip, sidebar, `/hive`) loads automatically — no extra config.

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
| `swarm_board` | all | Read the shared board (long posts cut at 600 chars unless `full: true`); `seqs: [12, 14]` fetches posts by number in full. |
| `swarm_post` | all | Post as yourself. `@name` / `@all` notify those members and wake idle ones; optional `to`. |
| `swarm_read` | members | Posts you have not read yet (★ = for you); advances your read cursor. |
| `swarm_wait` | members | Park until a post mentions you (or `@all`; any post in wake mode `any`), optionally only `from` one member, or until `timeout` seconds. |
| `swarm_ask` | members | Ask one teammate (`to`, `question`); wakes it if idle and returns its answer. |
| `swarm_status` | all | Roster: role, runs, state, wake mode, unread, last result, plus NEEDS ATTENTION (stuck / failed / blocked / no result). |
| `swarm_ui` | lead | Open the live web dashboard in Chrome (`/swarm`). |
| `swarm_view` | lead | Plain-text dashboard. |
| `swarm_kill` | lead | Delete a member's conversation and unregister it. |
| `swarm_yolo` | lead | YOLO mode on/off (`scope: swarm | all`), saved for good. Same as `/yolo`. |

`swarm_run` tasks take `name`, `role`, `prompt`, and optionally:

| Field | Meaning |
| --- | --- |
| `owns` | Files, directories or globs the member owns (`src/parser.ts`, `src/api/`, `src/**/*.test.ts`). Only the owner may edit them. |
| `check` | The acceptance check that proves the piece is done (`npm test passes`). Shown to the member as DONE WHEN and on the board as CHECK. |
| `shards` | One brief split across copies: creates `name-1..name-k`, one slice each (a path slice also becomes that copy's `owns`). `@name` reaches the whole group. |
| `count` | `name-1..name-k` identical copies (when `shards` is not given). |
| `model` | `provider/model` or `provider/model#variant`. |
| `wakeMode` | `mentions` (default) or `any`. |

A `#12` in a brief attaches board post 12 to it, so the lead points at earlier work
instead of copying one member's report into another's brief.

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
  auto-wakes are capped per wave (`maxAutoWakes`, default 10) and per member per wave
  (`maxWakesPerMember`, default 3, enough for author → verifier → fix → re-check). Turn-end reports and system rows never wake anyone.
  When the cap is hit, the wave summary says whose mentions were left unread.
- **Unread cursors.** Each member has a `lastReadSeq`. Turn prompts include the new posts
  for the member, `swarm_read` / `swarm_wait` show the rest and advance the cursor.
- **Asking.** `swarm_ask` posts `@peer question` and parks the asker until the peer
  answers with a post that mentions it, or until its woken turn ends (its final message is
  posted back as a reply to whoever woke it). A parked member hands its concurrency slot
  to others, so asks do not deadlock even with `concurrency: 1`.
- **Peer turns** caused by mentions run inside the lead's wave: `swarm_run` waits for them
  and lists them under "peer turns".
- Member prompts explain all of this: you start with a clean context and the brief is
  everything, read the board first, edit only what you own (ask the owner otherwise),
  refer to posts by `#number`, an `@mention` is a doorbell not a CC (mention only who acts
  next), hand off peer to peer, and never redo claimed work.

## Roles

`research`, `code`, `test`, `review`, `verify`, `docs` — each with its own instructions.
`verify` runs checks (shell) but can never edit; the lead adds one per two to four authors.
Optional per-member model override: `provider/model` or `provider/model#variant`.

## YOLO mode (no permission prompts)

Type `/yolo` once (or tell the lead "yolo on"). From then on the swarm never asks:
every permission that would prompt is allowed before OpenCode shows it, members run
shell, read system paths and edit on their own, and any prompt that still slips
through is answered automatically. The switch is saved in
`~/.config/opencode/swarm.json`, so it stays on after restarts and plugin updates
until you turn it off.

| Command | Effect |
| --- | --- |
| `/yolo` | Toggle |
| `/yolo on` / `/yolo off` | Turn on / off (saved) |
| `/yolo all` | On for **every** OpenCode session, not only the swarm |

Explicit `deny` rules still apply, and read-only roles (`research`, `review`,
`verify`) still never edit. The TUI strip shows `⚡yolo` while it is on. The lead tool is
`swarm_yolo { on, scope }`; plugin options `yolo` / `yoloScope` set the default when no
saved setting exists, `settingsFile` moves the file.

## Member permissions

By default (`"memberPermission": "inherit"`) members follow **your own OpenCode
permissions** — the `permissions` in your global and project `opencode.json`, exactly
like the built-in build agent. The swarm adds only what it must:

- `allow` for its own board tools (`swarm_post`, `swarm_read`, `swarm_wait`, `swarm_ask`, …);
- `edit` `deny` for the read-only roles `research` and `review`.

Nothing else is granted or taken away: if your config asks before `shell`, members ask
too; if it allows reading outside the project (the V2 default), members can read
`/proc`, `/sys`, … like any agent. (Older versions started every member from a blanket
`* deny` plus a short allowlist. Because OpenCode appends agent rules *after* yours,
that silently overrode your config — on Android/Termux members could not run
`getprop`/`uname`/`df` or read `/proc` and ended BLOCKED.)

**When a member hits a permission prompt** it is not stuck and not failed: the TUI strip
shows `⚠ pulse needs permission: shell getprop …`, a toast pops up (plus a system
notification when the terminal is in the background), `/hive` lists it under *Needs
attention* and `o` opens that member's session so you can answer the prompt. The
dashboards mark the member amber ⚠ "needs permission".

**When a permission is refused** (a deny rule, or you rejected the prompt) the member is
not retried — the same call would be refused again. It ends **BLOCKED · needs you** with
the reason; the wave summary counts it as blocked (never as failed) and tells the lead to
ask you which permission to grant, then continue that member with `swarm_send`.

Set member permissions explicitly with the `memberPermission` plugin option:

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/plugins/swarm",
      "options": {
        "memberPermission": {
          "all": [{ "action": "shell", "resource": "rm *", "effect": "deny" }],
          "research": [{ "action": "shell", "resource": "*", "effect": "ask" }]
        }
      }
    }
  ]
}
```

| Value | Members get |
| --- | --- |
| `"inherit"` (default) | Your opencode.json rules + board tools + `edit` deny for research/review. |
| `[rules…]` | The default plus these rules for every member (appended, so they win). |
| `{ "all": [...], "<role>": [...] }` | The default plus `all` rules, then the role's rules. |
| `"sandbox"` | The old strict per-role allowlists (everything else denied); code/test may shell and read outside the project, research/review get a read-only shell allowlist. |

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
| `maxAutoWakes` / `maxWakesPerMember` | 10 / 3 | Peer auto-wake caps per wave. |
| `yolo` / `yoloScope` | false / `"swarm"` | Default YOLO state when `swarm.json` has none (see [YOLO mode](#yolo-mode-no-permission-prompts)). |
| `settingsFile` | `~/.config/opencode/swarm.json` | Where the YOLO switch is saved. |
| `ownership` | `"enforce"` | `enforce` refuses a member's edit of a file another member owns, `warn` only shows it as the member's activity, `off` disables the guard. |
| `waitSeconds` / `askSeconds` | 120 / 300 | Default `swarm_wait` / `swarm_ask` timeouts (capped at `timeoutMs`). |
| `reportChars` / `outputChars` | 1500 / 9000 | Report characters per member, and per wave, in the lead's tool output. |
| `notify` | false | Send a phone notification (OpenCode push) when a wave ends. |
| `memberPermission` | `"inherit"` | Member permissions, see [Member permissions](#member-permissions). |
| `localServer` | true | Start the local state server (127.0.0.1) on the first wave, so the TUI fallback and the dashboards find it. `/swarm` still starts it on demand when `false`. |

TUI options (same plugin entry, read by the TUI part): `hiveKey` (default `<leader>h`,
`false` for none) and `toasts` (default `true`).

## Swarm Studio (web app)

Open the dashboard URL (`/swarm_ui` prints it, or `.swarm/ui.port`) and you get **Swarm Studio**,
a phone-first web app for the whole OpenCode workflow:

- **Chats**: every session, grouped by project; new session (project, model, first message),
  send messages, stop, switch model, rename, archive, delete. Swarm members sit under their lead.
- **Projects**: create a new project folder (optional `git init`) or open an existing folder.
- **Swarm**: live wave progress, "needs you" cards, member cards with state and owned paths,
  member detail with the full report, the board with filters and `#ref` jumps, and the hive graph.
- **Settings**: YOLO, the model members use, a model per role, fallback models for rate limits
  and quota, file ownership, wake caps, projects folder, theme.

Settings are saved in `~/.config/opencode/swarm.json`. Writes need the page's own token,
the server only answers on 127.0.0.1, and the page loads nothing from other hosts.
The classic dashboards are still at `/classic` and `/designs`.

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
| `kanban-board` | Work Board | Queued / Working / Needs you / Done / Failed columns, swipeable on phone |
| `editorial-terminal` | Terminal | Monospace, keyboard-first, command palette (Ctrl/Cmd+K), markdown reports |

Set the default with the plugin option `"ui": "kanban-board"`.

Every design shows the mission and live wave progress, totals (members, working,
messages, tokens), every member's task and live activity (`tool · edit`, `$ npm test`,
`thinking`, taken from OpenCode's event stream), a member detail view with the full task
and last report (copy button) and its messages, the hive of who talks to whom, recent
runs, and the shared board with search and filters. All are single offline HTML files
in `ui/`, mobile-first and checked at 360 px, 390 px and desktop widths.

All five use one state vocabulary (`state` per member, shared by the TUI): ◉ working,
◷ waiting, ⚠ stuck, ⚠ needs permission, ⚠ needs you, ◐ blocked, ✕ failed, ? no result,
✓ done, plus ✉ unread board posts. Attention states are amber with ⚠; BLOCKED is never
counted as failed. Header totals read "1 member", "N working" (the concurrency limit is
not mixed in) and tokens show "—" until the first usage arrives — token counts update
live from OpenCode's usage events while members work.

Updates are pushed over Server-Sent Events (`/api/events`), with automatic fallback
to polling `/api/state` every 2 s; the header pill shows LIVE / RECONNECTING / OFFLINE.
The server only answers requests whose `Host` is `127.0.0.1`/`localhost`.
`swarm_view` still prints the plain-text version, and `swarm_ui` is the model-callable
equivalent.

`/api/state` additionally carries, per member, `wakeMode`, `unread`, `lastReadSeq`,
`waiting`, `waitingSince`, `waitingFor`, `outcome`, `result`, `retries`, `stuck`, `state`,
`sessionID`, `permission` (a pending prompt) and `needs`; top level `stats`, `waves`
(running waves with per-member live state) and `lastWave`; board rows carry `mentions`
and `kind`; and `attention` lists permission, needs-user, stuck, error/quota, blocked and
unverified members. All existing fields are unchanged.

The server starts lazily on the first wave and writes its port to
`.swarm/<session>/ui.port`. Each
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

The package has a TUI part (`exports["./tui"]` → `tui.tsx`) next to the server part.
OpenCode loads it **automatically** for every plugin listed in `opencode.json` — the
installer's entry is enough; `cli.json` is only needed for TUI-only packages.

**Live strip** (above the prompt, only in a session that has a swarm — the lead session
or one of its member sessions). While a wave runs:

```
 ⠙ ⬢ swarm · 1/4 done · ⚠ 1 needs you · 0:42      /hive
   ◉ scout research  0:42  tool · edit
   ⚠ pulse needs permission: shell getprop ro.build.…
   ◉ vera  review    0:42  tool · grep
```

One line per member that is still working or waiting on you (finished ones fold into the
count), a spinner, elapsed time and live activity. Lines are cut to the terminal width, so
it stays on one row each on a 45–60 column phone. When the wave ends it collapses to one
line: `⬢ swarm · 4 members · ✓3 ◐1 · last wave 3/4 · 2m ago`.

**Sidebar** — the roster: glyph, name, role, unread `✉`, and what each member is doing
or its last result.

**`/hive`** (also `<leader>h` and the command palette: "Swarm: open the hive") opens the
`swarm.hive` session panel: mission, a members table (state, role, runs, time, unread,
now / last result), *Needs attention* (permission prompts, needs-you, stuck, blocked,
failed) and the last 30 board posts with `@mentions` highlighted. Keys inside: `j`/`k`
scroll, `space`/`pageup` page, `f` full screen, `o` open the member session that needs
you, `esc` close. "Swarm: open the member that needs you" is in the palette too.

**Toasts** for member ✓ done / ◐ blocked / ✕ failed / ⚠ needs you, a permission
prompt, a stuck member and the end of a wave; the same events raise a system
notification (and sound) only when the terminal is in the background.

How it gets its data: the server part registers an RPC (`rpc.ts`, method `state`, event
`changed`); the TUI calls it through the OpenCode client — so it also works against a
remote server — polls once a second while a wave runs (slower when idle) and refetches
immediately on a pushed change, a tool progress event or a permission prompt. If the RPC
is unavailable it falls back to the local state server (`.swarm/<session>/ui.port`). No
swarm → nothing is drawn.

The TUI part is written without JSX syntax and imports Solid through OpenTUI's
`opentui:runtime-module:*` ids, the approach the OpenCode issue tracker documents for
installed plugins (anomalyco/opencode#39986, #62666): it always uses OpenCode's own
Solid runtime, so the strip keeps repainting even when the plugin lives under
`node_modules`. `@opentui/*` and `solid-js` are optional peers; nothing is bundled.

Without the TUI part (other clients), `swarm_run` / `swarm_send` still stream tool
metadata (`progress`): a title like `⬢ swarm · 2/3 done · 1 needs you · 1m04s` and one
line per member. Final outputs open with a two-line headline
(`⬢ swarm wave · 3/4 done · 1m04s` / `4 member(s), 3 ok, 1 blocked, 0 failed · 1 open`)
and compact aligned rows; long reports are cut to a budget with a pointer to the full
report file, so the lead's context stays small. With `notify: true` the server also sends
a phone notification (`experimental.push`) when a wave ends.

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
npm run typecheck # tsc: server, RPC contract and TUI part
npm run test:tui  # headless render of the TUI part (needs Bun): strip, sidebar, panel
                  # at 50/100 columns from a real mid-wave swarm, plus repaint + toasts
npm run demo      # fake swarm + live dashboard without OpenCode; open the printed URL
```

