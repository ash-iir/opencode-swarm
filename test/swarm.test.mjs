import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile, readdir } from "node:fs/promises"
import { request } from "node:http"
import { join } from "node:path"
import plugin from "../index.ts"
import { makeContext, tempDir, call, sleep } from "./mock.mjs"

const LEAD = { sessionID: "lead_1", agent: "swarm" }

async function boot(dir, opts = {}) {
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
  const { tools, log, cleanup } = await boot(dir, { options: { timeoutMs: 80 }, behaviour: () => ({ hang: true }) })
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

  const page = await get(port, "/")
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

  const remembered = await get(port, "/", { cookie: "swarm_ui=kanban-board" })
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
  const page = await get(port, "/")
  assert.equal(page.body, (await get(port, "/?ui=editorial-terminal")).body)
  await cleanup()
})
