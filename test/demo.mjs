// Preview the dashboard without OpenCode: boots the plugin against the mock
// context, runs a small fake swarm and keeps the dashboard open.
//   node test/demo.mjs            then open the printed URL
import plugin from "../index.ts"
import { makeContext, tempDir, call, sleep } from "./mock.mjs"

const LEAD = { sessionID: "demo_session", agent: "swarm" }
const dir = await tempDir()
const replies = {
  scout: "Found the plugin entry in index.ts:298. The dashboard is served from ensureUi() and polled every 2s.\n\n- ui.html renders the hive graph\n- board.jsonl is append-only\n\nCould not determine: how OpenCode reloads plugins on Termux.",
  mason: "Changed index.ts: per-member lock, SSE endpoint /api/events, live activity.\nRan: node --test test/ → 11 passed.",
  vera: "Verdict: correct. No blocking issues. Minor: consider a cap on board size.",
}
const env = makeContext(dir, {
  options: { concurrency: 3 },
  behaviour: (_sid, text, session) => {
    const name = Object.keys(replies).find((n) => session.agent.includes(n))
    if (text.includes("hang")) return { hang: true }
    return { reply: replies[name] ?? "done", delay: name === "vera" ? 2500 : 1200 }
  },
})
await plugin.setup(env.ctx)
const ui = await call(env.tools, "swarm_ui", {}, LEAD)
console.log(`dashboard: ${ui.metadata.url}`)

await call(
  env.tools,
  "swarm_run",
  {
    goal: "Improve the swarm web UI and harden the plugin, then test everything",
    tasks: [
      { name: "scout", role: "research", prompt: "Map how the dashboard gets its data and where it can break." },
      { name: "mason", role: "code", prompt: "Add live push updates and per-member locking. Run the tests." },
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
      { name: "vera", role: "review", prompt: "Review the diff in index.ts and ui.html; rank findings by severity." },
      { name: "quill", role: "docs", prompt: "Update README for the new dashboard features. hang" },
    ],
  },
  LEAD,
)
if (process.argv.includes("--once")) {
  await sleep(1500)
  console.log("ready")
}
