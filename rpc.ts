import type { Rpc } from "@opencode/plugin"

/**
 * The swarm's RPC contract: implemented by the server part (index.ts), called by the TUI part
 * (tui.tsx) through context.client.rpc(SwarmRpc). A plain object with a type-only import, so the
 * TUI part loads it without pulling @opencode/plugin in at runtime.
 */
export const SwarmRpc = {
  id: "swarm",
  methods: {
    /**
     * Live state of the swarm a session belongs to: the lead session that owns
     * .swarm/<sessionID>/, or a member session of it. { found: false } when there is none.
     */
    state: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
      },
      output: {
        type: "object",
        properties: { found: { type: "boolean" } },
        required: ["found"],
      },
    },
  },
  events: {
    /** Something in this swarm changed: refetch state. Throttled on the server. */
    changed: {
      schema: {
        type: "object",
        properties: { session: { type: "string" }, version: { type: "number" } },
        required: ["session"],
      },
    },
  },
} satisfies Rpc.PortableDefinition

export type SwarmStateResult = { found: false } | ({ found: true; port: number | null } & Record<string, any>)
