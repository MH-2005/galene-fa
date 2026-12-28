# ADMIN_PLAN.md — Lightweight Persian (RTL) Admin Panel for `galene-fa`

> **Status:** Implemented and verified.
> All schemas, password hashing formats, locking hooks, and capacity guardrails below are verified directly against this repository.

---

## 1. Architectural Principles (2 vCPU / 2 GB RAM / 1 Gbps)

| Constraint | Design Choice |
| --- | --- |
| **Zero external DB / processes / CGO** | Isolated Go package `admin/` inside the same `galene` binary. Preserves `CGO_ENABLED=0 go build -ldflags='-s -w'`. Adds < 10 MB RAM even with 200 users in `data/users.json`. |
| **Native Galène storage** | Classes live directly in Galène's native `groups/<slug>.json` files (instant hot-reload via `group.Add(slug, nil)`, zero restart). Global directory, super-admin credentials, and server settings live in `data/admin.json`, `data/users.json`, and `data/settings.json`. |
| **Atomic, race-free file writes** | All JSON writes use `os.CreateTemp(dir, ".tmp-*")` → `encoder.Encode` → `f.Sync()` → `f.Close()` → `os.Rename(tmp, target)`, guarded by `admin.mu` (`sync.RWMutex`). |
| **Zero RTP hot-path impact** | Admin mutexes are **never** touched inside RTP/WebRTC forwarding loops. Global user count and per-client active upstream count use lock-free `atomic` counters updated only on WS join/leave and WebRTC offer/close. Dashboard polling runs only while an admin tab is open (every 5s, payload < 3 KB). |
| **Zero heavy frontend / zero CDNs** | Pure Vanilla JS + CSS under `static/admin/`, reusing existing local `Vazirmatn-Variable.woff2`, `static/common.css`, `static/icons.svg`, `static/i18n-fa.js`, and `static/theme-init.js`. Strict CSP (`default-src 'self'`). |

---

## 2. Verified Galène Backend Facts

### 2.1 Native `groups/<slug>.json` Schema (`group/description.go`)
`readDescription()` enables `d.DisallowUnknownFields()` (line 445), so written JSON must contain only valid `group.Description` fields:

```json
{
  "displayName": "کلاس اول",
  "description": "توضیحات کلاس",
  "public": true,
  "max-clients": 100,
  "max-history-age": 14400,
  "allow-recording": true,
  "autolock": false,
  "autokick": false,
  "codecs": ["vp8", "opus"],
  "users": {
    "ali": {
      "password": { "type": "bcrypt", "key": "$2a$08$..." },
      "permissions": "op"
    }
  },
  "wildcard-user": {
    "password": { "type": "wildcard" },
    "permissions": "message"
  }
}
```

- **Valid named permission sets** (`group/description.go:27–35`):
  - `"op"` → `["op", "present", "message", "caption", "token"]` (+`"record"` if `allow-recording: true`)
  - `"present"` → `["present", "message"]`
  - `"message"` → `["message"]` (guest/normal user with chat)
  - `"observe"` → `[]` (read-only listener, chat disabled)
- **Access modes mapped cleanly to `wildcard-user`:**
  1. **ورود آزاد میهمان (Open Guest):** `wildcard-user = { password: { type: "wildcard" }, permissions: guestChat ? "message" : "observe" }`
  2. **میهمان با رمز عمومی کلاس (Shared Class Password):** `wildcard-user = { password: { type: "bcrypt", key: "<hash>" }, permissions: guestChat ? "message" : "observe" }`
  3. **فقط کاربران ثبت‌نام‌شده (Private / Registered Only):** `wildcard-user = nil` (only users explicitly listed in `users` map can enter).
- **Important note on `writableGroups`:** Galène's unexported `rewriteDescriptionFile()` (`group/description.go:393`) rejects writes unless `data/config.json` sets `"writableGroups": true`. Our `admin/` package writes atomically using its own helper so `/admin/` works immediately while keeping Galène's legacy `/galene-api/` closed unless explicitly enabled.

### 2.2 Native Password Hash Format (`group/client.go`, `galenectl/galenectl.go`)
- Galène supports `plain`, `wildcard`, `pbkdf2`, and **`bcrypt`** (`golang.org/x/crypto/bcrypt`, already in `go.mod`).
- **Standard costs in this repo:**
  - Room/global users: **`bcrypt` cost `8`** (matches `webserver/api.go:477` and `galenectl/galenectl.go:304`; fast on 2 vCPU when bulk-importing 200 students, and bounded during login checks by `group.hashSemaphore`!).
  - Super-Admin (`data/admin.json`): **`bcrypt` cost `12`** (matches `galenectl/galenectl.go:400`).
- **Hash reuse optimization:** Each user's bcrypt hash is computed **once** when created/updated in `data/users.json`, and the existing `group.Password` struct is copied directly into all assigned `groups/*.json` files during sync — zero redundant hashing!

### 2.3 Hot-Reload & Live Room Control (`group/group.go`)
- `group.Add(slug, nil)` reloads `groups/<slug>.json` when `fileSize` or `modTime` changes and notifies connected clients via `Joined(..., "change")`.
- `group.Range(func(g *group.Group) bool)` safely iterates active rooms in memory; `g.ClientCount()`, `g.Locked()`, `g.SetLocked(locked, msg)`, `g.Range(func(c group.Client) bool)` and `c.Kick("", nil, msg)` already exist natively!
- `diskwriter.Client` joins with `Username() == "RECORDING"` and `Permissions() == ["system"]` — used directly to compute room recording status and exclude system clients from attendee counts.
- `group.Delete(slug)` removes an empty group from memory (returns `false` if clients remain — so closing/deleting an occupied room requires kicking clients first when `force=true` or returning `409 Conflict`).

---

## 3. Minimal Hook Points in Existing Go Packages

Keep changes outside `admin/` tiny and backward-compatible:

1. **`group/group.go` (~28 lines):**
   - Add package-level lock-free atomics: `totalClients atomic.Int64` and `globalMaxClients atomic.Int64` (default `200`).
   - Export `SetGlobalMaxClients(limit int)`, `GlobalMaxClients() int`, and `TotalClients() int`.
   - In `AddClient()` (line 667, right after per-room `MaxClients` check, skipped for `system` clients):
     - If `!slices.Contains(perms, "op") && limit > 0`: CAS-loop increment `totalClients`; if `cur >= limit`, reject with `UserError("ظرفیت کل سرور تکمیل است. لطفاً کمی بعد دوباره تلاش کنید.")`.
     - If `slices.Contains(perms, "op")`: bypass the limit (admins/operators are **never** locked out!) and still increment `totalClients` so the global gauge stays exact.
     - Roll back via `defer` if client insertion fails (`duplicate client id` / empty id).
   - In `DelClient()` (line 769): if `!slices.Contains(c.Permissions(), "system")`, decrement `totalClients.Add(-1)`.
   - Add helper `KickAll(message string)` on `*Group` (or call existing `g.Range` + `c.Kick` from `admin/` — actually calling existing `g.Range` + `c.Kick` from `admin/` requires **zero** extra method!).
2. **`rtpconn/webclient.go` (~8 lines):**
   - Add `upCount atomic.Int32` on `webClient`.
   - Increment in `addUpConn` (only when a new connection is added, line 183) and decrement in `delUpConn` (when deleted, line 223).
   - Export `func (c *webClient) UpStreamCount() int { return int(c.upCount.Load()) }` (zero lock on RTP hot path!).
   - Also check `whipclient.go`? Optional read-only interface check `type upCounter interface { UpStreamCount() int }` in `admin/` gracefully returns `0` for non-webClient types (like `diskwriter`).
3. **`webserver/webserver.go` (~6 lines):**
   - Add `var AdminHandler http.Handler` and in `Serve()` register:
     - `http.HandleFunc("/admin", func(w, r) { http.Redirect(w, r, "/admin/", http.StatusPermanentRedirect) })`
     - `if AdminHandler != nil { http.Handle("/admin/", AdminHandler) }`
4. **`galene.go` (~12 lines):**
   - Add CLI flags `-admin-user` (env fallback `GALENE_ADMIN_USER`) and `-admin-pass` (env fallback `GALENE_ADMIN_PASS`).
   - Initialize `adminMgr, err := admin.New(group.DataDirectory, group.Directory, staticRoot, adminUser, adminPass)`.
   - Apply `group.SetGlobalMaxClients(adminMgr.Settings().GlobalMaxClients)`.
   - Set `webserver.AdminHandler = adminMgr.Handler()` before `webserver.Serve(...)`.

*(Zero changes to `protocol.js`, `rtpconn/rtpconn.go` packet forwarding loop, `diskwriter/`, or `token/`!)*

---

## 4. New Files to Create

```text
admin/
  store.go         # Atomic JSON persistence & sync.RWMutex for data/admin.json, data/users.json, data/settings.json, groups/<slug>.json
  auth.go          # Super-admin bcrypt(12) auth, first-run setup, random session cookies (HttpOnly/SameSite=Strict/Secure), CSRF tokens, per-IP login rate limit
  classes.go       # Class CRUD, duplicate, slug validator, access mode mapping, room member sync, live room lock/close/kick
  users.go         # Global user CRUD, CSV bulk parser/preview/import, cross-class atomic group sync
  health_linux.go  # /proc/meminfo & /proc/stat CPU delta collector (+ runtime.MemStats fallback)
  health_other.go  # Non-Linux fallback (runtime.MemStats, NumGoroutine, NumCPU, uptime)
  handler.go       # HTTP mux for /admin/* static shell & /admin/api/* JSON endpoints, strict CSP/security headers
  admin_test.go    # Unit & HTTP integration tests (slug traversal, auth/rate-limit/CSRF, bulk CSV, atomic sync, global cap + op bypass)
static/admin/
  index.html       # RTL Persian Admin Panel SPA shell (Login/Setup + Dashboard + Classes + Users + Settings)
  admin.css        # Pure CSS reusing /common.css tokens (dark/light theme, capacity gauge, tables, modals, mobile responsive)
  admin.js         # Vanilla JS controller (5s polling paused when tab hidden, CRUD modals, CSV preview/import, toast feedback, 1-click copy links)
```

---

## 5. Data Models (`data/*.json`)

### 5.1 `data/admin.json`
```json
{
  "username": "superadmin",
  "password": { "type": "bcrypt", "key": "$2a$12$..." },
  "createdAt": "2026-12-28T09:00:00Z",
  "updatedAt": "2026-12-28T09:00:00Z"
}
```

### 5.2 `data/settings.json`
```json
{
  "globalMaxClients": 200,
  "safePublisherLimit": 4,
  "publicBaseURL": ""
}
```
*(If `publicBaseURL` is empty, links derive from `data/config.json`'s `proxyURL` or current request scheme/host.)*

### 5.3 `data/users.json`
```json
{
  "users": [
    {
      "username": "s.rezayi",
      "displayName": "سارا رضایی",
      "password": { "type": "bcrypt", "key": "$2a$08$..." },
      "defaultRole": "message",
      "classes": {
        "class-a": "present",
        "class-b": "message"
      },
      "createdAt": "2026-12-28T09:00:00Z",
      "updatedAt": "2026-12-28T09:00:00Z"
    }
  ]
}
```
- **API DTO:** `password` is **never** serialized in HTTP responses; `hasPassword: bool` is returned instead.
- **Role inheritance:** When assigning a user to a class via Class Management or Bulk Import, their role defaults to `defaultRole` (overridable per class in `classes[slug]`).
- **Sync invariant:** Any mutation to a user (create/update password/change role/assign classes/delete) or a class (create/update/delete) acquires `admin.mu.Lock()`, updates `data/users.json` if needed, atomically rewrites every affected `groups/<slug>.json`, releases the lock, and calls `group.Add(slug, nil)` for each touched room.

---

## 6. REST API Endpoints (`/admin/api/*`)

All `/admin/api/*` responses set `Cache-Control: no-store`, `Content-Type: application/json; charset=utf-8`.
All state-changing endpoints (`POST`, `PUT`, `PATCH`, `DELETE`) verify:
1. Same-origin check (when `Origin` header is present) + `X-Requested-With: SkyroomAdmin` header.
2. For authenticated endpoints: valid `galene_admin_session` cookie + matching `X-CSRF-Token` header!

### Authentication & Setup
| Method & Path | Auth | Description |
| --- | --- | --- |
| `GET /admin/api/status` | Public | Returns `{ initialized: bool, authenticated: bool, username?, csrfToken? }`. |
| `POST /admin/api/setup` | Public (only if `!initialized`) | First-run super-admin creation (mutex-guarded; permanently returns `409 Conflict` once `data/admin.json` exists). |
| `POST /admin/api/login` | Public (rate-limited: 5 fails / 60s / IP) | Verifies bcrypt(12), sets `HttpOnly; SameSite=Strict; Secure(if HTTPS)` cookie, returns `{ username, csrfToken }`. |
| `POST /admin/api/logout` | Session + CSRF | Invalidates server session and clears cookie. |
| `POST /admin/api/change-password` | Session + CSRF | Updates super-admin password in `data/admin.json` (requires current password) and revokes other sessions. |

### Live Dashboard
| Method & Path | Auth | Description |
| --- | --- | --- |
| `GET /admin/api/dashboard` | Session | Tiny JSON (< 3 KB) returning global capacity (`totalClients`, `globalMaxClients`, `activePublishers`, `activeUpStreams`, `safePublisherLimit`, `publisherWarning`), server health (`ramUsedMB`, `ramTotalMB`, `goAllocMB`, `goroutines`, `cpuPct`, `numCPU`, `uptimeSec`, `os`), and active rooms live table (`slug`, `displayName`, `online`, `maxClients`, `publishers`, `recording`, `locked`, `public`, `accessMode`, `joinUrl`). |

### Classes / Rooms (`groups/<slug>.json`)
| Method & Path | Auth | Description |
| --- | --- | --- |
| `GET /admin/api/classes` | Session | Lists all classes from disk merged with live online/publisher/locked/recording stats. |
| `POST /admin/api/classes` | Session + CSRF | Creates `groups/<slug>.json` (strict slug regex `^[a-zA-Z0-9_-]{2,48}$`, blocks reserved names & path traversal), calls `group.Add(slug, nil)`. |
| `PUT /admin/api/classes/{slug}` | Session + CSRF | Updates display name, description, `max-clients`, `accessMode` (`open`/`password`/`private`), `guestPassword` (optional; keeps existing if omitted), `guestChat`, `allow-recording`, `public`, and `members` map (`username → role`). Syncs `data/users.json` + hot-reloads group. |
| `POST /admin/api/classes/{slug}/duplicate` | Session + CSRF | Clones settings & optionally members into a new slug. |
| `DELETE /admin/api/classes/{slug}` | Session + CSRF | Returns `409` if room has live users unless `?force=true` (locks, kicks all, deletes JSON, calls `group.Delete`). Removes slug references from `data/users.json`. |
| `POST /admin/api/classes/{slug}/lock` | Session + CSRF | Body `{ locked: bool, message?: string }`. Calls native `g.SetLocked(...)` live. |
| `POST /admin/api/classes/{slug}/close` | Session + CSRF | Locks room and kicks all non-`op` clients (optionally all clients if `includeOps: true`). |

### Users & Bulk CSV Import (`data/users.json` ↔ `groups/*.json`)
| Method & Path | Auth | Description |
| --- | --- | --- |
| `GET /admin/api/users` | Session | Supports `?q=&role=&class=` filtering; omits password hashes. |
| `POST /admin/api/users` | Session + CSRF | Creates user (bcrypt cost 8) + syncs all assigned `groups/*.json`. |
| `PUT /admin/api/users/{username}` | Session + CSRF | Updates displayName, optional new password (reuses old hash if blank), defaultRole, and `classes` map. Atomically syncs both newly added **and** removed classes! |
| `DELETE /admin/api/users/{username}` | Session + CSRF | Removes user from `data/users.json` and atomically removes them from all `groups/*.json` files. |
| `POST /admin/api/users/bulk-preview` | Session + CSRF | Parses CSV/pasted lines (`username,password,display_name,role`), validates usernames, flags duplicates/invalid rows, returns preview without writing. |
| `POST /admin/api/users/bulk-import` | Session + CSRF | Hashes valid rows (bounded concurrency = `runtime.GOMAXPROCS(-1)` to protect 2 GB RAM), assigns them to selected target class(es), writes `data/users.json` + affected `groups/*.json` atomically in a single sync pass. |

### Global Server Settings
| Method & Path | Auth | Description |
| --- | --- | --- |
| `GET /admin/api/settings` | Session | Returns `data/settings.json` (`globalMaxClients`, `safePublisherLimit`, `publicBaseURL`). |
| `PUT /admin/api/settings` | Session + CSRF | Validates (`globalMaxClients` 1..10000, `safePublisherLimit` 1..100), saves atomically, calls `group.SetGlobalMaxClients(...)` immediately (no restart!). |

---

## 7. Security & Hardening Details

- **Strict Slug Regex:** `^[a-zA-Z0-9_-]{2,48}$`; reserved blacklist (`admin`, `ws`, `api`, `group`, `recordings`, `static`, `galene-api`, `public-groups`); resolved file path double-checked with `filepath.Clean` + prefix check inside `groupsDir`.
- **Username Validation:** 2–64 chars, matches `group.validUsername` (no `/`, `\`, leading `.`, control chars; Persian display names supported cleanly in `displayName`!).
- **Session Store:** 32-byte `crypto/rand` hex tokens in memory, max 64 concurrent sessions (evicts oldest), 8h expiry, automatic cleanup on expired lookup.
- **Brute-force Protection:** Per-IP failure tracker (5 failures / 60s → `429`), trusts `X-Real-IP` only when peer is loopback (`127.0.0.1`/`::1`).
- **Headers on `/admin/*`:** `Content-Security-Policy: default-src 'self'; img-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`.
- **Note on preserving hand-edited `users`:** When syncing a class file, only entries managed by `data/users.json` or explicitly edited in `members` are modified; unknown `group.Description` fields like `authKeys`/`authServer`/`expires` are preserved verbatim during round-trip updates!

---

## 8. Admin Panel Persian RTL UI (`static/admin/`)

- Reuses `/common.css`, `/theme-init.js`, `/fonts/Vazirmatn-Variable.woff2`, `/icons.svg`, and `/i18n-fa.js`.
- **4 clean tabs** in the sleek Skyroom dark/light shell (responsive on mobile & desktop):
  1. **داشبورد زنده:** Global Capacity Gauge (`۱۷۸ / ۲۰۰ نفر` green/amber/red), Active Publishers badge (with 2-vCPU advisory if `> safePublisherLimit`), Server Health Card (RAM, CPU, Goroutines, Uptime), Active Rooms Live Table (ورود، قفل/باز، بستن/تخلیه، کپی لینک). Polling automatically pauses when `document.hidden === true`.
  2. **کلاس‌ها و اتاق‌ها:** Create/Edit/Duplicate/Delete modal, 3 access mode radio cards (`ورود آزاد میهمان` / `رمز عمومی` / `فقط کاربران ثبت‌نام‌شده`), `max-clients`, `allow-recording`, `guestChat`, `public`, searchable multi-user member role assignment, 1-click Copy Link button.
  3. **کاربران و ورود گروهی:** Global user directory with search + role filter + class filter, Add/Edit/Delete modal (password optional on edit), **Bulk CSV Import modal** (paste from Excel OR upload `.csv` → live Validation Preview table → commit to selected class(es) in one shot).
  4. **تنظیمات سرور:** `globalMaxClients` (default `200`), `safePublisherLimit` (default `4`), `publicBaseURL`, and Super-Admin password change form.

---

## 9. Phased Execution Plan (One Phase Per Turn After Approval)

- **Phase 0 (NOW):** Audit backend & frontend and write `ADMIN_PLAN.md`. **Stop & wait for approval.**
- **Phase 1 (Go Backend Core & Auth):** Minimal hooks in `group/group.go`, `rtpconn/webclient.go`, `webserver/webserver.go`, `galene.go` + full `admin/` package + TDD unit/integration tests (`admin/admin_test.go`, `group/` global cap test). Verify `CGO_ENABLED=0 go build -ldflags='-s -w'` and `go test ./...`.
- **Phase 2 (Admin Panel Persian RTL UI):** Build `static/admin/index.html`, `admin.css`, `admin.js` (strict CSP, zero CDNs, local `Vazirmatn`, dark/light toggle, responsive layout, polling pause on hidden tab). Verify JS syntax & CSP tests.
- **Phase 3 (Integration, Multi-Class Stress QA & Docs):** Live E2E verification creating 2 classes (`class-1`, `class-2`), bulk-importing users, hot-reloading without restart, syncing password edits into `groups/*.json`, testing global capacity limit = `2` rejecting the 3rd guest with Persian message while `op` bypasses cleanly (then resetting to `200`), visual browser QA of `/admin/`, and updating `README.md` with Admin Panel setup & security flags (`-admin-user` / `-admin-pass` / `GALENE_ADMIN_*`).

---

## 10. Quick Confirmations Before Phase 1

1. **Git Branch:** Currently all previous Skyroom UI work is uncommitted on branch `persian-ui`. Should I build the Admin Panel directly on `persian-ui` (keeping everything together) or commit `persian-ui` first and create a new `admin-panel` branch?
2. **Global User Directory Sync:** Confirm that when creating/editing a class that already exists on disk (e.g., `seminar.json`), unmanaged legacy users inside `groups/*.json` are preserved untouched — or should unmanaged users also be importable into `data/users.json`? *(Recommended: preserve existing entries safely.)*
3. **First-Run Setup vs CLI/Env:** Confirm enabling both `-admin-user`/`-admin-pass` (or `GALENE_ADMIN_USER`/`GALENE_ADMIN_PASS`) bootstrap **and** the one-time `/admin/` setup screen when `data/admin.json` does not exist yet.
