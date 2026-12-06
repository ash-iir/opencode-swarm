/* Swarm Studio nav: projects and sessions (sidebar on desktop, drawer on phone).
   New session, new / open / forget project, search, rename / archive / delete.
   Publishes Studio.store "sessions" and "projects". */
(function () {
  "use strict"
  const S = window.Studio
  if (!S || typeof S.registerNav !== "function") return

  /* ------------------------------------------------------------------ helpers */

  const doc = document
  function el(tag, attrs, ...children) {
    const n = doc.createElement(tag)
    if (attrs)
      for (const k in attrs) {
        const v = attrs[k]
        if (v == null || v === false) continue
        if (k === "class") n.className = v
        else if (k === "text") n.textContent = v
        else if (k === "html") n.innerHTML = v
        else if (k.startsWith("on") && typeof v === "function") n.addEventListener(k.slice(2).toLowerCase(), v)
        else if (k === "value" || k === "disabled" || k === "checked") n[k] = v
        else n.setAttribute(k, v === true ? "" : String(v))
      }
    for (const c of children.flat(Infinity)) {
      if (c == null || c === false || c === true) continue
      n.appendChild(c instanceof Node ? c : doc.createTextNode(String(c)))
    }
    return n
  }
  const svg = (d) =>
    `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
  const I = {
    plus: svg('<path d="M12 5v14M5 12h14"/>'),
    search: svg('<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/>'),
    close: svg('<path d="M6 6l12 12M18 6 6 18"/>'),
    chevron: svg('<path d="m9 6 6 6-6 6"/>'),
    folder: svg('<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/>'),
    folderOpen: svg('<path d="M3.5 17V7.5a2 2 0 0 1 2-2h4l2 2.2h6a2 2 0 0 1 2 2v1.3"/><path d="M3.5 17l2.3-5.6a1.5 1.5 0 0 1 1.4-.9H20a1 1 0 0 1 .9 1.4L18.6 17.6a2 2 0 0 1-1.8 1.4H5.4a1.9 1.9 0 0 1-1.9-2Z"/>'),
    folderPlus: svg('<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/><path d="M12 11v5M9.5 13.5h5"/>'),
    more: svg('<circle cx="5.5" cy="12" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><circle cx="18.5" cy="12" r="1.3" fill="currentColor"/>'),
    pencil: svg('<path d="M14.5 5.5l4 4L8 20H4v-4Z"/><path d="M13 7l4 4"/>'),
    archive: svg('<rect x="3.5" y="4.5" width="17" height="4" rx="1.2"/><path d="M5 8.5V18a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 18V8.5M10 12.5h4"/>'),
    unarchive: svg('<rect x="3.5" y="4.5" width="17" height="4" rx="1.2"/><path d="M5 8.5V18a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 18V8.5M12 17v-5M9.8 14l2.2-2.2 2.2 2.2"/>'),
    trash: svg('<path d="M4.5 7h15M9.5 7V5h5v2M6.5 7l.8 12a1.5 1.5 0 0 0 1.5 1.4h6.4a1.5 1.5 0 0 0 1.5-1.4l.8-12"/>'),
    forget: svg('<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/><path d="M9.5 13.5h5"/>'),
    gear: svg('<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>'),
    chat: svg('<path d="M20 12.5a7.5 7.5 0 0 1-11.2 6.5L4 20l1.1-4.3A7.5 7.5 0 1 1 20 12.5Z"/>'),
    copy: svg('<rect x="8.5" y="8.5" width="11" height="11" rx="2.5"/><path d="M15.5 8.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7.5a2 2 0 0 0 2 2h2.5"/>'),
    lead: `<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M12 2.8 20 7.4v9.2L12 21.2 4 16.6V7.4Z" fill="currentColor"/></svg>`,
  }

  function toMs(v) {
    if (v == null || v === "") return 0
    if (typeof v === "number") return v < 1e12 ? v * 1000 : v
    let t = Date.parse(v)
    if (Number.isNaN(t)) {
      // Tolerate "Sun 2026-12-06 6:50 PM CET (UTC+01:00)" style strings.
      const m = String(v).match(/(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?.*?UTC([+-]\d{2}):?(\d{2})/i)
      if (m) {
        let hr = Number(m[2])
        if (m[5]) hr = (hr % 12) + (m[5].toUpperCase() === "PM" ? 12 : 0)
        t = Date.parse(`${m[1]}T${String(hr).padStart(2, "0")}:${m[3]}:${m[4] || "00"}${m[6]}:${m[7]}`)
      }
    }
    return Number.isNaN(t) ? 0 : t
  }
  const ago = (v) => {
    const t = toMs(v)
    return t ? S.ago(t) : ""
  }
  function middle(text, max) {
    const s = String(text || "")
    if (s.length <= max) return s
    const keep = max - 1
    const head = Math.ceil(keep * 0.4)
    return s.slice(0, head) + "…" + s.slice(s.length - (keep - head))
  }
  const baseName = (dir) => String(dir || "").replace(/\/+$/, "").split("/").pop() || dir || "Project"
  const finePointer = () => window.matchMedia("(hover: hover) and (pointer: fine)").matches
  const isPhone = () => (typeof S.isPhone === "function" ? S.isPhone() : !window.matchMedia("(min-width: 900px)").matches)
  const NAME_RE = /^[A-Za-z0-9._ -]+$/

  const LS = "swarm-studio.nav."
  function lsGet(key, fallback) {
    try {
      const v = localStorage.getItem(LS + key)
      return v == null ? fallback : JSON.parse(v)
    } catch {
      return fallback
    }
  }
  try {
    localStorage.removeItem(LS + "forgotten") // older builds hid forgotten projects here; the server keeps the list now
  } catch {}
  function lsSet(key, value) {
    try {
      localStorage.setItem(LS + key, JSON.stringify(value))
    } catch {}
  }

  function field(label, control, hint) {
    return el("label", { class: "nav-field" }, el("span", { class: "nav-field-label", text: label }), control, hint || null)
  }

  /* ------------------------------------------------------------------ nav */

  function mount(root) {
    const boot = S.boot || {}
    const state = {
      projects: null, // null = loading
      root: "",
      sessions: new Map(), // id -> session (top level, members, archived; every loaded one)
      loaded: false,
      error: null,
      query: "",
      results: null, // search results, null when not searching
      searching: false,
      open: new Set(lsGet("open", [])), // expanded project dirs
      closed: new Set(lsGet("closed", [])), // explicitly collapsed (current project is open by default)
      showAll: new Set(),
      memberOpen: new Map(), // lead id -> explicitly expanded / collapsed
      archivedOpen: false,
    }
    let disposed = false
    let pop = null // open desktop popover menu
    let pendingRender = false
    let timer = null
    let searchTimer = null
    let searchSeq = 0
    let loadSeq = 0
    let lastLoadSig = ""
    let visible = true

    const route = () => S.store.get("route") || S.route || {}
    const activeId = () => {
      const r = route()
      return r.view === "chat" ? r.id : null
    }

    /* ---- skeleton DOM */
    const newBtn = el(
      "button",
      { type: "button", class: "btn btn-primary nav-new", onclick: () => newSession() },
      el("span", { class: "nav-new-icon", html: I.plus }),
      el("span", { text: "New session" }),
    )
    const search = el("input", {
      type: "search",
      class: "input nav-search-input",
      placeholder: "Search sessions",
      "aria-label": "Search sessions",
      autocomplete: "off",
      enterkeyhint: "search",
      spellcheck: "false",
    })
    const clearBtn = el("button", { type: "button", class: "btn btn-icon btn-ghost nav-search-clear", "aria-label": "Clear search", html: I.close, hidden: true })
    const top = el("div", { class: "nav-top" }, newBtn, el("div", { class: "nav-search" }, el("span", { class: "nav-search-icon", html: I.search }), search, clearBtn))
    const body = el("div", { class: "nav-body" })
    const foot = el("div", { class: "nav-foot" })
    const wrap = el("div", { class: "nav" }, top, body, foot)
    root.appendChild(wrap)
    renderFoot()
    render()

    /* ---- search */
    search.addEventListener("input", () => {
      clearBtn.hidden = !search.value
      clearTimeout(searchTimer)
      searchTimer = setTimeout(runSearch, 250)
    })
    search.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && search.value) {
        ev.stopPropagation()
        ev.preventDefault()
        clearSearch()
      } else if (ev.key === "Enter") {
        clearTimeout(searchTimer)
        runSearch()
        const first = body.querySelector(".nav-row")
        if (first && ev.target === search && state.results && state.results.length === 1) first.click()
      }
    })
    clearBtn.addEventListener("click", () => {
      clearSearch()
      search.focus()
    })
    function clearSearch() {
      search.value = ""
      clearBtn.hidden = true
      clearTimeout(searchTimer)
      state.query = ""
      state.results = null
      state.searching = false
      render()
    }
    async function runSearch() {
      const q = search.value.trim()
      state.query = q
      if (!q) {
        state.results = null
        state.searching = false
        render()
        return
      }
      const seq = ++searchSeq
      state.searching = true
      if (!state.results) render()
      try {
        const d = await S.api(`sessions?search=${encodeURIComponent(q)}&limit=60`)
        if (disposed || seq !== searchSeq) return
        state.results = (d && d.sessions) || []
      } catch (err) {
        if (disposed || seq !== searchSeq) return
        state.results = []
        S.toast(err.message || "Search failed", "error")
      }
      state.searching = false
      render()
    }

    /* ---- data */
    function isOpen(dir) {
      if (state.closed.has(dir)) return false
      if (state.open.has(dir)) return true
      const p = state.projects && state.projects.find((x) => x.directory === dir)
      if (p && p.current) return true
      // The project holding the active session opens by itself.
      const a = state.sessions.get(activeId())
      return !!(a && a.directory === dir)
    }
    function saveOpen() {
      lsSet("open", [...state.open])
      lsSet("closed", [...state.closed])
    }

    async function load() {
      const seq = ++loadSeq
      try {
        const [pd, sd] = await Promise.all([S.api("projects"), S.api("sessions?limit=200")])
        if (disposed || seq !== loadSeq) return
        const projects = (pd && pd.projects) || []
        const map = new Map()
        for (const s of (sd && sd.sessions) || []) map.set(s.id, s)
        // Expanded projects get their own complete list (the global list is capped).
        const dirs = projects.filter((p) => isOpen(p.directory) && p.sessions > 0).map((p) => p.directory)
        const extra = await Promise.all(dirs.map((d) => S.api(`sessions?limit=200&directory=${encodeURIComponent(d)}`).catch(() => null)))
        if (disposed || seq !== loadSeq) return
        for (const r of extra) for (const s of (r && r.sessions) || []) map.set(s.id, s)
        // A poll that changed nothing must not rebuild the whole list (slow phones, open menus, scroll).
        const sig = JSON.stringify([projects, (pd && pd.root) || "", [...map.values()]])
        if (state.loaded && !state.error && sig === lastLoadSig) return
        lastLoadSig = sig
        state.projects = projects
        state.root = (pd && pd.root) || ""
        state.sessions = map
        state.loaded = true
        state.error = null
        publish()
      } catch (err) {
        if (disposed || seq !== loadSeq) return
        state.error = err.message || String(err)
        if (!state.projects) state.projects = []
      }
      render()
    }
    function publish() {
      const list = [...state.sessions.values()].sort((a, b) => toMs(b.updated) - toMs(a.updated))
      S.store.set("sessions", list)
      S.store.set("projects", state.projects || [])
    }
    async function loadProject(dir) {
      try {
        const d = await S.api(`sessions?limit=200&directory=${encodeURIComponent(dir)}`)
        if (disposed) return
        for (const s of (d && d.sessions) || []) state.sessions.set(s.id, s)
        publish()
        render()
      } catch {}
    }
    const refresh = () => load()

    function schedule() {
      clearInterval(timer)
      timer = setInterval(() => {
        if (!disposed && visible && !doc.hidden) load()
      }, 15000)
    }
    const onVis = () => {
      if (!doc.hidden && visible) load()
    }
    doc.addEventListener("visibilitychange", onVis)
    let io = null
    if (typeof IntersectionObserver === "function") {
      io = new IntersectionObserver((entries) => {
        const was = visible
        visible = entries.some((e) => e.isIntersecting)
        if (visible && !was) load()
      })
      io.observe(wrap)
    }

    /* ---- swarm live status */
    let memberSig = ""
    let liveBySession = new Map() // session id -> member (from the live swarm state)
    function onSwarm(st) {
      const members = (st && Array.isArray(st.members) && st.members) || []
      liveBySession = new Map()
      for (const m of members) if (m && m.sessionID) liveBySession.set(m.sessionID, m)
      const sig = members
        .map((m) => (m && m.sessionID) || (m && m.name) || "")
        .sort()
        .join(",")
      if (sig !== memberSig) {
        const first = memberSig === "" && !state.loaded
        memberSig = sig
        if (!first) load()
      }
      updateLive()
    }
    const memberState = (m) => (m && (m.state || m.status)) || ""
    const isWorking = (m) => {
      const s = memberState(m)
      return s === "working" || s === "retrying"
    }
    const needsYou = (m) => {
      const s = memberState(m)
      return s === "permission" || s === "needs-user" || s === "stuck"
    }
    function liveOf(s) {
      const m = liveBySession.get(s.id)
      if (m) return needsYou(m) ? "attn" : isWorking(m) ? "run" : ""
      if (s.swarm === "lead") {
        const kids = membersOf(s.id).map((k) => liveBySession.get(k.id)).filter(Boolean)
        if (kids.some(needsYou)) return "attn"
        if (kids.some(isWorking)) return "run"
      }
      return ""
    }
    function updateLive() {
      for (const row of body.querySelectorAll(".nav-row[data-id]")) {
        const s = state.sessions.get(row.dataset.id) || (state.results || []).find((x) => x.id === row.dataset.id)
        if (!s) continue
        row.dataset.live = liveOf(s)
        const badge = row.querySelector(".nav-mstate")
        const m = liveBySession.get(s.id)
        if (badge) {
          const st = memberState(m)
          badge.textContent = st ? st.replace("-", " ") : ""
          badge.className = `nav-mstate${st ? " is-" + st : ""}`
        }
      }
      for (const t of body.querySelectorAll(".nav-members-toggle[data-lead]")) {
        const kids = membersOf(t.dataset.lead)
        const working = kids.filter((k) => isWorking(liveBySession.get(k.id))).length
        const attn = kids.filter((k) => needsYou(liveBySession.get(k.id))).length
        const meta = t.querySelector(".nav-members-meta")
        if (meta) meta.textContent = attn ? `${attn} need you` : working ? `${working} working` : ""
        t.classList.toggle("is-attn", !!attn)
      }
    }

    /* ---- grouping */
    function membersOf(leadId) {
      const out = []
      for (const s of state.sessions.values()) if (!s.archived && s.parentID === leadId && s.id !== leadId) out.push(s)
      return out.sort((a, b) => String(a.member || a.title).localeCompare(String(b.member || b.title)))
    }
    function isNested(s) {
      if (!s.parentID) return false
      return state.sessions.has(s.parentID) || s.parentID === boot.lead
    }
    function topLevel(dir) {
      const list = []
      for (const s of state.sessions.values()) {
        if (s.archived || isNested(s)) continue
        if (s.swarm === "member" && s.parentID) continue
        if ((s.directory || boot.directory) === dir) list.push(s)
      }
      return list.sort((a, b) => (b.id === boot.lead) - (a.id === boot.lead) || toMs(b.updated) - toMs(a.updated))
    }
    function visibleProjects() {
      const projects = (state.projects || []).slice()
      // Sessions in folders the projects list doesn't know yet.
      const known = new Set(projects.map((p) => p.directory))
      for (const s of state.sessions.values()) {
        const d = s.directory
        if (d && !known.has(d) && !s.archived && !isNested(s)) {
          known.add(d)
          projects.push({ directory: d, name: baseName(d), current: false, sessions: 1, updated: s.updated, git: false })
        }
      }
      // The server leaves forgotten folders out; sessions living in one must not bring it back here.
      const forgotten = new Set(((S.store.get("settings") || {}).forgottenProjects) || [])
      return forgotten.size ? projects.filter((p) => p.current || !forgotten.has(p.directory)) : projects
    }

    /* ---- render */
    function render() {
      if (disposed) return
      // Don't yank rows out from under an open menu; redraw once it closes.
      if (pop) {
        pendingRender = true
        return
      }
      pendingRender = false
      const scroll = root.scrollTop
      body.textContent = ""
      if (state.results !== null || state.searching) renderSearch()
      else renderTree()
      root.scrollTop = scroll
      updateLive()
      markActive()
    }

    function skeleton(n) {
      const box = el("div", { class: "nav-skel", "aria-hidden": "true" })
      for (let i = 0; i < n; i++)
        box.appendChild(el("div", { class: "nav-skel-row" }, el("div", { class: "skeleton nav-skel-dot" }), el("div", { class: "skeleton nav-skel-line", style: `width:${[72, 54, 64, 46, 58][i % 5]}%` })))
      return box
    }

    function renderTree() {
      const head = el(
        "div",
        { class: "nav-sec" },
        el("span", { class: "nav-sec-title", text: "Projects" }),
        el("button", { type: "button", class: "btn btn-icon btn-ghost nav-sec-btn", "aria-label": "Open folder", title: "Open folder", html: I.folderOpen, onclick: () => projectSheet("open") }),
        el("button", { type: "button", class: "btn btn-icon btn-ghost nav-sec-btn", "aria-label": "New project", title: "New project", html: I.folderPlus, onclick: () => projectSheet("new") }),
      )
      body.appendChild(head)
      if (!state.loaded) {
        if (state.error) body.appendChild(errorBox())
        else {
          body.appendChild(el("div", { class: "nav-skel-head" }, el("div", { class: "skeleton nav-skel-title" })))
          body.appendChild(skeleton(5))
          body.appendChild(el("div", { class: "nav-skel-head" }, el("div", { class: "skeleton nav-skel-title short" })))
          body.appendChild(skeleton(2))
        }
        return
      }
      if (state.error) body.appendChild(el("div", { class: "nav-warn", role: "status" }, el("span", { text: "Couldn't refresh. " }), el("button", { type: "button", class: "nav-link", text: "Retry", onclick: refresh })))
      const projects = visibleProjects()
      if (!projects.length) {
        body.appendChild(
          empty(I.folder, "No projects yet", "Create a project or open a folder to get started.", el("button", { type: "button", class: "btn btn-sm btn-primary", text: "New project", onclick: () => projectSheet("new") })),
        )
      }
      for (const p of projects) body.appendChild(projectGroup(p))
      const archived = [...state.sessions.values()].filter((s) => s.archived && !(s.parentID && state.sessions.has(s.parentID)))
      if (archived.length) body.appendChild(archivedGroup(archived))
    }

    function projectGroup(p) {
      const dir = p.directory
      const open = isOpen(dir)
      const list = topLevel(dir)
      const count = Math.max(list.length, p.sessions || 0)
      const toggle = el(
        "button",
        {
          type: "button",
          class: "nav-proj-toggle",
          "aria-expanded": String(open),
          title: dir,
          onclick() {
            if (isOpen(dir)) {
              state.open.delete(dir)
              state.closed.add(dir)
            } else {
              state.closed.delete(dir)
              state.open.add(dir)
              loadProject(dir)
            }
            saveOpen()
            render()
          },
        },
        el("span", { class: "nav-chev", html: I.chevron }),
        el("span", { class: "nav-proj-name", text: p.name || baseName(dir) }),
        p.current ? el("span", { class: "nav-here", text: "current" }) : null,
        el("span", { class: "nav-count", text: count ? String(count) : "" }),
      )
      const add = el("button", { type: "button", class: "btn btn-icon btn-ghost nav-proj-btn nav-proj-add", "aria-label": `New session in ${p.name}`, title: "New session here", html: I.plus, onclick: () => newSession(dir) })
      const menu = el("button", {
        type: "button",
        class: "btn btn-icon btn-ghost nav-proj-btn",
        "aria-label": `${p.name} options`,
        "aria-haspopup": "menu",
        html: I.more,
        onclick: (ev) => actions(ev.currentTarget, p.name || baseName(dir), projectActions(p)),
      })
      const head = el("div", { class: "nav-proj-head" }, toggle, el("span", { class: "nav-proj-tools" }, add, menu))
      const sec = el("section", { class: `nav-proj${open ? " is-open" : ""}${p.current ? " is-current" : ""}`, "data-dir": dir }, head)
      if (!open) return sec
      const listEl = el("div", { class: "nav-list", role: "list" })
      if (!list.length) {
        if (p.sessions > 0 && !state.sessions.size) listEl.appendChild(skeleton(Math.min(3, p.sessions)))
        else
          listEl.appendChild(
            el(
              "div",
              { class: "nav-none" },
              el("span", { text: "No sessions yet" }),
              el("button", { type: "button", class: "nav-link", text: "Start one", onclick: () => newSession(dir) }),
            ),
          )
      }
      const limit = state.showAll.has(dir) ? Infinity : 6
      const activeLead = (() => {
        const a = state.sessions.get(activeId())
        return a && a.parentID
      })()
      list.forEach((s, i) => {
        if (i >= limit && s.id !== activeId() && s.id !== activeLead) return
        listEl.appendChild(sessionItem(s))
        if (s.swarm === "lead" || membersOf(s.id).length) listEl.appendChild(membersBlock(s))
      })
      if (list.length > limit) {
        listEl.appendChild(
          el("button", {
            type: "button",
            class: "nav-more-btn",
            text: `Show ${list.length - limit} more`,
            onclick() {
              state.showAll.add(dir)
              render()
            },
          }),
        )
      }
      sec.appendChild(listEl)
      return sec
    }

    function membersBlock(lead) {
      const kids = membersOf(lead.id)
      if (!kids.length) return null
      const a = activeId()
      const explicit = state.memberOpen.get(lead.id)
      const open = explicit !== undefined ? explicit : kids.some((k) => k.id === a)
      const box = el("div", { class: `nav-members${open ? " is-open" : ""}` })
      box.appendChild(
        el(
          "button",
          {
            type: "button",
            class: "nav-members-toggle",
            "data-lead": lead.id,
            "aria-expanded": String(open),
            onclick() {
              state.memberOpen.set(lead.id, !open)
              render()
            },
          },
          el("span", { class: "nav-chev", html: I.chevron }),
          el("span", { class: "nav-members-label", text: `${kids.length} member${kids.length === 1 ? "" : "s"}` }),
          el("span", { class: "nav-members-meta" }),
        ),
      )
      if (open) {
        const list = el("div", { class: "nav-members-list", role: "list" })
        for (const k of kids) list.appendChild(sessionItem(k, { member: true }))
        box.appendChild(list)
      }
      return box
    }

    function sessionItem(s, opts) {
      const o = opts || {}
      const live = liveBySession.get(s.id)
      const role = (live && live.role) || null
      const name = o.member ? s.member || String(s.title || "").replace(/^swarm\s*·\s*/, "") || s.title : s.title || "Untitled"
      const lead = s.swarm === "lead"
      const row = el(
        "a",
        {
          class: `nav-row${o.member ? " is-member" : ""}${lead ? " is-lead" : ""}`,
          href: `#/chat/${encodeURIComponent(s.id)}`,
          "data-id": s.id,
          draggable: "false",
          title: o.sub ? undefined : name,
        },
        el(
          "span",
          { class: "nav-row-icon", "aria-hidden": "true" },
          lead ? el("span", { class: "nav-lead", html: I.lead }) : o.member ? el("span", { class: "nav-role", style: `--c:${S.roleColor(role)}` }) : el("span", { class: "nav-bullet" }),
          el("span", { class: "nav-live" }),
        ),
        el(
          "span",
          { class: "nav-row-main" },
          el("span", { class: "nav-row-title" }, el("span", { class: "nav-row-text", text: name }), lead ? el("span", { class: "nav-tag", text: "lead" }) : null),
          o.sub ? el("span", { class: "nav-row-sub", text: o.sub }) : null,
        ),
        o.member ? el("span", { class: "nav-mstate" }) : null,
        el("span", { class: "nav-time", text: ago(s.updated) }),
      )
      row.addEventListener("click", (ev) => {
        if (row._suppress) {
          ev.preventDefault()
          row._suppress = false
          return
        }
        if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button) return
        ev.preventDefault()
        S.go({ view: "chat", id: s.id })
        S.closeDrawer()
      })
      const open = (anchor) => actions(anchor, name, sessionActions(s, name))
      row.addEventListener("contextmenu", (ev) => {
        ev.preventDefault()
        if (Date.now() - (row._lp || 0) < 800) return
        row._lp = Date.now()
        open(more)
      })
      longPress(row, () => {
        if (Date.now() - (row._lp || 0) < 800) return
        row._lp = Date.now()
        open(more)
      })
      const more = el("button", {
        type: "button",
        class: "btn btn-icon btn-ghost nav-row-more",
        "aria-label": `Actions for ${name}`,
        "aria-haspopup": "menu",
        html: I.more,
        onclick: (ev) => {
          ev.preventDefault()
          ev.stopPropagation()
          open(ev.currentTarget)
        },
      })
      return el("div", { class: "nav-item", role: "listitem" }, row, more)
    }

    function longPress(target, fn) {
      let t = null
      let sx = 0
      let sy = 0
      const cancel = () => {
        clearTimeout(t)
        t = null
        target.classList.remove("is-pressing")
      }
      target.addEventListener(
        "touchstart",
        (ev) => {
          if (ev.touches.length !== 1) return cancel()
          sx = ev.touches[0].clientX
          sy = ev.touches[0].clientY
          target.classList.add("is-pressing")
          t = setTimeout(() => {
            t = null
            target.classList.remove("is-pressing")
            target._suppress = true
            setTimeout(() => (target._suppress = false), 700)
            if (navigator.vibrate) {
              try {
                navigator.vibrate(12)
              } catch {}
            }
            fn()
          }, 480)
        },
        { passive: true },
      )
      target.addEventListener(
        "touchmove",
        (ev) => {
          if (!t) return
          const p = ev.touches[0]
          if (Math.abs(p.clientX - sx) > 8 || Math.abs(p.clientY - sy) > 8) cancel()
        },
        { passive: true },
      )
      target.addEventListener("touchend", cancel)
      target.addEventListener("touchcancel", cancel)
    }

    function renderSearch() {
      const q = state.query
      const res = state.results
      body.appendChild(
        el(
          "div",
          { class: "nav-sec" },
          el("span", { class: "nav-sec-title", text: state.searching && !res ? "Searching…" : `Results${res ? " · " + res.length : ""}` }),
          state.searching ? el("span", { class: "nav-spin", "aria-label": "Searching" }) : null,
        ),
      )
      if (!res) {
        body.appendChild(skeleton(4))
        return
      }
      if (!res.length) {
        body.appendChild(empty(I.search, "No matches", `No session title contains “${q}”.`, el("button", { type: "button", class: "btn btn-sm btn-ghost", text: "Clear search", onclick: clearSearch })))
        return
      }
      const list = el("div", { class: "nav-list", role: "list" })
      const sorted = res.slice().sort((a, b) => toMs(b.updated) - toMs(a.updated))
      for (const s of sorted) {
        const lead = s.parentID && (state.sessions.get(s.parentID) || sorted.find((x) => x.id === s.parentID))
        const sub = [baseName(s.directory || boot.directory), s.parentID ? `member of ${lead ? lead.title : "lead"}` : null, s.archived ? "archived" : null].filter(Boolean).join(" · ")
        list.appendChild(sessionItem(s, { sub, member: !!(s.swarm === "member" || s.parentID) }))
      }
      body.appendChild(list)
    }

    function archivedGroup(list) {
      const open = state.archivedOpen
      const sec = el(
        "section",
        { class: `nav-proj nav-archived${open ? " is-open" : ""}` },
        el(
          "div",
          { class: "nav-proj-head" },
          el(
            "button",
            {
              type: "button",
              class: "nav-proj-toggle",
              "aria-expanded": String(open),
              onclick() {
                state.archivedOpen = !state.archivedOpen
                render()
              },
            },
            el("span", { class: "nav-chev", html: I.chevron }),
            el("span", { class: "nav-proj-name", text: "Archived" }),
            el("span", { class: "nav-count", text: String(list.length) }),
          ),
        ),
      )
      if (open) {
        const l = el("div", { class: "nav-list", role: "list" })
        for (const s of list.sort((a, b) => toMs(b.updated) - toMs(a.updated))) l.appendChild(sessionItem(s, { sub: baseName(s.directory || boot.directory) }))
        sec.appendChild(l)
      }
      return sec
    }

    function empty(icon, title, sub, action) {
      return el("div", { class: "empty nav-empty" }, el("div", { class: "empty-icon", html: icon }), el("div", { class: "empty-title", text: title }), sub ? el("div", { class: "empty-sub", text: sub }) : null, action || null)
    }
    function errorBox() {
      return empty(
        I.folder,
        "Couldn't load sessions",
        state.error,
        el("button", {
          type: "button",
          class: "btn btn-sm btn-ghost",
          text: "Retry",
          onclick() {
            state.error = null
            render()
            load()
          },
        }),
      )
    }

    function markActive() {
      const a = activeId()
      for (const row of body.querySelectorAll(".nav-row[data-id]")) {
        const on = row.dataset.id === a
        row.classList.toggle("is-active", on)
        if (on) row.setAttribute("aria-current", "page")
        else row.removeAttribute("aria-current")
      }
    }

    function renderFoot() {
      const dir = boot.directory || ""
      foot.textContent = ""
      foot.append(
        el(
          "div",
          { class: "nav-foot-info" },
          el("span", { class: "nav-foot-dir", title: dir, text: middle(dir, 30) || "—" }),
          el("span", { class: "nav-foot-ver", text: boot.version ? `v${boot.version}` : "" }),
        ),
        el(
          "a",
          {
            class: "btn btn-ghost btn-sm nav-foot-set",
            href: "#/settings",
            onclick(ev) {
              ev.preventDefault()
              S.go({ view: "settings" })
              S.closeDrawer()
            },
          },
          el("span", { class: "nav-foot-icon", html: I.gear }),
          el("span", { text: "Settings" }),
        ),
      )
    }

    /* ---- action menus: popover on desktop, sheet on touch */
    function closePop() {
      if (!pop) return
      const p = pop
      pop = null
      p.el.remove()
      doc.removeEventListener("pointerdown", p.outside, true)
      doc.removeEventListener("keydown", p.key, true)
      window.removeEventListener("resize", closePop)
      root.removeEventListener("scroll", closePop)
      if (p.anchor && doc.contains(p.anchor)) p.anchor.classList.remove("is-open")
      if (pendingRender) render()
    }
    function actions(anchor, title, items) {
      closePop()
      if (!finePointer() || !anchor || !anchor.getBoundingClientRect().width) {
        let ref = null
        const list = el(
          "div",
          { class: "nav-sheet-actions", role: "menu" },
          items.map((it) =>
            el(
              "button",
              {
                type: "button",
                role: "menuitem",
                class: `nav-act${it.danger ? " is-danger" : ""}`,
                disabled: it.disabled,
                onclick() {
                  ref && ref.close()
                  setTimeout(it.run, 0)
                },
              },
              el("span", { class: "nav-act-icon", html: it.icon }),
              el("span", { class: "nav-act-main" }, el("span", { class: "nav-act-label", text: it.label }), it.hint ? el("span", { class: "nav-act-hint", text: it.hint }) : null),
            ),
          ),
        )
        ref = S.sheet({ title, body: list, className: "nav-actions-sheet" })
        return
      }
      const menu = el(
        "div",
        { class: "nav-pop", role: "menu", "aria-label": title },
        items.map((it) =>
          el(
            "button",
            {
              type: "button",
              role: "menuitem",
              class: `nav-pop-item${it.danger ? " is-danger" : ""}`,
              disabled: it.disabled,
              title: it.hint || undefined,
              onclick() {
                closePop()
                it.run()
              },
            },
            el("span", { class: "nav-act-icon", html: it.icon }),
            el("span", { text: it.label }),
          ),
        ),
      )
      doc.body.appendChild(menu)
      const r = anchor.getBoundingClientRect()
      const mw = menu.offsetWidth
      const mh = menu.offsetHeight
      let x = Math.min(window.innerWidth - mw - 8, Math.max(8, r.right - mw))
      let y = r.bottom + 4
      if (y + mh > window.innerHeight - 8) y = Math.max(8, r.top - mh - 4)
      menu.style.left = x + "px"
      menu.style.top = y + "px"
      anchor.classList.add("is-open")
      const outside = (ev) => {
        if (!menu.contains(ev.target) && ev.target !== anchor && !anchor.contains(ev.target)) closePop()
      }
      const key = (ev) => {
        const btns = [...menu.querySelectorAll("button:not([disabled])")]
        const i = btns.indexOf(doc.activeElement)
        if (ev.key === "Escape") {
          ev.preventDefault()
          ev.stopPropagation()
          closePop()
          anchor.focus()
        } else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
          ev.preventDefault()
          const n = btns.length
          btns[(i + (ev.key === "ArrowDown" ? 1 : -1) + n) % n].focus()
        } else if (ev.key === "Tab") closePop()
      }
      pop = { el: menu, anchor, outside, key }
      doc.addEventListener("pointerdown", outside, true)
      doc.addEventListener("keydown", key, true)
      window.addEventListener("resize", closePop)
      root.addEventListener("scroll", closePop, { passive: true })
      const first = menu.querySelector("button:not([disabled])")
      if (first) first.focus({ preventScroll: true })
    }

    function sessionActions(s, name) {
      const list = [{ label: "Rename", icon: I.pencil, run: () => renameSheet(s) }]
      if (s.archived) list.push({ label: "Restore", icon: I.unarchive, run: () => setArchived(s, false) })
      else list.push({ label: "Archive", icon: I.archive, run: () => setArchived(s, true) })
      list.push({ label: "Delete", icon: I.trash, danger: true, hint: s.swarm ? "Swarm sessions are removed with the swarm" : null, run: () => del(s, name) })
      return list
    }
    function projectActions(p) {
      return [
        { label: "New session here", icon: I.plus, run: () => newSession(p.directory) },
        { label: "Copy path", icon: I.copy, run: () => copyPath(p.directory) },
        { label: "Forget project", icon: I.forget, danger: true, disabled: !!p.current, hint: p.current ? "This is the folder the server runs in" : "Files on disk stay", run: () => forget(p) },
      ]
    }

    /* ---- actions */
    async function copyPath(dir) {
      let ok = false
      try {
        if (typeof S.copy === "function") ok = await S.copy(dir)
        else {
          await navigator.clipboard.writeText(dir)
          ok = true
        }
      } catch {}
      S.toast(ok ? "Path copied" : dir, ok ? "success" : "info")
    }

    function renameSheet(s) {
      const input = el("input", { class: "input", type: "text", value: s.title || "", maxlength: "200", autofocus: true, "aria-label": "Session title", enterkeyhint: "done" })
      let ref = null
      const save = async () => {
        const title = input.value.trim()
        if (!title) {
          input.focus()
          input.setAttribute("aria-invalid", "true")
          return false
        }
        if (title === s.title) return true
        await S.api("session", { method: "POST", body: { id: s.id, title } })
        s.title = title
        state.sessions.set(s.id, s)
        if (typeof S.setTitle === "function") S.setTitle(s.id, title)
        publish()
        render()
        S.toast("Renamed", "success")
        load()
        return true
      }
      input.addEventListener("keydown", async (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault()
          try {
            if ((await save()) !== false) ref.close()
          } catch (err) {
            S.toast(err.message || String(err), "error")
          }
        }
      })
      ref = S.sheet({
        title: "Rename session",
        body: el("div", { class: "nav-form" }, field("Title", input)),
        actions: [
          { label: "Cancel", kind: "ghost" },
          { label: "Save", kind: "primary", onClick: save },
        ],
      })
      setTimeout(() => {
        input.focus()
        input.select()
      }, 80)
    }

    async function setArchived(s, archived) {
      try {
        await S.api("session", { method: "POST", body: { id: s.id, archived } })
        s.archived = archived
        publish()
        render()
        S.toast(archived ? "Archived" : "Restored", "success")
      } catch (err) {
        S.toast(err.message || String(err), "error")
      }
      load()
    }

    async function del(s, name) {
      const ok = await S.confirm(`Delete “${name}”? Its messages are removed for good.`, { danger: true, title: "Delete session", okLabel: "Delete" })
      if (!ok) return
      try {
        await S.api("delete", { method: "POST", body: { id: s.id } })
        state.sessions.delete(s.id)
        if (state.results) state.results = state.results.filter((x) => x.id !== s.id)
        publish()
        render()
        S.toast("Deleted", "success")
        if (activeId() === s.id) S.go({ view: "chat", id: boot.lead })
      } catch (err) {
        S.toast(err.message || String(err), "error")
      }
      load()
    }

    async function forget(p) {
      const ok = await S.confirm(`Forget “${p.name}”? It leaves this list. Files on disk stay untouched.`, { title: "Forget project", okLabel: "Forget", danger: true })
      if (!ok) return
      try {
        const d = await S.api("forget-project", { method: "POST", body: { directory: p.directory } })
        if (d && d.settings) S.store.set("settings", d.settings)
        if (state.projects) state.projects = state.projects.filter((x) => x.directory !== p.directory)
        publish()
        render()
        S.toast("Project forgotten", "success")
      } catch (err) {
        S.toast(err.message || String(err), "error")
      }
      load()
    }

    function defaultDir() {
      const a = state.sessions.get(activeId())
      if (a && a.directory) return a.directory
      const cur = (state.projects || []).find((p) => p.current)
      return (cur && cur.directory) || boot.directory || ""
    }

    function projectSelect(value) {
      const projects = visibleProjects()
      if (value && !projects.some((p) => p.directory === value)) projects.unshift({ directory: value, name: baseName(value) })
      if (!projects.length && boot.directory) projects.push({ directory: boot.directory, name: baseName(boot.directory), current: true })
      return el(
        "select",
        { class: "select nav-select", "aria-label": "Project" },
        projects.map((p) => el("option", { value: p.directory, selected: p.directory === value ? true : null, text: (p.name || baseName(p.directory)) + (p.current ? " (current)" : "") })),
      )
    }

    function modelField(onChange) {
      let model = "default"
      const picker = S.modelPicker({
        value: model,
        special: ["default"],
        onChange(v) {
          model = v
          onChange && onChange(v)
        },
      })
      return { node: field("Model", picker), get: () => (model && model !== "default" && model !== "lead" ? model : undefined) }
    }

    async function afterCreate(session) {
      await load()
      if (session && session.id) {
        S.go({ view: "chat", id: session.id })
        S.closeDrawer()
      }
    }

    function busy(ref, on) {
      if (!ref || !ref.el) return
      for (const b of ref.el.querySelectorAll(".sheet-actions .btn")) b.disabled = on
      const p = ref.el.querySelector(".sheet-actions .btn-primary")
      if (p) p.classList.toggle("is-busy", on)
    }

    function newSession(dir) {
      const title = el("input", { class: "input", type: "text", placeholder: "Untitled", maxlength: "200", "aria-label": "Title", enterkeyhint: "next" })
      const proj = projectSelect(dir || defaultDir())
      const model = modelField()
      const text = el("textarea", { class: "textarea nav-textarea", rows: "3", placeholder: "Ask anything… (optional)", "aria-label": "First message" })
      let ref = null
      let sending = false
      const submit = async () => {
        if (sending) return false
        sending = true
        busy(ref, true)
        try {
          const d = await S.api("sessions", {
            method: "POST",
            body: { title: title.value.trim() || undefined, directory: proj.value || undefined, model: model.get(), text: text.value.trim() || undefined },
          })
          if (d && d.settings) S.store.set("settings", d.settings)
          ref.close()
          S.toast("Session created", "success")
          await afterCreate(d && d.session)
        } catch (err) {
          S.toast(err.message || String(err), "error")
          busy(ref, false)
        }
        sending = false
        return false
      }
      title.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault()
          text.focus()
        }
      })
      text.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
          ev.preventDefault()
          submit()
        }
      })
      if (S.isPhone && S.isPhone()) S.closeDrawer()
      ref = S.sheet({
        title: "New session",
        body: el("div", { class: "nav-form" }, field("Title", title, el("span", { class: "nav-hint", text: "Optional. A title is picked from the first message." })), field("Project", proj), model.node, field("First message", text)),
        actions: [
          { label: "Cancel", kind: "ghost" },
          { label: "Create", kind: "primary", onClick: submit },
        ],
        className: "nav-create-sheet",
      })
      if (!isPhone()) setTimeout(() => text.focus(), 80)
    }

    function projectSheet(mode) {
      let tab = mode === "open" ? "open" : "new"
      const segBtns = {}
      const seg = el(
        "div",
        { class: "seg nav-seg", role: "tablist", "aria-label": "Project source" },
        ["new", "open"].map((id) => {
          const b = el("button", {
            type: "button",
            role: "tab",
            class: "nav-seg-btn",
            text: id === "new" ? "Create new" : "Open folder",
            onclick() {
              tab = id
              sync()
              ;(tab === "new" ? name : path).focus()
            },
          })
          segBtns[id] = b
          return b
        }),
      )
      const rootDir = state.root || (boot.settings && boot.settings.projectsRoot) || ""
      const name = el("input", { class: "input", type: "text", placeholder: "my-app", maxlength: "64", autocapitalize: "off", spellcheck: "false", "aria-label": "Project name", enterkeyhint: "next" })
      const nameHint = el("span", { class: "nav-hint" })
      const path = el("input", { class: "input nav-mono", type: "text", placeholder: "/path/to/folder", autocapitalize: "off", spellcheck: "false", "aria-label": "Folder path", enterkeyhint: "go" })
      const pathHint = el("span", { class: "nav-hint", text: "An absolute path to an existing folder. A new session opens in it." })
      let git = true
      const gitSwitch = el("button", {
        type: "button",
        class: "switch",
        role: "switch",
        "aria-checked": "true",
        "aria-label": "Initialize git",
        onclick() {
          git = !git
          gitSwitch.setAttribute("aria-checked", String(git))
        },
      })
      const gitRow = el("div", { class: "nav-switch-row" }, el("span", { class: "nav-switch-text" }, el("span", { class: "nav-field-label", text: "Initialize git" }), el("span", { class: "nav-hint", text: "Creates an empty repository" })), gitSwitch)
      const model = modelField()
      const text = el("textarea", { class: "textarea nav-textarea", rows: "3", placeholder: "What should we build? (optional)", "aria-label": "First message" })
      const newPane = el("div", { class: "nav-form" }, field("Name", name, nameHint), gitRow)
      const openPane = el("div", { class: "nav-form" }, field("Folder", path, pathHint))
      const common = el("div", { class: "nav-form" }, model.node, field("First message", text))
      function validName() {
        const v = name.value.trim()
        if (!v) return "Give it a name"
        if (!NAME_RE.test(v)) return "Use letters, digits, . _ - and spaces"
        if (/^[.-]/.test(v)) return "Can't start with . or -"
        return ""
      }
      function slug(v) {
        return v.trim().replace(/\s+/g, "-")
      }
      function syncName() {
        const v = name.value
        const err = v ? validName() : ""
        name.setAttribute("aria-invalid", err ? "true" : "false")
        nameHint.classList.toggle("is-error", !!err)
        nameHint.textContent = err || (v.trim() ? `Creates ${rootDir ? rootDir.replace(/\/+$/, "") + "/" : ""}${slug(v)}` : `Letters, digits, . _ - and spaces${rootDir ? ` · in ${middle(rootDir, 28)}` : ""}`)
      }
      function sync() {
        for (const id in segBtns) {
          segBtns[id].setAttribute("aria-selected", String(id === tab))
          segBtns[id].classList.toggle("on", id === tab)
        }
        newPane.hidden = tab !== "new"
        openPane.hidden = tab !== "open"
        if (ref) {
          const t = ref.el.querySelector(".sheet-title")
          if (t) t.textContent = tab === "new" ? "New project" : "Open folder"
          const p = ref.el.querySelector(".sheet-actions .btn-primary")
          if (p) p.textContent = tab === "new" ? "Create" : "Open"
        }
      }
      name.addEventListener("input", syncName)
      name.addEventListener("keydown", (ev) => ev.key === "Enter" && (ev.preventDefault(), text.focus()))
      path.addEventListener("input", () => {
        const v = path.value.trim()
        const bad = v && !v.startsWith("/")
        path.setAttribute("aria-invalid", bad ? "true" : "false")
        pathHint.classList.toggle("is-error", !!bad)
        pathHint.textContent = bad ? "Must be an absolute path (starts with /)" : "An absolute path to an existing folder. A new session opens in it."
      })
      path.addEventListener("keydown", (ev) => ev.key === "Enter" && (ev.preventDefault(), submit()))
      text.addEventListener("keydown", (ev) => ev.key === "Enter" && (ev.ctrlKey || ev.metaKey) && (ev.preventDefault(), submit()))
      let ref = null
      let sending = false
      async function submit() {
        if (sending) return false
        let payload
        if (tab === "new") {
          const err = validName()
          if (err) {
            name.value ? syncName() : ((nameHint.textContent = err), nameHint.classList.add("is-error"), name.setAttribute("aria-invalid", "true"))
            name.focus()
            return false
          }
          payload = { name: name.value.trim(), git }
        } else {
          const v = path.value.trim()
          if (!v.startsWith("/")) {
            path.setAttribute("aria-invalid", "true")
            pathHint.classList.add("is-error")
            pathHint.textContent = v ? "Must be an absolute path (starts with /)" : "Enter a folder path"
            path.focus()
            return false
          }
          payload = { directory: v }
        }
        const m = model.get()
        if (m) payload.model = m
        if (text.value.trim()) payload.text = text.value.trim()
        sending = true
        busy(ref, true)
        try {
          const d = await S.api("projects", { method: "POST", body: payload })
          const dir = d && d.project && d.project.directory
          if (d && d.settings) S.store.set("settings", d.settings)
          if (dir) {
            state.closed.delete(dir)
            state.open.add(dir)
            saveOpen()
          }
          ref.close()
          S.toast(tab === "new" ? `Created ${(d && d.project && d.project.name) || "project"}` : `Opened ${baseName(dir)}`, "success")
          await afterCreate(d && d.session)
        } catch (err) {
          const msg = err.message || String(err)
          if (tab === "new") {
            nameHint.textContent = msg
            nameHint.classList.add("is-error")
          } else {
            pathHint.textContent = msg === "folder not found" ? "No folder at that path" : msg
            pathHint.classList.add("is-error")
          }
          S.toast(msg, "error")
          busy(ref, false)
        }
        sending = false
        return false
      }
      syncName()
      if (S.isPhone && S.isPhone()) S.closeDrawer()
      ref = S.sheet({
        title: tab === "new" ? "New project" : "Open folder",
        body: el("div", { class: "nav-form nav-project-form" }, seg, newPane, openPane, common),
        actions: [
          { label: "Cancel", kind: "ghost" },
          { label: tab === "new" ? "Create" : "Open", kind: "primary", onClick: submit },
        ],
        className: "nav-create-sheet",
      })
      sync()
      if (!isPhone()) setTimeout(() => (tab === "new" ? name : path).focus(), 80)
    }

    /* ---- wiring */
    const offRoute = S.store.on("route", () => {
      const a = activeId()
      if (a && state.loaded && !state.sessions.has(a)) load()
      else if (state.results === null) {
        // The active project / member group may need to open.
        const s = state.sessions.get(a)
        if (s && (!body.querySelector(`.nav-row[data-id="${CSS.escape(a)}"]`) || !isOpen(s.directory))) render()
        else markActive()
      } else markActive()
      if (a) {
        const row = body.querySelector(`.nav-row[data-id="${CSS.escape(a)}"]`)
        if (row && row.scrollIntoView && !row.matches(":hover")) row.scrollIntoView({ block: "nearest" })
      }
    })
    const offSwarm = S.store.on("swarm", onSwarm)
    let forgottenSig = JSON.stringify((S.store.get("settings") || {}).forgottenProjects || [])
    const offSettings = S.store.on("settings", (st) => {
      const sig = JSON.stringify((st && st.forgottenProjects) || [])
      if (sig === forgottenSig) return
      forgottenSig = sig
      if (state.loaded) render()
    })
    if (S.store.get("swarm")) onSwarm(S.store.get("swarm"))
    // Relative times tick even when nothing else changes.
    const tick = setInterval(() => {
      for (const row of body.querySelectorAll(".nav-row[data-id]")) {
        const s = state.sessions.get(row.dataset.id)
        const t = row.querySelector(".nav-time")
        if (s && t) t.textContent = ago(s.updated)
      }
    }, 30000)
    load()
    schedule()

    return () => {
      disposed = true
      clearInterval(timer)
      clearInterval(tick)
      clearTimeout(searchTimer)
      closePop()
      doc.removeEventListener("visibilitychange", onVis)
      if (io) io.disconnect()
      if (typeof offRoute === "function") offRoute()
      if (typeof offSwarm === "function") offSwarm()
      if (typeof offSettings === "function") offSettings()
    }
  }

  S.registerNav({ mount })
})()
