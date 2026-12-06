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
  members coordinate; `swarm_send` posts and wakes, `swarm_board` reads,
  `swarm_post` writes as the calling member.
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
| `swarm_run` | lead | Spawn or wake named members in parallel with tasks. |
| `swarm_send` | lead | Post to the board and wake one member or `@all`. |
| `swarm_board` | all | Read the shared board. |
| `swarm_post` | all | Post a message as the calling member. |
| `swarm_status` | all | Roster, roles, runs, board head. |
| `swarm_ui` | lead | Open the live web dashboard in Chrome (`/swarm`). |
| `swarm_view` | lead | Plain-text dashboard. |
| `swarm_kill` | lead | Delete a member's conversation and unregister it. |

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

Plugin options: `timeoutMs` (default 20 min per member turn) and `concurrency`
(default 4 parallel members; total members are unlimited).

## Dashboard

`/swarm` is a plugin command: it starts a local web dashboard on `127.0.0.1` and
opens it in Chrome directly — no model turn, no prompt, no tokens. It shows:

- **Mission** with a live progress bar for the current wave (done / working / queued / failed).
- **Stats**: members, how many are working right now, board messages and tokens used.
- **Hive graph** with animated wires (lead → member, member → lead, member ↔ member).
  Tap a node to trace its wires and filter the board to it; large hives get a second ring.
- **Members**: role, model, runs, last turn time, tokens, the current task and a live
  activity line (`tool · edit`, `$ npm test`, `thinking`) taken from OpenCode's event stream.
  Tap a member to open its detail sheet: current/last task, the full last report
  (with copy buttons) and its messages.
- **Runs**: the latest waves with each member's result and duration.
- **Board**: search (`/` focuses it), per-member filter chips, long messages collapse with
  "show more", failed rows are marked.

Updates are pushed over Server-Sent Events (`/api/events`), with automatic fallback
to polling `/api/state` every 2 s; the header pill shows LIVE / RECONNECTING / OFFLINE.
The server only answers requests whose `Host` is `127.0.0.1`/`localhost`.
`swarm_view` still prints the plain-text version, and `swarm_ui` is the model-callable
equivalent.

The port is written to `.swarm/<session>/ui.port` for manual opening. Each
session gets its own dashboard server and its own data — two sessions are never
mixed in one view. Servers and the event subscription are closed when the plugin unloads.

Old single-directory swarms (`.swarm/members.json` at the project root) are moved
once, automatically, into the coordinator session that owned them.

## Reliability

- A member runs one turn at a time: a `swarm_send` to a member that is still busy waits
  for its current turn instead of prompting the same session twice.
- `concurrency` limits parallel member turns across `swarm_run` *and* `swarm_send @all`.
- The same name twice in one `swarm_run` is merged into one turn (and reported).
- A turn that hits `timeoutMs` is interrupted and reported as failed; it is not silently
  restarted. Only a member whose session was deleted outside the swarm gets one fresh retry.
- Board rows are written in order; the roster is written atomically and keeps each
  member's last task, last report, duration and token use across restarts.

## Development

Requires Node 22.18+ for the tests (they import `index.ts` directly).

```sh
npm install
npm test          # end-to-end tests against an in-memory OpenCode context
npm run typecheck # tsc against @opencode/plugin types
npm run demo      # fake swarm + live dashboard without OpenCode; open the printed URL
```

