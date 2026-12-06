/* Swarm Studio: chat view. One session's conversation: header (title, model, swarm tag, stop),
   message list (prose, thoughts, tool cards, files), composer, and incremental polling.
   Registers Studio.registerView("chat", ...) for #/chat/<sessionId>. Plain JS, no build step. */
;(function () {
  "use strict"
  const S = window.Studio
  if (!S || typeof S.registerView !== "function") {
    console.warn("chat: Studio core is not loaded")
    return
  }

  /* ------------------------------------------------------------------ helpers */

  const esc =
    S.esc ||
    ((t) => String(t == null ? "" : t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]))

  // Tiny element helper (same shape as Studio.h, kept local so this file never depends on its quirks).
  function el(tag, attrs, ...kids) {
    const node = document.createElement(tag)
    if (attrs) {
      for (const k in attrs) {
        const v = attrs[k]
        if (v == null || v === false) continue
        if (k === "class") node.className = v
        else if (k === "text") node.textContent = v
        else if (k === "html") node.innerHTML = v
        else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v)
        else if (v === true) node.setAttribute(k, "")
        else node.setAttribute(k, String(v))
      }
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue
      node.appendChild(typeof kid === "string" ? document.createTextNode(kid) : kid)
    }
    return node
  }

  const md = (text) => (typeof S.md === "function" ? S.md(text) : `<p>${esc(text).replace(/\n/g, "<br>")}</p>`)
  const ago = (t) => (t && typeof S.ago === "function" ? S.ago(t) : "")
  const toast = (t, k) => (typeof S.toast === "function" ? S.toast(t, k) : console.warn(t))
  const isPhone = () => (typeof S.isPhone === "function" ? S.isPhone() : window.matchMedia("(max-width: 899px)").matches)
  const coarse = () => window.matchMedia("(pointer: coarse)").matches

  const svg = (body, size = 16) =>
    `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`
  const IC = {
    chat: svg('<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 4v-4h0A2.5 2.5 0 0 1 3 13.5"/>', 24),
    terminal: svg('<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="m7.5 9.5 3 2.5-3 2.5M12.5 15h4"/>'),
    file: svg('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>'),
    pencil: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>'),
    search: svg('<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>'),
    globe: svg('<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.6 2.5 14.4 0 17M12 3.5c-2.5 2.6-2.5 14.4 0 17"/>'),
    nodes: svg('<circle cx="12" cy="5.5" r="2.3"/><circle cx="5.5" cy="18" r="2.3"/><circle cx="18.5" cy="18" r="2.3"/><path d="M11 7.6 6.6 16M13 7.6l4.4 8.4M7.8 18h8.4"/>'),
    list: svg('<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>'),
    tool: svg('<path d="M14.7 6.3a4 4 0 0 0-5.4 5.2L4 16.8V20h3.2l5.3-5.3a4 4 0 0 0 5.2-5.4l-2.6 2.6-2.4-.5-.5-2.4z"/>'),
    chev: svg('<path d="m9 6 6 6-6 6"/>', 14),
    down: svg('<path d="M12 5v14M6 13l6 6 6-6"/>', 14),
    stop: svg('<rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" stroke="none"/>', 14),
    send: svg('<path d="M12 19V5M5.5 11.5 12 5l6.5 6.5"/>', 20),
    clip: svg('<path d="m20 11.5-8.2 8.2a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8"/>', 14),
    spark: svg('<path d="M12 3.5 13.8 9l5.7 1.8-5.7 1.9L12 18.5l-1.8-5.8-5.7-1.9L10.2 9z"/>', 14),
  }

  function toolIcon(name) {
    const n = String(name || "").toLowerCase()
    if (/swarm|agent|task|member/.test(n)) return IC.nodes
    if (/bash|shell|exec|command|run|terminal/.test(n)) return IC.terminal
    if (/edit|write|patch|replace|create/.test(n)) return IC.pencil
    if (/grep|glob|search|find|list|ls/.test(n)) return IC.search
    if (/fetch|web|http|url|browse/.test(n)) return IC.globe
    if (/todo|plan/.test(n)) return IC.list
    if (/read|view|open|file/.test(n)) return IC.file
    return IC.tool
  }

  function toolState(status) {
    const s = String(status || "").toLowerCase()
    if (/run|pending|progress|start|wait/.test(s)) return "run"
    if (/err|fail|cancel|abort|denied/.test(s)) return "err"
    if (/done|complete|success|ok|finish/.test(s)) return "ok"
    return "idle"
  }

  function parseInput(input) {
    if (input == null) return null
    if (typeof input === "object") return input
    const t = String(input).trim()
    if (!t) return null
    if (t[0] === "{" || t[0] === "[") {
      try {
        return JSON.parse(t)
      } catch {}
    }
    return t
  }

  const SUMMARY_KEYS = ["command", "cmd", "filePath", "file_path", "path", "file", "pattern", "query", "url", "goal", "description", "name", "to", "text", "prompt", "content"]
  function oneLine(s, max = 120) {
    const t = String(s).replace(/\s+/g, " ").trim()
    return t.length > max ? t.slice(0, max - 1) + "…" : t
  }
  function summarize(input) {
    const v = parseInput(input)
    if (v == null) return ""
    if (typeof v !== "object") return oneLine(v)
    if (Array.isArray(v)) return oneLine(v.map((x) => (typeof x === "object" ? JSON.stringify(x) : x)).join(", "))
    for (const k of SUMMARY_KEYS) if (typeof v[k] === "string" && v[k].trim()) return oneLine(shortPath(k, v[k]))
    for (const k in v) if (typeof v[k] === "string" && v[k].trim()) return oneLine(v[k])
    return oneLine(JSON.stringify(v))
  }
  // Long absolute paths read badly on a phone: keep the last few segments.
  function shortPath(key, val) {
    if (!/path|file/i.test(key) || val.length < 40) return val
    const parts = val.split("/")
    return parts.length > 3 ? "…/" + parts.slice(-3).join("/") : val
  }
  function pretty(input) {
    const v = parseInput(input)
    if (v == null) return ""
    if (typeof v === "object") return JSON.stringify(v, null, 2)
    return String(v)
  }

  const CLIP_CHARS = 1600
  const CLIP_LINES = 24
  function clipText(t) {
    const s = String(t || "")
    const lines = s.split("\n")
    if (s.length <= CLIP_CHARS && lines.length <= CLIP_LINES) return null
    let out = lines.slice(0, CLIP_LINES).join("\n")
    if (out.length > CLIP_CHARS) out = out.slice(0, CLIP_CHARS)
    return out
  }

  function modelName(id) {
    if (!id) return ""
    if (typeof S.modelLabel === "function") {
      try {
        const l = S.modelLabel(id, [])
        if (l) return l
      } catch {}
    }
    const m = ((S.boot && S.boot.models) || []).find((x) => x.id === id)
    return m ? m.name : String(id).split("/").pop()
  }

  function messageSig(m) {
    // Cheap change detector: part count + text sizes + tool statuses/output sizes.
    let sig = (m.parts || []).length + "|"
    for (const p of m.parts || []) {
      if (p.type === "tool") sig += "t" + toolState(p.status) + (p.output ? p.output.length : 0) + (p.input ? String(p.input).length : 0) + ";"
      else sig += (p.type || "?")[0] + (p.text ? p.text.length : p.name ? p.name.length : 0) + ";"
    }
    return sig
  }

  function fullTime(v) {
    const t = typeof S.toMs === "function" ? S.toMs(v) : typeof v === "number" ? v : Date.parse(v)
    return t && !Number.isNaN(t) ? new Date(t).toLocaleString() : ""
  }

  const textOf = (m) => (m.parts || []).filter((p) => p.type === "text").map((p) => p.text).join("\n").trim()

  /* ------------------------------------------------------------------ view */

  const SUGGESTIONS = ["Explain this project's structure", "Find and fix a bug in the last change", "Plan a new feature with me"]
  const LEAD_CHIPS = ["@verifier check it", "status?", "stop the swarm"]
  const drafts = new Map() // sessionId -> unsent composer text (kept across session switches)

  function mount(root, route) {
    const st = {
      id: null,
      gen: 0,
      session: null,
      running: false,
      messages: [],
      rendered: new Map(), // id -> { sig, el }
      pending: [], // optimistic user bubbles: { text, el, at, seenCount }
      open: new Set(), // expanded keys: thoughts, tool cards, groups, show-more
      timer: null,
      loaded: false,
      sending: false,
      lastTotal: 0,
    }
    const offs = []

    /* --- header */
    // data-dup-title: the phone top bar already shows this session's title, so CSS may shrink this one there.
    const titleBtn = el("button", { type: "button", class: "chat-title", title: "Rename session", "aria-label": "Rename session", "data-dup-title": "true" })
    const titleText = el("span", { class: "chat-title-text", text: "…" })
    titleBtn.append(titleText, el("span", { class: "chat-title-edit", html: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/>', 13) }))
    const tag = el("span", { class: "chat-tag", hidden: true })
    const modelSlot = el("div", { class: "chat-model" })
    const stopBtn = el("button", { type: "button", class: "btn btn-sm chat-stop", hidden: true, "aria-label": "Stop" }, el("span", { class: "chat-stop-icon", html: IC.stop }), el("span", { text: "Stop" }))
    const head = el("div", { class: "chat-head" }, el("div", { class: "chat-head-main" }, titleBtn, tag), el("div", { class: "chat-head-side" }, modelSlot, stopBtn))

    /* --- list */
    const list = el("div", { class: "chat-list", role: "log", "aria-live": "polite", "aria-relevant": "additions" })
    const working = el("div", { class: "chat-working", hidden: true, "aria-label": "Working" }, el("span", { class: "chat-working-dots" }, el("i"), el("i"), el("i")), el("span", { class: "chat-working-text", text: "Working" }))
    const emptyBox = el("div", { class: "chat-empty", hidden: true })
    const loading = el("div", { class: "chat-loading" }, el("div", { class: "skeleton chat-sk chat-sk-r" }), el("div", { class: "skeleton chat-sk" }), el("div", { class: "skeleton chat-sk chat-sk-short" }))
    const scroller = el("div", { class: "chat-scroll scroll" }, el("div", { class: "chat-inner" }, loading, emptyBox, list, working))
    const newPill = el("button", { type: "button", class: "chat-newpill", hidden: true }, el("span", { html: IC.down }), el("span", { text: "New" }))

    /* --- composer */
    const chips = el("div", { class: "chat-chips", hidden: true, role: "toolbar", "aria-label": "Quick messages" })
    const input = el("textarea", { class: "textarea chat-input", rows: "1", placeholder: "Message", "aria-label": "Message", enterkeyhint: coarse() ? "enter" : "send", autocomplete: "off" })
    const sendBtn = el("button", { type: "button", class: "btn btn-primary btn-icon chat-send", "aria-label": "Send", disabled: true, html: IC.send })
    const hint = el("div", { class: "chat-hint", "aria-hidden": "true" })
    const composer = el("div", { class: "chat-composer" }, input, sendBtn)
    const dock = el("div", { class: "chat-dock" }, chips, composer, hint)

    const view = el("div", { class: "chat" }, head, el("div", { class: "chat-body" }, scroller, newPill), dock)
    root.appendChild(view)

    /* --- scrolling */
    const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 96
    const toBottom = (smooth) => {
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: smooth && !reduced() ? "smooth" : "auto" })
      newPill.hidden = true
    }
    const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches
    scroller.addEventListener("scroll", () => {
      if (!newPill.hidden && nearBottom()) newPill.hidden = true
    }, { passive: true })
    newPill.addEventListener("click", () => toBottom(true))

    /* --- composer behaviour */
    const lineH = () => parseFloat(getComputedStyle(input).lineHeight) || 22
    function grow() {
      input.style.height = "auto"
      const cs = getComputedStyle(input)
      const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth)
      const max = lineH() * 6 + pad
      const h = Math.min(input.scrollHeight + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth), max)
      input.style.height = h + "px"
      input.style.overflowY = input.scrollHeight + 2 > max ? "auto" : "hidden"
      sendBtn.disabled = !input.value.trim() || st.sending
    }
    function updateHint() {
      hint.textContent = coarse() ? "" : "Enter to send · Shift+Enter for a new line"
      hint.hidden = coarse()
    }
    input.addEventListener("input", () => {
      grow()
      if (st.id) drafts.set(st.id, input.value)
    })
    input.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" || ev.isComposing || ev.keyCode === 229) return
      if (ev.ctrlKey || ev.metaKey) {
        ev.preventDefault()
        send()
      } else if (!ev.shiftKey && !ev.altKey && !coarse()) {
        ev.preventDefault()
        send()
      }
    })
    input.addEventListener("focus", () => {
      // The phone keyboard shrinks the viewport: keep the latest message and the composer in view.
      const stick = nearBottom()
      setTimeout(() => {
        if (stick) toBottom(false)
        dock.scrollIntoView({ block: "end" })
      }, 260)
    })
    sendBtn.addEventListener("click", () => send())
    // Keep focus (and the phone keyboard) in the composer when tapping Send or a quick chip:
    // a blur would hide the keyboard, re-show the tab bar and shift the button under the finger.
    const keepFocus = (ev) => {
      if (document.activeElement === input) ev.preventDefault()
    }
    sendBtn.addEventListener("mousedown", keepFocus)
    chips.addEventListener("mousedown", keepFocus)
    function insertText(text) {
      const v = input.value
      const start = input.selectionStart ?? v.length
      const end = input.selectionEnd ?? v.length
      const before = v.slice(0, start)
      const pre = before && !/\s$/.test(before) ? " " : ""
      const after = v.slice(end)
      input.value = before + pre + text + (after && !/^\s/.test(after) ? " " : "") + after
      const pos = (before + pre + text).length
      input.focus()
      try {
        input.setSelectionRange(pos, pos)
      } catch {}
      grow()
      if (st.id) drafts.set(st.id, input.value)
    }

    if (window.visualViewport) {
      const vv = () => {
        if (document.activeElement === input) dock.scrollIntoView({ block: "end" })
      }
      window.visualViewport.addEventListener("resize", vv)
      offs.push(() => window.visualViewport.removeEventListener("resize", vv))
    }

    /* --- header actions */
    titleBtn.addEventListener("click", rename)
    stopBtn.addEventListener("click", async () => {
      if (!st.id) return
      stopBtn.disabled = true
      try {
        await S.api("interrupt", { method: "POST", body: { id: st.id } })
        toast("Stopped", "info")
        schedule(300)
      } catch (err) {
        toast(err.message || "Couldn't stop", "error")
      } finally {
        stopBtn.disabled = false
      }
    })

    function rename() {
      if (!st.id || typeof S.sheet !== "function") return
      const id = st.id
      const field = el("input", { class: "input chat-rename-input", type: "text", maxlength: "200", "aria-label": "Session title", autocomplete: "off" })
      field.value = (st.session && st.session.title) || ""
      const save = async () => {
        const title = field.value.trim()
        if (!title) {
          field.focus()
          return false
        }
        try {
          await S.api("session", { method: "POST", body: { id, title } })
          if (st.id === id) {
            st.session = { ...(st.session || {}), title }
            renderHead()
          }
          if (S.setTitle) S.setTitle(id, title)
          const sessions = S.store && S.store.get("sessions")
          if (Array.isArray(sessions)) S.store.set("sessions", sessions.map((s) => (s.id === id ? { ...s, title } : s)))
          toast("Renamed", "success")
        } catch (err) {
          toast(err.message || "Couldn't rename", "error")
          return false
        }
      }
      field.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault()
          Promise.resolve(save()).then((r) => r !== false && sheet && sheet.close())
        }
      })
      const sheet = S.sheet({
        title: "Rename session",
        body: el("div", { class: "chat-rename" }, field),
        actions: [
          { label: "Cancel", kind: "ghost" },
          { label: "Save", kind: "primary", onClick: save },
        ],
      })
      setTimeout(() => {
        field.focus()
        field.select()
      }, 60)
    }

    function currentModel() {
      const s = st.session || {}
      if (s.model) return typeof s.model === "string" ? s.model : [s.model.providerID, s.model.id || s.model.modelID].filter(Boolean).join("/")
      const b = S.boot || {}
      if (s.swarm === "lead" || st.id === b.lead) return b.leadModel || b.defaultModel || ""
      return b.defaultModel || ""
    }

    function renderModel() {
      modelSlot.textContent = ""
      const id = st.id
      const onChange = async (model) => {
        if (!model || st.id !== id) return
        try {
          await S.api("model", { method: "POST", body: { id, model } })
          st.session = { ...(st.session || {}), model }
          toast(`Model: ${modelName(model)}`, "success")
        } catch (err) {
          toast(err.message || "Couldn't switch model", "error")
          renderModel()
        }
      }
      let picker = null
      if (typeof S.modelPicker === "function") {
        try {
          picker = S.modelPicker({ value: currentModel(), onChange })
        } catch (err) {
          console.warn("chat: model picker failed", err)
        }
      }
      if (!picker) {
        // Local fallback: a plain select over the boot models.
        picker = el("select", { class: "select chat-model-select", "aria-label": "Model" })
        for (const m of (S.boot && S.boot.models) || []) {
          const o = el("option", { value: m.id, text: m.name })
          if (m.id === currentModel()) o.selected = true
          picker.appendChild(o)
        }
        picker.addEventListener("change", () => onChange(picker.value))
      }
      modelSlot.appendChild(picker)
    }

    function isLead() {
      const s = st.session || {}
      return s.swarm === "lead" || (!!S.boot && st.id === S.boot.lead)
    }

    function renderHead() {
      const s = st.session || {}
      const title = s.title || "New session"
      titleText.textContent = title
      if (s.title && S.setTitle) S.setTitle(st.id, title)
      if (isLead()) {
        tag.hidden = false
        tag.className = "chat-tag chat-tag-lead"
        tag.textContent = "swarm lead"
      } else if (s.swarm === "member") {
        tag.hidden = false
        tag.className = "chat-tag chat-tag-member"
        tag.textContent = "member: " + (s.member || "?")
      } else tag.hidden = true
      renderChips()
    }

    function renderChips() {
      chips.textContent = ""
      if (!isLead()) {
        chips.hidden = true
        return
      }
      const labels = LEAD_CHIPS.slice()
      const swarm = S.store && S.store.get("swarm")
      for (const m of (swarm && swarm.members) || []) {
        const c = "@" + m.name
        if (m.name && m.name !== "verifier" && labels.length < 8) labels.push(c)
      }
      for (const label of labels) chips.appendChild(el("button", { type: "button", class: "chip chat-chip", text: label, onclick: () => insertText(label) }))
      chips.hidden = false
    }
    if (S.store && S.store.on) {
      let lastNames = ""
      offs.push(
        S.store.on("swarm", (sw) => {
          const names = ((sw && sw.members) || []).map((m) => m.name).join(",")
          if (names !== lastNames) {
            lastNames = names
            if (isLead()) renderChips()
          }
        }),
      )
    }

    /* --- rendering */
    function renderEmpty() {
      emptyBox.textContent = ""
      emptyBox.append(
        el("div", { class: "chat-empty-icon", html: IC.chat }),
        el("div", { class: "chat-empty-title", text: isLead() ? "Steer the swarm" : "Start the conversation" }),
        el("div", { class: "chat-empty-sub", text: isLead() ? "Give the lead a goal. It plans the work and hands it to members." : "Ask anything about your project. Replies show up here as they arrive." }),
        el("div", { class: "chat-suggest" }, ...SUGGESTIONS.map((s) => el("button", { type: "button", class: "chip chat-chip chat-suggest-chip", onclick: () => insertText(s) }, el("span", { class: "chat-suggest-icon", html: IC.spark }), el("span", { text: s })))),
      )
    }

    function toggleKey(key, node, cls) {
      if (st.open.has(key)) st.open.delete(key)
      else st.open.add(key)
      node.classList.toggle(cls || "is-open", st.open.has(key))
    }

    function renderThought(text, key) {
      const open = st.open.has(key)
      const body = el("div", { class: "chat-thought-body", text })
      const btn = el("button", { type: "button", class: "chat-thought-btn", "aria-expanded": String(open) }, el("span", { class: "chat-chev", html: IC.chev }), el("span", { text: "Thought" }))
      const box = el("div", { class: "chat-thought" + (open ? " is-open" : "") }, btn, body)
      btn.addEventListener("click", () => {
        toggleKey(key, box)
        btn.setAttribute("aria-expanded", String(st.open.has(key)))
      })
      return box
    }

    function renderPre(label, text, key) {
      const clipped = clipText(text)
      const full = st.open.has(key)
      const pre = el("pre", { class: "chat-pre scroll", text: clipped && !full ? clipped : text })
      const wrap = el("div", { class: "chat-io" }, el("div", { class: "chat-io-label", text: label }), pre)
      if (clipped) {
        const more = el("button", { type: "button", class: "chat-more", text: full ? "Show less" : `Show more (${String(text).split("\n").length} lines)` })
        more.addEventListener("click", (ev) => {
          ev.stopPropagation()
          toggleKey(key, wrap, "is-full")
          const f = st.open.has(key)
          pre.textContent = f ? text : clipped
          more.textContent = f ? "Show less" : `Show more (${String(text).split("\n").length} lines)`
        })
        wrap.appendChild(more)
      }
      return wrap
    }

    function renderTool(p, key) {
      const state = toolState(p.status)
      const open = st.open.has(key)
      const summary = summarize(p.input)
      const btn = el(
        "button",
        { type: "button", class: "chat-tool-head", "aria-expanded": String(open) },
        el("span", { class: "chat-tool-icon", html: toolIcon(p.name) }),
        el("span", { class: "chat-tool-name", text: p.name || "tool" }),
        el("span", { class: "chat-tool-sum", text: summary }),
        el("span", { class: "chat-tool-dot chat-dot-" + state, title: p.status || state, role: "img", "aria-label": p.status || state }),
      )
      const card = el("div", { class: "chat-tool chat-tool-" + state + (open ? " is-open" : "") }, btn)
      let body = null
      const fill = () => {
        body = el("div", { class: "chat-tool-body" })
        const inp = pretty(p.input)
        if (inp) body.appendChild(renderPre("Input", inp, key + ":in"))
        if (p.output) body.appendChild(renderPre(state === "err" ? "Error" : "Output", p.output, key + ":out"))
        if (!inp && !p.output) body.appendChild(el("div", { class: "chat-io-empty", text: state === "run" ? "Running…" : "No output" }))
        card.appendChild(body)
      }
      if (open) fill()
      btn.addEventListener("click", () => {
        toggleKey(key, card)
        btn.setAttribute("aria-expanded", String(st.open.has(key)))
        if (st.open.has(key) && !body) fill()
      })
      return card
    }

    function renderToolRun(tools, msgId) {
      // tools: [{ p, idx }]. Three or more in a row fold into "+ N tools" with the latest one visible.
      const box = el("div", { class: "chat-tools" })
      if (tools.length < 3) {
        for (const t of tools) box.appendChild(renderTool(t.p, `${msgId}:${t.idx}`))
        return box
      }
      const key = `${msgId}:g${tools[0].idx}`
      const hidden = tools.slice(0, -1)
      const last = tools[tools.length - 1]
      const failed = hidden.some((t) => toolState(t.p.status) === "err")
      const names = [...new Set(hidden.map((t) => t.p.name || "tool"))].slice(0, 3).join(", ")
      const open = st.open.has(key)
      const inner = el("div", { class: "chat-group-body" })
      const label = el("span", { class: "chat-group-label" })
      const setLabel = () => (label.textContent = st.open.has(key) ? `Hide ${hidden.length} tools` : `+ ${hidden.length} tools`)
      setLabel()
      const btn = el(
        "button",
        { type: "button", class: "chat-group-btn", "aria-expanded": String(open) },
        el("span", { class: "chat-chev", html: IC.chev }),
        label,
        el("span", { class: "chat-group-names", text: names }),
        failed ? el("span", { class: "chat-tool-dot chat-dot-err", role: "img", "aria-label": "a tool failed" }) : null,
      )
      const group = el("div", { class: "chat-group" + (open ? " is-open" : "") }, btn, inner)
      const fill = () => {
        if (inner.childElementCount) return
        for (const t of hidden) inner.appendChild(renderTool(t.p, `${msgId}:${t.idx}`))
      }
      if (open) fill()
      btn.addEventListener("click", () => {
        toggleKey(key, group)
        btn.setAttribute("aria-expanded", String(st.open.has(key)))
        setLabel()
        if (st.open.has(key)) fill()
      })
      box.append(group, renderTool(last.p, `${msgId}:${last.idx}`))
      return box
    }

    function metaLine(m) {
      const bits = []
      if (m.agent) bits.push(m.agent)
      if (m.model) bits.push(modelName(m.model))
      const t = ago(m.time)
      if (t) bits.push(t === "now" ? "now" : t + " ago")
      return bits.length ? el("div", { class: "chat-meta", text: bits.join(" · "), title: fullTime(m.time) }) : null
    }

    function renderMessage(m) {
      const parts = m.parts || []
      if (m.role === "user") {
        const text = textOf(m)
        const files = parts.filter((p) => p.type === "file")
        const node = el("div", { class: "chat-msg chat-msg-user", "data-id": m.id })
        if (files.length) node.appendChild(el("div", { class: "chat-files chat-files-user" }, files.map(fileChip)))
        if (text) node.appendChild(el("div", { class: "chat-bubble", text }))
        const t = ago(m.time)
        if (t) node.appendChild(el("div", { class: "chat-meta", text: t === "now" ? "now" : t + " ago" }))
        return node
      }
      if (m.role === "system") {
        return el("div", { class: "chat-msg chat-msg-system", "data-id": m.id }, el("div", { class: "chat-system", text: oneLine(textOf(m) || "System", 300) }))
      }
      const node = el("div", { class: "chat-msg chat-msg-assistant", "data-id": m.id })
      let i = 0
      while (i < parts.length) {
        const p = parts[i]
        if (p.type === "tool") {
          const run = []
          while (i < parts.length && parts[i].type === "tool") run.push({ p: parts[i], idx: i++ })
          node.appendChild(renderToolRun(run, m.id))
          continue
        }
        if (p.type === "file") {
          const run = []
          while (i < parts.length && parts[i].type === "file") run.push(parts[i++])
          node.appendChild(el("div", { class: "chat-files" }, run.map(fileChip)))
          continue
        }
        if (p.type === "reasoning") node.appendChild(renderThought(p.text || "", `${m.id}:${i}`))
        else if (p.type === "text" && p.text) node.appendChild(el("div", { class: "chat-prose md", html: md(p.text) }))
        i++
      }
      if (!node.childElementCount) node.appendChild(el("div", { class: "chat-prose chat-muted", text: "…" }))
      const meta = metaLine(m)
      if (meta) node.appendChild(meta)
      return node
    }

    function fileChip(p) {
      return el("span", { class: "chip chat-file", title: p.name || "file" }, el("span", { html: IC.clip }), el("span", { class: "chat-file-name", text: String(p.name || "file").split("/").pop() }))
    }

    function render(messages) {
      const stick = nearBottom()
      const prevH = scroller.scrollHeight
      let appended = false
      const seen = new Set()
      let prev = null
      for (const m of messages) {
        if (!m || m.id == null) continue
        const id = String(m.id)
        seen.add(id)
        const sig = messageSig(m)
        let rec = st.rendered.get(id)
        if (!rec || rec.sig !== sig) {
          const node = renderMessage(m)
          if (rec) rec.el.replaceWith(node)
          else appended = true
          rec = { sig, el: node }
          st.rendered.set(id, rec)
        }
        const want = prev ? prev.nextSibling : list.firstChild
        if (want !== rec.el) list.insertBefore(rec.el, want)
        prev = rec.el
      }
      for (const [id, rec] of st.rendered) {
        if (!seen.has(id)) {
          rec.el.remove()
          st.rendered.delete(id)
        }
      }
      // Optimistic bubbles: drop the ones the server now echoes back.
      const users = messages.filter((m) => m.role === "user")
      st.pending = st.pending.filter((pd) => {
        const echoed = users.length > pd.seenCount && users.slice(pd.seenCount).some((u) => textOf(u) === pd.text.trim())
        if (echoed || Date.now() - pd.at > 60000) {
          pd.el.remove()
          return false
        }
        list.appendChild(pd.el)
        return true
      })
      updateStatus()
      if (stick) toBottom(false)
      else if (appended || scroller.scrollHeight > prevH + 4) newPill.hidden = false
    }

    function updateStatus() {
      const empty = !st.messages.length && !st.pending.length
      if (st.loaded) loading.hidden = true
      emptyBox.hidden = !(st.loaded && empty)
      if (!emptyBox.hidden && !emptyBox.childElementCount) renderEmpty()
      const busy = st.running || st.pending.length > 0
      working.hidden = !busy
      if (busy) {
        let label = "Working"
        const last = st.messages[st.messages.length - 1]
        if (last && last.role === "assistant") {
          const tool = [...(last.parts || [])].reverse().find((p) => p.type === "tool" && toolState(p.status) === "run")
          if (tool) label = `Running ${tool.name || "tool"}`
          else if ((last.parts || []).some((p) => p.type === "text")) label = "Writing"
        } else if (!st.running) label = "Sending"
        working.querySelector(".chat-working-text").textContent = label
      }
      stopBtn.hidden = !st.running
      view.classList.toggle("is-running", st.running)
    }

    /* --- polling */
    function schedule(ms) {
      clearTimeout(st.timer)
      st.timer = null
      if (!st.id) return
      if (document.hidden) return // resumed by visibilitychange
      st.timer = setTimeout(poll, ms)
    }
    async function poll() {
      const id = st.id
      const gen = st.gen
      if (!id) return
      let res
      try {
        res = await S.api(`messages?id=${encodeURIComponent(id)}&limit=300`)
      } catch (err) {
        if (gen !== st.gen) return
        if (!st.loaded) {
          st.loaded = true
          loading.hidden = true
          emptyBox.hidden = false
          emptyBox.textContent = ""
          emptyBox.append(el("div", { class: "chat-empty-title", text: "Couldn't load this session" }), el("div", { class: "chat-empty-sub", text: err.message || "" }))
        }
        schedule(6000)
        return
      }
      if (gen !== st.gen) return
      const firstLoad = !st.loaded
      st.loaded = true
      if (firstLoad) emptyBox.textContent = ""
      st.messages = Array.isArray(res.messages) ? res.messages : []
      st.running = !!res.running
      render(st.messages)
      if (firstLoad) toBottom(false)
      schedule(st.running || st.pending.length ? 1500 : 6000)
    }
    const onVis = () => {
      if (!document.hidden && st.id) {
        clearTimeout(st.timer)
        poll()
      } else clearTimeout(st.timer)
    }
    document.addEventListener("visibilitychange", onVis)
    offs.push(() => document.removeEventListener("visibilitychange", onVis))

    async function loadSession(id) {
      const gen = st.gen
      try {
        const res = await S.api(`session?id=${encodeURIComponent(id)}`)
        if (gen !== st.gen) return
        st.session = res.session || { id }
        // Fill gaps from the nav's session list (it may know the title when this endpoint does not).
        const cached = ((S.store && S.store.get("sessions")) || []).find((s) => s.id === id)
        if (cached) {
          if (cached.title && (!st.session.title || st.session.title === "Untitled")) st.session.title = cached.title
          for (const k of ["model", "swarm", "member", "parentID"]) if (st.session[k] == null && cached[k] != null) st.session[k] = cached[k]
        }
      } catch {
        if (gen !== st.gen) return
        const cached = ((S.store && S.store.get("sessions")) || []).find((s) => s.id === id)
        st.session = cached || { id }
      }
      renderHead()
      renderModel()
      if (st.loaded && !st.messages.length) renderEmpty()
    }

    /* --- send */
    async function send() {
      const text = input.value
      if (!text.trim() || !st.id || st.sending) return
      const id = st.id
      st.sending = true
      input.value = ""
      drafts.delete(id)
      grow()
      const bubble = el("div", { class: "chat-msg chat-msg-user is-pending" }, el("div", { class: "chat-bubble", text: text.trim() }))
      const pd = { text, el: bubble, at: Date.now(), seenCount: st.messages.filter((m) => m.role === "user").length }
      st.pending.push(pd)
      list.appendChild(bubble)
      updateStatus()
      toBottom(true)
      try {
        await S.api("prompt", { method: "POST", body: { id, text } })
        if (st.id === id) schedule(700)
      } catch (err) {
        st.pending = st.pending.filter((x) => x !== pd)
        bubble.remove()
        toast(err.message || "Message not sent", "error")
        if (st.id === id) {
          if (!input.value.trim()) input.value = text
          else drafts.set(id, text + "\n" + input.value)
          grow()
          updateStatus()
        } else drafts.set(id, text)
      } finally {
        st.sending = false
        grow()
      }
    }

    /* --- session switching */
    function open(id) {
      if (!id || id === st.id) return
      st.gen++
      clearTimeout(st.timer)
      st.id = id
      st.session = null
      st.running = false
      st.messages = []
      st.loaded = false
      st.sending = false
      for (const pd of st.pending) pd.el.remove()
      st.pending = []
      st.rendered.clear()
      st.open.clear()
      list.textContent = ""
      emptyBox.textContent = ""
      emptyBox.hidden = true
      loading.hidden = false
      working.hidden = true
      stopBtn.hidden = true
      newPill.hidden = true
      titleText.textContent = ((S.store && S.store.get("sessions")) || []).find((s) => s.id === id)?.title || "…"
      input.disabled = false
      input.value = drafts.get(id) || ""
      grow()
      loadSession(id)
      poll()
    }

    updateHint()
    grow()
    open(route && route.id ? route.id : S.boot && S.boot.lead)
    if (!st.id) {
      loading.hidden = true
      emptyBox.hidden = false
      emptyBox.append(el("div", { class: "chat-empty-icon", html: IC.chat }), el("div", { class: "chat-empty-title", text: "No session selected" }), el("div", { class: "chat-empty-sub", text: "Pick a session from the list or start a new one." }))
      input.disabled = true
    }
    if (!coarse() && st.id) setTimeout(() => input.focus({ preventScroll: true }), 50)

    api.open = open
    return () => {
      st.gen++
      clearTimeout(st.timer)
      st.timer = null
      st.id = null
      for (const off of offs) {
        try {
          typeof off === "function" && off()
        } catch {}
      }
      api.open = null
      view.remove()
    }
  }

  const api = { open: null }

  S.registerView("chat", {
    title: "Chats",
    icon: svg('<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 4v-4A2.5 2.5 0 0 1 3 13.5z"/>', 24),
    mount,
    update(route) {
      if (route && route.id && api.open) api.open(route.id)
    },
  })
})()
