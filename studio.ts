// Swarm Studio: the JSON API behind ui/studio (sessions, chat, projects, models, settings).
// Served by the swarm's local dashboard server on 127.0.0.1. Every request that changes
// something needs the x-swarm-token header (the token is only in the served page), so another
// website in the same browser cannot drive OpenCode through it.

import type { IncomingMessage, ServerResponse } from "node:http"
import { readFileSync, existsSync } from "node:fs"
import { mkdir, stat } from "node:fs/promises"
import { join, basename, resolve, isAbsolute } from "node:path"
import { spawnSync } from "node:child_process"

export const STUDIO_ROLES = ["code", "research", "review", "verify", "test", "docs"] as const

export type StudioSettings = {
  yolo: boolean
  yoloScope: "swarm" | "all"
  /** Model for members with no override: "lead" (the lead session's model), "default" (OpenCode's default) or provider/model. */
  memberModel: string
  /** Per-role model (provider/model[#variant]); empty or missing = memberModel. */
  roleModels: Record<string, string>
  /** Tried in order when a member's model hits a rate limit or quota. */
  fallbackModels: string[]
  ownership: "enforce" | "warn" | "off"
  maxAutoWakes: number
  maxWakesPerMember: number
  /** Where "New project" creates folders. */
  projectsRoot: string
  /** Project folders the user opened or created from the studio. */
  projects: string[]
  /** Folders the user forgot: hidden from the projects list until opened or created again. */
  forgottenProjects: string[]
  theme: "auto" | "light" | "dark"
}

export const MODEL_RE = /^[A-Za-z0-9._-]+\/[^\s#]+(?:#[A-Za-z0-9._-]+)?$/

/** Cleans a settings patch from the browser; unknown keys and bad values are dropped. */
export function sanitizeSettingsPatch(input: any): Partial<StudioSettings> {
  const out: Partial<StudioSettings> = {}
  if (!input || typeof input !== "object") return out
  if (typeof input.yolo === "boolean") out.yolo = input.yolo
  if (input.yoloScope === "swarm" || input.yoloScope === "all") out.yoloScope = input.yoloScope
  if (typeof input.memberModel === "string") {
    const value = input.memberModel.trim()
    if (value === "lead" || value === "default" || MODEL_RE.test(value)) out.memberModel = value
  }
  if (input.roleModels && typeof input.roleModels === "object") {
    const roles: Record<string, string> = {}
    for (const role of STUDIO_ROLES) {
      const value = typeof input.roleModels[role] === "string" ? input.roleModels[role].trim() : ""
      if (value && MODEL_RE.test(value)) roles[role] = value
    }
    out.roleModels = roles
  }
  if (Array.isArray(input.fallbackModels)) {
    out.fallbackModels = [...new Set(input.fallbackModels.map((v: any) => String(v ?? "").trim()).filter((v: string) => MODEL_RE.test(v)))].slice(0, 8) as string[]
  }
  if (input.ownership === "enforce" || input.ownership === "warn" || input.ownership === "off") out.ownership = input.ownership
  const int = (v: any, min: number, max: number) => (Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Math.floor(Number(v)))) : undefined)
  const wakes = int(input.maxAutoWakes, 0, 100)
  if (wakes !== undefined) out.maxAutoWakes = wakes
  const perMember = int(input.maxWakesPerMember, 0, 20)
  if (perMember !== undefined) out.maxWakesPerMember = perMember
  if (typeof input.projectsRoot === "string" && isAbsolute(input.projectsRoot.trim())) out.projectsRoot = resolve(input.projectsRoot.trim())
  if (Array.isArray(input.forgottenProjects)) out.forgottenProjects = cleanDirs(input.forgottenProjects, 200)
  if (input.theme === "auto" || input.theme === "light" || input.theme === "dark") out.theme = input.theme
  return out
}

/** Absolute, normalized, de-duplicated folder paths; keeps the newest max. */
export function cleanDirs(input: unknown, max: number): string[] {
  const out: string[] = []
  for (const value of Array.isArray(input) ? input : []) {
    if (typeof value !== "string") continue
    const dir = value.trim()
    if (!dir || dir.length > 4096 || !isAbsolute(dir) || dir.includes("\0")) continue
    const clean = resolve(dir)
    const at = out.indexOf(clean)
    if (at !== -1) out.splice(at, 1)
    out.push(clean)
  }
  return out.slice(-max)
}

/**
 * Epoch milliseconds from a number (ms, or seconds when small), an ISO string, or the
 * human form some environments give Date#toISOString ("Sun 2026-12-06 6:51 PM CET (UTC+01:00)").
 */
export function epochMs(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? (value < 1e12 ? Math.round(value * 1000) : value) : null
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null
  if (typeof value !== "string" || !value.trim()) return null
  const text = value.trim()
  if (/^\d+$/.test(text)) return epochMs(Number(text))
  const human = /(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?.*?UTC([+-]\d{2}):?(\d{2})/i.exec(text)
  if (human) {
    let hour = Number(human[2])
    if (human[5]) hour = (hour % 12) + (human[5].toUpperCase() === "PM" ? 12 : 0)
    const t = Date.parse(`${human[1]}T${String(hour).padStart(2, "0")}:${human[3]}:${human[4] ?? "00"}${human[6]}:${human[7]}`)
    if (Number.isFinite(t)) return t
  }
  const t = Date.parse(text)
  return Number.isFinite(t) ? t : null
}

/** A project folder name the user typed: letters, digits, dot, dash, underscore, space. */
export function projectSlug(name: string): string {
  return String(name ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._ -]+/g, "")
    .replace(/\s+/g, "-")
    .replace(/^[.-]+/, "")
    .slice(0, 64)
}

export function modelRef(value: string | undefined): { providerID: string; id: string; variant?: string } | undefined {
  if (!value) return undefined
  const match = /^([^/]+)\/([^#]+)(?:#(.+))?$/.exec(value)
  if (!match) return undefined
  const ref: any = { providerID: match[1], id: match[2] }
  if (match[3]) ref.variant = match[3]
  return ref
}

export function modelString(ref: any): string | undefined {
  if (!ref || typeof ref !== "object") return undefined
  const provider = ref.providerID ?? ref.provider
  const id = ref.id ?? ref.modelID ?? ref.model
  if (typeof provider !== "string" || typeof id !== "string") return undefined
  return `${provider}/${id}${typeof ref.variant === "string" && ref.variant ? `#${ref.variant}` : ""}`
}

/** True when an error looks like a rate limit / quota / overload, so another model may work. */
export function isQuotaError(text: string): boolean {
  return /rate.?limit|quota|\b429\b|too many requests|insufficient.?(credit|balance|funds)|overloaded|capacity|exhausted|usage limit|billing/i.test(text)
}

type ChatPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool"; name: string; status: string; input: string; output: string }
  | { type: "file"; name: string }

export type ChatMessage = { id: string; role: "user" | "assistant" | "system"; /** epoch ms */ time: number | null; agent: string | null; model: string | null; parts: ChatPart[] }

function clip(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : value === undefined || value === null ? "" : JSON.stringify(value)
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function timeOf(value: any): number | null {
  const time = value?.time
  return epochMs(time && typeof time === "object" ? (time.created ?? time.completed) : (time ?? value?.createdAt ?? value?.created))
}

/** Turns OpenCode session messages (any shape version) into a small, stable chat model. */
export function normalizeMessages(messages: any[]): ChatMessage[] {
  const out: ChatMessage[] = []
  let index = 0
  for (const message of Array.isArray(messages) ? messages : []) {
    index += 1
    const kind = String(message?.type ?? message?.role ?? "")
    const role: ChatMessage["role"] = kind === "user" ? "user" : kind === "assistant" ? "assistant" : "system"
    const rawParts = Array.isArray(message?.content) ? message.content : Array.isArray(message?.parts) ? message.parts : typeof message?.text === "string" ? [{ type: "text", text: message.text }] : []
    const parts: ChatPart[] = []
    for (const part of rawParts) {
      const type = String(part?.type ?? "")
      if (type === "text" && typeof part.text === "string") {
        if (part.text.trim()) parts.push({ type: "text", text: clip(part.text, 40000) })
      } else if (type === "reasoning" && typeof part.text === "string") {
        if (part.text.trim()) parts.push({ type: "reasoning", text: clip(part.text, 8000) })
      } else if (type.startsWith("tool") || type === "shell") {
        parts.push({
          type: "tool",
          name: String(part.name ?? part.tool ?? part.toolName ?? (type === "shell" ? "shell" : "tool")),
          status: String(part.status ?? part.state?.status ?? (part.error ? "failed" : part.output !== undefined || part.result !== undefined ? "done" : "running")),
          input: clip(part.input ?? part.args ?? part.command ?? part.state?.input, 2000),
          output: clip(part.output ?? part.result ?? part.error ?? part.state?.output, 4000),
        })
      } else if (type === "file") {
        parts.push({ type: "file", name: String(part.filename ?? part.name ?? part.uri ?? "file") })
      }
    }
    if (parts.length === 0 && role === "system") continue
    out.push({
      id: String(message?.id ?? `m${index}`),
      role,
      time: timeOf(message),
      agent: typeof message?.agent === "string" ? message.agent : null,
      model: modelString(message?.model) ?? null,
      parts,
    })
  }
  return out
}

export type StudioSession = {
  id: string
  title: string
  directory: string | null
  parentID: string | null
  /** epoch ms */
  created: number | null
  /** epoch ms */
  updated: number | null
  model: string | null
  agent: string | null
  archived: boolean
  swarm: "lead" | "member" | null
  member: string | null
}

export interface StudioDeps {
  ctx: any
  token: string
  leadSessionID: string
  directory: string
  settings(): StudioSettings
  updateSettings(patch: Partial<StudioSettings>): Promise<StudioSettings>
  /** "lead" or the member name for a session the swarm owns. */
  swarmRole(sessionID: string): { kind: "lead" | "member"; name?: string } | undefined
  version: string
}

async function body(request: IncomingMessage, max = 1_000_000): Promise<any> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > max) throw Object.assign(new Error("request too large"), { status: 413 })
    chunks.push(chunk as Buffer)
  }
  const text = Buffer.concat(chunks).toString("utf8").trim()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw Object.assign(new Error("bad JSON"), { status: 400 })
  }
}

function send(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
  response.end(JSON.stringify(value))
}

function sessionOf(info: any, deps: StudioDeps): StudioSession {
  const id = String(info?.id ?? "")
  const owner = deps.swarmRole(id)
  const created = epochMs(info?.time?.created ?? info?.created)
  const updated = epochMs(info?.time?.updated ?? info?.updated) ?? created
  return {
    id,
    title: String(info?.title ?? "") || "Untitled",
    directory: info?.location?.directory ?? info?.directory ?? null,
    parentID: info?.parentID ?? null,
    created,
    updated,
    model: modelString(info?.model) ?? null,
    agent: typeof info?.agent === "string" ? info.agent : null,
    archived: !!(info?.archived ?? info?.time?.archived),
    swarm: owner?.kind ?? null,
    member: owner?.name ?? null,
  }
}

export async function listModels(ctx: any): Promise<{ models: Array<{ id: string; name: string; provider: string }>; default: string | null }> {
  const models: Array<{ id: string; name: string; provider: string }> = []
  let fallback: string | null = null
  try {
    const result: any = await ctx.model?.list?.()
    const data = Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : []
    for (const info of data) {
      const provider = String(info?.providerID ?? info?.provider?.id ?? info?.provider ?? "")
      const id = String(info?.id ?? info?.modelID ?? "")
      if (!provider || !id) continue
      models.push({ id: `${provider}/${id}`, name: String(info?.name ?? id), provider })
    }
  } catch {}
  try {
    const result: any = await ctx.model?.default?.()
    const info = result?.data ?? result
    fallback = modelString({ providerID: info?.providerID ?? info?.provider?.id, id: info?.id ?? info?.modelID }) ?? null
  } catch {}
  models.sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name))
  return { models, default: fallback }
}

async function listSessions(deps: StudioDeps, url: URL): Promise<StudioSession[]> {
  const input: any = { limit: Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 80) || 80)), order: "desc" }
  const directory = url.searchParams.get("directory")
  if (directory) input.directory = directory
  const search = url.searchParams.get("search")
  if (search) input.search = search
  if (url.searchParams.get("archived") === "1") input.archived = true
  const result: any = await deps.ctx.session.list(input)
  const data = Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : []
  return data.map((info: any) => sessionOf(info, deps))
}

type StudioProject = { directory: string; name: string; current: boolean; sessions: number; /** epoch ms */ updated: number | null; git: boolean }

async function listProjects(deps: StudioDeps): Promise<StudioProject[]> {
  const settings = deps.settings()
  const forgotten = new Set(settings.forgottenProjects ?? [])
  const map = new Map<string, StudioProject>()
  const add = (directory: string | null | undefined, updated?: number | null) => {
    if (!directory) return
    const current = directory === deps.directory
    if (!current && forgotten.has(directory)) return
    const entry = map.get(directory) ?? { directory, name: basename(directory) || directory, current, sessions: 0, updated: null, git: existsSync(join(directory, ".git")) }
    if (updated !== undefined) {
      entry.sessions += 1
      if (updated && (!entry.updated || updated > entry.updated)) entry.updated = updated
    }
    map.set(directory, entry)
  }
  add(deps.directory)
  for (const dir of settings.projects) add(dir)
  try {
    const result: any = await deps.ctx.session.list({ limit: 200, order: "desc" })
    const data = Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : []
    for (const info of data) {
      if (info?.parentID) continue
      const s = sessionOf(info, deps)
      if (s.swarm === "member") continue
      add(s.directory, s.updated)
    }
  } catch {}
  return [...map.values()].sort((a, b) => Number(b.current) - Number(a.current) || (b.updated ?? 0) - (a.updated ?? 0))
}

/** Drops a folder from the forgotten list (it was opened or used again). */
async function unforget(deps: StudioDeps, directory: string) {
  const forgotten = deps.settings().forgottenProjects ?? []
  const clean = resolve(directory)
  if (forgotten.includes(clean)) await deps.updateSettings({ forgottenProjects: forgotten.filter((dir) => dir !== clean) })
}

/** The model a session runs on: its own setting, else the newest assistant message's model. */
export async function sessionModel(ctx: any, sessionID: string): Promise<string | undefined> {
  try {
    const raw: any = await ctx.session.get({ sessionID })
    const info = raw?.data ?? raw
    const model = modelString(info?.model)
    if (model) return model
  } catch {}
  try {
    const raw: any = await ctx.session.context({ sessionID })
    const messages = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : []
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      const model = modelString(message?.model) ?? modelString({ providerID: message?.providerID, id: message?.modelID })
      if (model) return model
    }
  } catch {}
  return undefined
}

/** Handles /api/studio/*. Returns false when the path is not a studio route. */
export async function handleStudio(request: IncomingMessage, response: ServerResponse, url: URL, deps: StudioDeps): Promise<boolean> {
  const path = url.pathname
  if (!path.startsWith("/api/studio/")) return false
  const route = path.slice("/api/studio/".length)
  const method = (request.method ?? "GET").toUpperCase()
  if (method !== "GET" && request.headers["x-swarm-token"] !== deps.token) {
    send(response, 403, { error: "missing or wrong x-swarm-token" })
    return true
  }
  const ctx = deps.ctx
  try {
    if (method === "GET" && route === "boot") {
      const models = await listModels(ctx)
      const leadModel = (await sessionModel(ctx, deps.leadSessionID)) ?? null
      send(response, 200, {
        lead: deps.leadSessionID,
        leadModel,
        directory: deps.directory,
        version: deps.version,
        settings: deps.settings(),
        models: models.models,
        defaultModel: models.default,
        roles: STUDIO_ROLES,
      })
      return true
    }
    if (method === "GET" && route === "models") {
      send(response, 200, await listModels(ctx))
      return true
    }
    if (route === "settings") {
      if (method === "GET") return send(response, 200, deps.settings()), true
      if (method === "POST") {
        const patch = sanitizeSettingsPatch(await body(request))
        send(response, 200, await deps.updateSettings(patch))
        return true
      }
    }
    if (method === "GET" && route === "sessions") {
      send(response, 200, { sessions: await listSessions(deps, url) })
      return true
    }
    if (method === "POST" && route === "sessions") {
      const input = await body(request)
      const create: any = {}
      if (typeof input.title === "string" && input.title.trim()) create.title = input.title.trim().slice(0, 200)
      if (typeof input.directory === "string" && isAbsolute(input.directory)) {
        create.location = { directory: resolve(input.directory) }
        await unforget(deps, input.directory)
      }
      if (typeof input.agent === "string" && input.agent) create.agent = input.agent
      const model = modelRef(typeof input.model === "string" ? input.model : undefined)
      if (model) create.model = model
      const info: any = await ctx.session.create(create)
      const id = String(info?.id ?? "")
      if (typeof input.text === "string" && input.text.trim()) void Promise.resolve(ctx.session.prompt({ sessionID: id, text: input.text })).catch(() => {})
      send(response, 200, { session: sessionOf({ ...info, ...create, id }, deps), settings: deps.settings() })
      return true
    }
    if (method === "GET" && route === "session") {
      const id = url.searchParams.get("id") ?? ""
      const info: any = await ctx.session.get({ sessionID: id })
      send(response, 200, { session: sessionOf(info, deps) })
      return true
    }
    if (method === "GET" && route === "messages") {
      const id = url.searchParams.get("id") ?? ""
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 200) || 200))
      const raw: any = await ctx.session.context({ sessionID: id })
      const messages = normalizeMessages(Array.isArray(raw) ? raw : (raw?.data ?? []))
      let running = false
      try {
        const active: any = await ctx.session.active?.()
        running = !!(active && active[id])
      } catch {}
      send(response, 200, { messages: messages.slice(-limit), total: messages.length, running })
      return true
    }
    if (method === "POST" && route === "prompt") {
      const input = await body(request)
      const id = String(input.id ?? "")
      const text = typeof input.text === "string" ? input.text : ""
      if (!id || !text.trim()) return send(response, 400, { error: "id and text are required" }), true
      if (typeof input.model === "string") {
        const model = modelRef(input.model)
        if (model) await ctx.session.switchModel({ sessionID: id, model }).catch(() => {})
      }
      // Fire and forget: the reply streams in through /messages polling.
      void Promise.resolve(ctx.session.prompt({ sessionID: id, text })).catch(() => {})
      send(response, 200, { ok: true })
      return true
    }
    if (method === "POST" && route === "interrupt") {
      const input = await body(request)
      await ctx.session.interrupt({ sessionID: String(input.id ?? "") })
      send(response, 200, { ok: true })
      return true
    }
    if (method === "POST" && route === "model") {
      const input = await body(request)
      const model = modelRef(String(input.model ?? ""))
      if (!model) return send(response, 400, { error: "model must be provider/model" }), true
      await ctx.session.switchModel({ sessionID: String(input.id ?? ""), model })
      send(response, 200, { ok: true })
      return true
    }
    if (method === "POST" && route === "session") {
      const input = await body(request)
      const update: any = { sessionID: String(input.id ?? "") }
      if (typeof input.title === "string") update.title = input.title.trim().slice(0, 200)
      if (typeof input.archived === "boolean") update.archived = input.archived
      await ctx.session.update(update)
      send(response, 200, { ok: true })
      return true
    }
    if (method === "POST" && route === "delete") {
      const input = await body(request)
      const id = String(input.id ?? "")
      if (deps.swarmRole(id)) return send(response, 409, { error: "swarm sessions are removed with swarm_kill" }), true
      await ctx.session.remove({ sessionID: id })
      send(response, 200, { ok: true })
      return true
    }
    if (method === "GET" && route === "projects") {
      send(response, 200, { projects: await listProjects(deps), root: deps.settings().projectsRoot })
      return true
    }
    if (method === "POST" && route === "projects") {
      const input = await body(request)
      const settings = deps.settings()
      let directory: string
      if (typeof input.directory === "string" && input.directory.trim() && !isAbsolute(input.directory.trim())) {
        return send(response, 400, { error: "folder must be an absolute path" }), true
      }
      if (typeof input.directory === "string" && isAbsolute(input.directory.trim())) {
        // Open an existing folder as a project.
        directory = resolve(input.directory.trim())
        const info = await stat(directory).catch(() => undefined)
        if (!info?.isDirectory()) return send(response, 404, { error: "folder not found" }), true
      } else {
        const slug = projectSlug(String(input.name ?? ""))
        if (!slug) return send(response, 400, { error: "project name is required" }), true
        directory = join(settings.projectsRoot, slug)
        // projectSlug keeps no slashes and no leading dots, so this can't leave projectsRoot; check anyway.
        if (resolve(directory, "..") !== resolve(settings.projectsRoot)) return send(response, 400, { error: "bad project name" }), true
        if (existsSync(directory)) return send(response, 409, { error: `${directory} already exists` }), true
        await mkdir(directory, { recursive: true })
        if (input.git !== false) spawnSync("git", ["init", "-q"], { cwd: directory, timeout: 10_000 })
      }
      if (!settings.projects.includes(directory)) await deps.updateSettings({ projects: [...settings.projects, directory].slice(-50) })
      await unforget(deps, directory)
      let session: StudioSession | null = null
      if (input.session !== false) {
        const create: any = { location: { directory }, title: typeof input.title === "string" && input.title.trim() ? input.title.trim() : basename(directory) }
        const model = modelRef(typeof input.model === "string" ? input.model : undefined)
        if (model) create.model = model
        const info: any = await ctx.session.create(create)
        session = sessionOf({ ...info, ...create, id: info?.id }, deps)
        if (typeof input.text === "string" && input.text.trim()) void Promise.resolve(ctx.session.prompt({ sessionID: session.id, text: input.text })).catch(() => {})
      }
      send(response, 200, { project: { directory, name: basename(directory) }, session, settings: deps.settings() })
      return true
    }
    if (method === "POST" && route === "forget-project") {
      const input = await body(request)
      const raw = typeof input.directory === "string" ? input.directory.trim() : ""
      if (!raw || !isAbsolute(raw)) return send(response, 400, { error: "directory must be an absolute path" }), true
      const directory = resolve(raw)
      if (directory === resolve(deps.directory)) return send(response, 409, { error: "the current project can't be forgotten" }), true
      const settings = deps.settings()
      const next = await deps.updateSettings({
        projects: settings.projects.filter((dir) => dir !== directory),
        forgottenProjects: cleanDirs([...(settings.forgottenProjects ?? []), directory], 200),
      })
      send(response, 200, { ok: true, settings: next })
      return true
    }
    send(response, 404, { error: "no such studio route" })
    return true
  } catch (error: any) {
    if (!response.headersSent) send(response, Number(error?.status) || 500, { error: String(error?.message ?? error) })
    else response.end()
    return true
  }
}

/** The studio page: index.html with its scripts and styles inlined, plus the token. */
export function renderStudio(token: string, uiDir: URL): string | undefined {
  const read = (name: string) => {
    try {
      return readFileSync(new URL(`./studio/${name}`, uiDir), "utf8")
    } catch {
      return undefined
    }
  }
  const page = read("index.html")
  if (!page) return undefined
  // <link rel="stylesheet" href="x.css"> and <script src="x.js"></script> are inlined so the
  // page is one response (and works the same from a file:// preview while developing).
  let html = page.replace(/<link[^>]+href="([a-z0-9-]+\.css)"[^>]*>/g, (all, name) => {
    const css = read(name)
    return css === undefined ? all : `<style data-src="${name}">\n${css}\n</style>`
  })
  html = html.replace(/<script src="([a-z0-9-]+\.js)"><\/script>/g, (all, name) => {
    const js = read(name)
    return js === undefined ? all : `<script data-src="${name}">\n${js.replace(/<\/script/gi, "<\\/script")}\n</script>`
  })
  const boot = `<script>window.SWARM_TOKEN=${JSON.stringify(token)};</script>`
  const head = html.indexOf("<head>")
  return head === -1 ? boot + html : html.slice(0, head + 6) + boot + html.slice(head + 6)
}

