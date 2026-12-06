import { Plugin } from "@opencode/plugin"
import { mkdir, writeFile, readFile, appendFile, readdir, rename } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { join, basename } from "node:path"
import { randomUUID } from "node:crypto"
import { createServer, type Server, type ServerResponse } from "node:http"
import { spawnSync } from "node:child_process"

/**
 * Swarm: a lead agent that cannot edit files or run commands. It builds its own
 * team of persistent, named specialist agents and coordinates them through a
 * shared message board.
 *
 * Every coordinator session owns its own swarm. Nothing is shared between
 * sessions: a new session starts with an empty hive.
 *
 * State (per coordinator session):
 *   .swarm/<sessionID>/members.json   roster: names, roles, agent ids, sessions
 *   .swarm/<sessionID>/board.jsonl    append-only shared feed
 *   .swarm/<sessionID>/runs/<id>/     full reports for each wave
 *   .swarm/<sessionID>/ui.port        live dashboard port
 */

const ROLES = ["research", "code", "test", "review", "docs"] as const
type Role = (typeof ROLES)[number]

const ROLE_SYSTEM: Record<Role, string> = {
  research: `You are a research specialist inside one repository.
You are read-only: never modify files and never run destructive commands.
Use grep/glob/read and read-only shell (git status, git diff, rg, ls, cat, find, getprop, dumpsys) to investigate.
You may read files outside the project (for example /proc, /sys, /system, /data) on this machine.
If glob fails with "unsupported platform for ripgrep", use shell find/ls instead; do not give up on the task.
For special files like /proc/meminfo or /proc/version use shell cat/head, because the read tool may refuse them.
Verify every claim against a concrete file and line. Prefer small targeted reads over broad sweeps.
You may post findings to this swarm's board with swarm_post and read it with swarm_board.
Return a compact report: findings, exact file:line evidence, and what you could not determine.
Do not spawn other agents and do not delegate.`,

  code: `You are a coding specialist inside one repository.
Read the relevant code before editing. Make the smallest correct change that satisfies the task.
Follow the repository's existing style, patterns and dependencies. Do not refactor unrelated code.
Run the relevant tests, typecheck or build when available and report exact commands and outcomes.
If the task is ambiguous, pick the most reasonable interpretation, implement it, and state the assumption.
You may coordinate through this swarm's board (swarm_board / swarm_post).
Return: what changed, files touched, verification performed, and any remaining risk.
Do not spawn other agents and do not delegate.`,

  test: `You are a test specialist inside one repository.
Write or update behavior-level tests for the assigned task, following the project's existing test framework and style.
Run the tests you add plus the closest related suite and report exact commands and results.
Never weaken or delete an existing assertion just to make a test pass; fix the cause or report it.
You may coordinate through this swarm's board (swarm_board / swarm_post).
Return: tests added/changed, coverage intent, commands run, pass/fail output, and untested gaps.
Do not spawn other agents and do not delegate.`,

  review: `You are a read-only reviewer.
Inspect the change described in the task (use git diff, read, grep). Never edit files.
Rank findings by severity and cite file:line for each. Distinguish bugs from style opinions.
If the change is correct, say so and name the checks you used; do not invent issues to look useful.
You may read and post to this swarm's board (swarm_board / swarm_post).
Return: verdict, findings by severity, missing tests, and residual risk.
Do not spawn other agents and do not delegate.`,

  docs: `You are a documentation specialist.
Update only the documentation required by the task, matching the project's existing tone and structure.
Keep examples runnable and consistent with the code. Do not touch source code unless the task explicitly asks.
You may coordinate through this swarm's board (swarm_board / swarm_post).
Return: files changed, sections updated, and anything you could not document accurately.
Do not spawn other agents and do not delegate.`,
}

const READ_SHELL = [
  { action: "shell", resource: "git status *", effect: "allow" },
  { action: "shell", resource: "git diff *", effect: "allow" },
  { action: "shell", resource: "git log *", effect: "allow" },
  { action: "shell", resource: "git show *", effect: "allow" },
  { action: "shell", resource: "ls *", effect: "allow" },
  { action: "shell", resource: "cat *", effect: "allow" },
  { action: "shell", resource: "echo *", effect: "allow" },
  { action: "shell", resource: "printf *", effect: "allow" },
  { action: "shell", resource: "head *", effect: "allow" },
  { action: "shell", resource: "tail *", effect: "allow" },
  { action: "shell", resource: "wc *", effect: "allow" },
  { action: "shell", resource: "find *", effect: "allow" },
  { action: "shell", resource: "stat *", effect: "allow" },
  { action: "shell", resource: "file *", effect: "allow" },
  { action: "shell", resource: "du *", effect: "allow" },
  { action: "shell", resource: "df *", effect: "allow" },
  { action: "shell", resource: "rg *", effect: "allow" },
  { action: "shell", resource: "grep *", effect: "allow" },
  { action: "shell", resource: "uname *", effect: "allow" },
  { action: "shell", resource: "getprop *", effect: "allow" },
  { action: "shell", resource: "dumpsys *", effect: "allow" },
  { action: "shell", resource: "pm list *", effect: "allow" },
  { action: "shell", resource: "ps *", effect: "allow" },
  { action: "shell", resource: "date *", effect: "allow" },
  { action: "shell", resource: "uptime *", effect: "allow" },
  { action: "shell", resource: "id *", effect: "allow" },
  { action: "shell", resource: "whoami *", effect: "allow" },
  { action: "shell", resource: "mount *", effect: "allow" },
  { action: "shell", resource: "ip addr *", effect: "allow" },
  { action: "shell", resource: "ifconfig *", effect: "allow" },
  { action: "shell", resource: "settings get *", effect: "allow" },
  { action: "shell", resource: "lsblk *", effect: "allow" },
]

function readBase(): any[] {
  return [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
    { action: "read", resource: "*.env", effect: "ask" },
    { action: "read", resource: "*.env.*", effect: "ask" },
    { action: "read", resource: "*.env.example", effect: "allow" },
    { action: "swarm_board", resource: "*", effect: "allow" },
    { action: "swarm_post", resource: "*", effect: "allow" },
    { action: "swarm_status", resource: "*", effect: "allow" },
  ]
}

function rolePermissions(role: Role): any[] {
  const base = readBase()
  if (role === "research") {
    return [
      ...base,
      { action: "external_directory", resource: "*", effect: "allow" },
      { action: "webfetch", resource: "*", effect: "allow" },
      { action: "websearch", resource: "*", effect: "allow" },
      ...READ_SHELL,
    ]
  }
  if (role === "review") {
    return [...base, { action: "external_directory", resource: "*", effect: "allow" }, ...READ_SHELL]
  }
  if (role === "docs") {
    return [
      ...base,
      { action: "edit", resource: "*", effect: "allow" },
      { action: "write", resource: "*", effect: "allow" },
    ]
  }
  return [
    ...base,
    { action: "edit", resource: "*", effect: "allow" },
    { action: "write", resource: "*", effect: "allow" },
    { action: "shell", resource: "*", effect: "allow" },
    { action: "todowrite", resource: "*", effect: "allow" },
  ]
}

const LEAD_SYSTEM = `You are Swarm, a lead orchestrator who builds and runs your own team. You never do implementation work yourself.

Hard rules:
- You cannot edit files or run arbitrary commands. This is enforced by permissions.
- You may use read, grep and glob only to scope a request before delegating.
- All work goes through swarm_run, swarm_send, swarm_board, swarm_status and swarm_kill.

Your team works like a hive:
- Members are PERSISTENT, NAMED agents, not one-shot tasks. You invent each name yourself: short, human, memorable (scout, mason, vera, atlas). The name is the member's identity.
- A run with an existing name wakes that same member with its full conversation history. A new name creates a new member. There is no fixed roster size and no fixed limit per wave: spawn exactly the specialists the work needs, and spawn more mid-flight if you discover new work.
- Each member has a role: research (read-only investigation), code (implementation), test (tests), review (read-only review), docs (documentation). Optionally give a member a model as provider/model.
- This swarm belongs to this session alone. Every session has its own members and its own board; never assume another session's hive exists here.
- Members share this swarm's board. Every finished run posts a line there. Use swarm_send to message one member ("to": "mason") or the whole hive ("to": "@all") and wake them; use swarm_board to read history; swarm_status for the roster.
- Retire a member with swarm_kill when it is no longer useful.
- Independent work runs in parallel in one swarm_run call. Depends on earlier output? Use a later swarm_run or swarm_send to the relevant member.
- Name members by their job, not by wave number. Reuse a member for related follow-up so it keeps context; create a new one when the concern is genuinely different.

Writing task prompts:
- Make each prompt self-contained: goal, exact files/paths, constraints, expected output, verification.
- Tell the member what is already known and what the other members are doing when it matters.
- Never invent results. Report exactly what members returned, including failures and open risks.
- After a code change, wake a reviewer when correctness matters.
- For a trivial question that read-only inspection can answer, answer it yourself; do not wake the hive.

Reply style: short. Which members you used, what came back, what happens next. Do not paste whole reports.`

function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 28) || "member"
  )
}

function shortHash(value: string): string {
  let hash = 5381
  for (let i = 0; i < value.length; i += 1) hash = ((hash << 5) + hash + value.charCodeAt(i)) >>> 0
  return hash.toString(36).slice(0, 6)
}

function parseModel(ref: string): { providerID: string; id: string; variant?: string } | undefined {
  const match = /^([^/]+)\/(.+?)(?:#(.+))?$/.exec(ref.trim())
  if (!match) return undefined
  const model: any = { providerID: match[1], id: match[2] }
  if (match[3]) model.variant = match[3]
  return model
}

function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  let timer: any
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        onTimeout()
      } catch {}
      reject(new Error(`timed out after ${Math.round(ms / 1000)}s`))
    }, ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function assistantText(messages: any[]): { text: string; input: number; output: number } {
  let text = ""
  let input = 0
  let output = 0
  for (const message of messages) {
    if (message?.type !== "assistant") continue
    if (message?.tokens?.input) input += message.tokens.input
    if (message?.tokens?.output) output += message.tokens.output
    const parts = Array.isArray(message.content) ? message.content : []
    const chunk = parts
      .filter((part: any) => part?.type === "text" && typeof part.text === "string")
      .map((part: any) => part.text)
      .join("\n")
      .trim()
    if (chunk) text = chunk
  }
  return { text, input, output }
}

function oneLine(value: string, max = 300): string {
  const flat = value.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

const DESIGNS = [
  { id: "mission-control", name: "Mission Control", blurb: "Calm ops console: roster table, run timeline, radial hive, log board." },
  { id: "material-feed", name: "Team Chat", blurb: "Material 3, light/dark. The board reads like a group chat." },
  { id: "spatial-hive", name: "Living Hive", blurb: "Full-screen hive graph with live wires, pan and zoom." },
  { id: "kanban-board", name: "Work Board", blurb: "Queued / Working / Done / Failed columns, swipeable on phone." },
  { id: "editorial-terminal", name: "Terminal", blurb: "Monospace, keyboard-first, command palette (Ctrl/Cmd+K)." },
] as const
const DEFAULT_DESIGN = "mission-control"
const DESIGN_IDS = new Set<string>(DESIGNS.map((design) => design.id))

const UI_PAGES: Map<string, string> = (() => {
  const pages = new Map<string, string>()
  for (const design of DESIGNS) {
    try {
      pages.set(design.id, readFileSync(new URL(`./ui/${design.id}.html`, import.meta.url), "utf8"))
    } catch {}
  }
  return pages
})()

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!)
}

/** Picks the design for a request: ?ui=<id>, then the swarm_ui cookie, then the configured default. */
function pickDesign(query: string | null, cookie: string | undefined, fallback: string): string {
  if (query && DESIGN_IDS.has(query)) return query
  const match = /(?:^|;\s*)swarm_ui=([a-z-]+)/.exec(cookie ?? "")
  if (match && DESIGN_IDS.has(match[1])) return match[1]
  return DESIGN_IDS.has(fallback) ? fallback : DEFAULT_DESIGN
}

// A small, self-contained design switcher injected into every design: a tab on the left
// edge that opens a sheet listing all designs. Isolated in a shadow root so no design's
// CSS can touch it (and it touches none of theirs).
function switcherScript(current: string): string {
  const list = JSON.stringify(DESIGNS.map((design) => ({ id: design.id, name: design.name, blurb: design.blurb })))
  return `<script>(()=>{const D=${list},cur=${JSON.stringify(current)};
const host=document.createElement("div");host.id="swarm-design-switcher";host.style.cssText="position:fixed;left:0;top:0;width:0;height:0;z-index:2147483000";
const r=host.attachShadow({mode:"open"});
r.innerHTML='<style>:host{all:initial}*{box-sizing:border-box;font:500 14px/1.35 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}'+
'.tab{position:fixed;left:0;top:50%;transform:translateY(-50%);display:flex;align-items:center;justify-content:center;width:28px;height:56px;border:1px solid rgba(127,127,127,.35);border-left:0;border-radius:0 10px 10px 0;background:rgba(30,30,34,.72);color:#fff;cursor:pointer;opacity:.55;padding:0;backdrop-filter:blur(6px)}'+
'.tab:hover,.tab:focus-visible{opacity:1;outline:2px solid #8ab4f8}'+
'.tab svg{width:14px;height:14px}.veil{position:fixed;inset:0;background:rgba(0,0,0,.45);display:none}.veil.on{display:block}'+
'.sheet{position:fixed;left:50%;bottom:0;transform:translate(-50%,100%);width:min(440px,100vw);max-height:85vh;overflow:auto;background:#fff;color:#16161a;border-radius:16px 16px 0 0;padding:16px 16px calc(16px + env(safe-area-inset-bottom));transition:transform .2s ease;box-shadow:0 -8px 30px rgba(0,0,0,.3)}'+
'.sheet.on{transform:translate(-50%,0)}@media (prefers-color-scheme:dark){.sheet{background:#1d1d22;color:#ececf1}.opt{border-color:#33333b}.opt small{color:#a0a0ab}}'+
'@media (prefers-reduced-motion:reduce){.sheet{transition:none}}h2{margin:0 0 10px;font-size:16px;font-weight:650}'+
'.opt{display:flex;flex-direction:column;gap:2px;width:100%;min-height:52px;text-align:left;padding:10px 12px;margin:0 0 8px;border:1px solid #e2e2e8;border-radius:12px;background:transparent;color:inherit;cursor:pointer;text-decoration:none}'+
'.opt b{font-weight:650}.opt small{font-size:12.5px;color:#5c5c66}.opt.cur{border:2px solid #4f7cff}.opt:focus-visible{outline:2px solid #4f7cff}</style>'+
'<button class="tab" aria-label="Switch dashboard design" title="Switch design"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg></button>'+
'<div class="veil"></div><div class="sheet" role="dialog" aria-label="Dashboard design"><h2>Dashboard design</h2></div>';
const sheet=r.querySelector(".sheet"),veil=r.querySelector(".veil");
for(const d of D){const a=document.createElement("a");a.className="opt"+(d.id===cur?" cur":"");a.href="./?ui="+d.id;
const b=document.createElement("b");b.textContent=d.name+(d.id===cur?"  \u2713":"");const s=document.createElement("small");s.textContent=d.blurb;a.append(b,s);sheet.append(a)}
const open=v=>{sheet.classList.toggle("on",v);veil.classList.toggle("on",v);if(v)sheet.querySelector(".opt")?.focus()};
r.querySelector(".tab").onclick=()=>open(true);veil.onclick=()=>open(false);
r.addEventListener("keydown",e=>{if(e.key==="Escape"){e.stopPropagation();open(false)}});
const add=()=>document.body.appendChild(host);document.body?add():addEventListener("DOMContentLoaded",add)})()</script>`
}

function renderDesign(id: string): string {
  const page = UI_PAGES.get(id) ?? UI_PAGES.get(DEFAULT_DESIGN)
  if (!page) return "<!doctype html><title>Swarm</title><p>The ui/ folder is missing next to index.ts.</p>"
  const script = switcherScript(UI_PAGES.has(id) ? id : DEFAULT_DESIGN)
  const at = page.lastIndexOf("</body>")
  return at === -1 ? page + script : page.slice(0, at) + script + page.slice(at)
}

function designsPage(current: string): string {
  const items = DESIGNS.map(
    (design) =>
      `<a href="./?ui=${design.id}"${design.id === current ? ' class="cur"' : ""}><b>${escapeHtml(design.name)}${design.id === current ? " ✓" : ""}</b><small>${escapeHtml(design.blurb)}</small></a>`,
  ).join("")
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Swarm · designs</title>
<style>body{margin:0;font:15px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:Canvas;color:CanvasText}main{max-width:520px;margin:0 auto;padding:24px 16px}h1{font-size:20px;margin:0 0 4px}p{margin:0 0 16px;opacity:.7}
a{display:flex;flex-direction:column;gap:2px;padding:14px;margin:0 0 10px;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:14px;color:inherit;text-decoration:none;min-height:56px}a.cur{border:2px solid #4f7cff}small{opacity:.7}</style></head>
<body><main><h1>Dashboard designs</h1><p>Pick one. Your choice is remembered in this browser.</p>${items}</main></body></html>`
}

function launchBrowser(url: string): string {
  const candidates: Array<[string, string[]]> = [
    ["am", ["start", "-a", "android.intent.action.VIEW", "-d", url, "-p", "com.android.chrome"]],
    ["am", ["start", "-a", "android.intent.action.VIEW", "-d", url]],
    ["termux-open-url", [url]],
    ["open", [url]],
    ["xdg-open", [url]],
  ]
  for (const [command, args] of candidates) {
    try {
      const result = spawnSync(command, args, { timeout: 8000, stdio: "ignore" })
      if (!result.error && result.status === 0) return command
    } catch {}
  }
  return ""
}

/** Small FIFO semaphore: at most `size` tasks run at once. */
function semaphore(size: number) {
  let active = 0
  const waiting: Array<() => void> = []
  return async function run<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= size) await new Promise<void>((resolve) => waiting.push(resolve))
    active += 1
    try {
      return await fn()
    } finally {
      active -= 1
      waiting.shift()?.()
    }
  }
}

type Member = {
  name: string
  role: Role
  model?: string
  agentID: string
  sessionID?: string
  createdAt: string
  runs: number
  status: "idle" | "working" | "failed"
  /** Prompt of the current (or last) turn. */
  task?: string
  startedAt?: string
  finishedAt?: string
  lastReport?: string
  lastMs?: number
  tokensIn?: number
  tokensOut?: number
  /** Transient: what the member is doing right now (tool / shell). Not persisted. */
  activity?: { text: string; time: string }
}

type RosterFile = {
  title: string
  createdAt: string
  boardSeq: number
  goal?: string
  members: Record<string, Omit<Member, "activity">>
}

type RunSummary = {
  id: string
  goal: string
  startedAt: string
  endedAt?: string
  members: Array<{ name: string; role: Role; status: "queued" | "working" | "ok" | "failed"; ms?: number }>
}

type Swarm = {
  key: string
  swarmDir: string
  members: Map<string, Member>
  buildState(): Promise<any>
  ensureUi(): Promise<number>
  closeUi(): Promise<void>
  runTasks(goal: string, tasks: any[], parentID: string): Promise<{ content: string; metadata: any }>
  send(to: string, text: string, wake: boolean, parentID: string): Promise<string>
  dashboard(): Promise<string>
  status(): string
  kill(names: string[]): Promise<string>
  post(agent: string, text: string): Promise<number>
  board(since?: number, limit?: number): Promise<any[]>
  head(): number
  memberBySession(sessionID: string): Member | undefined
  touch(): void
}

const MAX_REPORT = 60_000

export default Plugin.define({
  id: "swarm",
  async setup(ctx) {
    const options: any = ctx.options ?? {}
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 20 * 60 * 1000
    const concurrency = Number(options.concurrency) > 0 ? Number(options.concurrency) : 4
    const defaultDesign = typeof options.ui === "string" ? options.ui : DEFAULT_DESIGN

    const root = ctx.location.directory
    const swarmRoot = join(root, ".swarm")

    const swarms = new Map<string, Swarm>()
    const creating = new Map<string, Promise<Swarm>>()
    const agentOwner = new Map<string, { swarm: Swarm; name: string }>()
    const sessionOwner = new Map<string, Swarm>()

    const safeKey = (id: string) => String(id || "default").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 96) || "default"

    async function makeSwarm(key: string): Promise<Swarm> {
      const swarmDir = join(swarmRoot, key)
      const runsDir = join(swarmDir, "runs")
      const rosterPath = join(swarmDir, "members.json")
      const boardPath = join(swarmDir, "board.jsonl")

      const members = new Map<string, Member>()
      const registrations = new Map<string, { dispose(): Promise<void> }>()
      const byAgent = new Map<string, string>()
      const memberLocks = new Map<string, Promise<unknown>>()
      const limit = semaphore(concurrency)
      const runs: RunSummary[] = []
      let boardSeq = 0
      let lastGoal = ""
      let rosterCreated = new Date().toISOString()
      let saveChain: Promise<void> = Promise.resolve()
      let boardChain: Promise<void> = Promise.resolve()
      let self: Swarm

      // --- change notification for the live UI (server-sent events) ---------
      const listeners = new Set<() => void>()
      let notifyTimer: any
      function touch() {
        if (notifyTimer) return
        notifyTimer = setTimeout(() => {
          notifyTimer = undefined
          for (const listener of listeners) {
            try {
              listener()
            } catch {}
          }
        }, 120)
      }

      const memberID = (name: string) => `swarm-${slug(name)}-${shortHash(`${key}:${name}`)}`

      async function loadRoster() {
        try {
          const raw = JSON.parse(await readFile(rosterPath, "utf8"))
          boardSeq = Number.isFinite(raw?.boardSeq) ? Number(raw.boardSeq) : 0
          lastGoal = typeof raw?.goal === "string" ? raw.goal : ""
          rosterCreated = typeof raw?.createdAt === "string" ? raw.createdAt : rosterCreated
          for (const [name, value] of Object.entries<any>(raw?.members ?? {})) {
            if (!value || typeof value !== "object") continue
            const role: Role = (ROLES as readonly string[]).includes(value.role) ? value.role : "research"
            const str = (v: any) => (typeof v === "string" ? v : undefined)
            members.set(name, {
              name,
              role,
              model: str(value.model),
              agentID: str(value.agentID) ?? memberID(name),
              sessionID: str(value.sessionID),
              createdAt: str(value.createdAt) ?? new Date().toISOString(),
              runs: Number(value.runs) || 0,
              // A member that was mid-turn when OpenCode stopped is not working any more.
              status: value.status === "failed" ? "failed" : "idle",
              task: str(value.task),
              startedAt: str(value.startedAt),
              finishedAt: str(value.finishedAt),
              lastReport: str(value.lastReport),
              lastMs: Number(value.lastMs) || undefined,
              tokensIn: Number(value.tokensIn) || 0,
              tokensOut: Number(value.tokensOut) || 0,
            })
          }
        } catch {}
        try {
          const text = await readFile(boardPath, "utf8")
          for (const line of text.split("\n")) {
            if (!line.trim()) continue
            try {
              const row = JSON.parse(line)
              if (Number.isFinite(row?.seq) && row.seq > boardSeq) boardSeq = Number(row.seq)
            } catch {}
          }
        } catch {}
        try {
          const entries = await readdir(runsDir, { withFileTypes: true })
          for (const entry of entries) {
            if (!entry.isDirectory()) continue
            try {
              const manifest = JSON.parse(await readFile(join(runsDir, entry.name, "manifest.json"), "utf8"))
              runs.push({
                id: String(manifest.runId ?? entry.name),
                goal: String(manifest.goal ?? ""),
                startedAt: String(manifest.startedAt ?? manifest.createdAt ?? ""),
                endedAt: String(manifest.endedAt ?? manifest.createdAt ?? ""),
                members: (Array.isArray(manifest.results) ? manifest.results : []).map((r: any) => ({
                  name: String(r.member),
                  role: r.role,
                  status: r.status === "ok" ? "ok" : "failed",
                  ms: Number(r.ms) || undefined,
                })),
              })
            } catch {}
          }
          runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt))
          if (runs.length > 30) runs.splice(0, runs.length - 30)
        } catch {}
      }

      function saveRoster(): Promise<void> {
        const plain: Record<string, Omit<Member, "activity">> = {}
        for (const [name, member] of members) {
          const { activity: _activity, ...rest } = member
          plain[name] = rest
        }
        const snapshot: RosterFile = {
          title: basename(root) || "swarm",
          createdAt: rosterCreated,
          boardSeq,
          goal: lastGoal,
          members: plain,
        }
        touch()
        saveChain = saveChain
          .then(async () => {
            await mkdir(swarmDir, { recursive: true })
            const tmp = `${rosterPath}.tmp`
            await writeFile(tmp, JSON.stringify(snapshot, null, 2), "utf8")
            await rename(tmp, rosterPath)
          })
          .catch(() => {})
        return saveChain
      }

      function boardAppend(agent: string, text: string, to?: string): Promise<number> {
        boardSeq += 1
        const seq = boardSeq
        const row: any = { seq, agent, text, time: new Date().toISOString() }
        if (to) row.to = to
        // Serialise writes so rows land in seq order even when members post at once.
        boardChain = boardChain
          .then(async () => {
            await mkdir(swarmDir, { recursive: true })
            await appendFile(boardPath, `${JSON.stringify(row)}\n`, "utf8")
          })
          .catch(() => {})
        return boardChain.then(() => {
          touch()
          return seq
        })
      }

      async function boardRead(since = 0, limitRows = 40): Promise<any[]> {
        await boardChain
        try {
          const text = await readFile(boardPath, "utf8")
          const rows: any[] = []
          for (const line of text.split("\n")) {
            if (!line.trim()) continue
            try {
              const row = JSON.parse(line)
              if (Number(row?.seq) > since) rows.push(row)
            } catch {}
          }
          return rows.slice(-Math.max(1, limitRows))
        } catch {
          return []
        }
      }

      async function buildState() {
        const rows = await boardRead(0, 500)
        const lastSeen = new Map<string, string>()
        for (const row of rows) {
          if (typeof row?.agent === "string" && typeof row?.time === "string") lastSeen.set(row.agent, row.time)
        }

        const wires = new Map<string, { from: string; to: string; count: number; last: string }>()
        for (const row of rows) {
          const from = typeof row?.agent === "string" ? row.agent : ""
          const to = typeof row?.to === "string" ? row.to : ""
          if (!from || !to || typeof row?.time !== "string") continue
          const targets = to === "@all" ? [...members.keys()] : [to]
          for (const target of targets) {
            if (!target || target === from) continue
            const wireKey = `${from}\u0000${target}`
            const prev = wires.get(wireKey)
            if (prev) {
              prev.count += 1
              prev.last = row.time
            } else {
              wires.set(wireKey, { from, to: target, count: 1, last: row.time })
            }
          }
        }
        const now = Date.now()
        const interactions = [...wires.values()]
          .filter((wire) => wire.from === "lead" || wire.to === "lead" || members.has(wire.from) || members.has(wire.to))
          .map((wire) => {
            const age = now - new Date(wire.last).getTime()
            const target = members.get(wire.to)
            const active = (Number.isFinite(age) && age < 20000) || (target?.status === "working" && wire.from === "lead")
            return { ...wire, active }
          })
          .sort((a, b) => b.last.localeCompare(a.last))

        let tokensIn = 0
        let tokensOut = 0
        for (const member of members.values()) {
          tokensIn += member.tokensIn ?? 0
          tokensOut += member.tokensOut ?? 0
        }

        return {
          title: basename(root) || "swarm",
          session: key,
          dir: root,
          goal: lastGoal,
          head: boardSeq,
          now: new Date(now).toISOString(),
          updated: new Date(now).toISOString(),
          tokens: { input: tokensIn, output: tokensOut },
          concurrency,
          members: [...members.values()]
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
            .map((member) => ({
              name: member.name,
              role: member.role,
              runs: member.runs,
              status: member.status,
              model: member.model ?? null,
              last: lastSeen.get(member.name) ?? member.finishedAt ?? member.createdAt,
              created: member.createdAt,
              task: member.task ? oneLine(member.task, 240) : null,
              startedAt: member.startedAt ?? null,
              finishedAt: member.finishedAt ?? null,
              ms: member.lastMs ?? null,
              tokens: { input: member.tokensIn ?? 0, output: member.tokensOut ?? 0 },
              activity: member.activity ?? null,
              summary: member.lastReport ? oneLine(member.lastReport, 200) : null,
            })),
          board: rows.slice(-150).map((row) => ({ seq: row.seq, agent: row.agent, text: row.text, time: row.time, to: row.to ?? null })),
          interactions,
          runs: runs.slice(-12).reverse(),
        }
      }

      async function memberDetail(name: string) {
        const member = members.get(name)
        if (!member) return undefined
        const rows = await boardRead(0, 500)
        return {
          name: member.name,
          role: member.role,
          model: member.model ?? null,
          status: member.status,
          runs: member.runs,
          created: member.createdAt,
          task: member.task ?? null,
          startedAt: member.startedAt ?? null,
          finishedAt: member.finishedAt ?? null,
          ms: member.lastMs ?? null,
          tokens: { input: member.tokensIn ?? 0, output: member.tokensOut ?? 0 },
          activity: member.activity ?? null,
          report: member.lastReport ?? null,
          session: member.sessionID ?? null,
          board: rows
            .filter((row) => row?.agent === name || row?.to === name || row?.to === "@all")
            .slice(-30)
            .map((row) => ({ seq: row.seq, agent: row.agent, text: row.text, time: row.time, to: row.to ?? null })),
        }
      }

      // --- live dashboard server ------------------------------------------
      let uiPort: number | undefined
      let uiStart: Promise<number> | undefined
      let uiServer: Server | undefined
      const streams = new Set<ServerResponse>()

      function hostAllowed(host: string | undefined): boolean {
        if (!host) return true
        const name = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase()
        return name === "127.0.0.1" || name === "localhost" || name === "::1"
      }

      function json(response: ServerResponse, status: number, value: unknown) {
        response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
        response.end(JSON.stringify(value))
      }

      function ensureUi(): Promise<number> {
        if (uiPort) return Promise.resolve(uiPort)
        if (uiStart) return uiStart
        uiStart = new Promise<number>((resolve, reject) => {
          const server = createServer(async (request, response) => {
            // Refuse DNS-rebinding style requests: the dashboard is for this machine only.
            if (!hostAllowed(request.headers.host)) {
              response.writeHead(403, { "content-type": "text/plain; charset=utf-8" })
              response.end("forbidden")
              return
            }
            const url = new URL(request.url ?? "/", "http://127.0.0.1")
            const path = url.pathname
            try {
              if (path === "/api/state") {
                json(response, 200, await buildState())
                return
              }
              if (path === "/api/member") {
                const detail = await memberDetail(url.searchParams.get("name") ?? "")
                if (!detail) return json(response, 404, { error: "no such member" })
                json(response, 200, detail)
                return
              }
              if (path === "/api/events") {
                response.writeHead(200, {
                  "content-type": "text/event-stream; charset=utf-8",
                  "cache-control": "no-store",
                  connection: "keep-alive",
                  "x-accel-buffering": "no",
                })
                response.write("retry: 2000\n\n")
                let sending = false
                let again = false
                const push = async () => {
                  if (sending) {
                    again = true
                    return
                  }
                  sending = true
                  try {
                    do {
                      again = false
                      const state = await buildState()
                      response.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`)
                    } while (again)
                  } catch {
                  } finally {
                    sending = false
                  }
                }
                const ping = setInterval(() => {
                  // Keeps proxies open and refreshes relative times / live wires.
                  void push()
                }, 5000)
                listeners.add(push)
                streams.add(response)
                const close = () => {
                  clearInterval(ping)
                  listeners.delete(push)
                  streams.delete(response)
                }
                request.on("close", close)
                response.on("error", close)
                void push()
                return
              }
              if (path === "/" || path === "/index.html" || path === "/designs") {
                const design = pickDesign(url.searchParams.get("ui"), request.headers.cookie, defaultDesign)
                const headers: Record<string, string> = {
                  "content-type": "text/html; charset=utf-8",
                  "cache-control": "no-store",
                  "x-content-type-options": "nosniff",
                  "referrer-policy": "no-referrer",
                }
                if (url.searchParams.get("ui") === design) {
                  headers["set-cookie"] = `swarm_ui=${design}; Path=/; Max-Age=31536000; SameSite=Strict`
                }
                response.writeHead(200, headers)
                response.end(path === "/designs" ? designsPage(design) : renderDesign(design))
                return
              }
              if (path === "/favicon.ico") {
                response.writeHead(204)
                response.end()
                return
              }
              response.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
              response.end("not found")
            } catch (error: any) {
              if (!response.headersSent) response.writeHead(500, { "content-type": "text/plain; charset=utf-8" })
              response.end(String(error?.message ?? error))
            }
          })
          server.on("error", (error) => {
            uiStart = undefined
            reject(error)
          })
          server.listen(0, "127.0.0.1", () => {
            const address = server.address()
            uiPort = typeof address === "object" && address ? address.port : 0
            uiServer = server
            void mkdir(swarmDir, { recursive: true })
              .then(() => writeFile(join(swarmDir, "ui.port"), String(uiPort), "utf8"))
              .catch(() => {})
            resolve(uiPort)
          })
        })
        return uiStart
      }

      async function closeUi() {
        for (const response of streams) {
          try {
            response.end()
          } catch {}
        }
        streams.clear()
        listeners.clear()
        const server = uiServer
        uiServer = undefined
        uiPort = undefined
        uiStart = undefined
        if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
      }

      // --- members ----------------------------------------------------------
      async function registerMember(member: Member) {
        const previous = registrations.get(member.agentID)
        if (previous) await previous.dispose().catch(() => {})
        const registration = await ctx.agent.transform((editor) => {
          editor.update(member.agentID as any, (agent) => {
            agent.name = `Swarm · ${member.name}` as any
            agent.description = `${member.role} member of the Swarm hive: ${member.name}`
            agent.mode = "subagent"
            agent.hidden = true
            agent.system = ROLE_SYSTEM[member.role]
            agent.permissions = rolePermissions(member.role)
            const model = member.model ? parseModel(member.model) : undefined
            if (model) agent.model = model as any
          })
        })
        registrations.set(member.agentID, registration)
        byAgent.set(member.agentID, member.name)
        agentOwner.set(member.agentID, { swarm: self, name: member.name })
      }

      async function createMember(name: string, role: Role, model?: string): Promise<Member> {
        const existing = members.get(name)
        if (existing && existing.role === role && existing.model === model) return existing
        if (existing) {
          if (existing.status === "working") {
            throw new Error(`member '${name}' is busy; wait for it before changing its role or model`)
          }
          if (existing.sessionID) {
            sessionOwner.delete(existing.sessionID)
            await ctx.session.remove({ sessionID: existing.sessionID as any }).catch(() => {})
          }
          existing.role = role
          existing.model = model
          existing.sessionID = undefined
          existing.status = "idle"
          await registerMember(existing)
          await saveRoster()
          return existing
        }
        const member: Member = {
          name,
          role,
          model,
          agentID: memberID(name),
          createdAt: new Date().toISOString(),
          runs: 0,
          status: "idle",
          tokensIn: 0,
          tokensOut: 0,
        }
        members.set(name, member)
        await registerMember(member)
        await saveRoster()
        return member
      }

      async function newSession(member: Member, parentID: string): Promise<string> {
        const session = await ctx.session.create({
          parentID,
          agent: member.agentID,
          title: `swarm · ${member.name}`,
          permissions: [],
        } as any)
        member.sessionID = session.id
        sessionOwner.set(session.id, self)
        await saveRoster()
        return session.id
      }

      /** One member handles one turn at a time; a second wake waits for the first. */
      function withMemberLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
        const previous = memberLocks.get(name) ?? Promise.resolve()
        const next = previous.catch(() => {}).then(fn)
        memberLocks.set(name, next)
        return next.finally(() => {
          if (memberLocks.get(name) === next) memberLocks.delete(name)
        })
      }

      async function turn(sessionID: string, text: string) {
        await ctx.session.prompt({ sessionID, text } as any)
        let timedOut = false
        try {
          await withTimeout(ctx.session.wait({ sessionID } as any), timeoutMs, () => {
            timedOut = true
            void ctx.session.interrupt({ sessionID, resume: false } as any).catch(() => {})
          })
        } catch (error: any) {
          if (timedOut) error.swarmTimeout = true
          throw error
        }
      }

      function runMember(member: Member, goal: string, prompt: string, parentID: string, onStart?: () => void) {
        return withMemberLock(member.name, () =>
          limit(async () => {
            onStart?.()
            const started = Date.now()
            member.status = "working"
            member.task = prompt
            member.startedAt = new Date(started).toISOString()
            member.activity = { text: "starting", time: member.startedAt }
            await saveRoster()
            let sessionID = member.sessionID
            try {
              if (!sessionID) sessionID = await newSession(member, parentID)
              const text = [
                `OVERALL GOAL: ${goal}`,
                `MESSAGE FROM LEAD: ${prompt}`,
                `WORKING DIRECTORY: ${root}`,
                `YOUR NAME IN THE SWARM: ${member.name} (${member.role})`,
                "",
                "Constraints:",
                "- Stay strictly inside your role and this message.",
                "- Do not spawn other agents or delegate.",
                "- You may read/update this swarm's board with swarm_board and swarm_post.",
                "- Verify your work where possible and report exact commands you ran.",
                "- Finish with a concise report. No filler.",
              ].join("\n")

              try {
                await turn(sessionID, text)
              } catch (error: any) {
                // A timed-out turn is a real failure: do not silently start it over.
                if (error?.swarmTimeout) throw error
                // The stored session may have been deleted outside the swarm; retry once fresh.
                if (!member.sessionID) throw error
                sessionOwner.delete(member.sessionID)
                member.sessionID = undefined
                sessionID = await newSession(member, parentID)
                await turn(sessionID, text)
              }

              const messages = await ctx.session.context({ sessionID } as any)
              const result = assistantText(messages as any)
              const report = result.text || "(member produced no text report)"
              const ms = Date.now() - started
              member.runs += 1
              member.status = "idle"
              member.lastReport = report.slice(0, MAX_REPORT)
              member.lastMs = ms
              member.finishedAt = new Date().toISOString()
              // context() returns the whole conversation, so its token sums are cumulative.
              member.tokensIn = Math.max(member.tokensIn ?? 0, result.input)
              member.tokensOut = Math.max(member.tokensOut ?? 0, result.output)
              member.activity = undefined
              await saveRoster()
              await boardAppend(member.name, `done: ${oneLine(report, 280)}`, "lead")
              return {
                member: member.name,
                status: "ok" as const,
                report,
                input: result.input,
                output: result.output,
                ms,
              }
            } catch (error: any) {
              const message = String(error?.message ?? error)
              member.status = "failed"
              member.lastReport = `FAILED: ${message}`
              member.lastMs = Date.now() - started
              member.finishedAt = new Date().toISOString()
              member.activity = undefined
              await saveRoster()
              await boardAppend(member.name, `failed: ${oneLine(message, 200)}`, "lead")
              return {
                member: member.name,
                status: "failed" as const,
                report: message,
                input: 0,
                output: 0,
                ms: Date.now() - started,
              }
            }
          }),
        )
      }

      function clock(iso: string): string {
        const date = new Date(iso)
        if (Number.isNaN(date.getTime())) return "--:--"
        return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
      }

      function ago(iso: string): string {
        const date = new Date(iso)
        if (Number.isNaN(date.getTime())) return "-"
        const seconds = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000))
        if (seconds < 60) return "now"
        const minutes = Math.round(seconds / 60)
        if (minutes < 60) return `${minutes}m ago`
        const hours = Math.round(minutes / 60)
        if (hours < 24) return `${hours}h ago`
        return `${Math.round(hours / 24)}d ago`
      }

      async function dashboard(): Promise<string> {
        const rows = await boardRead(0, 500)
        const lastSeen = new Map<string, string>()
        for (const row of rows) if (typeof row?.agent === "string") lastSeen.set(row.agent, row.time)

        const title = basename(root) || "swarm"
        const inner = 56
        const box = (text: string) => `│ ${text.padEnd(inner)} │`
        const top = `┌${"─".repeat(inner + 2)}┐`
        const bottom = `└${"─".repeat(inner + 2)}┘`
        const out: string[] = []

        out.push(top)
        out.push(box(`⬢ SWARM  ${title}`.slice(0, inner)))
        out.push(box(`session · ${key.slice(0, 24)}`))
        if (lastGoal) out.push(box(`goal · ${oneLine(lastGoal, inner - 9)}`))
        out.push(box(`${members.size} member(s) · ${rows.length} board message(s) · head #${boardSeq}`.slice(0, inner)))
        out.push(bottom)

        if (members.size === 0) {
          out.push("", "  The hive is empty.", "", "  Give the lead a task — it will invent names and grow the team.", "")
          out.push(`  ${swarmDir}`)
          return out.join("\n")
        }

        out.push("", "  MEMBERS")
        out.push("  ──────────────────────────────────────────────────────────")
        out.push("  NAME          ROLE      RUNS   STATE      LAST")
        const ordered = [...members.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        for (const member of ordered) {
          const glyph = member.status === "working" ? "◉" : member.status === "failed" ? "✕" : "○"
          out.push(
            `  ${member.name.slice(0, 12).padEnd(13)} ${member.role.padEnd(9)} ${String(member.runs).padEnd(6)} ${`${glyph} ${member.status}`.padEnd(10)} ${ago(lastSeen.get(member.name) ?? member.createdAt)}`,
          )
          if (member.status === "working" && member.activity) out.push(`                ↳ ${oneLine(member.activity.text, 52)}`)
        }
        out.push("", "  ○ idle   ◉ working   ✕ failed")

        out.push("", "  BOARD · latest 8")
        out.push("  ──────────────────────────────────────────────────────────")
        if (rows.length === 0) {
          out.push("  (no messages yet)")
        } else {
          for (const row of rows.slice(-8)) {
            const text = oneLine(String(row?.text ?? ""), 62)
            out.push(`  #${String(row?.seq ?? "?").padEnd(3)} ${clock(String(row?.time ?? ""))}  ${String(row?.agent ?? "?").slice(0, 10).padEnd(10)} ${text}`)
          }
        }

        out.push("", `  ${join(swarmDir, "members.json")} · ${join(swarmDir, "board.jsonl")}`)
        return out.join("\n")
      }

      async function runTasks(goal: string, tasks: any[], parentID: string) {
        lastGoal = goal
        const runId = `${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`
        const runDir = join(runsDir, runId)
        await mkdir(runDir, { recursive: true }).catch(() => {})

        const prepared = tasks.map((task: any, index: number) => ({
          index: index + 1,
          name: String(task?.name ?? `member-${index + 1}`).trim().slice(0, 48) || `member-${index + 1}`,
          role: (ROLES as readonly string[]).includes(task?.role) ? (task.role as Role) : "research",
          prompt: String(task?.prompt ?? "").trim(),
          model: typeof task?.model === "string" && task.model.trim() ? task.model.trim() : undefined,
        }))

        // One name may appear only once per wave with one role: later duplicates are merged.
        const seen = new Map<string, (typeof prepared)[number]>()
        const problems: string[] = []
        for (const task of prepared) {
          const first = seen.get(task.name)
          if (!first) {
            seen.set(task.name, task)
            continue
          }
          first.prompt = `${first.prompt}\n\nALSO: ${task.prompt}`
          problems.push(`'${task.name}' appeared more than once; its tasks were merged into one turn.`)
        }
        const unique = [...seen.values()]

        const summary: RunSummary = {
          id: runId,
          goal,
          startedAt: new Date().toISOString(),
          members: unique.map((task) => ({ name: task.name, role: task.role, status: "queued" as const })),
        }
        runs.push(summary)
        if (runs.length > 30) runs.splice(0, runs.length - 30)
        await saveRoster()

        const created: typeof unique = []
        for (const task of unique) {
          try {
            await createMember(task.name, task.role, task.model)
            created.push(task)
          } catch (error: any) {
            problems.push(String(error?.message ?? error))
            const entry = summary.members.find((m) => m.name === task.name)
            if (entry) entry.status = "failed"
          }
        }

        const results = await Promise.all(
          created.map(async (task) => {
            const member = members.get(task.name)!
            const entry = summary.members.find((m) => m.name === task.name)!
            await boardAppend("lead", oneLine(task.prompt, 160) || `task for ${member.name}`, member.name)
            const result = await runMember(member, goal, task.prompt, parentID, () => {
              entry.status = "working"
              touch()
            })
            entry.status = result.status
            entry.ms = result.ms
            touch()
            const reportPath = join(runDir, `${String(task.index).padStart(2, "0")}-${slug(task.name)}.md`)
            await writeFile(
              reportPath,
              `# ${task.name}\n\n- role: ${task.role}\n- agent: ${member.agentID}\n- session: ${member.sessionID ?? "-"}\n- status: ${result.status}\n- duration: ${Math.round(result.ms / 1000)}s\n\n## Task\n\n${task.prompt}\n\n## Report\n\n${result.report}\n`,
              "utf8",
            ).catch(() => {})
            return { ...result, index: task.index, role: task.role, reportPath }
          }),
        )
        results.sort((a, b) => a.index - b.index)
        summary.endedAt = new Date().toISOString()
        touch()

        await writeFile(
          join(runDir, "manifest.json"),
          JSON.stringify(
            {
              runId,
              goal,
              startedAt: summary.startedAt,
              endedAt: summary.endedAt,
              createdAt: summary.endedAt,
              directory: root,
              swarm: key,
              roster: [...members.values()].map((m) => ({ name: m.name, role: m.role, model: m.model, sessionID: m.sessionID })),
              results: results.map((r) => ({
                index: r.index,
                member: r.member,
                role: r.role,
                status: r.status,
                reportPath: r.reportPath,
                inputTokens: r.input,
                outputTokens: r.output,
                ms: r.ms,
              })),
            },
            null,
            2,
          ),
          "utf8",
        ).catch(() => {})

        const relativeRun = join(".swarm", key, "runs", runId)
        const ok = results.filter((r) => r.status === "ok").length
        const lines: string[] = [
          `SWARM ${runId} — ${results.length} member(s), ${ok} ok, ${results.length - ok} failed — goal: ${goal}`,
          `reports: ${relativeRun}/`,
          "",
        ]
        for (const problem of problems) lines.push(`! ${problem}`)
        if (problems.length) lines.push("")
        for (const result of results) {
          const budget = result.status === "ok" ? 3500 : 1200
          const body =
            result.report.length > budget
              ? `${result.report.slice(0, budget)}\n… [truncated, full report: ${result.reportPath}]`
              : result.report
          lines.push(
            `[${result.index}] ${result.role} · ${result.member} — ${result.status.toUpperCase()} (${result.input} in / ${result.output} out, ${Math.round(
              result.ms / 1000,
            )}s)`,
            body,
            "",
          )
        }
        return { content: lines.join("\n"), metadata: { runId, swarm: key, directory: runDir } }
      }

      async function send(to: string, text: string, wake: boolean, parentID: string): Promise<string> {
        const targets = to === "@all" ? [...members.values()] : ([members.get(to)].filter(Boolean) as Member[])
        if (targets.length === 0) {
          return `swarm_send: no member named '${to}'. Known members: ${[...members.keys()].join(", ") || "(none)"}`
        }
        await boardAppend("lead", text, to === "@all" ? "@all" : to)
        if (!wake) return `swarm_send: posted to ${to} (not woken).`
        const goal = lastGoal || "Continue the swarm's goal."
        const replies = await Promise.all(targets.map((member) => runMember(member, goal, text, parentID)))
        return replies.map((r) => `[${r.member}] ${r.status.toUpperCase()} (${Math.round(r.ms / 1000)}s)\n${r.report}`).join("\n\n")
      }

      async function kill(names: string[]): Promise<string> {
        const targets = names.includes("@all") ? [...members.keys()] : names
        const killed: string[] = []
        const skipped: string[] = []
        for (const name of targets) {
          const member = members.get(name)
          if (!member) continue
          if (member.sessionID) {
            if (member.status === "working") {
              await ctx.session.interrupt({ sessionID: member.sessionID, resume: false } as any).catch(() => {})
            }
            sessionOwner.delete(member.sessionID)
            await ctx.session.remove({ sessionID: member.sessionID as any }).catch(() => {})
          }
          const registration = registrations.get(member.agentID)
          if (registration) await registration.dispose().catch(() => {})
          registrations.delete(member.agentID)
          byAgent.delete(member.agentID)
          agentOwner.delete(member.agentID)
          members.delete(name)
          killed.push(name)
        }
        for (const name of targets) if (!members.has(name) && !killed.includes(name)) skipped.push(name)
        await saveRoster()
        if (killed.length) {
          await boardAppend("lead", `retired: ${killed.join(", ")}`)
          return `killed: ${killed.join(", ")}${skipped.length ? ` · unknown: ${skipped.join(", ")}` : ""}`
        }
        return `swarm_kill: no matching members.${skipped.length ? ` Unknown: ${skipped.join(", ")}` : ""}`
      }

      await loadRoster()

      self = {
        key,
        swarmDir,
        members,
        buildState,
        ensureUi,
        closeUi,
        runTasks,
        send,
        dashboard,
        status() {
          if (members.size === 0) return "Swarm roster is empty. Use swarm_run with names you choose to grow it."
          const lines = [...members.values()].map(
            (m) =>
              `${m.name} · ${m.role}${m.model ? ` · ${m.model}` : ""} · runs=${m.runs} · ${m.status}${
                m.status === "working" && m.activity ? ` (${oneLine(m.activity.text, 60)})` : ""
              } · session=${m.sessionID ? m.sessionID.slice(0, 12) : "-"}`,
          )
          return [`SWARM (${members.size} members, board head #${boardSeq})`, ...lines].join("\n")
        },
        kill,
        post: (agent, text) => boardAppend(agent, text),
        board: (since, limitRows) => boardRead(since, limitRows),
        head: () => boardSeq,
        memberBySession(sessionID: string) {
          for (const member of members.values()) if (member.sessionID === sessionID) return member
          return undefined
        },
        touch,
      }

      for (const member of members.values()) {
        if (member.sessionID) sessionOwner.set(member.sessionID, self)
        await registerMember(member)
      }

      return self
    }

    async function getSwarm(sessionID: string): Promise<Swarm> {
      const key = safeKey(sessionID)
      const existing = swarms.get(key)
      if (existing) return existing
      const pending = creating.get(key)
      if (pending) return pending
      const promise = makeSwarm(key)
        .then((swarm) => {
          swarms.set(key, swarm)
          creating.delete(key)
          return swarm
        })
        .catch((error) => {
          creating.delete(key)
          throw error
        })
      creating.set(key, promise)
      return promise
    }

    function ownedSwarm(context: any): Swarm | undefined {
      return sessionOwner.get(context?.sessionID) ?? agentOwner.get(context?.agent)?.swarm
    }

    async function migrateLegacy() {
      const legacyRoster = join(swarmRoot, "members.json")
      let raw: any
      try {
        raw = JSON.parse(await readFile(legacyRoster, "utf8"))
      } catch {
        return
      }
      let target: string | undefined
      for (const value of Object.values<any>(raw?.members ?? {})) {
        if (typeof value?.sessionID !== "string") continue
        try {
          const info: any = await ctx.session.get({ sessionID: value.sessionID } as any)
          if (info?.parentID) {
            target = info.parentID
            break
          }
        } catch {}
      }
      if (!target) return
      const dest = join(swarmRoot, safeKey(target))
      try {
        await readFile(join(dest, "members.json"), "utf8")
        return
      } catch {}
      await mkdir(dest, { recursive: true })
      for (const name of ["members.json", "board.jsonl", "ui.port"]) {
        try {
          await rename(join(swarmRoot, name), join(dest, name))
        } catch {}
      }
      try {
        await rename(join(swarmRoot, "runs"), join(dest, "runs"))
      } catch {}
    }

    await migrateLegacy()

    // Load every swarm that already exists on disk (one per coordinator session).
    try {
      const entries = await readdir(swarmRoot, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        try {
          await readFile(join(swarmRoot, entry.name, "members.json"), "utf8")
        } catch {
          continue
        }
        await getSwarm(entry.name).catch(() => {})
      }
    } catch {}

    // Live activity: watch member sessions for tool and shell calls so the
    // dashboard can show what each member is doing right now.
    const events = new AbortController()
    void (async () => {
      try {
        const stream = ctx.event.subscribe({
          types: ["session.tool.input.started", "session.shell.started", "session.text.started", "session.reasoning.started"] as any,
          signal: events.signal,
        })
        for await (const event of stream as AsyncIterable<any>) {
          const sessionID = event?.data?.sessionID
          if (typeof sessionID !== "string") continue
          const swarm = sessionOwner.get(sessionID)
          if (!swarm) continue
          const member = swarm.memberBySession(sessionID)
          if (!member || member.status !== "working") continue
          let text = ""
          if (event.type === "session.tool.input.started") text = `tool · ${String(event.data.name ?? "tool")}`
          else if (event.type === "session.shell.started") text = `$ ${oneLine(String(event.data?.shell?.command ?? ""), 120)}`
          else if (event.type === "session.text.started") text = "writing"
          else if (event.type === "session.reasoning.started") text = "thinking"
          if (!text) continue
          member.activity = { text, time: new Date().toISOString() }
          swarm.touch()
        }
      } catch {
        // Event stream unavailable or closed: the dashboard simply shows no live activity.
      }
    })()

    await ctx.agent.transform((editor) => {
      editor.update("swarm" as any, (agent) => {
        agent.name = "Swarm" as any
        agent.description =
          "Lead orchestrator that builds its own persistent, named team of specialists and coordinates them through a shared board. Each session has its own swarm. Cannot edit files or run commands itself."
        agent.mode = "primary"
        agent.system = LEAD_SYSTEM
        agent.permissions = [
          { action: "*", resource: "*", effect: "deny" },
          { action: "read", resource: "*", effect: "allow" },
          { action: "glob", resource: "*", effect: "allow" },
          { action: "grep", resource: "*", effect: "allow" },
          { action: "todowrite", resource: "*", effect: "allow" },
          { action: "swarm_run", resource: "*", effect: "allow" },
          { action: "swarm_send", resource: "*", effect: "allow" },
          { action: "swarm_board", resource: "*", effect: "allow" },
          { action: "swarm_post", resource: "*", effect: "allow" },
          { action: "swarm_status", resource: "*", effect: "allow" },
          { action: "swarm_ui", resource: "*", effect: "allow" },
          { action: "swarm_view", resource: "*", effect: "allow" },
          { action: "swarm_kill", resource: "*", effect: "allow" },
          { action: "question", resource: "*", effect: "allow" },
          { action: "read", resource: "*.env", effect: "ask" },
          { action: "read", resource: "*.env.*", effect: "ask" },
          { action: "read", resource: "*.env.example", effect: "allow" },
        ] as any
      })
    })

    async function openUi(sessionID: string) {
      const swarm = await getSwarm(sessionID)
      const port = await swarm.ensureUi()
      const url = `http://127.0.0.1:${port}/`
      const opened = launchBrowser(url)
      return { swarm, port, url, opened }
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "swarm_run",
        description:
          "Spawn or wake named swarm members in parallel and give each a task. A new name creates a new persistent member (agent + conversation); an existing name wakes that same member with its history. No roster limit. This session's swarm only. Returns compact reports and writes full reports under .swarm/<session>/runs/.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            goal: { type: "string", description: "The overall user goal this swarm is serving." },
            tasks: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                properties: {
                  name: {
                    type: "string",
                    description: "Member name you assign. Reuse an existing name to continue that member; a new name creates a new member.",
                  },
                  role: { type: "string", enum: [...ROLES] },
                  prompt: {
                    type: "string",
                    description:
                      "Self-contained instructions: goal, files/paths, constraints, expected output, verification.",
                  },
                  model: {
                    type: "string",
                    description: "Optional model override as provider/model or provider/model#variant.",
                  },
                },
                required: ["name", "role", "prompt"],
                additionalProperties: false,
              },
            },
          },
          required: ["goal", "tasks"],
          additionalProperties: false,
        },
        execute: async (input: any, context: any) => {
          const goal = String(input?.goal ?? "").trim() || "Untitled swarm"
          const tasks = Array.isArray(input?.tasks) ? input.tasks : []
          if (tasks.length === 0) return { content: "swarm_run: no tasks provided." }
          const swarm = await getSwarm(context.sessionID)
          return swarm.runTasks(goal, tasks, context.sessionID)
        },
      } as any)

      editor.add({
        name: "swarm_send",
        description:
          "Post a message to this session's swarm board and optionally wake the target member(s) so they act on it. Use to:'@all' to reach the whole hive.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            to: { type: "string", description: "Member name, or '@all'." },
            text: { type: "string", description: "The message to deliver." },
            wake: { type: "boolean", description: "Wake the target(s) and return their replies. Default true." },
          },
          required: ["to", "text"],
          additionalProperties: false,
        },
        execute: async (input: any, context: any) => {
          const to = String(input?.to ?? "").trim()
          const text = String(input?.text ?? "").trim()
          if (!to || !text) return { content: "swarm_send: 'to' and 'text' are required." }
          const swarm = await getSwarm(context.sessionID)
          const content = await swarm.send(to, text, input?.wake !== false, context.sessionID)
          return { content }
        },
      } as any)

      editor.add({
        name: "swarm_board",
        description: "Read this session's swarm message board.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            since: { type: "number", description: "Only rows with seq greater than this." },
            limit: { type: "number", description: "Maximum rows to return (default 40, last rows)." },
          },
          additionalProperties: false,
        },
        execute: async (input: any, context: any) => {
          const swarm = ownedSwarm(context) ?? (await getSwarm(context.sessionID))
          const rows = await swarm.board(Number(input?.since) || 0, Number(input?.limit) || 40)
          if (rows.length === 0) return { content: "(board is empty)" }
          return {
            content: rows.map((row) => `#${row.seq} ${row.agent}${row.to ? ` → ${row.to}` : ""} · ${row.time}\n${row.text}`).join("\n\n"),
            metadata: { head: swarm.head() },
          }
        },
      } as any)

      editor.add({
        name: "swarm_post",
        description: "Post a plain message to this session's swarm board as the calling member.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
          additionalProperties: false,
        },
        execute: async (input: any, context: any) => {
          const text = String(input?.text ?? "").trim()
          if (!text) return { content: "swarm_post: 'text' is required." }
          const swarm = ownedSwarm(context) ?? swarms.get(safeKey(context?.sessionID))
          if (!swarm) return { content: "swarm_post: this agent is not part of a swarm." }
          const agent = agentOwner.get(context.agent)?.name ?? swarm.memberBySession(context?.sessionID)?.name ?? "lead"
          const seq = await swarm.post(agent, text)
          return { content: `posted as ${agent} (#${seq})` }
        },
      } as any)

      editor.add({
        name: "swarm_status",
        description: "Show this session's swarm roster, each member's role, runs and status, plus the board head.",
        options: { codemode: false },
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_input: any, context: any) => {
          const swarm = ownedSwarm(context) ?? (await getSwarm(context.sessionID))
          return { content: swarm.status(), metadata: { head: swarm.head(), swarm: swarm.key } }
        },
      } as any)

      editor.add({
        name: "swarm_ui",
        description:
          "Open this session's live Swarm dashboard in Chrome as a local web page: hive graph, member cards with live activity, runs and the shared board, pushed live.",
        options: { codemode: false },
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_input: any, context: any) => {
          const { swarm, port, url, opened } = await openUi(context.sessionID)
          return {
            content: opened ? `Swarm UI opened in Chrome → ${url}` : `Swarm UI is live → ${url} (open it manually)`,
            metadata: { url, port, opened, swarm: swarm.key },
          }
        },
      } as any)

      editor.add({
        name: "swarm_view",
        description:
          "Render this session's live swarm dashboard: members, their roles/runs/state/last activity, and the latest board messages. Output its content verbatim.",
        options: { codemode: false },
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_input: any, context: any) => {
          const swarm = await getSwarm(context.sessionID)
          return { content: await swarm.dashboard() }
        },
      } as any)

      editor.add({
        name: "swarm_kill",
        description: "Retire members of this session's swarm: delete their conversation and unregister their agent. Accepts one or more names, or '@all'.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            names: { type: "array", items: { type: "string" }, description: "Member names to retire, or ['@all']." },
          },
          required: ["names"],
          additionalProperties: false,
        },
        execute: async (input: any, context: any) => {
          const swarm = await getSwarm(context.sessionID)
          const wanted: string[] = Array.isArray(input?.names) ? input.names.map(String) : []
          return { content: await swarm.kill(wanted) }
        },
      } as any)
    })

    await ctx.command.transform((editor) => {
      editor.add({
        name: "swarm",
        description: "Open this session's live Swarm web UI in Chrome",
        execute: async (input: any) => {
          await openUi(input.sessionID)
        },
      } as any)
    })

    return async () => {
      events.abort()
      for (const swarm of swarms.values()) await swarm.closeUi().catch(() => {})
    }
  },
})
