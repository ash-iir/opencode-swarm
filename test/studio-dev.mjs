// Dev server for the web studio: boots the plugin on the in-memory mock with a live swarm,
// a few sessions and projects, and prints the studio URL. No OpenCode needed.
//   node test/studio-dev.mjs            (prints http://127.0.0.1:<port>/)
// The URL is also written to $STUDIO_URL_FILE (default .studio-url in the repo).
// Some sandboxes patch Date#toISOString to a human format; the studio expects real ISO strings.
{
  const pad = (n, w = 2) => String(n).padStart(w, "0")
  Date.prototype.toISOString = function () {
    return `${this.getUTCFullYear()}-${pad(this.getUTCMonth() + 1)}-${pad(this.getUTCDate())}T${pad(this.getUTCHours())}:${pad(this.getUTCMinutes())}:${pad(this.getUTCSeconds())}.${pad(this.getUTCMilliseconds(), 3)}Z`
  }
  Date.prototype.toJSON = Date.prototype.toISOString
}
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import plugin from "../index.ts"
import { makeContext, tempDir, call } from "./mock.mjs"

const dir = await tempDir()
const LEAD = { sessionID: "lead_1", agent: "swarm" }

const longReply = (name) => `## ${name} report

Done. I changed **3 files**:

- \`src/scene.tsx\`: added the aurora shader plane
- \`src/App.tsx\`: mounted <Scene/> behind the hero
- \`package.json\`: \`three\` and \`@react-three/fiber\`

\`\`\`bash
npm run build
✓ built in 2.41s
\`\`\`

@verifier [ready] scene is ready for you.

RESULT: DONE — aurora scene in place, build passes`

const env = makeContext(dir, {
  options: { settingsFile: join(dir, "swarm.json"), notify: false },
  behaviour: (sessionID, text, session) => {
    const agent = String(session.agent ?? "")
    if (agent.includes("verifier")) return { hang: true }
    if (agent.includes("scene")) return { delay: 4000, reply: longReply("scene") }
    if (agent.includes("ui")) return { hang: true }
    if (!agent) {
      // A plain chat session made from the studio: answer like an assistant with a tool call.
      return {
        delay: 1500,
        reply: `Sure. Here is the plan:\n\n1. Scaffold with Vite\n2. Add Three.js\n3. Build the hero\n\n\`\`\`ts\nconst scene = new THREE.Scene()\n\`\`\`\nWant me to start?`,
      }
    }
    return {}
  },
})

// Pretend OpenCode already has a lead session and a couple of normal ones in other projects.
const now = Date.now()
env.sessions.set("lead_1", {
  id: "lead_1",
  title: "3D webpage banane ka plan",
  agent: "swarm",
  model: { providerID: "deepseek", id: "deepseek-v4.1-flash" },
  location: { directory: dir },
  created: now - 3_600_000,
  updated: now - 60_000,
  messages: [
    { id: "u1", type: "user", content: [{ type: "text", text: "ek 3d mai webpage bana k do achy frameworks k sath" }] },
    {
      id: "a1",
      type: "assistant",
      content: [
        { type: "reasoning", text: "User wants a 3D landing page. Split: scaffold, scene, ui, verifier." },
        { type: "tool-call", name: "swarm_run", input: { goal: "AURORA 3D landing" }, status: "running" },
        { type: "text", text: "Samajh gaya — **interactive 3D landing page**. Pehle project ka base khada karta hoon, phir scene + UI parallel me." },
      ],
    },
  ],
})
for (const [id, title, sub, ago] of [
  ["ses_a", "Fix login bug", "api-server", 7_200_000],
  ["ses_b", "Termux root check", "phone-tools", 86_400_000],
  ["ses_c", "Write README", "api-server", 172_800_000],
]) {
  env.sessions.set(id, {
    id,
    title,
    location: { directory: join(dir, "..", sub) },
    created: now - ago,
    updated: now - ago,
    messages: [
      { id: `${id}-u`, type: "user", content: [{ type: "text", text: title }] },
      { id: `${id}-a`, type: "assistant", content: [{ type: "tool-call", name: "shell", input: { command: "ls" }, output: "src\npackage.json", status: "done" }, { type: "text", text: "Done." }] },
    ],
  })
}

const cleanup = await plugin.setup(env.ctx)
const ui = await call(env.tools, "swarm_ui", {}, LEAD)
const port = ui.metadata.port
// A live wave: scene finishes after 4s, ui and verifier keep working.
void call(
  env.tools,
  "swarm_run",
  {
    goal: "Build a polished 3D landing page (AURORA)",
    tasks: [
      { name: "scene", role: "code", prompt: "Build the aurora scene in src/scene.tsx", owns: ["src/scene.tsx"] },
      { name: "ui", role: "code", prompt: "Build the hero UI and nav", owns: ["src/ui/**"] },
      { name: "verifier", role: "verify", prompt: "Check #1 and #2: build, typecheck, open the page", check: "npm run build" },
    ],
  },
  LEAD,
).catch(() => {})

const url = `http://127.0.0.1:${port}/`
await writeFile(process.env.STUDIO_URL_FILE ?? new URL("../.studio-url", import.meta.url), url)
console.log(url)
process.on("SIGINT", async () => {
  await cleanup?.()
  process.exit(0)
})
// Keep running.
setInterval(() => {}, 1 << 30)
