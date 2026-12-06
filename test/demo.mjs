// Preview the dashboard without OpenCode: boots the plugin against the mock
// context, runs a small fake swarm (with members talking to each other on the
// board) and keeps the dashboard open.
//   node test/demo.mjs            then open the printed URL
import plugin from "../index.ts"
import { makeContext, tempDir, call, sleep } from "./mock.mjs"

const LEAD = { sessionID: "demo_session", agent: "swarm" }
const dir = await tempDir()
const replies = {
  scout:
    "Found the plugin entry in index.ts:298. The dashboard is served from ensureUi() and pushed over SSE.\n\n- ui/ holds five designs\n- board.jsonl is append-only\n\nCould not determine: how OpenCode reloads plugins on Termux.\n\nRESULT: DONE — mapped the dashboard data flow",
  mason: "Changed index.ts: per-member lock, SSE endpoint /api/events, live activity.\nRan: node --test test/ → 26 passed.\n\nRESULT: DONE — live push + locking, tests green",
  vera: "Verdict: correct. No blocking issues. Minor: consider a cap on board size.\n\nRESULT: DONE — reviewed, no blockers",
}
const who = (session) => /^swarm-(.+)-[a-z0-9]+$/.exec(session.agent)?.[1]
const env = makeContext(dir, {
  options: { concurrency: 3 },
  behaviour: (_sid, text, session) => {
    const name = who(session)
    if (text.includes("hang")) return { hang: true }
    if (name === "scout" && text.includes("MESSAGE FROM LEAD")) {
      return {
        delay: 1600,
        reply: replies.scout,
        during: async (me) => {
          await call(env.tools, "swarm_post", { text: "CLAIM: dashboard data flow (index.ts, ui/). @mason SSE lives in ensureUi()." }, me)
        },
      }
    }
    if (name === "mason" && text.includes("MESSAGE FROM LEAD")) {
      return {
        delay: 1400,
        reply: replies.mason,
        during: async (me) => {
          await call(env.tools, "swarm_wait", { timeout: 2, from: "scout" }, me)
        },
      }
    }
    if (name === "vera" && text.includes("YOU WERE WOKEN")) return { delay: 600, reply: "@mason the lock looks right.\nRESULT: DONE — answered mason" }
    if (name === "vera") {
      return {
        delay: 2500,
        reply: replies.vera,
        during: async (me) => {
          await call(env.tools, "swarm_post", { text: "@quill please mention the new swarm_wait tool in the README" }, me)
        },
      }
    }
    if (name === "pixel") return { delay: 900, reply: "Tried the icon export.\nRESULT: BLOCKED — needs the brand SVG from design" }
    return { reply: `${replies[name] ?? "done"}\nRESULT: DONE — ok`, delay: 1200 }
  },
})
await plugin.setup(env.ctx)
const ui = await call(env.tools, "swarm_ui", {}, LEAD)
console.log(`dashboard: ${ui.metadata.url}`)

await call(env.tools, "swarm_run", { goal: "Warm up", tasks: [{ name: "vera", role: "review", prompt: "Get familiar with index.ts." }] }, LEAD)
await call(
  env.tools,
  "swarm_run",
  {
    goal: "Improve the swarm web UI and harden the plugin, then test everything",
    tasks: [
      { name: "scout", role: "research", prompt: "Map how the dashboard gets its data and where it can break." },
      { name: "mason", role: "code", prompt: "Add live push updates and per-member locking. Run the tests." },
      { name: "pixel", role: "docs", prompt: "Export the app icon set." },
    ],
  },
  LEAD,
)
await call(env.tools, "swarm_post", { text: "Board looks good; wiring review next." }, LEAD)
void call(
  env.tools,
  "swarm_run",
  {
    goal: "Improve the swarm web UI and harden the plugin, then test everything",
    tasks: [
      { name: "vera", role: "review", prompt: "Review the diff in index.ts and ui/; rank findings by severity." },
      { name: "quill", role: "docs", prompt: "Update README for the new dashboard features. hang" },
    ],
  },
  LEAD,
)
if (process.argv.includes("--once")) {
  await sleep(1500)
  console.log("ready")
}
