/**
 * Pure text layout for the swarm's TUI part (tui.tsx): turns the server's swarm state into
 * width-bounded lines of coloured segments. No OpenTUI or Solid imports, so it is unit-testable
 * anywhere and every line is guaranteed to fit its width (no bad wrapping on phone terminals).
 */

export type Tone = "base" | "muted" | "faint" | "accent" | "success" | "error" | "warning" | "info" | "mention" | "bold"
export type Seg = { text: string; tone: Tone }
export type Line = Seg[]

export type SwarmMember = {
  name: string
  role: string
  status?: string
  state?: string
  runs?: number
  activity?: { text: string } | null
  startedAt?: string | null
  finishedAt?: string | null
  ms?: number | null
  unread?: number
  result?: string | null
  summary?: string | null
  needs?: string | null
  permission?: { text?: string; action?: string } | null
  sessionID?: string | null
  stuck?: boolean
}

export type WaveMember = {
  name: string
  role: string
  state: string
  ms?: number | null
  activity?: string | null
  summary?: string | null
  needs?: string | null
  permission?: string | null
  startedAt?: number | null
}

export type SwarmWave = {
  id: string
  kind?: string
  goal?: string
  startedAt: string
  done: number
  open?: number
  running?: number
  needs?: number
  members: WaveMember[]
  endedAt?: string
  total?: number
}

export type SwarmState = {
  found: true
  title?: string
  goal?: string
  lead?: string
  session?: string
  now?: string
  head?: number
  members: SwarmMember[]
  waves?: SwarmWave[]
  lastWave?: SwarmWave | null
  attention?: Array<{ id: string; kind: string; member: string; text: string }>
  board?: Array<{ seq: number; agent: string; text: string; time: string; to?: string | null; mentions?: string[]; kind?: string | null }>
  tokens?: { input: number; output: number }
  /** "swarm" | "all" when YOLO mode (no permission prompts) is on. */
  yolo?: string | null
}

export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

export const GLYPH: Record<string, string> = {
  queued: "○",
  working: "◉",
  retrying: "↻",
  waiting: "◷",
  stuck: "⚠",
  permission: "⚠",
  "needs-user": "⚠",
  done: "✓",
  blocked: "◐",
  failed: "✕",
  unmarked: "?",
  unverified: "?",
  idle: "·",
}

export const STATE_TONE: Record<string, Tone> = {
  queued: "faint",
  working: "accent",
  retrying: "accent",
  waiting: "info",
  stuck: "warning",
  permission: "warning",
  "needs-user": "warning",
  done: "success",
  blocked: "warning",
  failed: "error",
  unmarked: "muted",
  unverified: "muted",
  idle: "faint",
}

/** States that belong in the live strip (still running, or waiting on the user). */
const LIVE = new Set(["queued", "working", "retrying", "waiting", "stuck", "permission"])

/** Terminal cells of a string: combining marks are 0, wide (CJK, emoji) are 2, the rest 1. */
export function cells(text: string): number {
  let n = 0
  for (const ch of text) n += cellOf(ch)
  return n
}

function cellOf(ch: string): number {
  const code = ch.codePointAt(0) ?? 0
  if (code === 0 || (code >= 0x300 && code <= 0x36f) || code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f)) return 0
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  )
    return 2
  return 1
}

/** Cuts a string to `max` cells, ending in "…" when it had to cut. */
export function clipCells(text: string, max: number): string {
  if (max <= 0) return ""
  if (cells(text) <= max) return text
  let out = ""
  let used = 0
  for (const ch of text) {
    const w = cellOf(ch)
    if (used + w > max - 1) break
    out += ch
    used += w
  }
  return `${out}…`
}

export function padCells(text: string, width: number): string {
  const clipped = clipCells(text, width)
  return clipped + " ".repeat(Math.max(0, width - cells(clipped)))
}

/** Fits a line of segments into `width` cells (the last fitting segment is clipped with "…"). */
export function fit(line: Line, width: number): Line {
  const out: Line = []
  let used = 0
  for (const seg of line) {
    if (!seg.text) continue
    const w = cells(seg.text)
    if (used + w <= width) {
      out.push(seg)
      used += w
      continue
    }
    const room = width - used
    if (room > 0) out.push({ text: clipCells(seg.text, room), tone: seg.tone })
    break
  }
  return out
}

export function lineText(line: Line): string {
  return line.map((seg) => seg.text).join("")
}

export function oneLine(value: string | null | undefined): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
}

/** 64 → "1:04", 3725 → "1:02:05". */
export function clock(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "–"
  const s = Math.floor(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, "0")
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`
}

/** "3m ago" style, for idle summaries. */
export function ago(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ""
  const s = Math.round(ms / 1000)
  if (s < 60) return "just now"
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h}h ago`
  return `${Math.round(h / 24)}d ago`
}

const seg = (text: string, tone: Tone = "base"): Seg => ({ text, tone })
const sep = (): Seg => seg(" · ", "faint")

/** Members of the running wave(s), one row per member (merged when several waves overlap). */
export function liveTracks(state: SwarmState): WaveMember[] {
  const byName = new Map<string, WaveMember>()
  for (const wave of state.waves ?? []) for (const member of wave.members ?? []) byName.set(member.name, member)
  return [...byName.values()]
}

export function isRunning(state: SwarmState | undefined): boolean {
  return !!state && ((state.waves?.length ?? 0) > 0 || state.members.some((m) => m.status === "working"))
}

function waveStart(state: SwarmState): number | undefined {
  const starts = (state.waves ?? []).map((w) => Date.parse(w.startedAt)).filter(Number.isFinite)
  return starts.length ? Math.min(...starts) : undefined
}

function activityOf(track: WaveMember): { text: string; tone: Tone } {
  if (track.state === "permission") return { text: `needs permission: ${track.permission ?? "?"}`, tone: "warning" }
  if (track.needs) return { text: `needs you: ${oneLine(track.needs)}`, tone: "warning" }
  if (track.state === "queued") return { text: "queued", tone: "faint" }
  if (track.state === "waiting") return { text: oneLine(track.activity) || "waiting on the board", tone: "info" }
  if (track.state === "stuck") return { text: `stuck · ${oneLine(track.activity) || "no activity"}`, tone: "warning" }
  return { text: oneLine(track.activity) || "working", tone: "muted" }
}

export type StripOptions = { width: number; now: number; frame: number; hint?: string }

/**
 * The live strip above the composer. Running: a header plus one line per working member.
 * Idle: one line. Returns [] when there is nothing worth showing.
 */
export function stripLines(state: SwarmState | undefined, opts: StripOptions): Line[] {
  if (!state || !state.found || state.members.length === 0) return []
  const width = Math.max(20, opts.width)
  const hint = opts.hint ?? "/hive"
  const lines: Line[] = []
  const tracks = liveTracks(state)
  const running = isRunning(state)

  if (running && tracks.length) {
    const done = tracks.filter((t) => t.state === "done").length
    const needs = tracks.filter((t) => t.state === "permission" || t.needs).length
    const stuck = tracks.filter((t) => t.state === "stuck").length
    const bad = tracks.filter((t) => t.state === "failed").length
    const start = waveStart(state)
    const head: Line = [seg(`${SPINNER[opts.frame % SPINNER.length]} `, "accent"), seg("⬢ swarm", "bold"), sep(), seg(`${done}/${tracks.length} done`, done === tracks.length ? "success" : "base")]
    if (needs) head.push(sep(), seg(`⚠ ${needs} need${needs === 1 ? "s" : ""} you`, "warning"))
    if (state.yolo) head.push(sep(), seg("⚡yolo", "warning"))
    if (stuck) head.push(sep(), seg(`${stuck} stuck`, "warning"))
    if (bad) head.push(sep(), seg(`${bad} failed`, "error"))
    head.push(sep(), seg(clock(start === undefined ? undefined : opts.now - start), "muted"))
    lines.push(withHint(head, hint, width))

    // Members still working (or waiting on someone) get a line each; finished ones live in the count.
    const shown = tracks.filter((t) => LIVE.has(t.state) || t.needs)
    const nameW = Math.min(12, Math.max(4, ...shown.map((t) => cells(t.name))))
    const showRole = width >= 58
    const max = 5
    for (const track of shown.slice(0, max)) {
      const glyph = GLYPH[track.state] ?? "◉"
      const tone = track.needs ? "warning" : (STATE_TONE[track.state] ?? "base")
      const act = activityOf(track)
      if (track.state === "permission" || track.needs) {
        // "⚠ pulse needs permission: shell getprop …" reads best as one sentence.
        lines.push(fit([seg("  "), seg(`${glyph} `, tone), seg(track.name, "bold"), seg(` ${act.text}`, "warning")], width))
        continue
      }
      const elapsed = track.startedAt ? clock(opts.now - Number(track.startedAt)) : clock(track.ms ?? undefined)
      const row: Line = [seg("  "), seg(`${glyph} `, tone), seg(padCells(track.name, nameW), "bold")]
      if (showRole) row.push(seg(` ${padCells(track.role, 8)}`, "faint"))
      row.push(seg(` ${elapsed.padStart(5)} `, "muted"), seg(` ${act.text}`, act.tone))
      lines.push(fit(row, width))
    }
    if (shown.length > max) lines.push(fit([seg(`  +${shown.length - max} more`, "faint"), seg(` · ${hint}`, "faint")], width))
    return lines
  }

  // Idle: one line.
  const counts = new Map<string, number>()
  for (const member of state.members) {
    const key = member.state ?? "idle"
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const line: Line = [seg("⬢ swarm", "bold"), sep(), seg(`${state.members.length} member${state.members.length === 1 ? "" : "s"}`, "muted")]
  const needs = (counts.get("needs-user") ?? 0) + (counts.get("permission") ?? 0)
  if (needs) line.push(sep(), seg(`⚠ ${needs} need${needs === 1 ? "s" : ""} you`, "warning"))
  if (state.yolo) line.push(sep(), seg("⚡yolo", "warning"))
  const tally: Line = []
  for (const key of ["done", "blocked", "failed", "unverified"]) {
    const n = counts.get(key)
    if (n) tally.push(seg(`${GLYPH[key]}${n} `, STATE_TONE[key]))
  }
  if (tally.length) {
    line.push(sep())
    tally[tally.length - 1] = { ...tally[tally.length - 1], text: tally[tally.length - 1].text.trimEnd() }
    line.push(...tally)
  }
  const last = state.lastWave
  if (last?.endedAt) line.push(sep(), seg(`last wave ${last.done}/${last.total ?? last.members.length} · ${ago(opts.now - Date.parse(last.endedAt))}`, "faint"))
  return [withHint(line, hint, width)]
}

/** Right-aligns a dim hint when there is room, otherwise just fits the line. */
function withHint(line: Line, hint: string, width: number): Line {
  const used = cells(lineText(line))
  const room = width - used
  if (hint && room >= cells(hint) + 3) return [...line, seg(" ".repeat(room - cells(hint))), seg(hint, "faint")]
  return fit(line, width)
}

/** Sidebar roster: two lines per member (glyph, name, role, unread / what it does or last result). */
export function sidebarLines(state: SwarmState | undefined, opts: { width: number; now: number; max?: number }): Line[] {
  if (!state || !state.found || state.members.length === 0) return []
  const width = Math.max(16, opts.width)
  const tracks = new Map(liveTracks(state).map((t) => [t.name, t]))
  const lines: Line[] = []
  const working = state.members.filter((m) => m.status === "working").length
  lines.push(fit([seg("⬢ Swarm", "bold"), seg(`  ${state.members.length} member${state.members.length === 1 ? "" : "s"}${working ? ` · ${working} working` : ""}`, "muted")], width))
  const order = ["permission", "needs-user", "stuck", "working", "waiting", "blocked", "failed", "unverified", "done", "idle"]
  const members = [...state.members].sort((a, b) => order.indexOf(a.state ?? "idle") - order.indexOf(b.state ?? "idle"))
  const nameW = Math.min(12, Math.max(4, ...members.map((m) => cells(m.name))))
  for (const member of members.slice(0, opts.max ?? 8)) {
    const st = member.state ?? "idle"
    const head: Line = [seg(`${GLYPH[st] ?? "·"} `, STATE_TONE[st] ?? "base"), seg(padCells(member.name, nameW), "bold"), seg(` ${member.role}`, "faint")]
    if (member.unread) head.push(seg(`  ✉${member.unread}`, "info"))
    lines.push(fit(head, width))
    const track = tracks.get(member.name)
    let detail: Seg
    if (st === "permission") detail = seg(`needs permission: ${member.permission?.text ?? member.permission?.action ?? "?"}`, "warning")
    else if (st === "needs-user") detail = seg(`needs you: ${oneLine(member.needs)}`, "warning")
    else if (member.status === "working") detail = seg(`${oneLine(member.activity?.text) || "working"}${track?.startedAt ? ` · ${clock(opts.now - Number(track.startedAt))}` : ""}`, st === "stuck" ? "warning" : "muted")
    else detail = seg(oneLine(member.result ?? member.summary) || "—", "faint")
    lines.push(fit([seg("  "), detail], width))
  }
  if (members.length > (opts.max ?? 8)) lines.push(fit([seg(`+${members.length - (opts.max ?? 8)} more · /hive`, "faint")], width))
  return lines
}

/** Splits text into segments with @mentions highlighted. */
export function mentionSegs(text: string, tone: Tone = "base"): Line {
  const out: Line = []
  const re = /(^|[^\w@.-])(@[\w-]+)/g
  let last = 0
  for (const match of text.matchAll(re)) {
    const at = (match.index ?? 0) + match[1].length
    if (at > last) out.push(seg(text.slice(last, at), tone))
    out.push(seg(match[2], "mention"))
    last = at + match[2].length
  }
  if (last < text.length) out.push(seg(text.slice(last), tone))
  return out
}

function timeOf(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? "" : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
}

/** Wraps a line of segments into rows of `width` cells (used for long board posts and the mission). */
export function wrap(line: Line, width: number, indent = 0, maxRows = 3): Line[] {
  const rows: Line[] = []
  let row: Line = []
  let used = 0
  const push = () => {
    rows.push(row)
    row = indent ? [seg(" ".repeat(indent))] : []
    used = indent
  }
  for (const s of line) {
    for (const word of s.text.split(/(\s+)/)) {
      if (!word) continue
      let w = cells(word)
      if (used + w > width && used > indent) {
        if (/^\s+$/.test(word)) continue
        push()
      }
      let text = word
      while (w > width - used && width - used > 0) {
        const head = clipCells(text, width - used).replace(/…$/, "")
        if (!head) break
        row.push(seg(head, s.tone))
        text = text.slice(head.length)
        w = cells(text)
        push()
      }
      if (text) {
        row.push(seg(text, s.tone))
        used += cells(text)
      }
    }
  }
  if (row.length) rows.push(row)
  if (rows.length > maxRows) {
    const kept = rows.slice(0, maxRows)
    const lastRow = kept[maxRows - 1]
    kept[maxRows - 1] = fit([...lastRow, seg(" …", "faint")], width)
    return kept.map((r) => fit(r, width))
  }
  return rows.map((r) => fit(r, width))
}

/** The full hive panel: mission, members table, what needs attention, recent board posts. */
export function panelLines(state: SwarmState | undefined, opts: { width: number; now: number; frame: number; boardRows?: number }): Line[] {
  const width = Math.max(30, opts.width)
  if (!state || !state.found) {
    return [
      [seg("⬢ Hive", "bold")],
      [],
      ...wrap([seg("No swarm in this session yet. Switch to the Swarm agent and give it a goal; its members, their live progress and the board show up here.", "muted")], width, 0, 6),
    ]
  }
  const lines: Line[] = []
  const running = isRunning(state)
  const start = waveStart(state)
  const tracks = liveTracks(state)
  const head: Line = [seg(running ? `${SPINNER[opts.frame % SPINNER.length]} ` : "⬢ ", "accent"), seg("HIVE", "bold"), sep(), seg(state.title ?? "swarm", "muted"), sep(), seg(`${state.members.length} member${state.members.length === 1 ? "" : "s"}`, "muted")]
  if (running && start !== undefined) head.push(sep(), seg(`wave ${tracks.filter((t) => t.state === "done").length}/${tracks.length} · ${clock(opts.now - start)}`, "accent"))
  lines.push(fit(head, width))
  if (state.goal) lines.push(...wrap([seg("Mission ", "accent"), seg(oneLine(state.goal))], width, 8, 3))
  lines.push([])

  // Members table.
  lines.push(fit([seg("── Members ", "faint"), seg("─".repeat(Math.max(0, width - 11)), "faint")], width))
  const nameW = Math.min(14, Math.max(4, ...state.members.map((m) => cells(m.name))))
  const wide = width >= 72
  const header: Line = [seg("   "), seg(padCells("name", nameW), "faint")]
  if (wide) header.push(seg(` ${padCells("role", 8)} ${"runs".padStart(4)}`, "faint"))
  header.push(seg(` ${"time".padStart(5)}  ✉  now / last result`, "faint"))
  lines.push(fit(header, width))
  const trackOf = new Map(tracks.map((t) => [t.name, t]))
  for (const member of state.members) {
    const st = member.state ?? "idle"
    const track = trackOf.get(member.name)
    const elapsed = member.status === "working" && track?.startedAt ? clock(opts.now - Number(track.startedAt)) : clock(member.ms ?? undefined)
    const row: Line = [seg(` ${GLYPH[st] ?? "·"} `, STATE_TONE[st] ?? "base"), seg(padCells(member.name, nameW), "bold")]
    if (wide) row.push(seg(` ${padCells(member.role, 8)} ${String(member.runs ?? 0).padStart(4)}`, "muted"))
    row.push(seg(` ${elapsed.padStart(5)}`, "muted"), seg(` ${member.unread ? String(member.unread).padStart(2) : " ·"}  `, member.unread ? "info" : "faint"))
    if (st === "permission") row.push(seg(`needs permission: ${member.permission?.text ?? "?"}`, "warning"))
    else if (st === "needs-user") row.push(seg(`needs you: ${oneLine(member.needs)}`, "warning"))
    else if (member.status === "working") row.push(seg(oneLine(member.activity?.text) || "working", st === "stuck" ? "warning" : "base"))
    else row.push(seg(oneLine(member.result ?? member.summary) || "—", st === "failed" ? "error" : st === "blocked" ? "warning" : "muted"))
    lines.push(fit(row, width))
  }

  // Attention.
  const attention = state.attention ?? []
  if (attention.length) {
    lines.push([])
    lines.push(fit([seg("── Needs attention ", "warning"), seg("─".repeat(Math.max(0, width - 19)), "faint")], width))
    for (const item of attention) {
      const glyph = item.kind === "error" || item.kind === "quota" ? "✕" : item.kind === "blocked" ? "◐" : item.kind === "unverified" ? "?" : "⚠"
      const tone: Tone = item.kind === "error" || item.kind === "quota" ? "error" : item.kind === "unverified" ? "muted" : "warning"
      const action = item.kind === "permission" || item.kind === "needs-user" ? "  [o] open" : ""
      lines.push(...wrap([seg(`${glyph} `, tone), seg(`${item.member} `, "bold"), seg(item.kind === "permission" || item.kind === "needs-user" ? "" : `${item.kind}: `, tone), seg(oneLine(item.text)), seg(action, "accent")], width, 2, 2))
    }
  }

  // Board.
  const board = (state.board ?? []).slice(-(opts.boardRows ?? 30))
  lines.push([])
  lines.push(fit([seg(`── Board · last ${board.length} `, "faint"), seg("─".repeat(Math.max(0, width - 18 - String(board.length).length)), "faint")], width))
  if (!board.length) lines.push([seg("  (no posts yet)", "faint")])
  for (const row of board) {
    const to = row.to ? ` → ${row.to === "@all" ? "@all" : row.to === "lead" ? "lead" : `@${row.to}`}` : ""
    const tone: Tone = /^(failed|error)/i.test(row.text) ? "error" : /^blocked/i.test(row.text) ? "warning" : "base"
    const metaSegs: Line = [seg(`#${row.seq} `, "faint"), seg(`${timeOf(row.time)} `, "faint"), seg(row.agent, row.agent === "lead" ? "accent" : "bold"), ...mentionSegs(to, "muted"), seg("  ")]
    lines.push(...wrap([...metaSegs, ...mentionSegs(oneLine(row.text), tone)], width, 4, width >= 72 ? 2 : 3))
  }
  return lines
}

/** Toast-worthy changes between two states of one swarm. */
export type SwarmNotice = { key: string; variant: "info" | "success" | "warning" | "error"; title: string; message: string; sound: "done" | "error" | "permission" | "default" }

export function diffNotices(prev: SwarmState | undefined, next: SwarmState | undefined): SwarmNotice[] {
  if (!prev || !next || !prev.found || !next.found) return []
  const out: SwarmNotice[] = []
  const before = new Map(prev.members.map((m) => [m.name, m]))
  for (const member of next.members) {
    const old = before.get(member.name)
    const st = member.state ?? "idle"
    const was = old?.state ?? "idle"
    if (st === "permission" && was !== "permission") {
      out.push({
        key: `perm:${member.name}:${member.permission?.text ?? ""}`,
        variant: "warning",
        title: `⚠ ${member.name} needs permission`,
        message: `${member.permission?.text ?? "a tool"} — answer it in ${member.name}'s session (/hive → o)`,
        sound: "permission",
      })
    }
    if (st === "stuck" && was !== "stuck") {
      out.push({ key: `stuck:${member.name}:${member.startedAt}`, variant: "warning", title: `⚠ ${member.name} looks stuck`, message: oneLine(member.activity?.text) || "no progress for a while", sound: "default" })
    }
    const finished = member.finishedAt && member.finishedAt !== old?.finishedAt && member.status !== "working"
    if (!finished) continue
    const text = oneLine(member.result ?? member.summary)
    if (st === "needs-user") out.push({ key: `fin:${member.name}:${member.finishedAt}`, variant: "warning", title: `⚠ ${member.name} needs you`, message: oneLine(member.needs) || text, sound: "permission" })
    else if (st === "done") out.push({ key: `fin:${member.name}:${member.finishedAt}`, variant: "success", title: `✓ ${member.name} done`, message: text || "finished", sound: "done" })
    else if (st === "blocked") out.push({ key: `fin:${member.name}:${member.finishedAt}`, variant: "warning", title: `◐ ${member.name} blocked`, message: text || "blocked", sound: "error" })
    else if (st === "failed") out.push({ key: `fin:${member.name}:${member.finishedAt}`, variant: "error", title: `✕ ${member.name} failed`, message: text || "failed", sound: "error" })
  }
  const was = new Set((prev.waves ?? []).map((w) => w.id))
  const now = new Set((next.waves ?? []).map((w) => w.id))
  for (const id of was) {
    if (now.has(id)) continue
    const last = next.lastWave && next.lastWave.id === id ? next.lastWave : undefined
    const total = last?.total ?? last?.members.length ?? 0
    const done = last?.done ?? 0
    out.push({
      key: `wave:${id}`,
      variant: total && done === total ? "success" : "warning",
      title: total && done === total ? "⬢ swarm wave done ✓" : "⬢ swarm wave finished",
      message: last ? `${done}/${total} done${last.open ? ` · ${last.open} open` : ""} · ${oneLine(last.goal).slice(0, 80)}` : "wave finished",
      sound: total && done === total ? "done" : "error",
    })
  }
  return out
}
