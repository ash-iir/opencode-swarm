import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile, readdir } from "node:fs/promises"
import { request } from "node:http"
import { join } from "node:path"
import plugin from "../index.ts"
import { makeContext, tempDir, call, sleep } from "./mock.mjs"

const LEAD = { sessionID: "lead_1", agent: "swarm" }

async function boot(dir, opts = {}) {
  // Never touch the real ~/.config/opencode/swarm.json from tests.
  opts = { ...opts, options: { settingsFile: join(dir, "swarm-settings.json"), progressMs: 250, progressTickMs: 1000, ...(opts.options ?? {}) } }
  const env = makeContext(dir, opts)
  const cleanup = await plugin.setup(env.ctx)
  return { ...env, cleanup }
}

function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
      let body = ""
      res.on("data", (c) => (body += c))
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on("error", reject)
    req.end()
  })
}

test("registers the lead agent, tools and the /swarm command", async () => {
  const dir = await tempDir()
  const { agents, tools, commands, cleanup } = await boot(dir)
  assert.equal(agents.get("swarm").mode, "primary")
  for (const name of ["swarm_run", "swarm_send", "swarm_board", "swarm_post", "swarm_status", "swarm_ui", "swarm_view", "swarm_kill"]) {
    assert.ok(tools.has(name), name)
  }
  assert.ok(commands.has("swarm"))
  await cleanup()
})

test("swarm_run spawns named members in parallel and writes reports", async () => {
  const dir = await tempDir()
  const { tools, log, agents, cleanup } = await boot(dir, { options: { concurrency: 2 } })
  const out = await call(
    tools,
    "swarm_run",
    {
      goal: "ship it",
      tasks: [
        { name: "scout", role: "research", prompt: "look around" },
        { name: "mason", role: "code", prompt: "build it" },
        { name: "vera", role: "review", prompt: "check it" },
      ],
    },
    LEAD,
  )
  assert.match(out.content, /3 member\(s\), 3 ok, 0 failed/)
  assert.match(out.content, /scout — OK/)
  assert.equal(log.prompts.length, 3)
  assert.equal(log.overlap, 0)
  const memberAgents = [...agents.keys()].filter((id) => id.startsWith("swarm-"))
  assert.equal(memberAgents.length, 3)

  const swarmDir = join(dir, ".swarm", "lead_1")
  const roster = JSON.parse(await readFile(join(swarmDir, "members.json"), "utf8"))
  assert.deepEqual(Object.keys(roster.members).sort(), ["mason", "scout", "vera"])
  assert.equal(roster.members.scout.runs, 1)
  assert.equal(roster.members.scout.status, "idle")
  assert.ok(roster.members.scout.lastReport.includes("report from"))
  assert.equal(roster.goal, "ship it")

  const board = (await readFile(join(swarmDir, "board.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l))
  assert.equal(board.length, 6)
  assert.deepEqual(
    board.map((r) => r.seq),
    [1, 2, 3, 4, 5, 6],
  )
  const runs = await readdir(join(swarmDir, "runs"))
  assert.equal(runs.length, 1)
  const manifest = JSON.parse(await readFile(join(swarmDir, "runs", runs[0], "manifest.json"), "utf8"))
  assert.equal(manifest.results.length, 3)
  assert.ok(manifest.startedAt && manifest.endedAt)
  await cleanup()
})

test("an existing name wakes the same member and session", async () => {
  const dir = await tempDir()
  const { tools, log, cleanup } = await boot(dir)
  await call(tools, "swarm_run", { goal: "g", tasks: [{ name: "atlas", role: "code", prompt: "one" }] }, LEAD)
  await call(tools, "swarm_run", { goal: "g", tasks: [{ name: "atlas", role: "code", prompt: "two" }] }, LEAD)
  assert.equal(log.created.length, 1)
  assert.equal(log.prompts[0].sessionID, log.prompts[1].sessionID)
  const status = await call(tools, "swarm_status", {}, LEAD)
  assert.match(status.content, /atlas · code · runs=2 · idle/)
  await cleanup()
})

test("a member never runs two turns at once (send while running)", async () => {
  const dir = await tempDir()
  const { tools, log, cleanup } = await boot(dir, { behaviour: () => ({ delay: 120 }) })
  await call(tools, "swarm_run", { goal: "g", tasks: [{ name: "mason", role: "code", prompt: "warm up" }] }, LEAD)
  const a = call(tools, "swarm_run", { goal: "g", tasks: [{ name: "mason", role: "code", prompt: "long job" }] }, LEAD)
  await sleep(20)
  const b = call(tools, "swarm_send", { to: "mason", text: "also do this" }, LEAD)
  const [ra, rb] = await Promise.all([a, b])
  assert.match(ra.content, /OK/)
  assert.match(rb.content, /\[mason\] OK/)
  assert.equal(log.overlap, 0, "prompts overlapped on one session")
  assert.equal(log.prompts.length, 3)
  await cleanup()
})

test("duplicate names in one wave are merged into one turn", async () => {
  const dir = await tempDir()
  const { tools, log, cleanup } = await boot(dir)
  const out = await call(
    tools,
    "swarm_run",
    {
      goal: "g",
      tasks: [
        { name: "scout", role: "research", prompt: "A" },
        { name: "scout", role: "research", prompt: "B" },
      ],
    },
    LEAD,
  )
  assert.equal(log.prompts.length, 1)
  assert.match(log.prompts[0].text, /A\n\nALSO: B/)
  assert.match(out.content, /appeared more than once/)
  assert.equal(log.overlap, 0)
  await cleanup()
})

test("a timed-out turn fails once and is not silently restarted", async () => {
  const dir = await tempDir()
  // retries: 0 isolates the timeout path from the (default) one continue-nudge.
  const { tools, log, cleanup } = await boot(dir, { options: { timeoutMs: 80, retries: 0 }, behaviour: () => ({ hang: true }) })
  const out = await call(tools, "swarm_run", { goal: "g", tasks: [{ name: "slow", role: "code", prompt: "hang" }] }, LEAD)
  assert.match(out.content, /slow — FAILED/)
  assert.match(out.content, /timed out/)
  assert.equal(log.prompts.length, 1, "timeout must not trigger the fresh-session retry")
  assert.equal(log.interrupted.length, 1)
  await cleanup()
})

test("a session deleted outside the swarm is recreated once", async () => {
  const dir = await tempDir()
  const { tools, log, sessions, cleanup } = await boot(dir)
  await call(tools, "swarm_run", { goal: "g", tasks: [{ name: "atlas", role: "code", prompt: "one" }] }, LEAD)
  sessions.clear()
  const out = await call(tools, "swarm_run", { goal: "g", tasks: [{ name: "atlas", role: "code", prompt: "two" }] }, LEAD)
  assert.match(out.content, /atlas — OK/)
  assert.equal(log.created.length, 2)
  await cleanup()
})

test("sessions are isolated from each other", async () => {
  const dir = await tempDir()
  const { tools, cleanup } = await boot(dir)
  await call(tools, "swarm_run", { goal: "g", tasks: [{ name: "scout", role: "research", prompt: "x" }] }, LEAD)
  const other = await call(tools, "swarm_status", {}, { sessionID: "lead_2", agent: "swarm" })
  assert.match(other.content, /roster is empty/)
  await cleanup()
})

test("members post to the board as themselves", async () => {
  const dir = await tempDir()
  const { tools, agents, log, cleanup } = await boot(dir)
  await call(tools, "swarm_run", { goal: "g", tasks: [{ name: "scout", role: "research", prompt: "x" }] }, LEAD)
  const agentID = [...agents.keys()].find((id) => id.startsWith("swarm-scout"))
  const res = await call(tools, "swarm_post", { text: "found a thing" }, { sessionID: log.created[0], agent: agentID })
  assert.match(res.content, /posted as scout/)
  const board = await call(tools, "swarm_board", {}, LEAD)
  assert.match(board.content, /scout · .*\nfound a thing/)
  await cleanup()
})

test("swarm_kill retires members and roster survives reload", async () => {
  const dir = await tempDir()
  const first = await boot(dir)
  await call(
    first.tools,
    "swarm_run",
    {
      goal: "keep",
      tasks: [
        { name: "scout", role: "research", prompt: "x" },
        { name: "mason", role: "code", prompt: "y" },
      ],
    },
    LEAD,
  )
  const killed = await call(first.tools, "swarm_kill", { names: ["scout", "ghost"] }, LEAD)
  assert.match(killed.content, /killed: scout · unknown: ghost/)
  await first.cleanup()

  const second = await boot(dir)
  const status = await call(second.tools, "swarm_status", {}, LEAD)
  assert.match(status.content, /mason · code · runs=1 · idle/)
  assert.doesNotMatch(status.content, /scout/)
  const view = await call(second.tools, "swarm_view", {}, LEAD)
  assert.match(view.content, /SWARM/)
  assert.match(view.content, /mason/)
  await second.cleanup()
})

test("dashboard server: state, member detail, host check, live events", async () => {
  const dir = await tempDir()
  const { tools, cleanup } = await boot(dir, { behaviour: () => ({ delay: 200 }) })
  const ui = await call(tools, "swarm_ui", {}, LEAD)
  const port = ui.metadata.port
  assert.ok(port > 0)

  const page = await get(port, "/classic")
  assert.equal(page.status, 200)
  assert.match(page.body, /swarm-design-switcher/)

  const empty = JSON.parse((await get(port, "/api/state")).body)
  assert.equal(empty.members.length, 0)
  assert.equal(empty.session, "lead_1")

  const rebinding = await get(port, "/api/state", { host: "evil.example:80" })
  assert.equal(rebinding.status, 403)

  // Open an SSE stream and collect events while a run happens.
  const events = []
  const stream = await new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port, path: "/api/events" }, (res) => {
      res.setEncoding("utf8")
      let buf = ""
      res.on("data", (chunk) => {
        buf += chunk
        let i
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i)
          buf = buf.slice(i + 2)
          const data = block.split("\n").find((l) => l.startsWith("data: "))
          if (data) events.push(JSON.parse(data.slice(6)))
        }
      })
      resolve({ req, res })
    })
    req.end()
  })

  const run = call(tools, "swarm_run", { goal: "live", tasks: [{ name: "scout", role: "research", prompt: "watch me" }] }, LEAD)
  await sleep(150)
  const mid = JSON.parse((await get(port, "/api/state")).body)
  const scout = mid.members.find((m) => m.name === "scout")
  assert.equal(scout.status, "working")
  assert.equal(scout.task, "watch me")
  assert.deepEqual(scout.activity?.text, "tool · read", "live tool activity from the event stream")
  assert.equal(mid.runs[0].members[0].status, "working")
  await run

  await sleep(250)
  stream.req.destroy()
  assert.ok(events.length >= 2, `expected pushed states, got ${events.length}`)
  assert.ok(events.some((s) => s.members.some((m) => m.status === "working")))
  assert.ok(events.at(-1).members.some((m) => m.status === "idle" && m.runs === 1))

  const detail = JSON.parse((await get(port, "/api/member?name=scout")).body)
  assert.equal(detail.name, "scout")
  assert.match(detail.report, /report from/)
  assert.ok(detail.board.length >= 2)
  assert.equal((await get(port, "/api/member?name=nobody")).status, 404)

  const portFile = await readFile(join(dir, ".swarm", "lead_1", "ui.port"), "utf8")
  assert.equal(Number(portFile), port)

  await cleanup()
  await assert.rejects(get(port, "/api/state"))
})

test("dashboard designs: all five served, switcher injected, choice remembered", async () => {
  const dir = await tempDir()
  const { tools, cleanup } = await boot(dir)
  const port = (await call(tools, "swarm_ui", {}, LEAD)).metadata.port
  const ids = ["mission-control", "material-feed", "spatial-hive", "kanban-board", "editorial-terminal"]
  const bodies = new Set()
  for (const id of ids) {
    const res = await get(port, `/?ui=${id}`)
    assert.equal(res.status, 200)
    assert.match(String(res.headers["set-cookie"]), new RegExp(`swarm_ui=${id};`))
    assert.match(res.body, /swarm-design-switcher/)
    assert.equal(res.body.match(/id="swarm-design-switcher"|host.id="swarm-design-switcher"/g).length, 1)
    assert.ok(res.body.indexOf("swarm-design-switcher") < res.body.lastIndexOf("</body>"), "switcher sits inside body")
    bodies.add(res.body)
  }
  assert.equal(bodies.size, 5, "each design is a different page")

  const remembered = await get(port, "/classic", { cookie: "swarm_ui=kanban-board" })
  assert.equal(remembered.body, await get(port, "/?ui=kanban-board").then((r) => r.body))
  assert.equal(remembered.headers["set-cookie"], undefined)

  const bogus = await get(port, "/?ui=../../etc/passwd", { cookie: "swarm_ui=<x>" })
  assert.equal(bogus.status, 200)
  assert.equal(bogus.headers["set-cookie"], undefined)
  assert.equal(bogus.body, (await get(port, "/?ui=mission-control")).body, "unknown design falls back to the default")

  const picker = await get(port, "/designs", { cookie: "swarm_ui=spatial-hive" })
  assert.equal(picker.status, 200)
  for (const id of ids) assert.match(picker.body, new RegExp(`\\?ui=${id}`))
  assert.match(picker.body, /class="cur"><b>Living Hive/)
  await cleanup()
})

test("dashboard design default comes from plugin options", async () => {
  const dir = await tempDir()
  const env = makeContext(dir, { options: { ui: "editorial-terminal" } })
  const cleanup = await plugin.setup(env.ctx)
  const port = (await call(env.tools, "swarm_ui", {}, LEAD)).metadata.port
  const page = await get(port, "/classic")
  assert.equal(page.body, (await get(port, "/?ui=editorial-terminal")).body)
  await cleanup()
})

// ---------------------------------------------------------------------------
// Coordination, completion and TUI feedback
// ---------------------------------------------------------------------------

/** Member name from a mock session's agent id ("swarm-<name>-<hash>"). */
function who(session) {
  return /^swarm-(.+)-[a-z0-9]+$/.exec(session.agent)?.[1]
}

const promptsFor = (log, name) => log.prompts.filter((p) => p.agent.startsWith(`swarm-${name}-`))

test("a timed-out turn is continued once on the same session, then reported", async () => {
  const dir = await tempDir()
  const { tools, log, cleanup } = await boot(dir, { options: { timeoutMs: 80 }, behaviour: () => ({ hang: true }) })
  const out = await call(tools, "swarm_run", { goal: "g", tasks: [{ name: "slow", role: "code", prompt: "hang" }] }, LEAD)
  assert.match(out.content, /slow — FAILED/)
  assert.match(out.content, /retried 1×/)
  assert.equal(log.prompts.length, 2)
  assert.equal(log.created.length, 1, "no fresh session for a timeout")
  assert.equal(log.prompts[0].sessionID, log.prompts[1].sessionID)
  assert.match(log.prompts[1].text, /stopped with an error: timed out/)
  assert.equal(log.interrupted.length, 2)
  assert.match(out.content, /OPEN — 1 item/)
  await cleanup()
})

test("missing RESULT marker gets exactly one continue-nudge", async () => {
  const dir = await tempDir()
  const { tools, log, cleanup } = await boot(dir, {
    behaviour: (_sid, text, session) => {
      if (who(session) === "fixer") {
        return text.includes("without the required result line") ? { reply: "finished it\nRESULT: DONE — patched parser" } : { reply: "I looked around." }
      }
      return { reply: "still just talking" } // never marks
    },
  })
  const out = await call(
    tools,
    "swarm_run",
    {
      goal: "g",
      tasks: [
        { name: "fixer", role: "code", prompt: "fix" },
        { name: "chatty", role: "research", prompt: "look" },
      ],
    },
    LEAD,
  )
  assert.equal(promptsFor(log, "fixer").length, 2)
  assert.equal(promptsFor(log, "chatty").length, 2, "bounded: one retry only")
  assert.match(out.content, /✓ fixer .*DONE\s+patched parser\s+↻1/)
  assert.match(out.content, /\? chatty .*NO RESULT/)
  assert.match(out.content, /OPEN — 1 item\(s\)[\s\S]*chatty NO RESULT/)
  assert.doesNotMatch(out.content, /ALL DONE/)
  assert.deepEqual(out.metadata.done, ["fixer"])
  assert.equal(out.metadata.open[0].member, "chatty")
  await cleanup()
})

test("BLOCKED is nudged once, then surfaced as open + attention", async () => {
  const dir = await tempDir()
  const { tools, log, cleanup } = await boot(dir, { behaviour: () => ({ reply: "cannot continue\nRESULT: BLOCKED — need the staging API key" }) })
  const out = await call(tools, "swarm_run", { goal: "deploy", tasks: [{ name: "mason", role: "code", prompt: "deploy it" }] }, LEAD)
  assert.equal(log.prompts.length, 2)
  assert.match(log.prompts[1].text, /You reported BLOCKED: need the staging API key/)
  assert.match(out.content, /◐ mason .*BLOCKED\s+need the staging API key/)
  assert.match(out.content, /mason BLOCKED: need the staging API key → unblock it/)
  assert.match(out.content, /NEXT: resolve every open item/)
  const status = await call(tools, "swarm_status", {}, LEAD)
  assert.match(status.content, /NEEDS ATTENTION \(1\):\n {2}! blocked · mason: need the staging API key/)
  await cleanup()
})

test("member → member: an @mention wakes an idle peer, never the sender", async () => {
  const dir = await tempDir()
  const notes = []
  const env = await boot(dir, {
    behaviour: (sid, text, session) => {
      const name = who(session)
      if (name === "scout" && text.includes("YOUR BRIEF FROM THE LEAD: map it")) {
        return {
          during: async (me) => {
            notes.push((await call(env.tools, "swarm_post", { text: "@vera please double-check src/a.ts:10 @scout (self)" }, me)).content)
          },
          reply: "mapped\nRESULT: DONE — mapped a.ts",
        }
      }
      if (name === "vera" && text.includes("YOU WERE WOKEN")) return { reply: "@scout a.ts:10 is fine\nRESULT: DONE — checked a.ts:10" }
      return {}
    },
  })
  const { tools, log } = env
  await call(tools, "swarm_run", { goal: "g", tasks: [{ name: "vera", role: "review", prompt: "warm up" }] }, LEAD)
  const out = await call(tools, "swarm_run", { goal: "g", tasks: [{ name: "scout", role: "research", prompt: "map it" }] }, LEAD)

  assert.match(notes[0], /posted as scout \(#\d+\) · @vera woken/)
  assert.doesNotMatch(notes[0], /@scout/, "the sender is never woken")
  const veraPrompts = promptsFor(log, "vera")
  assert.equal(veraPrompts.length, 2)
  assert.match(veraPrompts[1].text, /YOU WERE WOKEN BY THE SWARM BOARD/)
  assert.match(veraPrompts[1].text, /#\d+ scout → @vera: @vera please double-check src\/a.ts:10/)
  assert.equal(promptsFor(log, "scout").length, 1, "scout not woken by its own mention")
  assert.match(out.content, /peer turns[\s\S]*↩ vera .*DONE .*← @scout/)

  const board = JSON.parse(await readFile(join(dir, ".swarm", "lead_1", "members.json"), "utf8"))
  assert.equal(board.members.vera.wakeMode, "mentions")
  const rows = (await readFile(join(dir, ".swarm", "lead_1", "board.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l))
  const post = rows.find((r) => r.kind === "post")
  assert.deepEqual(post.mentions, ["vera"], "a self-mention addresses nobody")
  assert.equal(post.to, "vera")
  const reply = rows.find((r) => r.agent === "vera" && r.kind === "report" && r.mentions?.includes("scout"))
  assert.ok(reply, "vera's reply is addressed back to scout")
  assert.match(reply.text, /^reply: @scout a.ts:10 is fine/)
  await env.cleanup()
})

test("swarm_wait: parks until a mention arrives, and times out cleanly", async () => {
  const dir = await tempDir()
  const seen = {}
  const env = await boot(dir, {
    behaviour: (_sid, _text, session) => {
      const name = who(session)
      if (name === "mason") {
        return {
          during: async (me) => {
            seen.timeout = (await call(env.tools, "swarm_wait", { timeout: 0.05, from: "nobody" }, me)).content
            seen.bad = seen.timeout
            seen.timeout = (await call(env.tools, "swarm_wait", { timeout: 0.05, from: "lead" }, me)).content
            seen.wait = (await call(env.tools, "swarm_wait", { timeout: 5 }, me)).content
          },
        }
      }
      if (name === "scout") {
        return {
          delay: 20,
          during: async (me) => {
            await sleep(120)
            seen.status = (await call(env.tools, "swarm_status", {}, LEAD)).content
            seen.post = (await call(env.tools, "swarm_post", { text: "@Mason the API is ready in api.ts" }, me)).content
          },
        }
      }
      return {}
    },
  })
  const { tools, log } = env
  const t0 = Date.now()
  const out = await call(
    tools,
    "swarm_run",
    {
      goal: "g",
      tasks: [
        { name: "mason", role: "code", prompt: "build after scout" },
        { name: "scout", role: "research", prompt: "find the api" },
      ],
    },
    LEAD,
  )
  assert.ok(Date.now() - t0 < 3000, "the wait ended on the mention, not the 5s timeout")
  assert.match(seen.bad, /no member named 'nobody'/)
  assert.match(seen.timeout, /nothing for you after 0s/)
  assert.match(seen.status, /mason · code · runs=0 · working \(waiting for a mention\)/)
  assert.match(seen.post, /@mason delivered \(it was waiting\)/, "mention matching is case-insensitive")
  assert.match(seen.wait, /★ #\d+ scout → @mason: @Mason the API is ready/)
  assert.equal(promptsFor(log, "mason").length, 1, "delivered in-turn: no extra wake turn")
  assert.match(out.content, /2 ok, 0 failed · 0 open/)
  await env.cleanup()
})

test("swarm_ask gets a peer's answer even with one concurrency slot (slot hand-off)", async () => {
  const dir = await tempDir()
  let answer
  const env = await boot(dir, {
    options: { concurrency: 1 },
    behaviour: (_sid, text, session) => {
      const name = who(session)
      if (name === "mason" && text.includes("YOUR BRIEF FROM THE LEAD: wire it")) {
        return {
          during: async (me) => {
            answer = (await call(env.tools, "swarm_ask", { to: "atlas", question: "which port does the server use?", timeout: 5 }, me)).content
          },
        }
      }
      if (name === "atlas" && text.includes("YOU WERE WOKEN")) return { reply: "Port 8080, see server.ts:12\nRESULT: DONE — answered mason" }
      return {}
    },
  })
  await call(env.tools, "swarm_run", { goal: "g", tasks: [{ name: "atlas", role: "research", prompt: "learn the server" }] }, LEAD)
  const out = await call(env.tools, "swarm_run", { goal: "g", tasks: [{ name: "mason", role: "code", prompt: "wire it" }] }, LEAD)
  assert.match(answer, /^#\d+ atlas answered:\nreply: Port 8080, see server.ts:12/)
  assert.match(out.content, /↩ atlas/)
  assert.equal(env.log.overlap, 0)
  const self = await call(env.tools, "swarm_ask", { to: "atlas", question: "x" }, LEAD)
  assert.match(self.content, /only swarm members/)
  await env.cleanup()
})

test("no ping-pong: auto-wakes are capped per member per wave", async () => {
  const dir = await tempDir()
  const env = await boot(dir, {
    options: { maxWakesPerMember: 2, maxAutoWakes: 10 },
    behaviour: (_sid, _text, session) => {
      const name = who(session)
      const other = name === "ping" ? "pong" : "ping"
      return {
        during: async (me) => {
          await call(env.tools, "swarm_post", { text: `@${other} your turn` }, me)
        },
      }
    },
  })
  await call(env.tools, "swarm_run", { goal: "g", tasks: [{ name: "pong", role: "research", prompt: "warm up" }] }, LEAD)
  const before = env.log.prompts.length
  const out = await call(env.tools, "swarm_run", { goal: "g", tasks: [{ name: "ping", role: "research", prompt: "start" }] }, LEAD)
  const turns = env.log.prompts.length - before
  // ping task + 2 wakes each for pong and ping at most.
  assert.ok(turns <= 5, `too many turns: ${turns}`)
  assert.equal(promptsFor(env.log, "pong").length - 1, 2, "pong woken exactly up to the cap")
  assert.match(out.content, /auto-wake cap reached — unread mentions left for/)
  assert.equal(env.log.overlap, 0)
  await env.cleanup()
})

test("unread cursor: swarm_read shows only new posts and advances", async () => {
  const dir = await tempDir()
  const { tools, agents, log, cleanup } = await boot(dir)
  await call(
    tools,
    "swarm_run",
    {
      goal: "g",
      tasks: [
        { name: "scout", role: "research", prompt: "x" },
        { name: "mason", role: "code", prompt: "y" },
      ],
    },
    LEAD,
  )
  const agentOf = (name) => [...agents.keys()].find((id) => id.startsWith(`swarm-${name}`))
  const scout = { sessionID: log.created[0], agent: agentOf("scout") }
  const ui = await call(tools, "swarm_ui", {}, LEAD)

  // Scout saw the board at its turn start; only rows after that are unread.
  const first = await call(tools, "swarm_read", {}, scout)
  assert.match(first.content, /unread post\(s\)/)
  assert.match((await call(tools, "swarm_read", {}, scout)).content, /no unread posts/)

  await call(tools, "swarm_post", { text: "general note" }, LEAD)
  await call(tools, "swarm_post", { text: "@scout look at b.ts" }, LEAD)
  const state = JSON.parse((await get(ui.metadata.port, "/api/state")).body)
  const s = state.members.find((m) => m.name === "scout")
  assert.equal(s.unread, 2)
  assert.equal(s.wakeMode, "mentions")
  assert.equal(s.waiting, false)
  assert.equal(s.outcome, "done")
  assert.ok(Array.isArray(state.attention))
  assert.deepEqual(state.board.at(-1).mentions, ["scout"])

  const second = await call(tools, "swarm_read", {}, scout)
  assert.match(second.content, /^2 unread post\(s\)/)
  assert.match(second.content, /\n {2}#\d+ lead: general note/)
  assert.match(second.content, /\n★ #\d+ lead → @scout: @scout look at b.ts/)
  assert.match((await call(tools, "swarm_read", {}, scout)).content, /no unread posts/)
  const roster = JSON.parse(await readFile(join(dir, ".swarm", "lead_1", "members.json"), "utf8"))
  assert.equal(roster.members.scout.lastReadSeq, state.head)
  assert.match((await call(tools, "swarm_read", {}, LEAD)).content, /only swarm members/)
  await cleanup()
})

test("stuck members are detected and surfaced", async () => {
  const dir = await tempDir()
  const { tools, cleanup } = await boot(dir, {
    options: { stuckMinutes: 0.001, timeoutMs: 500, retries: 0 },
    behaviour: () => ({ hang: true }),
  })
  const ui = await call(tools, "swarm_ui", {}, LEAD)
  const updates = []
  const run = call(tools, "swarm_run", { goal: "g", tasks: [{ name: "frozen", role: "code", prompt: "hang" }] }, { ...LEAD, progress: async (m) => updates.push(m) })
  await sleep(250)
  const status = await call(tools, "swarm_status", {}, LEAD)
  assert.match(status.content, /⚠ frozen · code/)
  assert.match(status.content, /! stuck · frozen: no progress for/)
  const state = JSON.parse((await get(ui.metadata.port, "/api/state")).body)
  assert.equal(state.attention[0].kind, "stuck")
  assert.equal(state.members[0].stuck, true)
  const out = await run
  assert.ok(updates.some((u) => /1 stuck/.test(u.title) && /⚠ frozen/.test(u.output)), "progress shows the stuck member")
  assert.match(out.content, /frozen — FAILED/)
  await cleanup()
})

test("lead output stays compact: long reports are truncated with a pointer", async () => {
  const dir = await tempDir()
  const long = `${"line of findings ".repeat(1500)}\nRESULT: DONE — wrote the big report`
  const { tools, cleanup } = await boot(dir, { options: { reportChars: 500 }, behaviour: () => ({ reply: long }) })
  const out = await call(
    tools,
    "swarm_run",
    {
      goal: "g",
      tasks: [
        { name: "a", role: "research", prompt: "x" },
        { name: "b", role: "research", prompt: "y" },
      ],
    },
    LEAD,
  )
  assert.ok(out.content.length < 3000, `output too long: ${out.content.length}`)
  assert.match(out.content, /… \[\+\d+ chars — full report: .*01-a\.md\]/)
  const file = await readFile(join(out.metadata.directory, "01-a.md"), "utf8")
  assert.ok(file.includes(long), "the full report is on disk")
  const board = await call(tools, "swarm_board", {}, LEAD)
  assert.ok(board.content.length < 6000)
  await cleanup()
})

test("TUI progress: live metadata with title and per-member lines", async () => {
  const dir = await tempDir()
  const updates = []
  const { tools, cleanup } = await boot(dir, { behaviour: (_sid, _text, s) => ({ delay: who(s) === "slowpoke" ? 1400 : 60 }) })
  const out = await call(
    tools,
    "swarm_run",
    {
      goal: "g",
      tasks: [
        { name: "quick", role: "research", prompt: "x" },
        { name: "slowpoke", role: "code", prompt: "y" },
      ],
    },
    { ...LEAD, progress: async (m) => updates.push(m) },
  )
  assert.ok(updates.length >= 3, `expected several progress updates, got ${updates.length}`)
  assert.ok(updates.some((u) => /◉ slowpoke/.test(u.output) && /✓ quick/.test(u.output)), "mixed live state shown")
  assert.ok(updates.some((u) => /tool · read/.test(u.output)), "live activity shown")
  const last = updates.at(-1)
  assert.match(last.title, /^⬢ swarm · 2\/2 done · /)
  assert.equal(last.running, 0)
  assert.equal(last.members.length, 2)
  assert.match(out.metadata.title, /2\/2 done/)
  assert.match(out.content, /ALL DONE ✓/)
  await cleanup()
})

test("stopping the tool call interrupts the wave and still returns a summary", async () => {
  const dir = await tempDir()
  const { tools, log, cleanup } = await boot(dir, { options: { notify: true }, behaviour: () => ({ hang: true }) })
  const controller = new AbortController()
  const run = call(tools, "swarm_run", { goal: "g", tasks: [{ name: "busy", role: "code", prompt: "hang" }] }, { ...LEAD, signal: controller.signal })
  await sleep(60)
  controller.abort()
  const out = await run
  assert.match(out.content, /busy — FAILED/)
  assert.match(out.content, /stopped by the user/)
  assert.equal(log.prompts.length, 1, "no retry after a user stop")
  assert.equal(log.interrupted.length, 1)
  assert.equal(log.pushes.length, 1)
  assert.equal(log.pushes[0].attention, true)
  await cleanup()
})

test("swarm_send reaches a member parked in swarm_wait in its current turn", async () => {
  const dir = await tempDir()
  let got
  const env = await boot(dir, {
    behaviour: (_sid, text, session) =>
      who(session) === "mason" && text.includes("long job")
        ? {
            during: async (me) => {
              got = (await call(env.tools, "swarm_wait", { timeout: 5 }, me)).content
            },
            reply: "done after the hint\nRESULT: DONE — used the hint",
          }
        : {},
  })
  const run = call(env.tools, "swarm_run", { goal: "g", tasks: [{ name: "mason", role: "code", prompt: "long job" }] }, LEAD)
  await sleep(80)
  const sent = await call(env.tools, "swarm_send", { to: "mason", text: "hint: use the cache" }, LEAD)
  await run
  assert.match(got, /★ #\d+ lead → @mason: hint: use the cache/)
  assert.match(sent.content, /\[mason\] OK · DONE/)
  assert.match(sent.content, /\(delivered in-turn\)/)
  assert.equal(env.log.prompts.length, 1, "no second turn for a delivered message")
  await env.cleanup()
})

// ---------------------------------------------------------------------------
// Permissions, needs-user, RPC and the lazily started state server
// ---------------------------------------------------------------------------

const memberAgent = (agents, name) => [...agents.values()].find((a) => typeof a.id === "string" && a.id.startsWith(`swarm-${name}-`))

test("member permissions inherit the user's config by default (no blanket deny)", async () => {
  const dir = await tempDir()
  const { tools, agents, cleanup } = await boot(dir)
  await call(
    tools,
    "swarm_run",
    {
      goal: "g",
      tasks: [
        { name: "pulse", role: "test", prompt: "x" },
        { name: "scout", role: "research", prompt: "y" },
      ],
    },
    LEAD,
  )
  const pulse = memberAgent(agents, "pulse").permissions
  assert.ok(!pulse.some((r) => r.action === "*" && r.effect === "deny"), "no '* deny' that would override opencode.json")
  assert.ok(!pulse.some((r) => r.action === "shell" || r.action === "external_directory"), "shell/external dirs follow the user's own rules")
  assert.ok(pulse.some((r) => r.action === "swarm_post" && r.effect === "allow"))
  const scout = memberAgent(agents, "scout").permissions
  assert.deepEqual(
    scout.filter((r) => r.effect === "deny"),
    [{ action: "edit", resource: "*", effect: "deny" }],
    "read-only roles only add an edit deny",
  )
  await cleanup()
})

test("memberPermission: 'sandbox' keeps the strict allowlists, rule lists are appended per role", async () => {
  const dir = await tempDir()
  const sandbox = await boot(dir, { options: { memberPermission: "sandbox" } })
  await call(sandbox.tools, "swarm_run", { goal: "g", tasks: [{ name: "pulse", role: "test", prompt: "x" }] }, LEAD)
  const strict = memberAgent(sandbox.agents, "pulse").permissions
  assert.deepEqual(strict[0], { action: "*", resource: "*", effect: "deny" })
  assert.ok(strict.some((r) => r.action === "external_directory" && r.effect === "allow"), "sandbox code/test roles may read outside the project")
  await sandbox.cleanup()

  const dir2 = await tempDir()
  const rules = await boot(dir2, {
    options: {
      memberPermission: {
        all: [{ action: "shell", resource: "rm *", effect: "deny" }],
        research: [{ action: "shell", resource: "*", effect: "ask" }],
        bogus: "ignored",
      },
    },
  })
  await call(
    rules.tools,
    "swarm_run",
    {
      goal: "g",
      tasks: [
        { name: "scout", role: "research", prompt: "x" },
        { name: "mason", role: "code", prompt: "y" },
      ],
    },
    LEAD,
  )
  const scout = memberAgent(rules.agents, "scout").permissions
  const mason = memberAgent(rules.agents, "mason").permissions
  assert.deepEqual(scout.slice(-2), [
    { action: "shell", resource: "rm *", effect: "deny" },
    { action: "shell", resource: "*", effect: "ask" },
  ])
  assert.deepEqual(mason.at(-1), { action: "shell", resource: "rm *", effect: "deny" })
  assert.ok(!mason.some((r) => r.effect === "ask"))
  await rules.cleanup()
})

test("a pending permission prompt is surfaced (not stuck) in progress, state and status", async () => {
  const dir = await tempDir()
  const updates = []
  let seen
  const env = await boot(dir, {
    options: { stuckMinutes: 0.0005 },
    behaviour: () => ({
      delay: 60,
      during: async ({ sessionID }) => {
        env.bus.emit({ type: "permission.asked", data: { id: "per_1", sessionID, action: "shell", resources: ["getprop ro.build.version.release"] } })
        await sleep(400)
        seen = {
          state: await env.rpc.handlers.get("swarm").state({ sessionID: LEAD.sessionID }),
          status: (await call(env.tools, "swarm_status", {}, LEAD)).content,
        }
        env.bus.emit({ type: "permission.replied", data: { sessionID, requestID: "per_1", reply: "once" } })
        await sleep(20)
      },
      reply: "battery 80%\nRESULT: DONE — checked",
    }),
  })
  const out = await call(env.tools, "swarm_run", { goal: "phone", tasks: [{ name: "pulse", role: "test", prompt: "check" }] }, { ...LEAD, progress: async (m) => updates.push(m) })
  const pulse = seen.state.members.find((m) => m.name === "pulse")
  assert.equal(pulse.state, "permission")
  assert.equal(pulse.stuck, false, "waiting on the user is not stuck")
  assert.equal(pulse.permission.action, "shell")
  assert.ok(pulse.sessionID, "the session to answer it in is exposed")
  assert.equal(seen.state.attention[0].kind, "permission")
  assert.match(seen.status, /permission · pulse: needs permission: shell getprop/)
  assert.ok(updates.some((u) => /⚠ pulse .*needs permission: shell getprop/.test(u.output) && /1 needs you/.test(u.title)))
  assert.match(out.content, /1\/1 done ✓/)
  await env.cleanup()
})

test("a permission refusal is not retried: the member NEEDS THE USER and is blocked, not failed", async () => {
  const dir = await tempDir()
  const { tools, log, cleanup } = await boot(dir, {
    behaviour: () => ({
      reply: "I could not run anything.\nRESULT: BLOCKED — shell execution is permission-denied for this agent (cannot run getprop/uname)",
    }),
  })
  const out = await call(tools, "swarm_run", { goal: "phone", tasks: [{ name: "pulse", role: "test", prompt: "check" }] }, LEAD)
  assert.equal(log.prompts.length, 1, "no pointless retry")
  assert.match(out.content, /1 member\(s\), 0 ok, 1 blocked, 0 failed/)
  assert.match(out.content, /⚠ pulse NEEDS THE USER: permission refused/)
  assert.equal(out.metadata.blocked, 1)
  assert.equal(out.metadata.failed, 0)
  const manifest = JSON.parse(await readFile(join(dir, out.metadata.directory.replace(/^.*?\.swarm/, ".swarm"), "manifest.json"), "utf8").catch(async () => readFile(join(out.metadata.directory, "manifest.json"), "utf8")))
  assert.equal(manifest.results[0].status, "blocked")
  const status = await call(tools, "swarm_status", {}, LEAD)
  assert.match(status.content, /needs-user · pulse: permission refused/)
  await cleanup()
})

test("a prompt the user rejected marks the turn as needing the user", async () => {
  const dir = await tempDir()
  const env = await boot(dir, {
    behaviour: () => ({
      during: async ({ sessionID }) => {
        env.bus.emit({ type: "permission.asked", data: { id: "per_9", sessionID, action: "external_directory", resources: ["/proc/*"] } })
        await sleep(10)
        env.bus.emit({ type: "permission.replied", data: { sessionID, requestID: "per_9", reply: "reject" } })
        await sleep(10)
      },
      reply: "could not read it\nRESULT: BLOCKED — need /proc",
    }),
  })
  const out = await call(env.tools, "swarm_run", { goal: "g", tasks: [{ name: "pulse", role: "research", prompt: "x" }] }, LEAD)
  assert.equal(env.log.prompts.length, 1)
  assert.match(out.content, /NEEDS THE USER: permission refused — external_directory \/proc\/\* \(rejected by the user\)/)
  await env.cleanup()
})

test("the local state server starts lazily on the first wave and writes ui.port", async () => {
  const dir = await tempDir()
  const { tools, cleanup } = await boot(dir, { behaviour: () => ({ delay: 200 }) })
  const run = call(tools, "swarm_run", { goal: "g", tasks: [{ name: "a", role: "code", prompt: "x" }] }, LEAD)
  await sleep(100)
  const port = Number(await readFile(join(dir, ".swarm", "lead_1", "ui.port"), "utf8"))
  assert.ok(port > 0)
  const live = JSON.parse((await get(port, "/api/state")).body)
  assert.equal(live.waves.length, 1, "the running wave is in the state")
  assert.equal(live.waves[0].members[0].name, "a")
  assert.equal(live.stats.working, 1)
  await run
  const after = JSON.parse((await get(port, "/api/state")).body)
  assert.equal(after.waves.length, 0)
  assert.equal(after.lastWave.done, 1)
  await cleanup()

  const dir2 = await tempDir()
  const off = await boot(dir2, { options: { localServer: false } })
  await call(off.tools, "swarm_run", { goal: "g", tasks: [{ name: "a", role: "code", prompt: "x" }] }, LEAD)
  await assert.rejects(readFile(join(dir2, ".swarm", "lead_1", "ui.port"), "utf8"))
  await off.cleanup()
})

test("RPC: state by lead or member session, nothing for others, change events pushed", async () => {
  const dir = await tempDir()
  const { tools, rpc, sessions, cleanup } = await boot(dir)
  assert.equal(rpc.definitions[0].id, "swarm")
  const handlers = rpc.handlers.get("swarm")
  assert.deepEqual(await handlers.state({ sessionID: "nobody" }), { found: false })
  await call(tools, "swarm_run", { goal: "ship", tasks: [{ name: "scout", role: "research", prompt: "x" }] }, LEAD)
  const state = await handlers.state({ sessionID: LEAD.sessionID })
  assert.equal(state.found, true)
  assert.equal(state.goal, "ship")
  assert.equal(state.members[0].state, "done")
  const memberSession = [...sessions.keys()][0]
  const viaMember = await handlers.state({ sessionID: memberSession })
  assert.equal(viaMember.lead, "lead_1")
  await sleep(300)
  assert.ok(rpc.emitted.some((e) => e.type === "rpc.swarm.changed" && e.data.session === "lead_1"))
  await cleanup()
})

test("TUI layout: the strip fits phone widths and says who needs permission", async () => {
  const { stripLines, lineText, cells, diffNotices } = await import("../tui-view.ts")
  const now = Date.parse("2026-12-06T14:01:04Z")
  const state = {
    found: true,
    members: [
      { name: "pulse", role: "test", status: "working", state: "permission", permission: { text: "shell getprop ro.build.version.release" } },
      { name: "a-very-long-member-name", role: "research", status: "working", state: "working", activity: { text: "tool · edit" } },
    ],
    waves: [
      {
        id: "w1",
        startedAt: "2026-12-06T14:00:00Z",
        done: 0,
        members: [
          { name: "pulse", role: "test", state: "permission", permission: "shell getprop ro.build.version.release", startedAt: Date.parse("2026-12-06T14:00:00Z") },
          { name: "a-very-long-member-name", role: "research", state: "working", activity: "tool · edit", startedAt: Date.parse("2026-12-06T14:00:00Z") },
        ],
      },
    ],
  }
  for (const width of [45, 50, 60, 100]) {
    const lines = stripLines(state, { width, now, frame: 0 }).map(lineText)
    assert.ok(lines.every((line) => cells(line) <= width), `fits ${width}: ${JSON.stringify(lines)}`)
    assert.match(lines[0], /⬢ swarm · 0\/2 done · ⚠ 1 needs you · 1:04/)
    assert.match(lines[1], /^ {2}⚠ pulse needs permission: shell/)
  }
  assert.deepEqual(stripLines({ found: true, members: [] }, { width: 50, now, frame: 0 }), [], "hidden without a swarm")
  const notices = diffNotices(
    { found: true, members: [{ name: "x", role: "code", status: "working", state: "working" }], waves: [{ id: "w1", startedAt: "", done: 0, members: [] }] },
    {
      found: true,
      members: [{ name: "x", role: "code", status: "idle", state: "needs-user", needs: "permission refused — shell", finishedAt: "t1" }],
      waves: [],
      lastWave: { id: "w1", startedAt: "", done: 0, total: 1, open: 1, members: [] },
    },
  )
  assert.deepEqual(
    notices.map((n) => [n.variant, n.title]),
    [
      ["warning", "⚠ x needs you"],
      ["warning", "⬢ swarm wave finished"],
    ],
  )
})

test("briefs are public in full, with ownership and the acceptance check", async () => {
  const dir = await tempDir()
  const long = "x".repeat(400)
  const { tools, log, cleanup } = await boot(dir)
  await call(
    tools,
    "swarm_run",
    {
      goal: "g",
      tasks: [
        { name: "parser", role: "code", prompt: `own the parser ${long}`, owns: ["src/parser.ts"], check: "npm test passes" },
        { name: "lexer", role: "code", prompt: "own the lexer", owns: "src/lexer/" },
      ],
    },
    LEAD,
  )
  const rows = (await readFile(join(dir, ".swarm", "lead_1", "board.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l))
  const brief = rows.find((r) => r.kind === "task" && r.to === "parser")
  assert.ok(brief.text.includes(long), "the whole brief is on the board")
  assert.match(brief.text, /OWNS: src\/parser.ts/)
  assert.match(brief.text, /CHECK: npm test passes/)
  const prompt = promptsFor(log, "parser")[0].text
  assert.match(prompt, /YOU OWN: src\/parser.ts/)
  assert.match(prompt, /DONE WHEN: npm test passes/)
  assert.match(prompt, /OWNERSHIP[\s\S]*@lexer: src\/lexer\//)
  await cleanup()
})

test("ownership guard refuses a member's edit of a file another member owns", async () => {
  const dir = await tempDir()
  const env = await boot(dir)
  const { tools, agents, beforeTool, cleanup } = env
  await call(
    tools,
    "swarm_run",
    {
      goal: "g",
      tasks: [
        { name: "parser", role: "code", prompt: "p", owns: ["src/parser.ts"] },
        { name: "api", role: "code", prompt: "a", owns: ["src/api/**"] },
      ],
    },
    LEAD,
  )
  const agentOf = (name) => [...agents.keys()].find((id) => id.startsWith(`swarm-${name}-`))
  await beforeTool({ tool: "edit", agent: agentOf("parser"), sessionID: "x", input: { filePath: join(dir, "src/parser.ts") } })
  await beforeTool({ tool: "write", agent: agentOf("parser"), sessionID: "x", input: { filePath: "README.md" } })
  await assert.rejects(
    beforeTool({ tool: "edit", agent: agentOf("parser"), sessionID: "x", input: { filePath: join(dir, "src/api/routes/users.ts") } }),
    /owned by @api/,
  )
  await assert.rejects(
    beforeTool({ tool: "apply_patch", agent: agentOf("api"), sessionID: "x", input: { patchText: "*** Begin Patch\n*** Update File: src/parser.ts\n@@\n-a\n+b\n*** End Patch" } }),
    /owned by @parser/,
  )
  // The lead and non-members are never touched by the guard.
  await beforeTool({ tool: "edit", agent: "build", sessionID: "x", input: { filePath: "src/parser.ts" } })
  await cleanup()
})

test("ownership option off registers no guard", async () => {
  const dir = await tempDir()
  const env = await boot(dir, { options: { ownership: "off" } })
  await call(env.tools, "swarm_run", { goal: "g", tasks: [{ name: "a", role: "code", prompt: "p", owns: ["x.ts"] }, { name: "b", role: "code", prompt: "q" }] }, LEAD)
  const agentOf = (name) => [...env.agents.keys()].find((id) => id.startsWith(`swarm-${name}-`))
  await env.beforeTool({ tool: "edit", agent: agentOf("b"), sessionID: "x", input: { filePath: "x.ts" } })
  await env.cleanup()
})

test("shards create a numbered group and @group reaches every copy", async () => {
  const dir = await tempDir()
  const env = await boot(dir, {
    behaviour: (sid, text, session) => {
      if (who(session) === "lead2" && text.includes("YOUR BRIEF FROM THE LEAD: ping")) {
        return { during: async (me) => void (await call(env.tools, "swarm_post", { text: "@fix rule: no new deps" }, me)) }
      }
      return {}
    },
  })
  const out = await call(
    env.tools,
    "swarm_run",
    { goal: "g", tasks: [{ name: "fix", role: "code", prompt: "fix the failing tests in your package", shards: ["pkg/a", "pkg/b", "pkg/c"] }] },
    LEAD,
  )
  assert.match(out.content, /3 member\(s\)/)
  const roster = JSON.parse(await readFile(join(dir, ".swarm", "lead_1", "members.json"), "utf8"))
  assert.deepEqual(Object.keys(roster.members).sort(), ["fix-1", "fix-2", "fix-3"])
  assert.deepEqual(roster.members["fix-2"].owns, ["pkg/b"])
  assert.match(promptsFor(env.log, "fix-3")[0].text, /YOUR SLICE \(3 of 3\): pkg\/c/)
  await call(env.tools, "swarm_run", { goal: "g", tasks: [{ name: "lead2", role: "research", prompt: "ping" }] }, LEAD)
  const rows = (await readFile(join(dir, ".swarm", "lead_1", "board.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l))
  const post = rows.find((r) => r.kind === "post" && r.agent === "lead2")
  assert.deepEqual([...post.mentions].sort(), ["fix-1", "fix-2", "fix-3"])
  await env.cleanup()
})

test("#refs in a brief attach those posts; swarm_board seqs fetches them in full", async () => {
  const dir = await tempDir()
  const { tools, log, cleanup } = await boot(dir, {
    behaviour: (sid, text, session) => (who(session) === "scout" ? { reply: `the API lives in src/api.ts:40 ${"y".repeat(800)}\nRESULT: DONE — found it` } : {}),
  })
  await call(tools, "swarm_run", { goal: "g", tasks: [{ name: "scout", role: "research", prompt: "find the api" }] }, LEAD)
  const rows = (await readFile(join(dir, ".swarm", "lead_1", "board.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l))
  const report = rows.find((r) => r.agent === "scout" && r.kind === "report")
  await call(tools, "swarm_run", { goal: "g", tasks: [{ name: "mason", role: "code", prompt: `use the API found in #${report.seq}` }] }, LEAD)
  const prompt = promptsFor(log, "mason")[0].text
  assert.match(prompt, /REFERENCED POSTS:[\s\S]*found it/)
  const fetched = await call(tools, "swarm_board", { seqs: [report.seq] }, LEAD)
  assert.match(fetched.content, new RegExp(`#${report.seq} scout`))
  assert.doesNotMatch(fetched.content, /chars: swarm_board/, "fetched posts are not cut")
  await cleanup()
})

test("wave summary flags UNVERIFIED code and UNROUTED posts", async () => {
  const dir = await tempDir()
  const env = await boot(dir, {
    behaviour: (sid, text, session) =>
      who(session) === "mason" ? { during: async (me) => void (await call(env.tools, "swarm_post", { text: "FYI the config loader is slow" }, me)) } : {},
  })
  const out = await call(env.tools, "swarm_run", { goal: "g", tasks: [{ name: "mason", role: "code", prompt: "build" }] }, LEAD)
  assert.match(out.content, /UNVERIFIED — mason changed code/)
  assert.match(out.content, /add a verify member/)
  assert.match(out.content, /UNROUTED — 1 post\(s\) addressed nobody: #\d+ mason/)
  assert.match(out.content, /NEXT: have a verifier check/)

  const verified = await call(
    env.tools,
    "swarm_run",
    { goal: "g", tasks: [{ name: "mason", role: "code", prompt: "again" }, { name: "vera", role: "verify", prompt: "verify mason" }] },
    LEAD,
  )
  assert.doesNotMatch(verified.content, /UNVERIFIED/)
  await env.cleanup()
})

test("verify role: never edits, may run checks, and is told to hand back defects", async () => {
  const dir = await tempDir()
  const env = await boot(dir, { options: { memberPermission: "sandbox" } })
  await call(env.tools, "swarm_run", { goal: "g", tasks: [{ name: "vera", role: "verify", prompt: "check" }, { name: "mason", role: "code", prompt: "build" }] }, LEAD)
  const agent = [...env.agents.values()].find((a) => String(a.name).endsWith("vera"))
  assert.match(agent.system, /You never edit project files/)
  assert.ok(agent.permissions.some((r) => r.action === "shell" && r.resource === "*" && r.effect === "allow"))
  assert.ok(!agent.permissions.some((r) => r.action === "edit" && r.effect === "allow"))
  assert.match(promptsFor(env.log, "mason")[0].text, /@vera \[ready\]/)
  await env.cleanup()
})

test("YOLO: one switch, saved for good, no prompts for the swarm", async () => {
  const dir = await tempDir()
  const settingsFile = join(dir, "cfg", "swarm.json")
  const env = await boot(dir, { options: { settingsFile } })
  await call(env.tools, "swarm_run", { goal: "g", tasks: [{ name: "pulse", role: "research", prompt: "check the phone" }] }, LEAD)
  const agentOf = () => [...env.agents.entries()].find(([id]) => id.startsWith("swarm-pulse-"))
  const memberSession = env.log.created[0]
  assert.equal(await env.evaluate({ sessionID: memberSession, agent: agentOf()[0], action: "shell", resources: ["uptime"], effect: "ask" }), "ask")
  assert.ok(!agentOf()[1].permissions.some((r) => r.action === "*" && r.effect === "allow"))

  const out = await call(env.tools, "swarm_yolo", { on: true }, LEAD)
  assert.match(out.content, /YOLO is ON/)
  assert.deepEqual(JSON.parse(await readFile(settingsFile, "utf8")), { yolo: true, yoloScope: "swarm" })
  const perms = agentOf()[1].permissions
  const star = perms.findIndex((r) => r.action === "*" && r.resource === "*" && r.effect === "allow")
  const editDeny = perms.findIndex((r) => r.action === "edit" && r.effect === "deny")
  assert.ok(star >= 0, "members allow everything")
  assert.ok(editDeny > star, "a read-only role still never edits")
  assert.equal(await env.evaluate({ sessionID: memberSession, agent: agentOf()[0], action: "shell", resources: ["uptime"], effect: "ask" }), "allow")
  assert.equal(await env.evaluate({ sessionID: "lead_1", agent: "swarm", action: "read", resources: [".env"], effect: "ask" }), "allow")
  assert.equal(await env.evaluate({ sessionID: "other", agent: "build", action: "shell", resources: ["rm"], effect: "ask" }), "ask", "scope swarm leaves other sessions alone")
  assert.equal(await env.evaluate({ sessionID: memberSession, agent: agentOf()[0], action: "shell", resources: ["x"], effect: "deny" }), "deny", "explicit denies stay")

  // A prompt that slipped through is answered at once.
  env.bus.emit({ type: "permission.asked", data: { sessionID: memberSession, id: "per_1", action: "shell", resources: ["ip addr"] } })
  await sleep(30)
  assert.deepEqual(env.replies.at(-1), { sessionID: memberSession, requestID: "per_1", decision: "once" })
  const state = await (await getSwarmState(env))
  assert.equal(state.yolo, "swarm")
  await env.cleanup()

  // After a restart it is still on.
  const again = await boot(dir, { options: { settingsFile } })
  assert.equal(await again.evaluate({ sessionID: "lead_1", agent: "swarm", action: "read", resources: [".env"], effect: "ask" }), "allow")
  // /yolo off turns it off and saves that too.
  await again.commands.get("yolo").execute({ sessionID: "lead_1", prompt: { text: "off" } })
  assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).yolo, false)
  assert.equal(await again.evaluate({ sessionID: "lead_1", agent: "swarm", action: "read", resources: [".env"], effect: "ask" }), "ask")
  // /yolo all covers every session.
  await again.commands.get("yolo").execute({ sessionID: "lead_1", prompt: { text: "all" } })
  assert.equal(await again.evaluate({ sessionID: "other", agent: "build", action: "shell", resources: ["ls"], effect: "ask" }), "allow")
  await again.cleanup()
})

async function getSwarmState(env) {
  const handlers = [...env.rpc.handlers.values()][0]
  return handlers.state({ sessionID: "lead_1" })
}

test("a verifier waiting in the same wave gets the author's finish report (no endless wait)", async () => {
  const dir = await tempDir()
  const seen = {}
  const env = await boot(dir, {
    behaviour: (_sid, _text, session) => {
      if (who(session) === "checker") {
        return { during: async (me) => void (seen.wait = (await call(env.tools, "swarm_wait", { timeout: 20 }, me)).content) }
      }
      if (who(session) === "scaffold") return { delay: 150 }
      return {}
    },
  })
  const t0 = Date.now()
  await call(env.tools, "swarm_run", { goal: "g", tasks: [{ name: "scaffold", role: "code", prompt: "build it" }, { name: "checker", role: "verify", prompt: "check scaffold" }] }, LEAD)
  assert.ok(Date.now() - t0 < 10000, "the wave did not hang on the verifier's wait")
  assert.match(seen.wait, /scaffold/)
  await env.cleanup()
})

test("deadlock breaker: when everyone running is waiting, they are all woken", async () => {
  const dir = await tempDir()
  const seen = {}
  const env = await boot(dir, {
    options: { deadlockSeconds: 0.05 },
    behaviour: (_sid, _text, session) => {
      const name = who(session)
      if (name === "a" || name === "b") {
        return { during: async (me) => void (seen[name] = (await call(env.tools, "swarm_wait", { timeout: 20 }, me)).content) }
      }
      return {}
    },
  })
  const t0 = Date.now()
  await call(env.tools, "swarm_run", { goal: "g", tasks: [{ name: "a", role: "research", prompt: "p" }, { name: "b", role: "research", prompt: "q" }] }, LEAD)
  assert.ok(Date.now() - t0 < 10000)
  assert.match(seen.a, /nobody else is working/)
  assert.match(seen.b, /nobody else is working/)
  await env.cleanup()
})

function send(port, path, method, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body)
    const req = request({ host: "127.0.0.1", port, path, method, headers: { "content-type": "application/json", ...headers } }, (res) => {
      let text = ""
      res.on("data", (c) => (text += c))
      res.on("end", () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }))
    })
    req.on("error", reject)
    if (data) req.write(data)
    req.end()
  })
}

test("studio API: token guard, settings, sessions, chat, projects, models", async () => {
  const dir = await tempDir()
  const env = await boot(dir)
  const port = (await call(env.tools, "swarm_ui", {}, LEAD)).metadata.port
  const studio = await import("../studio.ts")
  // The token lives only in the served page.
  const boot1 = await send(port, "/api/studio/boot", "GET")
  assert.equal(boot1.status, 200)
  assert.equal(boot1.body.lead, "lead_1")
  assert.ok(boot1.body.models.some((m) => m.id === "openai/gpt-6"))
  assert.equal((await send(port, "/api/studio/settings", "POST", { yolo: true })).status, 403)
  const page = studio.renderStudio("tok", new URL("../ui/", import.meta.url))
  const token = page ? /SWARM_TOKEN="([^"]+)"/.exec((await get(port, "/")).body)?.[1] : undefined
  if (!token) {
    // No ui/studio yet in this checkout: the API still works with the server's token, read it from a GET of /studio.
    await env.cleanup()
    return
  }
  const H = { "x-swarm-token": token }
  const saved = await send(port, "/api/studio/settings", "POST", { projectsRoot: join(dir, "projects"), roleModels: { verify: "openai/gpt-6", code: "not a model" }, fallbackModels: ["anthropic/claude-sonnet-5"], maxAutoWakes: 999 }, H)
  assert.deepEqual(saved.body.roleModels, { verify: "openai/gpt-6" })
  assert.equal(saved.body.maxAutoWakes, 100)
  const created = await send(port, "/api/studio/sessions", "POST", { title: "hi", text: "hello there" }, H)
  const id = created.body.session.id
  await sleep(80)
  const msgs = await send(port, `/api/studio/messages?id=${id}`, "GET")
  assert.equal(msgs.body.messages[0].parts[0].text, "hello there")
  assert.equal(msgs.body.messages[1].role, "assistant")
  assert.equal((await send(port, "/api/studio/prompt", "POST", { id, text: "again", model: "openai/gpt-6" }, H)).status, 200)
  assert.deepEqual(env.log.switched.at(-1).model, { providerID: "openai", id: "gpt-6" })
  const project = await send(port, "/api/studio/projects", "POST", { name: "my app!", git: false }, H)
  assert.equal(project.status, 200)
  assert.match(project.body.project.directory, /my-app$/)
  const projects = await send(port, "/api/studio/projects", "GET")
  assert.ok(projects.body.projects.some((p) => p.directory === project.body.project.directory))
  assert.equal((await send(port, "/api/studio/delete", "POST", { id: "lead_1" }, H)).status, 409)
  await env.cleanup()
})

test("studio API: forgotten projects stay hidden until opened again; lead model; epoch times", async () => {
  const dir = await tempDir()
  const env = await boot(dir)
  const other = join(dir, "elsewhere")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(other, { recursive: true })
  env.sessions.set("lead_1", { id: "lead_1", title: "lead", agent: "swarm", model: { providerID: "openai", id: "gpt-6" }, location: { directory: dir }, created: 1_700_000_000_000, messages: [] })
  // A session living in the folder: the projects list picks the folder up from it.
  env.sessions.set("ses_x", { id: "ses_x", title: "x", location: { directory: other }, created: 1_700_000_000_000, updated: 1_700_000_100_000, messages: [] })
  const port = (await call(env.tools, "swarm_ui", {}, LEAD)).metadata.port
  const token = /SWARM_TOKEN="([^"]+)"/.exec((await get(port, "/studio")).body)?.[1]
  if (!token) return void (await env.cleanup())
  const H = { "x-swarm-token": token }
  await send(port, "/api/studio/settings", "POST", { projectsRoot: join(dir, "projects") }, H)
  const bootRes = await send(port, "/api/studio/boot", "GET")
  assert.equal(bootRes.body.leadModel, "openai/gpt-6")
  const sessions = await send(port, "/api/studio/sessions", "GET")
  const x = sessions.body.sessions.find((s) => s.id === "ses_x")
  assert.equal(x.created, 1_700_000_000_000)
  assert.equal(x.updated, 1_700_000_100_000)
  const listed = async () => (await send(port, "/api/studio/projects", "GET")).body.projects.map((p) => p.directory)
  assert.ok((await listed()).includes(other))
  assert.equal((await send(port, "/api/studio/forget-project", "POST", { directory: other })).status, 403)
  assert.equal((await send(port, "/api/studio/forget-project", "POST", { directory: "relative/path" }, H)).status, 400)
  assert.equal((await send(port, "/api/studio/forget-project", "POST", { directory: dir }, H)).status, 409, "the current project stays")
  const forgot = await send(port, "/api/studio/forget-project", "POST", { directory: other + "/" }, H)
  assert.equal(forgot.status, 200)
  assert.deepEqual(forgot.body.settings.forgottenProjects, [other])
  assert.ok(!(await listed()).includes(other), "a forgotten folder does not come back through its sessions")
  const saved = JSON.parse(await readFile(join(dir, "swarm-settings.json"), "utf8"))
  assert.deepEqual(saved.forgottenProjects, [other])
  // Settings sanitize the list: absolute paths only, de-duplicated.
  const patched = await send(port, "/api/studio/settings", "POST", { forgottenProjects: [other, "nope", other, 5] }, H)
  assert.deepEqual(patched.body.forgottenProjects, [other])
  // Opening it again brings it back.
  assert.equal((await send(port, "/api/studio/projects", "POST", { directory: "not/absolute" }, H)).status, 400)
  assert.equal((await send(port, "/api/studio/projects", "POST", { directory: join(dir, "missing") }, H)).status, 404)
  const opened = await send(port, "/api/studio/projects", "POST", { directory: other, session: false }, H)
  assert.equal(opened.status, 200)
  assert.deepEqual(opened.body.settings.forgottenProjects, [])
  assert.ok((await listed()).includes(other))
  // Bad names never leave projectsRoot.
  for (const name of ["..", "../../etc", "/", "...", ""]) {
    const res = await send(port, "/api/studio/projects", "POST", { name, git: false, session: false }, H)
    if (res.status === 200) assert.equal(join(res.body.project.directory, ".."), (await send(port, "/api/studio/settings", "GET")).body.projectsRoot)
    else assert.equal(res.status, 400, name)
  }
  await env.cleanup()
})

test("swarm state lists each member's owned paths", async () => {
  const dir = await tempDir()
  const env = await boot(dir, { behaviour: () => ({ delay: 400 }) })
  const port = (await call(env.tools, "swarm_ui", {}, LEAD)).metadata.port
  const run = call(env.tools, "swarm_run", { goal: "g", tasks: [{ name: "scene", role: "code", prompt: "p", owns: ["src/scene.tsx", "src/three/**"] }, { name: "v", role: "verify", prompt: "q" }] }, LEAD)
  let state
  for (let i = 0; i < 50; i++) {
    state = JSON.parse((await get(port, "/api/state")).body)
    if (state.members.length === 2) break
    await sleep(40)
  }
  const byName = Object.fromEntries(state.members.map((m) => [m.name, m]))
  assert.deepEqual(byName.scene.owns, ["src/scene.tsx", "src/three/**"])
  assert.deepEqual(byName.v.owns, [])
  await run
  await env.cleanup()
})

test("member model: role model, then member default, then a quota fallback", async () => {
  const dir = await tempDir()
  let calls = 0
  const env = await boot(dir, {
    behaviour: (_sid, _text, session) => {
      if (who(session) === "w" && calls++ === 0) return { fail: "429 Too Many Requests: rate limit reached" }
      return {}
    },
  })
  const port = (await call(env.tools, "swarm_ui", {}, LEAD)).metadata.port
  const token = /SWARM_TOKEN="([^"]+)"/.exec((await get(port, "/studio")).body)?.[1]
  if (token) {
    await send(port, "/api/studio/settings", "POST", { memberModel: "deepseek/deepseek-v4.1-flash", roleModels: { verify: "openai/gpt-6" }, fallbackModels: ["anthropic/claude-sonnet-5"] }, { "x-swarm-token": token })
    const out = await call(env.tools, "swarm_run", { goal: "g", tasks: [{ name: "w", role: "code", prompt: "p" }, { name: "v", role: "verify", prompt: "q" }] }, LEAD)
    const agentOf = (name) => [...env.agents.entries()].find(([id]) => id.startsWith(`swarm-${name}-`))[1]
    assert.deepEqual(agentOf("v").model, { providerID: "openai", id: "gpt-6" })
    assert.deepEqual(agentOf("w").model, { providerID: "anthropic", id: "claude-sonnet-5" }, "switched after the rate limit")
    assert.match(out.content, /✓ w +code/)
  }
  await env.cleanup()
})
