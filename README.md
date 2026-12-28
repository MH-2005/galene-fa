# فَست‌روم (FastRoom) — پلتفرم سبک، فارسی و مستقل جلسات و کلاس‌های آنلاین

<div dir="rtl">

**فَست‌روم** یک پلتفرم جلسات و آموزش آنلاین کاملاً **فارسی (RTL)**، بدون وابستگی خارجی (Zero-CDN)، بدون دیتابیس خارجی و بدون Build Chain بر پایه هسته سبک **Galène** است — توسعه و بومی‌سازی توسط **[mr-hk.ir](https://mr-hk.ir)**.

---

## ویژگی‌های کلیدی

- **هویت مستقل و تم کربنی مات (`Matte Carbon & Teal`):** پوسته تیره مدرن با کلید سوئیچ به حالت روشن، فونت محلی متغیر **Vazirmatn** (`static/fonts/Vazirmatn-Variable.woff2`)، اسپرایت آیکون محلی (`static/icons.svg`) و پشتیبانی کامل `unicode-bidi: plaintext`.
- **ورود دوحالته و پشتیبانی کامل کلاس‌های رمزدار:**
  - **ورود میهمان (پیش‌فرض):** با نام و نام خانوادگی (ذخیره در `localStorage`) + نمایش خودکار فیلد **رمز عبور عمومی کلاس** وقتی کلاس در حالت رمز مشترک باشد.
  - **ورود با نام کاربری و رمز عبور:** برای اپراتورها و ارائه‌دهندگان + پشتیبانی کامل از لینک‌های دعوت زمان‌دار و تک‌کاربره (`?token=...`).
- **محیط چندپنجره‌ای واکنش‌گرا:** استیج اصلی، نوار وبکم‌ها (`video-low` خودکار)، ستون کناری جمع‌شونده/تغییراندازه (حالت دوپنجره‌ای یا تبی + ناوبری پایین در موبایل)، مدیریت نقش‌ها (مدیر/اپراتور/ارائه‌دهنده/کاربر عادی)، صف FIFO دست بالا، چت خصوصی و عمومی با **قفل چت سمت سرور**، ضبط جلسه و نشانگر زنده `در حال ضبط`.
- **تخته سفید برداری (صفر بار روی سرور):** موتور دستورهای برداری کم‌مصرف (بدون ذخیره `ImageData` خام)، هایلایتر صاف یک‌تکه، ورودی متن درون‌صفحه‌ای، واگرد/انجام مجدد، چند اسلاید، خروجی PNG و ارسال بومی از طریق `canvas.captureStream(15)`.
- **تحویل سریع و امن:** فشرده‌سازی **Gzip** با `sync.Pool` برای فایل‌های استاتیک، کش طولانی فونت‌ها (`immutable`)، هدرهای `X-Frame-Options: DENY`، `HSTS` (در HTTPS)، `CSP` سخت‌گیرانه و اعتماد محدود به loopback برای هدرهای پروکسی.

## پنل مدیریت تعبیه‌شده (`/admin/`)

مستقیماً داخل همان باینری Go (`CGO_ENABLED=0`) با ذخیره‌سازی اتمیک JSON (`data/*.json` و `groups/*.json`) و Hot-Reload آنی:

- **داشبورد زنده:** شمارنده کل کاربران آنلاین با سقف انعطاف‌پذیر (`0 = نامحدود`) و عبور اضطراری `op`، حد هشدار پویای استریم‌ها بر اساس تعداد واقعی هسته‌های CPU (`runtime.NumCPU()`)، و مانیتورینگ RAM/CPU/Goroutines.
- **مدیریت کلاس‌ها:** ایجاد/ویرایش/کپی/حذف، ۳ حالت ورود (میهمان آزاد / رمز عمومی / خصوصی)، قفل/تخلیه اتاق (حتی روی اتاق خالی) و کپی یک‌کلیکی لینک.
- **مدیریت کاربران و ورود گروهی CSV:** همگام‌سازی اتمیک بین کلاس‌ها، پشتیبانی کامل نام و رمز فارسی UTF-8 و همگام‌سازی تغییر رمز `/change-password.html` با `data/users.json`.
- **گزارش حضور و غیاب:** ثبت خودکار زمان ورود، خروج و مدت حضور شرکت‌کنندگان با فیلتر کلاس/جستجو و **خروجی CSV/اکسل فارسی** (با UTF-8 BOM و محافظ Formula Injection).
- **مدیریت فایل‌های ضبط‌شده:** مشاهده حجم دیسک مصرفی، فیلتر بر اساس کلاس، دانلود مستقیم و حذف امن (با جلوگیری کامل از Path Traversal).
- **لینک‌های دعوت:** تولید، کپی و ابطال لینک‌های دعوت زمان‌دار یا متصل به نام کاربری از داخل پنل مدیریت بر پایه سیستم توکن بومی Galène.
- **برندینگ اختصاصی (White-Label):** تغییر نام برند، عنوان صفحه اصلی، متن خوش‌آمدگویی و رنگ اصلی برند از تب تنظیمات (ارائه عمومی از `/branding.json` با اعمال آنی).

---

## راه‌اندازی سریع (اجرای محلی)

```sh
CGO_ENABLED=0 go build -ldflags="-s -w" -o fastroom .
mkdir -p groups data recordings
cp groups/seminar.json.example groups/seminar.json
# رمز عبور operator و speaker را در groups/seminar.json ویرایش کنید
GALENE_ADMIN_USER=admin GALENE_ADMIN_PASS='StrongPass!2026' ./fastroom -insecure -http 127.0.0.1:8443
```

- صفحه اصلی: `http://127.0.0.1:8443/`
- اتاق نمونه: `http://127.0.0.1:8443/group/seminar/`
- پنل مدیریت: `http://127.0.0.1:8443/admin/`

> اگر `GALENE_ADMIN_USER` و `GALENE_ADMIN_PASS` تنظیم نشوند، در اولین مراجعه به `/admin/` فرم یک‌بارمصرف ساخت مدیر کل نمایش داده می‌شود.

---

## استقرار تولیدی (Self-Hosted)

تمام فایل‌های آماده در مخزن قرار دارند:

- **Docker (`network_mode: host`):** [Dockerfile](Dockerfile) و [docker-compose.yml](docker-compose.yml)
  ```sh
  GALENE_ADMIN_USER=admin GALENE_ADMIN_PASS='StrongPass!2026' docker compose up -d --build
  ```
- **Nginx Reverse Proxy (TLS + WebSocket):** [deploy/nginx.conf](deploy/nginx.conf)
- **Caddy (SSL خودکار):** [deploy/Caddyfile](deploy/Caddyfile)
- **سرویس `systemd`:** [deploy/fastroom.service](deploy/fastroom.service)
- **فایروال پیشنهادی (UFW):**
  ```sh
  sudo ufw allow 80/tcp
  sudo ufw allow 443/tcp
  sudo ufw allow 1194/tcp
  sudo ufw allow 1194/udp
  sudo ufw allow 40000:41000/udp
  ```

---

## اجرای تست‌ها

```sh
node --test tests/*.test.js
go test ./admin ./rtpconn ./webserver ./group
```

</div>

---

## English Summary

**FastRoom** is a lightweight, zero-CDN, zero-database, **Persian (RTL)** web conferencing platform built on top of **Galène** (`jech/galene`, MIT License — see [LICENCE](LICENCE)). Developed and maintained by **[mr-hk.ir](https://mr-hk.ir)**.

- **Matte Carbon & Teal UI:** Local `Vazirmatn` variable font, local SVG sprite, dark/light modes, guest/account/token login (including shared class password on the guest tab), vector Canvas whiteboard, and responsive multi-panel layout.
- **Embedded Commercial Admin Panel (`/admin/`):** Isolated `admin/` Go package (`CGO_ENABLED=0`) with White-Label branding (`/branding.json`), live server/capacity metrics (`0 = unlimited`, CPU-scaled stream advisory), class/user CRUD + CSV bulk import, attendance tracking + safe Excel CSV export, recordings disk manager, and native stateful invite links.
- **Security & Performance:** Server-enforced `chatLocked`, timing-safe admin login, loopback-only proxy header trust, `PublicBaseURL` validation, `X-Frame-Options: DENY`, `HSTS` on TLS, pooled Gzip compression, and immutable font caching.
- **Deployment:** Ready-to-use `Dockerfile`, `docker-compose.yml` (`network_mode: host`), `deploy/nginx.conf`, `deploy/Caddyfile`, and `deploy/fastroom.service`.
- **Upstream documentation:** [galene-install.md](galene-install.md) | [galene.md](galene.md) | [galene-protocol.md](galene-protocol.md) | [galene-api.md](galene-api.md).
