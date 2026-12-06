/** @jsxImportSource @opentui/solid */
/**
 * Swarm — TUI part.
 *
 * Draws the swarm inside OpenCode's terminal UI:
 *   - a live strip above the composer (session.composer.top) while the session has a swarm,
 *   - a roster in the sidebar (sidebar.content),
 *   - the full hive as a session panel ("swarm.hive", /hive, <leader>h, command palette),
 *   - toasts and, when the terminal is in the background, system notifications.
 *
 * Data: the server part's RPC (rpc.ts → "swarm.state", pushed "rpc.swarm.changed" events),
 * falling back to the local state server it starts on the first wave (.swarm/<session>/ui.port).
 *
 * This file deliberately contains no JSX syntax and imports Solid and the JSX runtime through
 * OpenTUI's virtual runtime-module ids. An npm/git installed plugin lives under node_modules,
 * where OpenCode skips its Solid transform and plain imports resolve to a second copy of
 * solid-js: the first frame draws but signal updates never repaint (anomalyco/opencode#39986,
 * #62666). The virtual ids always land on the host's own instances, so the strip stays live
 * however the plugin is installed. Explicit jsx() calls with getters are exactly what the Solid
 * compiler would emit.
 */
import type { Plugin } from "@opencode/plugin/tui"
import type { Context, PanelInput } from "@opencode/plugin/tui/context"
import type { RGBA } from "@opentui/core"
import { createSignal, createMemo, createEffect, onCleanup, Index, Show, untrack } from "opentui:runtime-module:solid-js"
import { jsx } from "opentui:runtime-module:%40opentui%2Fsolid%2Fjsx-runtime"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { SwarmRpc } from "./rpc.ts"
import {
  diffNotices,
  isRunning,
  panelLines,
  sidebarLines,
  stripLines,
  type Line,
  type SwarmNotice,
  type SwarmState,
  type Tone,
} from "./tui-view.ts"

type Accessor<T> = () => T
const h = (type: any, props: Record<string, any> = {}) => jsx(type, props)

const PANEL = "swarm.hive"

/** Same mapping as the server's .swarm/<key>/ directory names. */
export function safeKey(id: string): string {
  return String(id || "default").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 96) || "default"
}

type Fetched = SwarmState | { found: false }

type Entry = {
  sessionID: string
  state: Accessor<SwarmState | undefined>
  set: (value: SwarmState | undefined) => void
  refs: number
  timer?: ReturnType<typeof setTimeout>
  inflight?: Promise<void>
  again?: boolean
  dropTimer?: ReturnType<typeof setTimeout>
}

export type HubOptions = {
  /** Fetches the swarm state for a session (RPC, then local server fallback). */
  fetch: (sessionID: string) => Promise<Fetched>
  onNotice?: (sessionID: string, notice: SwarmNotice) => void
  /** Poll intervals (ms): running, idle swarm, no swarm. */
  intervals?: { running: number; idle: number; none: number }
}

/**
 * One poller per watched session, shared by the strip, the sidebar and the panel. Polls every
 * second while a wave runs, slower when idle, and refetches immediately when the server pushes
 * a change. Entries outlive their last viewer while a wave runs so toasts keep coming.
 */
export function createHub(options: HubOptions) {
  const entries = new Map<string, Entry>()
  const seen = new Set<string>()
  const intervals = options.intervals ?? { running: 3000, idle: 10000, none: 20000 }
  const [tick, setTick] = createSignal({ now: Date.now(), frame: 0 })
  let ticker: ReturnType<typeof setInterval> | undefined
  let tickerFast = false
  let disposed = false

  function updateTicker() {
    if (disposed) return
    const fast = [...entries.values()].some((entry) => isRunning(entry.state()))
    if (ticker && fast === tickerFast) return
    if (ticker) clearInterval(ticker)
    tickerFast = fast
    ticker = setInterval(() => setTick((t) => ({ now: Date.now(), frame: t.frame + 1 })), fast ? 1000 : 5000)
    ;(ticker as any).unref?.()
  }

  function schedule(entry: Entry, ms: number) {
    if (disposed) return
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => void refresh(entry), ms)
    ;(entry.timer as any).unref?.()
  }

  async function refresh(entry: Entry): Promise<void> {
    if (entry.inflight) {
      entry.again = true
      return entry.inflight
    }
    entry.inflight = (async () => {
      do {
        entry.again = false
        let next: SwarmState | undefined
        try {
          const result = await options.fetch(entry.sessionID)
          next = result && result.found ? (result as SwarmState) : undefined
        } catch {
          next = undefined
        }
        const prev = untrack(entry.state)
        if (next || prev) {
          for (const notice of diffNotices(prev, next)) {
            if (seen.has(notice.key)) continue
            seen.add(notice.key)
            options.onNotice?.(entry.sessionID, notice)
          }
        }
        entry.set(next)
      } while (entry.again)
    })().finally(() => {
      entry.inflight = undefined
      const state = untrack(entry.state)
      schedule(entry, isRunning(state) ? intervals.running : state ? intervals.idle : intervals.none)
      updateTicker()
      maybeDrop(entry)
    })
    return entry.inflight
  }

  function maybeDrop(entry: Entry) {
    if (entry.refs > 0 || entry.dropTimer) return
    entry.dropTimer = setTimeout(() => {
      entry.dropTimer = undefined
      if (entry.refs > 0) return
      if (isRunning(untrack(entry.state))) return maybeDrop(entry)
      if (entry.timer) clearTimeout(entry.timer)
      entries.delete(entry.sessionID)
      updateTicker()
    }, 60_000)
    ;(entry.dropTimer as any).unref?.()
  }

  function entryFor(sessionID: string): Entry {
    let entry = entries.get(sessionID)
    if (!entry) {
      const [state, set] = createSignal<SwarmState | undefined>(undefined, { equals: false })
      entry = { sessionID, state, set: (value) => set(() => value), refs: 0 }
      entries.set(sessionID, entry)
      void refresh(entry)
      updateTicker()
    }
    return entry
  }

  return {
    tick,
    /** Reactive state of a session's swarm (undefined: none, or not loaded yet). */
    state(sessionID: string): SwarmState | undefined {
      return entryFor(sessionID).state()
    },
    watch(sessionID: string): () => void {
      const entry = entryFor(sessionID)
      entry.refs += 1
      if (entry.dropTimer) {
        clearTimeout(entry.dropTimer)
        entry.dropTimer = undefined
      }
      let released = false
      return () => {
        if (released) return
        released = true
        entry.refs -= 1
        maybeDrop(entry)
      }
    },
    /** Refetch now (debounced): a pushed change, a tool progress event, a permission prompt. */
    kick(match: (entry: { sessionID: string; state: SwarmState | undefined }) => boolean) {
      for (const entry of entries.values()) {
        if (match({ sessionID: entry.sessionID, state: untrack(entry.state) })) schedule(entry, 60)
      }
    },
    sessions(): Array<{ sessionID: string; state: SwarmState | undefined }> {
      return [...entries.values()].map((entry) => ({ sessionID: entry.sessionID, state: untrack(entry.state) }))
    },
    refresh(sessionID: string) {
      return refresh(entryFor(sessionID))
    },
    dispose() {
      disposed = true
      if (ticker) clearInterval(ticker)
      for (const entry of entries.values()) {
        if (entry.timer) clearTimeout(entry.timer)
        if (entry.dropTimer) clearTimeout(entry.dropTimer)
      }
      entries.clear()
    },
  }
}

export type Hub = ReturnType<typeof createHub>

// ---------------------------------------------------------------------------
// Rendering (OpenTUI elements through the host's JSX runtime)
// ---------------------------------------------------------------------------

export function palette(theme: Context["theme"]): Record<Tone, RGBA> {
  const t: any = theme
  const fb = (kind: string, fallback: RGBA) => t?.text?.feedback?.[kind]?.base ?? fallback
  const base: RGBA = t?.text?.base
  const accent: RGBA = t?.hue?.accent?.[400] ?? t?.text?.action?.primary?.base ?? base
  return {
    base,
    bold: base,
    muted: t?.text?.muted ?? base,
    faint: t?.text?.faint ?? t?.text?.muted ?? base,
    accent,
    success: fb("success", base),
    error: fb("error", base),
    warning: fb("warning", base),
    info: fb("info", accent),
    mention: fb("info", accent),
  }
}

function renderLine(line: Accessor<Line>, colors: Accessor<Record<Tone, RGBA>>) {
  return h("text", {
    wrapMode: "none",
    get children() {
      const segs = line()
      if (!segs.length) return " "
      return segs.map((seg) => h(seg.tone === "bold" ? "b" : "span", { fg: colors()[seg.tone], children: seg.text }))
    },
  })
}

function Lines(props: { lines: Line[]; colors: Record<Tone, RGBA>; paddingLeft?: number; paddingRight?: number }) {
  return h("box", {
    flexDirection: "column",
    flexShrink: 0,
    get paddingLeft() {
      return props.paddingLeft ?? 0
    },
    get paddingRight() {
      return props.paddingRight ?? 0
    },
    get children() {
      return h(Index, {
        get each() {
          return props.lines
        },
        children: (line: Accessor<Line>) => renderLine(line, () => props.colors),
      })
    },
  })
}

type ViewDeps = { hub: Hub; colors: Accessor<Record<Tone, RGBA>>; width: Accessor<number>; height: Accessor<number> }

function useWatch(hub: Hub, sessionID: Accessor<string | undefined>) {
  createEffect(() => {
    const id = sessionID()
    if (!id) return
    const release = hub.watch(id)
    onCleanup(release)
  })
}

/** The live strip above the composer. Renders nothing when the session has no swarm. */
export function Strip(props: { sessionID: string; deps: ViewDeps }) {
  const { hub } = props.deps
  useWatch(hub, () => props.sessionID)
  const lines = createMemo(() => {
    const t = hub.tick()
    return stripLines(hub.state(props.sessionID), { width: props.deps.width() - 2, now: t.now, frame: t.frame })
  })
  return h(Show, {
    get when() {
      return lines().length > 0
    },
    get children() {
      return h(Lines, {
        get lines() {
          return lines()
        },
        get colors() {
          return props.deps.colors()
        },
        paddingLeft: 1,
        paddingRight: 1,
      })
    },
  })
}

/** Sidebar roster. */
export function Sidebar(props: { sessionID: string; deps: ViewDeps; width?: number }) {
  const { hub } = props.deps
  useWatch(hub, () => props.sessionID)
  const lines = createMemo(() => sidebarLines(hub.state(props.sessionID), { width: props.width ?? 38, now: hub.tick().now }))
  return h(Show, {
    get when() {
      return lines().length > 0
    },
    get children() {
      return h(Lines, {
        get lines() {
          return lines()
        },
        get colors() {
          return props.deps.colors()
        },
      })
    },
  })
}

/** The full hive panel with its own keys: j/k scroll, f full screen, o open a member session, esc close. */
export function HivePanel(props: { panel: PanelInput; deps: ViewDeps; context?: Context; onOpenSession?: (sessionID: string) => void }) {
  const { hub } = props.deps
  useWatch(hub, () => props.panel.sessionID)
  const [offset, setOffset] = createSignal(0)
  const all = createMemo(() => {
    const t = hub.tick()
    return panelLines(hub.state(props.panel.sessionID), { width: Math.max(30, props.panel.width - 2), now: t.now, frame: t.frame })
  })
  const rows = () => Math.max(5, props.deps.height() - 3)
  const maxOffset = () => Math.max(0, all().length - rows())
  const visible = createMemo(() => {
    const start = Math.min(offset(), maxOffset())
    const slice = all().slice(start, start + rows())
    const more = all().length - (start + slice.length)
    const footer: Line = [
      { text: "j/k scroll · f full · o answer · esc", tone: "faint" },
      ...(more > 0 ? [{ text: `  ↓ ${more} more`, tone: "faint" as Tone }] : start > 0 ? [{ text: "  (top: k)", tone: "faint" as Tone }] : []),
    ]
    return [...slice, footer]
  })
  const scroll = (delta: number) => setOffset((o) => Math.max(0, Math.min(maxOffset(), o + delta)))
  const openNeedy = () => {
    const state = hub.state(props.panel.sessionID)
    const member = state?.members.find((m) => m.state === "permission" && m.sessionID) ?? state?.members.find((m) => m.state === "needs-user" && m.sessionID)
    if (member?.sessionID) props.onOpenSession?.(member.sessionID)
  }
  props.context?.keymap.layer(() => ({
    commands: [
      { title: "Scroll down", bind: "j,down", run: () => scroll(1) },
      { title: "Scroll up", bind: "k,up", run: () => scroll(-1) },
      { title: "Page down", bind: "pagedown,space", run: () => scroll(rows() - 2) },
      { title: "Page up", bind: "pageup", run: () => scroll(-(rows() - 2)) },
      { title: "Toggle full screen", bind: "f", run: () => props.panel.toggleFullscreen() },
      { title: "Open the session that needs you", bind: "o", run: () => openNeedy() },
      { title: "Close the hive", bind: "escape", run: () => props.panel.close() },
    ],
  }))
  return h(Lines, {
    get lines() {
      return visible()
    },
    get colors() {
      return props.deps.colors()
    },
    paddingLeft: 1,
    paddingRight: 1,
  })
}

// ---------------------------------------------------------------------------
// Data source
// ---------------------------------------------------------------------------

export function makeFetcher(context: Context) {
  let rpcDownUntil = 0
  const directory = () => context.location?.directory ?? context.data.location.default()?.directory
  return async function fetchState(sessionID: string): Promise<Fetched> {
    if (Date.now() >= rpcDownUntil) {
      try {
        const location = context.location ?? context.data.location.default()
        // Read context.client at call time: it changes after the server restarts.
        const result: any = await (context.client as any).rpc(SwarmRpc).state({ sessionID }, location ? { location } : undefined)
        if (result && typeof result === "object") return result
      } catch (error: any) {
        // No RPC on this server (older plugin/host, or not registered yet): try the local server
        // and check the RPC again in a minute.
        rpcDownUntil = Date.now() + 60_000
        void error
      }
    }
    const dir = directory()
    if (!dir) return { found: false }
    try {
      const port = Number((await readFile(join(dir, ".swarm", safeKey(sessionID), "ui.port"), "utf8")).trim())
      if (!port) return { found: false }
      const response = await fetch(`http://127.0.0.1:${port}/api/state`, { signal: AbortSignal.timeout(1500) })
      if (!response.ok) return { found: false }
      return { ...(await response.json()), found: true }
    } catch {
      return { found: false }
    }
  }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

const plugin = {
  id: "swarm.tui",
  setup(context: Context) {
    const options = context.options ?? {}
    const hiveKey: string | false = options.hiveKey === false ? false : typeof options.hiveKey === "string" ? options.hiveKey : "<leader>h"
    const toasts = options.toasts !== false

    const [width, setWidth] = createSignal<number>(Number((context.renderer as any)?.width) || 80)
    const [height, setHeight] = createSignal<number>(Number((context.renderer as any)?.height) || 24)
    const onResize = (w: number, hgt: number) => {
      setWidth(w)
      setHeight(hgt)
    }
    ;(context.renderer as any)?.on?.("resize", onResize)

    const [colors, setColors] = createSignal(palette(context.theme))
    // The theme object is resolved by the host; re-read it when the mode flips.
    let lastMode = context.themeMode
    const themeCheck = setInterval(() => {
      if (context.themeMode !== lastMode) {
        lastMode = context.themeMode
        setColors(palette(context.theme))
      }
    }, 2000)
    ;(themeCheck as any).unref?.()

    const hub = createHub({
      fetch: makeFetcher(context),
      onNotice: (sessionID, notice) => {
        if (!toasts) return
        context.ui.toast.show({ title: notice.title, message: notice.message, variant: notice.variant, duration: notice.variant === "warning" || notice.variant === "error" ? 8000 : 4000, sessionID })
        void context.attention
          .notify({ title: notice.title, message: notice.message, notification: { when: "blurred" }, sound: { name: notice.sound, when: "blurred" } })
          .catch(() => {})
      },
    })
    const deps: ViewDeps = { hub, colors, width, height }

    const openSession = (sessionID: string) => {
      context.ui.router.navigate({ type: "session", sessionID })
    }

    const cleanups: Array<() => void> = []
    cleanups.push(
      context.ui.slot({
        append: "session.composer.top",
        render: (input) =>
          h(Strip, {
            get sessionID() {
              return input.sessionID
            },
            deps,
          }),
      }),
    )
    cleanups.push(
      context.ui.slot({
        append: "sidebar.content",
        render: (input) =>
          h(Sidebar, {
            get sessionID() {
              return input.sessionID
            },
            deps,
          }),
      }),
    )
    cleanups.push(
      context.ui.slot({
        append: "session.panel",
        render: (panel) =>
          h(Show, {
            get when() {
              return panel.name === PANEL
            },
            get children() {
              return h(HivePanel, { panel, deps, context, onOpenSession: openSession })
            },
          }),
      }),
    )

    const currentSession = () => {
      const route = context.ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "swarm.hive",
          title: "Swarm: open the hive",
          description: "Members, live progress, what needs you and the board",
          group: "Swarm",
          palette: true,
          slash: { name: "hive" },
          ...(hiveKey ? { bind: hiveKey } : {}),
          run: () => {
            if (context.ui.panel.current()?.name === PANEL) return context.ui.panel.close()
            if (!context.ui.panel.open(PANEL)) context.ui.toast.show({ message: "Open a session to see its hive.", variant: "info" })
          },
        },
        {
          id: "swarm.answer",
          title: "Swarm: open the member that needs you",
          description: "Jump to the member session with a pending permission prompt",
          group: "Swarm",
          palette: true,
          run: () => {
            const id = currentSession()
            const state = id ? hub.state(id) : undefined
            const member = state?.members.find((m) => (m.state === "permission" || m.state === "needs-user") && m.sessionID)
            if (member?.sessionID) openSession(member.sessionID)
            else context.ui.toast.show({ message: "No swarm member is waiting on you.", variant: "info" })
          },
        },
      ],
    }))

    // Push: the server says a swarm changed; a lead's tool reports progress; a member asks.
    const kickSwarm = (key: string) => hub.kick(({ sessionID, state }) => (state?.lead ?? safeKey(sessionID)) === key)
    cleanups.push(context.data.on("rpc.swarm.changed" as any, (event: any) => kickSwarm(String(event?.data?.session ?? ""))))
    cleanups.push(
      context.data.on("session.tool.progress", (event) => {
        const meta: any = event.data?.metadata
        if (meta && typeof meta.swarm === "string") kickSwarm(meta.swarm)
      }),
    )
    cleanups.push(
      context.data.on("permission.asked", (event) => {
        const asked = event.data?.sessionID
        hub.kick(({ state }) => !!state?.members.some((m) => m.sessionID === asked))
      }),
    )

    return () => {
      for (const cleanup of cleanups) {
        try {
          cleanup()
        } catch {}
      }
      clearInterval(themeCheck)
      ;(context.renderer as any)?.off?.("resize", onResize)
      hub.dispose()
    }
  },
} satisfies Plugin.Definition

export default plugin
