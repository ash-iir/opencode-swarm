# Swarm Studio: build contract

Swarm Studio is the web app served by the plugin's local server (127.0.0.1, opened in
Chrome on an Android phone running OpenCode in Termux, and on desktop). It replaces the
read-only dashboards: from here the user creates sessions and projects, chats with any
session, watches and drives the swarm, and changes every setting.

**Primary device: a phone (360 to 412 px wide, touch, Chrome Android).** Desktop must also
look great (>= 1024 px). Everything is plain HTML/CSS/JS: no build step, no frameworks, no
CDNs, no external fonts or images (the page must work offline). Never mention any other
product or tool by name in code, comments or copy.

## Files (each has exactly one owner)

| File | Owner | What |
| --- | --- | --- |
| `index.html` | shell | Page skeleton. Loads, in order: `studio.css`, `nav.css`, `chat.css`, `swarm.css`, `settings.css`, then `app.js`, `nav.js`, `chat.js`, `swarm.js`, `settings.js` (`<link rel="stylesheet" href="x.css">`, `<script src="x.js"></script>`, exactly that form: the server inlines them). |
| `studio.css`, `app.js` | shell | Design tokens, base components, layout, router, `window.Studio` core. |
| `nav.css`, `nav.js` | nav | Projects + sessions list (sidebar on desktop, drawer on phone), New session, New project, rename / archive / delete. |
| `chat.css`, `chat.js` | chat | The conversation view for one session: messages, tool calls, composer, model chip, stop. |
| `swarm.css`, `swarm.js` | swarm | Live swarm view: wave progress, members, board feed, attention, member detail. |
| `settings.css`, `settings.js` | settings | Settings view: YOLO, models (member default, per role, fallbacks), coordination, projects root, theme, classic dashboards link. |

A module never edits another module's file. If you need something from the core that the
contract does not give you, implement it locally inside your own module and note it in your
report.

## Runtime: `window.Studio` (from app.js)

```js
Studio.boot            // GET /api/studio/boot payload, loaded before any view mounts (see API)
Studio.api(path, { method = "GET", body } = {})   // fetch(`/api/studio/${path}`), JSON in/out.
                                                   // Adds header x-swarm-token: window.SWARM_TOKEN on non-GET.
                                                   // Rejects with Error(message) when !ok (message = body.error).
Studio.store.get(key) / .set(key, value) / .on(key, fn) -> off()
  // keys: "settings" (object), "swarm" (latest /api/state), "route" (object),
  //       "sessions" (array, owned by nav), "projects" (array, owned by nav)
Studio.route           // { view: "chat" | "swarm" | "settings", id?: string, section?: string }
Studio.go(route)       // updates location.hash: #/chat/<id>, #/swarm, #/settings, #/settings/<section>
Studio.registerView(id, { title, icon, mount(el, route) -> cleanup?, update?(route) })
                       // id: "chat" | "swarm" | "settings". icon = inline SVG string (24px viewBox).
                       // mount when the view becomes active; cleanup on leave; update on route change within it.
Studio.registerNav({ mount(el) -> cleanup? })   // nav.js mounts the projects/sessions list into the sidebar/drawer
Studio.closeDrawer()   // nav calls it after the user picks a session on a phone
Studio.sheet({ title, body /* Node|string */, actions: [{ label, kind: "primary"|"ghost"|"danger", onClick /* may return false to keep open */ }] }) -> { close() }
                       // bottom sheet on phone, centered dialog on desktop; Esc/backdrop closes; focus trapped
Studio.toast(text, kind /* "info"|"success"|"error" */)
Studio.confirm(text, { danger }) -> Promise<boolean>
Studio.h(tag, attrs, ...children) -> Element   // attrs: class, text, html (trusted only), on<event>, data-*, aria-*
Studio.esc(text) -> string                     // HTML-escape
Studio.md(text) -> string                      // SAFE markdown-lite to HTML: fenced code (with copy button), inline code,
                                               // **bold**, *em*, # headings, - / 1. lists, > quotes, http(s) links (rel=noopener, target=_blank), @mentions and #12 refs as chips
Studio.ago(msOrIso) -> "now" | "3m" | "2h" | "4d";  Studio.clock(durationMs | startTime) -> "4:05" / "1:02:33"
Studio.toMs(value) -> epoch ms (NaN when unknown); accepts epoch ms/seconds, ISO, and "Sun 2026-12-06 6:51 PM CET (UTC+01:00)"
Studio.modelPicker({ value, special: ["lead","default"]?, title?, emptyLabel?, onChange }) -> Element  (emptyLabel = text shown when value is "")
                       // searchable picker over Studio.boot.models (grouped by provider), shows the chosen model's name;
                       // special entries: "lead" = "Same as lead", "default" = "OpenCode default"
Studio.roleColor(role) -> CSS var name, e.g. "var(--role-code)"
```

The shell keeps an EventSource on `/api/events` (`event: state`, JSON = swarm state) and
publishes it to `Studio.store` key `"swarm"`; reconnects on error. Views never open their own
EventSource for swarm state. Chat polls its own messages (see API).

## Design tokens (studio.css, on :root, dark default; `[data-theme=light]` overrides)

Colors: `--bg --surface --surface-2 --surface-3 --border --border-strong --text --text-2 --text-3
--accent --accent-2 --accent-ink --accent-soft --success --success-soft --warning --warning-soft --error --error-soft --info --info-soft`
Roles: `--role-code --role-research --role-review --role-verify --role-test --role-docs --role-lead`
Type: `--font` (system sans), `--mono`, sizes `--fs-xs 12px --fs-sm 13.5px --fs-md 15px --fs-lg 18px --fs-xl 22px`
Space: `--s1 4px --s2 8px --s3 12px --s4 16px --s5 24px --s6 32px`; radius `--r-sm 8px --r 12px --r-lg 18px --r-full 999px`
Elevation: `--shadow-1 --shadow-2`; motion `--ease`, `--dur 160ms` (respect prefers-reduced-motion)
Layout: `--topbar-h`, `--tabbar-h`, `--sidebar-w`, safe-area insets respected.

Base component classes (studio.css): `.btn` `.btn-primary` `.btn-ghost` `.btn-danger` `.btn-icon` `.btn-sm`,
`.input` `.textarea` `.select` `.switch` (a `<button role="switch" aria-checked>`), `.chip` `.badge` `.badge-<state>`
(working, waiting, stuck, permission, needs-user, done, blocked, failed, unverified, idle, queued, retrying),
`.card` `.list` `.row` `.row-title` `.row-sub` `.muted` `.empty` (icon + title + sub + action), `.skeleton`,
`.seg` (segmented control), `.kbd`, `.dot` `.dot-live`, `.scroll` (thin scrollbars).
Touch targets >= 44px. Visible focus rings. Contrast WCAG AA.

Module CSS is prefixed by module: `.nav-*`, `.chat-*`, `.sw-*`, `.set-*`. No global element selectors in module CSS.

## Layout (shell)

- Phone (< 900px): top bar (menu button opens the nav drawer, title = current view/session, YOLO
  badge when on, live dot) + the active view + bottom tab bar: Chats, Swarm (badge = members
  needing the user), Settings. The chat composer sits above the tab bar; when the keyboard is
  open the tab bar hides.
- Desktop (>= 900px): left sidebar (nav, 300px) always visible, main view; on >= 1280px the
  Swarm view may show beside chat as a right panel when the user pins it (optional).
- Default route: `#/chat/<lead session id>`.

## API (all JSON; non-GET needs `x-swarm-token`)

Base: `/api/studio/`.

- `GET boot` → `{ lead, leadModel, directory, version, settings, models: [{id:"provider/model", name, provider}], defaultModel, roles }`
- `GET settings` / `POST settings` (partial patch) → settings
  `{ yolo, yoloScope: "swarm"|"all", memberModel: "lead"|"default"|"provider/model", roleModels: {code?, research?, review?, verify?, test?, docs?}, fallbackModels: [..], ownership: "enforce"|"warn"|"off", maxAutoWakes, maxWakesPerMember, projectsRoot, projects: [dir], forgottenProjects: [dir] (max 200), theme: "auto"|"light"|"dark" }`
- `GET models` → `{ models, default }`
- Times in studio responses (`created`, `updated`, message `time`, project `updated`) are epoch milliseconds (number) or null.
- `GET sessions?directory=&search=&limit=` → `{ sessions: [{ id, title, directory, parentID, created, updated, model, agent, archived, swarm: "lead"|"member"|null, member }] }`
  (member sessions are children of the lead: `parentID` = lead; group or hide them under it)
- `POST sessions {title?, directory?, model?, text?}` → `{ session, settings }` (text = first message, sent right away; a directory un-forgets that folder)
- `GET session?id=` → `{ session }`
- `POST session {id, title?, archived?}` → rename / archive
- `POST delete {id}` → delete (409 for swarm sessions)
- `GET messages?id=&limit=` → `{ messages: [{ id, role: "user"|"assistant"|"system", time, agent, model, parts: [ {type:"text",text} | {type:"reasoning",text} | {type:"tool",name,status,input,output} | {type:"file",name} ] }], total, running }`
  Poll every 1.5s while the session is open and `running` (every 6s when idle, pause when the tab is hidden).
- `POST prompt {id, text, model?}` → `{ ok }` (reply arrives through polling)
- `POST interrupt {id}` → `{ ok }`
- `POST model {id, model}` → switch that session's model
- `GET projects` → `{ projects: [{ directory, name, current, sessions, updated, git }], root }`
- `POST projects {name, git?: true, title?, text?, model?}` → creates `<root>/<name>` (+ git init) and a session in it → `{ project, session }`
  `POST projects {directory}` opens an existing absolute folder as a project (+ a session).
  Both return `{ project, session, settings }` and remove the folder from `forgottenProjects`.
- `POST forget-project {directory}` → `{ ok, settings }`: adds it to `settings.forgottenProjects` (the projects list leaves it out even when sessions live there; files untouched). 409 for the server's own folder.

Swarm state (`/api/events` SSE `state`, or `GET /api/state`): `{ goal, members: [{ name, role, model, status, state, activity:{text,time}, summary, result, unread, waiting, waitingFor, permission:{text}, needs, sessionID, tokens:{input,output}, ms, startedAt, owns: [glob] }], waves: [...], lastWave, board: [{ seq, agent, text, time, to, mentions, kind }], attention: [{id, kind, member, text}], yolo, stats }`.
`GET /api/member?name=` → member detail (report, board rows).
Actions on the swarm go through chat: sending a message to the lead session (e.g. "@verifier check scene") is how the user steers it.

## Dev loop

```bash
cd /workspace/work/gh/opencode-swarm
node test/studio-dev.mjs &       # prints the URL, also in .studio-url; mock data + a live 3-member wave
python3 ui/studio/shot.py        # screenshots: phone 390x844 and desktop 1440x900 of #/chat, #/swarm, #/settings
                                 #   -> /workspace/work/studio-shots/<name>.png ; read them with read_file to look
```
The server re-reads `ui/studio/*` on every request: just reload.
