// Test-only stand-in for OpenCode's runtime-module registry: registers OpenTUI's virtual
// "opentui:runtime-module:<specifier>" modules as this checkout's own copies of those packages,
// the way the host registers its own instances at runtime (build.module, like OpenTUI does).
import { plugin } from "bun"
import * as solid from "solid-js"
import * as jsxRuntime from "@opentui/solid/jsx-runtime"

const id = (specifier: string) => `opentui:runtime-module:${encodeURIComponent(specifier)}`
plugin({
  name: "swarm-test-runtime-modules",
  setup(build) {
    for (const [specifier, mod] of [
      ["solid-js", solid],
      ["@opentui/solid/jsx-runtime", jsxRuntime],
    ] as const) {
      build.module(id(specifier), () => ({ exports: mod as any, loader: "object" }))
    }
  },
})
