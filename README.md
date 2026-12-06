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
opens it in Chrome directly — no model turn, no prompt, no tokens. It shows a
live hive graph with animated wires (lead → member and member → lead), the
member cards with role/runs/state, the top interaction pairs, and the shared
board, refreshing every 2 seconds. `swarm_view` still prints the plain-text
version, and `swarm_ui` is the model-callable equivalent.

The port is written to `.swarm/<session>/ui.port` for manual opening. Each
session gets its own dashboard server and its own data — two sessions are never
mixed in one view.

Old single-directory swarms (`.swarm/members.json` at the project root) are moved
once, automatically, into the coordinator session that owned them.

