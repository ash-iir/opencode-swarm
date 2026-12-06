/**
 * Headless render of the TUI part (tui.tsx) with OpenTUI's test renderer.
 *
 *   npm run test:tui      (bun --conditions=browser --preload ./test/runtime-modules-preload.ts)
 *
 * The swarm state is REAL: the server part (index.ts) runs against the in-memory OpenCode mock,
 * mid-wave, and the TUI part reads it through the server's own RPC handler. A fake TUI context
 * captures the slot claims; each claim is then rendered at phone and desktop widths and the
 * frames are printed (and written to SWARM_FRAMES_DIR when set). Assertions check the content
 * and that a later server change repaints the already-mounted strip (signal reactivity).
 */
import { testRender } from "@opentui/solid"
import { RGBA } from "@opentui/core"
import { jsx } from "@opentui/solid/jsx-runtime"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import serverPlugin from "../index.ts"
import { makeContext, tempDir, call, sleep } from "./mock.mjs"
import tuiPlugin from "../tui.tsx"

const failures: string[] = []
const check = (ok: boolean, what: string) => {
  if (!ok) failures.push(what)
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`)
}

// --- a real swarm, mid-wave ---------------------------------------------------
const dir = await tempDir()
let release: () => void = () => {}
const gate = new Promise<void>((resolve) => (release = resolve))
const env: any = makeContext(dir, {
  options: { concurrency: 4 },
  behaviour: (_sid: string, _text: string, session: any) => {
    const name = /^swarm-(.+)-[a-z0-9]+$/.exec(session.agent)?.[1]
    if (name === "mason") return { delay: 40, reply: "parser rewritten, 14 tests green\nRESULT: DONE — rewrote the @scout parser findings into src/parse.ts" }
    if (name === "pulse")
      return {
        during: async ({ sessionID }: any) => {
          env.bus.emit({ type: "permission.asked", data: { id: "per_1", sessionID, action: "shell", resources: ["getprop ro.build.version.release"] } })
          await gate
        },
        reply: "battery 81%, android 15\nRESULT: DONE — phone health report",
      }
    return {
      during: async ({ sessionID }: any) => {
        env.bus.emit({ type: "session.tool.input.started", data: { sessionID, id: "t2", name: name === "scout" ? "edit" : "grep" } })
        await gate
      },
    }
  },
})
const cleanupServer = await serverPlugin.setup(env.ctx)
const LEAD = { sessionID: "ses_lead_01", agent: "swarm" }
const run = call(
  env.tools,
  "swarm_run",
  {
    goal: "Phone health check on this Android/Termux device: battery, storage, thermal, and a fix for the flaky parser",
    tasks: [
      { name: "scout", role: "research", prompt: "map the parser" },
      { name: "mason", role: "code", prompt: "rewrite the parser" },
      { name: "pulse", role: "test", prompt: "phone health" },
      { name: "vera", role: "review", prompt: "review @mason's change" },
    ],
  },
  LEAD,
)
await sleep(350)
await call(env.tools, "swarm_post", { text: "@mason the tokenizer bug is in src/lex.ts:88, @vera please check the edge case" }, { sessionID: env.log.created[0], agent: [...env.agents.keys()].find((id: string) => id.startsWith("swarm-scout-")) })
await sleep(50)
const rpcState = env.rpc.handlers.get("swarm").state

// --- fake TUI context ------------------------------------------------------------
const hex = (value: string) => RGBA.fromHex(value)
const theme: any = {
  text: {
    base: hex("#e6e6e6"),
    muted: hex("#a0a0a0"),
    faint: hex("#6c6c6c"),
    action: { primary: { base: hex("#7aa2f7") } },
    feedback: { success: { base: hex("#9ece6a") }, error: { base: hex("#f7768e") }, warning: { base: hex("#e0af68") }, info: { base: hex("#7dcfff") } },
  },
  hue: { accent: { 400: hex("#bb9af7") } },
}
function fakeContext(width: number, height: number) {
  const claims: any[] = []
  const toasts: any[] = []
  const notified: any[] = []
  const layers: any[] = []
  const context: any = {
    options: {},
    location: { directory: dir },
    app: { version: "test", channel: "test" },
    renderer: { width, height, on() {}, off() {} },
    client: { rpc: () => ({ state: (input: any) => rpcState(input) }) },
    data: { on: () => () => {}, location: { default: () => ({ directory: dir }) } },
    attention: { notify: async (n: any) => (notified.push(n), { ok: true, notification: false, sound: false }) },
    theme,
    themeMode: "dark",
    keymap: { layer: (factory: any) => layers.push(factory()) },
    storage: {},
    ui: {
      slot: (claim: any) => (claims.push(claim), () => {}),
      toast: { show: (t: any) => toasts.push(t) },
      panel: { open: () => true, close() {}, current: () => undefined },
      router: { navigate() {}, current: () => ({ type: "session", sessionID: LEAD.sessionID }) },
    },
  }
  const dispose = tuiPlugin.setup(context) as () => void
  const claim = (path: string) => claims.find((c) => c.append === path)
  return { context, claim, toasts, notified, layers, dispose }
}

const frames: Record<string, string> = {}
async function frame(name: string, width: number, height: number, node: () => any) {
  const setup = await testRender(node, { width, height })
  await sleep(120)
  await setup.renderOnce()
  await sleep(60)
  await setup.renderOnce()
  const text = setup.captureCharFrame()
  frames[name] = text
  console.log(`\n=== ${name} (${width} cols) ${"=".repeat(Math.max(0, width - name.length - 14))}\n${text.replace(/\s+$/g, "")}\n`)
  return setup
}

// --- strip ---------------------------------------------------------------------
for (const width of [50, 100]) {
  const ui = fakeContext(width, 40)
  const strip = ui.claim("session.composer.top")
  const setup = await frame(`strip-running-${width}`, width, 8, () => strip.render({ sessionID: LEAD.sessionID }))
  const text = frames[`strip-running-${width}`]
  check(/⬢ swarm · 1\/4 done/.test(text), `strip ${width}: header with 1/4 done`)
  check(/⚠ pulse needs permission: shell/.test(text), `strip ${width}: "⚠ pulse needs permission: shell"`)
  check(/◉ scout/.test(text) && /tool · edit/.test(text), `strip ${width}: working member with live activity`)
  check(!/mason/.test(text), `strip ${width}: finished member folded into the count`)
  check(text.split("\n").every((l) => l.replace(/\s+$/, "").length <= width), `strip ${width}: no line wider than the terminal`)
  await setup.dispose()
  ui.dispose()
}

// --- sidebar ---------------------------------------------------------------------
{
  const ui = fakeContext(100, 40)
  const sidebar = ui.claim("sidebar.content")
  const setup = await frame("sidebar-40", 40, 14, () => sidebar.render({ sessionID: LEAD.sessionID }))
  check(/⬢ Swarm\s+4 members/.test(frames["sidebar-40"]), "sidebar: roster header")
  check(/✉/.test(frames["sidebar-40"]), "sidebar: unread count")
  await setup.dispose()
  ui.dispose()
}

// --- panel ---------------------------------------------------------------------
for (const [width, height] of [
  [50, 40],
  [100, 34],
] as const) {
  const ui = fakeContext(width, height)
  const panelClaim = ui.claim("session.panel")
  const input = { name: "swarm.hive", sessionID: LEAD.sessionID, width, presentation: "fullscreen", focused: true, focus() {}, close() {}, toggleFullscreen() {} }
  const setup = await frame(`panel-${width}`, width, height, () => panelClaim.render(input))
  const text = frames[`panel-${width}`]
  check(/HIVE/.test(text) && /Mission/.test(text), `panel ${width}: header and mission`)
  check(/Needs attention/.test(text) && /permission/.test(text), `panel ${width}: attention lists the permission prompt`)
  check(/Board · last/.test(text) && /@mason/.test(text), `panel ${width}: board with @mentions`)
  check(ui.layers.some((layer) => layer.commands?.some((c: any) => c.bind === "o")), `panel ${width}: j/k/f/o/esc keymap layer`)
  await setup.dispose()
  ui.dispose()
}

// --- reactivity + toasts: the mounted strip repaints when the wave finishes ---------
{
  const ui = fakeContext(60, 40)
  const strip = ui.claim("session.composer.top")
  const setup = await testRender(() => strip.render({ sessionID: LEAD.sessionID }), { width: 60, height: 8 })
  await sleep(150)
  await setup.renderOnce()
  const before = setup.captureCharFrame()
  const pulseSession = (await rpcState({ sessionID: LEAD.sessionID })).members.find((m: any) => m.name === "pulse").sessionID
  env.bus.emit({ type: "permission.replied", data: { sessionID: pulseSession, requestID: "per_1", reply: "once" } })
  release()
  await run
  await sleep(1400) // one running-interval poll
  await setup.renderOnce()
  const after = setup.captureCharFrame()
  frames["strip-idle-60"] = after
  console.log(`\n=== strip after the wave (60 cols) ===\n${after.replace(/\s+$/g, "")}\n`)
  check(/1\/4 done/.test(before) && !/1\/4 done/.test(after), "strip repaints from the same mounted tree (signals are live)")
  check(/⬢ swarm · 4 members/.test(after), "strip collapses to one idle line")
  check(ui.toasts.some((t) => /wave done/.test(t.title)), "toast: wave finished")
  check(ui.toasts.some((t) => /✓ scout done/.test(t.title)), "toast: member done")
  check(ui.notified.length > 0 && ui.notified.every((n) => n.notification?.when === "blurred"), "attention.notify only when the terminal is blurred")
  console.log("toasts:", ui.toasts.map((t) => `${t.variant}: ${t.title} — ${t.message}`).join("\n        "))
  await setup.dispose()
  ui.dispose()
}

await cleanupServer?.()
if (process.env.SWARM_FRAMES_DIR) {
  await mkdir(process.env.SWARM_FRAMES_DIR, { recursive: true })
  for (const [name, text] of Object.entries(frames)) await writeFile(join(process.env.SWARM_FRAMES_DIR, `${name}.txt`), text)
}
if (failures.length) {
  console.error(`\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`)
  process.exit(1)
}
console.log("\nall TUI render checks passed")
process.exit(0)
void jsx
