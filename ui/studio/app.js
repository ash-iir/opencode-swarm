/* Swarm Studio core: window.Studio (api, store, router, shell layout, sheet, toast,
   confirm, h, esc, md, ago, clock, modelPicker, roleColor). Plain JS, no build step. */
(function () {
  "use strict"

  const doc = document
  const views = new Map()
  let navDef = null
  let started = false
  let booted = false

  /* ------------------------------------------------------------------ helpers */

  const ESC_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }
  function esc(text) {
    return String(text == null ? "" : text).replace(/[&<>"']/g, (c) => ESC_MAP[c])
  }

  function h(tag, attrs, ...children) {
    const el = doc.createElement(tag)
    if (attrs) {
      for (const key in attrs) {
        const v = attrs[key]
        if (v == null || v === false) continue
        if (key === "class" || key === "className") el.className = v
        else if (key === "text") el.textContent = v
        else if (key === "html") el.innerHTML = v
        else if (key === "style" && typeof v === "object") Object.assign(el.style, v)
        else if (key.startsWith("on") && typeof v === "function") el.addEventListener(key.slice(2).toLowerCase(), v)
        else if (key === "value" || key === "checked" || key === "disabled" || key === "selected") el[key] = v
        else el.setAttribute(key, v === true ? "" : String(v))
      }
    }
    append(el, children)
    return el
  }
  function append(el, children) {
    for (const c of children) {
      if (c == null || c === false || c === true) continue
      if (Array.isArray(c)) append(el, c)
      else el.appendChild(c instanceof Node ? c : doc.createTextNode(String(c)))
    }
  }

  function toMs(v) {
    if (v == null || v === "") return NaN
    if (typeof v === "number") return v < 1e12 ? v * 1000 : v
    if (v instanceof Date) return v.getTime()
    const n = Number(v)
    if (!Number.isNaN(n) && /^\d+$/.test(String(v))) return toMs(n)
    let t = Date.parse(v)
    if (Number.isNaN(t)) {
      // Tolerate "Sun 2026-12-06 6:50 PM CET (UTC+01:00)" style strings.
      const m = String(v).match(/(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?.*?UTC([+-]\d{2}):?(\d{2})/i)
      if (m) {
        let hr = Number(m[2]) % 12
        if (!m[5]) hr = Number(m[2])
        else if (m[5].toUpperCase() === "PM") hr += 12
        t = Date.parse(`${m[1]}T${String(hr).padStart(2, "0")}:${m[3]}:${m[4] || "00"}${m[6]}:${m[7]}`)
      }
    }
    return t
  }
  function ago(v) {
    const t = toMs(v)
    if (Number.isNaN(t)) return ""
    const s = Math.max(0, (Date.now() - t) / 1000)
    if (s < 45) return "now"
    if (s < 3600) return Math.max(1, Math.round(s / 60)) + "m"
    if (s < 86400) return Math.round(s / 3600) + "h"
    if (s < 86400 * 7 * 52) return Math.round(s / 86400) + "d"
    return Math.round(s / (86400 * 365)) + "y"
  }
  /* clock(duration ms) -> "4:05"; an epoch time or a date string means "elapsed since then". */
  function clock(ms) {
    let d = typeof ms === "number" ? ms : /^\d+(\.\d+)?$/.test(String(ms == null ? "" : ms)) ? Number(ms) : NaN
    if (Number.isNaN(d)) {
      const t = toMs(ms)
      d = Number.isNaN(t) ? 0 : Date.now() - t
    } else if (d > 1e12) d = Date.now() - d
    const total = Math.max(0, Math.floor((d || 0) / 1000))
    const hh = Math.floor(total / 3600)
    const mm = Math.floor((total % 3600) / 60)
    const ss = total % 60
    const p = (n) => String(n).padStart(2, "0")
    return hh ? `${hh}:${p(mm)}:${p(ss)}` : `${mm}:${p(ss)}`
  }

  const ROLES = ["code", "research", "review", "verify", "test", "docs", "lead"]
  function roleColor(role) {
    const r = String(role || "").toLowerCase()
    return ROLES.includes(r) ? `var(--role-${r})` : "var(--text-3)"
  }

  function reducedMotion() {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches
  }

  function isPhone() {
    return !window.matchMedia("(min-width: 900px)").matches
  }

  /* ------------------------------------------------------------------ icons */

  const svg = (d, extra) =>
    `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${extra || ""}>${d}</svg>`
  const icons = {
    menu: svg('<path d="M4 7h16M4 12h16M4 17h10"/>'),
    chat: svg('<path d="M20 12.5a7.5 7.5 0 0 1-11.2 6.5L4 20l1.1-4.3A7.5 7.5 0 1 1 20 12.5Z"/>'),
    swarm: svg('<circle cx="12" cy="12" r="2.6"/><circle cx="5" cy="6.5" r="1.8"/><circle cx="19" cy="6.5" r="1.8"/><circle cx="12" cy="20" r="1.8"/><path d="M6.6 7.6l3.3 2.6M17.4 7.6l-3.3 2.6M12 14.6v3.6"/>'),
    settings: svg('<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>'),
    bolt: svg('<path d="M13 2.5 4.5 13.5H11l-1 8 8.5-11H12l1-8Z" fill="currentColor" stroke="none"/>'),
    close: svg('<path d="M6 6l12 12M18 6 6 18"/>'),
    search: svg('<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/>'),
    check: svg('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
    chevron: svg('<path d="m9 6 6 6-6 6"/>'),
    down: svg('<path d="m6 9 6 6 6-6"/>'),
    copy: svg('<rect x="8.5" y="8.5" width="11" height="11" rx="2.5"/><path d="M15.5 8.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7.5a2 2 0 0 0 2 2h2.5"/>'),
    alert: svg('<path d="M12 4 2.8 19.5h18.4L12 4Z"/><path d="M12 10v4M12 17h.01"/>'),
    refresh: svg('<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 5v6h-6"/>'),
    cube: svg('<path d="M12 3 4 7.5v9L12 21l8-4.5v-9L12 3Z"/><path d="M4 7.5 12 12l8-4.5M12 12v9"/>'),
  }

  /* ------------------------------------------------------------------ api */

  async function api(path, opts) {
    const { method = "GET", body } = opts || {}
    const headers = { accept: "application/json" }
    if (method !== "GET") headers["x-swarm-token"] = window.SWARM_TOKEN || ""
    if (body !== undefined) headers["content-type"] = "application/json"
    let res
    try {
      res = await fetch(`/api/studio/${String(path).replace(/^\/+/, "")}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: "no-store",
      })
    } catch (err) {
      throw new Error("Can't reach the swarm server")
    }
    let data = null
    const text = await res.text()
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        data = null
      }
    }
    if (!res.ok) {
      const e = new Error((data && data.error) || `${res.status} ${res.statusText || "error"}`.trim())
      e.status = res.status
      e.data = data
      throw e
    }
    return data
  }

  /* ------------------------------------------------------------------ store */

  const store = (() => {
    const values = new Map()
    const subs = new Map()
    return {
      get: (key) => values.get(key),
      set(key, value) {
        values.set(key, value)
        const list = subs.get(key)
        if (!list) return
        for (const fn of [...list]) {
          try {
            fn(value, key)
          } catch (err) {
            console.warn("store listener failed", key, err)
          }
        }
      },
      on(key, fn) {
        if (!subs.has(key)) subs.set(key, new Set())
        subs.get(key).add(fn)
        return () => subs.get(key) && subs.get(key).delete(fn)
      },
    }
  })()

  /* ------------------------------------------------------------------ markdown-lite */

  function inline(text) {
    // text is already HTML-escaped. Protect code spans, then format.
    const slots = []
    const keep = (html) => `\u0000${slots.push(html) - 1}\u0000`
    let s = text.replace(/`([^`\n]+)`/g, (_, code) => keep(`<code>${code}</code>`))
    s = s.replace(/\bhttps?:\/\/[^\s<>"']+/g, (url) => {
      let tail = ""
      const m = url.match(/[.,;:!?)\]]+$/)
      if (m) {
        tail = m[0]
        url = url.slice(0, -tail.length)
      }
      return keep(`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`) + tail
    })
    s = s.replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>")
    s = s.replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?!\w)/g, "$1<em>$2</em>")
    s = s.replace(/(^|[^\w&])_([^_\s][^_\n]*?)_(?!\w)/g, "$1<em>$2</em>")
    s = s.replace(/(^|[\s(>[])@([a-zA-Z][\w.-]*[\w])/g, '$1<span class="chip chip-mention">@$2</span>')
    s = s.replace(/(^|[\s(>[])#(\d+)\b/g, '$1<span class="chip chip-ref">#$2</span>')
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => slots[Number(i)])
  }

  function md(src) {
    if (src == null) return ""
    const text = String(src).replace(/\r\n?/g, "\n")
    const out = []
    const lines = text.split("\n")
    let i = 0
    let para = []
    const flushPara = () => {
      if (para.length) out.push(`<p>${para.map((l) => inline(esc(l))).join("<br>")}</p>`)
      para = []
    }
    while (i < lines.length) {
      const line = lines[i]
      const fence = line.match(/^\s*(```+|~~~+)\s*([\w+#.-]*)\s*$/)
      if (fence) {
        flushPara()
        const mark = fence[1]
        const lang = fence[2]
        const body = []
        i++
        while (i < lines.length && !lines[i].trim().startsWith(mark)) body.push(lines[i++])
        i++
        out.push(
          `<div class="md-code"><div class="md-code-bar"><span>${esc(lang || "code")}</span>` +
            `<button type="button" class="md-copy" data-md-copy aria-label="Copy code">${icons.copy}<span>Copy</span></button></div>` +
            `<pre><code>${esc(body.join("\n"))}</code></pre></div>`,
        )
        continue
      }
      if (!line.trim()) {
        flushPara()
        i++
        continue
      }
      const head = line.match(/^(#{1,6})\s+(.*)$/)
      if (head) {
        flushPara()
        const lvl = Math.min(6, head[1].length + 2)
        out.push(`<h${lvl} class="md-h">${inline(esc(head[2]))}</h${lvl}>`)
        i++
        continue
      }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
        flushPara()
        out.push("<hr>")
        i++
        continue
      }
      if (/^\s*>/.test(line)) {
        flushPara()
        const q = []
        while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ""))
        out.push(`<blockquote>${md(q.join("\n"))}</blockquote>`)
        continue
      }
      const li = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/)
      if (li) {
        flushPara()
        const ordered = /\d/.test(li[2])
        const items = []
        while (i < lines.length) {
          const m = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/)
          if (m && /\d/.test(m[2]) === ordered) {
            items.push(m[3])
            i++
          } else if (items.length && /^\s{2,}\S/.test(lines[i])) {
            items[items.length - 1] += "\n" + lines[i].trim()
            i++
          } else break
        }
        const start = ordered ? parseInt(li[2], 10) : 1
        const tag = ordered ? "ol" : "ul"
        out.push(
          `<${tag}${ordered && start !== 1 ? ` start="${start}"` : ""}>` +
            items
              .map((it) => {
                const task = it.match(/^\[( |x|X)\]\s+(.*)$/s)
                if (task) return `<li class="md-task"><span class="md-box${task[1] !== " " ? " on" : ""}"></span>${inline(esc(task[2])).replace(/\n/g, "<br>")}</li>`
                return `<li>${inline(esc(it)).replace(/\n/g, "<br>")}</li>`
              })
              .join("") +
            `</${tag}>`,
        )
        continue
      }
      para.push(line)
      i++
    }
    flushPara()
    return out.join("")
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      const ta = h("textarea", { style: { position: "fixed", opacity: "0", top: "0" } })
      ta.value = text
      doc.body.appendChild(ta)
      ta.select()
      let ok = false
      try {
        ok = doc.execCommand("copy")
      } catch {}
      ta.remove()
      return ok
    }
  }

  /* ------------------------------------------------------------------ toast */

  let toastBox = null
  function toast(text, kind) {
    kind = kind || "info"
    if (!toastBox) {
      toastBox = h("div", { class: "toasts", role: "status", "aria-live": "polite" })
      doc.body.appendChild(toastBox)
    }
    const el = h("div", { class: `toast toast-${kind}` }, h("span", { class: "toast-dot", "aria-hidden": "true" }), h("span", { class: "toast-text", text }))
    toastBox.appendChild(el)
    while (toastBox.children.length > 3) toastBox.firstChild.remove()
    const remove = () => {
      el.classList.add("out")
      setTimeout(() => el.remove(), 220)
    }
    el.addEventListener("click", remove)
    setTimeout(remove, kind === "error" ? 5000 : 2800)
    return el
  }

  /* ------------------------------------------------------------------ sheet */

  const sheetStack = []
  const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'

  function sheet(opts) {
    const { title, body, actions, className } = opts || {}
    const prevFocus = doc.activeElement
    const bodyEl = h("div", { class: "sheet-body scroll" })
    if (body instanceof Node) bodyEl.appendChild(body)
    else if (body != null) bodyEl.innerHTML = String(body)
    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      const idx = sheetStack.indexOf(api_)
      if (idx >= 0) sheetStack.splice(idx, 1)
      wrap.classList.remove("open")
      wrap.classList.add("closing")
      setTimeout(() => wrap.remove(), reducedMotion() ? 0 : 200)
      if (!sheetStack.length) doc.body.classList.remove("has-sheet")
      if (prevFocus && prevFocus.focus && doc.contains(prevFocus)) prevFocus.focus({ preventScroll: true })
      if (opts && typeof opts.onClose === "function") opts.onClose()
    }
    const titleId = "sheet-t-" + Math.random().toString(36).slice(2, 8)
    const footer =
      actions && actions.length
        ? h(
            "div",
            { class: "sheet-actions" },
            actions.map((a) =>
              h("button", {
                type: "button",
                class: `btn ${a.kind === "primary" ? "btn-primary" : a.kind === "danger" ? "btn-danger" : "btn-ghost"}`,
                text: a.label,
                disabled: a.disabled,
                async onclick(ev) {
                  let r
                  try {
                    r = a.onClick ? await a.onClick(ev) : undefined
                  } catch (err) {
                    toast(err.message || String(err), "error")
                    return
                  }
                  if (r !== false) close()
                },
              }),
            ),
          )
        : null
    const panel = h(
      "div",
      { class: `sheet${className ? " " + className : ""}`, role: "dialog", "aria-modal": "true", "aria-labelledby": title ? titleId : null, tabindex: "-1" },
      h("div", { class: "sheet-grip", "aria-hidden": "true" }),
      title
        ? h(
            "div",
            { class: "sheet-head" },
            h("h2", { class: "sheet-title", id: titleId, text: title }),
            h("button", { type: "button", class: "btn btn-icon btn-ghost sheet-x", "aria-label": "Close", html: icons.close, onclick: close }),
          )
        : null,
      bodyEl,
      footer,
    )
    const wrap = h("div", { class: "sheet-wrap" }, h("div", { class: "sheet-backdrop", onclick: close }), panel)
    wrap.addEventListener("keydown", (ev) => {
      if (ev.key !== "Tab") return
      const items = [...panel.querySelectorAll(FOCUSABLE)].filter((n) => n.offsetParent !== null)
      if (!items.length) {
        ev.preventDefault()
        panel.focus()
        return
      }
      const first = items[0]
      const last = items[items.length - 1]
      if (ev.shiftKey && (doc.activeElement === first || doc.activeElement === panel)) {
        ev.preventDefault()
        last.focus()
      } else if (!ev.shiftKey && doc.activeElement === last) {
        ev.preventDefault()
        first.focus()
      }
    })
    // Drag the grip down to dismiss on phone.
    let startY = null
    let dy = 0
    panel.addEventListener(
      "touchstart",
      (ev) => {
        if (!isPhone()) return
        const t = ev.target
        if (!(t.closest(".sheet-grip") || t.closest(".sheet-head")) || t.closest("button")) return
        startY = ev.touches[0].clientY
        dy = 0
        panel.style.transition = "none"
      },
      { passive: true },
    )
    panel.addEventListener(
      "touchmove",
      (ev) => {
        if (startY == null) return
        dy = Math.max(0, ev.touches[0].clientY - startY)
        panel.style.transform = `translateY(${dy}px)`
      },
      { passive: true },
    )
    panel.addEventListener("touchend", () => {
      if (startY == null) return
      startY = null
      panel.style.transition = ""
      panel.style.transform = ""
      if (dy > 90) close()
    })
    doc.body.appendChild(wrap)
    doc.body.classList.add("has-sheet")
    const api_ = { close, el: panel, body: bodyEl }
    sheetStack.push(api_)
    requestAnimationFrame(() => {
      wrap.classList.add("open")
      const target = panel.querySelector("[autofocus]") || panel
      target.focus({ preventScroll: true })
    })
    return api_
  }

  function confirm(text, opts) {
    const danger = !!(opts && opts.danger)
    return new Promise((resolve) => {
      let answer = false
      sheet({
        title: (opts && opts.title) || (danger ? "Are you sure?" : "Confirm"),
        body: h("p", { class: "sheet-text", text }),
        className: "sheet-confirm",
        actions: [
          { label: (opts && opts.cancelLabel) || "Cancel", kind: "ghost" },
          { label: (opts && opts.okLabel) || (danger ? "Delete" : "OK"), kind: danger ? "danger" : "primary", onClick: () => (answer = true) },
        ],
        onClose: () => resolve(answer),
      })
    })
  }

  /* ------------------------------------------------------------------ model picker */

  function modelLabel(value, special, emptyLabel) {
    if (value === "lead") return "Same as lead"
    if (value === "default") return "OpenCode default"
    if (!value) return emptyLabel || (special && special.includes("default") ? "OpenCode default" : "Choose a model")
    const m = ((Studio.boot && Studio.boot.models) || []).find((x) => x.id === value)
    return m ? m.name : value.split("/").pop()
  }

  function modelPicker(opts) {
    const o = opts || {}
    const special = o.special || []
    let value = o.value == null ? "" : o.value
    const nameEl = h("span", { class: "mp-name" })
    const provEl = h("span", { class: "mp-prov" })
    const btn = h(
      "button",
      { type: "button", class: "model-picker select", "aria-haspopup": "dialog", onclick: open },
      h("span", { class: "mp-dot", "aria-hidden": "true" }),
      h("span", { class: "mp-text" }, nameEl, provEl),
      h("span", { class: "mp-caret", html: icons.down }),
    )
    if (o.disabled) btn.disabled = true
    function render() {
      nameEl.textContent = modelLabel(value, special, o.emptyLabel)
      btn.classList.toggle("is-empty", !value)
      const prov = value && value.includes("/") ? value.split("/")[0] : ""
      provEl.textContent = prov
      btn.dataset.value = value
      btn.setAttribute("aria-label", `${o.title || "Model"}: ${nameEl.textContent}`)
    }
    function open() {
      const boot = Studio.boot || {}
      const models = boot.models || []
      const search = h("input", {
        class: "input mp-search",
        type: "search",
        placeholder: "Search models",
        autocomplete: "off",
        spellcheck: "false",
        "aria-label": "Search models",
      })
      const list = h("div", { class: "mp-list", role: "listbox" })
      let ref
      const pick = (id) => {
        value = id
        render()
        ref.close()
        if (o.onChange) o.onChange(id)
      }
      const option = (id, title, sub) =>
        h(
          "button",
          { type: "button", class: `mp-opt${id === value ? " on" : ""}`, role: "option", "aria-selected": id === value ? "true" : "false", onclick: () => pick(id) },
          h("span", { class: "mp-opt-text" }, h("span", { class: "mp-opt-name", text: title }), sub ? h("span", { class: "mp-opt-sub", text: sub }) : null),
          h("span", { class: "mp-check", html: id === value ? icons.check : "" }),
        )
      const draw = () => {
        const q = search.value.trim().toLowerCase()
        list.textContent = ""
        const specials = []
        if (special.includes("lead")) specials.push(option("lead", "Same as lead", boot.leadModel ? modelLabel(boot.leadModel) : "Follows the lead session"))
        if (special.includes("default")) specials.push(option("default", "OpenCode default", boot.defaultModel ? modelLabel(boot.defaultModel) : ""))
        if (!q && specials.length) list.appendChild(h("div", { class: "mp-group" }, specials))
        const groups = new Map()
        for (const m of models) {
          if (q && !`${m.name} ${m.id} ${m.provider}`.toLowerCase().includes(q)) continue
          const p = m.provider || m.id.split("/")[0]
          if (!groups.has(p)) groups.set(p, [])
          groups.get(p).push(m)
        }
        for (const [p, ms] of groups) {
          list.appendChild(
            h(
              "div",
              { class: "mp-group" },
              h("div", { class: "mp-group-head", text: p }),
              ms.map((m) => option(m.id, m.name, m.id === boot.defaultModel ? "default" : m.id.split("/").slice(1).join("/"))),
            ),
          )
        }
        if (!list.children.length) list.appendChild(h("div", { class: "mp-none muted", text: q ? `No model matches "${search.value}"` : "No models available" }))
      }
      search.addEventListener("input", draw)
      search.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          const first = list.querySelector(".mp-opt")
          if (first) first.click()
        }
      })
      draw()
      ref = sheet({ title: o.title || "Model", body: h("div", { class: "mp" }, search, list), className: "sheet-picker" })
      if (!isPhone()) setTimeout(() => search.focus(), 30)
    }
    render()
    btn.setValue = (v) => {
      value = v == null ? "" : v
      render()
    }
    btn.getValue = () => value
    return btn
  }

  /* ------------------------------------------------------------------ router */

  function parseHash() {
    const raw = decodeURIComponent((location.hash || "").replace(/^#\/?/, ""))
    const parts = raw.split("/").filter(Boolean)
    const view = parts[0]
    if (view === "swarm") return { view: "swarm", id: parts[1] }
    if (view === "settings") return { view: "settings", section: parts[1] }
    if (view === "chat" && parts[1]) return { view: "chat", id: parts.slice(1).join("/") }
    return { view: "chat", id: (Studio.boot && Studio.boot.lead) || undefined }
  }
  function hashFor(r) {
    if (!r || !r.view) return "#/chat"
    if (r.view === "chat") return r.id ? `#/chat/${encodeURIComponent(r.id)}` : "#/chat"
    if (r.view === "settings") return r.section ? `#/settings/${encodeURIComponent(r.section)}` : "#/settings"
    if (r.view === "swarm") return r.id ? `#/swarm/${encodeURIComponent(r.id)}` : "#/swarm"
    return `#/${r.view}`
  }
  function go(route) {
    if (typeof route === "string") route = { view: route }
    const next = hashFor(route)
    if (location.hash === next) onRoute()
    else location.hash = next
  }

  /* ------------------------------------------------------------------ shell DOM */

  const ui = {}
  let current = { id: null, cleanup: null, el: null }
  let lastChat = null

  function buildShell() {
    const root = doc.getElementById("app") || doc.body.appendChild(h("div", { id: "app" }))
    root.className = "app"
    root.textContent = ""
    ui.sidebar = h("aside", { class: "sidebar", id: "sidebar", "aria-label": "Projects and sessions" })
    ui.sideHead = h(
      "div",
      { class: "side-head" },
      h("div", { class: "brand" }, h("span", { class: "brand-mark", html: brandMark() }), h("span", { class: "brand-name" }, "Swarm ", h("b", { text: "Studio" }))),
      h("button", { type: "button", class: "btn btn-icon btn-ghost side-close", "aria-label": "Close sessions", html: icons.close, onclick: closeDrawer }),
    )
    ui.navMount = h("div", { class: "side-nav scroll" })
    ui.sidebar.append(ui.sideHead, ui.navMount)

    ui.menuBtn = h("button", { type: "button", class: "btn btn-icon btn-ghost menu-btn", "data-action": "menu", "aria-label": "Open menu", "aria-controls": "sidebar", "aria-expanded": "false", html: icons.menu, onclick: openDrawer })
    ui.title = h("h1", { class: "top-title" })
    ui.titleSub = h("div", { class: "top-sub" })
    ui.yolo = h("button", { type: "button", class: "yolo-badge", hidden: true, "aria-label": "YOLO mode is on. Open settings", onclick: () => go({ view: "settings", section: "yolo" }) }, h("span", { class: "yolo-icon", html: icons.bolt }), h("span", { text: "YOLO" }))
    ui.live = h("span", { class: "live", "data-state": "connecting", title: "Connecting", role: "img", "aria-label": "Connecting" }, h("span", { class: "dot" }))
    ui.topbar = h(
      "header",
      { class: "topbar" },
      ui.menuBtn,
      h("div", { class: "top-titles" }, ui.title, ui.titleSub),
      h("div", { class: "top-right" }, ui.yolo, ui.live),
    )
    ui.view = h("main", { class: "view", id: "view", tabindex: "-1" })
    ui.tabs = {}
    ui.tabbar = h("nav", { class: "tabbar", "aria-label": "Sections" })
    for (const [id, label] of [
      ["chat", "Chats"],
      ["swarm", "Swarm"],
      ["settings", "Settings"],
    ]) {
      const badge = h("span", { class: "tab-badge", hidden: true })
      const btn = h(
        "a",
        {
          class: "tab",
          href: id === "chat" ? "#/chat" : `#/${id}`,
          "data-tab": id,
          onclick(ev) {
            ev.preventDefault()
            if (id === "chat") go({ view: "chat", id: lastChat || (Studio.boot && Studio.boot.lead) })
            else go({ view: id })
          },
        },
        h("span", { class: "tab-icon", html: icons[id] }, badge),
        h("span", { class: "tab-label", text: label }),
      )
      ui.tabs[id] = { btn, badge }
      ui.tabbar.appendChild(btn)
    }
    ui.main = h("div", { class: "main" }, ui.topbar, ui.view, ui.tabbar)
    ui.backdrop = h("div", { class: "drawer-backdrop", onclick: closeDrawer })
    root.append(ui.sidebar, ui.main, ui.backdrop)
  }

  function brandMark() {
    return `<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M12 2.6 20.2 7.3v9.4L12 21.4 3.8 16.7V7.3Z" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 7.4 16.2 9.8v4.6L12 16.8 7.8 14.4V9.8Z" fill="currentColor"/></svg>`
  }

  /* drawer */
  function openDrawer() {
    if (!isPhone()) return
    doc.body.classList.add("drawer-open")
    ui.menuBtn.setAttribute("aria-expanded", "true")
    ui.sidebar.setAttribute("aria-modal", "true")
    ui.sidebar.setAttribute("role", "dialog")
    setTimeout(() => {
      const f = ui.sidebar.querySelector(".side-nav " + FOCUSABLE) || ui.sidebar.querySelector(FOCUSABLE)
      if (f) f.focus({ preventScroll: true })
    }, 60)
  }
  function closeDrawer() {
    if (!doc.body.classList.contains("drawer-open")) return
    doc.body.classList.remove("drawer-open")
    ui.menuBtn.setAttribute("aria-expanded", "false")
    ui.sidebar.removeAttribute("aria-modal")
    ui.sidebar.removeAttribute("role")
    if (isPhone()) ui.menuBtn.focus({ preventScroll: true })
  }
  function drawerSwipe() {
    let sx = null
    let sy = 0
    let mode = null
    let w = 300
    const sb = ui.sidebar
    doc.addEventListener(
      "touchstart",
      (ev) => {
        if (!isPhone() || sheetStack.length) return
        const t = ev.touches[0]
        const open = doc.body.classList.contains("drawer-open")
        if (!open && t.clientX > 22) return
        if (open && !(ev.target.closest(".sidebar") || ev.target.closest(".drawer-backdrop"))) return
        sx = t.clientX
        sy = t.clientY
        mode = null
        w = sb.offsetWidth || 300
      },
      { passive: true },
    )
    doc.addEventListener(
      "touchmove",
      (ev) => {
        if (sx == null) return
        const t = ev.touches[0]
        const dx = t.clientX - sx
        if (!mode) {
          if (Math.abs(dx) < 8 && Math.abs(t.clientY - sy) < 8) return
          mode = Math.abs(dx) > Math.abs(t.clientY - sy) ? "x" : "y"
          if (mode === "x") doc.body.classList.add("drawer-drag")
        }
        if (mode !== "x") return
        const open = doc.body.classList.contains("drawer-open")
        const x = Math.max(-w, Math.min(0, open ? dx : -w + dx))
        sb.style.transform = `translate3d(${x}px,0,0)`
        ui.backdrop.style.opacity = String(1 + x / w)
      },
      { passive: true },
    )
    doc.addEventListener("touchend", (ev) => {
      if (sx == null) return
      const dx = (ev.changedTouches[0] || {}).clientX - sx
      const wasX = mode === "x"
      sx = null
      mode = null
      doc.body.classList.remove("drawer-drag")
      sb.style.transform = ""
      ui.backdrop.style.opacity = ""
      if (!wasX) return
      const open = doc.body.classList.contains("drawer-open")
      if (!open && dx > 70) openDrawer()
      else if (open && dx < -70) closeDrawer()
    })
  }

  /* title */
  let sessionTitleCache = new Map()
  let titleReq = null
  function sessionTitle(id) {
    const list = store.get("sessions")
    if (Array.isArray(list)) {
      const s = list.find((x) => x && x.id === id)
      if (s) return s.title || "Untitled"
    }
    return sessionTitleCache.get(id)
  }
  function updateTitle() {
    const r = Studio.route || {}
    let title = ""
    let sub = ""
    if (r.view === "chat") {
      title = (r.id && sessionTitle(r.id)) || ""
      if (!title && r.id && titleReq !== r.id) {
        titleReq = r.id
        const id = r.id
        api(`session?id=${encodeURIComponent(id)}`)
          .then((d) => {
            if (d && d.session) {
              sessionTitleCache.set(id, d.session.title || "Untitled")
              if (Studio.route.id === id) updateTitle()
            }
          })
          .catch(() => {})
      }
      if (!title) title = r.id === (Studio.boot && Studio.boot.lead) ? "Lead" : "Chat"
      sub = r.id && Studio.boot && r.id === Studio.boot.lead ? "Swarm lead" : ""
    } else {
      const v = views.get(r.view)
      title = (v && v.title) || (r.view === "swarm" ? "Swarm" : r.view === "settings" ? "Settings" : "Studio")
      if (r.view === "swarm") {
        const st = store.get("swarm")
        const goal = st && (st.goal || "")
        sub = goal ? String(goal).split("\n")[0] : ""
      }
    }
    if (ui.title.textContent !== title) ui.title.textContent = title
    if (ui.titleSub.textContent !== sub) ui.titleSub.textContent = sub
    ui.titleSub.hidden = !sub
    doc.title = title ? `${title} · Swarm Studio` : "Swarm Studio"
  }

  /* views */
  function emptyState(iconSvg, title, sub, action) {
    return h(
      "div",
      { class: "empty" },
      h("div", { class: "empty-icon", html: iconSvg }),
      h("div", { class: "empty-title", text: title }),
      sub ? h("div", { class: "empty-sub", text: sub }) : null,
      action || null,
    )
  }

  function unmountCurrent() {
    if (typeof current.cleanup === "function") {
      try {
        current.cleanup()
      } catch (err) {
        console.warn("view cleanup failed", err)
      }
    }
    current = { id: null, cleanup: null, el: null, missing: false }
  }

  function mountView(route) {
    const def = views.get(route.view)
    if (current.id === route.view && !current.missing && def && current.el) {
      if (typeof def.update === "function") {
        try {
          def.update(route)
        } catch (err) {
          console.error(err)
        }
      } else if (current.routeKey !== hashFor(route)) {
        remount(route, def)
      }
      current.routeKey = hashFor(route)
      return
    }
    remount(route, def)
  }

  function remount(route, def) {
    unmountCurrent()
    ui.view.textContent = ""
    const el = h("section", { class: `view-pane view-${route.view}`, "data-view": route.view })
    ui.view.appendChild(el)
    current = { id: route.view, el, cleanup: null, missing: !def, routeKey: hashFor(route) }
    if (!def) {
      el.appendChild(
        emptyState(icons[route.view] || icons.cube, "Nothing here yet", "This part of the studio didn't load. Reload the page to try again.", h("button", { class: "btn btn-ghost", type: "button", text: "Reload", onclick: () => location.reload() })),
      )
      return
    }
    try {
      const c = def.mount(el, route)
      current.cleanup = typeof c === "function" ? c : null
    } catch (err) {
      console.error("view mount failed", route.view, err)
      el.textContent = ""
      el.appendChild(emptyState(icons.alert, "This view hit a snag", err && err.message ? err.message : String(err), h("button", { class: "btn btn-ghost", type: "button", text: "Try again", onclick: () => remount(route, def) })))
    }
  }

  function onRoute() {
    if (!booted) return
    const route = parseHash()
    if (route.view === "chat" && !route.id) {
      route.id = lastChat || (Studio.boot && Studio.boot.lead)
      if (route.id) {
        history.replaceState(null, "", hashFor(route))
      }
    }
    if (route.view === "chat" && route.id) lastChat = route.id
    Studio.route = route
    doc.body.dataset.view = route.view
    for (const id in ui.tabs) {
      const on = id === route.view
      ui.tabs[id].btn.classList.toggle("on", on)
      if (on) ui.tabs[id].btn.setAttribute("aria-current", "page")
      else ui.tabs[id].btn.removeAttribute("aria-current")
    }
    store.set("route", route)
    mountView(route)
    updateTitle()
    if (isPhone()) closeDrawer()
  }

  /* nav */
  let navCleanup = null
  function mountNav() {
    if (!ui.navMount) return
    if (typeof navCleanup === "function") {
      try {
        navCleanup()
      } catch {}
    }
    ui.navMount.textContent = ""
    if (!navDef) {
      ui.navMount.appendChild(emptyState(icons.chat, "No sessions list", "The sessions list didn't load."))
      return
    }
    try {
      const c = navDef.mount(ui.navMount)
      navCleanup = typeof c === "function" ? c : null
    } catch (err) {
      console.error("nav mount failed", err)
      ui.navMount.appendChild(emptyState(icons.alert, "Sessions list failed", err && err.message ? err.message : String(err)))
    }
  }

  /* ------------------------------------------------------------------ swarm state (SSE) */

  let es = null
  let backoff = 1000
  let retryTimer = null
  function setLive(state) {
    if (!ui.live) return
    ui.live.dataset.state = state
    const label = state === "live" ? "Live" : state === "connecting" ? "Connecting" : "Reconnecting"
    ui.live.title = label
    ui.live.setAttribute("aria-label", label)
  }
  function connect() {
    clearTimeout(retryTimer)
    retryTimer = null
    if (es) {
      try {
        es.close()
      } catch {}
    }
    if (typeof EventSource === "undefined") return
    es = new EventSource("/api/events")
    es.addEventListener("open", () => {
      backoff = 1000
      setLive("live")
    })
    es.addEventListener("state", (ev) => {
      let data
      try {
        data = JSON.parse(ev.data)
      } catch {
        return
      }
      setLive("live")
      store.set("swarm", data)
    })
    es.addEventListener("error", () => {
      if (es && es.readyState === EventSource.OPEN) return
      setLive("offline")
      try {
        es.close()
      } catch {}
      es = null
      if (doc.hidden) return // reconnect on return
      retryTimer = setTimeout(connect, backoff)
      backoff = Math.min(backoff * 2, 30000)
    })
  }
  doc.addEventListener("visibilitychange", () => {
    if (!doc.hidden && booted && !es) {
      backoff = 1000
      connect()
    }
  })
  window.addEventListener("online", () => {
    if (booted && !es) connect()
  })

  function needsUser(st) {
    if (!st || !Array.isArray(st.members)) return 0
    return st.members.filter((m) => m && (m.state === "permission" || m.state === "needs-user")).length
  }
  function waveRunning(st) {
    if (!st) return false
    if (Array.isArray(st.waves) && st.waves.some((w) => w && (w.running > 0 || w.open > 0))) return true
    return !!(st.stats && st.stats.working > 0)
  }
  function onSwarm(st) {
    const n = needsUser(st)
    const t = ui.tabs && ui.tabs.swarm
    if (t) {
      const txt = n ? String(n > 9 ? "9+" : n) : ""
      if (t.badge.textContent !== txt) t.badge.textContent = txt
      t.badge.hidden = !n
      t.btn.classList.toggle("pulse", waveRunning(st) && !n)
      t.btn.setAttribute("aria-label", n ? `Swarm, ${n} need you` : "Swarm")
    }
    if (st && typeof st.yolo === "boolean") {
      const s = store.get("settings")
      if (!s || s.yolo !== st.yolo) applyYolo(st.yolo)
    }
    if (Studio.route && Studio.route.view === "swarm") updateTitle()
  }

  /* ------------------------------------------------------------------ settings, theme */

  const darkMq = window.matchMedia("(prefers-color-scheme: dark)")
  function applyTheme() {
    const s = store.get("settings") || {}
    const pref = s.theme === "light" || s.theme === "dark" ? s.theme : "auto"
    const theme = pref === "auto" ? (darkMq.matches ? "dark" : "light") : pref
    doc.documentElement.dataset.theme = theme
    doc.documentElement.dataset.themePref = pref
    doc.documentElement.style.colorScheme = theme
    const meta = doc.querySelector('meta[name="theme-color"]')
    if (meta) meta.setAttribute("content", theme === "light" ? "#f7f6f3" : "#0d0f12")
  }
  if (darkMq.addEventListener) darkMq.addEventListener("change", applyTheme)
  function applyYolo(on) {
    if (!ui.yolo) return
    ui.yolo.hidden = !on
    doc.body.classList.toggle("yolo-on", !!on)
  }
  function onSettings(s) {
    applyTheme()
    applyYolo(!!(s && s.yolo))
    if (Studio.boot && s) Studio.boot.settings = s
  }

  /* ------------------------------------------------------------------ keyboard (phone) */

  function isTextInput(el) {
    if (!el) return false
    if (el.isContentEditable) return true
    if (el.tagName === "TEXTAREA") return true
    if (el.tagName !== "INPUT") return false
    return !/^(button|checkbox|radio|range|submit|reset|file|color|image)$/i.test(el.type || "")
  }
  function keyboardWatch() {
    const sync = () => {
      const focused = isTextInput(doc.activeElement) && !doc.activeElement.closest(".sheet-wrap")
      doc.body.classList.toggle("kb-open", isPhone() && focused)
    }
    doc.addEventListener("focusin", sync)
    doc.addEventListener("focusout", () => setTimeout(sync, 0))
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", sync)
    }
  }

  /* ------------------------------------------------------------------ boot */

  function skeleton() {
    const root = doc.getElementById("app")
    if (!root || root.querySelector(".boot")) return
    root.className = "app booting"
    root.innerHTML = bootSkeletonHtml()
  }
  function bootSkeletonHtml() {
    return `<div class="boot" aria-busy="true" aria-label="Loading"><div class="boot-side"><div class="skeleton sk-line w60"></div><div class="skeleton sk-row"></div><div class="skeleton sk-row"></div><div class="skeleton sk-row"></div></div><div class="boot-main"><div class="boot-top"><div class="skeleton sk-pill"></div><div class="skeleton sk-line w40"></div></div><div class="boot-body"><div class="skeleton sk-bubble r"></div><div class="skeleton sk-bubble"></div><div class="skeleton sk-bubble short"></div></div></div></div>`
  }

  function bootError(err) {
    const root = doc.getElementById("app") || doc.body
    root.className = "app booting"
    root.textContent = ""
    const btn = h("button", {
      type: "button",
      class: "btn btn-primary",
      html: `${icons.refresh}<span>Retry</span>`,
      onclick() {
        btn.disabled = true
        boot()
      },
    })
    root.appendChild(
      h(
        "div",
        { class: "boot-error", role: "alert" },
        h("div", { class: "boot-error-icon", html: brandMark() }),
        h("h1", { text: "Can't reach the swarm" }),
        h("p", { class: "muted", text: "The studio couldn't load its data. Make sure OpenCode is still running, then try again." }),
        h("code", { class: "boot-error-detail", text: (err && err.message) || String(err) }),
        btn,
      ),
    )
  }

  async function boot() {
    skeleton()
    let data
    try {
      data = await api("boot")
    } catch (err) {
      console.warn("boot failed", err)
      bootError(err)
      return
    }
    Studio.boot = data || {}
    store.set("settings", Studio.boot.settings || {})
    booted = true
    buildShell()
    applyTheme()
    applyYolo(!!(Studio.boot.settings && Studio.boot.settings.yolo))
    store.on("swarm", onSwarm)
    store.on("sessions", () => Studio.route && Studio.route.view === "chat" && updateTitle())
    mountNav()
    drawerSwipe()
    keyboardWatch()
    onRoute()
    // Prime the swarm state quickly, then keep it live.
    fetch("/api/state", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((st) => st && !store.get("swarm") && store.set("swarm", st))
      .catch(() => {})
    connect()
  }

  function start() {
    if (started) return
    started = true
    applyTheme()
    window.addEventListener("hashchange", onRoute)
    doc.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape") return
      if (sheetStack.length) {
        ev.preventDefault()
        sheetStack[sheetStack.length - 1].close()
      } else if (doc.body.classList.contains("drawer-open")) {
        ev.preventDefault()
        closeDrawer()
      }
    })
    // Copy buttons in rendered markdown.
    doc.addEventListener("click", async (ev) => {
      const btn = ev.target.closest && ev.target.closest("[data-md-copy]")
      if (!btn) return
      const code = btn.closest(".md-code")
      const pre = code && code.querySelector("pre")
      if (!pre) return
      const ok = await copyText(pre.textContent)
      const label = btn.querySelector("span")
      if (label) {
        label.textContent = ok ? "Copied" : "Failed"
        btn.classList.toggle("ok", ok)
        setTimeout(() => {
          label.textContent = "Copy"
          btn.classList.remove("ok")
        }, 1500)
      }
    })
    window.matchMedia("(min-width: 900px)").addEventListener("change", (e) => {
      if (e.matches) closeDrawer()
    })
    boot()
  }

  /* ------------------------------------------------------------------ public */

  function registerView(id, def) {
    if (!id || !def || typeof def.mount !== "function") {
      console.warn("registerView: needs an id and a mount function", id)
      return
    }
    views.set(id, def)
    if (ui.tabs && ui.tabs[id] && def.icon) ui.tabs[id].btn.querySelector(".tab-icon").firstChild.outerHTML = def.icon
    if (booted && Studio.route && Studio.route.view === id && current.missing) remount(Studio.route, def)
  }
  function registerNav(def) {
    if (!def || typeof def.mount !== "function") return
    navDef = def
    if (booted) mountNav()
  }

  const Studio = {
    boot: null,
    route: { view: "chat" },
    api,
    store,
    go,
    registerView,
    registerNav,
    openDrawer,
    closeDrawer,
    sheet,
    toast,
    confirm,
    h,
    esc,
    md,
    ago,
    clock,
    toMs,
    modelPicker,
    modelLabel,
    roleColor,
    icons,
    isPhone,
    copy: copyText,
    // Lets a view refresh the top bar title after it learns a session's name.
    setTitle(id, title) {
      if (id && title) sessionTitleCache.set(id, title)
      if (booted) updateTitle()
    },
  }
  store.on("settings", onSettings)
  window.Studio = Studio
  applyTheme()

  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", () => setTimeout(start, 0))
  else setTimeout(start, 0)
})()
