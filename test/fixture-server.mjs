// Boots the real swarm plugin against the in-memory OpenCode mock and leaves its dashboard
// server running in a chosen state, for screenshots and manual checks:
//
//   node test/fixture-server.mjs single   one member, ended needing a permission (the phone case)
//   node test/fixture-server.mjs mixed    a live wave: working, waiting, stuck, permission prompt,
//                                         blocked, needs-user, done, unread board posts
//
// Prints "PORT <n>" once the state is reached; stops when stdin closes.
import plugin from "../index.ts"
import { makeContext, tempDir, call, sleep } from "./mock.mjs"

const scenario = process.argv[2] ?? "mixed"
const dir = await tempDir()
const LEAD = { sessionID: "ses_lead", agent: "swarm" }
let release = () => {}
const gate = new Promise((resolve) => (release = resolve))
const who = (session) => /^swarm-(.+)-[a-z0-9]+$/.exec(session.agent)?.[1]

const env = makeContext(dir, {
  options: { concurrency: 6, stuckMinutes: 0.03 },
  behaviour: (_sid, text, session) => {
    const name = who(session)
    if (name === "pulse")
      return {
        delay: 40,
        reply:
          "Tried the health checks.\nRESULT: BLOCKED — shell execution is permission-denied for this agent (cannot run getprop/uname/id/df/top/dumpsys/logcat/ping) and read is denied for /proc/version, /proc/uptime",
      }
    if (name === "mason") return { delay: 40, reply: "Parser rewritten, 14 tests green.\nRESULT: DONE — rewrote src/parse.ts, npm test passes" }
    if (name === "iris") return { delay: 40, reply: "Need the staging key.\nRESULT: BLOCKED — need STAGING_API_KEY from the user" }
    if (name === "atlas")
      return {
        during: async ({ sessionID }) => {
          env.bus.emit({ type: "permission.asked", data: { id: "per_7", sessionID, action: "shell", resources: ["dumpsys battery"] } })
          await gate
        },
      }
    if (name === "vera")
      return {
        during: async (me) => {
          await call(env.tools, "swarm_wait", { timeout: 600, from: "iris" }, me)
        },
      }
    if (name === "echo") return { quiet: true, hang: true }
    // scout: keeps working with live activity
    return {
      during: async ({ sessionID }) => {
        for (let i = 0; i < 4000; i += 1) {
          env.bus.emit({ type: "session.tool.input.started", data: { sessionID, id: `t${i}`, name: i % 2 ? "edit" : "grep" } })
          env.bus.emit({ type: "session.usage.updated", data: { sessionID, tokens: { input: 18000 + i * 900, output: 1200 + i * 80, reasoning: 0, cache: { read: 0, write: 0 } } } })
          await Promise.race([sleep(1500), gate])
        }
      },
    }
  },
})
const cleanup = await plugin.setup(env.ctx)

const ui = await call(env.tools, "swarm_ui", {}, LEAD).catch(() => undefined)
const port = ui?.metadata?.port

if (scenario === "single") {
  await call(env.tools, "swarm_run", { goal: "Phone health check on this Android/Termux device: battery, storage, thermal, SELinux and network", tasks: [{ name: "pulse", role: "test", prompt: "collect phone health" }] }, LEAD)
} else {
  await call(env.tools, "swarm_run", { goal: "Phone health check on this Android/Termux device", tasks: [{ name: "pulse", role: "test", prompt: "collect phone health" }] }, LEAD)
  void call(
    env.tools,
    "swarm_run",
    {
      goal: "Fix the flaky parser and ship a phone health report",
      tasks: [
        { name: "scout", role: "research", prompt: "map the parser and its callers" },
        { name: "mason", role: "code", prompt: "rewrite the parser" },
        { name: "vera", role: "review", prompt: "review @mason's change once scout reports" },
        { name: "atlas", role: "test", prompt: "battery and thermal report" },
        { name: "iris", role: "docs", prompt: "document the staging deploy" },
        { name: "echo", role: "research", prompt: "watch the logs" },
      ],
    },
    LEAD,
  )
  await sleep(500)
  const scoutAgent = [...env.agents.keys()].find((id) => id.startsWith("swarm-scout-"))
  await call(env.tools, "swarm_post", { text: "@mason the tokenizer bug is in src/lex.ts:88 — @vera the edge case is unicode identifiers" }, { sessionID: "x", agent: scoutAgent })
  await call(env.tools, "swarm_post", { text: "CLAIM: parser callers in src/cli/*.ts" }, { sessionID: "x", agent: scoutAgent })
  await sleep(2500) // echo goes stuck
}

process.stdout.write(`PORT ${port}\nDIR ${dir}\n`)
process.stdin.resume()
process.stdin.on("end", async () => {
  release()
  await cleanup().catch(() => {})
  process.exit(0)
})
