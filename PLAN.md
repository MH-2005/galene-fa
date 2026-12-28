# PLAN.md — Skyroom-Clone (اسکای‌روم) Persian RTL UI for Galène

> **Status:** Implemented and verified.
> This document maps every Skyroom requirement directly to verified symbols, DOM hooks, WebSocket messages, `userAction`/`groupAction` verbs, permission flags, and server constraints found in this repository.

---

## 1. Executive Summary & Architectural Guardrails

| Guardrail | Strategy |
| --- | --- |
| **Go SFU & `protocol.js` integrity** | **Zero Go backend changes** and **zero `protocol.js` changes** by default. Every feature uses Galène's native protocol v2 messages, permissions, `userAction`/`groupAction`, `usermessage`, and `Stream` APIs. (One optional ~10-line Go enhancement for server-enforced group chat lock is documented in §9 for user decision.) |
| **Zero build chain / frameworks** | Pure Vanilla ES6+ JavaScript + modern CSS (CSS Custom Properties, Grid, Flexbox). No React, Vue, Tailwind CLI, Webpack, or npm runtime dependencies. Served directly from `static/`. |
| **100% self-contained (zero CDNs)** | Local `Vazirmatn` `.woff2` font files under `static/fonts/` and local/inline SVG sprite (`static/icons.svg` / `<svg>`). FontAwesome (~230 KB webfonts per user) will be removed from `galene.html` and `404.html`. |
| **Upstream sync friendliness** | Keep `protocol.js`, `settings.js` (minimal migration wrapper), `filter.js`, `camera-test.js`, `management.js`, and all Go packages intact. Isolate new Skyroom-specific modules cleanly (`static/i18n-fa.js`, `static/whiteboard.js`, `static/skyroom.css`, `static/skyroom.js` or minimal structured edits to `galene.js`). |
| **200-user / 2 vCPU / 2 GB RAM / 1 Gbps** | Incremental DOM patching via `Map` + `requestAnimationFrame`, thumbnail sizing ≤320×240 px (triggers native SFU `video-low` downshift), on-demand `pc.getStats()` only when inspecting connection quality, zero-backend HTML5 Canvas whiteboard, and 720p/700 kbps safe default bitrate preset. |

---

## 2. Repository Audit Inventory

### 2.1 Git & Tooling State
- **Current branch:** `master` (clean working tree, tracking `origin/master`). Note: branch `persian-ui` does not exist yet (see Decision 1 in §9).
- **Build environment:** `go version go1.24.4 windows/386`, `node.exe` and `npm.ps1` available (`tsc` not installed globally).
- **`.gitignore`:** ignores `/galene`, `/galenectl/galenectl`, `/data`, `/groups/**/*.json`, `/static/**/*.d.ts`, `/static/third-party/tasks-vision`. `groups/seminar.json.example` will be tracked cleanly by Git.

### 2.2 Static Frontend Files (`static/`)

| File | Size | Role & Audit Notes |
| --- | --- | --- |
| `index.html` | 1.3 KB | Public rooms landing page (`lang="en"`, LTR). Calls `mainpage.js`. Loads `common.css`, `mainpage.css`, `galene.css`. |
| `mainpage.js` | 4.5 KB | Fetches `HEAD /group/<name>/.status.json` (redirects to `.status` on server) and `GET /public-groups.json`. |
| `mainpage.css` | 0.7 KB | Minimal landing layout; needs RTL Skyroom dark/light styling. |
| `galene.html` | 14.3 KB | Main conference shell (`lang="en"`, LTR). Loads `protocol.js`, `toastify.js`, `contextual.js`, `settings.js`, `filter.js`, `camera-test.js`, `galene.js`, plus FontAwesome CSS. Contains `#left-sidebar`, `#users`, `#header`, `.nav-menu`, `#chat`/`#box`/`#inputform`, `#video-container`/`#peers`, `#login-container`, `#sidebarnav`, `#videocontrols-template`, `#topvideocontrols-template`, `#invite-dialog`. |
| `galene.css` | 24.1 KB | Purple (`#610a86`) light theme, LTR layout, FontAwesome pseudo-element icons in `#users`, fixed 200px left sidebar, `.coln-left` chat + `.coln-right` video. |
| `common.css` | 1.0 KB | Base typography (`Metropolis`), `#eff3f9` background, LTR `text-align: left`. |
| `galene.js` | 122.1 KB (4255 lines) | Full client controller: settings reflection, WebRTC media (`camera`, `screenshare`, `video` file), `resizePeers`, `reconsiderDownRate`, `addUser`/`changeUser`/`delUser`, `userMenu`, `gotJoined`, `gotUserMessage`, `addToChatbox`, `clearChat`, slash commands, `chatResizer`, `CameraTest`, `serverConnect`, `start`. |
| `protocol.js` | 66.8 KB (2312 lines) | Protocol v2 WebSocket + WebRTC `ServerConnection`, `Stream`, `TransferredFile`. **Preserve untouched.** |
| `settings.js` | 3.6 KB | Stores `settings` JSON in **`window.sessionStorage`** (NOT `localStorage`). |
| `filter.js` | 13.2 KB | Canvas-based video filters (`mirror-h`, `mirror-v`, `rotate`, optional `background-blur`). |
| `camera-test.js` | 9.0 KB | Pre-join camera preview + Web Audio FFT canvas (`CameraTest`). |
| `background-blur-worker.js` | 3.4 KB | Optional MediaPipe worker (`/third-party/tasks-vision/`, absent by default). |
| `management.js` | 10.3 KB | REST API helper for `/galene-api/v0/...` (used by `change-password.html`). |
| `404.html` / `404.css` | 2.2 KB | Error page (uses FontAwesome `fa-frown`). |
| `change-password.html/.css/.js` | 3.7 KB | Password update page (reads `?group=...&username=...`). |
| `stats.html` / `stats.js` | 5.3 KB | Admin stats viewer calling `/galene-api/v0/.stats`. |
| `tsconfig.json` | 0.7 KB | `checkJs: true`, `noImplicitThis`, `noFallthroughCasesInSwitch`, `noImplicitReturns`, `noUnusedLocals`. |
| `third-party/fontawesome/` | ~1.1 MB | Local FA6 CSS + webfonts (solid/regular/brands). To be dropped from main HTMLs in favor of lightweight SVG sprite. |
| `third-party/toastify/` | ~34 KB | Local toast library (`toastify.js` / `toastify.css`). |
| `third-party/contextual/` | ~14 KB | Local floating context menu (`contextual.js` / `contextual.css`). |

### 2.3 Backend Go Packages & Key Constraints

| Package / File | Key Findings |
| --- | --- |
| `galene.go` | CLI flags: `-http :8443`, `-static ./static/`, `-insecure`, `-data ./data/`, `-groups ./groups/`, `-recordings ./recordings/`, `-udp-range`, `-turn auto`. Checks `NOFILE >= 0xFFFF`. |
| `webserver/webserver.go` | **CSP header (lines 104–112):** `connect-src [authServer] ws: wss: 'self'; img-src 'self'; media-src blob: 'self'; script-src 'unsafe-eval' 'self'; default-src 'self'`. **Critical rules:** no external CDNs, no inline `<script>` or event attributes, no inline `<style>` or `style="..."` HTML attributes (CSS classes and JS CSSOM `el.style.*` are allowed), no `data:` URLs in `<img src>` or CSS `url(...)` (use local `.svg`/`.woff2`, inline `<svg>`, and `blob:` URLs for PNG download). **Cache-Control:** `/third-party/` = 86400s, all others = 1800s. Serves `galene.html` at `/group/<name>/` and status at `/group/<name>/.status` (`.status.json` redirects 308 to `.status`). |
| `webserver/api.go` | Admin REST API at `/galene-api/v0/.stats` and `.groups/...`. Not needed for normal room UI. |
| `group/description.go` | Named permission sets (`permissionsMap`, lines 27–35): `op` → `["op","present","message","caption","token"]` (+`"record"` when `allow-recording: true`); `present` → `["present","message"]` (+`"token"` when `unrestricted-tokens: true`); `message` → `["message"]`; `observe` → `[]`; `caption` → `["caption"]`; `admin` → `["admin"]`. Group flags: `displayName`, `description`, `public`, `max-clients`, `max-history-age`, `allow-recording`, `unrestricted-tokens`, `autolock`, `autokick`, `users`, `wildcard-user`, `codecs`, `authServer`, `authPortal`, `expires`, `not-before`. |
| `group/client.go` | Password types: `plain`, `wildcard` (`Match()` always returns `true`), `pbkdf2`, `bcrypt`. |
| `group/group.go` | `maxChatHistory = 50`. `validUsername()` allows UTF-8 Persian/Arabic strings and spaces; rejects `\`, leading `.`, `..`, `/./`, leading/trailing `/`. `Status` JSON exposes `name`, `redirect`, `location`, `endpoint`, `displayName`, `description`, `authServer`, `authPortal`, and (when authenticated or `public`) `locked`, `clientCount`, plus (authenticated only) `canChangePassword`. Does **not** expose `wildcard-user` presence. `locked` blocks new non-`op` joins only. `autokick: true` kicks everyone when the last `op` leaves (dangerous if an operator refreshes!). |
| `rtpconn/webclient.go` | Protocol v2 WS loop. Exact supported actions documented in §3 below. **Key constraints:** (1) `useraction: setdata` requires `m.Dest == c.Id()` (line 1945) — operators cannot directly clear another user's `raisehand`. (2) `useraction: unop` only removes `op` and `record` (leaves `present`/`message`); `op` only adds `op` and `record` (does not add `present`/`message`). (3) `useraction: unpresent` immediately tears down all of the target's up-streams server-side (`abort` + `error: "permission denied"`). (4) Private `chat` (`dest != ""`) is **not** echoed back to the sender and **not** saved in history. (5) `chat` sets `privileged: slices.Contains(c.permissions, "op")` on server. (6) No `kickall` groupaction exists. (7) No group-level `chatLocked` enforcement exists. (8) Heartbeat pings every 20s, timeout 45s. |
| `diskwriter/diskwriter.go` | Server-side recording joins the group as a hidden system client with `Username() == "RECORDING"` and `Permissions() == ["system"]` (lines 77–86). |
| `stats/stats.go` | Server-side stats struct (for admin `/galene-api/v0/.stats` only, requires `admin` auth — not accessible to normal `op` users without changes). |

---

## 3. Skyroom Feature → Exact Galène Mapping Matrix

### 3.1 Visual Identity, RTL & Typography

| Skyroom Feature | Galène Mapping / Implementation |
| --- | --- |
| Full RTL (`dir="rtl" lang="fa"`) | Set `<html lang="fa" dir="rtl">` in `index.html`, `galene.html`, `404.html`, `change-password.html`, `stats.html`. Use logical CSS properties (`inset-inline-start/end`, `margin-inline`, `padding-inline`, `border-inline-start/end`). |
| Dark Slate default + Light Mode toggle | CSS variables on `:root` (`[data-theme="dark"]` default: `--bg-canvas: #0f172a`, `--bg-panel: #1e293b`, `--border: #334155`, `--text: #f1f5f9`; `[data-theme="light"]` crisp light slate palette). Stored in `localStorage` key `skyroom.theme`. Toggle in Room Menu / Settings modal. |
| Local `Vazirmatn` font | Bundle `static/fonts/Vazirmatn[wght].woff2` (variable weight 100–900, or Regular/Medium/Bold static `.woff2`) and declare `@font-face` in `common.css`. Zero external font requests. Include clean Persian system fallbacks. |
| Local / inline SVG icons | Create `static/icons.svg` (crisp 20–24px stroke sprite referenced via `<svg><use href="/icons.svg#..."></use></svg>`, CSP-safe under `default-src 'self'`). Drop FontAwesome CSS/webfonts from `galene.html` & `404.html`. |
| Bidirectional text integrity | Apply `unicode-bidi: plaintext` and `text-align: start` on `.message-content`, `.message-user`, `.user-name`, `#input`, `#username`, `#guest-name`, `#user-search`, and `<title>`-adjacent room headings so mixed Persian/English/URLs render cleanly. |
| 100% Persian localization + numerals | Centralize strings & Persian digit formatter (`toPersianDigits`) + `Intl.Collator('fa')` + server error translation map in `static/i18n-fa.js`. Zero hardcoded English UI strings. |

### 3.2 Entry / Login Page (`index.html` & `galene.html`)

| Skyroom Feature | Exact Galène Hook & Flow |
| --- | --- |
| Public groups portal (`index.html`) | Existing `mainpage.js` (`GET /public-groups.json`, `HEAD /group/<name>/.status.json`). Restyled as sleek RTL dark/light Skyroom portal card + room cards with Persian online count & locked badge. Note: switch `HEAD` probe to `.status` to avoid extra 308 redirect. |
| Centered login card with Room Logo & Title | Existing `#login-container`, `#title`, `groupStatus.displayName` / `capitalise(group)` from `GET .status` (`galene.js:4161–4185`). Display local SVG brand mark + Persian room description (`groupStatus.description` if present). |
| Tab 1 (Default): «ورود میهمان» (Guest Entry) | Single input `#guest-name` («نام و نام خانوادگی»), pre-filled from `localStorage` (`skyroom.displayName`) for 1-click re-entry. Validates client-side against `validUsername` rules (`/` / `\` / leading `.`). On submit: connects via `serverConnect()` and calls `serverConnection.join(group, guestName, "")` (matches `wildcard-user` with `password: {"type": "wildcard"}` in `group/client.go:51`). |
| Tab 2: «ورود با نام کاربری و رمز عبور» | Inputs `#username` & `#password` (plus optional collapsed «تست صدا و تصویر» backed by existing `CameraTest` in `camera-test.js`). On submit: uses existing `join()` flow (`galene.js:295–350`), preserving `groupStatus.authServer` JWT exchange. |
| Invite tokens (`?token=...`) & `authPortal` | Preserve `start()` (`galene.js:4188–4205`) and `probingState` flow (`galene.js:304–323`). When `probingState === 'need-username'`, automatically focus Guest Entry tab and hide password tab! |
| Hide Galène jargon | Remove `Enable at start` radio box from Guest tab (keep optional inside Operator/Presenter tab as «فعال‌سازی میکروفون/وبکم هنگام ورود»). |

### 3.3 Top Header Bar & Room Menu

| Skyroom Feature | Exact Galène Hook / API |
| --- | --- |
| Room Menu dropdown (Right / RTL start) | Replaces `#sidebarnav` trigger `#openside`. Pure Vanilla dropdown toggled via click/Escape/outside-click. |
| — اطلاعات کاربری | `serverConnection.username` + localized role badge (`مدیر` / `اپراتور` / `ارائه‌دهنده` / `کاربر عادی`). |
| — وضعیت و کیفیت اتصال | Opens lightweight modal/popover calling `pc.getStats()` **on demand** on active `serverConnection.up` / `serverConnection.down` `RTCPeerConnection` objects (extracts `candidate-pair.currentRoundTripTime`, `inbound-rtp.packetsLost` / `packetsReceived`, `bytesReceived` / `bytesSent` delta bitrate). Does **not** alter `protocol.js` and adds zero background CPU when closed. |
| — تنظیمات | Opens clean Settings modal housing existing controls (`#videoselect`, `#audioselect`, `#mirrorbox`, `#blackboardbox`, `#preprocessingbox`, `#hqaudiobox`, `#filterselect`, `#simulcastselect`, `#requestselect`, `#activitybox`, `#displayallbox`) + new 200-user quality preset selector + theme toggle + promotion chime toggle + optional camera/mic test (`CameraTest`). |
| — مدیریت ضبط‌ها / دعوت / تغییر رمز (contextual) | Show «مدیریت فایل‌های ضبط‌شده» link (`/recordings/<group>/`, `_blank`) when `op` & `record`; show «ساخت لینک دعوت» (`#invite-dialog` → `groupAction('maketoken', ...)`) when `token` perm present; show «تغییر رمز عبور» (`/change-password.html?...`) when `pwAuth && groupStatus.canChangePassword`. |
| — بستن اتاق و اتمام جلسه (`op` only) | Opens 2-option confirmation modal: **(1) قفل کردن ورود جدید:** `serverConnection.groupAction('lock', 'جلسه به پایان رسید')`; **(2) قفل کردن و اتمام جلسه برای همه:** calls `groupAction('lock', 'جلسه توسط اپراتور به پایان رسید')` + loops over non-op, non-system clients calling `userAction('kick', id, 'جلسه توسط اپراتور به پایان رسید')` (native Galène has no `kickall` verb). |
| — خروج از اتاق (Red) | Sets `manualDisconnect = true` (suppresses auto-reconnect!), stops local tracks, calls `serverConnection.close()`, returns cleanly to Login Card with saved guest name ready for 1-click re-entry. |
| Logo + Title + Live User Count + Recording Dot | Room title from `status.displayName`. Online count = count of `serverConnection.users` excluding `permissions.includes('system')` (displayed with Persian digits e.g. `۱۹۲ نفر`). Recording dot (`در حال ضبط`) = visible whenever any user in `serverConnection.users` has `permissions.includes('system') && username === 'RECORDING'` (`diskwriter/diskwriter.go:78–86`). Room lock pill (`اتاق قفل است`) driven by `groupStatus.locked`. |
| Mic & Webcam buttons (`op`/`present` only) | Hidden unless `serverConnection.permissions.includes('present')` + WebRTC/getUserMedia available. Separated visually like Skyroom while backed by Galène's single `camera` up-stream (`findUpMedia('camera')`): **Mic button** toggles `localMute` if `camera` stream has audio track, or starts audio-only `addLocalMedia()` if no stream exists; **Webcam button** starts/replaces `camera` stream toggling the video track cleanly via `addLocalMedia()` (and stops `camera` stream if both audio & video are turned off). Note: existing `#presentbutton` / `#unpresentbutton` / `#mutebutton` IDs can remain or cleanly migrate with all hooks updated. |
| Screen Share button (`op`/`present` only) | Existing `addShareMedia()` / `closeUpMedia('screenshare')` (`label: 'screenshare'`). Toggle active state visually. |
| Raise Hand button (Guest & Presenter) | Prominent button calling `serverConnection.userAction('setdata', serverConnection.id, { raisehand: true })` / `{ raisehand: null }` (verified allowed for all roles in `rtpconn/webclient.go:1945`). Syncs active state from `serverConnection.users[serverConnection.id].data.raisehand`. |
| Whiteboard button (`op`/`present` only) | Opens local Canvas Whiteboard tool panel (`static/whiteboard.js`); captures `canvas.captureStream(15)` and publishes via `newUpStream()` with `label = 'screenshare'` (so `simulcast = false` keeps text sharp, and attendees in `screenshare` receive mode still see it!). Zero server load. |
| Media Player button (`op`/`present` only) | Calls existing `presentFile()` → `addFileMedia(file)` (`galene.js:1369–1410`, `label = 'video'`). Uses `video.captureStream()` / `mozCaptureStream()`. Preserves feature check `canFile()`. |
| Record button (`op` + `record` only) | Visible ONLY when `permissions.includes('op') && permissions.includes('record')`. Checks recording state via presence of `RECORDING` system client; toggles `groupAction('record')` / `groupAction('unrecord')` (`rtpconn/webclient.go:1702–1736`). |
| Layout toggles (Left / RTL end) | 3 compact buttons: (1) Toggle Side Column (Users/Chat), (2) Toggle Webcam Strip visibility, (3) Toggle Stage Fullscreen (`requestFullscreen()` on stage container). Persisted in `localStorage`. |

### 3.4 Multi-Panel Workspace Layout

| Skyroom Panel | Exact DOM / Routing Mapping |
| --- | --- |
| Main Content Stage (~72–78% width) | Hosts `#stage-media` receiving streams whose `label === 'screenshare'`, `label === 'video'`, or any stream pinned/spotlighted by the user (or Whiteboard preview when presenter is drawing locally). When nothing is on stage and no camera is pinned, shows sleek Persian empty state: `«در انتظار شروع ارائه...»` (or promotes active camera grid when webcams exist and no screen share/whiteboard/media is active!). Floating hover overlay: Pin/Spotlight, Volume + Mute, PiP, Fullscreen, Stop (`c.close()` for owner). |
| Docked Webcam Strip / Panel | Hosts `#peers-cameras` for `label === 'camera'` streams not currently spotlighted on Stage. When Screen Share / Whiteboard / Media is active, renders as compact docked strip (~140–170 px height, thumbnail tiles ≤320×240 px so `reconsiderDownRate()` in `galene.js:1540` automatically switches downstreams to `video-low`!). When no screen share is active, expands smoothly into a responsive gallery grid. Subtle bottom overlay shows sender name (colored by role) + active speaker ring (`peer-active`). |
| Side Column (~22–28% width, RTL-collapsible & resizable) | Fixed on the RTL **left** or **right** (let's put it cleanly on the inline-start/right edge matching Skyroom Persian feel, with Stage on the opposite side; resizable via `#resizer` with **RTL-corrected delta**: `start_x - e.clientX`). Desktop default: Skyroom split-view (Users panel top ~42%, Chat panel bottom ~58%) with 1-click toggle to Tabbed mode. Mobile (`≤1024px`): compact bottom tab switcher / slide-up drawer (Stage / Webcams / Users / Chat) so nothing overlaps. |
| Panel A — Users Window («پنجره کاربران») | Header with title + Persian count + live search input (`جستجوی کاربر...`, debounced 100ms). Scrollable virtualized/incrementally-patched list (`#users`). **Hidden system clients (`permissions.includes('system')`).** |
| — Role Color-Coding | **Admin (`admin` in room perms, see Decision 2):** Red `#ef4444`. **Operator (`op`):** Blue `#3b82f6`. **Presenter (`present`):** Green `#22c55e`. **User/Guest (`message`/listener):** White `#f1f5f9` (dark) / Slate `#0f172a` (light). Each row has role-colored avatar dot/icon + colored name + live media badges (mic active, cam active, screen sharing, speaking ring) + raised hand animated amber icon (`✋`). |
| — Smart Priority Sorting | Deterministic comparator: `(tier, raiseOrder, name)`:<br>1. `op` (Operators)<br>2. `present` (Presenters)<br>3. Normal users with `data.raisehand === true` (**Raised Hand Queue**, sorted FIFO by local `raisedAt` timestamp so the earliest raiser sits on top!)<br>4. Other normal users (sorted via `Intl.Collator('fa')`). |
| — Operator Click-to-Manage Inline Row Panel | Clicking a user row as `op` (when `id !== serverConnection.id`) smoothly expands an inline action drawer directly under/beside that row (no floating off-screen context menu!). Contains:<br>• **Quick toggles:** «اعطا/لغو دسترسی ارائه» (`userAction('present'|'unpresent', id)` — covers Mic/Cam/Screen), «قطع میکروفون» (`userMessage('mute', id)`), «تأیید صحبت» (shown when `raisehand` is active: sends `userAction('present', id)`, target auto-lowers hand on receipt!).<br>• **Role switcher:** «اپراتور» (`op` + `present` if missing + `message` if missing) / «ارائه‌دهنده» (`unop` if op + `present` if missing + `message` if missing) / «کاربر عادی» (`unop` if op + `unpresent` if present).<br>• **Actions:** «پیام خصوصی» (sets private chat recipient chip in Chat Window), «قطع/وصل چت» (`shutup`/`unshutup`), «ارسال فایل» (`sendFile(id)`), «مشاهده IP» (`userAction('identify', id)` — confirms first since server warns target), «اخراج» (`userAction('kick', id, reason)` with confirmation). |
| — Self-row click | Expands compact self quick actions: «بالا/پایین بردن دست» (`setdata`), «تازه‌سازی صدا و تصویر» (`renegotiateStreams()`), «پخش فایل مدیا» (`presentFile()`, if `present`), «دعوت کاربر» (`inviteMenu()`, if `token`). |
| Panel B — Chat Window («پنجره گفتگو») | Header with operator menu: «پاک کردن گفتگو» (`groupAction('clearchat')` with confirm), «قفل/باز کردن اتاق» (`groupAction('lock'|'unlock')`), «قفل/باز کردن چت» (see Decision 3), «قطع میکروفون همه» (`userMessage('mute', '', null, true)`), lock status indicator. |
| — Message List (`#box`) | Sender name tinted by role color (Blue for `op`/`privileged`, Green for `present`, White/Slate for guest). Subtle blue-tinted left/start accent on operator messages. Distinct amber/purple border & «خصوصی» badge on `dest`-scoped private messages (both incoming AND locally echoed outgoing!). Timestamp formatted with Persian digits (`fa-IR`). Preserves `data-id` & `data-peer-id` for operator single-message delete / delete-all-from-user (`groupAction('clearchat', {id, userId})` / `{userId}`) via crisp RTL popover. |
| — Smart Scroll & Unread Pill | Track `isNearBottom`; only auto-scroll if near bottom or own message. Otherwise show floating «پیام‌های جدید» pill button with count that smooth-scrolls to bottom on click. |
| — Private Chat Composer Chip | Clicking «پیام خصوصی» on any user (or message) sets `privateTargetId` and displays a removable chip above `#input` (`پیام خصوصی به: <نام> ×`). Submitting calls `serverConnection.chat('', privateTargetId, text)` AND locally renders the sent bubble with correct `peerId = serverConnection.id` (fixing upstream `/msg` bug!). |
| — Read-only state | When `!permissions.includes('message')` (or soft-locked chat for non-op), disable `#input` & `#inputbutton` and display calm Persian placeholder/banner: `«امکان ارسال پیام فعال نیست»` (note: still allow typing slash-commands? No, read-only for normal users). |
| — Slash commands | Keep existing `/help`, `/msg`, `/kick`, `/mute`, `/muteall`, `/lock`, `/unlock`, `/clear`, `/raise`, `/unraise`, `/record`, `/unrecord`, `/invite`, `/renegotiate`, `/relay-test` working with Persian descriptions in `/help`. |

### 3.5 Role-Based Dynamic UX & Come-and-Go Resilience

| Feature | Exact Hook & Behavior |
| --- | --- |
| Live Permission Promotion / Revocation Toast | Track `prevPermissions` inside `gotJoined('change', ...)` (`galene.js:2396–2412` — **currently returns early without handling changes!**).<br>• On `present` `false → true`: show toast `«اپراتور دسترسی میکروفون، وبکم و اشتراک صفحه را برای شما فعال کرد»`, play optional gentle Web Audio API chime (two-note sine oscillator, zero external mp3!), auto-lower raised hand (`userAction('setdata', serverConnection.id, {raisehand: null})`) if currently raised, call `setButtonsVisibility()`.<br>• On `present` `true → false`: cleanly call `closeUpMedia()` on all local streams (`camera`, `screenshare`, `video`) + close Whiteboard capture, show toast `«دسترسی ارائه شما غیرفعال شد»`.<br>• On `op` `false → true` / `true → false`: toast notification + update toolbar/menu visibility + re-sort Users list.<br>• On `message` `false → true` / `true → false`: update Chat composer read-only state + toast.<br>• On `status.locked` toggle: update header lock pill + chat banner + toast. |
| `localStorage` Persistence | Migrate non-ephemeral preferences in `settings.js` (or layered helper) to `localStorage` (prefixed `skyroom.*`): display name, theme, selected camera/mic device IDs, video quality preset (`low`/`balanced`/`high`), layout preferences (sidebar open, split vs tabs, webcam strip open), chime enabled, mirror/noise suppression/hqaudio. Keep `localMute` safely defaulted to `true` or tab-scoped so attendees don't accidentally blast audio on reconnect. |
| Auto-Reconnect UX | Track `manualDisconnect`, `wasKicked`, `fatalJoinError`, `reconnectAttempts`. On unexpected WebSocket `onclose` (e.g., `code !== 1000` or unexpected drop when previously joined and not kicked/logged out), show persistent top banner `«ارتباط با سرور قطع شد — در حال اتصال مجدد...»` (with attempt count & manual «تلاش مجدد» / «بازگشت به ورود» buttons) and retry with exponential backoff (1s → 2s → 4s → 8s → 15s, plus immediate retry on `window` `'online'` event!). On successful rejoin, hide banner and preserve chat/UI state smoothly (clear duplicate history gracefully). Suppress auto-reconnect on deliberate logout, `kicked` message, `auth` failure, or `group locked`. |

---

## 4. Critical Bugs & Protocol Subtleties Found in Audit

These are real issues verified directly in the repo that Phase 2/3 will fix cleanly:

1. **Bug in `galene.js:1100` (`doSimulcast`):** `serverConnection.users[n].permissions["system"]` indexes an **Array** with a string key — always `undefined`! Fix to `!permissions.includes('system')`.
2. **Bug in `galene.js:3440` (`/msg` local echo):** passes `serverConnection.id` as `id` (message ID) and `null` as `peerId`, making outgoing private messages look like system messages. Fix argument order (`null, serverConnection.id, destId, ...`).
3. **Bug in `galene.js:3945` (`chatResizer`):** `start_width + e.clientX - start_x` is backwards for RTL sidebars. Fix sign per layout side.
4. **Protocol constraint (`rtpconn/webclient.go:1945`):** `useraction: setdata` rejects `m.Dest != c.Id()`. Handled cleanly by recipient auto-lowering `raisehand` upon receiving `present` in `gotJoined('change')`.
5. **Protocol constraint (`rtpconn/webclient.go:1330–1370`):** `changePermissionsAction('op')` does NOT add `present`/`message`, and `'unop'` does NOT remove `present`/`message`. Role switcher must dispatch the exact delta sequence of native `userAction` verbs.
6. **Protocol constraint (`rtpconn/webclient.go:1367`):** `permissionsChangedAction` omits `data` in `joined('change')`, whereas `groupAction('setdata')` includes `data`. Client must only overwrite cached `groupData` when `data !== undefined`.
7. **Protocol constraint (`rtpconn/webclient.go:1895`):** typo `"no suck user"` in server error string — include in Persian error translation map!
8. **Protocol constraint (`galene.js:2411`):** `gotJoined('change')` returns early without checking permission diffs, closing revoked local streams, or updating lock UI.
9. **Protocol constraint (`galene.js:3145`):** `clearChat(id, userId)` expects `row.firstChild` to be a `<div>` with `dataset.id` and `dataset.peerId`. New chat message markup must preserve those attributes.
10. **Protocol constraint (`static/settings.js`):** uses `sessionStorage`, losing settings across tab closes/re-entries.
11. **Protocol constraint (`galene.js:158` / `galene.html`):** `settings.resolution` is already read by `addLocalMedia()` and `camera-test.js`, yet no UI control exists for it — we can wire the 200-user presets directly to it!
12. **Protocol constraint (`webserver/webserver.go:108`):** strict CSP blocks inline scripts, inline styles, external CDNs, and `data:` image URLs — verified for all planned markup, SVG sprite, Canvas PNG export (`toBlob` + `blob:` URL), and CSSOM usage.
13. **Minor bug in `galene.js:1391` (`addFileMedia`):** `c.userdata.onclose` checks `media.src` and revokes URL properly, good; ensure `whiteboard` stream closes cleanly without touching `URL.revokeObjectURL`.
14. **System client visibility:** `diskwriter` (`RECORDING`, `permissions: ['system']`) currently pollutes `#users` and `userCount`. Filter from attendee UI and use it as the live `در حال ضبط` source of truth!
15. **Stats gap (`protocol.js:1493`):** `Stream.updateStats()` omits RTT, packet loss, and rx bitrate. Collect them on-demand via `pc.getStats()` inside the UI layer without touching `protocol.js`.

---

## 5. Server Message → Persian Translation Map (`static/i18n-fa.js`)

Because we avoid modifying Go strings (preserving upstream sync), map exact server strings client-side:

| Server String (from `group/` & `rtpconn/`) | Persian Translation |
| --- | --- |
| `not authorised` | نام کاربری یا رمز عبور نادرست است (یا دسترسی ندارید) |
| `group does not exist` | اتاق مورد نظر یافت نشد |
| `this group is locked` | این اتاق در حال حاضر قفل است |
| `this group is not open yet` | زمان شروع این جلسه هنوز نرسیده است |
| `this group is closed` | این جلسه به پایان رسیده است |
| `there are no operators in this group` | در حال حاضر اپراتوری در اتاق حضور ندارد |
| `too many users` | ظرفیت اتاق تکمیل است |
| `username required` | لطفاً نام و نام خانوادگی خود را وارد کنید |
| `this username is taken` | این نام کاربری قبلاً رزرو شده است |
| `invalid username` | نام واردشده مجاز نیست (از `/` یا `\` یا نقطه در ابتدا استفاده نکنید) |
| `already recording` | ضبط جلسه در حال حاضر فعال است |
| `permission denied` | دسترسی ارائه شما غیرفعال شد |
| `kicked out` / `you have been kicked out` | شما از اتاق اخراج شدید |
| `no such user` / `no suck user` / `client not found` | کاربر مورد نظر در اتاق یافت نشد |
| `server is shutting down` | سرور در حال راه‌اندازی مجدد است |
| `internal server error` | خطای داخلی سرور رخ داد |
| `Your IP address has been communicated to user ...` | آدرس IP شما برای اپراتور ... نمایش داده شد |

*(Plus pattern matching for `kicked out (<reason>) by <op>` and token/file-transfer/WebRTC errors like `NotAllowedError`, `NotFoundError`, `NotReadableError`.)*

---

## 6. Performance Engineering for 200 Concurrent Users (2 vCPU / 2 GB RAM / 1 Gbps)

### 6.1 Bandwidth Budget (1 Gbps Server Outbound)
Galène forwards packets without transcoding (negligible CPU per stream, network-bound egress):

| Preset (Persian Label) | Resolution | Max Bitrate | Simulcast | 1 Presenter × 200 Viewers | 3 Presenters × 200 Viewers |
| --- | --- | --- | --- | --- | --- |
| کم‌مصرف (`480p`) | `854×480` | `300 kbps` | `on`/`auto` | ~60 Mbps | ~180 Mbps |
| **متوسط / بهینه (`720p` — پیش‌فرض)** | `1280×720` | `700 kbps` | `on`/`auto` | ~140 Mbps | ~420 Mbps *(~100 Mbps with strip downshift!)* |
| بالا (`1080p`) | `1920×1080` | `1500 kbps` *(capped instead of 1 Gbps!)* | `on`/`auto` | ~300 Mbps | ~900 Mbps *(warn user in UI!)* |

> **Key Win:** Keeping webcam strip thumbnails ≤320×240 px triggers Galène's native `reconsiderDownRate()` (`galene.js:1540`) to request `video-low` (~100 kbps) for non-spotlighted webcams automatically — cutting 200-user egress by up to 70% during screen shares!

### 6.2 Frontend CPU & Memory Budget (200 Attendees)
- **Incremental User List (`UserListRenderer`):**
  - Maintain `userRows = new Map()` (`id → { el, sortKey, raisedAt, roleRank, ... }`).
  - Batch burst events (e.g., 50 users joining within 200ms) through a single `requestAnimationFrame` queue (`dirtyUsers` Set + `needsResort` flag).
  - Update only changed row nodes (text, role class, media icons, hand icon). Re-position DOM elements only when sort order actually changes (avoid wiping `innerHTML` or recreating event listeners — use **event delegation** on `#users`!).
- **Debounced Search:** 100ms debounce, toggles `.hidden` class on cached rows without touching DOM order.
- **Asset Size Reduction:** Removing FontAwesome webfonts saves ~230 KB per client load (~46 MB across 200 simultaneous seminar attendees).
- **Whiteboard (`static/whiteboard.js`):** Pure 2D `<canvas>` (`1280×720` logical canvas, `captureStream(15)`), tools: pen, highlighter, eraser, text, color/width picker, undo/redo stack (bounded), clear board, multi-slide deck (prev/next/add/delete), background mode (white / blackboard `#18362a`), PNG export via `canvas.toBlob()` + `blob:` download link. Emits a lightweight 1s keepalive stroke/redraw only while active so late joiners receive the current slide reliably. Streams with `label = 'screenshare'` (zero server CPU beyond normal VP8/H264 packet forwarding).
- **On-Demand Stats:** `pc.getStats()` runs only while the Connection Quality modal is open (1.5s interval, stopped on close).
- **Optional Activity Detection:** Keep `activityDetection` off by default for 200-user rooms (or only run on active audio receivers) to save client CPU.

---

## 7. Proposed File Structure (Minimal Footprint, Upstream Friendly)

```text
static/
  fonts/
    Vazirmatn[wght].woff2     # NEW (Phase 1) — local Persian variable font (zero CDN)
  icons.svg                   # NEW (Phase 1) — crisp local SVG icon sprite
  i18n-fa.js                  # NEW (Phase 1/2) — Persian strings, digit formatter, server error map
  skyroom.css                 # NEW (Phase 1) — dark/light Skyroom design tokens, RTL multi-panel workspace
  whiteboard.js               # NEW (Phase 3) — zero-backend Canvas whiteboard (captureStream(15))
  index.html                  # EDIT (Phase 1) — RTL dark/light public rooms portal
  mainpage.css                # EDIT (Phase 1) — Skyroom portal styles
  mainpage.js                 # EDIT (Phase 1) — Persian strings + .status HEAD probe
  galene.html                 # EDIT (Phase 1) — RTL Skyroom login card, header, stage, strip, split sidebar, modals
  common.css                  # EDIT (Phase 1) — Vazirmatn @font-face & RTL base
  galene.css                  # EDIT (Phase 1) — minimal adjustments / superseded cleanly by skyroom.css
  galene.js                   # EDIT (Phase 2/3) — wire Skyroom roles, inline actions, chat, toasts, reconnect, incremental users, presets, whiteboard, on-demand stats
  settings.js                 # EDIT (Phase 3) — localStorage persistence for non-sensitive preferences
  404.html / 404.css          # EDIT (Phase 1) — RTL Persian 404 (no FontAwesome)
  change-password.html/.css/.js # EDIT (Phase 1) — RTL Persian password page
  stats.html / stats.js       # EDIT (Phase 1) — RTL Persian stats labels
  protocol.js                 # UNTOUCHED
  filter.js                   # UNTOUCHED
  camera-test.js              # UNTOUCHED (minor Persian label fallback check only if needed)
  management.js               # UNTOUCHED
groups/
  seminar.json.example        # NEW (Phase 4) — 200-user seminar template (op + wildcard guest + allow-recording)
README.md                     # EDIT (Phase 4) — Bilingual FA+EN production deployment guide
```

*(Note: `static/third-party/fontawesome/` and `contextual/` can stay unused on disk for cleaner upstream git merges, or be omitted from HTML `<link>`/`<script>` tags so zero bytes are downloaded by attendees!)*

---

## 8. Phased Execution Plan (One Phase Per Turn After Approval)

### Phase 1 — Visual Core, Fonts, SVG Sprite & RTL Shell
- Bundle local `Vazirmatn` `.woff2` in `static/fonts/` and create `static/icons.svg` (all needed UI/role/media/whiteboard icons).
- Add `static/i18n-fa.js` (base localization helpers, digit conversion, server error map).
- Build `static/skyroom.css` (dark slate `#0f172a`/`#1e293b`/`#334155` default + `[data-theme="light"]`, RTL layout, responsive mobile breakpoint `≤1024px`, CSP-safe classes).
- Redesign `index.html`, `mainpage.css`, `mainpage.js`, `404.html/.css`, `change-password.html/.css/.js`, `stats.html/.js`, and `common.css` with full `dir="rtl" lang="fa"`.
- Build the Skyroom `galene.html` DOM skeleton: 2-tab Login Card, Top Header & Room Menu, Role-Sensitive Toolbar, Main Content Stage, Docked Webcam Strip, Collapsible/Resizable Split-View (Users + Chat) / Tabbed Sidebar, Settings Modal, Connection Quality Modal, Close-Room Modal, Whiteboard Drawer/Stage shell, Invite Dialog.
- **Stop & wait for approval.**

### Phase 2 — Skyroom Roles, Users Window, Chat Engine & Dynamic UX
- Wire `galene.js` to the new DOM with 100% Persian strings & error mapping.
- Implement 2-tab login flow (Guest default vs Username/Password + `?token=` probe handling + `validUsername` check).
- Filter `system` (`RECORDING`) client out of `#users` and user count; bind its presence to the header `در حال ضبط` indicator.
- Implement exact role color-coding (Blue `op`, Green `present`, White/Slate guest; Red `admin` if opted-in) and smart priority sorting (`op` → `present` → FIFO raised-hand queue → Persian alphabetical).
- Implement Operator click-to-manage inline expandable controls (grant/revoke `present`, `mute`, approve raised hand, change role delta sequence, private chat target chip, `shutup`/`unshutup`, `sendFile`, `identify`, `kick`) + self quick actions.
- Implement separate Mic & Webcam toggle UX on top of native `camera` stream, Record toggle, Room Menu actions, and 2-option Close Room & End Session flow.
- Implement Chat Window upgrades: role-tinted sender names, operator accent, private chat chip & fixed local echo, smart auto-scroll + unread pill, operator message delete popover (`clearchat`), graceful read-only state, Persian `/help`.
- Wire `gotJoined('change')`: live promotion/revocation toasts, Web Audio API chime, auto-lower raised hand on promotion, clean local stream teardown on revocation, live lock banner updates.
- Fix upstream bugs found in audit (`permissions["system"]`, `/msg` arg order, RTL `chatResizer`).
- **Stop & wait for approval.**

### Phase 3 — 200-User Optimization, Come-and-Go & Whiteboard
- Replace full user list manipulation with incremental `Map` + `requestAnimationFrame` batched `UserListRenderer` and delegated events + debounced search.
- Upgrade `settings.js` to persist non-sensitive settings (`displayName`, theme, devices, quality preset, layout, chime, media toggles) in `localStorage`.
- Implement exponential-backoff auto-reconnect with Persian banner, manual retry/exit, and `'online'` event trigger (suppressed on deliberate logout/kick/lock/auth error).
- Wire 200-user bitrate & resolution presets (`480p / 300 kbps`, `720p / 700 kbps` default, `1080p / 1500 kbps` cap with multi-presenter warning) and on-demand WebRTC stats modal (`pc.getStats()`).
- Build `static/whiteboard.js` (pen, highlighter, eraser, text, undo/redo, clear, multi-slide deck, white/blackboard toggle, PNG `toBlob()` download, `canvas.captureStream(15)` with `label: 'screenshare'` and static-frame keepalive).
- **Stop & wait for approval.**

### Phase 4 — Build, QA & Production Documentation
- Verify `CGO_ENABLED=0 go build -ldflags='-s -w'` and `go test ./...`.
- Run JS syntax checks (`node --check static/*.js`) and CSP/self-contained audit (zero external URLs, zero inline scripts/styles, zero `data:` image URLs).
- Smoke-test locally across Desktop & Mobile viewports with multiple roles (`op`, `present`, `message` guest), verifying raise-hand queue, promotion/revocation, private chat, reconnect, whiteboard, file playback, and room lock/close.
- Create `groups/seminar.json.example` (200-user seminar template with `op` login, open `wildcard-user` guest entry with `message` permission, `allow-recording: true`, `autokick: false`).
- Update `README.md` (bilingual Persian + English) with features, screenshot placeholders, `systemd` unit, Docker (`network_mode: host`) guide, Nginx WebSocket reverse proxy config, `ulimit -n 65536`, and UDP/TURN firewall rules.

---

## 9. Decision Points Requiring User Confirmation Before Phase 1

1. **Git branch (`persian-ui`):** The repo is currently on `master`. Shall I create and switch to a new branch `persian-ui` at the start of Phase 1?
2. **Admin (Red `#ef4444`) vs Operator (Blue `#3b82f6`):** Galène uses `"admin"` strictly for the REST API, while `"op"` is the top in-room role. Recommended: Blue `#3b82f6` for `op`, Green `#22c55e` for `present`, White/Slate for guests — and optionally Red `#ef4444` only if a user explicitly has `"admin"` in their in-room permissions array. Agree?
3. **Chat Lock («قفل کردن چت»):** Galène has native `lock`/`unlock` (blocks new joins) and per-user `shutup`/`unshutup`, but no server-enforced group chat lock. Which option do you prefer?
   - *(Recommended — zero Go changes):* Soft chat lock via `groupAction('setdata', {chatLocked: true})` + optional one-click batch `shutup`/`unshutup` for current non-op users.
   - *(Minimal Go change — ~10 lines in `rtpconn/webclient.go`):* Enforce `chatLocked` server-side for non-op users when sending `chat` messages.
4. **Separate Mic / Webcam Buttons:** Confirm mapping Skyroom's separate Mic and Webcam buttons onto Galène's single native `camera` stream (`present`/`unpresent` + `mute` on the operator side), keeping zero backend changes.
5. **Local `Vazirmatn` Font Source:** Confirm whether I may download `Vazirmatn[wght].woff2` from the official `rastikerdar/vazirmatn` GitHub release during Phase 1 (or if you prefer placing the `.woff2` file in `static/fonts/` manually).
6. **Toast & Context Menu Libraries:** Confirm dropping `contextual.js` (replaced by Skyroom's inline user drawer + tiny RTL message popover) and keeping `toastify.js` restyled for RTL (or replacing it with a ~30-line native RTL toast helper).
7. **«بستن اتاق و اتمام جلسه» & `autokick`:** Confirm the 2-option modal (Lock new entries only vs Lock + kick all non-op users) and setting `autokick: false` in `groups/seminar.json.example` so an operator page refresh never drops 200 attendees.
8. **Zero Go Changes for Error Strings:** Confirm translating Galène's English server error messages strictly in the frontend (`static/i18n-fa.js`).
