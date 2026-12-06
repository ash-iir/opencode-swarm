// A small in-memory stand-in for the OpenCode V2 plugin context, enough to
// drive the swarm plugin end to end without a running OpenCode.
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

export async function tempDir() {
  return mkdtemp(join(tmpdir(), "swarm-test-"))
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Async queue usable as ctx.event.subscribe() result. */
function eventBus() {
  const subscribers = new Set()
  return {
    emit(event) {
      for (const sub of subscribers) sub.push(event)
    },
    subscribe(options = {}) {
      const queue = []
      let wake
      const sub = {
        push(event) {
          if (options.types && !options.types.includes(event.type)) return
          queue.push(event)
          wake?.()
        },
      }
      subscribers.add(sub)
      const signal = options.signal
      return {
        async *[Symbol.asyncIterator]() {
          try {
            while (!signal?.aborted) {
              if (queue.length) {
                yield queue.shift()
                continue
              }
              await new Promise((resolve) => {
                wake = resolve
                signal?.addEventListener("abort", resolve, { once: true })
              })
              wake = undefined
            }
          } finally {
            subscribers.delete(sub)
          }
        },
      }
    },
  }
}

/**
 * behaviour(sessionID, text, session) -> {
 *   reply?: string        final assistant text (default: a report ending in "RESULT: DONE — …")
 *   delay?: number        turn duration in ms (default 30)
 *   hang?: boolean        never finishes (until interrupted)
 *   fail?: string         the turn fails with this error
 *   quiet?: boolean       emit no live tool event
 *   during?: ({ sessionID, agent }) => Promise<void>
 *                         runs mid-turn, after the tool event: lets a test act as the member
 *                         (call swarm_post / swarm_ask / swarm_wait with its context)
 * }
 */
export function makeContext(directory, { options = {}, behaviour } = {}) {
  const agents = new Map()
  const tools = new Map()
  const commands = new Map()
  const sessions = new Map()
  const log = { prompts: [], removed: [], interrupted: [], created: [], overlap: 0, pushes: [] }
  const bus = eventBus()
  let seq = 0
  const busy = new Set()

  const rpc = { definitions: [], handlers: new Map(), emitted: [] }
  const hooks = []
  const permissionHooks = []
  const replies = []
  const ctx = {
    options,
    rpc: {
      async register(definition, handlers) {
        rpc.definitions.push(definition)
        rpc.handlers.set(definition.id, handlers)
        return {
          events: {
            async emit(name, data) {
              rpc.emitted.push({ type: `rpc.${definition.id}.${name}`, data })
            },
          },
          async dispose() {
            rpc.handlers.delete(definition.id)
          },
        }
      },
    },
    location: { directory },
    agent: {
      async transform(fn) {
        const touched = []
        fn({
          update(id, edit) {
            const agent = agents.get(id) ?? { id }
            edit(agent)
            agents.set(id, agent)
            touched.push(id)
          },
        })
        return {
          async dispose() {
            for (const id of touched) if (id !== "swarm") agents.delete(id)
          },
        }
      },
    },
    tool: {
      async transform(fn) {
        fn({ add: (tool) => tools.set(tool.name, tool) })
        return { async dispose() {} }
      },
      async hook(name, callback) {
        const entry = { name, callback }
        hooks.push(entry)
        return {
          async dispose() {
            hooks.splice(hooks.indexOf(entry), 1)
          },
        }
      },
    },
    command: {
      async transform(fn) {
        fn({ add: (command) => commands.set(command.name, command) })
        return { async dispose() {} }
      },
    },
    event: { subscribe: (opts) => bus.subscribe(opts) },
    permission: {
      async hook(name, callback) {
        const entry = { name, callback }
        permissionHooks.push(entry)
        return {
          async dispose() {
            permissionHooks.splice(permissionHooks.indexOf(entry), 1)
          },
        }
      },
      async reply(input) {
        replies.push(input)
      },
    },
    experimental: {
      push: {
        async send(notification) {
          log.pushes.push(notification)
        },
        async clear() {},
        hook: async () => ({ async dispose() {} }),
      },
    },
    session: {
      async create(input) {
        const id = `ses_${++seq}`
        sessions.set(id, { id, ...input, created: Date.now(), messages: [], pending: undefined })
        log.created.push(id)
        return { id }
      },
      async get({ sessionID }) {
        const s = sessions.get(sessionID)
        if (!s) throw new Error("session not found")
        return {
          id: s.id,
          parentID: s.parentID,
          title: s.title ?? s.id,
          agent: s.agent,
          model: s.model,
          location: s.location ?? { directory },
          time: { created: s.created ?? 0, updated: s.updated ?? s.created ?? 0 },
          archived: !!s.archived,
        }
      },
      async remove({ sessionID }) {
        sessions.delete(sessionID)
        log.removed.push(sessionID)
      },
      async interrupt({ sessionID }) {
        log.interrupted.push(sessionID)
        const s = sessions.get(sessionID)
        s?.cancel?.()
      },
      async prompt({ sessionID, text }) {
        const s = sessions.get(sessionID)
        if (!s) throw new Error(`session ${sessionID} not found`)
        if (busy.has(sessionID)) log.overlap += 1
        busy.add(sessionID)
        log.prompts.push({ sessionID, agent: s.agent, text })
        s.messages.push({ type: "user", content: [{ type: "text", text }] })
        const plan = (behaviour && behaviour(sessionID, text, s)) || {}
        s.pending = new Promise((resolve, reject) => {
          let cancelled = false
          s.cancel = () => {
            cancelled = true
            busy.delete(sessionID)
            reject(new Error("interrupted"))
          }
          if (plan.hang) return
          const half = (plan.delay ?? 30) / 2
          setTimeout(async () => {
            // Simulate live tool activity.
            if (!plan.quiet) bus.emit({ type: "session.tool.input.started", data: { sessionID, id: "t1", name: "read" } })
            if (plan.during) {
              try {
                await plan.during({ sessionID, agent: s.agent })
              } catch (error) {
                log.duringErrors = [...(log.duringErrors ?? []), String(error?.stack ?? error)]
              }
            }
            setTimeout(() => {
              if (cancelled) return
              busy.delete(sessionID)
              if (plan.fail) return reject(new Error(plan.fail))
              const prior = s.messages.filter((m) => m.type === "assistant").length
              s.messages.push({
                type: "assistant",
                tokens: { input: 100, output: 10 + prior },
                content: [{ type: "text", text: plan.reply ?? `report from ${s.agent}\n\nRESULT: DONE — report from ${s.agent}` }],
              })
              resolve()
            }, half)
          }, half)
        })
        s.pending.catch(() => {})
      },
      async wait({ sessionID }) {
        const s = sessions.get(sessionID)
        if (!s) throw new Error("session not found")
        await s.pending
      },
      async context({ sessionID }) {
        return sessions.get(sessionID)?.messages ?? []
      },
      async list(input = {}) {
        let data = [...sessions.values()].map((s) => ({
          id: s.id,
          title: s.title ?? s.id,
          parentID: s.parentID,
          location: s.location ?? { directory },
          model: s.model,
          agent: s.agent,
          time: { created: s.created ?? 0, updated: s.updated ?? s.created ?? 0 },
          archived: !!s.archived,
        }))
        if (input.directory) data = data.filter((s) => s.location.directory === input.directory)
        if (input.search) data = data.filter((s) => s.title.toLowerCase().includes(String(input.search).toLowerCase()))
        data.sort((a, b) => b.time.updated - a.time.updated)
        return { data: data.slice(0, input.limit ?? 100), cursor: {} }
      },
      async update({ sessionID, ...rest }) {
        const s = sessions.get(sessionID)
        if (!s) throw new Error("session not found")
        Object.assign(s, rest)
        log.updated = [...(log.updated ?? []), { sessionID, ...rest }]
      },
      async switchModel({ sessionID, model }) {
        const s = sessions.get(sessionID)
        if (s) s.model = model
        log.switched = [...(log.switched ?? []), { sessionID, model }]
      },
      async active() {
        return Object.fromEntries([...busy].map((id) => [id, { type: "running" }]))
      },
    },
    model: {
      async list() {
        return {
          location: { directory },
          data: [
            { id: "claude-sonnet-5", providerID: "anthropic", name: "Claude Sonnet 5" },
            { id: "gpt-6", providerID: "openai", name: "GPT-6" },
            { id: "deepseek-v4.1-flash", providerID: "deepseek", name: "DeepSeek V4.1 Flash" },
          ],
        }
      },
      async default() {
        return { location: { directory }, data: { id: "deepseek-v4.1-flash", providerID: "deepseek", name: "DeepSeek V4.1 Flash" } }
      },
    },
  }
  /** Runs the registered tool hooks like OpenCode does before a tool call; resolves or throws. */
  async function beforeTool(event) {
    for (const entry of hooks) if (entry.name === "execute.before") await entry.callback(event)
  }
  /** Runs permission "evaluate" hooks like OpenCode does; returns the final effect. */
  async function evaluate(event) {
    const e = { ...event }
    for (const entry of permissionHooks) if (entry.name === "evaluate") await entry.callback(e)
    return e.effect
  }
  return { ctx, agents, tools, commands, sessions, log, bus, rpc, beforeTool, evaluate, replies }
}

export async function call(tools, name, input, context) {
  const tool = tools.get(name)
  if (!tool) throw new Error(`no tool ${name}`)
  return tool.execute(input, context)
}
