// Types for the host runtime modules the TUI part imports through OpenTUI's virtual ids.
// OpenCode resolves these ids to its OWN solid-js / @opentui/solid instances, so the plugin's
// signals and the host's renderer share one reactive graph even when the plugin is installed
// under node_modules (see anomalyco/opencode#39986 and #62666).
declare module "opentui:runtime-module:solid-js" {
  export * from "solid-js"
}
declare module "opentui:runtime-module:%40opentui%2Fsolid%2Fjsx-runtime" {
  export * from "@opentui/solid/jsx-runtime"
}
