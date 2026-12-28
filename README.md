# اسکای‌روم روی هسته سبک Galène | Skyroom-Style Persian (RTL) Galène

<div dir="rtl">

رابط کاربری مدرن، کاملاً **فارسی (RTL)** و شبیه‌سازی‌شده از **اسکای‌روم (Skyroom)** بر پایه هسته فوق‌سبک **Galène** (`jech/galene`) — بهینه‌سازی‌شده برای برگزاری سمینارهای **~۲۰۰ کاربر هم‌زمان** روی یک سرور لینوکسی **2 vCPU / 2 GB RAM / 1 Gbps**.

> **تصاویر محیط کاربری (Screenshots Placeholder):**
> - صفحه ورود دوحالته: `docs/screenshots/login.png` *(جایگزین شود)*
> - محیط چندپنجره‌ای دسکتاپ (تیره/روشن): `docs/screenshots/workspace.png` *(جایگزین شود)*
> - نمای موبایل و تخته سفید: `docs/screenshots/mobile-whiteboard.png` *(جایگزین شود)*

---

## ویژگی‌های کلیدی

- **کاملاً مستقل و بدون CDN:** فونت محلی متغیر **Vazirmatn** (`static/fonts/Vazirmatn-Variable.woff2`) و اسپرایت آیکون برداری محلی (`static/icons.svg`) — بدون حذف شدن توسط فایروال و بدون درخواست خارجی.
- **طراحی RTL و پوسته تیره/روشن:** پیش‌فرض تیره اسلیت مشابه اسکای‌روم (`#0f172a` / `#1e293b` / `#334155`) همراه با کلید تغییر به حالت روشن ذخیره‌شونده در `localStorage` و پشتیبانی `unicode-bidi: plaintext` برای ترکیب فارسی/انگلیسی و لینک‌ها.
- **صفحه ورود دوحالته:**
  - **ورود میهمان (پیش‌فرض):** تنها با نام و نام خانوادگی (ذخیره در `localStorage` برای بازگشت یک‌کلیکی وسط سمینار).
  - **ورود با نام کاربری و رمز عبور:** برای اپراتورها و ارائه‌دهندگان (`op` / `present`).
- **محیط چندپنجره‌ای اسکای‌روم:** استیج اصلی بزرگ (اشتراک صفحه، تخته سفید، مدیا یا ویدیوی سنجاق‌شده)، نوار وبکم‌ها (`220px × 140px` برای فعال‌سازی خودکار `video-low` در ۲۰۰ کاربر) و ستون کناری تغییراندازه/جمع‌شونده کاربران و گفتگو (حالت دوپنجره‌ای یا تبی + ناوبری پایین در موبایل).
- **رنگ‌بندی و مدیریت سریع نقش‌ها:**
  - **مدیر سیستم (قرمز `#ef4444`)** در صورت وجود صریح مجوز `admin`، **اپراتور (آبی `#3b82f6`)**، **ارائه‌دهنده (سبز `#22c55e`)** و **کاربر عادی/میهمان (سفید/تیره)**.
  - **صف هوشمند دست بالا:** با کلیک روی «بالا بردن دست»، کاربر با آیکون متحرک دست به بالای فهرست کاربران عادی (به ترتیب زمان درخواست FIFO) منتقل می‌شود.
  - **مدیریت درون‌ردیفی کاربر توسط اپراتور:** اعطای/لغو ارائه، تأیید صحبت، قطع میکروفون، تغییر نقش (`اپراتور` / `ارائه‌دهنده` / `کاربر عادی`)، پیام خصوصی، بستن/باز کردن چت، ارسال فایل، اطلاعات IP و اخراج.
- **ابزارهای بومی و صفرسربار:**
  - **تخته سفید سبک (`canvas.captureStream(15)`):** قلم، هایلایتر، پاک‌کن، متن، واگرد/انجام مجدد، چنداسلاید، پس‌زمینه سفید/سیاه و دانلود PNG — بدون بار پردازشی اضافه روی سرور.
  - **پخش مدیا، اشتراک دسکتاپ و ضبط جلسه (مخصوص اپراتور):** از طریق مکانیزم بومی Galène.
  - **نمایشگر زنده وضعیت ضبط (`در حال ضبط`):** کلاینت سیستمی `RECORDING` از لیست کاربران و شمارنده آنلاین مخفی می‌شود.
- **پایداری و بهینه‌سازی ۲۰۰ کاربره:** به‌روزرسانی افزایشی DOM (`Map` + `requestAnimationFrame`)، جستجوی debounced، پیش‌تنظیم‌های کیفیت بهینه (`480p/300k`، پیش‌فرض `720p/700k`، `1080p/1.5M`)، آمار زنده WebRTC فقط هنگام باز بودن مودال کیفیت اتصال و **اتصال مجدد خودکار** (Exponential Backoff).
- **حداقل تغییر در هسته Go و بدون دستکاری `protocol.js`:** منطق RTP/WebRTC و `protocol.js` بدون تغییر مانده‌اند و فقط هوک‌های اتمیک و سبک برای سقف ظرفیت سراسری و پنل ادمین (`/admin/`) افزوده شده‌اند تا همگام‌سازی با به‌روزرسانی‌های امنیتی `jech/galene` ساده بماند.

---

## شروع سریع (ساخت و اجرا)

```sh
CGO_ENABLED=0 go build -ldflags='-s -w'
mkdir -p groups data recordings
cp groups/seminar.json.example groups/seminar.json
# رمز عبور operator و speaker را در groups/seminar.json ویرایش کنید!
GALENE_ADMIN_USER=admin GALENE_ADMIN_PASS='StrongPass!2026' ./galene -insecure -http :8443
```

سپس:
- اتاق سمینار: `http://localhost:8443/group/seminar/`
- پنل مدیریت فارسی: `http://localhost:8443/admin/`

---

## پنل مدیریت فارسی (`/admin/`) — سبک و بدون دیتابیس

- تعبیه‌شده مستقیم در همان باینری Go (بدون PostgreSQL/Redis/Node.js و بدون CGO؛ مصرف رم اضافه کمتر از ۱۰ مگابایت).
- **راه‌اندازی سوپرادمین:** با پرچم‌های `-admin-user` / `-admin-pass` یا متغیرهای محیطی `GALENE_ADMIN_USER` / `GALENE_ADMIN_PASS` (یا فرم یک‌بارمصرف راه‌اندازی اولیه در `/admin/` اگر `data/admin.json` هنوز ساخته نشده باشد).
- **مدیریت هم‌زمان چند کلاس با سقف ۲۰۰ کاربر:**
  - داشبورد زنده شامل نشانگر ظرفیت کل سرور (`globalMaxClients`، پیش‌فرض `200` با عبور خودکار `op`)، شمارنده ارائه‌دهندگان فعال (با هشدار وقتی تعداد استریم‌های هم‌زمان از حد ایمن سرور ۲ هسته‌ای عبور کند) و سلامت زنده RAM/CPU/Goroutines.
  - ساخت/ویرایش/کپی/حذف کلاس‌ها با Hot-Reload آنی (بدون ری‌استارت)، ۳ حالت ورود (میهمان آزاد / رمز عمومی / خصوصی) و کپی یک‌کلیکی لینک.
  - مدیریت کاربران سراسری (`data/users.json`) + **ورود گروهی CSV/اکسل** با پیش‌نمایش اعتبارسنجی و همگام‌سازی اتمیک در تمام فایل‌های `groups/*.json`.
- **نکته طلایی ۲ کلاس هم‌زمان:** در ۲ کلاس ۱۰۰ نفره (هر کدام ۱ ارائه‌دهنده)، خروجی سرور همچنان ~۲۰۰ استریم است؛ مراقب باشید مجموع دوربین‌های هم‌زمان در همه کلاس‌ها از ۳ تا ۴ مورد بیشتر نشود تا CPU دو هسته‌ای اشباع نشود.

---

## استقرار تولیدی (Production Deployment — 2 vCPU / 2 GB RAM)

### ۱. افزایش محدودیت فایل‌های باز (مهم برای ۲۰۰ کاربر)

```sh
ulimit -n 65536
```

### ۲. سرویس `systemd` (`/etc/systemd/system/galene.service`)

```ini
[Unit]
Description=Galene Persian Seminar Server (Skyroom-Style)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=galene
Group=galene
WorkingDirectory=/opt/galene
ExecStart=/opt/galene/galene -insecure -http 127.0.0.1:8443 -udp-range 40000-41000 -turn :1194
Restart=always
RestartSec=3
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now galene
```

### ۳. اجرای Docker با `network_mode: host` (پیشنهادی برای WebRTC)

> برای جلوگیری از سربار NAT روی ترافیک UDP، در Docker حتماً از `network_mode: host` استفاده کنید.

```dockerfile
FROM golang:1.24-alpine AS build
WORKDIR /src
COPY . .
RUN CGO_ENABLED=0 go build -ldflags='-s -w' -o /galene .

FROM alpine:3.21
WORKDIR /app
COPY --from=build /galene /app/galene
COPY static /app/static
CMD ["/app/galene", "-insecure", "-http", "127.0.0.1:8443", "-udp-range", "40000-41000", "-turn", ":1194"]
```

```yaml
# docker-compose.yml
services:
  galene:
    build: .
    network_mode: host
    restart: unless-stopped
    ulimits:
      nofile:
        soft: 65536
        hard: 65536
    volumes:
      - ./groups:/app/groups
      - ./data:/app/data
      - ./recordings:/app/recordings
```

### ۴. پیکربندی Nginx Reverse Proxy (پشتیبانی کامل WebSocket و TLS)

ابتدا در `data/config.json` آدرس عمومی سرور را قرار دهید:

```json
{
  "proxyURL": "https://meet.example.com/"
}
```

سپس در Nginx:

```nginx
server {
    listen 443 ssl http2;
    server_name meet.example.com;

    ssl_certificate     /etc/letsencrypt/live/meet.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/meet.example.com/privkey.pem;

    location /ws {
        proxy_pass http://127.0.0.1:8443/ws;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "Upgrade";
        proxy_set_header Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    location / {
        proxy_pass http://127.0.0.1:8443;
        proxy_set_header Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        client_max_body_size 16m;
    }
}
```

### ۵. قوانین فایروال (UFW / UDP / TURN)

```sh
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 1194/tcp
sudo ufw allow 1194/udp
sudo ufw allow 40000:41000/udp
```

### ۶. تخمین پهنای باند برای ۲۰۰ شرکت‌کننده (پورت 1 Gbps)

| پیش‌تنظیم | رزولوشن / بیت‌ریت | ۱ ارائه‌دهنده × ۲۰۰ بیننده | ۳ ارائه‌دهنده × ۲۰۰ بیننده |
| --- | --- | --- | --- |
| کم‌مصرف | `854×480` • `300 kbps` | ~60 Mbps | ~180 Mbps |
| **متوسط / بهینه (پیش‌فرض)** | `1280×720` • `700 kbps` | ~140 Mbps | ~420 Mbps *(با نوار وبکم `video-low` بسیار کمتر)* |
| بالا | `1920×1080` • `1500 kbps` | ~300 Mbps | ~900 Mbps *(احتیاط!)* |

---

## اجرای تست‌ها (TDD)

```sh
node --test tests/*.test.js
go test ./...
```

---

## یادداشت فنی درباره تفکیک مجوز میکروفون و وبکم

در هسته استاندارد Galène، میکروفون، وبکم و اشتراک صفحه همگی زیر یک مجوز واحد (`present`) مدیریت می‌شوند و قطع میکروفون تکی با پیام بومی `mute` انجام می‌گردد. برای حفظ پایداری هسته Go و سازگاری با آپدیت‌های بعدی `jech/galene`، دکمه‌های مستقل میکروفون و وبکم روی همان استریم بومی `camera` پیاده‌سازی شده‌اند.

</div>

---

## English Summary

This fork transforms **Galène** (`jech/galene`) into a lightweight, zero-build, zero-CDN, **Persian (RTL) Skyroom-style** web conferencing UI designed to serve **~200 concurrent seminar attendees** on a **2 vCPU / 2 GB RAM / 1 Gbps** Linux host.

- **Embedded Persian Admin Panel (`/admin/`):** Isolated `admin/` Go package using atomic JSON storage (`data/admin.json`, `data/users.json`, `data/settings.json`, native `groups/*.json`), live server/capacity monitoring, class CRUD with hot-reload, bulk CSV import, bcrypt auth, CSRF protection, and login rate limiting — zero external database or CGO.
- **Minimal Go hooks & untouched `protocol.js`:** All room roles, actions (`op`/`unop`/`present`/`unpresent`/`shutup`/`unshutup`/`kick`/`identify`/`mute`/`clearchat`/`lock`/`unlock`/`record`/`unrecord`), private messages, and file playback use Galène's native protocol v2. Only minimal lock-free atomic counters (`globalMaxClients`, `upCount`) and `/admin/` mounting hooks were added to Go.
- **100% self-contained & CSP-safe:** Local `Vazirmatn-Variable.woff2` font and `static/icons.svg` sprite (dropping FontAwesome webfonts saves ~230 KB per attendee).
- **Automated Tests:** Run `node --test tests/*.test.js` and `go test ./...`.
- **Production Build:** `CGO_ENABLED=0 go build -ldflags='-s -w'` with sample seminar config at [`groups/seminar.json.example`](groups/seminar.json.example).
- **Upstream docs:** [galene-install.md](galene-install.md) | [galene.md](galene.md) | [galene-protocol.md](galene-protocol.md) | [galene-api.md](galene-api.md).
