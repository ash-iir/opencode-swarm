/* Swarm Studio: live swarm view.
 * Header (goal, wave progress, clock, tokens, YOLO), "Needs you", member cards, hive graph,
 * board feed and the member detail sheet. Driven by Studio.store "swarm" (the shell's SSE feed).
 * Rendering is keyed and throttled: nodes are created once per member / board row and patched. */
(function () {
  "use strict"
  var S = window.Studio
  if (!S || !S.registerView) return

  // ---------------------------------------------------------------- helpers
  var SVGNS = "http://www.w3.org/2000/svg"
  var STATES = {
    working: ["working", "work"], waiting: ["waiting", "info"], stuck: ["stuck", "warn"],
    permission: ["needs permission", "warn"], "needs-user": ["needs you", "warn"], blocked: ["blocked", "warn"],
    failed: ["failed", "fail"], unverified: ["no result", "muted"], done: ["done", "ok"], idle: ["idle", "muted"],
    queued: ["queued", "muted"], retrying: ["retrying", "work"],
  }
  var ROLES = { code: 1, research: 1, review: 1, verify: 1, test: 1, docs: 1, lead: 1 }
  var reduced = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : { matches: false }

  function esc(t) {
    if (S.esc) return S.esc(t == null ? "" : String(t))
    return String(t == null ? "" : t).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
    })
  }
  function el(tag, cls, text) {
    var n = document.createElement(tag)
    if (cls) n.className = cls
    if (text != null) n.textContent = text
    return n
  }
  function svg(tag, attrs) {
    var n = document.createElementNS(SVGNS, tag)
    for (var k in attrs) n.setAttribute(k, attrs[k])
    return n
  }
  function setText(n, t) {
    t = t == null ? "" : String(t)
    if (n.textContent !== t) n.textContent = t
  }
  function setAttr(n, k, v) {
    if (v == null || v === false) { if (n.hasAttribute(k)) n.removeAttribute(k) }
    else if (n.getAttribute(k) !== String(v)) n.setAttribute(k, v)
  }
  function toggle(n, cls, on) {
    if (n.classList.contains(cls) !== !!on) n.classList.toggle(cls, !!on)
  }
  var MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 }
  /** Milliseconds from an ISO string, epoch number, or a human "Sun 2026-12-06 6:49 PM CET (UTC+01:00)" stamp. */
  function ms(v) {
    if (v == null || v === "") return NaN
    if (typeof v === "number") return v
    var t = Date.parse(v)
    if (!isNaN(t)) return t
    var m = /(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?.*?UTC([+-])(\d{2}):?(\d{2})/i.exec(v)
    if (m) {
      var h = +m[4]
      if (m[7]) { var pm = /pm/i.test(m[7]); h = (h % 12) + (pm ? 12 : 0) }
      var off = (m[8] === "-" ? -1 : 1) * (+m[9] * 60 + +m[10])
      return Date.UTC(+m[1], +m[2] - 1, +m[3], h, +m[5], +(m[6] || 0)) - off * 60000
    }
    void MONTHS
    return NaN
  }
  function ago(v) {
    var t = ms(v)
    if (isNaN(t)) return ""
    if (S.ago) return S.ago(t)
    var d = Math.max(0, Date.now() - t) / 1000
    return d < 45 ? "now" : d < 3600 ? Math.round(d / 60) + "m" : d < 86400 ? Math.round(d / 3600) + "h" : Math.round(d / 86400) + "d"
  }
  function clock(n) {
    if (!(n >= 0)) return "—"
    if (S.clock) return S.clock(n)
    var s = Math.floor(n / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60
    var p = function (x) { return (x < 10 ? "0" : "") + x }
    return h ? h + ":" + p(m) + ":" + p(r) : m + ":" + p(r)
  }
  function compact(n) {
    n = +n || 0
    return n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + "k" : String(n)
  }
  function tokensOf(t) { return t ? (+t.input || 0) + (+t.output || 0) : 0 }
  function roleVar(role) {
    if (S.roleColor) { try { var v = S.roleColor(role); if (v) return v } catch (e) {} }
    return ROLES[role] ? "var(--role-" + role + ")" : "var(--text-3)"
  }
  function stateOf(m) {
    if (!m) return "idle"
    if (m.state && STATES[m.state]) return m.state
    if (m.status === "working") return m.permission ? "permission" : m.waiting ? "waiting" : m.stuck ? "stuck" : "working"
    if (m.needs) return "needs-user"
    if (m.outcome === "blocked") return "blocked"
    if (m.status === "failed" || m.outcome === "failed" || m.outcome === "error") return "failed"
    if (m.outcome === "unmarked") return "unverified"
    if (m.outcome === "done") return "done"
    if (m.status === "queued") return "queued"
    return "idle"
  }
  function stateLabel(s) { return (STATES[s] || STATES.idle)[0] }
  function stateTone(s) { return (STATES[s] || STATES.idle)[1] }
  function shortModel(id) {
    if (!id) return ""
    if (typeof id === "object") id = (id.providerID ? id.providerID + "/" : "") + (id.id || id.modelID || "")
    var list = (S.boot && S.boot.models) || []
    for (var i = 0; i < list.length; i++) if (list[i].id === id && list[i].name) return list[i].name
    var tail = String(id).split("/").pop()
    return tail.replace(/-\d{8}$/, "")
  }
  function leadID(st) { return (S.boot && S.boot.lead) || (st && st.session) || "" }
  function openChat(id) { if (id) S.go({ view: "chat", id: id }) }
  function copy(text) {
    var done = function () { S.toast && S.toast("Copied " + text, "success") }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(done, fallback)
    } else fallback()
    function fallback() {
      var ta = el("textarea")
      ta.value = text
      ta.setAttribute("readonly", "")
      ta.style.position = "fixed"
      ta.style.opacity = "0"
      document.body.appendChild(ta)
      ta.select()
      try { document.execCommand("copy"); done() } catch (e) { S.toast && S.toast("Copy failed", "error") }
      ta.remove()
    }
  }
  /** Board text → safe HTML: @mentions and #refs as chips, newlines kept. */
  function richText(text) {
    return esc(text)
      .replace(/(^|[\s(])@([A-Za-z0-9_.-]+)/g, function (all, pre, name) {
        return pre + '<span class="sw-mention">@' + name + "</span>"
      })
      .replace(/(^|[\s(])#(\d+)\b/g, function (all, pre, n) {
        return pre + '<button type="button" class="sw-ref" data-ref="' + n + '" aria-label="Jump to post ' + n + '">#' + n + "</button>"
      })
  }
  function ownsFromBoard(st, name) {
    var rows = st.board || []
    for (var i = rows.length - 1; i >= 0; i--) {
      var r = rows[i]
      if (r.kind === "task" && r.to === name) {
        var m = /^OWNS:\s*(.+)$/m.exec(r.text || "")
        return m ? m[1].split(/,\s*/).filter(Boolean) : []
      }
    }
    return []
  }
  var ICONS = {
    swarm: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M12 3.5l3.6 2.1v4.2L12 11.9 8.4 9.8V5.6z"/><path d="M7.2 11.9l3.6 2.1v4.2l-3.6 2.1-3.6-2.1V14z"/><path d="M16.8 11.9l3.6 2.1v4.2l-3.6 2.1-3.6-2.1V14z"/></svg>',
    alert: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17.2v.1"/></svg>',
    lock: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 018 0v3"/></svg>',
    ask: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z"/><path d="M10 9.2a2 2 0 013.8.8c0 1.3-1.8 1.6-1.8 2.6M12 14.4v.1"/></svg>',
    x: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M9 9l6 6M15 9l-6 6"/></svg>',
    clock: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
    chat: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z"/></svg>',
    chev: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>',
  }
  var NEED_META = {
    permission: { icon: "lock", title: "needs permission", tone: "warn", member: true },
    "needs-user": { icon: "ask", title: "needs your answer", tone: "warn", member: true },
    stuck: { icon: "clock", title: "looks stuck", tone: "warn" },
    blocked: { icon: "alert", title: "is blocked", tone: "warn" },
    error: { icon: "x", title: "failed", tone: "fail" },
    failed: { icon: "x", title: "failed", tone: "fail" },
    quota: { icon: "x", title: "hit a quota limit", tone: "fail" },
    unverified: { icon: "alert", title: "ended without a result", tone: "muted" },
  }

  // ---------------------------------------------------------------- view
  function mount(root) {
    var st = null
    var alive = true
    var lastRender = 0
    var timer = null
    var cards = new Map() // name -> {el, parts..., sig}
    var needs = new Map() // id -> el
    var rows = new Map() // seq -> el
    var filter = "all"
    var showOlder = false
    var goalOpen = false
    var hive = { sig: "", nodes: new Map(), edges: new Map(), wireLast: new Map(), first: true }

    root.classList.add("sw-host")
    var view = el("div", "sw-view")
    view.setAttribute("data-sw", "")
    root.appendChild(view)

    // --- skeleton (until the first state arrives)
    var skel = el("div", "sw-skel")
    skel.innerHTML = '<div class="skeleton sw-skel-head"></div><div class="sw-skel-grid"><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div></div>'
    view.appendChild(skel)

    // --- empty state
    var empty = el("div", "sw-empty empty")
    empty.hidden = true
    empty.innerHTML =
      '<div class="sw-empty-art" aria-hidden="true">' + ICONS.swarm + "</div>" +
      '<h2 class="sw-empty-title">No swarm running</h2>' +
      '<p class="sw-empty-sub">Start a swarm from the lead chat: describe what you want built and the lead splits it into members who work in parallel and coordinate here.</p>'
    var emptyBtn = el("button", "btn btn-primary sw-empty-btn")
    emptyBtn.type = "button"
    emptyBtn.innerHTML = ICONS.chat + "<span>Open lead chat</span>"
    emptyBtn.onclick = function () { openChat(leadID(st)) }
    empty.appendChild(emptyBtn)
    var emptyHint = el("p", "sw-empty-hint muted")
    emptyHint.innerHTML = 'Try: <code>build a landing page with a 3D hero, split into scene, ui and a verifier</code>'
    empty.appendChild(emptyHint)
    view.appendChild(empty)

    // --- live content
    var live = el("div", "sw-live")
    live.hidden = true
    view.appendChild(live)

    // header
    var head = el("header", "sw-head")
    var headTop = el("div", "sw-head-top")
    var waveLbl = el("span", "sw-eyebrow")
    var yoloTag = el("span", "sw-yolo", "⚡ YOLO")
    yoloTag.title = "Auto-approve is on"
    yoloTag.hidden = true
    headTop.append(waveLbl, yoloTag)
    var goal = el("h1", "sw-goal")
    var goalMore = el("button", "sw-goal-more", "More")
    goalMore.type = "button"
    goalMore.hidden = true
    goalMore.onclick = function () {
      goalOpen = !goalOpen
      toggle(goal, "sw-open", goalOpen)
      setText(goalMore, goalOpen ? "Less" : "More")
      goalMore.setAttribute("aria-expanded", String(goalOpen))
    }
    var prog = el("div", "sw-prog")
    var bar = el("div", "sw-bar")
    bar.setAttribute("role", "img")
    var progCt = el("span", "sw-prog-ct")
    prog.append(bar, progCt)
    var stats = el("dl", "sw-stats")
    function stat(label) {
      var d = el("div", "sw-stat")
      var dt = el("dt", null, label)
      var dd = el("dd")
      d.append(dt, dd)
      stats.appendChild(d)
      return dd
    }
    var stElapsed = stat("Elapsed")
    var stTokens = stat("Tokens")
    var stActive = stat("Running")
    var stBoard = stat("Posts")
    head.append(headTop, goal, goalMore, prog, stats)

    var cols = el("div", "sw-cols")
    var left = el("div", "sw-left")
    var right = el("div", "sw-right")
    cols.append(left, right)
    live.appendChild(cols)
    left.appendChild(head)

    // needs you
    var needsSec = el("section", "sw-sec sw-needs")
    needsSec.setAttribute("aria-label", "Needs you")
    var needsH = el("h2", "sw-h sw-h-warn")
    needsH.innerHTML = '<span class="sw-h-dot" aria-hidden="true"></span><span class="sw-h-t">Needs you</span><span class="sw-h-ct"></span>'
    var needsList = el("div", "sw-needs-list")
    var needsAll = false
    var needsMore = el("button", "btn btn-ghost btn-sm sw-needs-more")
    needsMore.type = "button"
    needsMore.hidden = true
    needsMore.onclick = function () { needsAll = true; if (st) renderNeeds(st) }
    needsSec.append(needsH, needsList)
    needsSec.hidden = true
    left.appendChild(needsSec)

    // members
    var memSec = el("section", "sw-sec sw-members")
    var memH = el("h2", "sw-h")
    memH.innerHTML = '<span class="sw-h-t">Members</span><span class="sw-h-ct"></span>'
    var grid = el("div", "sw-grid")
    memSec.append(memH, grid)
    left.appendChild(memSec)

    // hive
    var hiveSec = el("details", "sw-sec sw-hive")
    var hiveSum = el("summary", "sw-h sw-hive-sum")
    hiveSum.innerHTML = '<span class="sw-h-t">Hive</span><span class="sw-h-ct">who talks to whom</span><span class="sw-chev" aria-hidden="true">' + ICONS.chev + "</span>"
    var hiveSvg = svg("svg", { class: "sw-hive-svg", viewBox: "0 0 320 210", role: "img", "aria-label": "Swarm graph: members and recent messages" })
    var gEdges = svg("g", { class: "sw-edges" })
    var gNodes = svg("g", { class: "sw-nodes" })
    hiveSvg.append(gEdges, gNodes)
    hiveSec.append(hiveSum, hiveSvg)
    var wide = window.matchMedia ? window.matchMedia("(min-width: 1100px)") : { matches: true }
    hiveSec.open = wide.matches
    right.appendChild(hiveSec)

    // board
    var boardSec = el("section", "sw-sec sw-board")
    var boardH = el("h2", "sw-h")
    boardH.innerHTML = '<span class="sw-h-t">Board</span><span class="sw-h-ct"></span>'
    var chips = el("div", "sw-filters")
    chips.setAttribute("role", "tablist")
    chips.setAttribute("aria-label", "Filter board")
    var FILTERS = [["all", "All"], ["mentions", "Mentions"], ["report", "Reports"], ["ask", "Asks"]]
    var chipEls = {}
    FILTERS.forEach(function (f) {
      var b = el("button", "chip sw-filter")
      b.type = "button"
      b.setAttribute("role", "tab")
      b.dataset.f = f[0]
      b.innerHTML = '<span class="sw-filter-l">' + f[1] + '</span><span class="sw-filter-n"></span>'
      b.onclick = function () { setFilter(f[0]) }
      chips.appendChild(b)
      chipEls[f[0]] = b
    })
    var older = el("button", "btn btn-ghost btn-sm sw-older")
    older.type = "button"
    older.hidden = true
    older.onclick = function () { showOlder = true; applyFilter() }
    var feed = el("div", "sw-feed scroll")
    feed.setAttribute("role", "log")
    feed.setAttribute("aria-live", "polite")
    feed.setAttribute("aria-label", "Board messages")
    var feedEmpty = el("p", "sw-feed-empty muted", "Nothing here yet.")
    feedEmpty.hidden = true
    boardSec.append(boardH, chips, older, feed, feedEmpty)
    right.appendChild(boardSec)

    // board interactions: #ref jump, expand long rows
    feed.addEventListener("click", function (e) {
      var ref = e.target.closest && e.target.closest(".sw-ref")
      if (ref) { e.stopPropagation(); jump(+ref.dataset.ref); return }
      var row = e.target.closest && e.target.closest(".sw-row")
      if (row && row.classList.contains("sw-long") && !(e.target.closest("a"))) {
        row.classList.toggle("sw-expanded")
        row.setAttribute("aria-expanded", String(row.classList.contains("sw-expanded")))
      }
    })
    feed.addEventListener("keydown", function (e) {
      if ((e.key === "Enter" || e.key === " ") && e.target.classList && e.target.classList.contains("sw-row")) {
        e.preventDefault()
        e.target.click()
      }
    })

    // ------------------------------------------------------------ render
    function schedule() {
      if (timer || !alive) return
      var wait = Math.max(0, 500 - (Date.now() - lastRender))
      timer = setTimeout(function () {
        timer = null
        if (!alive) return
        lastRender = Date.now()
        try { render(S.store.get("swarm")) } catch (err) { console.warn("swarm view:", err) }
      }, wait)
    }

    function activeWave(s) {
      var w = s.waves && s.waves.length ? s.waves[s.waves.length - 1] : null
      return w ? { wave: w, live: !w.closed } : s.lastWave ? { wave: s.lastWave, live: false } : null
    }

    function render(s) {
      st = s
      if (!s) { skel.hidden = false; empty.hidden = true; live.hidden = true; return }
      skel.hidden = true
      var members = s.members || []
      var hasSwarm = members.length > 0 || (s.waves && s.waves.length) || (s.board && s.board.length)
      empty.hidden = !!hasSwarm
      live.hidden = !hasSwarm
      if (!hasSwarm) return
      renderHead(s)
      renderNeeds(s)
      renderMembers(s)
      renderBoard(s)
      renderHive(s)
      tick()
    }

    function renderHead(s) {
      var aw = activeWave(s)
      setText(waveLbl, aw ? (aw.live ? "Wave running" : aw.wave.aborted ? "Wave stopped" : "Last wave · finished") : "Swarm")
      toggle(waveLbl, "sw-on", aw && aw.live)
      yoloTag.hidden = !s.yolo
      setAttr(yoloTag, "title", s.yolo ? "Auto-approve is on (" + (s.yolo === "all" ? "all sessions" : "swarm members") + ")" : null)
      var g = (aw && aw.wave.goal) || s.goal || "Swarm"
      if (goal.textContent !== g) {
        goal.textContent = g
        requestAnimationFrame(function () {
          var over = goal.scrollHeight > goal.clientHeight + 2 || goalOpen
          goalMore.hidden = !over
        })
      }
      // progress
      var ms_ = (aw && aw.wave.members) || null
      var list = ms_ && ms_.length ? ms_ : (s.members || [])
      var byName = {}
      ;(s.members || []).forEach(function (m) { byName[m.name] = m })
      var states = list.map(function (m) {
        var full = byName[m.name]
        return full && aw && aw.live ? stateOf(full) : stateOf(m.state ? m : full || m)
      })
      var total = aw && aw.wave.total ? aw.wave.total : states.length
      var done = states.filter(function (x) { return x === "done" }).length
      var sig = states.join(",")
      if (bar.dataset.sig !== sig) {
        bar.dataset.sig = sig
        bar.textContent = ""
        states.forEach(function (x, i) {
          var seg = el("i", "sw-seg sw-t-" + stateTone(x))
          seg.title = (list[i] && list[i].name ? list[i].name + ": " : "") + stateLabel(x)
          bar.appendChild(seg)
        })
      }
      bar.setAttribute("aria-label", done + " of " + total + " done")
      progCt.innerHTML = "<b>" + done + "</b>/" + total + " done"
      var tk = tokensOf(s.tokens)
      setText(stTokens, tk ? compact(tk) : "—")
      var working = (s.members || []).filter(function (m) { return m.status === "working" }).length
      setText(stActive, working + "/" + (s.members || []).length)
      setText(stBoard, String(s.head || (s.board || []).length || 0))
    }

    function elapsedOf(m, w) {
      var x = stateOf(m)
      var started = w && w.startedAt != null ? ms(w.startedAt) : ms(m.startedAt)
      if (m.status === "working" && !isNaN(started)) return Date.now() - started
      if (m.ms != null) return m.ms
      if (w && w.ms != null) return w.ms
      void x
      return NaN
    }

    function waveMember(s, name) {
      var aw = activeWave(s)
      var list = (aw && aw.wave.members) || []
      for (var i = 0; i < list.length; i++) if (list[i].name === name) return list[i]
      return null
    }

    function tick() {
      if (!st || document.hidden) return
      var aw = activeWave(st)
      if (aw) {
        var start = ms(aw.wave.startedAt)
        var end = aw.live ? Date.now() : ms(aw.wave.endedAt)
        if (!aw.live && isNaN(end)) {
          var mx = 0
          ;(aw.wave.members || []).forEach(function (m) { mx = Math.max(mx, m.ms || 0) })
          setText(stElapsed, mx ? clock(mx) : "—")
        } else setText(stElapsed, isNaN(start) ? "—" : clock(Math.max(0, end - start)))
      } else setText(stElapsed, "—")
      cards.forEach(function (c, name) {
        var m = c.data
        if (!m) return
        var e = elapsedOf(m, waveMember(st, name))
        setText(c.elapsed, isNaN(e) ? "" : clock(e))
        if (m.activity && m.activity.time) setText(c.actAgo, ago(m.activity.time))
      })
    }

    // --- needs you
    function needItems(s) {
      var items = []
      var seen = {}
      ;(s.attention || []).forEach(function (a) {
        items.push(a)
        seen[a.member + ":" + a.kind] = 1
      })
      ;(s.members || []).forEach(function (m) {
        var x = stateOf(m)
        if ((x === "permission" || x === "needs-user") && !seen[m.name + ":" + x]) {
          items.push({
            id: x + ":" + m.name, kind: x, member: m.name,
            text: x === "permission" ? (m.permission && (m.permission.text || m.permission.action)) || "" : m.needs || "",
          })
        }
      })
      var rank = { permission: 0, "needs-user": 1, quota: 2, error: 3, failed: 3, stuck: 4, blocked: 5, unverified: 6 }
      items.sort(function (a, b) { return (rank[a.kind] == null ? 9 : rank[a.kind]) - (rank[b.kind] == null ? 9 : rank[b.kind]) })
      return items
    }

    function renderNeeds(s) {
      var items = needItems(s)
      needsSec.hidden = items.length === 0
      setText(needsH.querySelector(".sw-h-ct"), items.length ? String(items.length) : "")
      var byName = {}
      ;(s.members || []).forEach(function (m) { byName[m.name] = m })
      var keep = {}
      items.forEach(function (a, i) {
        var id = a.id || a.kind + ":" + a.member
        keep[id] = 1
        var meta = NEED_META[a.kind] || { icon: "alert", title: a.kind, tone: "warn" }
        var m = byName[a.member]
        var sig = [a.kind, a.text, m && m.sessionID].join("|")
        var n = needs.get(id)
        if (!n) {
          n = el("article", "card sw-need")
          needs.set(id, n)
        }
        if (n.dataset.sig !== sig) {
          n.dataset.sig = sig
          n.className = "card sw-need sw-t-" + meta.tone
          n.style.setProperty("--sw-role", roleVar(m ? m.role : "lead"))
          var text = (a.text || "").replace(/^needs permission:\s*/i, "")
          n.innerHTML =
            '<div class="sw-need-ic" aria-hidden="true">' + ICONS[meta.icon] + "</div>" +
            '<p class="sw-need-title"><b>' + esc(a.member || "lead") + "</b> " + esc(meta.title) +
            "<small>" + esc(hintFor(a.kind)) + "</small></p>" +
            (text ? '<p class="sw-need-text' + (a.kind === "permission" ? " sw-mono" : "") + '">' + esc(text) + "</p>" : "") +
            '<div class="sw-need-acts"></div>'
          var acts = n.querySelector(".sw-need-acts")
          var memberFirst = meta.member && m && m.sessionID
          var bm = m && m.sessionID ? button("Open member chat", memberFirst ? "btn-primary" : "btn-ghost", function () { openChat(m.sessionID) }) : null
          var bl = button("Open lead chat", memberFirst ? "btn-ghost" : "btn-primary", function () { openChat(leadID(st)) })
          if (memberFirst) { acts.appendChild(bm); acts.appendChild(bl) } else { acts.appendChild(bl); if (bm) acts.appendChild(bm) }
        }
        n.hidden = !needsAll && i >= 3
        if (needsList.children[i] !== n) needsList.insertBefore(n, needsList.children[i] || null)
      })
      needs.forEach(function (n, id) { if (!keep[id]) { n.remove(); needs.delete(id) } })
      needsMore.hidden = needsAll || items.length <= 3
      setText(needsMore, "Show " + (items.length - 3) + " more")
      if (needsMore.parentNode !== needsList || needsList.lastChild !== needsMore) needsList.appendChild(needsMore)
    }
    function hintFor(kind) {
      switch (kind) {
        case "permission": return "Approve or deny it in the member's chat."
        case "needs-user": return "Answer in the member's chat, or tell the lead."
        case "stuck": return "Nudge it from the lead chat, e.g. ask for a status."
        case "blocked": return "Unblock it from the lead chat."
        case "quota": return "Switch its model or wait, then ask the lead to retry."
        case "unverified": return "Ask the lead to check its work."
        default: return "Ask the lead to retry or reassign it."
      }
    }
    function button(label, kind, onClick) {
      var b = el("button", "btn btn-sm " + kind, label)
      b.type = "button"
      b.onclick = function (e) { e.stopPropagation(); onClick() }
      return b
    }

    // --- members
    function makeCard(name) {
      var c = {}
      c.el = el("article", "card sw-card")
      c.el.tabIndex = 0
      c.el.setAttribute("role", "button")
      c.el.innerHTML =
        '<span class="sw-stripe" aria-hidden="true"></span>' +
        '<div class="sw-card-top"><span class="sw-av" aria-hidden="true"></span>' +
        '<div class="sw-card-id"><span class="sw-name"></span><span class="sw-sub"><span class="sw-role"></span><span class="sw-model"></span></span></div>' +
        '<span class="sw-badge badge"></span></div>' +
        '<p class="sw-act"><span class="sw-act-dot dot" aria-hidden="true"></span><span class="sw-act-t"></span><span class="sw-act-ago"></span></p>' +
        '<p class="sw-sum"></p>' +
        '<div class="sw-owns"></div>' +
        '<div class="sw-card-foot"><span class="sw-el" title="Elapsed"></span><span class="sw-tk" title="Tokens"></span><span class="sw-unread"></span></div>'
      c.name = c.el.querySelector(".sw-name")
      c.role = c.el.querySelector(".sw-role")
      c.model = c.el.querySelector(".sw-model")
      c.badge = c.el.querySelector(".sw-badge")
      c.act = c.el.querySelector(".sw-act")
      c.actT = c.el.querySelector(".sw-act-t")
      c.actAgo = c.el.querySelector(".sw-act-ago")
      c.sum = c.el.querySelector(".sw-sum")
      c.owns = c.el.querySelector(".sw-owns")
      c.elapsed = c.el.querySelector(".sw-el")
      c.tk = c.el.querySelector(".sw-tk")
      c.unread = c.el.querySelector(".sw-unread")
      c.av = c.el.querySelector(".sw-av")
      c.ownsOpen = false
      c.el.addEventListener("click", function (e) {
        if (e.target.closest(".sw-owns-more")) return
        openDetail(name)
      })
      c.el.addEventListener("keydown", function (e) {
        if (e.target === c.el && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openDetail(name) }
      })
      return c
    }

    function renderOwns(c, owns) {
      var sig = owns.join("\n") + "|" + c.ownsOpen
      if (c.owns.dataset.sig === sig) return
      c.owns.dataset.sig = sig
      c.owns.textContent = ""
      c.owns.hidden = owns.length === 0
      var max = c.ownsOpen ? owns.length : 3
      owns.slice(0, max).forEach(function (p) {
        var chip = el("span", "chip sw-path", p)
        chip.title = p
        c.owns.appendChild(chip)
      })
      if (owns.length > 3) {
        var more = el("button", "chip sw-owns-more", c.ownsOpen ? "less" : "+" + (owns.length - 3))
        more.type = "button"
        more.setAttribute("aria-label", c.ownsOpen ? "Show fewer paths" : "Show all " + owns.length + " owned paths")
        more.onclick = function (e) { e.stopPropagation(); c.ownsOpen = !c.ownsOpen; renderOwns(c, owns) }
        c.owns.appendChild(more)
      }
    }

    function renderMembers(s) {
      var members = s.members || []
      setText(memH.querySelector(".sw-h-ct"), String(members.length))
      var keep = {}
      members.forEach(function (m, i) {
        keep[m.name] = 1
        var c = cards.get(m.name)
        if (!c) { c = makeCard(m.name); cards.set(m.name, c) }
        c.data = m
        var x = stateOf(m)
        var tone = stateTone(x)
        setText(c.name, m.name)
        setText(c.av, (m.name || "?").charAt(0).toUpperCase())
        setText(c.role, m.role || "member")
        var model = shortModel(m.model)
        setText(c.model, model || "default model")
        toggle(c.model, "sw-dim", !model)
        setAttr(c.model, "title", m.model || "Inherits the default member model")
        c.el.style.setProperty("--sw-role", roleVar(m.role))
        c.el.className = "card sw-card sw-s-" + x + " sw-t-" + tone
        c.badge.className = "sw-badge badge badge-" + x
        setText(c.badge, stateLabel(x))
        setAttr(c.el, "aria-label", m.name + ", " + (m.role || "member") + ", " + stateLabel(x) + ". Open details")
        // activity line: what it is doing now, or what it needs
        var act = ""
        if (x === "permission") act = "needs permission: " + ((m.permission && (m.permission.text || m.permission.action)) || "?")
        else if (x === "needs-user") act = "needs you: " + (m.needs || "")
        else if (x === "waiting") act = "waiting" + (m.waitingFor ? " for " + m.waitingFor : " on the board")
        else if (m.status === "working") act = (m.activity && m.activity.text) || "working"
        else if (m.task && x === "idle") act = m.task
        c.act.hidden = !act
        setText(c.actT, act)
        toggle(c.act, "sw-act-live", m.status === "working" && x !== "waiting")
        if (!(m.activity && m.activity.time && m.status === "working")) setText(c.actAgo, "")
        var sum = m.result || m.summary || ""
        if (x === "working" && !m.result) sum = m.task || ""
        setText(c.sum, sum)
        c.sum.hidden = !sum
        toggle(c.sum, "sw-sum-task", !m.result && !m.summary)
        var owns = Array.isArray(m.owns) ? m.owns : ownsFromBoard(s, m.name)
        renderOwns(c, owns)
        var tk = tokensOf(m.tokens)
        setText(c.tk, tk ? compact(tk) + " tok" : "")
        var un = +m.unread || 0
        setText(c.unread, un ? un + " unread" : "")
        c.unread.hidden = !un
        setAttr(c.unread, "title", un ? un + " board post" + (un === 1 ? "" : "s") + " it has not read yet" : null)
        if (grid.children[i] !== c.el) grid.insertBefore(c.el, grid.children[i] || null)
      })
      cards.forEach(function (c, name) { if (!keep[name]) { c.el.remove(); cards.delete(name) } })
    }

    // --- board
    function roleOfAgent(s, name) {
      if (name === "lead") return "lead"
      var list = s.members || []
      for (var i = 0; i < list.length; i++) if (list[i].name === name) return list[i].role
      return null
    }
    function matches(r, f) {
      if (f === "all") return true
      if (f === "mentions") return !!((r.mentions && r.mentions.length) || (r.to && r.kind !== "task" && r.kind !== "system"))
      return r.kind === f
    }
    var LIMIT = 40

    function renderBoard(s) {
      var list = s.board || []
      var nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80
      var keep = {}
      var counts = { all: 0, mentions: 0, report: 0, ask: 0 }
      var added = false
      list.forEach(function (r) {
        keep[r.seq] = 1
        FILTERS.forEach(function (f) { if (matches(r, f[0])) counts[f[0]]++ })
        var n = rows.get(r.seq)
        var sig = r.text + "|" + r.kind + "|" + r.to
        if (!n) {
          n = el("div", "sw-row")
          n.dataset.seq = r.seq
          rows.set(r.seq, n)
          added = true
        }
        if (n.dataset.sig !== sig) {
          n.dataset.sig = sig
          var role = roleOfAgent(s, r.agent)
          n.style.setProperty("--sw-role", role ? roleVar(role) : "var(--text-3)")
          var kind = r.kind && r.kind !== "post" ? '<span class="sw-kind sw-kind-' + esc(r.kind) + '">' + esc(r.kind) + "</span>" : ""
          var to = r.to ? '<span class="sw-to">→ ' + esc(r.to === "@all" ? "@all" : "@" + r.to) + "</span>" : ""
          var text = String(r.text || "")
          var long = text.length > 220 || text.split("\n").length > 3
          n.className = "sw-row" + (long ? " sw-long" : "") + (r.kind === "system" ? " sw-row-sys" : "")
          if (long) { n.tabIndex = 0; n.setAttribute("aria-expanded", "false") } else { n.removeAttribute("tabindex"); n.removeAttribute("aria-expanded") }
          n.innerHTML =
            '<span class="sw-row-av" aria-hidden="true">' + esc((r.agent || "?").charAt(0).toUpperCase()) + "</span>" +
            '<div class="sw-row-main"><div class="sw-row-meta"><b class="sw-row-who">' + esc(r.agent) + "</b>" + to + kind +
            '<span class="sw-row-sp"></span><span class="sw-row-seq">#' + esc(r.seq) + '</span><time class="sw-row-time"></time></div>' +
            '<div class="sw-row-text">' + richText(text) + "</div></div>"
        }
        setText(n.querySelector(".sw-row-time"), ago(r.time))
      })
      rows.forEach(function (n, seq) { if (!keep[seq]) { n.remove(); rows.delete(seq) } })
      // keep DOM order = seq order (rows only ever append at the end)
      var ordered = list.map(function (r) { return rows.get(r.seq) })
      for (var i = 0; i < ordered.length; i++) {
        if (feed.children[i] !== ordered[i]) feed.insertBefore(ordered[i], feed.children[i] || null)
      }
      FILTERS.forEach(function (f) { setText(chipEls[f[0]].querySelector(".sw-filter-n"), counts[f[0]] ? String(counts[f[0]]) : "") })
      setText(boardH.querySelector(".sw-h-ct"), list.length ? String(list.length) : "")
      applyFilter()
      if (added && (nearBottom || !feed.dataset.init)) {
        feed.dataset.init = "1"
        feed.scrollTop = feed.scrollHeight
      }
    }

    function setFilter(f) {
      filter = f
      showOlder = false
      applyFilter()
      feed.scrollTop = feed.scrollHeight
    }

    function applyFilter() {
      FILTERS.forEach(function (f) {
        var on = f[0] === filter
        toggle(chipEls[f[0]], "sw-on", on)
        chipEls[f[0]].setAttribute("aria-selected", String(on))
      })
      var list = (st && st.board) || []
      var visible = list.filter(function (r) { return matches(r, filter) })
      var cut = showOlder ? 0 : Math.max(0, visible.length - LIMIT)
      var shown = {}
      visible.slice(cut).forEach(function (r) { shown[r.seq] = 1 })
      rows.forEach(function (n, seq) { var h = !shown[seq]; if (n.hidden !== h) n.hidden = h })
      older.hidden = cut === 0
      setText(older, "Show " + cut + " older")
      feedEmpty.hidden = visible.length > 0
    }

    function jump(seq) {
      var n = rows.get(seq)
      if (!n) { S.toast && S.toast("Post #" + seq + " is older than the board shown here", "info"); return }
      if (n.hidden) { filter = "all"; showOlder = true; applyFilter() }
      var behavior = reduced.matches ? "auto" : "smooth"
      if (feed.scrollHeight > feed.clientHeight + 4 && getComputedStyle(feed).overflowY !== "visible") {
        feed.scrollTo({ top: Math.max(0, n.offsetTop - feed.clientHeight / 2 + n.offsetHeight / 2), behavior: behavior })
      } else n.scrollIntoView({ block: "center", behavior: behavior })
      n.classList.remove("sw-flash")
      void n.offsetWidth
      n.classList.add("sw-flash")
      setTimeout(function () { n.classList.remove("sw-flash") }, 1800)
    }

    // --- hive graph (static layout; animates only when a wire changes)
    function renderHive(s) {
      var members = s.members || []
      var names = members.map(function (m) { return m.name })
      var sig = names.join(",")
      var cx = 160, cy = 100
      if (hive.sig !== sig) {
        hive.sig = sig
        gNodes.textContent = ""
        gEdges.textContent = ""
        hive.nodes.clear()
        hive.edges.clear()
        var pos = { lead: [cx, cy] }
        var n = members.length
        var rx = n <= 2 ? 92 : 118, ry = n <= 2 ? 58 : 72
        members.forEach(function (m, i) {
          var a = -Math.PI / 2 + (i / Math.max(1, n)) * Math.PI * 2 + (n === 2 ? Math.PI / 2 : 0)
          pos[m.name] = [cx + rx * Math.cos(a), cy + ry * Math.sin(a)]
        })
        hive.pos = pos
        // fit the viewBox to the nodes (labels below each node, a little air around)
        var y0 = Infinity, y1 = -Infinity
        for (var k in pos) { y0 = Math.min(y0, pos[k][1]); y1 = Math.max(y1, pos[k][1]) }
        var top = Math.floor(y0 - 26), bottom = Math.ceil(y1 + 36)
        hiveSvg.setAttribute("viewBox", "0 " + top + " 320 " + (bottom - top))
        ;["lead"].concat(names).forEach(function (name) {
          var p = pos[name]
          var g = svg("g", { class: "sw-node" + (name === "lead" ? " sw-node-lead" : ""), transform: "translate(" + p[0].toFixed(1) + "," + p[1].toFixed(1) + ")" })
          var r = name === "lead" ? 17 : n > 8 ? 11 : 14
          var ring = svg("circle", { class: "sw-node-ring", r: r + 4 })
          var dot = svg("circle", { class: "sw-node-dot", r: r })
          var t = svg("text", { class: "sw-node-ini", "text-anchor": "middle", dy: "0.35em" })
          t.textContent = name.charAt(0).toUpperCase()
          var lbl = svg("text", { class: "sw-node-lbl", "text-anchor": "middle", y: r + 15 })
          lbl.textContent = name.length > 12 ? name.slice(0, 11) + "…" : name
          var title = svg("title", {})
          g.append(title, ring, dot, t, lbl)
          gNodes.appendChild(g)
          hive.nodes.set(name, { g: g, dot: dot, ring: ring, title: title, r: r })
        })
      }
      // node colors / states
      hive.nodes.forEach(function (node, name) {
        var m = null
        for (var i = 0; i < members.length; i++) if (members[i].name === name) m = members[i]
        var x = name === "lead" ? "lead" : stateOf(m)
        node.dot.style.fill = roleVar(name === "lead" ? "lead" : m && m.role)
        setAttr(node.g, "class", "sw-node sw-s-" + x + " sw-t-" + (name === "lead" ? "lead" : stateTone(x)) + (name === "lead" ? " sw-node-lead" : ""))
        setText(node.title, name === "lead" ? "lead" : name + " · " + (m && m.role) + " · " + stateLabel(x))
      })
      // wires
      var wires = (s.interactions || []).filter(function (w) { return hive.pos[w.from] && hive.pos[w.to] })
      var keep = {}
      wires.forEach(function (w) {
        var key = w.from + "\u0000" + w.to
        keep[key] = 1
        var e = hive.edges.get(key)
        var a = hive.pos[w.from], b = hive.pos[w.to]
        if (!e) {
          // slight curve so A→B and B→A do not overlap
          var mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2
          var dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1
          var k = 10
          var qx = mx - (dy / len) * k, qy = my + (dx / len) * k
          var path = svg("path", { class: "sw-edge", d: "M" + a[0].toFixed(1) + "," + a[1].toFixed(1) + " Q" + qx.toFixed(1) + "," + qy.toFixed(1) + " " + b[0].toFixed(1) + "," + b[1].toFixed(1) })
          gEdges.appendChild(path)
          e = { path: path }
          hive.edges.set(key, e)
        }
        setAttr(e.path, "stroke-width", Math.min(3.2, 1 + Math.log2(1 + (w.count || 1)) * 0.7).toFixed(2))
        toggle(e.path, "sw-edge-on", !!w.active)
        var prev = hive.wireLast.get(key)
        if (!hive.first && prev !== w.last + "|" + w.count) pulse(e.path, hive.nodes.get(w.to))
        hive.wireLast.set(key, w.last + "|" + w.count)
      })
      hive.edges.forEach(function (e, key) { if (!keep[key]) { e.path.remove(); hive.edges.delete(key) } })
      hive.first = false
    }
    function pulse(path, node) {
      if (reduced.matches) return
      path.classList.remove("sw-edge-pulse")
      void path.getBoundingClientRect()
      path.classList.add("sw-edge-pulse")
      if (node) {
        node.g.classList.remove("sw-node-pulse")
        void node.g.getBoundingClientRect()
        node.g.classList.add("sw-node-pulse")
      }
    }

    // --- member detail sheet
    function openDetail(name) {
      var m = null
      ;((st && st.members) || []).forEach(function (x) { if (x.name === name) m = x })
      var body = el("div", "sw-detail")
      var x = stateOf(m)
      var metaRow = el("div", "sw-d-meta")
      metaRow.style.setProperty("--sw-role", roleVar(m && m.role))
      metaRow.innerHTML =
        '<span class="badge badge-' + x + '">' + esc(stateLabel(x)) + "</span>" +
        '<span class="chip sw-d-role"><i class="sw-d-dot" aria-hidden="true"></i>' + esc((m && m.role) || "member") + "</span>" +
        '<span class="chip">' + esc(shortModel(m && m.model) || "default model") + "</span>"
      body.appendChild(metaRow)
      var loading = el("div", "sw-d-loading")
      loading.innerHTML = '<div class="skeleton"></div><div class="skeleton"></div><div class="skeleton sw-short"></div>'
      body.appendChild(loading)
      var sheet = S.sheet({
        title: name,
        body: body,
        actions: [
          { label: "Copy @" + name, kind: "ghost", onClick: function () { copy("@" + name); return false } },
          {
            label: "Open chat", kind: "primary",
            onClick: function () {
              var sid = (detail && (detail.session || detail.sessionID)) || (m && m.sessionID)
              if (sid) openChat(sid)
              else { S.toast && S.toast(name + " has no chat yet", "info"); return false }
            },
          },
        ],
      })
      var detail = null
      fetch("/api/member?name=" + encodeURIComponent(name), { cache: "no-store" })
        .then(function (r) {
          if (r.status === 404) throw new Error(name + " is no longer in this swarm")
          if (!r.ok) throw new Error("Could not load " + name + " (" + r.status + ")")
          return r.json()
        })
        .then(function (d) { detail = d; fillDetail(body, loading, d) })
        .catch(function (err) {
          loading.innerHTML = '<p class="sw-d-err">' + esc(err.message || String(err)) + "</p>"
        })
      return sheet
    }

    function fillDetail(body, loading, d) {
      loading.remove()
      var facts = el("dl", "sw-d-facts")
      var runMs = d.status === "working" && ms(d.startedAt) ? Date.now() - ms(d.startedAt) : d.ms
      ;[
        ["Runs", d.runs != null ? String(d.runs) : "—"],
        ["Elapsed", runMs != null ? clock(runMs) : "—"],
        ["Tokens", tokensOf(d.tokens) ? compact(tokensOf(d.tokens)) : "—"],
        ["Unread", String(d.unread || 0)],
      ].forEach(function (f) {
        var w = el("div", "sw-d-fact")
        w.append(el("dt", null, f[0]), el("dd", null, f[1]))
        facts.appendChild(w)
      })
      body.appendChild(facts)
      if (d.task) section("Task", el("p", "sw-d-task", d.task))
      if (d.result) section("Result", el("p", "sw-d-result", d.result))
      if (d.activity && d.activity.text && d.status === "working") section("Now", el("p", "sw-d-task", d.activity.text + (d.activity.time ? " · " + ago(d.activity.time) : "")))
      var rep = el("div", "sw-d-report sw-md")
      if (d.report) rep.innerHTML = S.md ? S.md(d.report) : "<pre>" + esc(d.report) + "</pre>"
      else rep.innerHTML = '<p class="muted">No report yet.</p>'
      section("Report", rep)
      var bl = el("div", "sw-d-board")
      var rowsD = d.board || []
      if (!rowsD.length) bl.innerHTML = '<p class="muted">No board posts by or for this member yet.</p>'
      rowsD.slice().forEach(function (r) {
        var role = roleOfAgent(st || {}, r.agent)
        var row = el("div", "sw-row sw-row-mini")
        row.style.setProperty("--sw-role", role ? roleVar(role) : "var(--text-3)")
        row.innerHTML =
          '<span class="sw-row-av" aria-hidden="true">' + esc((r.agent || "?").charAt(0).toUpperCase()) + "</span>" +
          '<div class="sw-row-main"><div class="sw-row-meta"><b class="sw-row-who">' + esc(r.agent) + "</b>" +
          (r.to ? '<span class="sw-to">→ @' + esc(r.to) + "</span>" : "") +
          '<span class="sw-row-sp"></span><span class="sw-row-seq">#' + esc(r.seq) + '</span><time class="sw-row-time">' + esc(ago(r.time)) + "</time></div>" +
          '<div class="sw-row-text">' + richText(r.text) + "</div></div>"
        bl.appendChild(row)
      })
      section("Board" + (rowsD.length ? " · " + rowsD.length : ""), bl)
      function section(title, node) {
        var sec = el("section", "sw-d-sec")
        sec.append(el("h3", "sw-d-h", title), node)
        body.appendChild(sec)
      }
    }

    // ------------------------------------------------------------ wiring
    var off = S.store.on("swarm", schedule)
    var ticker = setInterval(tick, 1000)
    var onVis = function () { if (!document.hidden) schedule() }
    document.addEventListener("visibilitychange", onVis)
    var onWide = function () { if (wide.matches) hiveSec.open = true }
    if (wide.addEventListener) wide.addEventListener("change", onWide)
    // first paint right away from whatever the store already holds
    lastRender = Date.now()
    render(S.store.get("swarm"))
    // the store may be empty on a cold start; fetch once so the view is not blank until the next push
    if (!S.store.get("swarm")) {
      fetch("/api/state", { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null }).then(function (s) {
        if (alive && s && !S.store.get("swarm")) render(s)
      }).catch(function () {})
    }

    return function cleanup() {
      alive = false
      if (timer) clearTimeout(timer)
      clearInterval(ticker)
      if (typeof off === "function") off()
      document.removeEventListener("visibilitychange", onVis)
      if (wide.removeEventListener) wide.removeEventListener("change", onWide)
      root.classList.remove("sw-host")
      view.remove()
    }
  }

  S.registerView("swarm", {
    title: "Swarm",
    icon: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M12 3.5l3.6 2.1v4.2L12 11.9 8.4 9.8V5.6z"/><path d="M7.2 11.9l3.6 2.1v4.2l-3.6 2.1-3.6-2.1V14z"/><path d="M16.8 11.9l3.6 2.1v4.2l-3.6 2.1-3.6-2.1V14z"/></svg>',
    mount: mount,
  })
})()
