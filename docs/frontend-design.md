# Mumble admin panel: frontend design spec

Produced 2026-10-21 by Claude (Opus 5.5), design only, no code changes. Inputs:
`scratchpad/pma-survey.md` (cited as **[pma §X]**), `scratchpad/ice-survey.md` (cited as
**[ice §X]**), `mumble-channel-push/static/server_viewer.html` (the viewer), its `static/icons/`, and
`mumble-channel-push/src/{web,tracker,ice,auth}.rs`. This document is the contract that frontend
implementation agents build from. It also proposes the backend JSON/SSE API (section D), which
backend agents implement.

## 0. Ground truth this design builds on

These are facts from reading the current code. Implementers should not re-derive them.

- **Legacy JSON shape.** `GET /<sid>` returns `{"name": str, "root": ChannelNode}` with
  `ChannelNode = {"id", "name", "channels": [ChannelNode], "users": [LegacyUser]}` and
  `LegacyUser = {"session", "userid", "channel", "onlinesecs", "mute", "deaf", "suppress",
  "selfMute", "selfDeaf", "name"}`. These are exactly the fields of `ice::User`, and the only
  camelCase names are `selfMute` and `selfDeaf`. Children are sorted by position, then
  case-insensitive name, then case-sensitive name, then id. Users are sorted by case-insensitive
  name, then name, then session (tracker.rs). The response carries an ETag (MD5 over
  channels and users) and honours If-None-Match with a 304. A 404 body is `{"error": "Server N not found"}`.
- **Legacy SSE.** `GET /listen/<sid>` sends unnamed (`message`) events. The first event is the full
  tree, and each later event is the full tree after a change. It uses the axum default keep-alive.
- **Legacy list.** `GET /servers` returns `{"servers": [int]}`. It lists only servers that were
  booted at process start, because trackers are built once in main.rs.
- **Legacy pages.** `GET /` and `GET /web` serve `server_viewer.html`. The viewer keeps all of its
  settings in the query string: `servers=1,2`, `autoRefresh`, `interval`, `useSSE`,
  `theme=light|dark|monochrome`, and `minimal=true`, which hides the h1 and controls. A double-click
  exits minimal mode. Bookmarks and kiosk displays may depend on these parameters.
- **Legacy auth.** api_auth accepts `Authorization: Bearer <Authentik JWT>` (dashboards use
  client_credentials) or the `cvp_session` cookie. Today that cookie holds the raw JWT. The HTML
  routes redirect to `/auth/login?next=...` when the user is not logged in. Authorization today is
  "any principal", optionally narrowed by `CVP_REQUIRED_GROUP`.
- **Viewer look.** Light, dark and monochrome themes are built from CSS custom properties on
  `[data-theme]`, with the default taken from `prefers-color-scheme`. Server cards are bordered
  boxes. A channel name is bold in `--channel-name-color`. Users render as `• name`, followed by
  16px status icons in this order: self-mute, server-mute, self-deaf, server-deaf. Channels with no
  users anywhere in their subtree are hidden. When nobody is online the card says "No active users
  on this server". Each card has an "Updated: <time>" footer.
- **Icons.** The four icons in `static/icons/` are byte-identical to
  `mumble/themes/Default/{muted,deafened}_{self,server}.svg`. That theme is public domain
  (`themes/Default/LICENSE`, Unlicense). The same directory holds the extra icons this design needs:
  `priority_speaker.svg`, `muted_suppressed.svg`, `authenticated.svg`, `comment.svg`,
  `channel_linked.svg`, `lock_locked.svg`, `ear.svg` and `actions/media-record.svg`. Copy those
  icons. Do not draw new ones.
- **Murmur log line format** (v1.5.735 Server.cpp:1340): `<session:name(userid)> text` for lines
  about a user, and bare text otherwise. This lets the log viewer link actors to sessions and
  registrations.
- **Ban matching** (v1.5.735 Server.cpp:1371-1386, 1527-1532): a ban matches on **address range OR
  certificate hash**. The ban's name is informational only and is never matched. Expired bans are
  pruned only when a new connection arrives.

## 1. Design principles for this scope

1. **Phone first, zero taps to "who's online".** Opening the root URL shows every running server's
   occupied channels and users, live, the way the viewer does today. Admin features are one tap
   deeper and never get in the way of that glance.
2. **One live stream per tab.** A single multiplexed SSE connection carries incremental events for
   every permitted server. Today's viewer opens one EventSource per server, which runs into the
   HTTP/1.1 limit of 6 connections per origin when many virtual servers exist. The legacy
   per-server streams stay for compatibility only.
3. **Show only what Ice can provide.** There is no channel max-users, no temporary-channel
   creation, no per-user packet statistics, no bulk last-active, and no push events for
   ACLs, bans, registrations, config or the log **[ice §F.11, §C]**. Screens that need that data
   fetch it on demand and say how fresh it is.
4. **Never edit by array index.** ACLs and bans are whole-document read-modify-write in Ice
   **[ice §B ACL, Bans]**. PMA's index-based edits are a known correctness bug **[pma §E]**. Every
   whole-document resource carries an ETag. Writes send If-Match and handle 412.
5. **Surface Ice quirks in the UI where the operator would otherwise be surprised.** For example,
   `start` does not persist `boot`, a rename of a registered user is not pushed live in 1.5.735,
   and bans apply to new connections only. Each such note appears in the screen where it matters.
   They are listed per page.

---

## A. Information architecture and route map

### A.1 URL namespace

The legacy routes `/:sid` (numeric) and `/listen/:sid` live at the root, so every new top-level
path must be a **static** axum route. matchit gives static segments priority over `/:sid`. Do not
add new single-segment pages beyond those listed here without registering them statically.

| Path | Kind | Notes |
|---|---|---|
| `/` | app shell | Home. Honours the legacy viewer query parameters (A.4). |
| `/s/:sid` | app shell | Redirects client-side to `/s/:sid/live`. |
| `/s/:sid/live` | app shell | Live channel tree for one server. |
| `/s/:sid/session/:session` | app shell | Connected-user detail. Opened as a sheet over `live` on phone, as the inspector on desktop. Deep-linkable. |
| `/s/:sid/channel/:cid` | app shell | Channel detail: properties, links, password, delete. |
| `/s/:sid/channel/:cid/acl` | app shell | ACL, groups and effective-permissions editor. |
| `/s/:sid/users` | app shell | Registered users list. |
| `/s/:sid/users/new` | app shell | Register a user by name. |
| `/s/:sid/users/:uid` | app shell | Registration detail and edit. |
| `/s/:sid/bans` | app shell | Ban list. |
| `/s/:sid/config` | app shell | Server config editor. |
| `/s/:sid/certificate` | app shell | Certificate view and upload. |
| `/s/:sid/log` | app shell | Murmur log viewer. |
| `/servers/new` | app shell | Create a virtual server. |
| `/settings` | app shell | Theme, display options, sign-out, sessions. |
| `/settings/keys` | app shell | API keys. |
| `/login` | app shell (public) | Sign-in chooser: "Sign in with Authentik", plus the local password form later. Without local auth configured, HTML routes keep redirecting straight to `/auth/login` as today. A sign-in that fails at `/auth/callback` lands here as `?error=<code>` (`denied`, `provider`, `expired`, `exchange`, `forbidden`, `server`) with `next` preserved; the page explains the reason above the retry button. |
| `/web` | legacy file | `server_viewer.html`, served byte-for-byte unchanged (A.4). |
| `/auth/login`, `/auth/callback`, `/auth/logout` | backend | Existing BFF OIDC flow. |
| `/api/v1/...` | backend JSON/SSE | Section D. |
| `/assets/<build>/...` | static | Embedded, immutable app assets (E.4). |
| `/icons/*`, `/favicon.ico` | static | Kept for the legacy viewer. |
| `/servers`, `/:sid`, `/listen/:sid` | legacy API | Unchanged shapes (D.10). |

The backend serves `index.html` (the app shell) for `/`, `/s/*`, `/servers/new`, `/settings*` and
`/login`. The shell then routes on the client with the History API. The shell is cookie-guarded the
same way as today's `browser_auth`, except `/login`.

### A.2 Navigation structure

```
Home (/)  ──tap server card header──▶ /s/:sid/live
  │                                      │
  │  per server (bottom tabs on phone, left rail on desktop):
  │   Live · Users · Bans · Log · More{ Config, Certificate, Server actions }
  │                                      │
  │   Live ─tap user──▶ user action sheet ─"Details"──▶ /s/:sid/session/:session
  │        ─tap channel ⋯──▶ channel action sheet ─"Properties"──▶ /s/:sid/channel/:cid
  │                                                ─"Permissions"──▶ /s/:sid/channel/:cid/acl
  │   Users ─tap row──▶ /s/:sid/users/:uid
  │   Log ─tap actor chip──▶ session sheet if online, else /s/:sid/users/:uid
  │
  ├─ top bar ⚙ ──▶ /settings ──▶ /settings/keys
  └─ (admin) "+ New server" at the bottom of Home ──▶ /servers/new
```

A server switcher sits in the server-page top bar: tap the server name to get a dropdown of all
permitted servers with their online counts. It keeps the current tab, so `/s/1/bans` becomes `/s/2/bans`.

### A.3 What each role sees

| Surface | viewer | admin |
|---|---|---|
| Home: running servers, occupied tree, online counts, Join link | yes | yes |
| Home: stopped servers, start/stop/restart menu, "+ New server" | no | yes |
| Live tree (all channels, collapse, filter) | yes, read-only | yes |
| Tap a user | info sheet: name, registered, channel, online duration, status icons | full action sheet |
| Tap a channel | nothing; tapping toggles collapse | channel action sheet |
| Session detail (IP, client, cert, comment) | no | yes |
| Users, Bans, Config, Certificate, Log, Channel detail, ACL | hidden from nav; routes show "Not permitted" | yes |
| Settings: theme, display, sign out, own sessions | yes | yes |
| Settings: API keys | no | yes, session principals only (API keys cannot mint keys) |

Server scoping: a principal has a server set, which is `"*"` or a list of ids. Servers outside the
set never appear in lists or streams, and direct URLs to them return 404 rather than 403, so their
existence does not leak. Daemon-level actions (create server, daemon info) need admin with `"*"`.

API-key principals can use the UI only if a browser has them, which is not the case today. See G.3.

### A.4 Legacy compatibility routes

- **`/web`** serves `server_viewer.html` unchanged. It keeps working because the legacy endpoints
  it calls (`/servers`, `/<sid>`, `/listen/<sid>`) keep their shapes (D.10). This is the
  zero-risk path for existing bookmarks and e-ink kiosks.
- **`/`** becomes the new Home. To keep `/?servers=...&theme=...&minimal=true` bookmarks working,
  Home honours these parameters:
  - `servers=1,3` restricts Home to those server ids and narrows the SSE subscription.
  - `theme=light|dark|monochrome` overrides the stored theme for this page load. It is not persisted.
  - `minimal=true` hides the top bar, server switcher and admin menus. A double-click or double-tap
    anywhere exits minimal mode, as today. This is kiosk mode.
  - `autoRefresh`, `interval` and `useSSE` are accepted and ignored, because SSE is always on and
    falls back to polling only on error. They are not stripped from the URL.
  - Unknown parameters are preserved.

  G.4 asks whether `/` may change at all.

---

## B. Per-page design

Conventions used in every page:

- **Phone** means a width under 720px. **Desktop** means 1024px and up. Between those, pages use
  the phone layout with wider content. Touch targets are at least 44px tall.
- **Loading**: skeleton rows in the page's shape, never a spinner over a blank page. Data already
  in the live store renders immediately.
- **Error**: an inline `ErrorState` card with a message mapped from the error code (D.1) and a
  Retry button. `401` redirects to `/auth/login?next=<current path+query>`. `403` and
  out-of-scope `404` show "Not permitted / not found". `server_stopped` (409) shows "This needs
  the server to be running" with a Start button for admins.
- **Mutations**: the button shows a spinner and the control is disabled while the request is in
  flight. On success, show a toast such as "Kicked alice". On failure, show a toast with the
  message and leave the form open with its values intact.
- **Destructive actions** use one of two patterns:
  - **Undoable**, for removing a ban, unlinking a channel, or un-muting. These run immediately and
    show a toast with Undo for 8 seconds, where Undo re-applies the previous value.
  - **Irreversible**, for kick, ban, deleting a registration, channel or server, and stop/restart
    with users online. These open a `ConfirmDialog` that names the object and its consequences.
    Deleting a server additionally requires typing the server's id.
- **Live vs on-demand** is stated for every page. "Live" means it comes from the SSE-fed store
  (D.9). "On-demand" means a fetch on mount, plus a refetch when an `invalidate` event names the
  resource (D.9), plus a manual refresh control.
- **Stream health**: a dot in the top bar. Green means live. Amber means reconnecting, and
  live-sourced content is dimmed to 60% opacity with "Reconnecting..." shown. Red means the daemon
  is unreachable, shown with a banner saying "Mumble server unreachable, retrying".

### B.1 Home (`/`)

**Purpose.** The view the operator checks several times an hour: who is online on every running
server. For admins it also serves as the server overview. This absorbs the viewer **[pma §B11]**
and the PMA overview **[pma §B1]**.

**Phone layout**

```
┌────────────────────────────────────┐
│ Mumble                    ● ⚙      │  top bar: title, stream dot, settings
├────────────────────────────────────┤
│ ┌────────────────────────────────┐ │
│ │ Gecko Main        7/100   ⋮    │ │  card header: name, online/max, admin menu
│ │ ▸Join                          │ │  mumble:// link (if connect_url)
│ │ Lobby                          │ │  occupied-only tree, viewer rendering
│ │   • alice 🎤̸                   │ │
│ │   • bob                        │ │
│ │ Gaming                         │ │
│ │   Squad A                      │ │
│ │     • carol 🔇 ★               │ │
│ │                 Updated 14:02  │ │
│ └────────────────────────────────┘ │
│ ┌────────────────────────────────┐ │
│ │ Test           0/50       ⋮    │ │
│ │ No active users on this server │ │
│ └────────────────────────────────┘ │
│ ▸ 2 stopped servers         (admin)│  collapsed group
│ [ + New server ]            (admin)│
└────────────────────────────────────┘
```

**Desktop layout.** Same cards in a responsive grid with columns at least 360px wide, inside a
container up to 1200px. The extra width goes to more columns, not wider cards.

**Rendering rules.** The occupied-only tree uses the viewer's rendering. It hides channels whose
subtree has no users, uses `• name` rows, and shows status icons after the name. Running servers
come first, sorted by id, then a collapsed "N stopped servers" group that admins only can see.
Inside a stopped group each row reads: name, "Stopped", and ⋮.

**Actions**

| Action | Who | Flow |
|---|---|---|
| Tap card header | all | Navigate to `/s/:sid/live`. |
| Tap a user | all | `UserSheet`, in viewer or admin mode (B.2). |
| Join | all | Follow `connect_url` (`mumble://...`). Hidden when it is null. |
| ⋮ → Start | admin | `POST /servers/:sid/start {"set_boot": true}`. A "Keep starting on daemon boot" checkbox is shown checked. No confirmation. |
| ⋮ → Stop | admin | If nobody is online, confirm "Stop <name>?". If users are online, `ConfirmDialog`: "7 users are online and will be disconnected." Optional message field, broadcast before stopping. Checkbox "Don't start on daemon boot" (sets boot=false), checked by default. `POST .../stop`. **[ice §B lifecycle]**: stop does not persist boot, so the checkbox matters. |
| ⋮ → Restart | admin | Same dialog as Stop without the boot checkbox. `POST .../restart`. Shown highlighted when `restart_pending` is non-empty. |
| ⋮ → Copy connect link | all | Copies `connect_url`. |
| + New server | admin with `*` scope | Navigate to `/servers/new`. |

The restart-pending badge appears on the card header as "⟳ restart needed" whenever
`restart_pending` is non-empty (B.9).

**Data.** `GET /api/v1/servers` gives the initial ServerSummary list. The `/api/v1/events` stream
then provides snapshots and incremental events (D.9). Everything on Home is **live**, including
online counts and started/stopped state. Uptime is not shown on cards. It appears in the server
page header, computed on the client from `started_at`.

**States**
- Loading: one skeleton card per server once the list arrives, or one generic skeleton before it.
- No permitted servers: "No servers. (admin) Create one" with a button.
- All stopped: viewers see "No servers are running". Admins see the stopped group expanded.
- Stream down: cards dimmed, with "Reconnecting..." in place of the "Updated" footer.
- Kiosk (`minimal=true`): no top bar, no ⋮, no stopped group, no New-server button.

### B.2 Live tree (`/s/:sid/live`) and user and channel sheets

**Purpose.** The full channel tree with per-user and per-channel admin actions **[pma §B3, §B6]**.

**Phone layout**

```
┌────────────────────────────────────┐
│ ← Gecko Main ▾   7 online  ⟳  ●    │  back to Home, server switcher, restart badge, stream dot
│ [🔍 Filter users & channels      ] │
│ Hide empty ◉   Expand all ▾        │
├────────────────────────────────────┤
│ ▾ Gecko Main                    ⋯  │  root: renamed by registername
│   ▾ Lobby  (2)  ⛓                ⋯ │  linked badge
│       alice  🎤̸                    │  row tap → UserSheet
│       bob  ✓ 💬                    │  ✓ registered, 💬 has comment
│   ▸ Gaming  (3)                 ⋯  │  collapsed: subtree user count
│   ▾ AFK  ⌂                      ⋯  │  ⌂ = default channel
├────────────────────────────────────┤
│  Live   Users   Bans   Log   More  │  ServerNav (bottom tabs)
└────────────────────────────────────┘
```

**Desktop layout.** A left rail holds ServerNav. The middle column is the tree. The right column
is an inspector, 360px wide, showing the selected user's or channel's detail and actions. It is the
same content as the phone sheets, rendered inline. Selecting a user updates the URL to
`/s/:sid/session/:session` without leaving the tree. On desktop only, dragging a user row onto a
channel row moves the user and shows an undo toast.

**Tree behaviour**
- Sorting matches tracker.rs: channels by position, then case-insensitive name, then name, then id.
  Users by case-insensitive name, then name, then session. The client does the sorting, because
  the incremental events carry no order.
- Collapse state is kept per server in localStorage under `mpa.collapse.<sid>`. New channels start
  expanded. "Hide empty" (stored per server, default **off** on this page) hides channels whose
  subtree has no users, which gives the Home rendering.
- Filter does a case-insensitive substring match over user and channel names. Matches and their
  ancestors stay visible and matched text is highlighted. While filtering, collapse is ignored.
- Badges on a channel row: ⛓ linked (`links.length > 0`), ⌂ default channel (from
  `server.default_channel`), ⏱ temporary, ℹ has description. **There is no password badge in
  the tree.** It would cost one `getACL` per channel per render **[pma §B3]**, and ACL changes are
  not evented, so the badge would go stale. Password status is shown in channel detail.
- Badges on a user row, in order: the four legacy icons (self-mute, server-mute, self-deaf,
  server-deaf), then priority speaker, suppressed, recording, registered (✓ authenticated.svg),
  and has-comment.

**UserSheet, admin mode.** A bottom sheet on phone, the inspector on desktop.

```
┌────────────────────────────────────┐
│ alice   ✓ registered #42     ✕     │
│ in Lobby · online 1h 12m           │  connected_at → ticking duration
│ 203.0.113.4 · Mumble 1.5.735 Linux │  admin fields from the stream
│ [ Mute ] [ Deafen ] [ Priority ]   │  ToggleButtons, pressed state = current
│ Move to…                         › │
│ Send message…                    › │
│ Set comment…                     › │
│ Register…   (only if userid = -1)› │
│ Open registration (userid ≥ 0)   › │
│ Details (IP, cert, ping)         › │
│ ───────────────────────────────    │
│ Kick…                            › │  danger
│ Ban…                             › │  danger
└────────────────────────────────────┘
```

| Action | Flow | API |
|---|---|---|
| Mute, Deafen, Priority | Toggle immediately with the pressed state pending. Un-mute and un-deafen show an undo toast. Show a hint under the buttons: "Deafen also mutes. Un-muting also un-deafens." **[ice §B setState]** | `PATCH /sessions/:s {"mute": bool}`, or `deaf`, or `priority_speaker` |
| Move to… | `ChannelPicker` sheet: a searchable tree with the current channel disabled. Selecting moves immediately with an undo toast that moves back. Note "Moves bypass channel permissions and limits" **[ice §B setState]**. | `PATCH {"channel": cid}` |
| Send message… | `MessageComposer`: plain-text textarea, with "Send as HTML" off by default. When off, text is HTML-escaped and newlines become `<br>`. | `POST /sessions/:s/message` |
| Set comment… | Textarea pre-filled from `GET /sessions/:s` (comment HTML), with an `HtmlPreview`. Note: "For registered users this is saved to their registration." **[ice §B setState]** Clearing the field removes the comment. | `PATCH {"comment": str}` |
| Register… | Form with a name field, pre-filled with the session name and validated against the effective `username` regex. Disabled with the explanation "User has no certificate" when `cert` is null. The live session keeps userid -1 until reconnect, so do not wait for the tree to change. | `POST /sessions/:s/register` |
| Details | Navigate to `/s/:sid/session/:s` (B.3). | |
| Kick… | `ConfirmDialog` with a Reason field (optional) and a danger Kick button. | `POST /sessions/:s/kick` |
| Ban… | `BanForm` (C.10) pre-filled from the session. It has checkboxes "by IP address" (checked, mask /32 or /128), "by certificate" (checked if a cert exists), Name (informational), Reason, Duration, and "Also kick now" (checked). Note: "Bans only affect new connections" **[ice §B Bans]**. | `POST /sessions/:s/ban` |

**UserSheet, viewer mode.** Shows name, ✓ registered, channel, online duration and status icons
with labels such as "Self-muted". It has no actions.

**ChannelSheet, admin.** Opened from ⋯ on a channel row.

| Item | Flow | API |
|---|---|---|
| Properties… | Navigate to `/s/:sid/channel/:cid`. | |
| Permissions (ACL)… | Navigate to `/s/:sid/channel/:cid/acl`. | |
| Add sub-channel… | Sheet with Name (validated against the effective `channelname` regex, with a warning if a sibling has the same name, because Ice checks neither **[ice §B channels]**), optional Description and Position. Hide on temporary channels **[pma §B3]**. | `POST /channels` |
| Send message to channel… | `MessageComposer` with an "Include sub-channels" checkbox. | `POST /channels/:cid/message` |
| Set as default channel | One tap, with an undo toast. Hidden if the channel is already the default. | `PUT /config/defaultchannel` |
| Delete… | Hidden for root. See B.4. | `DELETE /channels/:cid` |

**Data.** **Live** for channels, users and the default channel, all from the store. The session
detail fields `comment`, `cert`, `idlesecs` and pings are **on-demand**.

**States**
- Stopped server: replace the tree with a "Server is stopped" card, with Start for admins. The
  other tabs remain reachable.
- Snapshot not yet received: skeleton tree.
- A selected session disconnects: the sheet or inspector shows "alice disconnected" and disables
  the actions.
- A selected channel is removed: same pattern.

### B.3 Session detail (`/s/:sid/session/:session`)

This is a full page on phone, or the expanded inspector on desktop. Admin only.

```
alice  (session 17, registered #42)          [Refresh]
Channel      Lobby
Address      203.0.113.4        [Ban IP…]
Client       Mumble 1.5.735 · Linux 6.8 (release string)
Online       1h 12m   Idle 3m 10s     ← from GET, timestamp "as of 14:02:11"
Ping         UDP 23.1 ms / TCP 25.0 ms   TCP-only: no
Bandwidth    41 kB/s
Certificate  SHA-1 ab12…ef  [copy]   Subject CN=alice  Issuer: self-signed
Comment      [HtmlPreview]
Actions      (same list as UserSheet)
```

The data comes from `GET /api/v1/servers/:sid/sessions/:session`, which is on-demand. Idle time,
ping and bandwidth are not pushed **[ice §B users, §F.11]**, so show "as of <time>" next to them
and provide a Refresh button. Do not poll. Name, channel and mute state come from the live store.

### B.4 Channel detail (`/s/:sid/channel/:cid`)

**Purpose.** Channel CRUD, links and password **[pma §B3]**. Admin only.

**Phone layout.** Each section is a card that is collapsed when empty.

```
← Lobby                                  [Permissions ›]
Name          [Lobby                    ]
Parent        Root                    [Change…]   ← ChannelPicker, excludes self+descendants
Position      [ 10 ]    (lower sorts first)
Description   [rich textarea] [Preview]
              [Save changes]                       ← one PATCH for name/position/description
Default       ○ This is the default channel / [Make default]
Password      🔒 Set  [Change…] [Remove]          ← or "None  [Set…]"
Links         ⛓ Gaming ✕   ⛓ AFK ✕   [+ Link…] [Unlink all]
Occupancy     2 users here, 5 in subtree
Danger        [Delete channel…]
```

**Desktop.** Two columns: the form on the left, and Links, Password and Danger on the right.

**Actions and flows**
- **Save changes**: `PATCH /channels/:cid` with only the changed fields. Validate the name against
  the effective `channelname` regex and warn about sibling name collisions, because Ice checks
  neither **[ice §B setChannelState]**. If `allowhtml` is false, warn that the description's HTML
  will be shown as text to clients.
- **Change parent**: use `ChannelPicker`, which excludes this channel and its descendants. The
  server rejects loops and nesting violations, mapped to 422 `nesting_limit` with the message
  "Nesting limit reached".
- **Password**: Set/Change opens a sheet with a password field and a show toggle. It calls
  `PUT /channels/:cid/password {"password": "..."}`. Remove calls `PUT` with `""`, followed by an
  undo toast. Undo is only possible if the client still holds the old value, so offer it only
  immediately after a change made in this session. Explain in the sheet: "Uses the Mumble client's
  password convention (ACL entries for #password). Users enter it as an access token."
  **[pma §B3]**. Password status comes from `GET /channels/:cid`, which reads the ACL.
- **Links**: "+ Link…" opens a multi-select `ChannelPicker`. ✕ removes one link with an undo
  toast. "Unlink all" uses a `ConfirmDialog`. Each change calls `PUT /channels/:cid/links` with
  the full list.
- **Delete**: a `ConfirmDialog` reading "Delete 'Lobby' and its 3 sub-channels? 5 users will be
  moved to the parent channel. Channel permissions are deleted too. This cannot be undone." The
  counts are computed from the store. If this channel is the default channel, add "The default
  channel will be reset to Root." The backend clears `defaultchannel` **[pma §B3]**.
  `DELETE /channels/:cid`. After it succeeds, navigate to `/s/:sid/live`.

**Data.** The name, parent, position and links in the header come from the **live** store. The
description and password status are **on-demand** from `GET /channels/:cid`. If a live
`channel` event changes a field the user has not edited, update the form field. If the user has
edited that field, show "Changed elsewhere, reload?" next to it.

**Create** (from ChannelSheet "Add sub-channel", or the "+ Channel" button in the tree toolbar on
desktop): `POST /channels {"parent", "name", "description"?, "position"?}`. Ice `addChannel` fires
no `channelCreated` event **[ice §C]**. The backend must insert the channel into the mirror and
emit a `channel` event itself. The frontend just waits for the store update and then navigates to
the new channel, using the `id` from the response.

### B.5 ACL and group editor (`/s/:sid/channel/:cid/acl`)

**Purpose.** Edit one channel's ACL rules and groups **[pma §B4]**. This is the most complex
screen and it is desktop-optimised, but it must work on a phone.

**Model.** The channel's own rules and groups form one document, because `setACL` replaces both
**[ice §B ACL]**. The editor works on a local copy of that document. Inherited rules and groups
are shown read-only. Saving sends the whole own-document with If-Match. Nothing is saved until the
user presses Save.

**Desktop layout**

```
┌ ← Gaming · Permissions ──────────────────────────────────────────────────────────────┐
│ [Rules] [Groups] [Check user]                       ☑ Inherit rules from parent       │
├───────────────┬───────────────────────────────┬────────────────────────────────────────┤
│ Channel tree  │ Rules (evaluated top → bottom)│ Rule: @auth                            │
│ (ChannelPicker│ ┄ inherited ┄                 │ Applies to  (•) Group ( ) User         │
│  in nav mode; │  @admin   H S  +all   Root    │  Group [ auth        ▾]  □ invert (!)  │
│  dirty state  │  @all     H S  +Trav… Root    │                          □ context (~) │
│  prompts on   │ ┄ this channel ┄              │  Applies  ☑ this channel ☑ sub-channels│
│  switch)      │ ▸@auth    H S  +Enter +Speak  │ ┌Permission──────────── — Allow Deny┐  │
│               │  #s3cret  H S  🔒 password    │ │Write ACL               ●   ○    ○  │  │
│               │  ~in      H    −Speak         │ │Traverse                ●   ○    ○  │  │
│               │  user:bob   S  +Move          │ │Enter                   ○   ●    ○  │  │
│               │ [+ Rule] [↑] [↓] [Duplicate]  │ │… (PermissionMaskEditor)            │  │
│               │ [Delete]                      │ └────────────────────────────────────┘  │
├───────────────┴───────────────────────────────┴────────────────────────────────────────┤
│ ● 3 unsaved changes                                           [Discard] [Save]          │
└─────────────────────────────────────────────────────────────────────────────────────────┘
```

**Phone layout.** The tabs Rules, Groups and Check sit at the top. The Rules tab is a list of
`AclRuleRow` items (inherited ones first, greyed). Tapping a rule opens a full-screen
`AclRuleEditor` with the PermissionMaskEditor as a vertical list of rows, each with a three-way
segmented control. Reordering on phone uses ↑ and ↓ buttons inside the rule editor. Drag is
desktop only. A sticky save bar sits at the bottom.

**Rules tab details**
- An inherited rule shows `inherited_from` as a channel name. The backend computes this as a best
  effort (D.6), and the UI shows "inherited" if it is null. Inherited rules are not editable. Each
  has a "Copy here" action that adds an equivalent own rule.
- The "Inherit rules from parent" toggle maps to `inherit_acls`. Turning it off hides the inherited
  section and shows the note "Rules from parent channels no longer apply here."
- Rule summary chip notation: target (`@group`, `@~in`, `@!auth`, `#token`, `user:name`), then
  `H` (applies here) and `S` (applies to sub-channels), then `+Perm` for each allow bit and
  `−Perm` for each deny bit. Long lists are truncated with a "+3 more" suffix.
- Rules that match the channel-password convention are badged 🔒 with a hint to edit them from
  Channel detail. They remain editable here. The convention is: target `#<pw>`, allow
  0x38C (Enter|Speak|LinkChannel|Whisper|TextMessage, which is 908), paired with an `@all` deny
  of 0x38C, both here and sub-channels **[pma §B3]**.
- Adding a rule creates `@all`, here and sub-channels, with no bits set, inserted below the
  selection or at the end, and selects it.
- A rule with neither applyHere nor applySubs gets the warning "This rule applies nowhere".

**PermissionMaskEditor (C.8)** lists these bits **[ice §A]**:

| Bit | Label | Shown |
|---|---|---|
| 0x1 | Write ACL | always |
| 0x2 | Traverse | always |
| 0x4 | Enter | always |
| 0x8 | Speak | always |
| 0x10 | Mute/Deafen | always |
| 0x20 | Move | always |
| 0x40 | Make channel | always |
| 0x80 | Link channel | always |
| 0x100 | Whisper | always |
| 0x200 | Text message | always |
| 0x400 | Make temporary | always |
| 0x800 | Listen | always. It is missing from the slice but honoured by setACL **[ice §A]** |
| 0x10000 | Kick | root channel only, or if already set |
| 0x20000 | Ban | root channel only, or if already set |
| 0x40000 | Register user | root channel only, or if already set |
| 0x80000 | Register self | root channel only, or if already set |
| 0x100000 | Reset user content | root channel only, or if already set |

Each row has the states — (not set), Allow and Deny. If a loaded rule has the same bit in both
allow and deny, the row shows a fourth display-only state "Both" with a warning. That value is
preserved until the user picks one of the three states. Any unknown bits in the loaded masks are
preserved untouched and shown as "Other bits: 0x…". The editor also offers the bulk actions "Allow
all", "Deny all" and "Clear".

**Target picker**
- **Group**: a combobox whose suggestions are the built-in groups `all`, `auth`, `in`, `out`,
  `sub`, `admin` (if defined), every group visible in this document, and free text. The text is
  stored raw, including any `sub,a,b,c`, `#token` or `$certhash` syntax. The "invert" checkbox
  toggles a `!` prefix and "context" toggles `~`. Both are kept in sync with the raw text.
- **User**: a `RegisteredUserPicker` that searches the registrations list (D.7). It shows the
  name, and `user_names` from the ACL response is used to display existing rules.

**Groups tab**
- The list shows own groups and inherited groups. An inherited-only group shows "inherited from
  parent" and an "Override here" button. That button creates a local definition with
  `inherit: true`, `inheritable: true`, and empty add and remove lists.
- The group editor contains:
  - Name, read-only after creation. New names are lowercased **[pma §B4]**.
  - "Inherit members from parent group" (`inherit`).
  - "Sub-channels may inherit this group" (`inheritable`).
  - **Members added here** (`add`): a list of registered users, each with ✕, and "+ Add member"
    using the RegisteredUserPicker.
  - **Inherited members** (from `members` minus `add`): each shown with an "Exclude" action, which
    adds the user to `remove`.
  - **Excluded** (`remove`): each with an "Un-exclude" action.
  - "Effective members" is read-only and comes from `members` as computed by murmur. It is stale
    until the document is saved, so show the note "Effective members update after saving."
- New group: a name field and the same editor. Delete group: removes the own definition, with the
  note "If a parent defines this group, the inherited definition will apply again."
- Temporary group memberships added by clients (`addUserToGroup`) are not shown. setACL preserves
  them **[ice §B ACL]**.

**Check user tab.** This reads the effective permissions of one online user in this channel. Pick
an online session (a picker over the store's users), then `GET /channels/:cid/permissions?session=S`.
Show each permission as granted or denied, using the same labels. Note: "Reflects saved rules. Save
first to test changes."

**Save flow**
1. Press Save to send `PUT /channels/:cid/acl` with `If-Match: <etag>` and only own rules and own
   groups (the client strips everything inherited, and the backend strips it again defensively).
2. On 200, replace the document with the response (new etag) and show the toast "Permissions saved".
3. On 412 `stale`, open a dialog: "Permissions for this channel changed since you opened them (from
   a Mumble client or another tab)." Offer **Reload**, which discards your edits, or **Overwrite**,
   which re-sends with `If-Match: *`. Show both versions' rule counts.
4. Leaving the page or switching channel in the left tree with unsaved changes prompts with
   "Discard changes?". A `beforeunload` handler is also installed while the document is dirty.

**Data.** **On-demand** via `GET /channels/:cid/acl`. ACL changes have no event **[ice §C]**. The
page also refetches when it receives `invalidate {resource: "acl", id: cid}`. If the document is
dirty at that moment, it shows the banner "Changed elsewhere" with a Reload button instead of
refetching. The channel name and tree come from the live store.

### B.6 Registered users (`/s/:sid/users`)

**Purpose.** List, search, register, edit and delete registrations **[pma §B5]**.

**Phone layout**

```
← Users · Gecko Main               [+ Register]
[🔍 Search name or #id           ]  Sort: Name ▾
● alice          #42   in Lobby          ← online dot + channel from store
  bob            #17
  SuperUser      #0    (admin account)
  … (virtualised list beyond ~200 rows)
  1,284 registered users
```

**Desktop.** A table with the columns online, #id, name, channel (if online) and actions (⋮: Open,
Set password, Delete), with a detail pane on the right.

**Search and sort.** The page fetches the full id and name list once (`GET /registrations`, one Ice
call) and filters on the client, instantly, case-insensitively, over the name and `#id`. This
avoids the raw SQL LIKE quirk **[ice §B registration]** and also avoids N+1 calls. Sort options are
Name, Id, and Online-first. **Email and last-active are not columns**, because they need one
`getRegistration` per user **[pma §E]**. They appear only on the detail page.

**Register** (`/s/:sid/users/new`, a full-screen sheet on phone): Name (required, validated against
the effective `username` regex), Password (with a Generate button that makes 16 random characters
via `crypto.getRandomValues` and shows a copy button), Email, and Comment.
`POST /registrations`. A 422 `invalid_input` on `name` shows "Name invalid or already taken".
After success, navigate to the detail page.

**Data.** The list is **on-demand** and is refetched on `invalidate {resource: "registrations"}`.
The online status and channel are **live**, joined on the client via `user.userid`.

**States.** An empty server shows "No registered users. [Register one]". An empty search shows
"No users match 'xyz'".

### B.7 Registration detail (`/s/:sid/users/:uid`)

```
← alice  #42                                     ● online in Lobby [Open session ›]
[avatar 128px or placeholder]   [Remove avatar]
Name          alice                       [Edit]
Email         alice@example.com           [Edit]
Last active   2026-10-20 21:14 (local)    ← DB string → parsed, shown local
Cert hash     ab12…ef  [copy]             (read-only)
Comment       [HtmlPreview]               [Edit]
Password      ••••••                      [Set new password…]
Danger        [Delete registration…]
```

| Action | Flow | API |
|---|---|---|
| Edit name | Inline field validated against the `username` regex. Note: "In Mumble 1.5.735 a connected user keeps the old name until they reconnect." **[ice §B updateRegistration]** | `PATCH {"name"}` |
| Edit email | Inline field. | `PATCH {"email"}` |
| Edit comment | Textarea with HtmlPreview. Pushed live to connected clients **[ice §B]**. | `PATCH {"comment"}` |
| Set new password | Sheet with Password, Generate, show and copy. For uid 0 it is labelled "Set SuperUser password". | uid > 0: `PATCH {"password"}`. uid 0: `POST /servers/:sid/superuser-password` **[pma §B9]** |
| Remove avatar | `ConfirmDialog`: "Remove alice's avatar?" | `DELETE /registrations/:uid/avatar` |
| Delete | `ConfirmDialog`: "Delete registration 'alice' (#42)? Their password and certificate binding are removed, and they are removed from all channel groups and user-specific permissions. They can still connect as a guest. This cannot be undone." **[ice §B unregisterUser]**. Hidden for uid 0. | `DELETE /registrations/:uid` |

Avatar: `<img src="/api/v1/servers/:sid/registrations/:uid/avatar">`. A 404 shows a placeholder
(`default_avatar.svg` from the Mumble theme). The backend converts the legacy raw BGRA format to
PNG **[ice §B textures]**. Avatar upload is out of scope **[pma §B5]**.

Data: **on-demand** from `GET /registrations/:uid`. Online state is **live**.
Errors: a 404 shows "No registration #42". It may have been deleted elsewhere.

### B.8 Bans (`/s/:sid/bans`)

**Purpose.** Ban list CRUD **[pma §B7]**.

**Phone layout**

```
← Bans · Gecko Main                              [+ Ban]
[🔍 Search]   (•) Active  ( ) Expired  ( ) All
┌────────────────────────────────────────────┐
│ 203.0.113.0/24                 permanent   │
│ "spam bots" · name: spammer                │
│ since 2026-10-01                           │
├────────────────────────────────────────────┤
│ cert ab12…ef                  ends in 2d 4h│
│ "harassment" · name: troll                 │
└────────────────────────────────────────────┘
```

**Desktop.** A table with the columns Address, Cert, Name, Reason, Start, Ends and ⋮.

**Actions**
- **+ Ban**: `BanForm` in a sheet. `POST /bans` with If-Match.
- **Tap a row**: `BanForm` in edit mode. `PUT /bans/:id` with If-Match.
- **Remove**: from ⋮ or the edit sheet. Runs immediately with an undo toast. Undo re-adds the ban
  with its original `start`. `DELETE /bans/:id`.
- **Expired bans**: shown with a "Remove expired (N)" bulk button. Murmur prunes them only when a
  new connection arrives (see section 0).

**BanForm validation.** At least one of address or cert hash is required, because the name is
never matched (section 0). The form shows the note "Name is informational. Bans match by address
range or certificate."
- `/0` is blocked with "This would ban everyone".
- A prefix that is not a multiple of 8 gets the warning "Mumble 1.5 may round this down to /N"
  (unverified bug **[ice §B Bans]**).
- Duration presets are 1 hour, 1 day, 7 days, 30 days, Permanent, and Custom (a datetime-local
  input for the end).

**Data.** **On-demand** via `GET /bans`, refetched on `invalidate {resource: "bans"}`. A 412 on any
write shows "Ban list changed, reloaded" and replays the user's single action against the fresh
list. The action is replayed only for create. For edit and delete the user is asked to retry,
because the target may be gone.

### B.9 Server config (`/s/:sid/config`)

**Purpose.** Per-key config editor showing the effective value against the default, and whether a
change applies live or needs a restart **[pma §B2]**, **[ice §D]**.

**Phone layout**

```
← Config · Gecko Main
[🔍 Filter keys]   ☐ Only customised
⟳ 1 change needs a restart  [Restart now…]        ← when restart_pending non-empty
▾ Identity
  ┌──────────────────────────────────────────┐
  │ Server name · registername   CUSTOM  LIVE│  ← ConfigKeyRow collapsed
  │ Gecko Main                               │
  └──────────────────────────────────────────┘
  ┌──────────────────────────────────────────┐
  │ Welcome text · welcometext   CUSTOM  LIVE│
  │ <b>Welcome</b> to …                      │
  └──────────────────────────────────────────┘
▾ Access
  │ Max users · users            default LIVE│
  │ 100                                      │
  │ Server password · password   CUSTOM  LIVE│
  │ ••••••  (tap to reveal)                  │
▸ Network  ▸ Messages  ▸ Channels & names  ▸ Public listing  ▸ Client hints  ▸ Advanced
▸ Global (read-only)   ▸ Other keys (2)
```

Tapping a row expands it in place:

```
│ Max users · users                default LIVE │
│ [ 100        ]  Default: 100                  │
│ Applies immediately.                          │
│ [Reset to default]               [Save]       │
```

**Desktop.** Same groups. Each row is one line with the label and key, the editor inline, default
shown greyed, badges, and Save and Reset buttons that appear when the row is dirty. Group headers
stay sticky.

**Behaviour**
- Saves happen **per key**: `PUT /config/:key {"value": "..."}`. There is no form-wide save. Each
  row tracks its own dirty, saving and error state, and the returned row replaces it.
- **Reset to default** calls `DELETE /config/:key`, because Ice deletes the override when the value
  is empty **[ice §B config]**. It is hidden when the row is not customised. Setting a value equal
  to the default **keeps** an explicit override. This differs from PMA's behaviour **[pma §B2]**.
  An explicit override survives a later change to the ini default, and the UI shows "custom (same
  as default)".
- Badges:
  - `CUSTOM` or `default`.
  - `LIVE`, `NEW CONNECTIONS` (welcometext), `RESTART`, `LOST ON RESTART` (allowrecording
    **[ice §D]**) or `BROKEN` (pluginmessagelimit). The help text explains each.
  - When `pending_restart` is true, the row shows "⟳ saved, restart to apply".
- Editors by `type` (C.9):
  - `bool`: a switch. `tribool` (suggest*): segmented "unset / true / false".
  - `int`: a number input with min and max.
  - `string`: a text input. `secret` (password, registerpassword): masked, with a reveal toggle and
    no autofill.
  - `regex` (username, channelname): a text input. It is validated with the JS `RegExp` and shows
    a warning only, because Qt's regex dialect differs. It has a "test" box that shows
    match/no-match for a sample name.
  - `html` (welcometext): a textarea plus `HtmlPreview`. If `allowhtml` is false, warn that
    clients will see the HTML as text.
  - `channel` (defaultchannel): `ChannelPicker`, displayed as the channel name.
  - `port`: an int. Its default is computed as ini port + sid − 1 **[ice §D]**, and the backend
    supplies the default.
- **Managed keys** are not edited here. `boot` is managed by Home's start/stop and is shown
  read-only as "Start on daemon boot: yes", with a toggle that calls `PUT /config/boot`.
  `certificate`, `key` and `passphrase` show the summary "Custom certificate (expires …)"
  linking to the Certificate page.
- **Global (read-only)** lists keys that cannot be set per server: listenersperchannel,
  listenersperuser, kdfiterations, legacypasswordhash, obfuscate, sendversion, sslCiphers, logdays,
  database and autoban* **[ice §D]**. Any key whose name contains `secret`, or equals `ice`, is
  never shown, and the backend redacts it.
- **Other keys** lists overrides present in `getAllConf` that are not in the catalog, for example
  `PMA_permitConnection` left behind by PMA **[pma §D]**. They can be edited as raw strings or
  deleted. A "+ Add key" control is desktop only.
- **Restart now…**: the same dialog as Home's Restart (B.1).

**Data.** **On-demand** via `GET /config`, refetched on `invalidate {resource: "config"}`. Works on
stopped servers, because `getConf` and `setConf` work while stopped **[ice §B config]**. On a stopped
server every row's apply badge reads "applies at next start" and there is no pending-restart
tracking.

**Group assignment** is part of the catalog, which the backend owns (D.8). The suggested groups are:
- **Identity**: registername, welcometext, welcometextfile, defaultchannel.
- **Access**: password, users, usersperchannel, certrequired, forceExternalAuth.
- **Network**: host, port, timeout, bandwidth, allowping, bonjour.
- **Messages**: textmessagelength, imagemessagelength, allowhtml, messagelimit, messageburst,
  pluginmessagelimit, pluginmessageburst.
- **Channels & names**: channelnestinglimit, channelcountlimit, channelname, username,
  rememberchannel, rememberchannelduration.
- **Public listing**: registerpassword, registerhostname, registerlocation, registerurl.
- **Client hints**: suggestversion, suggestpositional, suggestpushtotalk, opusthreshold.
- **Advanced**: allowrecording, broadcastlistenervolumeadjustments, sslDHParams.

### B.10 Certificate (`/s/:sid/certificate`)

```
← Certificate · Gecko Main
Current     Custom certificate for this server      (or "Using daemon default certificate")
Subject     CN=mumble.example.com
Issuer      R11 (Let's Encrypt)
Valid       2026-09-01 → 2026-11-30   ⚠ expires in 40 days (amber < 30d, red < 7d)
SANs        mumble.example.com
SHA-256     4f:…:9a [copy]
[Upload new certificate…]   [Revert to daemon default…]
```

- **Upload**: a sheet with Certificate PEM (a file picker or a paste textarea), Private key PEM
  (file or paste), and an optional passphrase. A single PEM file that contains both is accepted in
  the first field. The client detects `PRIVATE KEY` blocks and moves them to the key field. Files
  are read with FileReader, and the client enforces a 64 KB limit. The sheet calls
  `PUT /certificate`, which uses `updateCertificate` and applies **live** without a restart. This
  differs from PMA, which used setConf **[pma §B2]** **[ice §B certificate]**. A 422
  `invalid_certificate` shows "Certificate or key invalid, or they don't match".
- **Revert**: a `ConfirmDialog` reading "Remove this server's certificate and use the daemon
  default? Takes effect after restart." It calls `DELETE /certificate`, and the page then shows
  pending restart.
- The private key is never displayed. PMA's PEM tab is dropped **[pma §B2]**.

Data: **on-demand** via `GET /certificate`.

### B.11 Log viewer (`/s/:sid/log`)

**Purpose.** Murmur's per-server log, with noise filters and search **[pma §B8]**.

**Phone layout**

```
← Log · Gecko Main                         [Follow ◉]
[🔍 Search text                       ]
Hide: [Connect ✕][Auth ✕][Speak-state][Moves][Crypt ✕][Codec ✕][Client ver ✕][Denied]
──────────────────────────────────────────
14:02:11  alice#17  Moved alice:17(42) to Lobby
14:01:58  bob#18    Kicked troll:19(-1) (spam)
13:59:02            Server listening on 0.0.0.0:64738
  …
[Load older]      showing 200 · scanned 1,950 of 48,211
```

Chips marked ✕ are excluded. The chip set and its state persist in localStorage `mpa.log.hide`.
By default connect, auth, crypt, codec and client-version are hidden.

**Desktop.** Same layout, wider, with full timestamps and the text in a monospace font.

**Behaviour**
- The backend classifies each entry with a `kind` (D.8.3). The filters and the search both run on
  the **server** so that "Load older" pages through the filtered results. The client sends
  `exclude=` with a comma list of kinds and `q=` for the search.
- An entry has a timestamp (local time, with the full date on hover or long-press, so the PMA
  timezone hack is unnecessary **[pma §B8]**), an actor chip if the backend parsed one, and the
  text with the search term highlighted. Tapping the actor chip opens the UserSheet if that session
  is still online with the same name, otherwise `/s/:sid/users/:uid` if `userid >= 0`, otherwise
  nothing.
- **Follow** is on by default when the page is at the top. It polls
  `GET /log?after=<newest cursor>` every 5 seconds while the tab is visible and the list is
  scrolled to the top. New entries are prepended. If the list is scrolled down, it shows "N new
  entries ↑" instead. Polling pauses on `visibilitychange` hidden. The log has no events
  **[ice §C]**.
- **Load older** uses `next` from the previous page. `scanned` and `total` are shown so the
  operator understands a sparse filtered search, for example "showing 12 · scanned 10,000 of
  48,211 [Keep searching]".

**Data.** **On-demand**, plus polling while following. Works on stopped servers **[ice §B logs]**.

### B.12 Create virtual server (`/servers/new`)

```
New virtual server
Name (registername)     [                ]
Port                    [ 64740 ]   (suggested: next free; default would be 64740)
Welcome text            [textarea] (optional)
SuperUser password      (•) Generate  ( ) Set: [        ]
☑ Start now   ☑ Start on daemon boot
                                     [Create]
```

- The suggested port comes from `GET /api/v1/servers/port-suggestion`.
- `POST /api/v1/servers`. The success screen shows "Server #3 created". It shows the SuperUser
  password **once** with a copy button and the warning "This is the only time it is shown". It has
  buttons to open the server and to return Home. The created server appears on Home via the
  `server` SSE event.
- Errors: a port collision is not detectable through Ice before start, so a failed start returns
  `server_failure` with the message "Created but failed to start (port in use?)". In that case the
  server exists but is stopped, and the screen still shows the password.

**Delete server** is reached from More → Server actions on any server page, or from ⋮ on a stopped
server on Home.
- If the server is running, the dialog first offers "Stop and delete".
- The dialog reads: "Delete server #3 'Test'? All channels, registrations, bans and configuration
  for this server are deleted. Type 3 to confirm." It needs the typed id **[pma §B1]**.
- `DELETE /api/v1/servers/:sid` with `stop_first` set if it was running. On success, navigate Home.

### B.13 Settings (`/settings`, `/settings/keys`)

**Settings**
- **Theme**: Auto (follow system), Light, Dark, Monochrome (e-ink). Stored in localStorage
  `mpa.theme`. "Auto" is new and is the default.
- **Display**: "Home: hide empty channels" (default on), "Show online duration on Home" (default off).
- **Signed in as**: name, role, and sign-in method. A **Sign out** button sends `POST /auth/logout`.
- **Sessions**: a list of the principal's server-side sessions with device (user-agent summary),
  IP, created and last-seen times, and a "this device" marker. Each row has "Sign out", which
  revokes it after a `ConfirmDialog`. There is also "Sign out all other sessions". Data from
  `GET /api/v1/sessions`.
- **Kiosk link builder** (admin): pick servers, theme and minimal, and copy a `/?servers=..&theme=..&minimal=true` URL. This
  replaces the viewer's "Share this view" box. It depends on G.3 for unattended displays.

**API keys** (admin session only)

```
API keys                                          [+ New key]
┌──────────────────────────────────────────────────────────┐
│ grafana-dashboard   read   servers: 1, 2                 │
│ mpa_k_7Hq2…  created 2026-10-01 · last used 3 min ago    │
│                                         [Revoke…]        │
└──────────────────────────────────────────────────────────┘
```

- **New key** opens a sheet with Name (required), Level (Read, which is viewer, or Admin), Servers
  (All, or a multi-select of permitted servers) and Expiry (Never, 30 days, 90 days, 1 year). It
  calls `POST /api/v1/keys`. The result dialog shows the secret **once** in a monospace box with a
  copy button, the warning "This is the only time it is shown", and an example such as
  `curl -H 'Authorization: Bearer mpa_…' https://host/api/v1/servers`. Closing the dialog requires
  ticking "I've copied it".
- **Revoke** uses a `ConfirmDialog`: "Revoke 'grafana-dashboard'? Anything using it stops
  working immediately." It calls `DELETE /api/v1/keys/:id`.
- The empty state reads "No API keys. Keys let scripts and dashboards read (or administer) the
  servers you choose."

---

## C. Shared component inventory

Each component is a Preact function component in `static/js/components/<name>.js`, written with
`htm` tagged templates (section E). Props are listed. Components are styled only through the
theme tokens (E.5). None of them fetches data, except where noted. Pages own the data and pass it
down.

| # | Component | Props / behaviour | Used by |
|---|---|---|---|
| C.1 | `AppShell` | Top bar (title or server switcher, stream dot, ⚙). Phone: bottom `ServerNav` on `/s/*`. Desktop: left rail. `minimal` hides chrome. Mounts `ToastHost` and `DialogHost`. | all |
| C.2 | `ServerNav` | `{sid, active}`. Tabs Live, Users, Bans, Log, More. More is a menu containing Config, Certificate and Server actions (Restart, Stop, Delete). Hidden for viewers except Live. | server pages |
| C.3 | `ChannelTree` | `{sid, mode: "occupied"|"full", filter, collapsed, onToggle, onUser, onChannel, selected, draggable}`. Reads the store. Sorting per tracker.rs. Keyed by `c:<id>` and `u:<session>`. Recursive, and memoised per channel subtree by `rev`. | Home, Live, ChannelPicker |
| C.4 | `ChannelRow` | `{channel, depth, userCount, collapsed, badges, isDefault, onToggle, onMenu}`. Badges ⛓ ⌂ ⏱ ℹ. Shows the menu button only for admins. | ChannelTree |
| C.5 | `UserRow` | `{user, onTap, showDuration}`. Renders `• name` plus `StatusIcons`. Optional ticking online duration. | ChannelTree, pickers |
| C.6 | `StatusIcons` | `{user}`. Order: self-mute, server-mute, self-deaf, server-deaf, priority, suppressed, recording, registered, comment. Each is an `<img>` with alt and title text from the existing viewer ("Self-Muted" and so on). 16px. | UserRow, UserSheet |
| C.7 | `Sheet` | `{open, onClose, title, children, size: "auto"|"full"}`. Bottom sheet on phone with drag-to-close and a focus trap. Right-side panel on desktop, or rendered inline when `inline`. Esc closes. Back-button aware: it pushes a history state when opened. | everywhere |
| C.8 | `PermissionMaskEditor` | `{allow, deny, isRoot, onChange}`. Three-state rows plus a display-only "Both". Root-only rows as in B.5. Preserves unknown bits. Bulk actions. Shows a compact grid on desktop and a stacked list on phone. Uses constants from `js/lib/perms.js`. | ACL editor |
| C.9 | `ConfigKeyRow` | `{row, sid, onSaved}`. Holds its own draft, dirty, saving and error state. Editor chosen by `row.type`. Badges by `row.source`, `row.apply` and `row.pending_restart`. Save calls `PUT /config/:key`. Reset calls `DELETE`. Fetches only through its own actions. | Config |
| C.10 | `BanForm` | `{initial, mode: "create"|"edit"|"fromSession", session?, onSubmit}`. Address and CIDR parsing for IPv4 and IPv6. Validation as in B.8. Duration presets. In `fromSession` mode it shows "by IP / by cert / also kick" checkboxes in place of free address and hash fields. | Bans, UserSheet |
| C.11 | `ChannelPicker` | `{sid, value, onPick, exclude: Set<cid>, multi}`. Searchable `ChannelTree` in full mode inside a Sheet. | Move, parent, links, defaultchannel |
| C.12 | `RegisteredUserPicker` | `{sid, onPick, exclude}`. Fetches `GET /registrations` once per sid, cached in the store for 60s, and filters on the client. | ACL, groups |
| C.13 | `SessionPicker` | `{sid, onPick}`. Online users from the store. | ACL Check tab |
| C.14 | `ConfirmDialog` | `{title, body, confirmLabel, danger, requireText?, fields?}`. Promise-based helper `confirm({...}) → Promise<null|values>`. `requireText` provides the type-to-confirm. `fields` allows a small form, such as a kick reason or a stop message. | all destructive actions |
| C.15 | `Toast` / `ToastHost` | `toast(msg, {kind, undo?: () => Promise, timeout})`. Undo toasts last 8s. At most 3 are stacked. Announced through `aria-live`. | all |
| C.16 | `HtmlPreview` | `{html, maxHeight}`. A sandboxed `<iframe sandbox srcdoc>` (no `allow-scripts`) whose srcdoc carries a CSP meta `default-src 'none'; img-src data:; style-src 'unsafe-inline'` and the theme's text and background colours. It auto-sizes. This is the only way user-supplied HTML is rendered (comments, descriptions, welcome text). | UserSheet, Session, Registration, Channel, Config |
| C.17 | `MessageComposer` | `{onSend, allowTree}`. Textarea plus a "Send as HTML" toggle that escapes when off, plus "Include sub-channels". | user, channel and server messages |
| C.18 | `PasswordField` | `{value, onChange, generate?: bool}`. Show/hide, Generate (16 chars from `crypto.getRandomValues` over base62), and Copy. | registration, channel password, superuser, new server |
| C.19 | `Field`, `TextInput`, `NumberInput`, `Switch`, `Segmented`, `Select`, `Textarea` | Labelled form primitives with error text and a dirty marker. | all forms |
| C.20 | `EmptyState`, `ErrorState`, `Skeleton`, `Badge`, `Chip`, `Button` (`variant: primary|secondary|danger|ghost`), `IconButton`, `Menu` (popover on desktop, Sheet on phone) | Visual primitives. | all |
| C.21 | `StreamStatus` | The dot plus tooltip and text, from the events client state `{state: "live"|"connecting"|"down", daemon: {ice_connected}}`. | AppShell |
| C.22 | `Duration` | `{since}` (unix seconds). Renders "1h 12m" and ticks on a single shared 1-second timer, or a 30-second timer for durations over an hour. | UserRow, sheets, Home |
| C.23 | `AclRuleRow`, `AclRuleEditor`, `GroupEditor` | ACL-page-specific, listed here because the ACL task owns them (F). | ACL |
| C.24 | `DirtyBar` | `{count, onSave, onDiscard, saving}`. Sticky bottom bar. Registers a `beforeunload` handler and a router leave-guard while `count > 0`. | ACL editor, channel properties |

**Core libraries** in `static/js/lib/`. These are not components, but they are shared contracts.

| Module | Exports |
|---|---|
| `api.js` | `api.get/post/put/patch/del(path, {body, ifMatch, signal})`. Returns `{data, etag}` or throws `ApiError{status, code, message, details}`. Adds `X-Requested-With: mpa` and a JSON content type. On 401 it calls `redirectToLogin()`. Base path `/api/v1`. |
| `events.js` | `connect({servers?})`. Exposes a single EventSource plus a state signal. Handles reconnect backoff (1, 2, 5, 10, 30 s), a reconnect on `visibilitychange`→visible if not open, and a watchdog (no frame for 45s means dead). Dispatches into the store. Probes `/api/v1/me` on error to detect 401. |
| `store.js` | Per-sid `{server, channels: Map, users: Map, rev, live: bool}`. The `applyEvent(ev)` rev rules are in D.9. Hooks: `useServers()`, `useServer(sid)`, `useChannels(sid)`, `useUser(sid, session)`, `useMe()`. It is a tiny pub/sub, and components re-render on the sid they subscribe to. A registrations cache with TTL. |
| `router.js` | A History-API router with route patterns from A.1 and params. `navigate(path, {replace})`. Leave guards for DirtyBar. Back-button integration for Sheet. |
| `perms.js` | Permission bit constants, labels and the root-only set (B.5). `CHANNEL_PASSWORD_MASK = 0x38C`. |
| `format.js` | Durations, timestamps (local, with an absolute tooltip), bytes per second, IPv6-mapped display, cert hash shortening. |
| `prefs.js` | localStorage wrappers with the `mpa.` prefix. Every access is wrapped in try/catch and falls back to defaults. |
| `types.js` | JSDoc `@typedef` for every API shape in section D. These are the single source of truth on the frontend. |
| `mock/` | Mock backend for development without murmur (F0): fixtures and a scripted event emitter, enabled with `?mock=1`. It is excluded from release embedding with a build-time path filter. |

---

## D. REST and SSE API contract

### D.1 Conventions

- **Base**: `/api/v1`. JSON is UTF-8. Field names are snake_case in the new API, and the legacy
  endpoints keep their camelCase.
- **Types**:
  - Ids are integers: `sid` (virtual server), `cid` (channel, root is 0), `session` (connected
    user), `uid` (registration; -1 means unregistered).
  - Times are integer unix seconds and durations are integer seconds.
  - Addresses are strings. IPv4-mapped addresses (`::ffff:a.b.c.d`) are rendered as dotted IPv4.
    CIDR notation is used for bans, and IPv4 prefixes are given in IPv4 terms, so `/24` means
    stored bits 120 **[ice §A Ban, pma §B7]**.
- **Auth**: each request carries one of the following.
  - The session cookie `cvp_session`, now an opaque server-side session id. Existing JWT-valued
    cookies fail the lookup, which forces one re-login.
  - `Authorization: Bearer mpa_<...>`, an API key.
  - `Authorization: Bearer <Authentik JWT>`, kept for existing client_credentials dashboards.
    Its role and scope are derived the same way as for OIDC sessions.
- **Roles**: a principal has `role ∈ {viewer, admin}` and `servers: "*" | [sid]`.
  Notation per endpoint:
  - **[V]** means viewer or above, and the sid must be in scope.
  - **[A]** means admin, and the sid must be in scope.
  - **[A\*]** means admin with `servers: "*"`.
  - **[S]** means session principals only, not API keys or JWTs.
- **CSRF**: mutating methods authenticated by cookie must carry `X-Requested-With: mpa`, and the
  `Origin` header, when present, must match the panel's public origin. Otherwise the request gets
  403 `csrf`. Bearer-authenticated requests are exempt. The cookie is HttpOnly, Secure (when the
  public URL is HTTPS) and SameSite=Lax.
- **Concurrency**: whole-document resources (ACL, bans) return an `ETag` header and an `etag`
  field. Writes require `If-Match`. A missing header gets 428 `precondition_required`, a mismatch
  gets 412 `stale`, and `If-Match: *` forces the write.
- **Errors**: every non-2xx response from `/api/v1` has this shape:
  ```json
  { "error": { "code": "server_stopped", "message": "Server 2 is not running", "details": {} } }
  ```

| HTTP | code | When |
|---|---|---|
| 400 | `bad_request` | Malformed JSON or query |
| 401 | `unauthenticated` | No or invalid credentials. The SPA redirects to login. |
| 403 | `forbidden` | Role too low |
| 403 | `csrf` | Missing header or origin mismatch |
| 404 | `not_found` | `details.resource ∈ server, channel, session, registration, ban, key, session_login, avatar`. Out-of-scope sids also return this. |
| 409 | `server_stopped` | The operation needs a running server (Ice ServerBootedException / NEED_SERVER **[ice §B]**) |
| 409 | `server_running` | Delete or other operations that need a stopped server |
| 412 | `stale` | `details.etag` holds the current etag |
| 428 | `precondition_required` | Write without If-Match |
| 422 | `invalid_input` | `details.fields: {field: message}`. Covers Ice InvalidUser on name, bad CIDR, `/0` ban, and so on. |
| 422 | `nesting_limit` | Ice NestingLimitException |
| 422 | `invalid_channel` | Loop, root removal, or a bad parent |
| 422 | `invalid_certificate` | Ice InvalidInputDataException |
| 422 | `no_certificate` | Registering a session that has no certificate |
| 502 | `server_failure` | Ice ServerFailureException (start failed) |
| 502 | `ice_error` | Any other Ice exception. `details.exception` holds the type name. |
| 503 | `daemon_unavailable` | Ice connection down |
| 504 | `ice_timeout` | Ice invocation timeout |

### D.2 Shared object shapes

```jsonc
// ServerSummary
{ "sid": 1, "name": "Gecko Main",            // registername effective, else "Server <sid>"
  "running": true, "boot": true,             // boot = effective "boot" conf
  "started_at": 1761050000,                  // null when stopped; backend: now - getUptime()
  "online": 7,                               // from mirror; 0 when stopped
  "max_users": 100,                          // effective "users"
  "host": "", "port": 64738,                 // effective
  "connect_url": "mumble://mumble.example.com:64738/?title=Gecko%20Main&version=1.5.0", // null if no public host known
  "default_channel": 0,
  "restart_pending": ["port"] }              // restart-class keys set since this start (in-memory, best effort)

// LiveChannel
{ "id": 3, "parent": 0, "name": "Lobby", "position": 10,
  "links": [5], "temporary": false, "has_description": true }

// LiveUser — viewer fields
{ "session": 17, "userid": 42, "name": "alice", "channel": 3,
  "mute": false, "deaf": false, "suppress": false,
  "self_mute": true, "self_deaf": false, "priority_speaker": false, "recording": false,
  "connected_at": 1761053000 }               // backend: first-seen now - onlinesecs; stable thereafter
// LiveUser — admin-only additional fields (omitted entirely for viewer principals)
{ "address": "203.0.113.4", "release": "1.5.735", "version": "1.5.735",  // version from version2
  "os": "Linux", "os_version": "6.8", "tcp_only": false, "has_comment": true }

// Snapshot (per server)
{ "sid": 1, "rev": 4211, "server": ServerSummary,
  "channels": [LiveChannel], "users": [LiveUser] }   // channels/users empty when stopped
```

`comment`, `idlesecs`, pings, `bytespersec`, `identity` and `context` are **never** in the
stream. Comments can be large, and the other fields change without events, so a mirror copy would
be stale **[ice §A User, §F.11]**.

### D.3 Auth, me, sessions, keys

| Method and path | Auth | Request | Response |
|---|---|---|---|
| `GET /auth/login?next=` | public | | 303 to Authentik (existing). With `?check=1` it starts nothing and answers 204 if OIDC login is configured, 501 if not; the `/login` page uses that. |
| `GET /auth/callback` | public | | 303 to `next`. Sets `cvp_session` (server-side session: 90 days sliding, 365 days at most; the cookie is issued for the maximum and the server decides). On failure, 303 to `/login?error=<code>&next=`. Each login attempt has its own transaction cookie, so several tabs can sign in at once; a callback that finds the browser already signed in as the same user keeps that session. |
| `POST /auth/logout` | [S] | | 204 and clears the cookie. Revokes the session. The existing `GET /auth/logout` is kept and does the same. |
| `GET /api/v1/me` | any | | `{"principal": {"kind": "session"|"api_key"|"jwt", "name": "ben", "sub": "…"|null, "key_id": "…"|null}, "role": "admin", "servers": "*", "session_expires_at": 1768000000|null, "public_origin": "https://mumble-admin.example.com"}` |
| `GET /api/v1/sessions` | [S] | | `{"sessions": [{"id": "s_8f…", "current": true, "created_at": …, "last_seen_at": …, "user_agent": "…", "ip": "…"}]}`. Own sessions only. |
| `DELETE /api/v1/sessions/:id` | [S] | | 204. `:id = "others"` revokes all but the current session. |
| `GET /api/v1/keys` | [S][A] | | `{"keys": [ApiKey]}` |
| `POST /api/v1/keys` | [S][A] | `{"name": "grafana", "level": "read"|"admin", "servers": "*"|[1,2], "expires_at": null|int}` | 201 `{"key": ApiKey, "secret": "mpa_k_7Hq2…"}`. The secret is never retrievable again, and the backend stores only a hash. `servers` must be a subset of the creator's scope. |
| `DELETE /api/v1/keys/:id` | [S][A] | | 204 |

`ApiKey` = `{"id": "k_7Hq2", "name": "grafana", "level": "read", "servers": [1,2], "created_at": …, "last_used_at": …|null, "expires_at": null, "prefix": "mpa_k_7Hq2"}`.

### D.4 Daemon and servers

| Method and path | Auth | Request | Response |
|---|---|---|---|
| `GET /api/v1/daemon` | [V] | | `{"version": {"major": 1, "minor": 5, "patch": 735, "text": "1.5.735"}, "started_at": …, "ice_connected": true}` |
| `GET /api/v1/servers` | [V] | | `{"servers": [ServerSummary]}`. Viewers see running servers only. Admins see all servers in scope. |
| `GET /api/v1/servers/port-suggestion` | [A\*] | | `{"port": 64740}` (max effective port + 1, or the ini default for the next id) |
| `POST /api/v1/servers` | [A\*] | `{"name": "Test", "port": 64740|null, "welcometext": null|str, "superuser_password": null|str, "start": true, "boot": true}` | 201 `{"server": ServerSummary, "superuser_password": "generated-or-echoed"}`. Sequence: newServer, setConf for each field, setSuperuserPassword, start if requested **[pma §B1, ice §B]**. If the start fails, the response is still 201 with `"start_error": {code, message}`. |
| `GET /api/v1/servers/:sid` | [V] | | `ServerSummary` |
| `DELETE /api/v1/servers/:sid?stop_first=true` | [A\*] | | 204. 409 `server_running` without `stop_first`. |
| `POST /api/v1/servers/:sid/start` | [A] | `{"set_boot": true}` | `ServerSummary`. Start does not persist boot, so the backend sets `boot` when asked **[ice §B lifecycle]**. |
| `POST /api/v1/servers/:sid/stop` | [A] | `{"message": null|str, "set_boot_false": true}` | `ServerSummary`. The message is sent to channel 0 as a tree before stopping. |
| `POST /api/v1/servers/:sid/restart` | [A] | `{"message": null|str}` | `ServerSummary` (stop then start; boot unchanged) |
| `POST /api/v1/servers/:sid/superuser-password` | [A] | `{"password": null|str}` | `{"password": "…"}` (generated when null) |
| `POST /api/v1/servers/:sid/message` | [A] | `{"text": "<html>", "channel": 0, "tree": true}` | 204 (sendMessageChannel) |

### D.5 Live tree and sessions

| Method and path | Auth | Request | Response |
|---|---|---|---|
| `GET /api/v1/servers/:sid/tree` | [V] | | `Snapshot` (D.2). Same filtering by role as the stream. |
| `GET /api/v1/servers/:sid/sessions/:session` | [A] | | `{"user": LiveUser (admin fields), "comment": "<html>"|"", "idle_secs": 190, "online_secs": 4320, "bytes_per_sec": 41000, "udp_ping_ms": 23.1, "tcp_ping_ms": 25.0, "cert": null | {"sha1": "ab12…", "subject": "CN=alice", "issuer": "CN=alice", "self_signed": true, "not_after": …}, "fetched_at": …}`. Fresh `getState` plus `getCertificateList`. The backend computes the SHA-1 of the leaf DER **[ice §F.11]**. |
| `PATCH /api/v1/servers/:sid/sessions/:session` | [A] | Any subset of `{"channel": 5, "mute": true, "deaf": false, "priority_speaker": true, "comment": "…"}` | `{"rev": 4212, "user": LiveUser}`. The backend does getState, merges and calls setState, and applies the result to the mirror immediately (D.9). Deaf true forces mute, and mute false clears deaf **[ice §B setState]**. |
| `POST /api/v1/servers/:sid/sessions/:session/kick` | [A] | `{"reason": ""}` | 204. The removal arrives as `user_removed`. |
| `POST /api/v1/servers/:sid/sessions/:session/message` | [A] | `{"text": "<html>"}` | 204 |
| `POST /api/v1/servers/:sid/sessions/:session/register` | [A] | `{"name": "alice"}` | 201 `{"uid": 43}`. Uses registerUser with `{UserName, UserHash: cert sha1}` **[pma §B6]**. 422 `no_certificate` or `invalid_input.name`. |
| `POST /api/v1/servers/:sid/sessions/:session/ban` | [A] | `{"by_address": true, "address_prefix": 32|null, "by_cert": true, "name": "alice", "reason": "…", "duration": 86400|0, "kick": true}` | 201 `{"ban": Ban, "etag": "…"}`. The backend reads the address and cert itself, then does an atomic read-modify-write of the ban list under a lock. No If-Match is needed. |

### D.6 Channels and ACL

| Method and path | Auth | Request | Response |
|---|---|---|---|
| `GET /api/v1/servers/:sid/channels/:cid` | [A] | | `{"channel": LiveChannel, "description": "<html>", "is_default": false, "password_set": true, "acl_etag": "…"}`. `password_set` is derived from getACL by the convention in B.5. |
| `POST /api/v1/servers/:sid/channels` | [A] | `{"parent": 0, "name": "Lobby", "description": null, "position": null}` | 201 `{"rev": …, "channel": LiveChannel}`. The backend inserts into the mirror and emits `channel`, because addChannel fires no event **[ice §C]**. |
| `PATCH /api/v1/servers/:sid/channels/:cid` | [A] | Any subset of `{"name", "parent", "position", "description"}` | `{"rev": …, "channel": LiveChannel}` (setChannelState) |
| `DELETE /api/v1/servers/:sid/channels/:cid` | [A] | | 204. The backend also clears `defaultchannel` if it pointed into the deleted subtree **[pma §B3]**. Removals arrive as `channel_removed` events and the user moves as `user` events. |
| `PUT /api/v1/servers/:sid/channels/:cid/links` | [A] | `{"links": [5, 7]}` | `{"rev": …, "channel": LiveChannel}`. Linked channels' `links` update via their own `channel` events. |
| `PUT /api/v1/servers/:sid/channels/:cid/password` | [A] | `{"password": "s3cret"|""}` | `{"password_set": bool, "acl_etag": "…"}`. A server-side read-modify-write of the ACL. It removes any existing convention pair and adds the new pair if the password is non-empty. |
| `POST /api/v1/servers/:sid/channels/:cid/message` | [A] | `{"text": "…", "tree": false}` | 204 |
| `GET /api/v1/servers/:sid/channels/:cid/acl` | [A] | | `AclDoc` (below), with an `ETag` header |
| `PUT /api/v1/servers/:sid/channels/:cid/acl` | [A] + If-Match | `{"inherit_acls": bool, "acls": [AclRule], "groups": [AclGroup]}` (own entries only) | `AclDoc`. The backend strips any `inherited: true` entries before setACL **[ice §B setACL]**. Validation: `userid >= 0` XOR a non-empty `group`, and masks are positive integers. |
| `GET /api/v1/servers/:sid/channels/:cid/permissions?session=17` | [A] | | `{"session": 17, "channel": 3, "mask": 782, "granted": ["traverse", "enter", …]}` (effectivePermissions). 409 `server_stopped` when stopped. 404 if the session is gone. |

```jsonc
// AclDoc
{ "cid": 3, "etag": "a1b2c3",                      // hash of the getACL result
  "inherit_acls": true,
  "acls": [ { "apply_here": true, "apply_subs": true, "inherited": true,
              "inherited_from": 0,                   // best-effort: backend matches against ancestors' own ACLs; null if unknown
              "userid": -1, "group": "admin",
              "allow": 1, "deny": 0,
              "is_password": false } ],              // matches channel-password convention (B.5)
  "groups": [ { "name": "admin", "inherited": true, "inherit": true, "inheritable": true,
                "add": [], "remove": [], "members": [1, 42] } ],
  "user_names": { "1": "ben", "42": "alice" } }      // getUserNames over every uid referenced
// AclRule (PUT) = AclDoc.acls[] minus inherited/inherited_from/is_password
// AclGroup (PUT) = { name, inherit, inheritable, add, remove }  (members ignored)
```

### D.7 Registrations

| Method and path | Auth | Request | Response |
|---|---|---|---|
| `GET /api/v1/servers/:sid/registrations` | [A] | | `{"users": [{"uid": 42, "name": "alice"}], "count": 1284}`, from `getRegisteredUsers("")` in a single call. Online status is joined on the client. |
| `POST /api/v1/servers/:sid/registrations` | [A] | `{"name": "alice", "password": null|str, "email": null|str, "comment": null|str}` | 201 `Registration` |
| `GET /api/v1/servers/:sid/registrations/:uid` | [A] | | `Registration` = `{"uid", "name", "email", "comment", "cert_hash", "last_active": 1761000000|null, "has_avatar": bool}`. `last_active` is parsed from the DB datetime string as UTC; if parsing fails it is null, and the raw string goes in `last_active_raw`. |
| `PATCH /api/v1/servers/:sid/registrations/:uid` | [A] | Any subset of `{"name", "email", "comment", "password"}` | `Registration`. A rename is checked for uniqueness by murmur, and the backend also checks it against the `username` regex **[ice §B updateRegistration]**. For uid 0, `password` is rejected and the client must use `superuser-password` instead. |
| `DELETE /api/v1/servers/:sid/registrations/:uid` | [A] | | 204. 422 for uid ≤ 0. |
| `GET /api/v1/servers/:sid/registrations/:uid/avatar` | [A] | | `image/png` or `image/jpeg` bytes, with `Cache-Control: private, max-age=60`. 404 if there is none. Legacy textures are converted to PNG. |
| `DELETE /api/v1/servers/:sid/registrations/:uid/avatar` | [A] | | 204 (setTexture with an empty value) |

### D.8 Bans, config, certificate, log

**Bans**

| Method and path | Auth | Request | Response |
|---|---|---|---|
| `GET /api/v1/servers/:sid/bans` | [A] | | `{"etag": "…", "bans": [Ban]}` |
| `POST /api/v1/servers/:sid/bans` | [A] + If-Match | `BanInput` | 201 `{"etag", "ban": Ban}` |
| `PUT /api/v1/servers/:sid/bans/:id` | [A] + If-Match | `BanInput` | `{"etag", "ban": Ban}`. The id changes, because it is derived from the content. |
| `DELETE /api/v1/servers/:sid/bans/:id` | [A] + If-Match | | `{"etag"}` |

```jsonc
// Ban
{ "id": "b_5e1f…",                       // hash(address,bits,name,hash,reason,start,duration); stable while unchanged
  "address": "203.0.113.0/24" | null,    // null = no address match (stored as ::/128, survey "hash-only ban")
  "name": "spammer", "hash": "ab12…" | "", "reason": "spam",
  "start": 1761000000, "duration": 0,    // 0 = permanent
  "expires_at": null | 1761086400, "expired": false }
// BanInput
{ "address": "203.0.113.0/24" | "2001:db8::/48" | null, "name": "", "hash": "", "reason": "",
  "start": null | int,                   // null = now
  "duration": 0 | int }
```

The backend validates bans: at least one of address or hash must be present, and `/0` is
rejected **[ice §B Bans]**. It converts IPv4 to the `::ffff:` form with 96 + prefix bits.

**Config**

| Method and path | Auth | Request | Response |
|---|---|---|---|
| `GET /api/v1/servers/:sid/config` | [A] | | `{"running": bool, "keys": [ConfigRow], "other": [ConfigRow], "global": [{"key", "value"}]}` |
| `PUT /api/v1/servers/:sid/config/:key` | [A] | `{"value": "100"}` | `ConfigRow`. An empty or whitespace value is rejected with 422; use DELETE instead. A side effect for `registername`: the backend refreshes the mirror's root channel and emits `server` and `channel` events. |
| `DELETE /api/v1/servers/:sid/config/:key` | [A] | | `ConfigRow` (now default) |

```jsonc
// ConfigRow
{ "key": "users", "label": "Max users", "group": "access",
  "type": "int" | "bool" | "tribool" | "string" | "secret" | "regex" | "html" | "channel" | "port" | "path" | "raw",
  "min": 1, "max": null, "help": "Maximum concurrent users on this server.",
  "value": "150" | null,                 // per-server override; null = unset
  "default": "100",                      // getDefaultConf (port: ini port + sid - 1)
  "effective": "150",
  "source": "override" | "default",
  "apply": "live" | "new_connections" | "restart" | "lost_on_restart" | "broken" | "managed" | "read_only",
  "pending_restart": false,
  "notes": null | "Mumble 1.5.735 only reads the misspelled key mpluginessagelimit; the panel writes that key." }
```

The **catalog** lives in the backend: key, label, group, type, bounds, apply class and help
text. It is built from **[ice §D]**, with the apply classes taken from its LIVE, RESTART and Broken
lists. The frontend renders rows generically and contains no per-key logic, apart from the editor
types and the `managed` keys described in B.9.

**Certificate**

| Method and path | Auth | Request | Response |
|---|---|---|---|
| `GET /api/v1/servers/:sid/certificate` | [A] | | `{"source": "server"|"default", "subject": "CN=…", "issuer": "…", "not_before": …, "not_after": …, "sans": ["…"], "sha256": "…", "sha1": "…", "pending_restart": false}` |
| `PUT /api/v1/servers/:sid/certificate` | [A] | `{"cert_pem": "-----BEGIN CERTIFICATE-----…", "key_pem": "-----BEGIN … PRIVATE KEY-----…", "passphrase": ""}` | The same shape as GET. Calls updateCertificate, which applies live and needs a running server **[ice §B certificate]**. If the server is stopped, the backend falls back to setConf on `certificate`, `key` and `passphrase` and returns `pending_restart: false`, because it applies at start. |
| `DELETE /api/v1/servers/:sid/certificate` | [A] | | The same shape, with `pending_restart: true` if the server is running. |

**Log**

| Method and path | Auth | Request | Response |
|---|---|---|---|
| `GET /api/v1/servers/:sid/log?limit=200&q=&exclude=connect,auth&cursor=` | [A] | | `{"total": 48211, "entries": [LogEntry], "next": "opaque"|null, "scanned": 1950, "exhausted": false}` |
| `GET /api/v1/servers/:sid/log?after=<cursor_of_newest>` | [A] | | The same shape, returning only entries newer than the cursor, newest first. Used by Follow. |

```jsonc
// LogEntry
{ "ts": 1761053000, "text": "Moved alice:17(42) to Lobby",    // text with the "<s:n(u)> " prefix removed
  "raw": "<18:bob(17)> Moved alice:17(42) to Lobby",
  "actor": { "session": 18, "name": "bob", "userid": 17 } | null,
  "kind": "move" }
```

How the backend pages the log:
- `getLog(first, count)` is newest-first and its second argument is a **count** **[ice §B logs]**.
- The cursor encodes `(total_at_query, offset)`. If `getLogLen` has grown by d since then, the
  backend adds d to the offset so that pages do not shift.
- With filters, the backend scans in chunks of 500 until `limit` matches are found or 10,000
  entries have been scanned. It then returns `next` and sets `exhausted` if it reached the end.

**D.8.3 Log kinds.** Classification runs on `text` after the actor prefix is removed. Patterns
are from v1.5.735 Server.cpp and Messages.cpp.

| kind | Matches (prefix or regex) | Default hidden |
|---|---|---|
| `connect` | `New connection: `, `Connection closed: `, `Timeout`, `Disconnecting ghost` | yes |
| `auth` | `Authenticated`, `Strong certificate for ` | yes |
| `version` | `Client version ` | yes |
| `crypt` | `Requesting crypt-nonce resync`, `Requested crypt-nonce resync` | yes |
| `codec` | `CELT codec switch` | yes |
| `speak` | `Changed speak-state of ` | no |
| `move` | `Moved ` (user moves; channel moves are `channel`) | no |
| `listen` | `is now listening to`, `is no longer listening to` | no |
| `denied` | ` not allowed to ` | no |
| `ban` | `Kicked `, `Kickbanned `, `Ignoring connection: `, `Certificate hash is banned`, `New ban:`, `Removed ban:`, `Updated banlist`, `Rejected connection from ` | no |
| `channel` | `Added channel `, `Moved channel `, `Renamed channel `, `Removed channel ` | no |
| `acl` | `Updating ACL in channel `, `Updated ACL in channel `, group-listing lines | no |
| `registration` | `Unregistered user `, `Renamed user ` | no |
| `server` | `Server listening on`, `Stopped`, `Starting voice thread`, `Ending voice thread`, `Binding to address`, `Registering zeroconf`, `Unregistering zeroconf`, `Failed to `, `SSL Error` | no |
| `other` | anything else | no |

### D.9 SSE: `GET /api/v1/events?servers=1,2` [V]

One stream per tab, covering every in-scope server, or the subset given in `servers`. The events
are **named** so that `EventSource.addEventListener(name)` can dispatch them. Every `data` value is
JSON. User fields are filtered per role (D.2): the backend serializes each change twice, once as
the viewer variant and once as the admin variant, and each subscriber gets the variant for its role.

| event | data | Emitted when |
|---|---|---|
| `hello` | `{"protocol": 1, "role": "admin", "servers": [1,2,3], "daemon": {"ice_connected": true, "version": "1.5.735"}}` | First frame |
| `snapshot` | `Snapshot` (D.2) | After `hello`, once per server. Also again whenever the backend cannot guarantee continuity for that sid: the subscriber lagged the broadcast buffer, callbacks were re-registered after a start, or the mirror was rebuilt after an Ice reconnect. |
| `server` | `{"sid": 1, "server": ServerSummary}` | Start, stop, or create (MetaCallback started/stopped **[ice §C]**), boot or restart_pending changes, or a panel-originated change to registername, users or port. On a stop, the client clears that sid's channels and users. On a start, a `snapshot` follows once the callbacks are registered. |
| `server_removed` | `{"sid": 3}` | Delete |
| `channel` | `{"sid": 1, "rev": 4212, "channel": LiveChannel}` | channelCreated, channelStateChanged, or a panel addChannel or setChannelState (insert or replace by id) |
| `channel_removed` | `{"sid": 1, "rev": 4213, "id": 7}` | channelRemoved (once per channel in a recursive removal **[ice §B removeChannel]**) |
| `user` | `{"sid": 1, "rev": 4214, "user": LiveUser, "cause": "connected"|"state"}` | userConnected or userStateChanged, or a panel setState (insert or replace by session) |
| `user_removed` | `{"sid": 1, "rev": 4215, "session": 17}` | userDisconnected (including kicks, which cannot be told apart **[ice §C]**) |
| `invalidate` | `{"sid": 1, "resource": "bans"|"registrations"|"config"|"acl"|"certificate", "id": 3|null}` | **Only** after a change made through the panel. Changes from Mumble clients to ACLs, bans or registrations are not observable **[ice §C]**. This lets two tabs or devices stay in sync. |
| `daemon` | `{"ice_connected": false}` | Ice link up or down. While it is down, the client marks every sid `live: false`. On recovery, `snapshot` events follow. |
| (comment) | `: ka` | Every 15s |

**Rev rules** (store.js):
- `rev` is a u64 per sid that increases monotonically within one backend process.
- A `snapshot` replaces the sid's state and sets `rev`.
- An incremental event is applied only if `ev.rev > store.rev`, after which `store.rev = ev.rev`.
  A **gap** (`ev.rev > store.rev + 1`) is not an error, because the backend already sends a
  snapshot when the subscriber lags. The client applies the event anyway.
- A mutation response with `{rev, user|channel}` is applied by the same rule, so the UI updates
  even before the echo arrives. The later duplicate callback does not bump `rev` if the state is
  unchanged, which is a backend responsibility: compare before bumping.
- There is no Last-Event-ID replay. A reconnect always gets fresh snapshots, because the payloads
  are small.

**Reconnect** (events.js):
- On `error`, close the EventSource and retry with backoff.
- On `visibilitychange`→visible, reconnect immediately if the state is not `open`. Phones kill
  background connections.
- A watchdog treats 45 seconds without any frame, including `: ka`, as dead.
- After 3 consecutive failures, fetch `GET /api/v1/me` to tell a 401 (redirect to login) apart
  from the network being down.

### D.10 Legacy endpoints (frozen shapes)

| Method and path | Auth | Contract |
|---|---|---|
| `GET /servers` | [V] | `{"servers": [int]}`. Running, in-scope sids, sorted. The difference from today is that the list now tracks start, stop and create live instead of being fixed at process start. |
| `GET /:sid` | [V] | `{"name", "root": ChannelNode}` exactly as in section 0. Users carry only the 10 legacy fields with the legacy names `selfMute`/`selfDeaf`. `onlinesecs` becomes `now - connected_at`, which is fresher and keeps the same meaning. ETag and 304 are unchanged, and the ETag still excludes `onlinesecs`. 404 `{"error": "Server N not found"}` for stopped, unknown or out-of-scope sids. |
| `GET /listen/:sid` | [V] | Unnamed `message` events, each a full `{"name", "root"}` tree. The first is sent on connect and then one per mirror change. If the server stops, the stream sends a tree with an empty root (`{"id": 0, "name": "Root", "channels": [], "users": []}`) and stays open. It resumes sending trees after a restart. |
| `GET /`, `GET /web` | cookie | See A.4. |

Legacy endpoints accept all three credential types (D.1), so existing dashboards using Authentik
client_credentials JWTs keep working.

---

## E. Stack recommendation

### E.1 Options

| | (1) Vanilla JS, no build (today) | (2) Small framework, vendored single file, no build | (3) Bundled SPA (Vite/TS), node at image build |
|---|---|---|---|
| Embedding | trivial | trivial | trivial (embed `dist/`) |
| Docker build | unchanged | unchanged | adds a node stage (deps, lockfile, a few minutes, supply-chain surface) |
| Dev loop | edit, reload | edit, reload | dev server with proxy to the backend |
| Incremental live tree | hand-written keyed DOM patching. The current viewer does `innerHTML = ''` on every update. | Preact keyed diff for free | same as (2) |
| ACL editor (local doc, dirty tracking, nested forms, reorder) | the largest bug surface. Every agent invents its own state-to-DOM sync. | components and hooks, declarative | same, plus types |
| Config editor (about 45 generic rows with their own state) | moderate | easy | easy |
| Type safety | none | JSDoc `@typedef`, with optional `tsc --checkJs` outside the build | TypeScript |
| Parallel agent work | poor: no shared component model | good: ES modules plus a component contract (C) | good |
| Dependency footprint | 0 | 1 file of about 15 KB, pinned and checked in | node_modules |

### E.2 Recommendation: option (2), Preact with htm, using the vendored standalone ESM build

Vendor htm's Preact standalone ESM build, `htm@3.1.1/preact/standalone.module.js`, as `static/vendor/preact-htm.mjs`. Check the exact filename in the package and the version of Preact it bundles at vendoring time. It contains
Preact, the hooks and htm in a single file with **no bare-specifier imports**. Record the
version, the bundled Preact version and the SHA-256 in `static/vendor/README`, along with the MIT
licences.

Reasons this fits the scope:
- The two hardest screens are both state-heavy forms over a fetched document: the ACL editor
  (B.5) and the config editor (B.9). Declarative components with hooks are the right tool for
  that, and hand-written DOM patching is the wrong one.
- The live tree needs keyed reconciliation so that collapse state, open sheets, focus and scroll
  survive a flood of `user` events. Preact gives that for free.
- No build step means the Dockerfile and the `CVP_STATIC_DIR` dev loop stay as they are.
  Implementation agents can test a change by reloading the page, and the binary embeds the same
  files.
- htm tagged templates read almost like JSX, so agents write them fluently, and there is no
  compile step to drift.

**Rejected alternatives**
- **Option (1)** was rejected because the incremental tree and the ACL editor would each need a
  bespoke rendering layer, and five parallel agents would produce five of them.
- **Alpine** was rejected because recursive tree components and the ACL editor's nested arrays are
  awkward in attribute directives, and the standard build needs `unsafe-eval`, which would break
  the strict CSP (E.4).
- **Lit** is viable but was rejected because shadow DOM complicates global theme stylesheets and
  the sandboxed-iframe preview pattern, and its reactivity model is less natural for the
  store-driven tree.
- **Option (3)** was rejected because it adds a second toolchain to the Docker build for a modest
  gain (TypeScript) on about 15 screens. **Reconsider (3)** if the panel grows past roughly 25
  screens, if a component library is wanted, or if JSDoc typing proves too weak in review.

### E.3 Code conventions
- Write plain ES modules. Every import is a relative path such as
  `import { html, useState } from '../vendor/preact-htm.mjs'`. There is no import map, because an
  inline import map would need a CSP hash.
- Use one component per file. A page lives in `js/pages/<name>.js`, exports `default function Page(props)`, and is
  registered in `js/routes.js`. Page modules are loaded lazily with `import()`.
- Do not use global mutable state outside `store.js` and `prefs.js`.
- All API shapes come from `js/lib/types.js`. Add `// @ts-check` to new files. Optionally, a CI
  job can run `tsc --noEmit --allowJs --checkJs` against them, but this is not part of the image
  build.

### E.4 Embedding, caching, CSP
- The backend embeds `static/` with `rust-embed`, excluding `static/js/mock/**` and `static/dev/**`
  in release builds. `build.rs` computes `BUILD_ID`, a short hash over every embedded file. When
  `CVP_STATIC_DIR` is set, the backend serves from disk instead, for development.
- `index.html` is served with `Cache-Control: no-cache`, and the backend substitutes the literal
  `{{BUILD}}` in it, for example
  `<script type="module" src="/assets/{{BUILD}}/js/main.js">`. Everything under
  `/assets/<BUILD_ID>/` is served `immutable, max-age=31536000`. Relative module imports inherit
  the prefix, so every asset is versioned automatically. A request for an unknown build id returns
  404, which triggers a hard reload through `main.js`'s error handler.
- `/icons/*`, `/favicon.ico` and `/web` are unchanged for the legacy viewer.
- **CSP** for the app shell: `default-src 'self'; script-src 'self'; style-src 'self';
  img-src 'self' data: blob:; frame-src 'self'; connect-src 'self'; base-uri 'none';
  frame-ancestors 'none'; form-action 'self'`. There are no inline scripts. The theme bootstrap
  is the tiny external `theme-init.js`, loaded synchronously in `<head>` to avoid a flash of the
  wrong theme. HtmlPreview iframes carry their own stricter meta CSP inside their srcdoc.
- `manifest.webmanifest` and an icon make "Add to Home Screen" open full-screen on the phone.
  There is **no service worker**, because offline is meaningless here and the cache invalidation
  risk is real.

### E.5 Theming carry-over
- Port the viewer's tokens verbatim into `static/css/theme.css` under
  `:root, [data-theme="light"]`, `[data-theme="dark"]` and `[data-theme="monochrome"]`. The tokens
  are `--bg-color`, `--container-bg`, `--text-color`, `--header-color`, `--controls-bg`,
  `--server-border`, `--server-name-color`, `--channel-name-color`, `--muted-color`,
  `--loading-color`, `--error-bg`, `--error-color`, `--empty-color`, `--timestamp-color`,
  `--input-border` and `--box-shadow`, with the same values. Add the following per theme:
  `--accent` (= `--slider-active`), `--accent-contrast`, `--danger`, `--danger-bg`, `--warn`,
  `--warn-bg`, `--ok`, `--surface-2` (= `--controls-bg`), `--focus-ring`, `--backdrop`, `--radius`
  (4px, as today), `--row-height` (44px) and `--font` (the system UI stack; Arial as today is
  acceptable).
- **Monochrome** must not encode meaning by colour alone. Every badge has a glyph or text, danger
  buttons get a heavy border and an uppercase label, there are no shadows, and transitions are
  disabled (`*{transition:none}`) because e-ink redraws on every animation frame. Icons get
  `filter: grayscale(1) contrast(1.4)`.
- **Selection**: `?theme=` (per load) wins, then localStorage `mpa.theme`, then
  `prefers-color-scheme`. `theme-init.js` sets `data-theme` on `<html>` before first paint. "Auto"
  listens to `matchMedia` changes.
- **Rendering carry-over**: server cards keep the bordered-box look. Channel names stay bold in
  `--channel-name-color`. User rows keep the `• name` with 16px icons after the name. The "No
  active users on this server" text and the "Updated: <time>" footer stay on Home cards. The
  existing four icons keep their paths under `/icons/` and are copied to
  `/assets/<BUILD>/icons/` alongside the new ones from `mumble/themes/Default` (section 0).

---

## F. Work breakdown

Frontend tasks only. Each lists its inputs, what it owns, and a done-check. Every task works
against the **mock backend** (`?mock=1`, built in F0a), so frontend work does not block on backend
progress. It also integrates against the real backend and `mumble-channel-push/test/docker-compose.yml`
(murmur v1.5.735) once the listed endpoints exist. Each task's brief should include this document,
the files it owns, and the instruction: "do not edit files owned by other tasks; request changes
to shared components through the coordinator".

**Wave 0. Foundation (two agents in parallel; everything else depends on these)**

| Task | Owns | Inputs | Done when |
|---|---|---|---|
| **F0a Infra** | `index.html`, `theme-init.js`, `js/main.js`, `js/routes.js`, `js/lib/{api,events,store,router,prefs,format,perms,types}.js`, `js/mock/**`, `vendor/preact-htm.mjs` + README | D.1, D.2, D.9, C (lib table), E.2–E.4 | The mock serves fixtures for every D endpoint, including 2 servers (one stopped), about 30 users, about 15 nested channels, 200 log lines, 5 bans, a 3-rule ACL with groups, and the config catalog. Its scripted emitter produces connects, disconnects, moves and mutes every few seconds, plus a stream drop every 60s. The store passes a self-test page `dev/store-test.html` covering snapshot, ordered events, a stale rev and a reconnect. The router handles every A.1 route with a placeholder page. |
| **F0b Design system** | `css/{theme,base,components}.css`, `js/components/{AppShell,ServerNav,Sheet,ConfirmDialog,Toast,Field*,Button,Badge,Chip,Menu,EmptyState,ErrorState,Skeleton,StreamStatus,Duration,PasswordField,HtmlPreview,MessageComposer,DirtyBar}.js`, `icons/` (copy from `mumble/themes/Default`) | E.5, C.1, C.2, C.7, C.14–C.22, C.24 | `dev/components.html` shows every component in all 3 themes at 375px and 1280px. Sheet passes the back-button and focus-trap checks. HtmlPreview is verified not to execute `<script>` and not to load remote images. |

F0a and F0b share only the `html` import and the C prop contracts, so they can proceed
independently. F0b's AppShell takes the stream state as a prop, with no dependency on events.js.

**Wave 1. Usable early: the viewer replacement (two agents)**

| Task | Owns | Inputs | Done when |
|---|---|---|---|
| **F1 Tree + Home** | `components/{ChannelTree,ChannelRow,UserRow,StatusIcons}.js`, `pages/home.js`, viewer-mode `UserSheet` | F0a store, F0b. API: `GET /servers`, `/events`, `/me`. A.4 legacy params. B.1 (viewer parts). | On the phone, `/` shows the live occupied tree with no taps, matching the viewer's look in 3 themes. `?servers=&theme=&minimal=` work. Reconnect dimming works. 300 users across 5 servers render with no jank on a mid-range phone, measured as event apply plus render under 16ms. |
| **F2 Settings + login** | `pages/{settings,keys,login}.js` | F0. API D.3. B.13. | Theme persists. API key create shows the secret once, and revoke works. Sessions list and revoke work. |

**Milestone M1**: deploy with `/` showing the new Home, viewer parity reached, and `/web` still on
the legacy file. Ask the operator to use it for a day before Wave 2 lands. This is the cheapest
place to catch layout problems on the real phone.

**Wave 2. Daily admin (four agents in parallel)**

| Task | Owns | Inputs | Done when |
|---|---|---|---|
| **F3 Live page + user actions** | `pages/live.js`, `pages/session.js`, admin `UserSheet`, `ChannelSheet` (menu only; it links to the F6 pages), `ChannelPicker`, `SessionPicker`, desktop inspector and drag-to-move | F1, **F4's BanForm** (stub it with a disabled "Ban…" until F4 merges). API D.5, `PUT /config/defaultchannel`, `POST /channels` (Add sub-channel sheet). B.2, B.3. | Every UserSheet action works against the test murmur with a real client connected. The undo toasts work. A disconnect while a sheet is open is handled. |
| **F4 Bans** | `pages/bans.js`, `components/BanForm.js` | F0. API D.8 bans and the D.5 ban-from-session contract (the BanForm `fromSession` mode). B.8. | CRUD with etag conflict handling. IPv4 and IPv6 CIDR round-trip. The `/0` block and the non-byte-aligned warning work. Expired bans are filtered. |
| **F5 Overview actions + server lifecycle** | Admin parts of `pages/home.js` (⋮ menu, stopped group, restart badge; coordinate with F1 by adding a `ServerCardMenu` component rather than editing F1's card internals), `pages/new-server.js`, the delete-server flow in ServerNav's More menu | F1, F0b ConfirmDialog. API D.4. B.1, B.12. | Start, stop (with message and boot), restart, create (password shown once) and delete (typed-id confirmation) all work against the test murmur, and Home reflects each change live via `server` events. |
| **F6 Registrations + channel detail** | `pages/{users,user-detail,user-new,channel}.js`, `components/RegisteredUserPicker.js` | F0, F3's ChannelPicker (stub with a plain select until F3 merges). API D.6 (channels, links, password), D.7. B.4, B.6, B.7. | Client-side search over 1,000 or more fixtures is instant. The avatar displays, including the legacy-format fixture. Channel rename, move, links, password and delete work, with correct counts in the delete dialog. |

**Wave 3. Occasional admin (three agents in parallel)**

| Task | Owns | Inputs | Done when |
|---|---|---|---|
| **F7 Config + certificate** | `pages/{config,certificate}.js`, `components/ConfigKeyRow.js` | F0, F3 ChannelPicker. API D.8 config and certificate. B.9, B.10. | Every catalog type renders and saves. Reset to default works. The pending-restart banner works. Secrets are masked. A certificate uploaded as one combined PEM is split correctly. |
| **F8 Log viewer** | `pages/log.js` | F0, F3 UserSheet (for actor taps). API D.8 log. B.11. | Filter chips persist. Paging a filtered search shows scanned/total. Follow pauses when hidden or scrolled. Actor chips route correctly. |
| **F9 ACL and groups editor** | `pages/acl.js`, `components/{PermissionMaskEditor,AclRuleRow,AclRuleEditor,GroupEditor}.js` | F0, F6 RegisteredUserPicker, F3 SessionPicker and ChannelPicker, F0b DirtyBar. API D.6 ACL and permissions. B.5. | Round-trip tests against the test murmur: create a rule, reorder, set Listen (0x800), override an inherited group, exclude a member, and save. Re-reading gives an identical document. A Mumble client edit made between load and save produces the 412 dialog. Bits that are both allowed and denied, and unknown bits, are preserved. The editor is usable at 375px. |

**Wave 4. Hardening (one agent, plus a fresh-context reviewer)**

| Task | Inputs | Done when |
|---|---|---|
| **F10 Phone QA + accessibility pass** | All pages | Every page is checked at 375×812 and 1280×800 in all 3 themes, using the Chrome automation tooling. Every interactive control has an accessible name. Focus order inside sheets is correct. There is no horizontal scroll. Monochrome has no colour-only meaning. Results go into a findings list rather than silent fixes in other tasks' files. |
| **F11 Review** | This spec plus the code | A fresh-context sub-agent reviews three areas: (a) rev and reconnect correctness in store.js and events.js, (b) the ACL editor's save path (strips inherited entries, preserves unknown bits), and (c) HtmlPreview and CSP escaping. |

The **critical path** is F0a/F0b, then F1, then M1. Waves 2 and 3 can overlap once F3's
ChannelPicker exists, because it is the most widely shared component outside F0. Consider asking
the F3 agent to land ChannelPicker first.

**Backend dependencies, to coordinate with the backend breakdown.** M1 needs the following:
- `/api/v1/me`, `/api/v1/servers` and `/api/v1/events`, with snapshot, server, channel, user and
  daemon events.
- Server-side sessions.
- The legacy endpoints kept.
- MetaCallback handling, so that `server` events fire and callbacks are re-registered on start
  **[ice §C]**.

Wave 2 additionally needs D.4, D.5, D.6 (excluding ACL), D.7 and D.8 bans. Wave 3 needs D.8
config, certificate and log, and D.6 ACL and permissions.

---

## G. Open questions for the operator

Only questions whose answers change the design are listed.

1. **Unauthenticated public viewer?** Today every route, including the viewer, requires an
   Authentik login. The brief describes the viewer role as "like today's public viewer".
   - If a **no-login** read-only Home is wanted, A.3 gains an `anonymous` principal (viewer,
     optionally limited to a configured server set), and the `browser_auth` redirect becomes
     conditional.
   - Otherwise, "viewer" means "logged in, but not in the admin group".

   Which is it?
2. **Role mapping from Authentik.** The proposal is that `CVP_ADMIN_GROUP` grants admin and that
   any other permitted principal (`CVP_REQUIRED_GROUP`, if set) is a viewer. If `CVP_ADMIN_GROUP`
   is unset, nobody is admin, which is fail-closed. Is a separate viewer population needed at all,
   or are you the only user? If you are the only user, the viewer role matters only for API keys
   and kiosks, and B.1 can drop the viewer-mode sheet variants.
3. **Kiosk and e-ink displays.** Does an unattended display use the viewer today? If so, how does
   it stay logged in, given that the JWT cookie expires? If such displays exist, the proposal is a
   **kiosk link**:
   - `GET /auth/kiosk?key=<read API key>` exchanges a read-level key for a long-lived session
     cookie scoped to that key's servers, then redirects to `/?minimal=true&...`.
   - The key appears in the URL only once.
   - The link is built in Settings (B.13).

   Without kiosks, this whole flow is dropped.
4. **May `/` change?** The proposal is that `/` becomes the new Home, honouring the legacy query
   parameters, and that `/web` keeps serving the legacy `server_viewer.html` byte-for-byte (A.4).
   The alternative is for `/` to stay legacy, with the app at `/app`. That alternative would
   change every route in A.1 and the default bookmark. Also: should `/web` be kept indefinitely,
   or retired once Home has viewer parity (after M1)?
5. **Audit log of panel actions.** PMA logged admin actions **[pma §B8]**. The proposal omits
   this, given a single operator. If you want "who kicked or banned whom, from which session or
   API key", that adds one backend-persisted table and a read-only "Panel activity" tab next to
   Log. Do you want it? It matters more once API keys with admin level exist.
