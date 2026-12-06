#!/usr/bin/env bash
# Swarm installer: clones the plugin, installs its dependency and wires it into
# OpenCode's global config. Safe to re-run (it updates an existing clone).
set -euo pipefail

REPO="${SWARM_REPO:-ash-iir/opencode-swarm}"
BRANCH="${SWARM_BRANCH:-main}"
URL="${SWARM_URL:-https://github.com/${REPO}.git}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
PLUGIN_DIR="$CONFIG_DIR/plugins/swarm"
SET_DEFAULT="${SWARM_SET_DEFAULT:-1}"

say() { printf '\033[1;32m›\033[0m %s\n' "$1"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$1"; }
die() { printf '\033[1;31m✗\033[0m %s\n' "$1" >&2; exit 1; }

command -v git >/dev/null 2>&1 || die "git is required."
command -v node >/dev/null 2>&1 || die "node is required (Termux: pkg install nodejs)."
command -v npm >/dev/null 2>&1 || die "npm is required (Termux: pkg install nodejs)."

mkdir -p "$CONFIG_DIR/plugins"

if [ -d "$PLUGIN_DIR/.git" ]; then
  say "Updating existing plugin at $PLUGIN_DIR"
  git -C "$PLUGIN_DIR" fetch --depth 1 origin "$BRANCH"
  git -C "$PLUGIN_DIR" checkout -q "$BRANCH"
  git -C "$PLUGIN_DIR" reset --hard -q "origin/$BRANCH"
else
  say "Cloning $URL"
  rm -rf "$PLUGIN_DIR"
  git clone --depth 1 --branch "$BRANCH" "$URL" "$PLUGIN_DIR"
fi

say "Installing plugin dependencies"
(cd "$PLUGIN_DIR" && npm install --omit=dev --no-audit --no-fund --silent)

say "Wiring plugin into OpenCode"
node - "$CONFIG_DIR" "$PLUGIN_DIR" "$SET_DEFAULT" <<'NODE'
const fs = require("fs")
const path = require("path")

const [configDir, pluginDir, setDefault] = process.argv.slice(2)
const candidates = [path.join(configDir, "opencode.json"), path.join(configDir, "opencode.jsonc")]
const file = candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0]

function stripJsonc(text) {
  let out = ""
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    const next = text[i + 1]
    if (inString) {
      out += char
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      continue
    }
    if (char === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1
      out += "\n"
      continue
    }
    if (char === "/" && next === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1
      i += 1
      continue
    }
    out += char
  }
  return out.replace(/,\s*([}\]])/g, "$1")
}

let config = {}
if (fs.existsSync(file)) {
  const raw = fs.readFileSync(file, "utf8")
  try {
    config = raw.trim() ? JSON.parse(stripJsonc(raw)) : {}
  } catch (error) {
    console.error(`Could not parse ${file}: ${error.message}`)
    console.error(`Add this path to "plugins" manually: ${pluginDir}`)
    process.exit(1)
  }
}

if (!config.$schema) config.$schema = "https://opencode.ai/config.json"
if (setDefault !== "0") config.default_agent = "swarm"

const plugins = Array.isArray(config.plugins) ? config.plugins : []
const ref = (entry) => (typeof entry === "string" ? entry : entry && entry.package ? entry.package : "")
const normalized = (value) => String(value).replace(/\\/g, "/").replace(/\/+$/, "")
if (!plugins.some((entry) => normalized(ref(entry)) === normalized(pluginDir))) {
  plugins.push(pluginDir)
}
config.plugins = plugins

fs.mkdirSync(path.dirname(file), { recursive: true })
fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, "utf8")
console.log(`  config: ${file}`)
console.log(`  plugin: ${pluginDir}`)
NODE

say "Done."
echo
echo "  Next: reload OpenCode (or run /reload), then type /swarm in any session."
echo "  Each session gets its own swarm and its own dashboard."
echo
echo "  Swarm data: <project>/.swarm/<sessionID>/"
echo "  Uninstall:  rm -rf \"$PLUGIN_DIR\"  and remove that path from \"plugins\" in $CONFIG_DIR/opencode.json"
