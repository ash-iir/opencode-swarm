// Settings view: YOLO, models (member default, per role, fallbacks), coordination,
// projects, appearance and about. Every change saves right away (optimistic, reverted on
// failure) through POST /api/studio/settings and is published to Studio.store "settings".
;(function () {
  "use strict"
  const S = window.Studio
  if (!S || typeof S.registerView !== "function") return

  const ROLES = ["code", "research", "review", "verify", "test", "docs"]
  const ROLE_HINTS = {
    code: "Writes and edits files. Use your strongest coding model.",
    research: "Reads and searches. A fast, cheap model is fine.",
    review: "Reads diffs and finds problems. A careful model pays off.",
    verify: "Builds and checks the work. A different provider catches different bugs.",
    test: "Writes and runs tests. A solid coding model works well.",
    docs: "Writes docs and summaries. A fast, cheap model is fine.",
  }
  const svg = (d, size = 20) =>
    `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
  const ICONS = {
    gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    permissions: '<path d="M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6l7-3z"/><path d="M9 12l2 2 4-4"/>',
    models: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M9 9h6v6H9z"/><path d="M9 1.5V4M15 1.5V4M9 20v2.5M15 20v2.5M1.5 9H4M1.5 15H4M20 9h2.5M20 15h2.5"/>',
    coordination: '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="12" cy="18" r="2.5"/><path d="M8 7.5l2.8 8.2M16 7.5l-2.8 8.2M8.5 6h7"/>',
    projects: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    appearance: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor"/>',
    about: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5v.5"/>',
    up: '<path d="M6 15l6-6 6 6"/>',
    down: '<path d="M6 9l6 6 6-6"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    minus: '<path d="M6 12h12"/>',
    plus: '<path d="M12 6v12M6 12h12"/>',
    ext: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
    chevron: '<path d="M9 6l6 6-6 6"/>',
    warn: '<path d="M12 3l10 18H2z"/><path d="M12 10v4M12 17.5v.5"/>',
  }
  const SECTIONS = [
    { id: "permissions", title: "Permissions", sub: "YOLO mode" },
    { id: "models", title: "Models", sub: "Members, roles, fallbacks" },
    { id: "coordination", title: "Coordination", sub: "File ownership, wake limits" },
    { id: "projects", title: "Projects", sub: "Projects folder, remembered projects" },
    { id: "appearance", title: "Appearance", sub: "Theme, classic dashboards" },
    { id: "about", title: "About", sub: "Version and session" },
  ]
  const DEFAULTS = {
    yolo: false,
    yoloScope: "swarm",
    memberModel: "lead",
    roleModels: {},
    fallbackModels: [],
    ownership: "enforce",
    maxAutoWakes: 20,
    maxWakesPerMember: 6,
    projectsRoot: "",
    projects: [],
    forgottenProjects: [],
    theme: "auto",
  }
  const DESKTOP = "(min-width: 900px)"

  // Small DOM helper (Studio.h when present, a local one otherwise).
  function h(tag, attrs, ...children) {
    if (typeof S.h === "function") return S.h(tag, attrs, ...children)
    const el = document.createElement(tag)
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue
      if (k === "class") el.className = v
      else if (k === "text") el.textContent = v
      else if (k === "html") el.innerHTML = v
      else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v)
      else el.setAttribute(k, v === true ? "" : String(v))
    }
    for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c))
    return el
  }
  const icon = (name, size) => h("span", { class: "set-ico", html: svg(ICONS[name], size) })
  const clone = (v) => JSON.parse(JSON.stringify(v))
  const toast = (text, kind) => (typeof S.toast === "function" ? S.toast(text, kind) : undefined)
  const models = () => (S.boot && Array.isArray(S.boot.models) ? S.boot.models : [])
  function modelName(id) {
    if (!id) return ""
    if (id === "lead") return "Same as lead"
    if (id === "default") return "OpenCode default"
    const base = id.split("#")[0]
    const found = models().find((m) => m.id === id || m.id === base)
    const variant = id.includes("#") ? ` (${id.split("#")[1]})` : ""
    return found ? `${found.name || found.id}${variant}` : id
  }
  const provider = (id) => (id && id.includes("/") ? id.split("/")[0] : "")
  const baseName = (dir) => String(dir || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || dir

  // Model picker: the shared one from the core, or a native grouped select as a fallback.
  function picker({ value, special, emptyLabel, label, onChange }) {
    const wrap = h("div", { class: "set-picker" + (value ? "" : " is-empty") })
    if (typeof S.modelPicker === "function") {
      let el
      try {
        el = S.modelPicker({ value: value || "", special: special || [], title: label, emptyLabel, onChange: (v) => onChange(v || "") })
      } catch {}
      if (el) {
        wrap.append(el)
        return wrap
      }
    }
    const select = h("select", { class: "select set-select", "aria-label": label || "Model" })
    const add = (parent, v, text) => {
      const o = h("option", { value: v, text })
      if (v === (value || "")) o.selected = true
      parent.append(o)
    }
    if (emptyLabel !== undefined) add(select, "", emptyLabel)
    for (const sp of special || []) add(select, sp, modelName(sp))
    const groups = new Map()
    for (const m of models()) {
      const p = m.provider || provider(m.id)
      if (!groups.has(p)) groups.set(p, [])
      groups.get(p).push(m)
    }
    if (value && !["lead", "default"].includes(value) && !models().some((m) => m.id === value)) add(select, value, value)
    for (const [p, list] of groups) {
      const g = h("optgroup", { label: p })
      for (const m of list) add(g, m.id, m.name || m.id)
      select.append(g)
    }
    select.addEventListener("change", () => onChange(select.value))
    wrap.append(select)
    return wrap
  }

  function seg({ label, value, options, onChange }) {
    const el = h("div", { class: "seg set-seg", role: "radiogroup", "aria-label": label })
    const buttons = options.map((o) => {
      const b = h("button", { type: "button", role: "radio", class: "set-seg-btn", "data-value": o.value, text: o.label })
      b.addEventListener("click", () => {
        if (b.getAttribute("aria-checked") === "true") return
        onChange(o.value)
      })
      b.addEventListener("keydown", (e) => {
        const i = options.findIndex((x) => x.value === o.value)
        const next = e.key === "ArrowRight" || e.key === "ArrowDown" ? i + 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? i - 1 : null
        if (next === null) return
        e.preventDefault()
        const target = options[(next + options.length) % options.length]
        onChange(target.value)
        requestAnimationFrame(() => el.querySelector(`[data-value="${target.value}"]`)?.focus())
      })
      el.append(b)
      return b
    })
    el.set = (v) => {
      for (const b of buttons) {
        const on = b.dataset.value === v
        b.setAttribute("aria-checked", on ? "true" : "false")
        b.classList.toggle("active", on)
        b.classList.toggle("is-active", on)
        b.tabIndex = on ? 0 : -1
      }
    }
    el.set(value)
    return el
  }

  function switchEl({ label, checked, onChange }) {
    const b = h("button", { type: "button", role: "switch", class: "switch set-switch", "aria-label": label })
    b.addEventListener("click", () => onChange(b.getAttribute("aria-checked") !== "true"))
    b.set = (v) => b.setAttribute("aria-checked", v ? "true" : "false")
    b.set(checked)
    return b
  }

  function stepper({ label, value, min, max, onChange }) {
    const input = h("input", { class: "input set-step-input", type: "number", inputmode: "numeric", min, max, step: 1, "aria-label": label })
    input.value = String(value)
    const clamp = (v) => Math.min(max, Math.max(min, Math.round(Number(v))))
    const dec = h("button", { type: "button", class: "btn btn-icon set-step-btn", "aria-label": `Decrease ${label}`, html: svg(ICONS.minus, 18) })
    const inc = h("button", { type: "button", class: "btn btn-icon set-step-btn", "aria-label": `Increase ${label}`, html: svg(ICONS.plus, 18) })
    const bump = (d) => {
      const v = clamp((Number(input.value) || 0) + d)
      input.value = String(v)
      refresh(v)
      onChange(v, true)
    }
    const refresh = (v) => {
      dec.disabled = v <= min
      inc.disabled = v >= max
    }
    dec.addEventListener("click", () => bump(-1))
    inc.addEventListener("click", () => bump(1))
    input.addEventListener("input", () => {
      if (input.value === "" || !Number.isFinite(Number(input.value))) return
      const v = clamp(input.value)
      refresh(v)
      onChange(v, true)
    })
    input.addEventListener("blur", () => {
      const v = Number.isFinite(Number(input.value)) && input.value !== "" ? clamp(input.value) : min
      input.value = String(v)
      refresh(v)
    })
    const el = h("div", { class: "set-stepper" }, dec, input, inc)
    el.set = (v) => {
      if (document.activeElement !== input) input.value = String(v)
      refresh(v)
    }
    refresh(value)
    return el
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      const ta = h("textarea", { class: "set-offscreen", "aria-hidden": "true" })
      ta.value = text
      document.body.append(ta)
      ta.select()
      let ok = false
      try {
        ok = document.execCommand("copy")
      } catch {}
      ta.remove()
      return ok
    }
  }

  function applyTheme(theme) {
    const root = document.documentElement
    const resolved = theme === "auto" ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : theme
    root.dataset.theme = resolved
    root.dataset.themePref = theme
    root.style.colorScheme = resolved
  }

  function mount(el, route) {
    let confirmed = Object.assign(clone(DEFAULTS), clone(S.store?.get("settings") || S.boot?.settings || {}))
    let state = clone(confirmed)
    const syncs = []
    const offs = []
    let pending = {}
    let timer = null
    let seq = 0
    let inflight = 0
    let statusTimer = null
    let activeSection = SECTIONS.some((s) => s.id === route?.section) ? route.section : "permissions"
    const mq = matchMedia(DESKTOP)
    let lockUntil = 0

    // ---- saving -------------------------------------------------------------------------
    const status = h("div", { class: "set-status", role: "status", "aria-live": "polite" })
    function setStatus(kind) {
      clearTimeout(statusTimer)
      status.dataset.state = kind
      status.innerHTML = kind === "saving" ? `<span class="set-spin" aria-hidden="true"></span>Saving` : kind === "saved" ? `${svg(ICONS.check, 14)}Saved` : ""
      if (kind === "saved") statusTimer = setTimeout(() => setStatus(""), 1600)
    }
    function save(patch, debounce) {
      state = Object.assign(state, clone(patch))
      sync()
      Object.assign(pending, clone(patch))
      clearTimeout(timer)
      if (debounce) {
        setStatus("saving")
        timer = setTimeout(flush, 400)
      } else flush()
    }
    async function flush() {
      clearTimeout(timer)
      timer = null
      const patch = pending
      pending = {}
      if (!Object.keys(patch).length) return
      const mine = ++seq
      inflight++
      setStatus("saving")
      try {
        const result = await S.api("settings", { method: "POST", body: patch })
        inflight--
        const next = Object.assign(clone(DEFAULTS), result || {})
        confirmed = clone(next)
        if (mine === seq && !timer) {
          state = Object.assign(clone(next), pending)
          sync()
          setStatus(inflight ? "saving" : "saved")
        }
        S.store?.set("settings", result)
      } catch (error) {
        inflight--
        if (mine === seq && !timer) {
          state = clone(confirmed)
          pending = {}
          sync()
          setStatus("")
        }
        toast(`Couldn't save: ${error?.message || "network error"}`, "error")
      }
    }
    async function refetch() {
      try {
        const result = await S.api("settings")
        confirmed = Object.assign(clone(DEFAULTS), result || {})
        state = Object.assign(clone(confirmed), pending)
        sync()
        S.store?.set("settings", result)
      } catch {}
    }
    function sync() {
      for (const fn of syncs) {
        try {
          fn(state)
        } catch (e) {
          console.warn("settings sync", e)
        }
      }
    }
    // A sync that rebuilds a block only when its slice of the settings changed.
    function rebuildOn(container, pick, build) {
      let last
      syncs.push((s) => {
        const key = JSON.stringify(pick(s))
        if (key === last) return
        const focus = document.activeElement
        if (last !== undefined && focus && container.contains(focus) && (focus.matches("input,textarea") || focus.closest("[aria-expanded=true]"))) return
        last = key
        container.replaceChildren(...[].concat(build(s)))
      })
    }

    // ---- building blocks -----------------------------------------------------------------
    const row = (title, sub, control, opts = {}) =>
      h(
        "div",
        { class: "set-row" + (opts.stack ? " set-row-stack" : "") + (opts.cls ? " " + opts.cls : "") },
        h("div", { class: "set-row-text" }, opts.lead || null, h("div", { class: "set-row-body" }, h("div", { class: "set-row-title", id: opts.id, text: title }), sub ? h("div", { class: "set-row-sub", text: sub }) : null)),
        control ? h("div", { class: "set-row-ctl" }, control) : null,
      )
    const note = (text, kind) => h("div", { class: `set-note set-note-${kind || "info"}` }, kind === "warning" ? icon("warn", 16) : null, h("span", { text }))

    function section(def, ...content) {
      const card = h(
        "section",
        { class: "set-section", id: `set-${def.id}`, "data-section": def.id, "aria-labelledby": `set-h-${def.id}` },
        h("h2", { class: "set-section-title", id: `set-h-${def.id}` }, icon(def.id, 18), h("span", { text: def.title })),
        h("div", { class: "set-card card" }, ...content),
      )
      return card
    }

    // ---- Permissions -----------------------------------------------------------------------
    function permissions() {
      const sw = switchEl({ label: "YOLO mode", checked: state.yolo, onChange: (v) => save({ yolo: v }) })
      const scope = seg({
        label: "YOLO applies to",
        value: state.yoloScope,
        options: [
          { value: "swarm", label: "Swarm only" },
          { value: "all", label: "Every session" },
        ],
        onChange: (v) => save({ yoloScope: v }),
      })
      const scopeSub = h("div", { class: "set-row-sub" })
      const warn = note("Every OpenCode session on this device skips permission prompts, not just the swarm.", "warning")
      const yoloRow = row("YOLO mode", "No permission prompts. Members run shell, read and edit on their own. Stays on until you turn it off.", sw, { cls: "set-row-hero" })
      const scopeRow = h("div", { class: "set-row set-row-stack" }, h("div", { class: "set-row-body" }, h("div", { class: "set-row-title", text: "Applies to" }), scopeSub), scope, warn)
      syncs.push((s) => {
        sw.set(s.yolo)
        scope.set(s.yoloScope)
        yoloRow.classList.toggle("is-on", !!s.yolo)
        scopeSub.textContent = s.yoloScope === "all" ? "The swarm and every other session." : "The lead and its members only."
        warn.hidden = s.yoloScope !== "all"
        scopeRow.classList.toggle("is-dim", !s.yolo)
      })
      return section(SECTIONS[0], yoloRow, scopeRow)
    }

    // ---- Models ------------------------------------------------------------------------------
    function modelsSection() {
      const memberBox = h("div", { class: "set-picker-slot" })
      const leadHint = h("div", { class: "set-row-sub" })
      rebuildOn(memberBox, (s) => s.memberModel, (s) =>
        picker({ value: s.memberModel || "lead", special: ["lead", "default"], label: "Members use", onChange: (v) => save({ memberModel: v || "lead" }) }),
      )
      syncs.push((s) => {
        const lead = S.boot?.leadModel
        const def = S.boot?.defaultModel
        const v = s.memberModel || "lead"
        leadHint.textContent =
          v === "lead" ? (lead ? `Lead runs ${modelName(lead)}` : "Follows the lead session's model") : v === "default" ? (def ? `OpenCode default is ${modelName(def)}` : "Whatever OpenCode is set to") : `Lead runs ${lead ? modelName(lead) : "its own model"}`
      })
      const memberRow = h("div", { class: "set-row set-row-stack" }, h("div", { class: "set-row-body" }, h("div", { class: "set-row-title", text: "Members use" }), leadHint), memberBox)

      const roleRows = ROLES.map((role) => {
        const slot = h("div", { class: "set-picker-slot" })
        rebuildOn(slot, (s) => (s.roleModels || {})[role] || "", (s) => {
          const value = (s.roleModels || {})[role] || ""
          const set = (v) => {
            const next = Object.assign({}, state.roleModels || {})
            if (v && v !== "lead" && v !== "default") next[role] = v
            else delete next[role]
            save({ roleModels: next })
          }
          const parts = [picker({ value, emptyLabel: "Use member default", label: `${role[0].toUpperCase()}${role.slice(1)} model`, onChange: set })]
          if (value)
            parts.push(h("button", { type: "button", class: "btn btn-icon set-icon-btn set-reset", "aria-label": `Use member default for ${role}`, title: "Use member default", html: svg(ICONS.x, 18), onclick: () => set("") }))
          return h("div", { class: "set-picker-line" }, ...parts)
        })
        const dot = h("span", { class: "set-role-dot", style: `background:${S.roleColor ? S.roleColor(role) : `var(--role-${role})`}` })
        return h(
          "div",
          { class: "set-row set-row-stack set-role" },
          h("div", { class: "set-row-text" }, dot, h("div", { class: "set-row-body" }, h("div", { class: "set-row-title set-cap", text: role }), h("div", { class: "set-row-sub", text: ROLE_HINTS[role] }))),
          slot,
        )
      })

      const fbList = h("ol", { class: "set-fb-list", "aria-label": "Fallback models in order" })
      const fbAdd = h("div", { class: "set-picker-slot" })
      const move = (i, d) => {
        const list = [...state.fallbackModels]
        const j = i + d
        if (j < 0 || j >= list.length) return
        ;[list[i], list[j]] = [list[j], list[i]]
        save({ fallbackModels: list })
        requestAnimationFrame(() => fbList.querySelectorAll("li")[j]?.querySelector(d < 0 ? "[data-act=up]" : "[data-act=down]")?.focus())
      }
      rebuildOn(fbList, (s) => s.fallbackModels, (s) => {
        const list = s.fallbackModels || []
        if (!list.length) return [h("li", { class: "set-fb-empty", text: "No fallbacks. A member stops when its model hits a limit." })]
        return list.map((id, i) =>
          h(
            "li",
            { class: "set-fb-item" },
            h("span", { class: "set-fb-n", text: String(i + 1) }),
            h("div", { class: "set-fb-text" }, h("div", { class: "set-fb-name", text: modelName(id) }), h("div", { class: "set-fb-id", text: id })),
            h("div", { class: "set-fb-acts" },
              h("button", { type: "button", class: "btn btn-icon set-icon-btn", "data-act": "up", "aria-label": `Move ${modelName(id)} up`, disabled: i === 0, html: svg(ICONS.up, 18), onclick: () => move(i, -1) }),
              h("button", { type: "button", class: "btn btn-icon set-icon-btn", "data-act": "down", "aria-label": `Move ${modelName(id)} down`, disabled: i === list.length - 1, html: svg(ICONS.down, 18), onclick: () => move(i, 1) }),
              h("button", { type: "button", class: "btn btn-icon set-icon-btn set-danger", "aria-label": `Remove ${modelName(id)}`, html: svg(ICONS.x, 18), onclick: () => save({ fallbackModels: state.fallbackModels.filter((x) => x !== id) }) }),
            ),
          ),
        )
      })
      rebuildOn(fbAdd, (s) => s.fallbackModels, (s) => {
        const list = s.fallbackModels || []
        if (list.length >= 8) return [h("div", { class: "set-row-sub", text: "Up to 8 fallback models." })]
        return [
          h("div", { class: "set-fb-add" },
            h("span", { class: "set-fb-add-label", html: `${svg(ICONS.plus, 16)}<span>Add fallback</span>` }),
            picker({
              value: "",
              emptyLabel: "Choose a model",
              label: "Add a fallback model",
              onChange: (v) => {
                if (!v || v === "lead" || v === "default") return
                if (state.fallbackModels.includes(v)) return toast("Already in the list", "info")
                save({ fallbackModels: [...state.fallbackModels, v] })
              },
            }),
          ),
        ]
      })
      const fbRow = h(
        "div",
        { class: "set-row set-row-stack" },
        h("div", { class: "set-row-body" }, h("div", { class: "set-row-title", text: "Fallback models" }), h("div", { class: "set-row-sub", text: "Used in order when a model hits a rate limit or quota." })),
        fbList,
        fbAdd,
      )
      return section(SECTIONS[1], memberRow, h("div", { class: "set-subhead", text: "Per role" }), ...roleRows, h("div", { class: "set-subhead", text: "When a model runs out" }), fbRow)
    }

    // ---- Coordination --------------------------------------------------------------------------
    function coordination() {
      const EXPLAIN = {
        enforce: "Members can only edit the files they own. Edits outside are blocked.",
        warn: "Members may edit anything, but edits outside their files are flagged on the board.",
        off: "No ownership checks. Members may edit any file.",
      }
      const own = seg({
        label: "File ownership",
        value: state.ownership,
        options: [
          { value: "enforce", label: "Enforce" },
          { value: "warn", label: "Warn" },
          { value: "off", label: "Off" },
        ],
        onChange: (v) => save({ ownership: v }),
      })
      const ownSub = h("div", { class: "set-row-sub", "aria-live": "polite" })
      const waves = stepper({ label: "Max auto-wakes per wave", value: state.maxAutoWakes, min: 0, max: 100, onChange: (v, d) => save({ maxAutoWakes: v }, d) })
      const per = stepper({ label: "Max auto-wakes per member", value: state.maxWakesPerMember, min: 0, max: 20, onChange: (v, d) => save({ maxWakesPerMember: v }, d) })
      syncs.push((s) => {
        own.set(s.ownership)
        ownSub.textContent = EXPLAIN[s.ownership] || ""
        waves.set(s.maxAutoWakes)
        per.set(s.maxWakesPerMember)
      })
      return section(
        SECTIONS[2],
        h("div", { class: "set-row set-row-stack" }, h("div", { class: "set-row-body" }, h("div", { class: "set-row-title", text: "File ownership" }), ownSub), own),
        row("Auto-wakes per wave", "How many times members may wake each other in one wave. 0 turns it off.", waves, { cls: "set-row-step" }),
        row("Auto-wakes per member", "The most times one member is woken in a wave.", per, { cls: "set-row-step" }),
      )
    }

    // ---- Projects ------------------------------------------------------------------------------
    function projects() {
      const input = h("input", { class: "input set-path", id: "set-root-input", type: "text", inputmode: "url", autocapitalize: "off", autocomplete: "off", spellcheck: "false", "aria-describedby": "set-root-msg", placeholder: "/data/data/com.termux/files/home/projects" })
      const msg = h("div", { class: "set-field-msg", id: "set-root-msg", text: "New projects are created inside this folder." })
      input.value = state.projectsRoot || ""
      const validate = () => {
        const v = input.value.trim()
        const ok = v.startsWith("/") && !/[\0\n]/.test(v)
        input.setAttribute("aria-invalid", ok ? "false" : "true")
        msg.classList.toggle("is-error", !ok)
        msg.textContent = ok ? "New projects are created inside this folder." : v ? "Use an absolute path that starts with /" : "A folder path is required."
        return ok ? v : null
      }
      input.addEventListener("input", () => {
        const v = validate()
        if (v && v !== state.projectsRoot) save({ projectsRoot: v }, true)
        else if (!v) {
          clearTimeout(timer)
          delete pending.projectsRoot
          if (!Object.keys(pending).length) setStatus("")
        }
      })
      input.addEventListener("blur", () => {
        if (!validate()) {
          input.value = state.projectsRoot || ""
          validate()
        }
      })
      syncs.push((s) => {
        if (document.activeElement !== input && input.value !== (s.projectsRoot || "")) {
          input.value = s.projectsRoot || ""
          validate()
        }
      })
      const list = h("ul", { class: "set-proj-list", "aria-label": "Remembered projects" })
      const forget = async (dir) => {
        const ok = typeof S.confirm === "function" ? await S.confirm(`${dir} leaves the list. The folder and its files stay where they are.`, { danger: true, title: `Forget ${baseName(dir)}?`, okLabel: "Forget" }) : true
        if (!ok) return
        const before = state.projects
        state.projects = before.filter((d) => d !== dir)
        sync()
        try {
          await S.api("forget-project", { method: "POST", body: { directory: dir } })
          toast(`Forgot ${baseName(dir)}`, "success")
          await refetch()
        } catch (error) {
          state.projects = before
          sync()
          toast(`Couldn't forget it: ${error?.message || "network error"}`, "error")
        }
      }
      rebuildOn(list, (s) => s.projects, (s) => {
        const items = s.projects || []
        if (!items.length) return [h("li", { class: "set-fb-empty", text: "No projects yet. Projects you create or open show up here." })]
        return items.map((dir) =>
          h(
            "li",
            { class: "set-proj" },
            h("span", { class: "set-proj-ico", html: svg(ICONS.projects, 18) }),
            h("div", { class: "set-fb-text" },
              h("div", { class: "set-fb-name" }, h("span", { text: baseName(dir) }), dir === S.boot?.directory ? h("span", { class: "badge set-current", text: "Current" }) : null),
              h("div", { class: "set-fb-id", text: dir, title: dir }),
            ),
            h("button", { type: "button", class: "btn btn-ghost btn-sm set-forget", "aria-label": `Forget ${baseName(dir)}`, text: "Forget", onclick: () => forget(dir) }),
          ),
        )
      })
      return section(
        SECTIONS[3],
        h("div", { class: "set-row set-row-stack" }, h("label", { class: "set-row-title", for: "set-root-input", text: "Projects folder" }), input, msg),
        h("div", { class: "set-row set-row-stack" }, h("div", { class: "set-row-body" }, h("div", { class: "set-row-title", text: "Remembered projects" }), h("div", { class: "set-row-sub", text: "Forget only removes a project from the list. Files are untouched." })), list),
      )
    }

    // ---- Appearance ----------------------------------------------------------------------------
    function appearance() {
      const theme = seg({
        label: "Theme",
        value: state.theme,
        options: [
          { value: "auto", label: "Auto" },
          { value: "light", label: "Light" },
          { value: "dark", label: "Dark" },
        ],
        onChange: (v) => {
          applyTheme(v)
          save({ theme: v })
        },
      })
      syncs.push((s) => {
        theme.set(s.theme)
        if (document.documentElement.dataset.themePref && document.documentElement.dataset.themePref !== s.theme) applyTheme(s.theme)
      })
      const link = h(
        "a",
        { class: "set-row set-link", href: "/designs" },
        h("div", { class: "set-row-body" }, h("div", { class: "set-row-title", text: "Classic dashboards" }), h("div", { class: "set-row-sub", text: "The read-only swarm dashboards, in several designs." })),
        icon("chevron", 18),
      )
      return section(SECTIONS[4], h("div", { class: "set-row set-row-stack" }, h("div", { class: "set-row-body" }, h("div", { class: "set-row-title", text: "Theme" }), h("div", { class: "set-row-sub", text: "Auto follows your device." })), theme), link)
    }

    // ---- About ---------------------------------------------------------------------------------
    function about() {
      const b = S.boot || {}
      const kv = (k, v, extra) => h("div", { class: "set-row set-kv" }, h("div", { class: "set-row-title", text: k }), h("div", { class: "set-kv-v" }, h("span", { class: "set-mono", title: v || "" }, h("span", { class: "set-mono-in", dir: "ltr", text: v || "unknown" })), extra || null))
      const copyBtn = h("button", {
        type: "button",
        class: "btn btn-icon set-icon-btn",
        "aria-label": "Copy lead session id",
        html: svg(ICONS.copy, 18),
        onclick: async () => {
          const ok = await copyText(String(b.lead || ""))
          if (ok) {
            copyBtn.innerHTML = svg(ICONS.check, 18)
            setTimeout(() => (copyBtn.innerHTML = svg(ICONS.copy, 18)), 1400)
          }
          toast(ok ? "Session id copied" : "Couldn't copy", ok ? "success" : "error")
        },
      })
      const swarmLink = h(
        "a",
        { class: "set-row set-link", href: "#/swarm", onclick: (e) => { if (typeof S.go === "function") { e.preventDefault(); S.go({ view: "swarm" }) } } },
        h("div", { class: "set-row-body" }, h("div", { class: "set-row-title", text: "Open the swarm" }), h("div", { class: "set-row-sub", text: "Live wave, members and board." })),
        icon("chevron", 18),
      )
      return section(SECTIONS[5], kv("Version", b.version ? `v${String(b.version).replace(/^v/, "")}` : ""), kv("Directory", b.directory), kv("Lead session", b.lead, b.lead ? copyBtn : null), swarmLink)
    }

    // ---- layout --------------------------------------------------------------------------------
    const indexLinks = SECTIONS.map((s) =>
      h(
        "a",
        { class: "set-index-link", href: `#/settings/${s.id}`, "data-section": s.id, onclick: (e) => { e.preventDefault(); go(s.id) } },
        icon(s.id, 18),
        h("span", { class: "set-index-text" }, h("span", { class: "set-index-title", text: s.title }), h("span", { class: "set-index-sub", text: s.sub })),
      ),
    )
    const index = h("nav", { class: "set-index", "aria-label": "Settings sections" }, ...indexLinks)
    const content = h("div", { class: "set-content" }, permissions(), modelsSection(), coordination(), projects(), appearance(), about())
    const root = h("div", { class: "set-root" }, h("h1", { class: "set-h1", text: "Settings" }), status, h("div", { class: "set-layout" }, index, content))
    el.replaceChildren(root)
    sync()

    function go(id) {
      if (typeof S.go === "function") S.go({ view: "settings", section: id })
      else {
        location.hash = `#/settings/${id}`
      }
      show(id, true)
    }
    function markActive(id) {
      for (const a of indexLinks) {
        const on = a.dataset.section === id
        a.classList.toggle("is-active", on)
        if (on) a.setAttribute("aria-current", "true")
        else a.removeAttribute("aria-current")
      }
    }
    function show(id, scroll) {
      activeSection = SECTIONS.some((s) => s.id === id) ? id : "permissions"
      root.dataset.mode = mq.matches ? "desktop" : "phone"
      markActive(activeSection)
      for (const sec of content.children) sec.classList.toggle("is-active", sec.dataset.section === activeSection)
      if (mq.matches) {
        content.scrollTop = 0
        if (scroll) root.closest(".scroll, main, [data-view]")?.scrollTo?.({ top: 0 })
      } else if (scroll) {
        lockUntil = Date.now() + 1200
        const target = content.querySelector(`[data-section="${activeSection}"]`)
        requestAnimationFrame(() => target?.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }))
        const chip = index.querySelector(`[data-section="${activeSection}"]`)
        chip?.scrollIntoView?.({ inline: "center", block: "nearest" })
      }
    }
    const onMq = () => show(activeSection, false)
    mq.addEventListener?.("change", onMq)
    show(activeSection, !!route?.section)

    // On a phone the chip bar follows the scroll position.
    let io
    if ("IntersectionObserver" in window) {
      io = new IntersectionObserver(
        (entries) => {
          if (mq.matches || Date.now() < lockUntil) return
          const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0]
          if (!visible) return
          const id = visible.target.dataset.section
          if (id === activeSection) return
          activeSection = id
          markActive(id)
          index.querySelector(`[data-section="${id}"]`)?.scrollIntoView?.({ inline: "nearest", block: "nearest" })
        },
        { rootMargin: "-20% 0px -70% 0px" },
      )
      for (const sec of content.children) io.observe(sec)
    }

    // Changes made elsewhere (the top bar YOLO badge, another tab) flow back in.
    if (S.store?.on)
      offs.push(
        S.store.on("settings", (value) => {
          if (!value || timer || inflight) return
          const next = Object.assign(clone(DEFAULTS), value)
          if (JSON.stringify(next) === JSON.stringify(confirmed)) return
          confirmed = clone(next)
          state = clone(next)
          sync()
        }),
      )
    // Fresh values in case the boot payload is old.
    refetch()

    const ctl = {
      update(r) {
        if (r?.section && r.section !== activeSection) show(r.section, true)
        else if (!r?.section && mq.matches) show(activeSection, false)
      },
      cleanup() {
        if (timer) flush()
        clearTimeout(statusTimer)
        mq.removeEventListener?.("change", onMq)
        io?.disconnect()
        for (const off of offs) typeof off === "function" && off()
      },
    }
    el.__setCtl = ctl
    return () => ctl.cleanup()
  }

  let mountedEl = null
  S.registerView("settings", {
    title: "Settings",
    icon: svg(ICONS.gear, 24),
    mount(el, route) {
      mountedEl = el
      const cleanup = mount(el, route || S.route || {})
      return () => {
        cleanup()
        if (mountedEl === el) mountedEl = null
      }
    },
    update(route) {
      mountedEl?.__setCtl?.update(route)
    },
  })
})()
