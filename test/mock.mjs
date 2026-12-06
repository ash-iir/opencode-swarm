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
 * behaviour(sessionID, text, session) -> { reply?: string, delay?: number, hang?: boolean, fail?: string }
 */
export function makeContext(directory, { options = {}, behaviour } = {}) {
  const agents = new Map()
  const tools = new Map()
  const commands = new Map()
  const sessions = new Map()
  const log = { prompts: [], removed: [], interrupted: [], created: [], overlap: 0 }
  const bus = eventBus()
  let seq = 0
  const busy = new Set()

  const ctx = {
    options,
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
    },
    command: {
      async transform(fn) {
        fn({ add: (command) => commands.set(command.name, command) })
        return { async dispose() {} }
      },
    },
    event: { subscribe: (opts) => bus.subscribe(opts) },
    session: {
      async create(input) {
        const id = `ses_${++seq}`
        sessions.set(id, { id, ...input, messages: [], pending: undefined })
        log.created.push(id)
        return { id }
      },
      async get({ sessionID }) {
        const s = sessions.get(sessionID)
        if (!s) throw new Error("session not found")
        return { id: s.id, parentID: s.parentID }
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
          s.cancel = () => {
            busy.delete(sessionID)
            reject(new Error("interrupted"))
          }
          if (plan.hang) return
          setTimeout(() => {
            // Simulate live tool activity.
            bus.emit({ type: "session.tool.input.started", data: { sessionID, id: "t1", name: "read" } })
            setTimeout(() => {
              busy.delete(sessionID)
              if (plan.fail) return reject(new Error(plan.fail))
              const prior = s.messages.filter((m) => m.type === "assistant").length
              s.messages.push({
                type: "assistant",
                tokens: { input: 100, output: 10 + prior },
                content: [{ type: "text", text: plan.reply ?? `report from ${s.agent}` }],
              })
              resolve()
            }, (plan.delay ?? 30) / 2)
          }, (plan.delay ?? 30) / 2)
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
    },
  }
  return { ctx, agents, tools, commands, sessions, log, bus }
}

export async function call(tools, name, input, context) {
  const tool = tools.get(name)
  if (!tool) throw new Error(`no tool ${name}`)
  return tool.execute(input, context)
}
