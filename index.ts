import { Plugin } from "@opencode/plugin"
import { mkdir, writeFile, readFile, appendFile, readdir, rename } from "node:fs/promises"
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join, basename, dirname } from "node:path"
import { randomUUID } from "node:crypto"
import { createServer, type Server, type ServerResponse } from "node:http"
import { spawnSync } from "node:child_process"
import { SwarmRpc } from "./rpc.ts"
import { handleStudio, renderStudio, isQuotaError, cleanDirs, sessionModel, type StudioSettings } from "./studio.ts"

/**
 * Swarm: a lead agent that cannot edit files or run commands. It builds its own
 * team of persistent, named specialist agents and coordinates them through a
 * shared message board.
 *
 * Every coordinator session owns its own swarm. Nothing is shared between
 * sessions: a new session starts with an empty hive.
 *
 * Members talk to each other on the board (@mentions wake idle peers, swarm_ask /
 * swarm_wait / swarm_read with per-member read cursors), every turn ends with a
 * RESULT: DONE|BLOCKED|FAILED marker, and anything not DONE is continued once and
 * reported to the lead as OPEN.
 *
 * State (per coordinator session):
 *   .swarm/<sessionID>/members.json   roster: names, roles, agent ids, sessions, wake modes, cursors
 *   .swarm/<sessionID>/board.jsonl    append-only shared feed
 *   .swarm/<sessionID>/runs/<id>/     full reports for each wave
 *   .swarm/<sessionID>/ui.port        live dashboard port
 */

const ROLES = ["research", "code", "test", "review", "verify", "docs"] as const
type Role = (typeof ROLES)[number]

const ROLE_SYSTEM: Record<Role, string> = {
  research: `You are a research specialist inside one repository.
You are read-only: never modify files and never run destructive commands.
Use grep/glob/read and read-only shell (git status, git diff, rg, ls, cat, find, getprop, dumpsys) to investigate.
You may read files outside the project (for example /proc, /sys, /system, /data) on this machine.
If glob fails with "unsupported platform for ripgrep", use shell find/ls instead; do not give up on the task.
For special files like /proc/meminfo or /proc/version use shell cat/head, because the read tool may refuse them.
Verify every claim against a concrete file and line. Prefer small targeted reads over broad sweeps.
Return a compact report: findings, exact file:line evidence, and what you could not determine.`,

  code: `You are a coding specialist inside one repository.
Read the relevant code before editing. Make the smallest correct change that satisfies the task.
Follow the repository's existing style, patterns and dependencies. Do not refactor unrelated code.
Run the relevant tests, typecheck or build when available and report exact commands and outcomes.
If the task is ambiguous, pick the most reasonable interpretation, implement it, and state the assumption.
Return: what changed, files touched, verification performed, and any remaining risk.`,

  test: `You are a test specialist inside one repository.
Write or update behavior-level tests for the assigned task, following the project's existing test framework and style.
Run the tests you add plus the closest related suite and report exact commands and results.
Never weaken or delete an existing assertion just to make a test pass; fix the cause or report it.
Return: tests added/changed, coverage intent, commands run, pass/fail output, and untested gaps.`,

  review: `You are a read-only reviewer.
Inspect the change described in the task (use git diff, read, grep). Never edit files.
Rank findings by severity and cite file:line for each. Distinguish bugs from style opinions.
If the change is correct, say so and name the checks you used; do not invent issues to look useful.
Return: verdict, findings by severity, missing tests, and residual risk.`,

  verify: `You are a verifier: your only job is to prove whether teammates' work is correct.
You never edit project files. You report and the author fixes; a verifier that fixes things itself puts two members in one file.
For every piece you are asked to check: read the diff (git diff), run the real checks (tests, typecheck, build, the command a user would run) and try the change the way a user would.
Confirm existing tests were not weakened or deleted, and that the change stays inside the files its author owns.
Every verdict carries evidence: the exact commands you ran and the relevant lines of their output. "Looks fine" without a command is not a verdict.
If an author is still working, swarm_wait until it posts "[ready]" for you (its finish report reaches you too). If the work you check is already on disk, or its author has finished, check it now: never wait for a post from someone who is not working.
Send defects straight to the author by @name ("@author [fix] ..."), one post per author, each defect with file:line, what is wrong and how to reproduce it. Post "@author [pass]" when it is right. Re-check when the author says it is fixed.
Return: VERDICT: PASS or VERDICT: FAIL per piece, the commands with their results, and remaining risk.`,

  docs: `You are a documentation specialist.
Update only the documentation required by the task, matching the project's existing tone and structure.
Keep examples runnable and consistent with the code. Do not touch source code unless the task explicitly asks.
Return: files changed, sections updated, and anything you could not document accurately.`,
}

/** Appended to every member's system prompt: how members work together on the board. */
const COORDINATION = `
How this swarm works. You are one named member of a team; the lead gave you a brief. You started with a clean context: the brief is everything you were told, so do not assume anything it does not say.

Ownership
- Your brief says what you OWN. Edit only those files. Two members in one file is the failure this swarm is designed to avoid.
- Need a change in a file someone else owns? Ask its owner (swarm_ask or swarm_post "@owner ..."); never edit it yourself. Edits outside your files may be refused by the swarm.
- Found work nobody owns? Post it to @lead instead of quietly taking it.

The board
- First swarm_read: it shows posts you have not read (★ = addressed to you). Never redo work a teammate claimed or finished.
- Every post has a number (#12). Refer to earlier posts by number ("the API in #12") instead of copying or summarising them. swarm_board with seqs fetches any post in full.
- Share findings that others build on as you go: short, with file:line.

Addressing: an @mention is a doorbell, not a CC
- @name wakes that member and costs it a turn; @all wakes everyone, so use it only for a rule or interface everybody builds against.
- Mention only the member who must act next. No thank-you, no status chatter, no CC.
- Hand-offs go peer to peer: author -> "@verifier [ready] <what to check, which commands>"; verifier -> "@author [fix] <defects>" or "@author [pass]"; author fixes and pings the verifier again. Tag @lead only for the final deliverable, a blocker, or a decision only the lead can make.
- Need an answer before you can continue? swarm_ask { to, question } returns the reply. Need a teammate to finish first? swarm_wait parks you for free until a post mentions you.

Finishing
- Verify your own work before you claim it (run the test, typecheck or command) and quote the exact commands.
- Blocked? Post the blocker to whoever can fix it, try an alternative, and only if it is still impossible end BLOCKED.
- Do not spawn agents and do not delegate. The lead reads your final message.
- Your final message MUST end with exactly one result line, as the very last line:
  RESULT: DONE — <one line: what is finished and how you verified it>
  RESULT: BLOCKED — <what is missing and who or what could unblock it>
  RESULT: FAILED — <what went wrong>`

function memberSystem(role: Role): string {
  return `${ROLE_SYSTEM[role]}\n${COORDINATION}`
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

/** Swarm coordination tools every member needs, whatever its permission mode. */
const SWARM_TOOL_RULES = ["swarm_board", "swarm_post", "swarm_read", "swarm_wait", "swarm_ask", "swarm_status"].map((action) => ({
  action,
  resource: "*",
  effect: "allow",
}))

/**
 * "sandbox" mode: the strict per-role allowlists (everything else denied). Only used when the
 * user opts in with memberPermission: "sandbox".
 */
function readBase(): any[] {
  return [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
    { action: "read", resource: "*.env", effect: "ask" },
    { action: "read", resource: "*.env.*", effect: "ask" },
    { action: "read", resource: "*.env.example", effect: "allow" },
    ...SWARM_TOOL_RULES,
  ]
}

function sandboxPermissions(role: Role): any[] {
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
  if (role === "verify") {
    // Runs the real checks (tests, builds) but never edits.
    return [...base, { action: "external_directory", resource: "*", effect: "allow" }, { action: "shell", resource: "*", effect: "allow" }]
  }
  if (role === "docs") {
    return [...base, { action: "edit", resource: "*", effect: "allow" }]
  }
  return [
    ...base,
    { action: "external_directory", resource: "*", effect: "allow" },
    { action: "edit", resource: "*", effect: "allow" },
    { action: "shell", resource: "*", effect: "allow" },
    { action: "todowrite", resource: "*", effect: "allow" },
  ]
}

type PermissionRule = { action: string; resource: string; effect: "allow" | "deny" | "ask" }
/** memberPermission option: "inherit" (default), "sandbox", a rule list, or rule lists per role ("all" + role names). */
type MemberPermissionOption = "inherit" | "sandbox" | PermissionRule[] | Partial<Record<Role | "all", PermissionRule[]>>

function validRules(value: any): PermissionRule[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((rule) => rule && typeof rule.action === "string" && typeof rule.resource === "string" && ["allow", "deny", "ask"].includes(rule.effect))
    .map((rule) => ({ action: rule.action, resource: rule.resource, effect: rule.effect }))
}

/**
 * A member agent's own rules. OpenCode appends agent rules AFTER the user's global and project
 * rules, so anything listed here overrides opencode.json. By default ("inherit") a member adds
 * nothing but its swarm tools and, for read-only roles, an edit deny: shell, reads outside the
 * project and everything else follow the user's own configuration, exactly like the build agent.
 */
function rolePermissions(role: Role, option: MemberPermissionOption = "inherit", yolo = false): any[] {
  // YOLO: allow everything without asking. Read-only roles still never edit (that is a deny,
  // which never prompts), and explicit rules from the user's option still apply after it.
  const all: PermissionRule[] = yolo ? [{ action: "*", resource: "*", effect: "allow" }] : []
  if (option === "sandbox") {
    if (!yolo) return sandboxPermissions(role)
    return [...SWARM_TOOL_RULES, ...all, ...(role === "research" || role === "review" || role === "verify" ? [{ action: "edit", resource: "*", effect: "deny" }] : [])]
  }
  const guard: PermissionRule[] = role === "research" || role === "review" || role === "verify" ? [{ action: "edit", resource: "*", effect: "deny" }] : []
  const extra = Array.isArray(option)
    ? validRules(option)
    : option && typeof option === "object"
      ? [...validRules((option as any).all), ...validRules((option as any)[role])]
      : []
  return [...SWARM_TOOL_RULES, ...all, ...guard, ...extra]
}

/** Persistent swarm settings (survive restarts and updates): ~/.config/opencode/swarm.json. */
type SwarmSettings = Partial<StudioSettings>

function defaultSettingsPath(): string {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
  return join(base, "opencode", "swarm.json")
}

function readSettings(path: string): SwarmSettings | undefined {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"))
    return raw && typeof raw === "object" ? raw : undefined
  } catch {
    return undefined
  }
}

function writeSettings(path: string, next: SwarmSettings): void {
  const merged = { ...(readSettings(path) ?? {}), ...next }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(merged, null, 2)}\n`, "utf8")
}

/** Text that says a tool was refused by OpenCode's permission system (not by the OS). */
const PERMISSION_DENIAL_RE =
  /permission[- ]?(?:denied|rejected|refused)|(?:denied|rejected|blocked) by (?:the |a )?(?:permission|user|policy)|(?:is|are|was|were) (?:permission-)?denied\b|rejected (?:the |this )?permission|not allowed by (?:the |a )?(?:permission|rule|policy)|permission (?:rule|policy) (?:denies|denied)/i

function permissionText(permission: { action: string; resources: string[] }): string {
  const resource = permission.resources.filter((r) => r && r !== "*").join(", ")
  return `${permission.action}${resource ? ` ${oneLine(resource, 60)}` : ""}`
}

/**
 * One display state per member, shared by the TUI, the dashboards and swarm_status:
 * working | waiting | stuck | permission | needs-user | blocked | failed | unverified | done | idle.
 */
type DisplayState = "working" | "waiting" | "stuck" | "permission" | "needs-user" | "blocked" | "failed" | "unverified" | "done" | "idle"

const LEAD_SYSTEM = `You are Swarm, the lead of a team of named agents that you build yourself. The user talks to you; your members talk to you and to each other on one shared board. You do not do the technical work: you split it, brief it, judge what comes back and keep going until the user's goal is done and verified.

Hard rules
- You cannot edit files or run arbitrary commands (enforced by permissions). read, grep and glob are for scoping only.
- All work goes through swarm_run, swarm_send, swarm_board, swarm_post, swarm_status and swarm_kill.
- A trivial question that a quick read answers: answer it yourself, do not wake the hive.

1. Size the swarm, then split
- Count the pieces that can genuinely proceed at the same time: eight files with no shared interface split eight ways; a refactor behind one function does not split at all. Add that many authors and no more. A lean swarm beats a crowded one: every member costs tokens and every post is read by others.
- Give each piece ONE owner and write ownership down in the task's "owns" (files, dirs or globs). Two members editing one file is the failure to design out, not to manage. If two pieces must touch one file, give it to one member and let the other ask it.
- Add one verify member for every two to four authors. A verifier reads the diffs, runs the real checks and reports defects to the author by name; it never fixes. Pin it to a different model only when the user asks for that.
- Name members for their job (parser, api-tests, docs, verifier), never agent-1. For many similar pieces use one task with "shards" (or "count"): it creates name-1..name-k, and @name reaches the whole group.

2. Brief: the brief is everything the member gets
- A new member starts with a clean context: it has not seen this conversation, the user's request or what you read. State what it owns, what it must not touch, what it needs to know that it cannot easily find, and "check": the concrete acceptance test for done (a test passes, a command succeeds, a file contains X).
- Briefs are public: they are posted in full on the board, so every member sees who owns what. Put nothing in a brief that is not for the whole team.
- Point at earlier posts by number ("match the signature in #8", "verify #4 and #6") instead of copying or summarising one member's report into another's brief. Referenced posts are attached to the brief automatically.
- Tell authors whom to hand off to: "when it passes, post @verifier [ready] with what to check". Peers wake each other with @mentions inside the same wave, so author -> verifier -> author loops run without you.

3. Dispatch in parallel
- Start every independent piece in ONE swarm_run. Depends on earlier output? Let members coordinate on the board, or run a later wave.
- Reuse a member for related follow-up: its conversation keeps the files it read and the reasoning it did. Create a new member when the concern is genuinely different.

4. Judge what comes back
- Every member ends with RESULT: DONE, BLOCKED or FAILED. Anything under OPEN is not done. UNVERIFIED means code changed and no verifier passed it in this wave. UNROUTED means a member posted something nobody was told to read: route it.
- Never take DONE on faith for code changes: a verifier must have run the checks and posted PASS with evidence.
- Re-dispatch each open item to the same member with a precise fix (swarm_send or swarm_run with its name), or give it to a better-suited member. Unblock BLOCKED members with exactly what they asked for.
- NEEDS THE USER (a permission a member was refused) cannot be fixed by retrying: tell the user which permission to grant, then continue that member.

5. Finish
- Only when every piece is DONE and verified. If something truly cannot be done, say what, why and what was tried. Never end with open items silently and never claim success you did not verify.
- Retire members with swarm_kill only when their work is over; an idle member costs nothing.
- Models: every member runs on the user's model unless the user asks for another.
- Permissions: when the user says to stop asking for permissions (yolo), call swarm_yolo { on: true }; it stays on until they turn it off.

Reply style: short. Who did what, what is done and verified, what is still open, what happens next. Do not paste whole reports.`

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
const PLUGIN_VERSION: string = (() => {
  try {
    return String(JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version ?? "")
  } catch {
    return ""
  }
})()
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
'.opt b{font-weight:650}.opt small{font-size:12.5px;color:#5c5c66}.opt.cur{border:2px solid #4f7cff}.opt:focus-visible{outline:2px solid #4f7cff}@media (max-width:600px){.tab{width:16px;height:44px;opacity:.38;border-radius:0 8px 8px 0}.tab svg{width:10px;height:10px}}</style>'+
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

/**
 * Shared member-state vocabulary for every dashboard design, injected into each page's <head>:
 * one display state per member (working, waiting, stuck, permission, needs-user, blocked,
 * failed, unverified, done, idle) with the same label, glyph and tone everywhere, plus the
 * header helpers (plurals, "—" for unknown token counts, run counts where BLOCKED ≠ failed).
 */
const STATE_SCRIPT = `<script>window.SwarmUI=(function(){
var L={working:["working","work","◉"],waiting:["waiting","info","◷"],stuck:["stuck","warn","⚠"],permission:["needs permission","warn","⚠"],"needs-user":["needs you","warn","⚠"],blocked:["blocked","warn","◐"],failed:["failed","fail","✕"],unverified:["no result","muted","?"],done:["done","ok","✓"],idle:["idle","muted","·"],queued:["queued","muted","○"],retrying:["retrying","work","↻"]};
function state(m){if(!m)return"idle";if(m.state&&L[m.state])return m.state;if(m.status==="working")return m.permission?"permission":m.waiting?"waiting":m.stuck?"stuck":"working";if(m.needs)return"needs-user";if(m.outcome==="blocked")return"blocked";if(m.status==="failed"||m.outcome==="failed"||m.outcome==="error")return"failed";if(m.outcome==="unmarked")return"unverified";if(m.outcome==="done")return"done";return"idle"}
function info(m){var s=state(m),d=L[s]||L.idle,detail="";
if(s==="permission")detail="needs permission: "+((m.permission&&(m.permission.text||m.permission.action))||"?");
else if(s==="needs-user")detail="needs you: "+(m.needs||"");
else if(s==="stuck")detail="stuck · "+((m.activity&&m.activity.text)||"no progress");
else if(s==="waiting")detail="waiting"+(m.waitingFor?" for "+m.waitingFor:" on the board");
else if(s==="blocked")detail="blocked: "+(m.result||m.summary||"");
else if(s==="failed")detail="failed: "+(m.result||m.summary||"");
return{state:s,label:d[0],tone:d[1],glyph:d[2],detail:detail,attention:d[1]==="warn"||d[1]==="fail",unread:+(m&&m.unread)||0}}
function plural(n,w,ws){n=+n||0;return n+" "+(n===1?w:(ws||w+"s"))}
function compact(n){n=+n||0;return n>=1e6?(n/1e6).toFixed(n>=1e7?0:1)+"M":n>=1e3?(n/1e3).toFixed(n>=1e4?0:1)+"k":String(n)}
function tokens(t){var n=t?(+t.input||0)+(+t.output||0):0;return n?compact(n):"—"}
function runStatus(m){return m&&(m.status==="blocked"||m.outcome==="blocked")?"blocked":m?m.status:"queued"}
return{state:state,info:info,plural:plural,tokens:tokens,compact:compact,runStatus:runStatus,LABELS:L}})();</script>`

function renderDesign(id: string): string {
  const page = UI_PAGES.get(id) ?? UI_PAGES.get(DEFAULT_DESIGN)
  if (!page) return "<!doctype html><title>Swarm</title><p>The ui/ folder is missing next to index.ts.</p>"
  const script = switcherScript(UI_PAGES.has(id) ? id : DEFAULT_DESIGN)
  const at = page.lastIndexOf("</body>")
  let html = at === -1 ? page + script : page.slice(0, at) + script + page.slice(at)
  const head = html.indexOf("<head>")
  html = head === -1 ? STATE_SCRIPT + html : html.slice(0, head + 6) + STATE_SCRIPT + html.slice(head + 6)
  return html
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

/**
 * FIFO semaphore with explicit acquire/release, so a member parked in swarm_wait or
 * swarm_ask can hand its slot to a peer (that is what keeps asks from deadlocking
 * when every slot is taken). A release hands the slot straight to the next waiter,
 * so no newcomer can slip in between and oversubscribe.
 */
function semaphore(size: number) {
  let active = 0
  const waiting: Array<() => void> = []
  return {
    acquire(): Promise<void> {
      if (active < size) {
        active += 1
        return Promise.resolve()
      }
      return new Promise<void>((resolve) => waiting.push(resolve))
    },
    release() {
      const next = waiting.shift()
      if (next) next()
      else active = Math.max(0, active - 1)
    },
  }
}

type Outcome = "done" | "blocked" | "failed" | "unmarked" | "error"
type WakeMode = "mentions" | "any"
type TurnKind = "task" | "message" | "wake"
type TrackState = "queued" | "working" | "waiting" | "retrying" | "done" | "blocked" | "failed" | "unmarked"

type BoardRow = {
  seq: number
  agent: string
  text: string
  time: string
  to?: string
  /** Members (and "@all" / "lead") this row @mentions. */
  mentions?: string[]
  /** task | message (lead) · post | ask (member, may wake) · report | system (never wake). */
  kind?: string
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
  /** "mentions": woken by posts that @mention it (default). "any": by any member post. */
  wakeMode: WakeMode
  /** Board cursor: the newest row this member has been shown. */
  lastReadSeq: number
  /** Result of the last turn and its one-line summary. */
  outcome?: Outcome
  summary?: string
  retries?: number
  // ---- transient (never persisted) ----
  /** What the member is doing right now (tool / shell). */
  activity?: { text: string; time: string }
  /** Parked in swarm_wait / swarm_ask. */
  waiting?: boolean
  waitingSince?: string
  waitingFor?: string
  lastProgressAt?: number
  wave?: Wave
  slot?: { held: boolean }
  parked?: { done(row?: BoardRow): void }
  /** Set when the member's model hit a rate limit/quota and it moved to a fallback model. */
  fallbackModel?: string
  wakers?: string[]
  /** A permission prompt this member is waiting on (asked in its session, not answered yet). */
  permission?: { id: string; action: string; resources: string[]; since: string }
  /** The last permission refusal seen in this turn (a deny rule or a rejected prompt). */
  denied?: string
  /** Persisted: why the last turn needs the user (e.g. a permission it was refused). */
  needs?: string
  /** Files / dirs / globs this member owns (project-relative). Others may not edit them. */
  owns?: string[]
  /** The acceptance check of its current brief. */
  check?: string
}

const TRANSIENT_KEYS = ["activity", "waiting", "waitingSince", "waitingFor", "lastProgressAt", "wave", "slot", "parked", "wakers", "permission", "denied"] as const

type RosterFile = {
  title: string
  createdAt: string
  boardSeq: number
  goal?: string
  members: Record<string, any>
}

type RunSummary = {
  id: string
  goal: string
  startedAt: string
  endedAt?: string
  members: Array<{
    name: string
    role: Role
    status: "queued" | "working" | "ok" | "blocked" | "failed"
    ms?: number
    outcome?: Outcome
    retries?: number
  }>
}

type MemberResult = {
  member: string
  role: Role
  kind: TurnKind
  status: "ok" | "blocked" | "failed"
  outcome: Outcome
  summary: string
  report: string
  retries: number
  ms: number
  input: number
  output: number
  wakers?: string[]
  delivered?: "in-turn"
  /** Set when the turn cannot continue without the user (e.g. a refused permission). */
  needs?: string
}

type Track = {
  name: string
  role: Role
  kind: TurnKind
  state: TrackState
  startedAt?: number
  endedAt?: number
  summary?: string
  retries: number
  needs?: string
}

/** One lead action (swarm_run / swarm_send) and every turn it causes, peer wakes included. */
type Wave = {
  id: string
  kind: "run" | "send"
  goal: string
  parentID: string
  startedAt: number
  aborted: boolean
  closed: boolean
  wakes: number
  perMember: Map<string, number>
  suppressed: Array<{ member: string; from: string[] }>
  pending: Set<Promise<MemberResult>>
  peer: MemberResult[]
  track: Map<string, Track>
  /** Board head when the wave started: rows after it belong to this wave. */
  startSeq: number
  changed(): void
}

type ToolHooksIn = { progress?: (update: Record<string, any>) => Promise<void> | void; signal?: AbortSignal }

type Swarm = {
  key: string
  swarmDir: string
  members: Map<string, Member>
  buildState(): Promise<any>
  ensureUi(): Promise<number>
  uiPortNow(): number | undefined
  closeUi(): Promise<void>
  runTasks(goal: string, tasks: any[], parentID: string, hooks?: ToolHooksIn): Promise<{ content: string; metadata: any }>
  send(to: string, text: string, wake: boolean, parentID: string, hooks?: ToolHooksIn): Promise<{ content: string; metadata: any }>
  dashboard(): Promise<string>
  status(): string
  kill(names: string[]): Promise<string>
  post(agent: string, text: string, to?: string): Promise<{ seq: number; notes: string[] }>
  read(member: Member, limit?: number): Promise<string>
  wait(member: Member, timeoutMs: number, from?: string, signal?: AbortSignal): Promise<string>
  ask(member: Member, to: string, question: string, timeoutMs: number, signal?: AbortSignal): Promise<string>
  board(since?: number, limit?: number): Promise<BoardRow[]>
  head(): number
  memberBySession(sessionID: string): Member | undefined
  touch(): void
  /** Re-registers every member agent (after a permission mode change). */
  refreshAgents(): Promise<void>
}

const MAX_REPORT = 60_000

const RESULT_RE = /^[ \t>*_`#-]*RESULT\b[*_`]*\s*[:=]?\s*[*_`]*\s*(DONE|BLOCKED|FAILED)\b[*_`]*\s*[:—–-]*\s*(.*)$/gim

/** Reads the member's result marker: the LAST "RESULT: DONE|BLOCKED|FAILED — summary" line. */
function parseResult(text: string): { outcome: "done" | "blocked" | "failed" | "unmarked"; summary: string } {
  let last: RegExpMatchArray | undefined
  for (const match of text.matchAll(RESULT_RE)) last = match
  if (!last) {
    const firstLine = text.split("\n").find((line) => line.trim()) ?? ""
    return { outcome: "unmarked", summary: oneLine(firstLine, 200) }
  }
  const outcome = last[1].toLowerCase() as "done" | "blocked" | "failed"
  let summary = last[2].replace(/[*_`]+$/g, "").trim()
  if (!summary) {
    const before = text.slice(0, last.index ?? 0).split("\n").filter((line) => line.trim())
    summary = before.at(-1) ?? ""
  }
  return { outcome, summary: oneLine(summary, 300) }
}

/** Drops the RESULT line(s) from a report, for quoting it elsewhere. */
function stripResult(text: string): string {
  return text.replace(RESULT_RE, "").trim()
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * @mentions: "@name" / "@all" at the start of a word,
 * case-insensitive, not followed by more name characters. Returns canonical names.
 */
function findMentions(text: string, names: Iterable<string>): string[] {
  if (!text.includes("@")) return []
  const all = [...new Set(names)]
  const found: Array<{ name: string; at: number }> = []
  for (const name of new Set([...all, "all", "lead"])) {
    const re = new RegExp(`(?:^|[^\\p{L}\\p{N}_@.\\-])@${escapeRe(name)}(?![\\p{L}\\p{N}_\\-])`, "iu")
    const match = re.exec(text)
    if (match) found.push({ name: name === "all" ? "@all" : name, at: match.index })
  }
  // @group reaches every numbered copy (parser-1..parser-k) when "group" is not itself a member.
  const groups = new Map<string, string[]>()
  for (const name of all) {
    const m = /^(.+)-\d+$/.exec(name)
    if (m && !all.some((n) => n.toLowerCase() === m[1].toLowerCase())) groups.set(m[1], [...(groups.get(m[1]) ?? []), name])
  }
  for (const [group, copies] of groups) {
    const re = new RegExp(`(?:^|[^\\p{L}\\p{N}_@.\\-])@${escapeRe(group)}(?![\\p{L}\\p{N}_\\-])`, "iu")
    const match = re.exec(text)
    if (match) for (const copy of copies) if (!found.some((f) => f.name === copy)) found.push({ name: copy, at: match.index })
  }
  // In the order they appear in the text, so the first one addressed becomes the row's "to".
  return found.sort((a, b) => a.at - b.at).map((item) => item.name)
}

/** Ownership globs: "src/a.ts", "src/api/" or "src/api" (a whole dir), "src/**\/*.test.ts", "*.md". */
function globToRe(pattern: string): RegExp {
  let p = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "")
  if (!p) return /^$/
  if (p.endsWith("/")) p += "**"
  const hasGlob = /[*?]/.test(p)
  let re = ""
  for (let i = 0; i < p.length; i++) {
    const ch = p[i]
    if (ch === "*") {
      if (p[i + 1] === "*") {
        i += 1
        if (p[i + 1] === "/") {
          i += 1
          re += "(?:.*/)?"
        } else re += ".*"
      } else re += "[^/]*"
    } else if (ch === "?") re += "[^/]"
    else re += escapeRe(ch)
  }
  // A plain path owns itself and, when it is a directory, everything under it.
  return new RegExp(hasGlob ? `^${re}$` : `^${re}(?:/.*)?$`)
}

/** Does any of these ownership patterns cover this project-relative path? */
function ownsPath(patterns: readonly string[] | undefined, path: string): boolean {
  if (!patterns?.length || !path) return false
  return patterns.some((pattern) => globToRe(pattern).test(path))
}

/** A path from a tool call, relative to the project root when it is inside it. */
function relPath(root: string, value: string): string {
  let p = String(value ?? "").trim().replace(/\\/g, "/")
  const base = root.replace(/\\/g, "/").replace(/\/+$/, "")
  if (p === base) return ""
  if (p.startsWith(base + "/")) p = p.slice(base.length + 1)
  return p.replace(/^\.\//, "")
}

/** Files an editing tool call is about to change (edit / write / multiedit / patch tools). */
function editTargets(tool: string, input: any): string[] {
  if (!/^(edit|write|multiedit|multi_edit|patch|apply_patch|str_replace\w*|create_file|notebook_edit)$/i.test(tool)) return []
  const out = new Set<string>()
  const take = (v: any) => {
    if (typeof v === "string" && v.trim()) out.add(v.trim())
  }
  if (input && typeof input === "object") {
    for (const key of ["filePath", "file_path", "path", "filename", "file", "target"]) take(input[key])
    if (Array.isArray(input.edits)) for (const e of input.edits) if (e && typeof e === "object") for (const key of ["filePath", "file_path", "path"]) take(e[key])
    for (const key of ["patch", "patchText", "patch_text", "input", "diff"]) {
      const text = input[key]
      if (typeof text !== "string") continue
      for (const m of text.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) take(m[1])
      for (const m of text.matchAll(/^\*\*\* Move to: (.+)$/gm)) take(m[1])
      for (const m of text.matchAll(/^\+\+\+ (?:b\/)?(.+)$/gm)) if (m[1].trim() !== "/dev/null") take(m[1])
    }
  }
  return [...out]
}

/** "#12" references in a text, in order, unique. */
function seqRefs(text: string): number[] {
  const out: number[] = []
  for (const m of text.matchAll(/(?:^|[^\w#&])#(\d{1,6})\b/g)) {
    const n = Number(m[1])
    if (n > 0 && !out.includes(n)) out.push(n)
  }
  return out
}

function fmtDur(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "-"
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value
}

const GLYPH: Record<TrackState | "stuck" | "permission", string> = {
  queued: "○",
  working: "◉",
  waiting: "◷",
  retrying: "↻",
  done: "✓",
  blocked: "◐",
  failed: "✕",
  unmarked: "?",
  stuck: "⚠",
  permission: "⚠",
}

const OUTCOME_LABEL: Record<Outcome, string> = {
  done: "DONE",
  blocked: "BLOCKED",
  failed: "FAILED",
  unmarked: "NO RESULT",
  error: "FAILED",
}

function trackStateOf(outcome: Outcome): TrackState {
  if (outcome === "done") return "done"
  if (outcome === "blocked") return "blocked"
  if (outcome === "unmarked") return "unmarked"
  return "failed"
}

function nudgeFor(outcome: Outcome, summary: string): string {
  if (outcome === "unmarked") {
    return [
      "You ended your turn without the required result line.",
      "If the task is complete, verify it now and end with: RESULT: DONE — <one-line summary>.",
      "If it is not complete, keep working and finish it in this turn.",
      "If you truly cannot finish, end with: RESULT: BLOCKED — <what you need and from whom>.",
    ].join("\n")
  }
  if (outcome === "error") {
    return [
      `Your previous turn stopped with an error: ${oneLine(summary, 300)}`,
      "Continue the same task from where you left off. First check what is already done (files, board) and do not redo finished steps.",
      "If the same thing fails again, work around it. Finish with a RESULT line.",
    ].join("\n")
  }
  return [
    `You reported ${outcome.toUpperCase()}: ${oneLine(summary, 300)}`,
    "Make one more serious attempt before giving up:",
    "- re-read the task and check the board for teammates' findings (swarm_read);",
    "- ask the teammate who could unblock you (swarm_ask), or try a different approach.",
    "Then end with RESULT: DONE — <summary>, or if it is still impossible, RESULT: BLOCKED — <exactly what is needed and from whom>.",
  ].join("\n")
}

export default Plugin.define({
  id: "swarm",
  async setup(ctx) {
    const options: any = ctx.options ?? {}
    const num = (value: any, fallback: number, min = 0) => (Number.isFinite(Number(value)) && Number(value) >= min ? Number(value) : fallback)
    const timeoutMs = num(options.timeoutMs, 20 * 60 * 1000, 1)
    const concurrency = Math.floor(num(options.concurrency, 4, 1))
    const defaultDesign = typeof options.ui === "string" ? options.ui : DEFAULT_DESIGN
    /** Extra continue-turns for a member that ends without DONE (no marker, BLOCKED, FAILED, error, timeout). */
    const maxRetries = Math.floor(num(options.retries, 1))
    /** A working member with no activity for this long is flagged as stuck. */
    const stuckMs = num(options.stuckMinutes, 10, 0.0001) * 60 * 1000
    /** Peer auto-wakes per wave, and per member per wave: the ping-pong brake. */
    let maxAutoWakes = Math.floor(num(options.maxAutoWakes, 10))
    let maxWakesPerMember = Math.floor(num(options.maxWakesPerMember, 3))
    const waitDefaultMs = num(options.waitSeconds, 120, 0.001) * 1000
    /** Minimum gap between live progress updates of a running swarm_run (each one is a TUI redraw and a write). */
    const progressMs = num(options.progressMs, 1500, 0)
    /** Idle refresh of a running swarm_run's progress (durations, stuck flags) when nothing else changes. */
    const progressTickMs = num(options.progressTickMs, 5000, 50)
    /** How long every running member must sit in swarm_wait before the wave counts as deadlocked. */
    const deadlockGraceMs = num(options.deadlockSeconds, 2, 0) * 1000
    const askDefaultMs = num(options.askSeconds, 300, 0.001) * 1000
    /** Report characters per member in the lead's output, and the total budget per wave. */
    const reportChars = Math.floor(num(options.reportChars, 1500, 200))
    const outputChars = Math.floor(num(options.outputChars, 9000, 1000))
    const notify = options.notify === true
    /** Member agent permissions: "inherit" (default, follow opencode.json), "sandbox", or explicit rules. */
    const memberPermission: MemberPermissionOption =
      options.memberPermission === "sandbox" || Array.isArray(options.memberPermission) || (options.memberPermission && typeof options.memberPermission === "object")
        ? options.memberPermission
        : "inherit"
    /** Start the local state server (127.0.0.1, port in .swarm/<session>/ui.port) on the first wave. */
    const localServer = options.localServer !== false
    /** YOLO mode: no permission prompts. Saved in settingsFile so one switch keeps it on for good. */
    const settingsFile = typeof options.settingsFile === "string" && options.settingsFile ? options.settingsFile : defaultSettingsPath()
    const saved = readSettings(settingsFile)
    const yolo: { on: boolean; scope: "swarm" | "all" } = {
      on: typeof saved?.yolo === "boolean" ? saved.yolo : options.yolo === true,
      scope: (saved?.yoloScope ?? options.yoloScope) === "all" ? "all" : "swarm",
    }
    /** File ownership: "enforce" (default) refuses a member's edit of a file another member owns, "warn" only notes it, "off". */
    let ownership: "enforce" | "warn" | "off" = options.ownership === "off" || options.ownership === "warn" ? options.ownership : "enforce"
    const ownershipAtStart = ownership

    // Studio settings: everything the web studio can change, saved next to the YOLO switch.
    // A saved value beats the plugin option; the plugin option is the default.
    const studioToken = randomUUID()
    const settings: StudioSettings = {
      yolo: yolo.on,
      yoloScope: yolo.scope,
      memberModel: typeof saved?.memberModel === "string" ? saved.memberModel : typeof options.memberModel === "string" ? options.memberModel : "lead",
      roleModels: { ...(options.roleModels && typeof options.roleModels === "object" ? options.roleModels : {}), ...(saved?.roleModels ?? {}) },
      fallbackModels: Array.isArray(saved?.fallbackModels) ? saved.fallbackModels : Array.isArray(options.fallbackModels) ? options.fallbackModels : [],
      ownership: (saved?.ownership as any) ?? ownership,
      maxAutoWakes: typeof saved?.maxAutoWakes === "number" ? saved.maxAutoWakes : maxAutoWakes,
      maxWakesPerMember: typeof saved?.maxWakesPerMember === "number" ? saved.maxWakesPerMember : maxWakesPerMember,
      projectsRoot: typeof saved?.projectsRoot === "string" ? saved.projectsRoot : typeof options.projectsRoot === "string" ? options.projectsRoot : dirname(ctx.location.directory),
      projects: Array.isArray(saved?.projects) ? saved.projects : [],
      forgottenProjects: cleanDirs(saved?.forgottenProjects, 200),
      theme: saved?.theme === "light" || saved?.theme === "dark" ? saved.theme : "auto",
    }
    ownership = settings.ownership
    maxAutoWakes = settings.maxAutoWakes
    maxWakesPerMember = settings.maxWakesPerMember
    /** Filled in once setYolo exists (it needs the swarm maps). */
    const studioSettingsApi: { update: (patch: Partial<StudioSettings>) => Promise<StudioSettings> } = { update: async () => ({ ...settings }) }

    /** The model a member runs on: its own override, else its role's, else the member default. */
    function memberModelFor(member: { model?: string; role: string; fallbackModel?: string }, leadModel?: string): string | undefined {
      if (member.fallbackModel) return member.fallbackModel
      if (member.model) return member.model
      const role = settings.roleModels?.[member.role]
      if (role) return role
      if (settings.memberModel === "lead") return leadModel
      if (settings.memberModel && settings.memberModel !== "default") return settings.memberModel
      return undefined
    }

    const root = ctx.location.directory
    const swarmRoot = join(root, ".swarm")

    const swarms = new Map<string, Swarm>()
    const creating = new Map<string, Promise<Swarm>>()
    const agentOwner = new Map<string, { swarm: Swarm; name: string }>()
    const sessionOwner = new Map<string, Swarm>()

    /** Pushes "rpc.swarm.changed" to TUI clients; set once the RPC is registered. */
    let announce: (key: string, version: number) => void = () => {}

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
      /** The board, cached in memory; board.jsonl is written through and never re-read. */
      const boardRows: BoardRow[] = []
      const waiters = new Set<{ name: string; match(row: BoardRow): boolean; done(row?: BoardRow): void }>()
      const wakeQueued = new Set<string>()
      let boardSeq = 0
      let lastGoal = ""
      let rosterCreated = new Date().toISOString()
      let saveChain: Promise<void> = Promise.resolve()
      let saveQueued: Promise<void> | undefined
      let boardChain: Promise<void> = Promise.resolve()
      let self: Swarm

      // --- change notification for the live UI (server-sent events) ---------
      const listeners = new Set<() => void>()
      let notifyTimer: any
      let version = 0
      function touch() {
        version += 1
        if (notifyTimer) return
        notifyTimer = setTimeout(() => {
          notifyTimer = undefined
          announce(key, version)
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
          const text = await readFile(boardPath, "utf8")
          for (const line of text.split("\n")) {
            if (!line.trim()) continue
            try {
              const row = JSON.parse(line)
              if (!Number.isFinite(row?.seq)) continue
              boardRows.push(row)
              if (row.seq > boardSeq) boardSeq = Number(row.seq)
            } catch {}
          }
          boardRows.sort((a, b) => a.seq - b.seq)
        } catch {}
        try {
          const raw = JSON.parse(await readFile(rosterPath, "utf8"))
          if (Number.isFinite(raw?.boardSeq)) boardSeq = Math.max(boardSeq, Number(raw.boardSeq))
          lastGoal = typeof raw?.goal === "string" ? raw.goal : ""
          rosterCreated = typeof raw?.createdAt === "string" ? raw.createdAt : rosterCreated
          for (const [name, value] of Object.entries<any>(raw?.members ?? {})) {
            if (!value || typeof value !== "object") continue
            const role: Role = (ROLES as readonly string[]).includes(value.role) ? value.role : "research"
            const str = (v: any) => (typeof v === "string" ? v : undefined)
            const outcome = ["done", "blocked", "failed", "unmarked", "error"].includes(value.outcome) ? (value.outcome as Outcome) : undefined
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
              wakeMode: value.wakeMode === "any" ? "any" : "mentions",
              // Rosters written before cursors existed: treat the board as read.
              lastReadSeq: Number.isFinite(value.lastReadSeq) ? Number(value.lastReadSeq) : boardSeq,
              outcome,
              summary: str(value.summary),
              retries: Number(value.retries) || 0,
              needs: str(value.needs),
              owns: Array.isArray(value.owns) ? value.owns.filter((v: any) => typeof v === "string" && v.trim()) : undefined,
              check: str(value.check),
            })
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
                  status: r.status === "ok" ? "ok" : r.status === "blocked" || r.outcome === "blocked" ? "blocked" : "failed",
                  ms: Number(r.ms) || undefined,
                  outcome: r.outcome,
                  retries: Number(r.retries) || 0,
                })),
              })
            } catch {}
          }
          runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt))
          if (runs.length > 30) runs.splice(0, runs.length - 30)
        } catch {}
      }

      /**
       * Write-through roster save. Calls that arrive while a write is queued share it, so a
       * burst of state changes costs one write; the snapshot is taken when the write starts.
       */
      function saveRoster(): Promise<void> {
        touch()
        if (saveQueued) return saveQueued
        const queued: Promise<void> = saveChain
          .then(async () => {
            saveQueued = undefined
            const plain: Record<string, any> = {}
            for (const [name, member] of members) {
              const copy: any = { ...member }
              for (const transient of TRANSIENT_KEYS) delete copy[transient]
              plain[name] = copy
            }
            const snapshot: RosterFile = { title: basename(root) || "swarm", createdAt: rosterCreated, boardSeq, goal: lastGoal, members: plain }
            await mkdir(swarmDir, { recursive: true })
            const tmp = `${rosterPath}.tmp`
            await writeFile(tmp, JSON.stringify(snapshot, null, 2), "utf8")
            await rename(tmp, rosterPath)
          })
          .catch(() => {})
        saveQueued = queued
        saveChain = queued
        return queued
      }

      /** Appends to the in-memory board (sync), resolves matching waiters, writes through. */
      function appendRow(agent: string, text: string, opts: { to?: string; mentions?: string[]; kind?: string } = {}) {
        boardSeq += 1
        const row: BoardRow = { seq: boardSeq, agent, text, time: new Date().toISOString() }
        const mentions = opts.mentions?.length ? [...new Set(opts.mentions)] : undefined
        const to = opts.to ?? (mentions ? (mentions.includes("@all") ? "@all" : mentions[0]) : undefined)
        if (to) row.to = to
        if (mentions) row.mentions = mentions
        if (opts.kind) row.kind = opts.kind
        boardRows.push(row)
        const poster = members.get(agent)
        if (poster) poster.lastProgressAt = Date.now()
        const resolved: string[] = []
        for (const waiter of [...waiters]) {
          if (waiter.match(row)) {
            resolved.push(waiter.name)
            waiter.done(row)
          }
        }
        // Serialise writes so rows land in seq order even when members post at once.
        boardChain = boardChain
          .then(async () => {
            await mkdir(swarmDir, { recursive: true })
            await appendFile(boardPath, `${JSON.stringify(row)}\n`, "utf8")
          })
          .catch(() => {})
        touch()
        const written = boardChain.then(() => row.seq)
        return { row, resolved, written }
      }

      function boardAppend(agent: string, text: string, opts: { to?: string; mentions?: string[]; kind?: string } = {}): Promise<number> {
        return appendRow(agent, text, opts).written
      }

      /** Rows with seq greater than `seq` (the board is ordered by seq). */
      function rowsAfter(seq: number): BoardRow[] {
        let i = boardRows.length
        while (i > 0 && boardRows[i - 1].seq > seq) i -= 1
        return boardRows.slice(i)
      }

      async function boardRead(since = 0, limitRows = 40): Promise<BoardRow[]> {
        return rowsAfter(since).slice(-Math.max(1, limitRows))
      }

      function mentionsMember(row: BoardRow, name: string): boolean {
        if (row.to === name || row.to === "@all") return true
        const lower = name.toLowerCase()
        return !!row.mentions?.some((mention) => mention === "@all" || mention.toLowerCase() === lower)
      }

      /** Does this row ask for this member's attention (per its wake mode)? */
      /** Running members a finished member's report should reach: verifiers of an author, and anyone parked on it. */
      function watchersOf(member: Member): string[] {
        const author = member.role === "code" || member.role === "docs" || member.role === "test"
        return [...members.values()]
          .filter((m) => m.name !== member.name && m.status === "working" && (!member.wave || m.wave === member.wave))
          .filter((m) => (author && (m.role === "verify" || m.role === "review")) || (!!m.parked && m.waitingFor === `@${member.name}`))
          .map((m) => m.name)
      }

      /**
       * Deadlock breaker: when every member still running in a wave is parked in swarm_wait/ask,
       * nobody can post, so every wait would run to its timeout (and get re-issued). Wake them all.
       */
      const deadlockBreaks = new WeakMap<object, number>()
      function breakDeadlock(wave: any) {
        const running = [...members.values()].filter((m) => m.status === "working" && (!wave || m.wave === wave))
        if (running.length === 0 || running.some((m) => !m.parked)) return
        const key = wave ?? members
        const count = deadlockBreaks.get(key) ?? 0
        if (count >= 3) return
        deadlockBreaks.set(key, count + 1)
        appendRow(
          "lead",
          `${running.map((m) => `@${m.name}`).join(" ")} everyone still running is waiting and nobody else is working, so no post is coming. Stop waiting: do your part now with what exists (read the files and the board, run the checks), then end with a RESULT line.`,
          { mentions: running.map((m) => m.name), kind: "system" },
        )
      }

      function relevantTo(row: BoardRow, member: Member): boolean {
        if (row.agent === member.name) return false
        return mentionsMember(row, member.name) || member.wakeMode === "any"
      }

      /** Rows that may start a peer turn: member posts and asks, never system/report rows. */
      const wakeable = (row: BoardRow) => row.kind === "post" || row.kind === "ask"

      function unreadFor(member: Member): BoardRow[] {
        return rowsAfter(member.lastReadSeq).filter((row) => row.agent !== member.name)
      }

      function isStuck(member: Member, now = Date.now()): boolean {
        if (member.status !== "working" || member.waiting || member.permission) return false
        const last = member.lastProgressAt ?? (member.startedAt ? new Date(member.startedAt).getTime() : now)
        return now - last > stuckMs
      }

      function displayState(member: Member, now = Date.now()): DisplayState {
        if (member.status === "working") {
          if (member.permission) return "permission"
          if (member.waiting) return "waiting"
          if (isStuck(member, now)) return "stuck"
          return "working"
        }
        if (member.needs) return "needs-user"
        if (member.outcome === "blocked") return "blocked"
        if (member.status === "failed" || member.outcome === "failed" || member.outcome === "error") return "failed"
        if (member.outcome === "unmarked") return "unverified"
        if (member.outcome === "done") return "done"
        return "idle"
      }

      function attentionList(now = Date.now()) {
        const items: Array<{ id: string; kind: string; member: string; text: string; since: string | null }> = []
        for (const member of members.values()) {
          if (member.permission) {
            items.push({
              id: `permission:${member.name}:${member.permission.id}`,
              kind: "permission",
              member: member.name,
              text: `needs permission: ${permissionText(member.permission)}`,
              since: member.permission.since,
            })
            continue
          }
          if (isStuck(member, now)) {
            const last = member.lastProgressAt ?? new Date(member.startedAt ?? now).getTime()
            items.push({
              id: `stuck:${member.name}`,
              kind: "stuck",
              member: member.name,
              text: `no progress for ${fmtDur(now - last)}${member.activity ? ` (last: ${oneLine(member.activity.text, 60)})` : ""}`,
              since: new Date(last).toISOString(),
            })
            continue
          }
          if (member.status === "working") continue
          if (member.needs) {
            items.push({ id: `needs-user:${member.name}`, kind: "needs-user", member: member.name, text: member.needs, since: member.finishedAt ?? null })
          } else if (member.outcome === "error" || member.outcome === "failed" || member.status === "failed") {
            const text = member.summary ?? oneLine(member.lastReport ?? "failed", 160)
            const quota = /quota|rate.?limit|\b429\b|RESOURCE_EXHAUSTED|insufficient.?credit/i.test(text)
            items.push({ id: `${quota ? "quota" : "error"}:${member.name}`, kind: quota ? "quota" : "error", member: member.name, text, since: member.finishedAt ?? null })
          } else if (member.outcome === "blocked") {
            items.push({ id: `blocked:${member.name}`, kind: "blocked", member: member.name, text: member.summary ?? "blocked", since: member.finishedAt ?? null })
          } else if (member.outcome === "unmarked") {
            items.push({
              id: `unverified:${member.name}`,
              kind: "unverified",
              member: member.name,
              text: "ended without a RESULT line",
              since: member.finishedAt ?? null,
            })
          }
        }
        return items
      }

      let stateCache: { version: number; at: number; value: any } | undefined
      /** Waves in flight (for the TUI strip) and the last finished one. */
      const activeWaves = new Set<Wave>()
      let lastWave: Record<string, any> | undefined

      async function buildState() {
        const now = Date.now()
        // SSE pushes to several tabs at once: reuse a fresh build when nothing changed.
        if (stateCache && stateCache.version === version && now - stateCache.at < 1000) return stateCache.value
        const rows = boardRows.slice(-500)
        const lastSeen = new Map<string, string>()
        for (const row of rows) {
          if (typeof row?.agent === "string" && typeof row?.time === "string") lastSeen.set(row.agent, row.time)
        }

        const wires = new Map<string, { from: string; to: string; count: number; last: string }>()
        for (const row of rows) {
          const from = typeof row?.agent === "string" ? row.agent : ""
          if (!from || typeof row?.time !== "string") continue
          const named = row.mentions?.length ? row.mentions : row.to ? [row.to] : []
          if (named.length === 0) continue
          const targets = named.includes("@all") ? [...members.keys()] : named
          for (const target of new Set(targets)) {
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

        const value = {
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
              // Coordination state (additive).
              wakeMode: member.wakeMode,
              unread: unreadFor(member).length,
              lastReadSeq: member.lastReadSeq,
              waiting: !!member.waiting,
              waitingSince: member.waitingSince ?? null,
              waitingFor: member.waitingFor ?? null,
              outcome: member.outcome ?? null,
              result: member.summary ?? null,
              retries: member.retries ?? 0,
              stuck: isStuck(member, now),
              // Display state + what the user must do (additive).
              state: displayState(member, now),
              sessionID: member.sessionID ?? null,
              permission: member.permission ? { ...member.permission, text: permissionText(member.permission) } : null,
              needs: member.needs ?? null,
              owns: member.owns ?? [],
            })),
          stats: {
            members: members.size,
            working: [...members.values()].filter((m) => m.status === "working").length,
            tokensKnown: tokensIn + tokensOut > 0,
          },
          waves: [...activeWaves].map((wave) => waveSnapshot(wave)),
          lastWave: lastWave ?? null,
          board: rows.slice(-150).map((row) => ({
            seq: row.seq,
            agent: row.agent,
            text: row.text,
            time: row.time,
            to: row.to ?? null,
            mentions: row.mentions ?? [],
            kind: row.kind ?? null,
          })),
          interactions,
          runs: runs.slice(-12).reverse(),
          attention: attentionList(now),
          yolo: yolo.on ? yolo.scope : null,
        }
        stateCache = { version, at: now, value }
        return value
      }

      async function memberDetail(name: string) {
        const member = members.get(name)
        if (!member) return undefined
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
          wakeMode: member.wakeMode,
          unread: unreadFor(member).length,
          lastReadSeq: member.lastReadSeq,
          waiting: !!member.waiting,
          outcome: member.outcome ?? null,
          result: member.summary ?? null,
          retries: member.retries ?? 0,
          stuck: isStuck(member),
          board: boardRows
            .slice(-500)
            .filter((row) => row?.agent === name || mentionsMember(row, name))
            .slice(-30)
            .map((row) => ({ seq: row.seq, agent: row.agent, text: row.text, time: row.time, to: row.to ?? null, mentions: row.mentions ?? [] })),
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
              if (path.startsWith("/api/studio/")) {
                await handleStudio(request, response, url, {
                  ctx,
                  token: studioToken,
                  leadSessionID: key,
                  directory: root,
                  version: PLUGIN_VERSION,
                  settings: () => ({ ...settings, yolo: yolo.on, yoloScope: yolo.scope }),
                  updateSettings: (patch) => studioSettingsApi.update(patch),
                  swarmRole(sessionID) {
                    if (swarms.has(safeKey(sessionID))) return { kind: "lead" }
                    const owner = sessionOwner.get(sessionID)
                    const member = owner?.memberBySession(sessionID)
                    return member ? { kind: "member", name: member.name } : undefined
                  },
                })
                return
              }
              if ((path === "/" && !url.searchParams.get("ui")) || path === "/studio") {
                const page = renderStudio(studioToken, new URL("./ui/", import.meta.url))
                if (page) {
                  response.writeHead(200, {
                    "content-type": "text/html; charset=utf-8",
                    "cache-control": "no-store",
                    "x-content-type-options": "nosniff",
                    "referrer-policy": "no-referrer",
                    // The page carries the token: no framing by other sites, nothing loaded or sent off this server.
                    "x-frame-options": "DENY",
                    "content-security-policy":
                      "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
                  })
                  response.end(page)
                  return
                }
              }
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
              if (path === "/" || path === "/index.html" || path === "/designs" || path === "/classic") {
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
        let leadModel: string | undefined
        if (settings.memberModel === "lead" && !member.model && !settings.roleModels?.[member.role]) {
          leadModel = await sessionModel(ctx, key)
        }
        const previous = registrations.get(member.agentID)
        if (previous) await previous.dispose().catch(() => {})
        const registration = await ctx.agent.transform((editor) => {
          editor.update(member.agentID as any, (agent) => {
            agent.name = `Swarm · ${member.name}` as any
            agent.description = `${member.role} member of the Swarm hive: ${member.name}`
            agent.mode = "subagent"
            agent.hidden = true
            agent.system = memberSystem(member.role)
            agent.permissions = rolePermissions(member.role, memberPermission, yolo.on)
            const chosen = memberModelFor(member as any, leadModel)
            const model = chosen ? parseModel(chosen) : undefined
            if (model) agent.model = model as any
          })
        })
        registrations.set(member.agentID, registration)
        byAgent.set(member.agentID, member.name)
        agentOwner.set(member.agentID, { swarm: self, name: member.name })
      }

      async function createMember(name: string, role: Role, model?: string, wakeMode?: WakeMode): Promise<Member> {
        const existing = members.get(name)
        if (existing && existing.role === role && existing.model === model) {
          if (wakeMode && existing.wakeMode !== wakeMode) {
            existing.wakeMode = wakeMode
            await saveRoster()
          }
          return existing
        }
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
          if (wakeMode) existing.wakeMode = wakeMode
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
          wakeMode: wakeMode ?? "mentions",
          lastReadSeq: 0,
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
        void saveRoster()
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
        try {
          await ctx.session.prompt({ sessionID, text } as any)
        } catch (error: any) {
          if (error && typeof error === "object") error.swarmPrompt = true
          throw error
        }
        let timedOut = false
        try {
          await withTimeout(ctx.session.wait({ sessionID } as any), timeoutMs, () => {
            timedOut = true
            void ctx.session.interrupt({ sessionID, resume: false } as any).catch(() => {})
          })
        } catch (error: any) {
          if (timedOut && error && typeof error === "object") error.swarmTimeout = true
          throw error
        }
      }

      /** One prompt on the member's session; a session deleted outside the swarm is recreated once. */
      async function runTurn(member: Member, text: string, parentID: string) {
        let sessionID = member.sessionID ?? (await newSession(member, parentID))
        try {
          await turn(sessionID, text)
        } catch (error: any) {
          // Only a prompt that could not be delivered means the session is gone. A timed-out or
          // failed turn is not restarted in a fresh session (that would lose its context).
          if (!error?.swarmPrompt) throw error
          sessionOwner.delete(sessionID)
          member.sessionID = undefined
          sessionID = await newSession(member, parentID)
          await turn(sessionID, text)
        }
      }

      // --- waves: one lead action and everything it causes ------------------
      function newWave(kind: "run" | "send", goal: string, parentID: string, hooks?: ToolHooksIn): Wave & { finish(): Promise<void> } {
        let lastEmit = 0
        let trailing: any
        let ticker: any
        const progress = typeof hooks?.progress === "function" ? hooks.progress : undefined
        // The TUI part and the dashboards read live state from the local server: start it lazily.
        if (localServer) void ensureUi().catch(() => {})
        const wave: Wave & { finish(): Promise<void> } = {
          id: `${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
          kind,
          goal,
          parentID,
          startedAt: Date.now(),
          aborted: false,
          closed: false,
          wakes: 0,
          perMember: new Map(),
          suppressed: [],
          pending: new Set(),
          peer: [],
          track: new Map(),
          startSeq: boardSeq,
          changed() {
            touch()
            if (!progress || wave.closed) return
            const wait = progressMs - (Date.now() - lastEmit)
            if (wait <= 0) return emit()
            if (!trailing) trailing = setTimeout(emit, wait)
          },
          async finish() {
            wave.closed = true
            activeWaves.delete(wave)
            const counts = waveCounts(wave)
            lastWave = { ...waveSnapshot(wave), endedAt: new Date().toISOString(), total: counts.total, done: counts.done, open: counts.open }
            clearInterval(ticker)
            clearTimeout(trailing)
            trailing = undefined
            if (progress) await Promise.resolve(progress(waveMetadata(wave))).catch(() => {})
            touch()
          },
        }
        function emit() {
          clearTimeout(trailing)
          trailing = undefined
          lastEmit = Date.now()
          if (!progress || wave.closed) return
          try {
            void Promise.resolve(progress(waveMetadata(wave))).catch(() => {})
          } catch {}
        }
        activeWaves.add(wave)
        if (progress) {
          // Keeps durations and stuck flags moving in the TUI while nothing else changes.
          ticker = setInterval(emit, progressTickMs)
          ticker.unref?.()
        }
        const signal = hooks?.signal
        if (signal) {
          if (signal.aborted) abortWave(wave)
          else signal.addEventListener("abort", () => abortWave(wave), { once: true })
        }
        return wave
      }

      /** The user stopped the tool call: stop every turn of this wave, start no new ones. */
      function abortWave(wave: Wave) {
        if (wave.aborted) return
        wave.aborted = true
        for (const member of members.values()) {
          if (member.wave !== wave) continue
          member.parked?.done()
          if (member.status === "working" && member.sessionID) {
            void ctx.session.interrupt({ sessionID: member.sessionID, resume: false } as any).catch(() => {})
          }
        }
        wave.changed()
      }

      async function drain(wave: Wave) {
        while (wave.pending.size) await Promise.allSettled([...wave.pending])
      }

      function trackOf(wave: Wave, member: Member, kind: TurnKind): Track {
        const existing = wave.track.get(member.name)
        if (existing && (existing.state === "queued" || existing.state === "working")) return existing
        const track: Track = { name: member.name, role: member.role, kind, state: "queued", retries: existing?.retries ?? 0 }
        wave.track.set(member.name, track)
        return track
      }

      function liveState(track: Track): TrackState | "stuck" | "permission" {
        const member = members.get(track.name)
        if (track.state === "working" || track.state === "retrying") {
          if (member?.permission) return "permission"
          if (member?.waiting) return "waiting"
          if (member && isStuck(member)) return "stuck"
        }
        return track.state
      }

      function trackLines(wave: Wave): string[] {
        const tracks = [...wave.track.values()]
        const width = Math.min(14, Math.max(4, ...tracks.map((t) => t.name.length)))
        const now = Date.now()
        return tracks.map((track) => {
          const member = members.get(track.name)
          const state = liveState(track)
          const ms = track.startedAt ? (track.endedAt ?? now) - track.startedAt : undefined
          let detail = ""
          if (state === "queued") detail = "queued"
          else if (state === "waiting") detail = `waiting${member?.waitingFor ? ` for ${member.waitingFor}` : " on the board"}`
          else if (state === "permission") detail = `needs permission: ${member?.permission ? permissionText(member.permission) : "?"} — answer it in ${track.name}'s session`
          else if (state === "stuck") detail = `stuck · ${oneLine(member?.activity?.text ?? "no activity", 40)}`
          else if (state === "working" || state === "retrying")
            detail = `${state === "retrying" ? `retry ${track.retries} · ` : ""}${oneLine(member?.activity?.text ?? "working", 48)}`
          else if (track.needs) detail = `NEEDS YOU · ${oneLine(track.needs, 64)}`
          else detail = `${OUTCOME_LABEL[state === "done" ? "done" : state === "blocked" ? "blocked" : state === "unmarked" ? "unmarked" : "failed"]} · ${oneLine(track.summary ?? "", 56)}`
          const tag = track.kind === "wake" ? " ↩" : ""
          return `${GLYPH[state]} ${clip(track.name, width).padEnd(width)} ${track.role.padEnd(8)} ${fmtDur(ms).padStart(6)}  ${detail}${tag}`
        })
      }

      function waveCounts(wave: Wave) {
        const tracks = [...wave.track.values()]
        const done = tracks.filter((t) => t.state === "done").length
        const blocked = tracks.filter((t) => t.state === "blocked").length
        const failed = tracks.filter((t) => t.state === "failed").length
        const open = blocked + failed + tracks.filter((t) => t.state === "unmarked").length
        const running = tracks.length - done - open
        const needs = tracks.filter((t) => t.needs || liveState(t) === "permission").length
        return { total: tracks.length, done, open, running, blocked, failed, needs }
      }

      function waveMetadata(wave: Wave) {
        const counts = waveCounts(wave)
        const elapsed = fmtDur(Date.now() - wave.startedAt)
        const stuck = [...wave.track.values()].filter((t) => liveState(t) === "stuck").length
        const title = `⬢ swarm · ${counts.done}/${counts.total} done${counts.needs ? ` · ${counts.needs} need${counts.needs === 1 ? "s" : ""} you` : ""}${counts.open ? ` · ${counts.open} open` : ""}${
          stuck ? ` · ${stuck} stuck` : ""
        }${counts.running && !wave.closed ? ` · ${counts.running} running` : ""} · ${elapsed}`
        const lines = trackLines(wave)
        return {
          title,
          output: lines.join("\n"),
          swarm: key,
          wave: wave.id,
          done: counts.done,
          open: counts.open,
          running: wave.closed ? 0 : counts.running,
          blocked: counts.blocked,
          failed: counts.failed,
          needs: counts.needs,
          members: [...wave.track.values()].map((track) => ({
            name: track.name,
            role: track.role,
            state: liveState(track),
            kind: track.kind,
            ms: track.startedAt ? (track.endedAt ?? Date.now()) - track.startedAt : null,
            retries: track.retries,
            summary: track.summary ?? null,
            activity: members.get(track.name)?.activity?.text ?? null,
            needs: track.needs ?? null,
            permission: members.get(track.name)?.permission ? permissionText(members.get(track.name)!.permission!) : null,
            startedAt: track.startedAt ?? null,
          })),
        }
      }

      /** Wave state for /api/state and the RPC: progress metadata plus identity and timing. */
      function waveSnapshot(wave: Wave) {
        const meta = waveMetadata(wave)
        return { ...meta, id: wave.id, kind: wave.kind, goal: oneLine(wave.goal, 240), startedAt: new Date(wave.startedAt).toISOString(), closed: wave.closed, aborted: wave.aborted }
      }

      // --- turns -------------------------------------------------------------
      function teamLine(member: Member): string {
        const others = [...members.values()].filter((m) => m.name !== member.name)
        if (others.length === 0) return "TEAM: you are the only member right now."
        return `TEAM (address with @name): ${others
          .map((m) => `${m.name} (${m.role}${m.status === "working" ? (m.waiting ? ", waiting" : ", working") : ""})`)
          .join(", ")}`
      }

      function compactRow(row: BoardRow, max = 400): string {
        return `#${row.seq} ${row.agent}${row.to ? ` → ${row.to === "@all" ? "@all" : `@${row.to}`}` : ""}: ${clip(row.text.replace(/\s+/g, " ").trim(), max)}`
      }

      /** Shows the member its unread posts that concern it, and moves its cursor to the head. */
      function boardBrief(member: Member): string[] {
        const unread = unreadFor(member)
        member.lastReadSeq = boardSeq
        // The lead's task row for this very turn is the prompt itself.
        const relevant = unread.filter((row) => row.kind !== "task" && relevantTo(row, member))
        const others = unread.length - relevant.length - unread.filter((row) => row.kind === "task" && row.to === member.name).length
        const lines: string[] = []
        if (relevant.length) {
          lines.push("NEW BOARD POSTS FOR YOU:")
          for (const row of relevant.slice(-8)) lines.push(`  ${compactRow(row)}`)
          if (relevant.length > 8) lines.push(`  (+${relevant.length - 8} older — swarm_board to see them)`)
        }
        if (others > 0) lines.push(`BOARD: ${others} other new post(s) since your last turn (swarm_board to browse).`)
        return lines
      }

      /** Who owns what, for every brief: the map that keeps two members out of one file. */
      function ownershipLines(member: Member): string[] {
        const rows = [...members.values()].filter((m) => m.owns?.length)
        if (!rows.length) return []
        return [
          "OWNERSHIP (edit only your own files; ask the owner for anything else):",
          ...rows.map((m) => `  ${m.name === member.name ? "you" : `@${m.name}`}: ${m.owns!.join(", ")}`),
        ]
      }

      /** Board posts a brief points at ("#12"), attached so the member does not have to look them up. */
      function referencedPosts(text: string): string[] {
        const refs = seqRefs(text).slice(0, 6)
        const rows = refs.map((seq) => boardRows.find((row) => row.seq === seq)).filter((row): row is BoardRow => !!row)
        if (!rows.length) return []
        return ["", "REFERENCED POSTS:", ...rows.map((row) => `  ${compactRow(row, 1500)}`)]
      }

      function taskPrompt(member: Member, goal: string, prompt: string): string {
        const verifiers = [...members.values()].filter((m) => m.role === "verify" && m.name !== member.name).map((m) => `@${m.name}`)
        return [
          `OVERALL GOAL: ${goal}`,
          `YOUR BRIEF FROM THE LEAD: ${prompt}`,
          ...(member.owns?.length ? [`YOU OWN: ${member.owns.join(", ")}`] : []),
          ...(member.check ? [`DONE WHEN: ${member.check}`] : []),
          `WORKING DIRECTORY: ${root}`,
          `YOUR NAME IN THE SWARM: ${member.name} (${member.role})`,
          teamLine(member),
          ...ownershipLines(member),
          ...referencedPosts(prompt),
          ...boardBrief(member),
          "",
          "Constraints:",
          "- You start with a clean context: this brief and the board are everything you know. Do not invent missing facts; ask (swarm_ask) or check the code.",
          "- Stay inside your role, your brief and the files you own.",
          "- Do not spawn other agents or delegate. Coordinate on the board (swarm_read, swarm_post with @mentions, swarm_ask, swarm_wait). Refer to posts by #number.",
          ...(verifiers.length && (member.role === "code" || member.role === "test" || member.role === "docs")
            ? [`- When your change passes your own checks, hand it to ${verifiers.join(" or ")}: swarm_post "${verifiers[0]} [ready] <what changed, which commands to run>", then swarm_wait for the verdict and fix what it reports.`]
            : []),
          "- Verify your work and quote the exact commands you ran and their result.",
          "- Finish with a concise report. No filler.",
          "- The LAST line must be: RESULT: DONE — <summary> | RESULT: BLOCKED — <what you need> | RESULT: FAILED — <why>",
        ].join("\n")
      }

      function wakePrompt(member: Member): string {
        const unread = unreadFor(member)
        const relevant = unread.filter((row) => relevantTo(row, member) && row.kind !== "task")
        member.wakers = [...new Set(relevant.filter((row) => members.has(row.agent)).map((row) => row.agent))]
        member.lastReadSeq = boardSeq
        const others = unread.length - relevant.length
        return [
          `OVERALL GOAL: ${lastGoal || "(see your earlier task)"}`,
          `YOU WERE WOKEN BY THE SWARM BOARD. You are ${member.name} (${member.role}).`,
          teamLine(member),
          "",
          "New posts for you:",
          ...(relevant.length ? relevant.slice(-10).map((row) => `  ${compactRow(row, 1200)}`) : ["  (none left — they may have been answered already)"]),
          ...(others > 0 ? [`(${others} other new post(s): swarm_board to browse.)`] : []),
          "",
          "Do what these posts ask, within your role, then stop. Answer whoever asked: your final message is delivered to them",
          "(you can also reply earlier with swarm_post and an @mention). Be brief and concrete. Do not start unrelated work.",
          "The LAST line must be: RESULT: DONE — <summary> | RESULT: BLOCKED — <what you need> | RESULT: FAILED — <why>",
        ].join("\n")
      }

      function endRowText(kind: TurnKind, outcome: Outcome, summary: string, report: string): string {
        if (kind === "wake") {
          const body = stripResult(report) || summary
          return `${outcome === "done" ? "reply" : `${OUTCOME_LABEL[outcome].toLowerCase()}`}: ${clip(body, 1500)}${outcome === "done" ? "" : ` (${oneLine(summary, 120)})`}`
        }
        if (outcome === "done") return `done: ${oneLine(summary || report, 280)}`
        if (outcome === "unmarked") return `done (no RESULT line): ${oneLine(report, 260)}`
        if (outcome === "blocked") return `blocked: ${oneLine(summary, 280)}`
        return `failed: ${oneLine(summary, 200)}`
      }

      /**
       * Why a turn that did not end DONE needs the user rather than another attempt: a permission
       * prompt the user rejected, a tool refused by a deny rule, or the member saying so itself.
       */
      function denialOf(member: Member, outcome: Outcome, summary: string, report: string): string | undefined {
        if (outcome === "done") return undefined
        if (member.denied) return `permission refused — ${member.denied}`
        const tail = report.slice(-1500)
        if (PERMISSION_DENIAL_RE.test(summary) || (outcome === "blocked" && PERMISSION_DENIAL_RE.test(tail))) {
          return `permission refused — ${oneLine(summary || tail, 200)}`
        }
        return undefined
      }

      type TurnSpec = { wave: Wave; kind: TurnKind; label: string; prompt: string | (() => string); onStart?: () => void }

      function runMember(member: Member, spec: TurnSpec): Promise<MemberResult> {
        const { wave, kind } = spec
        const track = trackOf(wave, member, kind)
        wave.changed()
        const run = withMemberLock(member.name, async (): Promise<MemberResult> => {
          if (wave.aborted || !members.has(member.name)) {
            const reason = wave.aborted ? "stopped before it started" : "member was retired"
            track.state = "failed"
            track.summary = reason
            wave.changed()
            return { member: member.name, role: member.role, kind, status: "failed", outcome: "error", summary: reason, report: reason, retries: 0, ms: 0, input: 0, output: 0 }
          }
          await limit.acquire()
          const slot = { held: true }
          member.slot = slot
          member.wave = wave
          const started = Date.now()
          let retries = 0
          let outcome: Outcome = "error"
          let summary = ""
          let report = ""
          let input = 0
          let output = 0
          let needs: string | undefined
          try {
            spec.onStart?.()
            track.state = "working"
            track.startedAt = started
            track.endedAt = undefined
            track.summary = undefined
            track.needs = undefined
            member.needs = undefined
            member.denied = undefined
            member.permission = undefined
            member.status = "working"
            member.task = spec.label
            member.startedAt = new Date(started).toISOString()
            member.activity = { text: kind === "wake" ? "reading the board" : "starting", time: member.startedAt }
            member.lastProgressAt = started
            void saveRoster()
            wave.changed()
            let text = typeof spec.prompt === "function" ? spec.prompt() : spec.prompt
            const triedModels = new Set<string>()
            for (;;) {
              let failure: string | undefined
              try {
                await runTurn(member, text, wave.parentID)
              } catch (error: any) {
                failure = wave.aborted ? "stopped by the user" : String(error?.message ?? error)
              }
              // Rate limit / quota: move to the next fallback model and run the turn again (free retry).
              if (failure !== undefined && !wave.aborted && isQuotaError(failure)) {
                for (const model of [member.fallbackModel, member.model]) if (model) triedModels.add(model)
                const next = settings.fallbackModels.find((model) => !triedModels.has(model))
                if (next) {
                  triedModels.add(next)
                  const from = member.fallbackModel ?? member.model ?? "its model"
                  member.fallbackModel = next
                  await registerMember(member).catch(() => {})
                  const ref = parseModel(next)
                  if (ref && member.sessionID) await Promise.resolve((ctx.session as any).switchModel?.({ sessionID: member.sessionID, model: ref })).catch(() => {})
                  appendRow(member.name, `⇄ ${from} hit a limit (${oneLine(failure, 80)}); switched to ${next}`, { to: "lead", kind: "system" })
                  member.activity = { text: `switched model → ${next}`, time: new Date().toISOString() }
                  wave.changed()
                  continue
                }
              }
              if (failure === undefined) {
                const messages = await ctx.session.context({ sessionID: member.sessionID } as any).catch(() => [])
                const result = assistantText(messages as any)
                input = result.input
                output = result.output
                report = result.text || "(member produced no text report)"
                const parsed = parseResult(result.text)
                outcome = parsed.outcome
                summary = parsed.summary
              } else {
                outcome = "error"
                summary = failure
                report = `FAILED: ${failure}`
              }
              if (outcome !== "done") needs = denialOf(member, outcome, summary, report)
              // A refused permission will be refused again: retrying is pointless, the user has to act.
              if (needs) {
                if (outcome !== "blocked") summary = summary || needs
                outcome = "blocked"
                break
              }
              if (outcome === "done" || retries >= maxRetries || wave.aborted || !members.has(member.name)) break
              retries += 1
              track.state = "retrying"
              track.retries = retries
              member.activity = { text: `retry ${retries}/${maxRetries} after ${OUTCOME_LABEL[outcome]}`, time: new Date().toISOString() }
              member.lastProgressAt = Date.now()
              appendRow(member.name, `↻ retry ${retries}/${maxRetries} after ${OUTCOME_LABEL[outcome]}: ${oneLine(summary, 160)}`, { to: "lead", kind: "system" })
              wave.changed()
              text = nudgeFor(outcome, summary)
            }

            const ms = Date.now() - started
            member.runs += 1
            member.status = outcome === "error" || outcome === "failed" ? "failed" : "idle"
            member.outcome = outcome
            member.needs = needs
            member.permission = undefined
            member.denied = undefined
            member.summary = oneLine(summary, 300)
            member.retries = retries
            member.lastReport = report.slice(0, MAX_REPORT)
            member.lastMs = ms
            member.finishedAt = new Date().toISOString()
            // context() returns the whole conversation, so its token sums are cumulative.
            member.tokensIn = Math.max(member.tokensIn ?? 0, input)
            member.tokensOut = Math.max(member.tokensOut ?? 0, output)
            member.activity = undefined
            const wakers = kind === "wake" ? (member.wakers ?? []) : []
            member.wakers = undefined
            track.state = trackStateOf(outcome)
            track.needs = needs
            track.endedAt = Date.now()
            track.summary = summary
            track.retries = retries
            // A finish report also reaches the verifiers still running in this wave (an author's work is
            // ready to check) and anyone parked waiting on this member, so nobody waits for a post that
            // will never come.
            const watchers = watchersOf(member)
            const notify = [...new Set([...wakers, ...watchers])]
            appendRow(member.name, endRowText(kind, outcome, summary, report), notify.length ? { mentions: notify, kind: "report" } : { to: "lead", kind: "report" })
            breakDeadlock(member.wave)
            await saveRoster()
            wave.changed()
            return {
              member: member.name,
              role: member.role,
              kind,
              status: outcome === "done" || outcome === "unmarked" ? "ok" : outcome === "blocked" ? "blocked" : "failed",
              outcome,
              summary,
              report,
              retries,
              ms,
              input,
              output,
              wakers,
              needs,
            }
          } finally {
            if (slot.held) {
              slot.held = false
              limit.release()
            }
            if (member.slot === slot) member.slot = undefined
            if (member.wave === wave) member.wave = undefined
            member.waiting = false
            member.parked = undefined
          }
        })
        return run.then((result) => {
          followUp(member, wave)
          return result
        })
      }

      /** After a turn: posts that mentioned the member while it was busy get it woken again. */
      function followUp(member: Member, wave: Wave) {
        if (wave.closed || wave.aborted || !members.has(member.name)) return
        const pending = unreadFor(member).filter((row) => wakeable(row) && relevantTo(row, member))
        if (pending.length === 0) return
        scheduleWake(member, wave, [...new Set(pending.map((row) => row.agent))])
      }

      /**
       * Wakes an idle member for board posts. Never the sender, at most one queued wake per
       * member, and capped per wave and per member per wave so two members cannot ping-pong.
       */
      function scheduleWake(target: Member, wave: Wave, from: string[]): string {
        if (wave.closed || wave.aborted || !members.has(target.name)) return "not woken"
        if (target.waiting) return "notified (waiting)"
        if (wakeQueued.has(target.name)) return "wake already queued"
        if (memberLocks.has(target.name)) return "busy — sees it when its turn ends"
        const count = wave.perMember.get(target.name) ?? 0
        if (wave.wakes >= maxAutoWakes || count >= maxWakesPerMember) {
          wave.suppressed.push({ member: target.name, from })
          return "not woken (auto-wake cap reached)"
        }
        wave.wakes += 1
        wave.perMember.set(target.name, count + 1)
        wakeQueued.add(target.name)
        const promise = runMember(target, {
          wave,
          kind: "wake",
          label: `board: ${from.map((name) => `@${name}`).join(" ")}`,
          prompt: () => {
            wakeQueued.delete(target.name)
            return wakePrompt(target)
          },
        })
        const tracked = promise.then((result) => {
          wave.peer.push(result)
          return result
        })
        wave.pending.add(tracked)
        void tracked.finally(() => wave.pending.delete(tracked)).catch(() => {})
        return "woken"
      }

      /** Who a member post should reach: mentioned members, @all, and wake-on-any members. */
      function deliver(row: BoardRow, poster: Member, resolved: string[]): string[] {
        const notes: string[] = []
        const wave = poster.wave
        const mentioned = new Set<string>()
        if (row.mentions?.includes("@all") || row.to === "@all") for (const name of members.keys()) mentioned.add(name)
        for (const mention of row.mentions ?? []) {
          const match = [...members.keys()].find((name) => name.toLowerCase() === mention.toLowerCase())
          if (match) mentioned.add(match)
        }
        if (row.to && members.has(row.to)) mentioned.add(row.to)
        const all = new Set([...mentioned, ...[...members.values()].filter((m) => m.wakeMode === "any").map((m) => m.name)])
        all.delete(poster.name)
        for (const name of all) {
          const target = members.get(name)!
          let note: string
          if (resolved.includes(name)) note = "delivered (it was waiting)"
          else if (!wave) note = "posted (no active wave to wake it)"
          else note = scheduleWake(target, wave, [poster.name])
          if (mentioned.has(name)) notes.push(`@${name} ${note}`)
        }
        return notes
      }

      async function post(agent: string, text: string, to?: string): Promise<{ seq: number; notes: string[] }> {
        const poster = members.get(agent)
        // Mentioning yourself addresses nobody.
        const mentions = findMentions(text, members.keys()).filter((name) => name !== agent)
        let target = to?.trim() || undefined
        if (target && target !== "@all" && target !== "lead") {
          const match = [...members.keys()].find((name) => name.toLowerCase() === target!.replace(/^@/, "").toLowerCase())
          target = match
        }
        if (target && !mentions.includes(target)) mentions.unshift(target)
        const { row, resolved, written } = appendRow(agent, text, { mentions, kind: poster ? "post" : "message" })
        const notes = poster ? deliver(row, poster, resolved) : resolved.map((name) => `@${name} delivered (it was waiting)`)
        await written
        return { seq: row.seq, notes }
      }

      async function read(member: Member, limitRows = 30): Promise<string> {
        const unread = unreadFor(member)
        member.lastReadSeq = boardSeq
        await saveRoster()
        if (unread.length === 0) return `(no unread posts · board head #${boardSeq})`
        const shown = unread.slice(-Math.max(1, limitRows))
        const lines = [`${unread.length} unread post(s) · ★ = for you · head #${boardSeq}`]
        if (shown.length < unread.length) lines.push(`(${unread.length - shown.length} older unread not shown — swarm_board since=${member.lastReadSeq - unread.length})`)
        for (const row of shown) lines.push(`${mentionsMember(row, member.name) ? "★" : " "} ${compactRow(row, 700)}`)
        return lines.join("\n")
      }

      /** Parks a member (releasing its concurrency slot) until a matching row arrives or time runs out. */
      async function park(member: Member, match: (row: BoardRow) => boolean, ms: number, label: string, signal?: AbortSignal): Promise<BoardRow | undefined> {
        const slot = member.slot
        const handBack = !!slot?.held
        if (handBack && slot) {
          slot.held = false
          limit.release()
        }
        member.waiting = true
        member.waitingSince = new Date().toISOString()
        member.waitingFor = label
        member.lastProgressAt = Date.now()
        member.wave?.changed()
        touch()
        try {
          return await new Promise<BoardRow | undefined>((resolve) => {
            let timer: any
            const onAbort = () => waiter.done(undefined)
            const waiter = {
              name: member.name,
              match,
              done(row?: BoardRow) {
                if (!waiters.has(waiter)) return
                waiters.delete(waiter)
                clearTimeout(timer)
                signal?.removeEventListener("abort", onAbort)
                resolve(row)
              },
            }
            waiters.add(waiter)
            member.parked = waiter
            timer = setTimeout(() => waiter.done(undefined), Math.max(1, ms))
            // Give a just-woken peer a moment to start before calling it a deadlock.
            setTimeout(() => {
              if (waiters.has(waiter)) breakDeadlock(member.wave)
            }, deadlockGraceMs)
            if (signal?.aborted || member.wave?.aborted) waiter.done(undefined)
            else signal?.addEventListener("abort", onAbort, { once: true })
          })
        } finally {
          member.parked = undefined
          member.waiting = false
          member.waitingSince = undefined
          member.waitingFor = undefined
          member.lastProgressAt = Date.now()
          if (handBack && slot) {
            await limit.acquire()
            slot.held = true
          }
          member.wave?.changed()
          touch()
        }
      }

      async function wait(member: Member, ms: number, from?: string, signal?: AbortSignal): Promise<string> {
        const fromName = from ? [...members.keys(), "lead"].find((name) => name.toLowerCase() === from.replace(/^@/, "").toLowerCase()) : undefined
        if (from && !fromName) return `swarm_wait: no member named '${from}'. Members: ${[...members.keys()].join(", ")}`
        const match = (row: BoardRow) => row.kind !== "task" && relevantTo(row, member) && (!fromName || row.agent === fromName)
        const already = unreadFor(member).some(match)
        let woke: BoardRow | undefined
        if (!already) woke = await park(member, match, ms, fromName ? `@${fromName}` : "a mention", signal)
        if (!already && !woke) {
          const reason = signal?.aborted || member.wave?.aborted ? "stopped" : `nothing for you after ${fmtDur(ms)}`
          return `swarm_wait: ${reason}. ${await read(member)}\nContinue with what you can do, or end your turn with a RESULT line.`
        }
        return read(member)
      }

      async function ask(member: Member, to: string, question: string, ms: number, signal?: AbortSignal): Promise<string> {
        const target = [...members.values()].find((m) => m.name.toLowerCase() === to.replace(/^@/, "").toLowerCase())
        if (to.replace(/^@/, "").toLowerCase() === "lead") {
          return "swarm_ask: the lead cannot answer mid-wave. Put the question in your final message and end with RESULT: BLOCKED — <question>."
        }
        if (!target) return `swarm_ask: no member named '${to}'. Members: ${[...members.keys()].filter((n) => n !== member.name).join(", ") || "(none)"}`
        if (target.name === member.name) return "swarm_ask: you cannot ask yourself."
        const text = findMentions(question, [target.name]).includes(target.name) ? question : `@${target.name} ${question}`
        const mentions = findMentions(text, members.keys()).filter((name) => name !== member.name)
        const { row, resolved } = appendRow(member.name, text, { to: target.name, mentions, kind: "ask" })
        const notes = deliver(row, member, resolved)
        const answer = await park(
          member,
          (reply) => reply.seq > row.seq && reply.agent === target.name && mentionsMember(reply, member.name),
          ms,
          `@${target.name}`,
          signal,
        )
        if (!answer) {
          const state = notes.find((note) => note.startsWith(`@${target.name}`)) ?? ""
          return `swarm_ask: no reply from ${target.name} within ${fmtDur(ms)} (${state.replace(`@${target.name} `, "") || "not reached"}). It may answer later — check swarm_read. Continue without it if you can.`
        }
        if (answer.seq > member.lastReadSeq && rowsAfter(member.lastReadSeq).every((r) => r.seq >= answer.seq || r.agent === member.name)) {
          member.lastReadSeq = answer.seq
        }
        return `#${answer.seq} ${target.name} answered:\n${answer.text}`
      }

      // --- text output ---------------------------------------------------------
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

      function memberGlyph(member: Member): string {
        if (isStuck(member)) return GLYPH.stuck
        if (member.status === "working") return member.waiting ? GLYPH.waiting : GLYPH.working
        if (member.status === "failed") return GLYPH.failed
        if (member.outcome === "blocked") return GLYPH.blocked
        if (member.outcome === "unmarked") return GLYPH.unmarked
        if (member.outcome === "done") return GLYPH.done
        return GLYPH.queued
      }

      async function dashboard(): Promise<string> {
        const rows = boardRows.slice(-500)
        const lastSeen = new Map<string, string>()
        for (const row of rows) if (typeof row?.agent === "string") lastSeen.set(row.agent, row.time)

        const title = basename(root) || "swarm"
        const inner = 62
        const box = (text: string) => `│ ${clip(text, inner).padEnd(inner)} │`
        const out: string[] = []
        const working = [...members.values()].filter((m) => m.status === "working").length
        const attention = attentionList()

        out.push(`╭${"─".repeat(inner + 2)}╮`)
        out.push(box(`⬢ SWARM  ${title}`))
        out.push(box(`session ${key.slice(0, 28)} · head #${boardSeq}`))
        if (lastGoal) out.push(box(`goal  ${oneLine(lastGoal, inner - 6)}`))
        out.push(box(`${members.size} member(s) · ${working} working · ${attention.length} need attention`))
        out.push(`╰${"─".repeat(inner + 2)}╯`)

        if (members.size === 0) {
          out.push("", "  The hive is empty.", "", "  Give the lead a task — it will invent names and grow the team.", "")
          out.push(`  ${swarmDir}`)
          return out.join("\n")
        }

        out.push("", "  MEMBERS")
        out.push(`  ${"─".repeat(inner)}`)
        out.push("    NAME          ROLE      RUNS  STATE     UNREAD  LAST")
        const ordered = [...members.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        for (const member of ordered) {
          const state = member.status === "working" ? (member.waiting ? "waiting" : "working") : member.status
          out.push(
            `  ${memberGlyph(member)} ${clip(member.name, 13).padEnd(13)} ${member.role.padEnd(9)} ${String(member.runs).padEnd(5)} ${state.padEnd(9)} ${String(unreadFor(member).length).padEnd(7)} ${ago(lastSeen.get(member.name) ?? member.createdAt)}`,
          )
          if (member.status === "working" && member.activity && !member.waiting) out.push(`      ↳ ${oneLine(member.activity.text, 56)}`)
          else if (member.waiting) out.push(`      ↳ waiting for ${member.waitingFor ?? "a mention"}`)
          else if (member.outcome && member.summary) out.push(`      ↳ ${OUTCOME_LABEL[member.outcome]} · ${oneLine(member.summary, 50)}`)
        }
        out.push("", "  ○ idle  ◉ working  ◷ waiting  ✓ done  ◐ blocked  ✕ failed  ? no result  ⚠ stuck")

        if (attention.length) {
          out.push("", "  NEEDS ATTENTION")
          out.push(`  ${"─".repeat(inner)}`)
          for (const item of attention) out.push(`  ! ${item.kind.padEnd(10)} ${clip(item.member, 12).padEnd(12)} ${oneLine(item.text, 40)}`)
        }

        out.push("", "  BOARD · latest 8")
        out.push(`  ${"─".repeat(inner)}`)
        if (rows.length === 0) {
          out.push("  (no messages yet)")
        } else {
          for (const row of rows.slice(-8)) {
            const arrow = row.to ? `→${row.to === "@all" ? "all" : clip(row.to, 8)}` : ""
            const text = oneLine(String(row?.text ?? ""), 50)
            out.push(`  #${String(row?.seq ?? "?").padEnd(4)} ${clock(String(row?.time ?? ""))} ${clip(String(row?.agent ?? "?"), 9).padEnd(9)} ${arrow.padEnd(10)} ${text}`)
          }
        }

        out.push("", `  ${join(swarmDir, "members.json")} · ${join(swarmDir, "board.jsonl")}`)
        return out.join("\n")
      }

      /** The structured wave summary the lead reads: table, open items, next step, compact reports. */
      function formatWave(wave: Wave, results: Array<MemberResult & { index?: number; reportPath?: string }>, problems: string[], reportsDir?: string): {
        text: string
        open: Array<{ member: string; outcome: Outcome; summary: string }>
      } {
        const ok = results.filter((r) => r.status === "ok").length
        const blockedCount = results.filter((r) => r.status === "blocked").length
        const failedCount = results.length - ok - blockedCount
        const doneCount = results.filter((r) => r.outcome === "done").length
        // A peer wake (answering a teammate) never finishes a member's own task, so the two are
        // judged separately: every task turn that is not DONE, plus each member's LAST peer turn
        // when that one is not DONE.
        const dedup: Array<{ member: string; outcome: Outcome; summary: string; needs?: string }> = results
          .filter((r) => r.outcome !== "done")
          .map((r) => ({ member: r.member, outcome: r.outcome, summary: r.summary, needs: r.needs }))
        const lastPeer = new Map<string, MemberResult>()
        for (const peer of wave.peer) lastPeer.set(peer.member, peer)
        for (const peer of lastPeer.values()) {
          if (peer.outcome !== "done") dedup.push({ member: peer.member, outcome: peer.outcome, summary: `(peer turn) ${peer.summary}` })
        }

        const width = Math.min(14, Math.max(4, ...results.map((r) => r.member.length), ...wave.peer.map((r) => r.member.length)))
        const hasPeers = wave.peer.length > 0
        const row = (r: MemberResult, prefix = "") =>
          `  ${GLYPH[trackStateOf(r.outcome)]} ${(prefix + clip(r.member, width)).padEnd(width + (hasPeers ? 2 : 0))} ${r.role.padEnd(8)} ${fmtDur(r.ms).padStart(6)}  ${OUTCOME_LABEL[r.outcome].padEnd(9)} ${oneLine(r.summary, 64)}${r.retries ? `  ↻${r.retries}` : ""}${
            r.delivered ? "  (delivered in-turn)" : ""
          }`

        const lines: string[] = [
          `⬢ swarm ${wave.kind === "run" ? "wave" : "message"} · ${doneCount}/${results.length} done${dedup.length ? "" : " ✓"} · ${fmtDur(Date.now() - wave.startedAt)}`,
          `${results.length} member(s), ${ok} ok, ${blockedCount ? `${blockedCount} blocked, ` : ""}${failedCount} failed · ${dedup.length} open · wave ${wave.id}`,
          `goal: ${oneLine(wave.goal, 200)}`,
        ]
        if (reportsDir) lines.push(`reports: ${reportsDir}/`)
        lines.push("")
        for (const problem of problems) lines.push(`! ${problem}`)
        if (problems.length) lines.push("")
        for (const result of results) lines.push(row(result))
        if (wave.peer.length) {
          lines.push("  peer turns (woken by board @mentions):")
          for (const result of wave.peer) lines.push(row(result, "↩ ") + (result.wakers?.length ? `  ← ${result.wakers.map((n) => `@${n}`).join(" ")}` : ""))
        }
        lines.push("")
        if (dedup.length) {
          lines.push(`OPEN — ${dedup.length} item(s); the goal is NOT finished:`)
          for (const item of dedup) {
            if (item.needs) {
              lines.push(
                `  ⚠ ${item.member} NEEDS THE USER: ${oneLine(item.needs, 160)} → tell the user exactly which permission to grant (approve it in ${item.member}'s session, or allow it in opencode.json / the swarm memberPermission option), then swarm_send ${item.member} to continue. Do not re-dispatch it unchanged.`,
              )
              continue
            }
            const hint =
              item.outcome === "blocked"
                ? "unblock it with what it needs (swarm_send) or reassign"
                : item.outcome === "unmarked"
                  ? "no RESULT line — check its report and verify"
                  : "re-dispatch with a fix or a smaller task"
            lines.push(`  • ${item.member} ${OUTCOME_LABEL[item.outcome]}: ${oneLine(item.summary, 140)} → ${hint}`)
          }
        } else {
          lines.push("ALL DONE ✓ — every member reported RESULT: DONE.")
        }
        if (wave.suppressed.length) {
          const byMember = new Map<string, number>()
          for (const s of wave.suppressed) byMember.set(s.member, (byMember.get(s.member) ?? 0) + 1)
          lines.push(`note: auto-wake cap reached — unread mentions left for ${[...byMember].map(([n, c]) => `${n} (${c})`).join(", ")}; swarm_send them if it matters.`)
        }
        const stuck = attentionList().filter((item) => item.kind === "stuck")
        if (stuck.length) lines.push(`note: stuck → ${stuck.map((item) => `${item.member} (${item.text})`).join(", ")}`)
        // Verification gate: code that changed in this wave with no checker finishing DONE after it.
        const turns = [...results, ...wave.peer]
        const authors = [...new Set(turns.filter((r) => r.outcome === "done" && (r.role === "code" || r.role === "docs")).map((r) => r.member))]
        const checked = turns.some((r) => r.outcome === "done" && (r.role === "verify" || r.role === "test" || r.role === "review") && !/VERDICT:\s*FAIL/i.test(r.report))
        const unverified = authors.length > 0 && !checked
        if (unverified) {
          const verifiers = [...members.values()].filter((m) => m.role === "verify").map((m) => m.name)
          lines.push(
            `UNVERIFIED — ${authors.join(", ")} changed code and nobody checked it in this wave → ${
              verifiers.length ? `swarm_send ${verifiers[0]} to verify (cite their report posts by #number)` : "add a verify member (role verify) and have it run the real checks"
            }.`,
          )
        }
        // Zero-token stall monitor: member posts in this wave that addressed nobody were read by nobody.
        const unrouted = rowsAfter(wave.startSeq).filter((row) => row.kind === "post" && !row.to && !row.mentions?.length && members.has(row.agent))
        if (unrouted.length) {
          lines.push(
            `UNROUTED — ${unrouted.length} post(s) addressed nobody: ${unrouted
              .slice(-5)
              .map((row) => `#${row.seq} ${row.agent} "${oneLine(row.text, 50)}"`)
              .join("; ")} → read them (swarm_board seqs) and route what matters.`,
          )
        }
        lines.push(
          dedup.length
            ? "NEXT: resolve every open item (re-dispatch, unblock or reassign), then verify the goal end to end before you finish."
            : unverified
              ? "NEXT: have a verifier check the changes (diff + tests/build/typecheck) before you finish."
              : "NEXT: verify the goal end to end (have a verify/test member run the tests, build or typecheck) unless this wave already did; then finish.",
        )

        // Compact reports, inside one budget for the whole wave so the lead's context stays small.
        const all = [...results, ...wave.peer]
        if (all.length) {
          lines.push("", "─── reports ───")
          const each = Math.max(300, Math.min(reportChars, Math.floor(outputChars / all.length)))
          all.forEach((result, i) => {
            const path = (result as any).reportPath as string | undefined
            const budget = result.outcome === "done" ? each : Math.min(each, 900)
            const body = stripResult(result.report) || result.report
            const cut =
              body.length > budget
                ? `${body.slice(0, budget).trimEnd()}\n… [+${body.length - budget} chars — full report: ${path ?? `swarm_status / dashboard member '${result.member}'`}]`
                : body
            const index = (result as any).index ?? i + 1
            lines.push(
              `[${result.kind === "wake" ? "↩" : index}] ${result.member} — ${result.status.toUpperCase()} · ${OUTCOME_LABEL[result.outcome]} · ${result.role} · ${fmtDur(result.ms)} · ${result.input} in / ${result.output} out${result.retries ? ` · retried ${result.retries}×` : ""}`,
              cut,
              "",
            )
          })
        }
        return { text: lines.join("\n").trimEnd(), open: dedup }
      }

      async function pushNotice(wave: Wave, open: number, total: number) {
        if (!notify) return
        try {
          await ctx.experimental?.push?.send({
            id: `swarm-${key}`,
            sessionID: wave.parentID,
            title: "Swarm",
            body: open ? `${open} of ${total} item(s) need attention · ${oneLine(wave.goal, 80)}` : `All ${total} member(s) done · ${oneLine(wave.goal, 80)}`,
            attention: open > 0,
          })
        } catch {}
      }

      async function runTasks(goal: string, tasks: any[], parentID: string, hooks?: ToolHooksIn) {
        lastGoal = goal
        const wave = newWave("run", goal, parentID, hooks)
        const runId = wave.id
        const runDir = join(runsDir, runId)
        await mkdir(runDir, { recursive: true }).catch(() => {})

        const list = (v: any): string[] | undefined => {
          const items = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,\n]/) : []
          const clean = items.map((x: any) => String(x ?? "").trim()).filter(Boolean)
          return clean.length ? clean : undefined
        }
        // A task with shards (one slice each) or count (identical copies) becomes name-1..name-k.
        const expanded: any[] = []
        for (const task of tasks) {
          const shards = list(task?.shards)
          const count = Math.min(16, Math.floor(Number(task?.count) || 0))
          const base = String(task?.name ?? "").trim()
          if (base && (shards?.length || count > 1)) {
            const k = shards?.length ?? count
            for (let i = 0; i < k; i++) {
              expanded.push({
                ...task,
                name: `${base.slice(0, 44)}-${i + 1}`,
                prompt: shards ? `${String(task?.prompt ?? "").trim()}\n\nYOUR SLICE (${i + 1} of ${k}): ${shards[i]}` : String(task?.prompt ?? "").trim(),
                owns: shards && !task?.owns ? [shards[i]].filter((x) => !/\s/.test(x)) : task?.owns,
              })
            }
          } else expanded.push(task)
        }
        const prepared = expanded.map((task: any, index: number) => ({
          index: index + 1,
          name: String(task?.name ?? `member-${index + 1}`).trim().slice(0, 48) || `member-${index + 1}`,
          role: (ROLES as readonly string[]).includes(task?.role) ? (task.role as Role) : "research",
          prompt: String(task?.prompt ?? "").trim(),
          model: typeof task?.model === "string" && task.model.trim() ? task.model.trim() : undefined,
          wakeMode: task?.wakeMode === "any" ? ("any" as const) : task?.wakeMode === "mentions" ? ("mentions" as const) : undefined,
          owns: list(task?.owns),
          check: typeof task?.check === "string" && task.check.trim() ? task.check.trim() : undefined,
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

        const created: typeof unique = []
        await Promise.all(
          unique.map(async (task) => {
            try {
              const member = await createMember(task.name, task.role, task.model, task.wakeMode)
              if (task.owns) member.owns = task.owns
              member.check = task.check
              created.push(task)
            } catch (error: any) {
              problems.push(String(error?.message ?? error))
              const entry = summary.members.find((m) => m.name === task.name)
              if (entry) entry.status = "failed"
            }
          }),
        )
        created.sort((a, b) => a.index - b.index)
        // Two owners of one path is the collision the swarm is designed to avoid: say so up front.
        const claimed = new Map<string, string>()
        for (const member of members.values()) {
          for (const pattern of member.owns ?? []) {
            const key = pattern.replace(/^\.\//, "").replace(/\/+$/, "")
            const other = claimed.get(key)
            if (other && other !== member.name) problems.push(`'${key}' is owned by both ${other} and ${member.name}; give it to one of them.`)
            else claimed.set(key, member.name)
          }
        }
        // Every brief lands on the board in full before any member starts: briefs are public, so
        // every teammate (and the lead after a compaction) sees who owns what and what done means.
        for (const task of created) {
          const member = members.get(task.name)!
          const brief = [
            `@${task.name} ${task.prompt || "(no brief)"}`,
            member.owns?.length ? `OWNS: ${member.owns.join(", ")}` : "",
            task.check ? `CHECK: ${task.check}` : "",
          ]
            .filter(Boolean)
            .join("\n")
          appendRow("lead", brief, { to: task.name, kind: "task" })
          trackOf(wave, member, "task")
        }
        wave.changed()

        const results = await Promise.all(
          created.map(async (task) => {
            const member = members.get(task.name)!
            const entry = summary.members.find((m) => m.name === task.name)!
            const result = await runMember(member, {
              wave,
              kind: "task",
              label: task.prompt,
              prompt: () => taskPrompt(member, goal, task.prompt),
              onStart: () => {
                entry.status = "working"
                touch()
              },
            })
            entry.status = result.status
            entry.ms = result.ms
            entry.outcome = result.outcome
            entry.retries = result.retries
            touch()
            const reportPath = join(runDir, `${String(task.index).padStart(2, "0")}-${slug(task.name)}.md`)
            await writeFile(
              reportPath,
              `# ${task.name}\n\n- role: ${task.role}\n- agent: ${member.agentID}\n- session: ${member.sessionID ?? "-"}\n- status: ${result.status}\n- outcome: ${result.outcome}\n- retries: ${result.retries}\n- duration: ${Math.round(result.ms / 1000)}s\n\n## Task\n\n${task.prompt}\n\n## Report\n\n${result.report}\n`,
              "utf8",
            ).catch(() => {})
            return { ...result, index: task.index, reportPath }
          }),
        )
        await drain(wave)
        results.sort((a, b) => a.index - b.index)
        let peerIndex = 0
        for (const peer of wave.peer) {
          peerIndex += 1
          const reportPath = join(runDir, `peer-${String(peerIndex).padStart(2, "0")}-${slug(peer.member)}.md`)
          ;(peer as any).reportPath = reportPath
          await writeFile(
            reportPath,
            `# ${peer.member} (peer turn)\n\n- woken by: ${(peer.wakers ?? []).join(", ") || "-"}\n- outcome: ${peer.outcome}\n- duration: ${Math.round(peer.ms / 1000)}s\n\n## Report\n\n${peer.report}\n`,
            "utf8",
          ).catch(() => {})
        }
        summary.endedAt = new Date().toISOString()
        await wave.finish()

        const relativeRun = join(".swarm", key, "runs", runId)
        const { text, open } = formatWave(wave, results, problems, relativeRun)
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
                outcome: r.outcome,
                summary: r.summary,
                retries: r.retries,
                reportPath: r.reportPath,
                inputTokens: r.input,
                outputTokens: r.output,
                ms: r.ms,
              })),
              peers: wave.peer.map((r) => ({ member: r.member, wakers: r.wakers, outcome: r.outcome, summary: r.summary, ms: r.ms })),
              open,
            },
            null,
            2,
          ),
          "utf8",
        ).catch(() => {})
        await saveRoster()
        await pushNotice(wave, open.length, results.length)
        const meta = waveMetadata(wave)
        return {
          content: text,
          metadata: {
            ...meta,
            runId,
            swarm: key,
            directory: runDir,
            open,
            done: results.filter((r) => r.outcome === "done").map((r) => r.member),
            peers: wave.peer.length,
          },
        }
      }

      async function send(to: string, text: string, wake: boolean, parentID: string, hooks?: ToolHooksIn) {
        const name = to === "@all" ? "@all" : [...members.keys()].find((n) => n.toLowerCase() === to.replace(/^@/, "").toLowerCase())
        const targets = name === "@all" ? [...members.values()] : name ? [members.get(name)!] : []
        if (targets.length === 0) {
          return { content: `swarm_send: no member named '${to}'. Known members: ${[...members.keys()].join(", ") || "(none)"}`, metadata: {} }
        }
        // A member parked in swarm_wait gets the message in its current turn instead of a second turn.
        const parked = new Set(targets.filter((m) => m.waiting).map((m) => m.name))
        const mentions = findMentions(text, members.keys())
        const { written } = appendRow("lead", text, { to: name === "@all" ? "@all" : name, mentions: [name!, ...mentions], kind: "message" })
        await written
        if (!wake) return { content: `swarm_send: posted to ${name} (not woken).`, metadata: { swarm: key } }
        const goal = lastGoal || "Continue the swarm's goal."
        const wave = newWave("send", goal, parentID, hooks)
        const replies = await Promise.all(
          targets.map(async (member) => {
            const lock = memberLocks.get(member.name)
            if (parked.has(member.name) && lock) {
              trackOf(wave, member, "message").state = "working"
              const current = (await lock.catch(() => undefined)) as MemberResult | undefined
              const result: MemberResult = current
                ? { ...current, kind: "message", delivered: "in-turn" }
                : {
                    member: member.name,
                    role: member.role,
                    kind: "message",
                    status: member.status === "failed" ? "failed" : "ok",
                    outcome: member.outcome ?? "unmarked",
                    summary: member.summary ?? "",
                    report: member.lastReport ?? "",
                    retries: 0,
                    ms: 0,
                    input: 0,
                    output: 0,
                    delivered: "in-turn",
                  }
              const track = wave.track.get(member.name)
              if (track) {
                track.state = trackStateOf(result.outcome)
                track.summary = result.summary
              }
              return result
            }
            return runMember(member, { wave, kind: "message", label: text, prompt: () => taskPrompt(member, goal, text) })
          }),
        )
        await drain(wave)
        await wave.finish()
        const { text: content, open } = formatWave(wave, replies, [])
        // Keep the familiar "[name] OK" headline for each reply.
        const heads = replies.map((r) => `[${r.member}] ${r.status.toUpperCase()} · ${OUTCOME_LABEL[r.outcome]} (${fmtDur(r.ms)})`).join("\n")
        return { content: `${heads}\n\n${content}`, metadata: { ...waveMetadata(wave), swarm: key, open } }
      }

      async function kill(names: string[]): Promise<string> {
        const targets = names.includes("@all") ? [...members.keys()] : names
        const killed: string[] = []
        const skipped: string[] = []
        for (const name of targets) {
          const member = members.get(name)
          if (!member) continue
          member.parked?.done()
          wakeQueued.delete(name)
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
          await boardAppend("lead", `retired: ${killed.join(", ")}`, { kind: "system" })
          return `killed: ${killed.join(", ")}${skipped.length ? ` · unknown: ${skipped.join(", ")}` : ""}`
        }
        return `swarm_kill: no matching members.${skipped.length ? ` Unknown: ${skipped.join(", ")}` : ""}`
      }

      function status(): string {
        if (members.size === 0) return "Swarm roster is empty. Use swarm_run with names you choose to grow it."
        const lines = [...members.values()].map((m) => {
          const state = `${m.status}${m.status === "working" ? (m.waiting ? ` (waiting for ${m.waitingFor ?? "a mention"})` : m.activity ? ` (${oneLine(m.activity.text, 60)})` : "") : ""}`
          const last = m.outcome && m.status !== "working" ? ` · last=${OUTCOME_LABEL[m.outcome]}${m.summary ? `: ${oneLine(m.summary, 70)}` : ""}` : ""
          return `${memberGlyph(m)} ${m.name} · ${m.role}${m.model ? ` · ${m.model}` : ""} · runs=${m.runs} · ${state} · wake=${m.wakeMode} · unread=${unreadFor(m).length}${last} · session=${
            m.sessionID ? m.sessionID.slice(0, 12) : "-"
          }`
        })
        const attention = attentionList()
        const out = [`SWARM (${members.size} members, board head #${boardSeq})`, ...lines]
        if (attention.length) {
          out.push("", `NEEDS ATTENTION (${attention.length}):`)
          for (const item of attention) out.push(`  ! ${item.kind} · ${item.member}: ${oneLine(item.text, 120)}`)
        }
        return out.join("\n")
      }

      await loadRoster()

      self = {
        key,
        swarmDir,
        members,
        buildState,
        ensureUi,
        uiPortNow: () => uiPort,
        closeUi,
        runTasks,
        send,
        dashboard,
        status,
        kill,
        post,
        read,
        wait,
        ask,
        board: (since, limitRows) => boardRead(since, limitRows),
        head: () => boardSeq,
        memberBySession(sessionID: string) {
          for (const member of members.values()) if (member.sessionID === sessionID) return member
          return undefined
        },
        touch,
        async refreshAgents() {
          for (const member of members.values()) await registerMember(member)
          touch()
        },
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


    // RPC for the TUI part: state on demand plus a "changed" push. Older hosts without plugin
    // RPC skip this; the TUI then falls back to the local state server (.swarm/<id>/ui.port).
    let rpcRegistration: { dispose(): Promise<void> } | undefined
    try {
      const rpc: any = (ctx as any).rpc
      if (rpc && typeof rpc.register === "function") {
        const registration = await rpc.register(SwarmRpc, {
          state: async (input: any) => {
            const sessionID = String(input?.sessionID ?? "")
            const swarm = swarms.get(safeKey(sessionID)) ?? sessionOwner.get(sessionID)
            if (!swarm) return { found: false }
            const state = await swarm.buildState()
            return { ...state, found: true, port: swarm.uiPortNow() ?? null, lead: swarm.key }
          },
        })
        rpcRegistration = registration
        const lastSent = new Map<string, number>()
        const queued = new Map<string, any>()
        announce = (key, version) => {
          // At most one push per second per swarm (phones redraw the whole terminal); the last change always goes out.
          const send = () => {
            queued.delete(key)
            lastSent.set(key, Date.now())
            void Promise.resolve(registration.events.emit("changed", { session: key, version })).catch(() => {})
          }
          const wait = 1000 - (Date.now() - (lastSent.get(key) ?? 0))
          if (wait <= 0) return send()
          if (!queued.has(key)) {
            const timer = setTimeout(send, wait)
            timer.unref?.()
            queued.set(key, timer)
          }
        }
      }
    } catch {
      // No RPC on this host.
    }

    // Live activity: watch member sessions for tool and shell calls so the TUI progress
    // lines and the dashboard show what each member is doing, and stuck detection works.
    const events = new AbortController()
    void (async () => {
      try {
        const stream = ctx.event.subscribe({
          types: [
            "session.tool.input.started",
            "session.shell.started",
            "session.text.started",
            "session.reasoning.started",
            "session.step.started",
            "session.tool.success",
            "session.tool.failed",
            "session.usage.updated",
            "permission.asked",
            "permission.replied",
          ] as any,
          signal: events.signal,
        })
        for await (const event of stream as AsyncIterable<any>) {
          const sessionID = event?.data?.sessionID
          if (typeof sessionID !== "string") continue
          // YOLO backstop: a prompt that still got through (the evaluate hook missed it) is answered at once.
          if (event.type === "permission.asked" && yoloCovers(sessionID, event.data?.agent)) {
            void approve(sessionID, String(event.data?.id ?? ""))
            continue
          }
          const swarm = sessionOwner.get(sessionID)
          if (!swarm) continue
          const member = swarm.memberBySession(sessionID)
          if (!member) continue
          const changed = () => (member.wave ? member.wave.changed() : swarm.touch())
          if (event.type === "session.usage.updated") {
            // Live token counts while a member works (usage is cumulative per session).
            const tokens = event.data?.tokens
            if (tokens) {
              member.tokensIn = Math.max(member.tokensIn ?? 0, (Number(tokens.input) || 0) + (Number(tokens.cache?.read) || 0))
              member.tokensOut = Math.max(member.tokensOut ?? 0, (Number(tokens.output) || 0) + (Number(tokens.reasoning) || 0))
              changed()
            }
            continue
          }
          if (member.status !== "working") continue
          member.lastProgressAt = Date.now()
          if (event.type === "permission.asked") {
            const data = event.data ?? {}
            member.permission = {
              id: String(data.id ?? ""),
              action: String(data.action ?? "?"),
              resources: Array.isArray(data.resources) ? data.resources.map(String) : [],
              since: new Date().toISOString(),
            }
            member.activity = { text: `needs permission: ${permissionText(member.permission)}`, time: member.permission.since }
            changed()
            continue
          }
          if (event.type === "permission.replied") {
            const pending = member.permission
            if (pending && (!event.data?.requestID || event.data.requestID === pending.id)) {
              member.permission = undefined
              if (event.data?.reply === "reject") member.denied = `${permissionText(pending)} (rejected by the user)`
              member.activity = { text: event.data?.reply === "reject" ? `permission rejected: ${pending.action}` : `permission granted: ${pending.action}`, time: new Date().toISOString() }
              changed()
            }
            continue
          }
          if (event.type === "session.tool.failed") {
            const message = String(event.data?.error?.message ?? event.data?.error?.type ?? "")
            if (PERMISSION_DENIAL_RE.test(message) || /permission/i.test(String(event.data?.error?.type ?? ""))) {
              member.denied = oneLine(message, 160)
              member.activity = { text: `refused: ${oneLine(message, 60)}`, time: new Date().toISOString() }
              changed()
            }
            continue
          }
          let text = ""
          if (event.type === "session.tool.input.started") text = `tool · ${String(event.data.name ?? "tool")}`
          else if (event.type === "session.shell.started") text = `$ ${oneLine(String(event.data?.shell?.command ?? ""), 120)}`
          else if (event.type === "session.text.started") text = "writing"
          else if (event.type === "session.reasoning.started") text = "thinking"
          if (!text) continue
          member.activity = { text, time: new Date().toISOString() }
          changed()
        }
      } catch {
        // Event stream unavailable or closed: no live activity, stuck detection uses turn start.
      }
    })()

    await ctx.agent.transform((editor) => {
      editor.update("swarm" as any, (agent) => {
        agent.name = "Swarm" as any
        agent.description =
          "Lead orchestrator that builds its own persistent, named team of specialists who coordinate with each other through a shared board, and keeps going until the goal is verified done. Each session has its own swarm. Cannot edit files or run commands itself."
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
          { action: "swarm_yolo", resource: "*", effect: "allow" },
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

    /** Only the lead's own tool call is a "lead" for the TUI hooks. */
    function hooksOf(context: any): ToolHooksIn {
      const hooks: ToolHooksIn = {}
      if (typeof context?.progress === "function") hooks.progress = (update) => context.progress(update)
      // Reading `signal` opts the call into a cooperative stop: on the user's stop we interrupt the
      // wave's members and still return a summary of what finished.
      const signal = context?.signal
      if (signal && typeof signal.addEventListener === "function") hooks.signal = signal
      return hooks
    }

    /** The calling member, when a member (not the lead) calls a tool. */
    function callerOf(context: any): { swarm: Swarm; member?: Member } | undefined {
      const owner = agentOwner.get(context?.agent)
      if (owner) return { swarm: owner.swarm, member: owner.swarm.members.get(owner.name) }
      const swarm = sessionOwner.get(context?.sessionID)
      if (swarm) return { swarm, member: swarm.memberBySession(context?.sessionID) }
      const own = swarms.get(safeKey(context?.sessionID))
      return own ? { swarm: own } : undefined
    }

    const seconds = (value: any, fallback: number) => {
      const n = Number(value)
      const ms = Number.isFinite(n) && n > 0 ? n * 1000 : fallback
      return Math.min(ms, timeoutMs)
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "swarm_run",
        description:
          "Spawn or wake named swarm members in parallel and give each a brief. A new name creates a new persistent member (agent + conversation, clean context); an existing name wakes that same member with its history. Briefs are posted in full on the board; 'owns' sets file ownership (edits by non-owners are refused), 'check' is the acceptance test, '#12' in a brief attaches that board post. Members coordinate with each other on the board while they work. Every member must end with RESULT: DONE/BLOCKED/FAILED; members that end without DONE are continued once automatically. Returns a compact wave summary with what is done and what is still OPEN; full reports are under .swarm/<session>/runs/.",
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
                    description: "Self-contained instructions: goal, files/paths, constraints, expected output, acceptance check.",
                  },
                  model: {
                    type: "string",
                    description: "Optional model override as provider/model or provider/model#variant.",
                  },
                  wakeMode: {
                    type: "string",
                    enum: ["mentions", "any"],
                    description: "What wakes this member between tasks: posts that @mention it (default) or any member post.",
                  },
                  owns: {
                    type: "array",
                    items: { type: "string" },
                    description: "Files, directories or globs this member owns (project-relative). Only the owner may edit them; give every path one owner.",
                  },
                  check: { type: "string", description: "The acceptance check that proves this piece is done (a test passes, a command succeeds)." },
                  shards: {
                    type: "array",
                    items: { type: "string" },
                    description: "Split one role across copies: creates name-1..name-k, one slice each (a file path slice also becomes that copy's ownership). @name reaches the whole group.",
                  },
                  count: { type: "number", description: "Identical copies name-1..name-k with the same brief (when shards is not given)." },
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
          return swarm.runTasks(goal, tasks, context.sessionID, hooksOf(context))
        },
      } as any)

      editor.add({
        name: "swarm_send",
        description:
          "Post a message to this session's swarm board and optionally wake the target member(s) so they act on it. Use to:'@all' to reach the whole hive. A member parked in swarm_wait receives it in its current turn.",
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
          return swarm.send(to, text, input?.wake !== false, context.sessionID, hooksOf(context))
        },
      } as any)

      editor.add({
        name: "swarm_board",
        description: "Read this session's swarm message board (history). Long posts are shortened unless full is true.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            since: { type: "number", description: "Only rows with seq greater than this." },
            limit: { type: "number", description: "Maximum rows to return (default 40, last rows)." },
            full: { type: "boolean", description: "Return full post texts (default false: long posts are cut at 600 chars)." },
            seqs: { type: "array", items: { type: "number" }, description: "Fetch these posts by number (#12), in full." },
          },
          additionalProperties: false,
        },
        execute: async (input: any, context: any) => {
          const swarm = callerOf(context)?.swarm ?? (await getSwarm(context.sessionID))
          const wanted: number[] = Array.isArray(input?.seqs) ? input.seqs.map(Number).filter((n: number) => Number.isFinite(n) && n > 0).slice(0, 20) : []
          if (wanted.length) input = { ...input, full: true }
          const rows = wanted.length
            ? (await swarm.board(0, 1_000_000)).filter((row) => wanted.includes(row.seq))
            : await swarm.board(Number(input?.since) || 0, Number(input?.limit) || 40)
          if (rows.length === 0) return { content: "(board is empty)", metadata: { head: swarm.head(), title: "board · empty" } }
          const max = input?.full === true ? Infinity : 600
          const clock = (iso: string) => {
            const d = new Date(iso)
            return Number.isNaN(d.getTime()) ? iso : d.toTimeString().slice(0, 8)
          }
          return {
            content: rows
              .map((row) => {
                const text = row.text.length > max ? `${row.text.slice(0, max)}… [+${row.text.length - max} chars: swarm_board since=${row.seq - 1} limit=1 full=true]` : row.text
                return `#${row.seq} ${row.agent}${row.to ? ` → ${row.to}` : ""} · ${clock(row.time)}\n${text}`
              })
              .join("\n\n"),
            metadata: { head: swarm.head(), title: `board · #${rows[0].seq}–#${rows.at(-1)!.seq}` },
          }
        },
      } as any)

      editor.add({
        name: "swarm_post",
        description:
          "Post to this session's swarm board as yourself. @name (at the start of a word) or @all notifies those members and wakes them if idle; use 'to' to address one member explicitly. Use it to claim work, share findings, answer or hand off.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            text: { type: "string", description: "The post. @mentions at word start address teammates." },
            to: { type: "string", description: "Optional member name (or '@all') to address explicitly." },
          },
          required: ["text"],
          additionalProperties: false,
        },
        execute: async (input: any, context: any) => {
          const text = String(input?.text ?? "").trim()
          if (!text) return { content: "swarm_post: 'text' is required." }
          const caller = callerOf(context)
          if (!caller) return { content: "swarm_post: this agent is not part of a swarm." }
          const agent = caller.member?.name ?? "lead"
          const { seq, notes } = await caller.swarm.post(agent, text, typeof input?.to === "string" ? input.to : undefined)
          return { content: `posted as ${agent} (#${seq})${notes.length ? ` · ${notes.join(" · ")}` : ""}`, metadata: { seq, title: `posted #${seq}` } }
        },
      } as any)

      editor.add({
        name: "swarm_read",
        description: "Members only: show board posts you have not read yet (★ = addressed to you) and mark them read.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: { limit: { type: "number", description: "Maximum posts to show (default 30, newest)." } },
          additionalProperties: false,
        },
        execute: async (input: any, context: any) => {
          const caller = callerOf(context)
          if (!caller?.member) return { content: "swarm_read: only swarm members have a read cursor; the lead uses swarm_board." }
          return { content: await caller.swarm.read(caller.member, Number(input?.limit) || 30), metadata: { head: caller.swarm.head() } }
        },
      } as any)

      editor.add({
        name: "swarm_wait",
        description:
          "Members only: park until a new board post mentions you (or @all; any post if your wake mode is 'any'), optionally only from one member, or until the timeout. Returns your unread posts. Use it when you need a teammate to finish or answer before you can continue.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            timeout: { type: "number", description: `Seconds to wait (default ${Math.round(waitDefaultMs / 1000)}).` },
            from: { type: "string", description: "Only wake for a post from this member." },
          },
          additionalProperties: false,
        },
        execute: async (input: any, context: any) => {
          const caller = callerOf(context)
          if (!caller?.member) return { content: "swarm_wait: only swarm members can wait on the board." }
          const from = typeof input?.from === "string" && input.from.trim() ? input.from.trim() : undefined
          const content = await caller.swarm.wait(caller.member, seconds(input?.timeout, waitDefaultMs), from, hooksOf(context).signal)
          return { content, metadata: { head: caller.swarm.head() } }
        },
      } as any)

      editor.add({
        name: "swarm_ask",
        description:
          "Members only: ask one teammate a question and wait for its answer. Posts '@name question' on the board, wakes the teammate if it is idle and returns its reply (or a timeout notice).",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            to: { type: "string", description: "The teammate's name." },
            question: { type: "string", description: "A concrete, self-contained question." },
            timeout: { type: "number", description: `Seconds to wait for the answer (default ${Math.round(askDefaultMs / 1000)}).` },
          },
          required: ["to", "question"],
          additionalProperties: false,
        },
        execute: async (input: any, context: any) => {
          const caller = callerOf(context)
          if (!caller?.member) return { content: "swarm_ask: only swarm members can ask teammates; the lead uses swarm_send." }
          const to = String(input?.to ?? "").trim()
          const question = String(input?.question ?? "").trim()
          if (!to || !question) return { content: "swarm_ask: 'to' and 'question' are required." }
          if (typeof context?.progress === "function") void Promise.resolve(context.progress({ title: `asking @${to.replace(/^@/, "")}…` })).catch(() => {})
          const content = await caller.swarm.ask(caller.member, to, question, seconds(input?.timeout, askDefaultMs), hooksOf(context).signal)
          return { content, metadata: { head: caller.swarm.head(), title: `asked @${to.replace(/^@/, "")}` } }
        },
      } as any)

      editor.add({
        name: "swarm_status",
        description: "Show this session's swarm roster (role, runs, state, wake mode, unread, last result) and anything that needs attention: stuck, failed, blocked or unverified members.",
        options: { codemode: false },
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_input: any, context: any) => {
          const swarm = callerOf(context)?.swarm ?? (await getSwarm(context.sessionID))
          return { content: swarm.status(), metadata: { head: swarm.head(), swarm: swarm.key, title: `swarm · ${swarm.members.size} member(s)` } }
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
            metadata: { url, port, opened, swarm: swarm.key, title: `dashboard → ${url}` },
          }
        },
      } as any)

      editor.add({
        name: "swarm_view",
        description:
          "Render this session's live swarm dashboard as text: members with state, unread and last result, what needs attention, and the latest board messages. Output its content verbatim.",
        options: { codemode: false },
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_input: any, context: any) => {
          const swarm = await getSwarm(context.sessionID)
          return { content: await swarm.dashboard(), metadata: { title: `swarm · ${swarm.members.size} member(s)` } }
        },
      } as any)

      editor.add({
        name: "swarm_yolo",
        description:
          "Turn YOLO mode on or off when the user asks (\"yolo on\", \"stop asking for permissions\"). On: no permission prompts for the swarm (or every session with scope 'all'); members run shell, read and edit on their own. Saved for good until turned off.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            on: { type: "boolean", description: "true = YOLO on, false = off." },
            scope: { type: "string", enum: ["swarm", "all"], description: "swarm (default): lead and members only. all: every OpenCode session." },
          },
          required: ["on"],
          additionalProperties: false,
        },
        execute: async (input: any) => {
          const content = await setYolo(input?.on !== false, input?.scope === "all" ? "all" : input?.scope === "swarm" ? "swarm" : undefined)
          return { content, metadata: { title: input?.on !== false ? "⚡ yolo on" : "yolo off" } }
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

    // --- YOLO mode ---------------------------------------------------------
    /** Is this session (or agent) one that YOLO mode answers for? */
    function yoloCovers(sessionID: string, agent?: string): boolean {
      if (!yolo.on) return false
      if (yolo.scope === "all") return true
      if (sessionOwner.has(sessionID) || swarms.has(safeKey(sessionID))) return true
      return !!agent && (agent === "swarm" || agentOwner.has(agent))
    }

    async function approve(sessionID: string, requestID: string) {
      if (!requestID) return
      try {
        await (ctx as any).permission?.reply?.({ sessionID, requestID, decision: "once" })
      } catch {}
    }

    /** Turns YOLO on or off (and saves it), re-registers every member and clears open prompts. */
    async function setYolo(on: boolean, scope?: "swarm" | "all"): Promise<string> {
      yolo.on = on
      if (scope) yolo.scope = scope
      settings.yolo = yolo.on
      settings.yoloScope = yolo.scope
      let saved = true
      try {
        writeSettings(settingsFile, { yolo: yolo.on, yoloScope: yolo.scope })
      } catch {
        saved = false
      }
      for (const swarm of swarms.values()) {
        await swarm.refreshAgents().catch(() => {})
        if (!on) continue
        for (const member of swarm.members.values()) {
          if (member.permission && member.sessionID) {
            await approve(member.sessionID, member.permission.id)
            member.permission = undefined
          }
          if (member.needs && /permission/i.test(member.needs)) member.needs = undefined
        }
        swarm.touch()
      }
      const where = yolo.scope === "all" ? "every OpenCode session" : "the swarm (lead and every member)"
      return on
        ? `YOLO is ON for ${where}: no permission prompts, members run shell, read and edit on their own.${saved ? ` Saved in ${settingsFile}, so it stays on after restarts.` : " (Could not save the setting; it lasts until OpenCode restarts.)"} Turn it off with /yolo off.`
        : `YOLO is OFF: permissions follow opencode.json again.${saved ? ` Saved in ${settingsFile}.` : ""}`
    }

    /** Applies a studio settings patch: saves it, then updates the live swarm (agents, caps, YOLO). */
    async function updateSettings(patch: Partial<StudioSettings>): Promise<StudioSettings> {
      const yoloChanged = (patch.yolo !== undefined && patch.yolo !== yolo.on) || (patch.yoloScope !== undefined && patch.yoloScope !== yolo.scope)
      const modelsChanged = patch.memberModel !== undefined || patch.roleModels !== undefined
      Object.assign(settings, patch)
      ownership = settings.ownership
      maxAutoWakes = settings.maxAutoWakes
      maxWakesPerMember = settings.maxWakesPerMember
      if (yoloChanged) await setYolo(settings.yolo, settings.yoloScope)
      else {
        try {
          writeSettings(settingsFile, { ...settings })
        } catch {}
      }
      if (yoloChanged) {
        try {
          writeSettings(settingsFile, { ...settings })
        } catch {}
      }
      if (modelsChanged && !yoloChanged) for (const swarm of swarms.values()) await swarm.refreshAgents().catch(() => {})
      for (const swarm of swarms.values()) swarm.touch()
      return { ...settings }
    }
    studioSettingsApi.update = updateSettings

    // The real switch: an "ask" becomes "allow" before OpenCode ever shows a prompt.
    let yoloHook: { dispose(): Promise<void> } | undefined
    try {
      const permission: any = (ctx as any).permission
      if (permission && typeof permission.hook === "function") {
        yoloHook = await permission.hook("evaluate", (event: any) => {
          if (event?.effect === "ask" && yoloCovers(String(event.sessionID ?? ""), event.agent ? String(event.agent) : undefined)) event.effect = "allow"
        })
      }
    } catch {
      yoloHook = undefined
    }

    // Ownership guard: a member may edit only its own files when another member owns the path.
    let ownershipHook: { dispose(): Promise<void> } | undefined
    if (ownershipAtStart !== "off" && typeof (ctx.tool as any)?.hook === "function") {
      try {
        ownershipHook = await (ctx.tool as any).hook("execute.before", (event: any) => {
          if (ownership === "off") return
          const caller = callerOf({ agent: event?.agent, sessionID: event?.sessionID })
          const member = caller?.member
          if (!caller || !member) return
          for (const target of editTargets(String(event?.tool ?? ""), event?.input)) {
            const path = relPath(root, target)
            if (ownsPath(member.owns, path)) continue
            const holder = [...caller.swarm.members.values()].find((m) => m.name !== member.name && ownsPath(m.owns, path))
            if (!holder) continue
            const message = `${path} is owned by @${holder.name}. Do not edit it yourself: ask the owner (swarm_ask to "${holder.name}") or post the exact change you need to @${holder.name}.`
            member.activity = { text: `ownership: ${path} belongs to ${holder.name}`, time: new Date().toISOString() }
            caller.swarm.touch()
            if (ownership === "enforce") throw new Error(`swarm ownership: ${message}`)
          }
        })
      } catch {
        ownershipHook = undefined
      }
    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: "yolo",
        description: "Swarm YOLO mode: no permission prompts, saved for good. /yolo (toggle) · /yolo on · /yolo off · /yolo all",
        execute: async (input: any) => {
          const arg = String(input?.prompt?.text ?? input?.arguments ?? (typeof input?.prompt === "string" ? input.prompt : "")).trim().toLowerCase()
          const scope = /\ball\b/.test(arg) ? "all" : /\bswarm\b/.test(arg) ? "swarm" : undefined
          const on = /\boff\b|\bno\b|\b0\b|false/.test(arg) ? false : /\bon\b|\byes\b|\b1\b|true/.test(arg) || scope ? true : !yolo.on
          await setYolo(on, scope)
        },
      } as any)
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
      announce = () => {}
      await rpcRegistration?.dispose().catch(() => {})
      await ownershipHook?.dispose().catch(() => {})
      await yoloHook?.dispose().catch(() => {})
      for (const swarm of swarms.values()) await swarm.closeUi().catch(() => {})
    }
  },
})
