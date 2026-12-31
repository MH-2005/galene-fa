// Pure Vanilla JS controller for the FastRoom Persian RTL Admin Panel.
// Security: zero innerHTML assignments, CSRF header on all mutations, polling pauses on hidden tab.

'use strict';

(function() {
    /** @type {any} */
    const i18n = window['SkyroomI18n'] || {
        toPersianDigits: function(v) { return String(v); },
        formatCount: function(n) { return n + ' نفر'; },
    };

    const STATE = {
        initialized: false,
        authenticated: false,
        username: '',
        csrfToken: '',
        activeTab: 'dashboard',
        classes: [],
        classesLoaded: false,
        users: [],
        allUsers: [],
        editingClassSlug: null,
        editingUsername: null,
        editingUserClasses: {},
        inviteClassSlug: null,
        classModalMembers: {},
        attendanceRows: [],
        eventSource: null,
        pollTimer: null,
        recPollTimer: null,
    };
    let dashReqSeq = 0;
    let attReqSeq = 0;
    let recReqSeq = 0;
    let inviteReqSeq = 0;
    let recSelectedGroup = '';
    let recMP4Available = false;
    const recSelectedFiles = new Set();

    function syncRecMergeButton(mp4Available) {
        const btn = $('rec-merge-btn');
        const lbl = $('rec-merge-label');
        const count = recSelectedFiles.size;
        if (lbl) {
            lbl.textContent = count > 0
                ? 'ادغام ' + i18n.toPersianDigits(count) + ' فایل در یک MP4'
                : 'ادغام در یک MP4';
        }
        if (btn) btn.disabled = count === 0 || !mp4Available;
    }

    const ROLE_LABELS = {
        op: { text: 'اپراتور', cls: 'is-blue' },
        present: { text: 'ارائه‌دهنده', cls: 'is-green' },
        message: { text: 'کاربر عادی', cls: '' },
        observe: { text: 'شنونده (بدون چت)', cls: 'is-amber' },
    };

    const ACCESS_LABELS = {
        open: { text: 'میهمان آزاد', cls: 'is-green' },
        password: { text: 'رمز عمومی', cls: 'is-amber' },
        private: { text: 'خصوصی', cls: 'is-red' },
    };

    function $(id) {
        return document.getElementById(id);
    }

    function showToast(msg, level) {
        const box = $('adm-toasts');
        if (!box) return;
        const el = document.createElement('div');
        el.className = 'adm-toast is-' + (level || 'info');
        el.textContent = msg;
        box.appendChild(el);
        setTimeout(function() {
            if (el.parentElement) el.parentElement.removeChild(el);
        }, 4000);
    }

    function makeIcon(name) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'icon icon-sm');
        svg.setAttribute('aria-hidden', 'true');
        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        use.setAttribute('href', '/icons.svg#' + name);
        svg.appendChild(use);
        return svg;
    }

    function makeBtn(label, cls, iconName, onClick) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-sm ' + cls;
        if (iconName) b.appendChild(makeIcon(iconName));
        if (label) {
            const sp = document.createElement('span');
            sp.textContent = label;
            b.appendChild(sp);
        }
        b.addEventListener('click', onClick);
        return b;
    }

    function makePill(text, cls) {
        const sp = document.createElement('span');
        sp.className = 'adm-pill' + (cls ? ' ' + cls : '');
        sp.textContent = text;
        return sp;
    }

    function isSafeHref(url) {
        if (typeof url !== 'string') return false;
        const trimmed = url.trim();
        return /^https?:\/\//i.test(trimmed) || (trimmed.charAt(0) === '/' && trimmed.charAt(1) !== '/');
    }

    async function api(method, url, body) {
        /** @type {Record<string, string>} */
        const headers = {};
        if (method !== 'GET' && method !== 'HEAD') {
            headers['X-Requested-With'] = 'FastRoomAdmin';
            if (STATE.csrfToken)
                headers['X-CSRF-Token'] = STATE.csrfToken;
        }
        const opts = { method: method, credentials: 'same-origin', headers: headers };
        if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(body);
        }
        const resp = await fetch(url, opts);
        let data = null;
        try { data = await resp.json(); } catch (e) { /* empty body */ }
        if (resp.status === 401 && url !== '/admin/api/login' && url !== '/admin/api/change-password') {
            STATE.authenticated = false;
            STATE.csrfToken = '';
            stopPolling();
            renderAuthView();
        }
        if (!resp.ok) {
            const err = new Error((data && data.error) || ('خطای سرور (' + resp.status + ')'));
            err['status'] = resp.status;
            throw err;
        }
        return data;
    }

    async function downloadAuthenticated(url, fallbackName) {
        try {
            const resp = await fetch(url, { credentials: 'same-origin' });
            if (resp.status === 401) {
                STATE.authenticated = false;
                STATE.csrfToken = '';
                stopPolling();
                renderAuthView();
                showToast('نشست شما منقضی شده است. لطفاً دوباره وارد شوید.', 'error');
                return;
            }
            if (!resp.ok) {
                let errMsg = 'خطای دانلود (' + resp.status + ')';
                try {
                    const data = await resp.json();
                    if (data && data.error) errMsg = data.error;
                } catch (e) { /* non-JSON error */ }
                showToast(errMsg, 'error');
                return;
            }
            const blob = await resp.blob();
            let filename = fallbackName || 'download';
            const cd = resp.headers.get('Content-Disposition') || '';
            const utfMatch = /filename\*=UTF-8''([^;]+)/i.exec(cd);
            const asciiMatch = /filename="?([^";]+)"?/i.exec(cd);
            if (utfMatch && utfMatch[1]) {
                try { filename = decodeURIComponent(utfMatch[1]); } catch (e) { /* keep fallback */ }
            } else if (asciiMatch && asciiMatch[1]) {
                filename = asciiMatch[1];
            }
            const objUrl = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = objUrl;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(function() { URL.revokeObjectURL(objUrl); }, 1000);
        } catch (err) {
            showToast(err.message || 'خطا در دانلود فایل', 'error');
        }
    }

    async function copyText(text, successMsg) {
        try {
            await navigator.clipboard.writeText(text);
            showToast(successMsg || 'لینک کپی شد.', 'success');
        } catch (e) {
            window.prompt('لینک را کپی کنید:', text);
        }
    }

    function syncThemeIcons() {
        const t = document.documentElement.getAttribute('data-theme') || 'dark';
        const href = t === 'dark' ? '/icons.svg#icon-sun' : '/icons.svg#icon-moon';
        ['auth-theme-icon', 'adm-theme-icon'].forEach(function(id) {
            const el = $(id);
            if (el) el.setAttribute('href', href);
        });
    }

    function toggleTheme() {
        const cur = document.documentElement.getAttribute('data-theme') || 'dark';
        const next = cur === 'dark' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', next);
        try { window.localStorage.setItem('fastroom.theme', next); } catch (e) { /* ignore */ }
        syncThemeIcons();
    }

    function formatUptime(sec) {
        const s = Math.max(0, Math.floor(sec || 0));
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        if (h > 0) return i18n.toPersianDigits(h) + 'س ' + i18n.toPersianDigits(m) + 'د';
        if (m > 0) return i18n.toPersianDigits(m) + ' دقیقه';
        return i18n.toPersianDigits(s) + ' ثانیه';
    }

    // ------------------------------------------------------------------
    // Auth & Setup Views
    // ------------------------------------------------------------------
    function showBootstrapError(msg) {
        $('auth-view').classList.remove('invisible');
        $('admin-app').classList.add('invisible');
        $('auth-form').classList.add('invisible');
        $('auth-title').textContent = 'عدم امکان اتصال به سرور مدیریت';
        $('auth-subtitle').textContent = 'لطفاً وضعیت سرویس را بررسی کرده و دوباره تلاش کنید.';
        const errEl = $('auth-error');
        errEl.textContent = msg || 'خطا در دریافت وضعیت پنل مدیریت';
        errEl.classList.remove('invisible');
        let retry = $('auth-retry-btn');
        if (!retry) {
            retry = document.createElement('button');
            retry.id = 'auth-retry-btn';
            retry.type = 'button';
            retry.className = 'btn btn-primary btn-large';
            retry.textContent = 'تلاش مجدد';
            retry.addEventListener('click', function() {
                retry.classList.add('invisible');
                $('auth-form').classList.remove('invisible');
                bootstrap();
            });
            $('auth-form').parentElement.appendChild(retry);
        }
        retry.classList.remove('invisible');
    }

    function renderAuthView() {
        $('auth-view').classList.remove('invisible');
        $('admin-app').classList.add('invisible');
        $('auth-form').classList.remove('invisible');
        const retry = $('auth-retry-btn');
        if (retry) retry.classList.add('invisible');
        const setupMode = !STATE.initialized;
        $('auth-title').textContent = setupMode ? 'راه‌اندازی اولیه حساب مدیر کل' : 'ورود به پنل مدیریت';
        $('auth-subtitle').textContent = setupMode
            ? 'برای اولین استفاده، یک حساب سوپرادمین امن تعریف کنید.'
            : 'مدیریت کلاس‌ها، کاربران و نظارت زنده بر ظرفیت سرور';
        $('auth-confirm-wrap').classList.toggle('invisible', !setupMode);
        $('auth-submit-btn').textContent = setupMode ? 'ایجاد مدیر کل و ورود' : 'ورود به پنل';
        $('auth-error').classList.add('invisible');
        $('auth-error').textContent = '';
    }

    function enterApp() {
        $('auth-view').classList.add('invisible');
        $('admin-app').classList.remove('invisible');
        $('adm-username-text').textContent = STATE.username;
        switchTab(STATE.activeTab);
        loadAll();
        startPolling();
    }

    async function bootstrap() {
        syncThemeIcons();
        try {
            const st = await api('GET', '/admin/api/status');
            STATE.initialized = !!st.initialized;
            STATE.authenticated = !!st.authenticated;
            STATE.username = st.username || '';
            STATE.csrfToken = st.csrfToken || '';
            if (STATE.authenticated)
                enterApp();
            else
                renderAuthView();
        } catch (err) {
            showBootstrapError(err.message);
        }
    }

    // ------------------------------------------------------------------
    // Navigation & Smart Polling (pauses when tab is hidden)
    // ------------------------------------------------------------------
    function switchTab(tab) {
        STATE.activeTab = tab;
        ['dashboard', 'classes', 'users', 'attendance', 'recordings', 'settings'].forEach(function(t) {
            const btn = $('tab-' + t);
            const pane = $('pane-' + t);
            const active = t === tab;
            if (btn) {
                btn.classList.toggle('is-active', active);
                btn.setAttribute('aria-selected', active ? 'true' : 'false');
            }
            if (pane) pane.classList.toggle('invisible', !active);
        });
        if (STATE.authenticated) {
            if (tab === 'dashboard') {
                refreshDashboard();
                if (!STATE.eventSource && STATE.pollTimer === null)
                    startPolling();
            }
            else if (tab === 'classes') { loadClasses(); loadAllUsers(); }
            else if (tab === 'users') { loadClasses(); loadUsers(); }
            else if (tab === 'attendance') { populateClassDropdowns(); loadAttendance(); }
            else if (tab === 'recordings') { populateClassDropdowns(); loadRecordings(); }
            else if (tab === 'settings') loadSettings();
            if (tab !== 'recordings') stopRecordingsPoll();
        }
    }

    function startPolling() {
        stopPolling();
        if (typeof window.EventSource === 'function' && STATE.authenticated && !document.hidden) {
            try {
                const es = new EventSource('/admin/api/events', { withCredentials: true });
                es.onmessage = function(ev) {
                    if (!STATE.authenticated || STATE.activeTab !== 'dashboard') return;
                    try {
                        const d = JSON.parse(ev.data);
                        applyDashboardData(d);
                    } catch (e) { /* ignore malformed frame */ }
                };
                es.onerror = function() {
                    if (STATE.eventSource === es) {
                        es.close();
                        STATE.eventSource = null;
                    }
                    startFallbackPolling();
                };
                STATE.eventSource = es;
                return;
            } catch (e) {
                // fallback to polling below
            }
        }
        startFallbackPolling();
    }

    function startFallbackPolling() {
        if (STATE.pollTimer !== null) return;
        STATE.pollTimer = window.setInterval(function() {
            if (!document.hidden && STATE.authenticated && STATE.activeTab === 'dashboard')
                refreshDashboard();
        }, 5000);
    }

    function stopPolling() {
        if (STATE.eventSource) {
            try { STATE.eventSource.close(); } catch (e) { /* ignore */ }
            STATE.eventSource = null;
        }
        if (STATE.pollTimer !== null) {
            clearInterval(STATE.pollTimer);
            STATE.pollTimer = null;
        }
        stopRecordingsPoll();
    }

    function stopRecordingsPoll() {
        if (STATE.recPollTimer !== null) {
            clearTimeout(STATE.recPollTimer);
            STATE.recPollTimer = null;
        }
    }

    function scheduleRecordingsPoll() {
        stopRecordingsPoll();
        STATE.recPollTimer = window.setTimeout(function() {
            STATE.recPollTimer = null;
            if (!document.hidden && STATE.authenticated && STATE.activeTab === 'recordings')
                loadRecordings();
        }, 3000);
    }

    async function loadAll() {
        await Promise.all([
            refreshDashboard(),
            loadClasses(),
            loadAllUsers(),
            loadUsers(),
            loadSettings(),
        ]);
    }

    // ------------------------------------------------------------------
    // Dashboard
    // ------------------------------------------------------------------
    function applyDashboardData(d) {
        if (!d) return;
        const total = d.totalClients || 0;
        const cap = typeof d.globalMaxClients === 'number' ? d.globalMaxClients : 0;
        const pct = cap > 0 ? Math.min(100, Math.round((total / cap) * 100)) : 0;

        $('cap-total-text').textContent = cap > 0
            ? i18n.toPersianDigits(total) + ' / ' + i18n.formatCount(cap)
            : i18n.toPersianDigits(total) + ' / نامحدود';
        $('cap-pct-badge').textContent = cap > 0 ? i18n.toPersianDigits(pct) + '%' : '∞';
        const bar = $('cap-gauge-bar');
        bar.style.width = pct + '%';
        bar.classList.remove('is-ok', 'is-warn', 'is-full');
        bar.classList.add(pct >= 90 ? 'is-full' : (pct >= 70 ? 'is-warn' : 'is-ok'));

        $('pub-count-text').textContent = i18n.toPersianDigits(d.activePublishers || 0);
        $('pub-streams-hint').textContent =
            i18n.toPersianDigits(d.activeUpStreams || 0) +
            ' استریم ارسالی (حد ایمن: ' + i18n.toPersianDigits(d.safePublisherLimit || 4) + ')';
        $('pub-warning-banner').classList.toggle('invisible', !d.publisherWarning);

        const h = d.health || {};
        if (h.ramTotalMB > 0)
            $('health-ram-text').textContent = i18n.toPersianDigits(h.ramUsedMB) + ' / ' + i18n.toPersianDigits(h.ramTotalMB) + ' MB';
        else
            $('health-ram-text').textContent = 'Go ' + i18n.toPersianDigits(h.goAllocMB || 0) + ' MB';
        $('health-cpu-text').textContent = (typeof h.cpuPct === 'number')
            ? i18n.toPersianDigits(h.cpuPct) + '%'
            : i18n.toPersianDigits(h.numCPU || 0) + ' هسته';
        $('health-goroutines-text').textContent = i18n.toPersianDigits(h.goroutines || 0);
        $('health-uptime-text').textContent = formatUptime(h.uptimeSec);

        renderLiveRooms(d.rooms || []);
    }

    async function refreshDashboard() {
        if (!STATE.authenticated) return;
        const seq = ++dashReqSeq;
        try {
            const d = await api('GET', '/admin/api/dashboard');
            if (seq !== dashReqSeq) return;
            applyDashboardData(d);
        } catch (err) {
            if (seq !== dashReqSeq) return;
            if (err.status !== 401)
                showToast(err.message, 'error');
        }
    }

    function renderLiveRooms(rooms) {
        const tbody = $('rooms-tbody');
        tbody.replaceChildren();
        $('rooms-empty').classList.toggle('invisible', rooms.length > 0);
        const frag = document.createDocumentFragment();
        rooms.forEach(function(rm) {
            const tr = document.createElement('tr');

            const tdName = document.createElement('td');
            const strong = document.createElement('strong');
            strong.textContent = rm.displayName || rm.slug;
            strong.className = 'bidi';
            tdName.appendChild(strong);
            tr.appendChild(tdName);

            const tdSlug = document.createElement('td');
            tdSlug.className = 'adm-mono';
            tdSlug.textContent = rm.slug;
            tr.appendChild(tdSlug);

            const tdCreated = document.createElement('td');
            tdCreated.className = 'tabular-nums adm-muted';
            tdCreated.textContent = formatDateTimeFa(rm.createdAt);
            tr.appendChild(tdCreated);

            const tdOnline = document.createElement('td');
            tdOnline.className = 'tabular-nums';
            const capTxt = rm.maxClients > 0 ? i18n.toPersianDigits(rm.maxClients) : 'نامحدود';
            tdOnline.textContent = i18n.toPersianDigits(rm.online) + ' / ' + capTxt;
            tr.appendChild(tdOnline);

            const tdPub = document.createElement('td');
            tdPub.className = 'tabular-nums';
            tdPub.textContent = i18n.toPersianDigits(rm.publishers);
            tr.appendChild(tdPub);

            const tdState = document.createElement('td');
            const wrap = document.createElement('div');
            wrap.className = 'adm-chip-group';
            if (rm.recording) wrap.appendChild(makePill('در حال ضبط', 'is-red'));
            if (rm.locked) wrap.appendChild(makePill('قفل', 'is-amber'));
            if (!rm.recording && !rm.locked) wrap.appendChild(makePill(rm.online > 0 ? 'فعال' : 'آماده', rm.online > 0 ? 'is-green' : ''));
            tdState.appendChild(wrap);
            tr.appendChild(tdState);

            const tdAct = document.createElement('td');
            const acts = document.createElement('div');
            acts.className = 'adm-row-actions';
            const joinLink = document.createElement('a');
            joinLink.href = isSafeHref(rm.joinUrl) ? rm.joinUrl : '#';
            joinLink.target = '_blank';
            joinLink.rel = 'noopener noreferrer';
            joinLink.className = 'btn btn-sm btn-primary';
            joinLink.textContent = 'ورود';
            acts.appendChild(joinLink);
            acts.appendChild(makeBtn('کپی لینک', 'btn-ghost', 'icon-copy', function() {
                copyText(rm.joinUrl, 'لینک ورود کلاس کپی شد.');
            }));
            acts.appendChild(makeBtn('دعوت', 'btn-ghost', 'icon-link', function() {
                openInviteModal(rm.slug, rm.displayName || rm.slug);
            }));
            acts.appendChild(makeBtn('ویرایش', 'btn-ghost', 'icon-pen', async function() {
                let cls = (STATE.classes || []).find(function(c) { return c.slug === rm.slug; });
                if (!cls || !STATE.allUsers || STATE.allUsers.length === 0) {
                    await Promise.all([loadClasses(), loadAllUsers()]);
                    cls = (STATE.classes || []).find(function(c) { return c.slug === rm.slug; });
                }
                if (cls) openClassModal(cls);
                else showToast('اطلاعات کلاس یافت نشد.', 'error');
            }));
            if (rm.recording) {
                acts.appendChild(makeBtn('توقف ضبط', 'btn-danger', 'icon-stop-square', async function() {
                    if (!window.confirm('ضبط فعال این کلاس متوقف و روی دیسک ذخیره شود؟')) return;
                    try {
                        await api('POST', '/admin/api/classes/' + encodeURIComponent(rm.slug) + '/stop-recording');
                        showToast('ضبط متوقف و ذخیره شد.', 'success');
                        refreshDashboard();
                    } catch (e) { showToast(e.message, 'error'); }
                }));
            }
            acts.appendChild(makeBtn(rm.locked ? 'باز کردن' : 'قفل', 'btn-ghost', rm.locked ? 'icon-unlock' : 'icon-lock', async function() {
                try {
                    await api('POST', '/admin/api/classes/' + encodeURIComponent(rm.slug) + '/lock', { locked: !rm.locked });
                    showToast(rm.locked ? 'قفل کلاس باز شد.' : 'کلاس قفل شد.', 'success');
                    refreshDashboard();
                } catch (e) { showToast(e.message, 'error'); }
            }));
            acts.appendChild(makeBtn('تخلیه/بستن', 'btn-danger', 'icon-power', async function() {
                const msg = rm.recording
                    ? 'ضبط فعال متوقف و ذخیره می‌شود، کلاس قفل و کاربران غیر‌اپراتور خارج شوند؟'
                    : 'کلاس قفل و تمام کاربران غیر‌اپراتور خارج شوند؟';
                if (!window.confirm(msg)) return;
                try {
                    await api('POST', '/admin/api/classes/' + encodeURIComponent(rm.slug) + '/close', { includeOps: false });
                    showToast('کلاس قفل و تخلیه شد.', 'success');
                    refreshDashboard();
                } catch (e) { showToast(e.message, 'error'); }
            }));
            tdAct.appendChild(acts);
            tr.appendChild(tdAct);
            frag.appendChild(tr);
        });
        tbody.appendChild(frag);
    }

    // ------------------------------------------------------------------
    // Classes CRUD
    // ------------------------------------------------------------------
    async function loadClasses() {
        if (!STATE.authenticated) return;
        try {
            STATE.classes = await api('GET', '/admin/api/classes') || [];
            STATE.classesLoaded = true;
            renderClassesTable();
            populateClassFilterDropdown();
        } catch (err) {
            STATE.classesLoaded = false;
            if (err.status !== 401)
                showToast(err.message, 'error');
        }
    }

    function renderClassesTable() {
        const tbody = $('classes-tbody');
        tbody.replaceChildren();
        $('classes-empty').classList.toggle('invisible', STATE.classes.length > 0);
        const frag = document.createDocumentFragment();
        STATE.classes.forEach(function(cls) {
            const tr = document.createElement('tr');

            const tdName = document.createElement('td');
            const nameStrong = document.createElement('strong');
            nameStrong.textContent = cls.displayName;
            nameStrong.className = 'bidi';
            tdName.appendChild(nameStrong);
            if (cls.description) {
                const sub = document.createElement('div');
                sub.className = 'adm-muted bidi';
                sub.textContent = cls.description;
                tdName.appendChild(sub);
            }
            tr.appendChild(tdName);

            const tdSlug = document.createElement('td');
            tdSlug.className = 'adm-mono';
            tdSlug.textContent = cls.slug;
            tr.appendChild(tdSlug);

            const tdCreated = document.createElement('td');
            tdCreated.className = 'tabular-nums adm-muted';
            tdCreated.textContent = formatDateTimeFa(cls.createdAt);
            tr.appendChild(tdCreated);

            const tdMode = document.createElement('td');
            const meta = ACCESS_LABELS[cls.accessMode] || ACCESS_LABELS.open;
            tdMode.appendChild(makePill(meta.text, meta.cls));
            tr.appendChild(tdMode);

            const tdCap = document.createElement('td');
            tdCap.className = 'tabular-nums';
            tdCap.textContent = i18n.toPersianDigits(cls.online) + ' / ' + (cls.maxClients > 0 ? i18n.toPersianDigits(cls.maxClients) : '∞');
            tr.appendChild(tdCap);

            const tdFlags = document.createElement('td');
            const fg = document.createElement('div');
            fg.className = 'adm-chip-group';
            if (cls.allowRecording) fg.appendChild(makePill('ضبط', 'is-blue'));
            if (cls.guestChat) fg.appendChild(makePill('چت', ''));
            if (cls.public) fg.appendChild(makePill('عمومی', ''));
            tdFlags.appendChild(fg);
            tr.appendChild(tdFlags);

            const tdMem = document.createElement('td');
            tdMem.className = 'tabular-nums';
            tdMem.textContent = i18n.toPersianDigits(Object.keys(cls.members || {}).length) + ' کاربر';
            tr.appendChild(tdMem);

            const tdAct = document.createElement('td');
            const acts = document.createElement('div');
            acts.className = 'adm-row-actions';
            acts.appendChild(makeBtn('کپی لینک', 'btn-ghost', 'icon-copy', function() {
                copyText(cls.joinUrl, 'لینک کلاس کپی شد.');
            }));
            acts.appendChild(makeBtn('لینک دعوت', 'btn-ghost', 'icon-link', function() {
                openInviteModal(cls.slug, cls.displayName || cls.slug);
            }));
            acts.appendChild(makeBtn('ویرایش', 'btn-primary', 'icon-pen', function() { openClassModal(cls); }));
            acts.appendChild(makeBtn('کپی', 'btn-ghost', 'icon-plus', async function() {
                const nextSlug = window.prompt('شناسه انگلیسی جدید برای کپی کلاس:', cls.slug + '-copy');
                if (!nextSlug) return;
                try {
                    await api('POST', '/admin/api/classes/' + encodeURIComponent(cls.slug) + '/duplicate', {
                        slug: nextSlug.trim(), includeMembers: true,
                    });
                    showToast('کلاس با موفقیت کپی شد.', 'success');
                    loadClasses();
                } catch (e) { showToast(e.message, 'error'); }
            }));
            acts.appendChild(makeBtn('حذف', 'btn-danger', 'icon-trash', async function() {
                if (!window.confirm('کلاس «' + cls.displayName + '» حذف شود؟')) return;
                try {
                    await api('DELETE', '/admin/api/classes/' + encodeURIComponent(cls.slug));
                    showToast('کلاس حذف شد.', 'success');
                    loadClasses();
                    loadUsers();
                } catch (e) {
                    if (e.status === 409 && window.confirm('کاربرانی داخل این کلاس هستند. همگی اخراج و کلاس حذف شود؟')) {
                        try {
                            await api('DELETE', '/admin/api/classes/' + encodeURIComponent(cls.slug) + '?force=true');
                            showToast('کلاس و کاربرانش تخلیه و حذف شد.', 'success');
                            loadClasses();
                            loadUsers();
                        } catch (e2) { showToast(e2.message, 'error'); }
                    } else {
                        showToast(e.message, 'error');
                    }
                }
            }));
            tdAct.appendChild(acts);
            tr.appendChild(tdAct);
            frag.appendChild(tr);
        });
        tbody.appendChild(frag);
    }

    function openClassModal(cls) {
        STATE.editingClassSlug = cls ? cls.slug : null;
        STATE.classModalMembers = cls ? Object.assign({}, cls.members || {}) : {};
        $('class-modal-title').textContent = cls ? 'ویرایش کلاس: ' + cls.displayName : 'ایجاد کلاس جدید';
        $('cls-display').value = cls ? cls.displayName : '';
        $('cls-slug').value = cls ? cls.slug : '';
        $('cls-slug').disabled = !!cls;
        $('cls-desc').value = cls ? (cls.description || '') : '';
        $('cls-max').value = cls ? String(cls.maxClients || 0) : '100';
        $('cls-recording').checked = cls ? !!cls.allowRecording : true;
        $('cls-guest-chat').checked = cls ? !!cls.guestChat : true;
        $('cls-public').checked = cls ? !!cls.public : false;
        if ($('cls-chat-mode')) $('cls-chat-mode').value = (cls && cls.chatMode) ? cls.chatMode : 'mods-only';
        if ($('cls-allow-private-ops')) $('cls-allow-private-ops').checked = cls ? (cls.allowPrivateToOps !== false) : true;
        $('cls-guest-pw').value = '';

        const mode = cls ? cls.accessMode : 'open';
        document.querySelectorAll('input[name="cls-access"]').forEach(function(r) {
            r.checked = r.value === mode;
        });
        syncGuestPasswordVisibility();
        $('cls-member-search').value = '';
        renderClassMembersPicker('');
        $('class-modal').classList.remove('invisible');
    }

    function syncGuestPasswordVisibility() {
        const checked = document.querySelector('input[name="cls-access"]:checked');
        const mode = checked ? checked.value : 'open';
        $('cls-guest-pw-wrap').classList.toggle('invisible', mode !== 'password');
    }

    function renderClassMembersPicker(query) {
        const box = $('cls-members-list');
        box.replaceChildren();
        const q = (query || '').trim().toLowerCase();
        const filtered = STATE.allUsers.filter(function(u) {
            return !q || u.username.toLowerCase().indexOf(q) >= 0 || u.displayName.toLowerCase().indexOf(q) >= 0;
        });
        if (filtered.length === 0) {
            const p = document.createElement('p');
            p.className = 'adm-muted';
            p.textContent = 'کاربری در فهرست سراسری یافت نشد.';
            box.appendChild(p);
            return;
        }
        const frag = document.createDocumentFragment();
        filtered.forEach(function(u) {
            const row = document.createElement('div');
            row.className = 'adm-member-row';

            const lbl = document.createElement('label');
            lbl.className = 'adm-check';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = !!STATE.classModalMembers[u.username];
            const sp = document.createElement('span');
            sp.className = 'bidi';
            sp.textContent = u.displayName + ' (' + u.username + ')';
            lbl.appendChild(cb);
            lbl.appendChild(sp);

            const sel = document.createElement('select');
            sel.className = 'select';
            [['op', 'اپراتور'], ['present', 'ارائه‌دهنده'], ['message', 'کاربر عادی'], ['observe', 'شنونده']].forEach(function(pair) {
                const opt = document.createElement('option');
                opt.value = pair[0];
                opt.textContent = pair[1];
                sel.appendChild(opt);
            });
            sel.value = STATE.classModalMembers[u.username] || u.defaultRole || 'message';
            sel.disabled = !cb.checked;

            cb.addEventListener('change', function() {
                if (cb.checked) {
                    STATE.classModalMembers[u.username] = sel.value;
                    sel.disabled = false;
                } else {
                    delete STATE.classModalMembers[u.username];
                    sel.disabled = true;
                }
            });
            sel.addEventListener('change', function() {
                if (cb.checked) STATE.classModalMembers[u.username] = sel.value;
            });

            row.appendChild(lbl);
            row.appendChild(sel);
            frag.appendChild(row);
        });
        box.appendChild(frag);
    }

    // ------------------------------------------------------------------
    // Users CRUD & Bulk Import
    // ------------------------------------------------------------------
    function populateClassFilterDropdown() {
        populateClassDropdowns();
    }

    function populateClassDropdowns() {
        ['users-class-filter', 'att-group-filter', 'rec-group-filter'].forEach(function(id) {
            const sel = $(id);
            if (!sel) return;
            const current = sel.value;
            sel.replaceChildren();
            const allOpt = document.createElement('option');
            allOpt.value = '';
            allOpt.textContent = 'همه کلاس‌ها';
            sel.appendChild(allOpt);
            STATE.classes.forEach(function(cls) {
                const opt = document.createElement('option');
                opt.value = cls.slug;
                opt.textContent = cls.displayName + ' (' + cls.slug + ')';
                sel.appendChild(opt);
            });
            sel.value = current;
        });
    }

    async function loadAllUsers() {
        if (!STATE.authenticated) return;
        try {
            STATE.allUsers = await api('GET', '/admin/api/users') || [];
        } catch (err) {
            // non-fatal background refresh for class member picker
        }
    }

    async function loadUsers() {
        if (!STATE.authenticated) return;
        const q = encodeURIComponent($('users-search').value.trim());
        const role = encodeURIComponent($('users-role-filter').value);
        const cls = encodeURIComponent($('users-class-filter').value);
        try {
            STATE.users = await api('GET', '/admin/api/users?q=' + q + '&role=' + role + '&class=' + cls) || [];
            renderUsersTable();
        } catch (err) {
            if (err.status !== 401)
                showToast(err.message, 'error');
        }
    }

    function renderUsersTable() {
        const tbody = $('users-tbody');
        tbody.replaceChildren();
        $('users-empty').classList.toggle('invisible', STATE.users.length > 0);
        const frag = document.createDocumentFragment();
        STATE.users.forEach(function(u) {
            const tr = document.createElement('tr');

            const tdName = document.createElement('td');
            tdName.className = 'bidi';
            const st = document.createElement('strong');
            st.textContent = u.displayName;
            tdName.appendChild(st);
            tr.appendChild(tdName);

            const tdUser = document.createElement('td');
            tdUser.className = 'adm-mono';
            tdUser.textContent = u.username;
            tr.appendChild(tdUser);

            const tdRole = document.createElement('td');
            const rm = ROLE_LABELS[u.defaultRole] || ROLE_LABELS.message;
            tdRole.appendChild(makePill(rm.text, rm.cls));
            tr.appendChild(tdRole);

            const tdCls = document.createElement('td');
            const cg = document.createElement('div');
            cg.className = 'adm-chip-group';
            const slugs = Object.keys(u.classes || {});
            if (slugs.length === 0) {
                cg.appendChild(makePill('بدون کلاس', ''));
            } else {
                slugs.forEach(function(sl) {
                    const r = ROLE_LABELS[u.classes[sl]] || ROLE_LABELS.message;
                    cg.appendChild(makePill(sl + ' • ' + r.text, r.cls));
                });
            }
            tdCls.appendChild(cg);
            tr.appendChild(tdCls);

            const tdAct = document.createElement('td');
            const acts = document.createElement('div');
            acts.className = 'adm-row-actions';
            acts.appendChild(makeBtn('ویرایش', 'btn-primary', 'icon-pen', function() { openUserModal(u); }));
            acts.appendChild(makeBtn('حذف', 'btn-danger', 'icon-trash', async function() {
                if (!window.confirm('کاربر «' + u.displayName + '» از همه کلاس‌ها حذف شود؟')) return;
                try {
                    await api('DELETE', '/admin/api/users/' + encodeURIComponent(u.username));
                    showToast('کاربر حذف و از کلاس‌ها همگام‌سازی شد.', 'success');
                    loadAllUsers();
                    loadUsers();
                    loadClasses();
                } catch (e) { showToast(e.message, 'error'); }
            }));
            tdAct.appendChild(acts);
            tr.appendChild(tdAct);
            frag.appendChild(tr);
        });
        tbody.appendChild(frag);
    }

    function openUserModal(u) {
        STATE.editingUsername = u ? u.username : null;
        $('user-modal-title').textContent = u ? 'ویرایش کاربر: ' + u.displayName : 'افزودن کاربر جدید';
        $('usr-display').value = u ? u.displayName : '';
        $('usr-username').value = u ? u.username : '';
        $('usr-username').disabled = !!u;
        $('usr-password').value = '';
        if (typeof window['FastRoomSetPasswordVisibility'] === 'function')
            window['FastRoomSetPasswordVisibility']('usr-password', false);
        else
            $('usr-password').type = 'password';
        $('usr-password').required = !u;
        $('usr-pw-hint').textContent = u ? '(خالی = حفظ رمز قبلی)' : '(حداقل ۴ کاراکتر)';
        $('usr-role').value = u ? u.defaultRole : 'message';

        const box = $('usr-classes-list');
        box.replaceChildren();
        const assigned = u ? (u.classes || {}) : {};
        STATE.editingUserClasses = Object.assign({}, assigned);
        if (!STATE.classesLoaded) {
            const p = document.createElement('p');
            p.className = 'adm-error';
            p.textContent = 'فهرست کلاس‌ها بارگذاری نشده است؛ برای جلوگیری از حذف عضویت‌های قبلی، عضویت فعلی کاربر حفظ خواهد شد.';
            box.appendChild(p);
        } else if (STATE.classes.length === 0) {
            const p = document.createElement('p');
            p.className = 'adm-muted';
            p.textContent = 'هنوز کلاسی تعریف نشده است.';
            box.appendChild(p);
        } else {
            STATE.classes.forEach(function(cls) {
                const row = document.createElement('div');
                row.className = 'adm-member-row';
                row.dataset.slug = cls.slug;

                const lbl = document.createElement('label');
                lbl.className = 'adm-check';
                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.checked = !!assigned[cls.slug];
                const sp = document.createElement('span');
                sp.className = 'bidi';
                sp.textContent = cls.displayName + ' (' + cls.slug + ')';
                lbl.appendChild(cb);
                lbl.appendChild(sp);

                const sel = document.createElement('select');
                sel.className = 'select';
                [['op', 'اپراتور'], ['present', 'ارائه‌دهنده'], ['message', 'کاربر عادی'], ['observe', 'شنونده']].forEach(function(pair) {
                    const opt = document.createElement('option');
                    opt.value = pair[0];
                    opt.textContent = pair[1];
                    sel.appendChild(opt);
                });
                sel.value = assigned[cls.slug] || $('usr-role').value || 'message';
                sel.disabled = !cb.checked;
                cb.addEventListener('change', function() { sel.disabled = !cb.checked; });

                row.appendChild(lbl);
                row.appendChild(sel);
                box.appendChild(row);
            });
        }
        $('user-modal').classList.remove('invisible');
    }

    function openBulkModal() {
        $('bulk-file').value = '';
        $('bulk-csv').value = '';
        $('bulk-summary').textContent = '';
        $('bulk-preview-wrap').classList.add('invisible');
        $('bulk-preview-tbody').replaceChildren();
        $('bulk-commit-btn').disabled = true;

        const box = $('bulk-classes-list');
        box.replaceChildren();
        STATE.classes.forEach(function(cls) {
            const lbl = document.createElement('label');
            lbl.className = 'adm-check';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.value = cls.slug;
            const sp = document.createElement('span');
            sp.textContent = cls.displayName;
            lbl.appendChild(cb);
            lbl.appendChild(sp);
            box.appendChild(lbl);
        });
        $('bulk-modal').classList.remove('invisible');
    }

    // ------------------------------------------------------------------
    // Attendance, Recordings, Invite Links & White-Label Settings
    // ------------------------------------------------------------------
    function formatDateTimeFa(iso) {
        if (!iso) return '—';
        try {
            return new Intl.DateTimeFormat('fa-IR', {
                year: 'numeric', month: 'short', day: 'numeric',
                hour: '2-digit', minute: '2-digit',
            }).format(new Date(iso));
        } catch (e) {
            return String(iso);
        }
    }

    function formatDurationFa(sec) {
        const s = Math.max(0, Math.round(sec || 0));
        if (s < 60) return i18n.toPersianDigits(s) + ' ثانیه';
        const m = Math.floor(s / 60);
        if (m < 60) return i18n.toPersianDigits(m) + ' دقیقه';
        const h = Math.floor(m / 60);
        const rem = m % 60;
        return i18n.toPersianDigits(h) + ' ساعت' + (rem ? ' و ' + i18n.toPersianDigits(rem) + ' دقیقه' : '');
    }

    function formatBytesFa(bytes) {
        if (i18n.formatBytesFa) return i18n.formatBytesFa(bytes);
        if (!bytes) return '۰ بایت';
        return i18n.toPersianDigits(Math.round(bytes / 1024)) + ' KB';
    }

    function updateAttendanceExportHref() {
        const g = $('att-group-filter') ? $('att-group-filter').value : '';
        const q = $('att-search') ? $('att-search').value.trim() : '';
        const btn = $('att-export-btn');
        if (btn)
            btn.href = '/admin/api/attendance/export.csv?group=' + encodeURIComponent(g) + '&q=' + encodeURIComponent(q);
    }

    let attViewMode = 'log';
    let attPage = 1;
    let attPageSize = 25;
    let attTotalPages = 1;
    const ATT_STATUS_LABELS = {
        present: { text: 'حاضر', cls: 'is-green' },
        late: { text: 'با تأخیر', cls: 'is-amber' },
        absent: { text: 'غایب', cls: 'is-red' },
    };

    function renderAttendancePagination(total, page, pageSize, totalPages) {
        const bar = $('att-pagination');
        const info = $('att-page-info');
        const nums = $('att-page-numbers');
        const prevBtn = $('att-page-prev');
        const nextBtn = $('att-page-next');
        if (!bar) return;
        attPage = page;
        attTotalPages = totalPages;
        bar.classList.toggle('invisible', total === 0);
        if (total === 0) return;

        const start = (page - 1) * pageSize + 1;
        const end = Math.min(total, page * pageSize);
        if (info) {
            info.textContent = 'نمایش ' + i18n.toPersianDigits(start) + ' تا ' +
                i18n.toPersianDigits(end) + ' از ' + i18n.toPersianDigits(total) + ' رکورد';
        }
        if (prevBtn) prevBtn.disabled = page <= 1;
        if (nextBtn) nextBtn.disabled = page >= totalPages;
        if (!nums) return;
        nums.replaceChildren();

        const pages = [];
        const addPage = function(p) {
            if (p >= 1 && p <= totalPages && pages.indexOf(p) < 0)
                pages.push(p);
        };
        addPage(1);
        for (let p = page - 1; p <= page + 1; p++) addPage(p);
        addPage(totalPages);
        pages.sort(function(a, b) { return a - b; });

        let prevP = 0;
        pages.forEach(function(p) {
            if (prevP && p - prevP > 1) {
                const ell = document.createElement('span');
                ell.className = 'adm-page-ellipsis';
                ell.textContent = '…';
                nums.appendChild(ell);
            }
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'btn btn-sm tabular-nums ' + (p === page ? 'btn-primary' : 'btn-ghost');
            b.textContent = i18n.toPersianDigits(p);
            if (p === page) b.setAttribute('aria-current', 'page');
            b.addEventListener('click', function() {
                if (p === attPage) return;
                attPage = p;
                loadAttendance();
            });
            nums.appendChild(b);
            prevP = p;
        });
    }

    async function loadAttendance() {
        if (!STATE.authenticated) return;
        const g = $('att-group-filter') ? $('att-group-filter').value : '';
        const q = $('att-search') ? $('att-search').value.trim() : '';
        updateAttendanceExportHref();
        const isSummary = attViewMode === 'summary';
        if ($('att-log-wrap')) $('att-log-wrap').classList.toggle('invisible', isSummary);
        if ($('att-summary-wrap')) $('att-summary-wrap').classList.toggle('invisible', !isSummary);
        if ($('att-view-log-btn')) {
            $('att-view-log-btn').classList.toggle('btn-primary', !isSummary);
            $('att-view-log-btn').classList.toggle('btn-ghost', isSummary);
        }
        if ($('att-view-summary-btn')) {
            $('att-view-summary-btn').classList.toggle('btn-primary', isSummary);
            $('att-view-summary-btn').classList.toggle('btn-ghost', !isSummary);
        }
        const pageQs = '&paged=1&page=' + encodeURIComponent(String(attPage)) + '&pageSize=' + encodeURIComponent(String(attPageSize));
        const seq = ++attReqSeq;
        try {
            if (isSummary) {
                const payload = await api('GET', '/admin/api/attendance/summary?group=' + encodeURIComponent(g) + '&q=' + encodeURIComponent(q) + pageQs);
                if (seq !== attReqSeq) return;
                const summary = (payload && Array.isArray(payload.items)) ? payload.items : (Array.isArray(payload) ? payload : []);
                const total = (payload && typeof payload.total === 'number') ? payload.total : summary.length;
                const page = (payload && typeof payload.page === 'number') ? payload.page : 1;
                const totalPages = (payload && typeof payload.totalPages === 'number') ? payload.totalPages : 1;
                const tbody = $('att-summary-tbody');
                if (!tbody) return;
                tbody.replaceChildren();
                $('att-empty').classList.toggle('invisible', total > 0);
                renderAttendancePagination(total, page, attPageSize, totalPages);
                const frag = document.createDocumentFragment();
                summary.forEach(function(s) {
                    const tr = document.createElement('tr');
                    const c1 = document.createElement('td'); c1.className = 'adm-mono'; c1.textContent = s.group;
                    const c2 = document.createElement('td'); c2.className = 'bidi'; c2.textContent = s.displayName || s.username;
                    const c3 = document.createElement('td'); c3.className = 'adm-mono'; c3.textContent = s.username;
                    const c4 = document.createElement('td');
                    const rm = ROLE_LABELS[s.role] || { text: s.role, cls: '' };
                    c4.appendChild(makePill(rm.text, rm.cls));
                    const c5 = document.createElement('td'); c5.textContent = s.firstJoin ? formatDateTimeFa(s.firstJoin) : '—';
                    const c6 = document.createElement('td'); c6.textContent = s.active ? 'آنلاین' : (s.lastLeave ? formatDateTimeFa(s.lastLeave) : '—');
                    const c7 = document.createElement('td'); c7.className = 'tabular-nums'; c7.textContent = i18n.toPersianDigits(s.totalMinutes || 0) + ' دقیقه';
                    const c8 = document.createElement('td'); c8.className = 'tabular-nums'; c8.textContent = i18n.toPersianDigits(s.sessions || 0);
                    const c9 = document.createElement('td');
                    const sm = ATT_STATUS_LABELS[s.status] || { text: s.status, cls: '' };
                    c9.appendChild(makePill(sm.text, sm.cls));
                    tr.append(c1, c2, c3, c4, c5, c6, c7, c8, c9);
                    frag.appendChild(tr);
                });
                tbody.appendChild(frag);
                return;
            }
            const payload = await api('GET', '/admin/api/attendance?group=' + encodeURIComponent(g) + '&q=' + encodeURIComponent(q) + pageQs);
            if (seq !== attReqSeq) return;
            const rows = (payload && Array.isArray(payload.items)) ? payload.items : (Array.isArray(payload) ? payload : []);
            const total = (payload && typeof payload.total === 'number') ? payload.total : rows.length;
            const page = (payload && typeof payload.page === 'number') ? payload.page : 1;
            const totalPages = (payload && typeof payload.totalPages === 'number') ? payload.totalPages : 1;
            STATE.attendanceRows = rows;
            const tbody = $('att-tbody');
            tbody.replaceChildren();
            $('att-empty').classList.toggle('invisible', total > 0);
            renderAttendancePagination(total, page, attPageSize, totalPages);
            const frag = document.createDocumentFragment();
            rows.forEach(function(r) {
                const tr = document.createElement('tr');
                const c1 = document.createElement('td'); c1.className = 'adm-mono'; c1.textContent = r.group;
                const c2 = document.createElement('td'); c2.className = 'bidi'; c2.textContent = r.username;
                const c3 = document.createElement('td');
                const rm = ROLE_LABELS[r.role] || { text: r.role, cls: '' };
                c3.appendChild(makePill(rm.text, rm.cls));
                const c4 = document.createElement('td'); c4.textContent = formatDateTimeFa(r.joinedAt);
                const c5 = document.createElement('td'); c5.textContent = r.active ? '—' : formatDateTimeFa(r.leftAt);
                const c6 = document.createElement('td'); c6.className = 'tabular-nums'; c6.textContent = formatDurationFa(r.durationSec);
                const c7 = document.createElement('td');
                c7.appendChild(makePill(r.active ? 'آنلاین' : 'خارج‌شده', r.active ? 'is-green' : ''));
                tr.append(c1, c2, c3, c4, c5, c6, c7);
                frag.appendChild(tr);
            });
            tbody.appendChild(frag);
        } catch (err) {
            if (err.status !== 401) showToast(err.message, 'error');
        }
    }

    async function loadRecordings() {
        if (!STATE.authenticated) return;
        const g = $('rec-group-filter') ? $('rec-group-filter').value : '';
        const seq = ++recReqSeq;
        try {
            const sum = await api('GET', '/admin/api/recordings?group=' + encodeURIComponent(g));
            if (seq !== recReqSeq) return;
            const items = (sum && sum.items) || [];
            const mp4Available = !!(sum && sum.mp4Available);
            recMP4Available = mp4Available;
            const mergeJobs = (sum && sum.mergeJobs) || {};
            if ($('rec-mp4-missing'))
                $('rec-mp4-missing').classList.toggle('invisible', mp4Available);
            const presentKeys = new Set();
            items.forEach(function(it) {
                if (/\.(webm|mkv)$/i.test(it.filename)) presentKeys.add(it.group + '/' + it.filename);
            });
            Array.from(recSelectedFiles).forEach(function(key) {
                if (!presentKeys.has(key)) recSelectedFiles.delete(key);
            });
            if (recSelectedFiles.size === 0) recSelectedGroup = '';
            syncRecMergeButton(mp4Available);
            const selectAllEl = $('rec-select-all');
            if (selectAllEl) selectAllEl.checked = false;
            let hasActiveMerge = false;
            let mergePillText = '';
            let mergePillCls = 'is-amber';
            Object.keys(mergeJobs).forEach(function(slug) {
                const mj = mergeJobs[slug];
                if (!mj) return;
                if (mj.status === 'queued' || mj.status === 'merging') {
                    hasActiveMerge = true;
                    mergePillText = mj.status === 'merging' ? 'در حال ساخت ویدیوی یکپارچه (' + slug + ')...' : 'در صف ادغام (' + slug + ')...';
                    mergePillCls = 'is-amber';
                } else if (!mergePillText && mj.status === 'failed') {
                    mergePillText = 'خطای ادغام (' + slug + ')';
                    mergePillCls = 'is-red';
                }
            });
            const mergeStatusEl = $('rec-merge-status');
            if (mergeStatusEl) {
                mergeStatusEl.textContent = mergePillText;
                mergeStatusEl.className = 'adm-pill ' + mergePillCls + (mergePillText ? '' : ' invisible');
            }
            $('rec-total-files').textContent = i18n.toPersianDigits((sum && sum.totalFiles) || 0) + ' فایل';
            $('rec-total-size').textContent = formatBytesFa((sum && sum.totalBytes) || 0);
            const tbody = $('rec-tbody');
            tbody.replaceChildren();
            $('rec-empty').classList.toggle('invisible', items.length > 0);
            const frag = document.createDocumentFragment();
            let hasActiveConvert = hasActiveMerge;
            items.forEach(function(it) {
                const tr = document.createElement('tr');
                const cSel = document.createElement('td');
                const isConvertible = /\.(webm|mkv)$/i.test(it.filename);
                if (isConvertible) {
                    const cb = document.createElement('input');
                    cb.type = 'checkbox';
                    cb.setAttribute('aria-label', 'انتخاب ' + it.filename);
                    const key = it.group + '/' + it.filename;
                    cb.checked = recSelectedFiles.has(key);
                    cb.addEventListener('change', function() {
                        if (cb.checked) {
                            if (recSelectedGroup && recSelectedGroup !== it.group) {
                                cb.checked = false;
                                showToast('فقط فایل‌های یک کلاس را می‌توان با هم ادغام کرد.', 'error');
                                return;
                            }
                            recSelectedGroup = it.group;
                            recSelectedFiles.add(key);
                        } else {
                            recSelectedFiles.delete(key);
                            if (recSelectedFiles.size === 0) recSelectedGroup = '';
                        }
                        syncRecMergeButton(mp4Available);
                    });
                    cSel.appendChild(cb);
                }
                const c1 = document.createElement('td'); c1.className = 'adm-mono'; c1.textContent = it.group;
                const c2 = document.createElement('td'); c2.className = 'adm-mono'; c2.textContent = it.filename;
                const c3 = document.createElement('td'); c3.className = 'tabular-nums'; c3.textContent = formatBytesFa(it.size);
                const c4 = document.createElement('td'); c4.textContent = formatDateTimeFa(it.modTime);
                const c5 = document.createElement('td');
                const acts = document.createElement('div');
                acts.className = 'adm-row-actions';
                const dl = document.createElement('a');
                dl.href = '/admin/api/recordings/' + encodeURIComponent(it.group) + '/' + encodeURIComponent(it.filename);
                dl.className = 'btn btn-sm btn-primary';
                dl.addEventListener('click', function(ev) {
                    ev.preventDefault();
                    downloadAuthenticated(dl.href, it.filename);
                });
                dl.appendChild(makeIcon('icon-download'));
                const sp = document.createElement('span'); sp.textContent = 'دانلود'; dl.appendChild(sp);
                acts.appendChild(dl);
                if (isConvertible) {
                    if (it.mp4Status === 'queued' || it.mp4Status === 'converting') {
                        hasActiveConvert = true;
                        acts.appendChild(makePill(it.mp4Status === 'converting' ? 'در حال تبدیل...' : 'در صف MP4', 'is-amber'));
                    } else if (it.mp4Status === 'done') {
                        acts.appendChild(makePill('MP4 آماده', 'is-green'));
                    } else {
                        if (it.mp4Status === 'failed') {
                            const failPill = makePill('خطای MP4', 'is-red');
                            if (it.mp4Error) failPill.title = it.mp4Error;
                            acts.appendChild(failPill);
                        }
                        const mp4Btn = makeBtn(it.mp4Status === 'failed' ? 'تلاش مجدد MP4' : 'تبدیل به MP4', 'btn-ghost', 'icon-refresh', async function() {
                            mp4Btn.disabled = true;
                            try {
                                await api('POST', '/admin/api/recordings/' + encodeURIComponent(it.group) + '/' + encodeURIComponent(it.filename) + '/convert-mp4');
                                showToast('فایل در صف تبدیل به MP4 قرار گرفت.', 'success');
                                loadRecordings();
                            } catch (e) {
                                showToast(e.message, 'error');
                                mp4Btn.disabled = !mp4Available;
                            }
                        });
                        if (!mp4Available) {
                            mp4Btn.disabled = true;
                            mp4Btn.title = 'ابزار ffmpeg روی سرور نصب نیست';
                        }
                        acts.appendChild(mp4Btn);
                    }
                }
                if (sum && sum.s3Enabled) {
                    const s3Btn = makeBtn('انتقال به S3', 'btn-ghost', 'icon-upload', async function() {
                        if (!window.confirm('فایل «' + it.filename + '» به فضای S3/MinIO آپلود شود؟')) return;
                        s3Btn.disabled = true;
                        try {
                            const res = await api('POST', '/admin/api/recordings/' + encodeURIComponent(it.group) + '/' + encodeURIComponent(it.filename) + '/offload');
                            if (res && res.url && isSafeHref(res.url))
                                showToast('فایل با موفقیت به فضای ابری منتقل شد.', 'success');
                            else
                                showToast('فایل ضبط با موفقیت به فضای ابری منتقل شد.', 'success');
                        } catch (e) {
                            showToast(e.message, 'error');
                        } finally {
                            s3Btn.disabled = false;
                        }
                    });
                    acts.appendChild(s3Btn);
                }
                const delBtn = makeBtn('حذف', 'btn-danger', 'icon-trash', async function() {
                    if (!window.confirm('فایل ضبط «' + it.filename + '» حذف شود؟')) return;
                    try {
                        await api('DELETE', '/admin/api/recordings/' + encodeURIComponent(it.group) + '/' + encodeURIComponent(it.filename));
                        showToast('فایل ضبط حذف شد.', 'success');
                        loadRecordings();
                    } catch (e) { showToast(e.message, 'error'); }
                });
                if (it.mp4Status === 'queued' || it.mp4Status === 'converting')
                    delBtn.disabled = true;
                acts.appendChild(delBtn);
                c5.appendChild(acts);
                tr.append(cSel, c1, c2, c3, c4, c5);
                frag.appendChild(tr);
            });
            tbody.appendChild(frag);
            if (hasActiveConvert)
                scheduleRecordingsPoll();
            else
                stopRecordingsPoll();
        } catch (err) {
            if (err.status !== 401) showToast(err.message, 'error');
        }
    }

    async function openInviteModal(slug, displayName) {
        STATE.inviteClassSlug = slug;
        $('invite-modal-title').textContent = 'لینک‌های دعوت: ' + displayName;
        $('inv-username').value = '';
        $('inv-role').value = 'message';
        $('inv-hours').value = '24';
        $('inv-result-box').classList.add('invisible');
        $('invite-modal').classList.remove('invisible');
        await loadInvites(slug);
    }

    async function loadInvites(slug) {
        const seq = ++inviteReqSeq;
        try {
            const list = await api('GET', '/admin/api/invites?group=' + encodeURIComponent(slug)) || [];
            if (seq !== inviteReqSeq) return;
            const tbody = $('inv-tbody');
            tbody.replaceChildren();
            $('inv-empty').classList.toggle('invisible', list.length > 0);
            const frag = document.createDocumentFragment();
            list.forEach(function(inv) {
                const tr = document.createElement('tr');
                const c1 = document.createElement('td'); c1.className = 'bidi'; c1.textContent = inv.username || 'دلخواه (میهمان)';
                const c2 = document.createElement('td'); c2.textContent = (inv.permissions || []).join(', ') || 'observe';
                const c3 = document.createElement('td'); c3.textContent = formatDateTimeFa(inv.expires);
                const c4 = document.createElement('td');
                const acts = document.createElement('div');
                acts.className = 'adm-row-actions';
                acts.appendChild(makeBtn('کپی لینک', 'btn-ghost', 'icon-copy', function() {
                    copyText(inv.joinUrl, 'لینک دعوت کپی شد.');
                }));
                acts.appendChild(makeBtn('ابطال', 'btn-danger', 'icon-trash', async function() {
                    try {
                        await api('DELETE', '/admin/api/invites/' + encodeURIComponent(inv.token));
                        showToast('لینک دعوت ابطال شد.', 'success');
                        loadInvites(slug);
                    } catch (e) { showToast(e.message, 'error'); }
                }));
                c4.appendChild(acts);
                tr.append(c1, c2, c3, c4);
                frag.appendChild(tr);
            });
            tbody.appendChild(frag);
        } catch (err) {
            if (err.status !== 401) showToast(err.message, 'error');
        }
    }

    function applyAdminBranding(b) {
        if (!b || typeof b !== 'object') return;
        if (b.brandName) {
            document.title = 'پنل مدیریت — ' + b.brandName;
            const t = $('adm-brand-title'); if (t) t.textContent = 'پنل مدیریت ' + b.brandName;
            const f = $('adm-footer-brand'); if (f) f.textContent = b.brandName;
        }
        if (typeof window['FastRoomApplyBranding'] === 'function')
            window['FastRoomApplyBranding'](b);
    }

    // ------------------------------------------------------------------
    // Settings
    // ------------------------------------------------------------------
    async function loadSettings() {
        if (!STATE.authenticated) return;
        try {
            const s = await api('GET', '/admin/api/settings');
            $('set-global-max').value = String(typeof s.globalMaxClients === 'number' ? s.globalMaxClients : 0);
            $('set-pub-limit').value = String(s.safePublisherLimit || 4);
            $('set-base-url').value = s.publicBaseURL || '';
            if ($('set-max-per-ip')) $('set-max-per-ip').value = String(typeof s.maxConnsPerIP === 'number' ? s.maxConnsPerIP : 4);
            if ($('set-auto-downshift')) $('set-auto-downshift').value = String(typeof s.autoDownshiftThreshold === 'number' ? s.autoDownshiftThreshold : 50);
            if ($('set-show-public')) $('set-show-public').checked = !!s.showPublicRooms;
            if ($('set-auto-merge-mp4')) $('set-auto-merge-mp4').checked = s.autoMergeSessionMP4 !== false;
            if ($('set-delete-raw-merge')) $('set-delete-raw-merge').checked = !!s.deleteRawAfterMerge;
            if ($('set-auto-convert-mp4')) $('set-auto-convert-mp4').checked = !!s.autoConvertMP4;
            if ($('set-delete-after-mp4')) $('set-delete-after-mp4').checked = !!s.deleteSourceAfterMP4;
            const b = s.branding || {};
            if ($('brand-name')) $('brand-name').value = b.brandName || 'فَست‌روم';
            if ($('brand-home-title')) $('brand-home-title').value = b.homeTitle || 'فَست‌روم';
            if ($('brand-welcome')) $('brand-welcome').value = b.welcomeText || '';
            if ($('brand-color-hex')) $('brand-color-hex').value = b.primaryColor || '#0d9488';
            if ($('brand-color-picker')) $('brand-color-picker').value = b.primaryColor || '#0d9488';
            applyAdminBranding(b);
        } catch (err) {
            if (err.status !== 401)
                showToast(err.message, 'error');
        }
    }

    // ------------------------------------------------------------------
    // Event Wiring
    // ------------------------------------------------------------------
    function bindEvents() {
        $('auth-theme-btn').addEventListener('click', toggleTheme);
        $('adm-theme-btn').addEventListener('click', toggleTheme);
        $('adm-refresh-btn').addEventListener('click', loadAll);
        $('adm-logout-btn').addEventListener('click', async function() {
            try { await api('POST', '/admin/api/logout'); } catch (e) { /* ignore */ }
            STATE.authenticated = false;
            STATE.csrfToken = '';
            stopPolling();
            renderAuthView();
        });

        $('auth-form').addEventListener('submit', async function(e) {
            e.preventDefault();
            const errEl = $('auth-error');
            errEl.classList.add('invisible');
            const username = $('auth-username').value.trim();
            const password = $('auth-password').value;
            if (!STATE.initialized && password !== $('auth-password-confirm').value) {
                errEl.textContent = 'رمز عبور و تکرار آن یکسان نیستند.';
                errEl.classList.remove('invisible');
                return;
            }
            try {
                const endpoint = STATE.initialized ? '/admin/api/login' : '/admin/api/setup';
                const resp = await api('POST', endpoint, { username: username, password: password });
                STATE.initialized = true;
                STATE.authenticated = true;
                STATE.username = resp.username;
                STATE.csrfToken = resp.csrfToken;
                $('auth-password').value = '';
                $('auth-password-confirm').value = '';
                enterApp();
            } catch (err) {
                errEl.textContent = err.message;
                errEl.classList.remove('invisible');
            }
        });

        document.querySelectorAll('.adm-tab').forEach(function(btn) {
            btn.addEventListener('click', function() {
                switchTab(btn.getAttribute('data-tab'));
            });
        });

        $('dash-new-class-btn').addEventListener('click', function() { openClassModal(null); });
        $('new-class-btn').addEventListener('click', function() { openClassModal(null); });
        $('class-modal-close').addEventListener('click', function() { $('class-modal').classList.add('invisible'); });
        $('class-modal-cancel').addEventListener('click', function() { $('class-modal').classList.add('invisible'); });
        document.querySelectorAll('input[name="cls-access"]').forEach(function(r) {
            r.addEventListener('change', syncGuestPasswordVisibility);
        });
        $('cls-member-search').addEventListener('input', function() {
            renderClassMembersPicker($('cls-member-search').value);
        });
        const ROOM_PRESETS = {
            class: { max: 100, access: 'open', chat: true, recording: true, pub: false },
            webinar: { max: 500, access: 'open', chat: false, recording: true, pub: false },
            meeting: { max: 20, access: 'private', chat: true, recording: false, pub: false },
        };
        document.querySelectorAll('[data-room-preset]').forEach(function(btn) {
            btn.addEventListener('click', function() {
                const p = ROOM_PRESETS[btn.getAttribute('data-room-preset')];
                if (!p) return;
                $('cls-max').value = String(p.max);
                document.querySelectorAll('input[name="cls-access"]').forEach(function(r) {
                    r.checked = r.value === p.access;
                });
                syncGuestPasswordVisibility();
                $('cls-guest-chat').checked = p.chat;
                $('cls-recording').checked = p.recording;
                $('cls-public').checked = p.pub;
                showToast('قالب آماده روی فرم اعمال شد.', 'success');
            });
        });

        $('class-form').addEventListener('submit', async function(e) {
            e.preventDefault();
            const checked = document.querySelector('input[name="cls-access"]:checked');
            const slug = $('cls-slug').value.trim();
            const maxRaw = $('cls-max').value.trim();
            const parsedMax = parseInt(maxRaw, 10);
            if (maxRaw === '' || isNaN(parsedMax) || parsedMax < 0) {
                showToast('سقف ظرفیت کلاس نامعتبر است (عدد ۰ یا بیشتر وارد کنید).', 'error');
                return;
            }
            const payload = {
                slug: slug,
                displayName: $('cls-display').value.trim(),
                description: $('cls-desc').value.trim(),
                maxClients: parsedMax,
                accessMode: checked ? checked.value : 'open',
                guestPassword: $('cls-guest-pw').value,
                guestChat: $('cls-guest-chat').checked,
                chatMode: $('cls-chat-mode') ? $('cls-chat-mode').value : 'mods-only',
                allowPrivateToOps: $('cls-allow-private-ops') ? $('cls-allow-private-ops').checked : true,
                allowRecording: $('cls-recording').checked,
                public: $('cls-public').checked,
                members: STATE.classModalMembers,
            };
            try {
                if (STATE.editingClassSlug) {
                    await api('PUT', '/admin/api/classes/' + encodeURIComponent(STATE.editingClassSlug), payload);
                    showToast('کلاس با موفقیت به‌روزرسانی و بارگذاری مجدد شد.', 'success');
                } else {
                    await api('POST', '/admin/api/classes', payload);
                    showToast('کلاس جدید با موفقیت ساخته شد.', 'success');
                }
                $('class-modal').classList.add('invisible');
                await Promise.all([loadClasses(), loadAllUsers(), loadUsers(), refreshDashboard()]);
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        // Users modal & filters
        let searchDeb = null;
        $('users-search').addEventListener('input', function() {
            if (searchDeb) clearTimeout(searchDeb);
            searchDeb = setTimeout(loadUsers, 150);
        });
        $('users-role-filter').addEventListener('change', loadUsers);
        $('users-class-filter').addEventListener('change', loadUsers);

        if ($('auth-forgot-btn')) {
            $('auth-forgot-btn').addEventListener('click', function() {
                const h = $('auth-forgot-hint');
                if (h) h.classList.toggle('invisible');
            });
        }
        if ($('usr-gen-pw-btn')) {
            $('usr-gen-pw-btn').addEventListener('click', function() {
                const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
                const bytes = new Uint8Array(12);
                window.crypto.getRandomValues(bytes);
                let out = '';
                for (let i = 0; i < bytes.length; i++)
                    out += alphabet[bytes[i] % alphabet.length];
                const inp = $('usr-password');
                if (typeof window['FastRoomSetPasswordVisibility'] === 'function')
                    window['FastRoomSetPasswordVisibility'](inp, true);
                else
                    inp.type = 'text';
                showToast('رمز تصادفی ساخته شد؛ پس از ذخیره، آن را برای کاربر ارسال کنید.', 'info');
            });
        }
        $('new-user-btn').addEventListener('click', function() { openUserModal(null); });
        $('user-modal-close').addEventListener('click', function() { $('user-modal').classList.add('invisible'); });
        $('user-modal-cancel').addEventListener('click', function() { $('user-modal').classList.add('invisible'); });

        $('user-form').addEventListener('submit', async function(e) {
            e.preventDefault();
            const classes = Object.assign({}, STATE.editingUserClasses || {});
            if (STATE.classesLoaded) {
                document.querySelectorAll('#usr-classes-list .adm-member-row').forEach(function(row) {
                    const cb = row.querySelector('input[type="checkbox"]');
                    const sel = row.querySelector('select');
                    if (cb && cb.checked && sel) classes[row.dataset.slug] = sel.value;
                    else delete classes[row.dataset.slug];
                });
            }
            const payload = {
                username: $('usr-username').value.trim(),
                displayName: $('usr-display').value.trim(),
                password: $('usr-password').value,
                defaultRole: $('usr-role').value,
                classes: classes,
            };
            try {
                if (STATE.editingUsername) {
                    await api('PUT', '/admin/api/users/' + encodeURIComponent(STATE.editingUsername), payload);
                    showToast('کاربر به‌روزرسانی و در همه کلاس‌ها همگام‌سازی شد.', 'success');
                } else {
                    await api('POST', '/admin/api/users', payload);
                    showToast('کاربر جدید ثبت و همگام‌سازی شد.', 'success');
                }
                $('user-modal').classList.add('invisible');
                await Promise.all([loadAllUsers(), loadUsers(), loadClasses()]);
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        // Bulk import modal
        $('open-bulk-btn').addEventListener('click', openBulkModal);
        $('bulk-modal-close').addEventListener('click', function() { $('bulk-modal').classList.add('invisible'); });
        $('bulk-modal-cancel').addEventListener('click', function() { $('bulk-modal').classList.add('invisible'); });
        let parsedBulkValidRows = [];
        // Full RFC-4180 multi-line CSV parser supporting quoted fields & rejecting trailing junk
        function parseCSVRecordsClient(raw) {
            if (window['SkyroomCore'] && typeof window['SkyroomCore'].parseCSVRecordsClient === 'function')
                return window['SkyroomCore'].parseCSVRecordsClient(raw);
            return [];
        }
        function parseBulkCSVClient(raw) {
            const records = parseCSVRecordsClient(raw);
            const existing = new Set((STATE.allUsers || []).map(u => u.username));
            const seen = new Set();
            const validRoles = { op: true, present: true, message: true, observe: true };
            const rows = [];
            let validCount = 0, invalidCount = 0, seenFirst = false;
            for (let idx = 0; idx < records.length; idx++) {
                const item = records[idx];
                const rec = item.fields;
                if (rec.length === 0 || (rec.length === 1 && !rec[0].trim())) continue;
                const uname = (rec[0] || '').trim();
                if (!seenFirst) {
                    seenFirst = true;
                    if (!item.malformed && uname.toLowerCase() === 'username') continue;
                }
                const pass = (rec[1] || '').trim();
                const dname = (rec[2] || '').trim() || uname;
                const role = ((rec[3] || '').trim() || 'message').toLowerCase();
                let err = '';
                const unameLen = Array.from(uname).length;
                const passLen = Array.from(pass).length;
                if (item.malformed) err = 'ساختار کوتیشن CSV نامعتبر است';
                else if (unameLen < 2 || unameLen > 64 || uname.startsWith('.') || /[\r\n\t\x00:\/\\]/.test(uname)) err = 'نام کاربری نامعتبر است';
                else if (existing.has(uname) || seen.has(uname)) err = 'نام کاربری تکراری است';
                else if (passLen < 4 || new TextEncoder().encode(pass).length > 72) err = 'رمز عبور نامعتبر است (حداقل ۴ کاراکتر)';
                else if (!validRoles[role]) err = 'نقش نامعتبر (op / present / message / observe)';
                const valid = err === '';
                if (valid) { validCount++; seen.add(uname); } else { invalidCount++; }
                rows.push({ line: item.line, username: uname, password: pass, displayName: dname, role: role, valid: valid, error: err });
            }
            return { rows: rows, validCount: validCount, invalidCount: invalidCount };
        }
        function resetBulkPreview() {
            parsedBulkValidRows = [];
            $('bulk-summary').textContent = '';
            $('bulk-preview-wrap').classList.add('invisible');
            $('bulk-preview-tbody').replaceChildren();
            $('bulk-commit-btn').disabled = true;
        }
        $('bulk-csv').addEventListener('input', resetBulkPreview);
        $('bulk-file').addEventListener('change', function() {
            resetBulkPreview();
            const f = $('bulk-file').files && $('bulk-file').files[0];
            if (!f) return;
            const reader = new FileReader();
            reader.onload = function() {
                $('bulk-csv').value = String(reader.result || '');
                resetBulkPreview();
            };
            reader.readAsText(f, 'UTF-8');
        });
        $('bulk-preview-btn').addEventListener('click', function() {
            const res = parseBulkCSVClient($('bulk-csv').value);
            parsedBulkValidRows = res.rows.filter(r => r.valid).map(r => ({
                username: r.username, password: r.password, displayName: r.displayName, role: r.role,
            }));
            $('bulk-summary').textContent =
                'معتبر: ' + i18n.toPersianDigits(res.validCount) +
                ' | نامعتبر/تکراری: ' + i18n.toPersianDigits(res.invalidCount);
            const tbody = $('bulk-preview-tbody');
            tbody.replaceChildren();
            res.rows.forEach(function(row) {
                const tr = document.createElement('tr');
                const c1 = document.createElement('td'); c1.textContent = i18n.toPersianDigits(row.line);
                const c2 = document.createElement('td'); c2.className = 'adm-mono'; c2.textContent = row.username || '—';
                const c3 = document.createElement('td'); c3.textContent = row.displayName || '—';
                const c4 = document.createElement('td'); c4.textContent = (ROLE_LABELS[row.role] || {}).text || row.role || '—';
                const c5 = document.createElement('td');
                c5.appendChild(makePill(row.valid ? 'معتبر' : (row.error || 'خطا'), row.valid ? 'is-green' : 'is-red'));
                tr.append(c1, c2, c3, c4, c5);
                tbody.appendChild(tr);
            });
            $('bulk-preview-wrap').classList.remove('invisible');
            $('bulk-commit-btn').disabled = res.validCount === 0;
        });
        $('bulk-commit-btn').addEventListener('click', async function() {
            const targetClasses = [];
            document.querySelectorAll('#bulk-classes-list input[type="checkbox"]:checked').forEach(function(cb) {
                targetClasses.push(cb.value);
            });
            try {
                const res = await api('POST', '/admin/api/users/bulk-import', {
                    rows: parsedBulkValidRows,
                    classes: targetClasses,
                });
                showToast(i18n.toPersianDigits(res.imported) + ' کاربر با موفقیت ثبت و همگام‌سازی شدند.', 'success');
                $('bulk-modal').classList.add('invisible');
                await Promise.all([loadAllUsers(), loadUsers(), loadClasses()]);
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        // Settings, White-Label Branding, Attendance, Recordings & Invites
        let attDeb = null;
        $('att-search').addEventListener('input', function() {
            attPage = 1;
            if (attDeb) clearTimeout(attDeb);
            attDeb = setTimeout(loadAttendance, 150);
        });
        function csvCell(v) {
            const s = String(v == null ? '' : v);
            const safe = /^[=+\-@\t\r]/.test(s) ? ("'" + s) : s;
            return '"' + safe.replace(/"/g, '""') + '"';
        }
        function exportAttendanceCSVClient(rows) {
            const header = ['کلاس', 'نام کاربر', 'نقش', 'زمان ورود', 'زمان خروج', 'مدت حضور (ثانیه)', 'وضعیت'];
            const lines = [header.map(csvCell).join(',')];
            (rows || []).forEach(function(r) {
                const roleLabel = (ROLE_LABELS[r.role] || {}).text || r.role || '';
                lines.push([
                    r.group,
                    r.username,
                    roleLabel,
                    formatDateTimeFa(r.joinedAt),
                    r.active ? '' : formatDateTimeFa(r.leftAt),
                    Math.max(0, Math.round(r.durationSec || 0)),
                    r.active ? 'آنلاین' : 'خارج‌شده',
                ].map(csvCell).join(','));
            });
            const blob = new Blob(['\uFEFFsep=,\r\n' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'attendance.csv';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
        }
        function escapeHtmlCell(v) {
            if (window['SkyroomCore'] && typeof window['SkyroomCore'].escapeHtmlCell === 'function')
                return window['SkyroomCore'].escapeHtmlCell(v);
            const raw = String(v == null ? '' : v);
            const safe = /^[=+\-@\t\r]/.test(raw) ? ("'" + raw) : raw;
            return safe
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;');
        }
        function exportAttendanceXLSClient(rows) {
            if (!Array.isArray(rows) || rows.length === 0) {
                showToast('هیچ رکوردی برای خروجی گرفتن وجود ندارد.', 'warning');
                return;
            }
            const header = ['کلاس', 'نام کاربر', 'نقش', 'زمان ورود', 'زمان خروج', 'مدت حضور (دقیقه)', 'وضعیت'];
            let html = '<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" lang="fa" dir="rtl"><head><meta charset="utf-8"><style>table{border-collapse:collapse;direction:rtl;font-family:Vazirmatn,Tahoma,sans-serif;}th,td{border:1px solid #cbd5e1;padding:6px 10px;text-align:right;}th{background:#0f766e;color:#ffffff;font-weight:bold;}.txt{mso-number-format:"\\@";}</style></head><body><table><thead><tr>';
            header.forEach(function(h) { html += '<th>' + escapeHtmlCell(h) + '</th>'; });
            html += '</tr></thead><tbody>';
            rows.forEach(function(r) {
                const roleLabel = (ROLE_LABELS[r.role] || {}).text || r.role || '';
                const mins = Math.round(((r.durationSec || 0) / 60) * 10) / 10;
                const cells = [
                    { v: r.group, cls: 'txt' },
                    { v: r.username, cls: 'txt' },
                    { v: roleLabel, cls: '' },
                    { v: formatDateTimeFa(r.joinedAt), cls: 'txt' },
                    { v: r.active ? '' : formatDateTimeFa(r.leftAt), cls: 'txt' },
                    { v: mins, cls: '' },
                    { v: r.active ? 'آنلاین' : 'خارج‌شده', cls: '' },
                ];
                html += '<tr>';
                cells.forEach(function(c) {
                    html += '<td' + (c.cls ? ' class="' + c.cls + '"' : '') + '>' + escapeHtmlCell(c.v) + '</td>';
                });
                html += '</tr>';
            });
            html += '</tbody></table></body></html>';
            const blob = new Blob(['\uFEFF' + html], { type: 'application/vnd.ms-excel;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'attendance.xls';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
        }
        if ($('att-view-log-btn')) {
            $('att-view-log-btn').addEventListener('click', function() {
                attViewMode = 'log';
                attPage = 1;
                loadAttendance();
            });
        }
        if ($('att-view-summary-btn')) {
            $('att-view-summary-btn').addEventListener('click', function() {
                attViewMode = 'summary';
                attPage = 1;
                loadAttendance();
            });
        }
        if ($('att-page-size')) {
            $('att-page-size').addEventListener('change', function() {
                const n = parseInt($('att-page-size').value, 10);
                attPageSize = (!isNaN(n) && n >= 1 && n <= 200) ? n : 25;
                attPage = 1;
                loadAttendance();
            });
        }
        if ($('att-page-prev')) {
            $('att-page-prev').addEventListener('click', function() {
                if (attPage > 1) {
                    attPage--;
                    loadAttendance();
                }
            });
        }
        if ($('att-page-next')) {
            $('att-page-next').addEventListener('click', function() {
                if (attPage < attTotalPages) {
                    attPage++;
                    loadAttendance();
                }
            });
        }
        if ($('att-export-xls-btn')) {
            $('att-export-xls-btn').addEventListener('click', async function() {
                const g = $('att-group-filter') ? $('att-group-filter').value : '';
                const q = $('att-search') ? $('att-search').value.trim() : '';
                const endpoint = '/admin/api/attendance/export.xlsx?group=' + encodeURIComponent(g) + '&q=' + encodeURIComponent(q);
                try {
                    const resp = await fetch(endpoint, { credentials: 'same-origin' });
                    if (resp.status === 401) {
                        STATE.authenticated = false;
                        stopPolling();
                        renderAuthView();
                        return;
                    }
                    if (!resp.ok) throw new Error('تولید فایل اکسل ناموفق بود.');
                    const blob = await resp.blob();
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = 'attendance.xlsx';
                    document.body.appendChild(a);
                    a.click();
                    document.body.removeChild(a);
                    setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
                } catch (err) {
                    showToast(err.message, 'error');
                }
            });
        }
        $('att-export-btn').addEventListener('click', async function(ev) {
            ev.preventDefault();
            try {
                const g = $('att-group-filter') ? $('att-group-filter').value : '';
                const q = $('att-search') ? $('att-search').value.trim() : '';
                const rows = await api('GET', '/admin/api/attendance?group=' + encodeURIComponent(g) + '&q=' + encodeURIComponent(q)) || [];
                STATE.attendanceRows = rows;
                exportAttendanceCSVClient(rows);
            } catch (err) {
                if (err.status !== 401) showToast(err.message, 'error');
            }
        });
        if ($('att-print-btn')) {
            $('att-print-btn').addEventListener('click', function() { window.print(); });
        }
        $('att-group-filter').addEventListener('change', function() {
            attPage = 1;
            loadAttendance();
        });
        $('att-clear-btn').addEventListener('click', async function() {
            if (!window.confirm('تاریخچه خروج‌های ثبت‌شده پاک شود؟')) return;
            const g = $('att-group-filter').value;
            try {
                await api('DELETE', '/admin/api/attendance?group=' + encodeURIComponent(g));
                showToast('تاریخچه حضور و غیاب پاکسازی شد.', 'success');
                attPage = 1;
                loadAttendance();
            } catch (err) { showToast(err.message, 'error'); }
        });

        $('rec-group-filter').addEventListener('change', loadRecordings);
        $('rec-refresh-btn').addEventListener('click', loadRecordings);
        if ($('rec-select-all')) {
            $('rec-select-all').addEventListener('change', function() {
                const checked = !!$('rec-select-all').checked;
                recSelectedFiles.clear();
                recSelectedGroup = '';
                document.querySelectorAll('#rec-tbody input[type="checkbox"]').forEach(function(el) {
                    const cb = /** @type {HTMLInputElement} */(el);
                    const tr = cb.closest('tr');
                    const grp = tr && tr.children[1] ? tr.children[1].textContent : '';
                    const fn = tr && tr.children[2] ? tr.children[2].textContent : '';
                    if (checked && grp && fn) {
                        if (!recSelectedGroup) recSelectedGroup = grp;
                        if (grp === recSelectedGroup) {
                            cb.checked = true;
                            recSelectedFiles.add(grp + '/' + fn);
                        } else {
                            cb.checked = false;
                        }
                    } else {
                        cb.checked = false;
                    }
                });
                syncRecMergeButton(recMP4Available);
            });
        }
        if ($('rec-merge-btn')) {
            $('rec-merge-btn').addEventListener('click', async function() {
                if (!recSelectedGroup || recSelectedFiles.size === 0) return;
                const files = Array.from(recSelectedFiles).map(function(k) {
                    return k.slice(recSelectedGroup.length + 1);
                });
                $('rec-merge-btn').disabled = true;
                try {
                    const res = await api('POST', '/admin/api/recordings/' + encodeURIComponent(recSelectedGroup) + '/merge-mp4', { files: files });
                    showToast('ویدیوی یکپارچه در صف ساخت قرار گرفت: ' + (res.outputFilename || ''), 'success');
                    recSelectedFiles.clear();
                    recSelectedGroup = '';
                    loadRecordings();
                } catch (e) {
                    showToast(e.message, 'error');
                    syncRecMergeButton(recMP4Available);
                }
            });
        }

        $('invite-modal-close').addEventListener('click', function() { $('invite-modal').classList.add('invisible'); });
        $('invite-modal-done').addEventListener('click', function() { $('invite-modal').classList.add('invisible'); });
        $('inv-result-copy').addEventListener('click', function() {
            copyText($('inv-result-url').textContent || '', 'لینک دعوت کپی شد.');
        });
        $('invite-form').addEventListener('submit', async function(e) {
            e.preventDefault();
            if (!STATE.inviteClassSlug) return;
            try {
                const inv = await api('POST', '/admin/api/invites', {
                    group: STATE.inviteClassSlug,
                    username: $('inv-username').value.trim(),
                    role: $('inv-role').value,
                    expiresHours: parseInt($('inv-hours').value, 10) || 24,
                });
                $('inv-result-url').textContent = inv.joinUrl;
                $('inv-result-box').classList.remove('invisible');
                showToast('لینک دعوت ساخته شد.', 'success');
                loadInvites(STATE.inviteClassSlug);
            } catch (err) { showToast(err.message, 'error'); }
        });

        $('brand-color-picker').addEventListener('input', function() {
            $('brand-color-hex').value = $('brand-color-picker').value;
        });
        $('brand-color-hex').addEventListener('input', function() {
            if (/^#[0-9a-fA-F]{6}$/.test($('brand-color-hex').value.trim()))
                $('brand-color-picker').value = $('brand-color-hex').value.trim();
        });
        document.querySelectorAll('[data-brand-preset]').forEach(function(btn) {
            btn.addEventListener('click', function() {
                const hex = btn.getAttribute('data-brand-preset');
                if (hex) {
                    $('brand-color-hex').value = hex;
                    $('brand-color-picker').value = hex;
                }
            });
        });

        $('settings-form').addEventListener('submit', async function(e) {
            e.preventDefault();
            try {
                const maxRaw = $('set-global-max').value.trim();
                const pubRaw = $('set-pub-limit').value.trim();
                const parsedMax = parseInt(maxRaw, 10);
                const parsedPub = parseInt(pubRaw, 10);
                if (maxRaw === '' || isNaN(parsedMax) || parsedMax < 0) {
                    showToast('سقف کل کاربران نامعتبر است.', 'error');
                    return;
                }
                if (pubRaw === '' || isNaN(parsedPub) || parsedPub < 1) {
                    showToast('حد هشدار استریم‌های هم‌زمان نامعتبر است (حداقل ۱).', 'error');
                    return;
                }
                const ipRaw = $('set-max-per-ip') ? $('set-max-per-ip').value.trim() : '4';
                const parsedIP = parseInt(ipRaw, 10);
                if (ipRaw === '' || isNaN(parsedIP) || parsedIP < 0 || parsedIP > 1000) {
                    showToast('سقف اتصال برای هر IP نامعتبر است.', 'error');
                    return;
                }
                const dsRaw = $('set-auto-downshift') ? $('set-auto-downshift').value.trim() : '50';
                const parsedDS = parseInt(dsRaw, 10);
                if (dsRaw === '' || isNaN(parsedDS) || parsedDS < 0 || parsedDS > 5000) {
                    showToast('آستانه کاهش خودکار کیفیت نامعتبر است.', 'error');
                    return;
                }
                const saved = await api('PUT', '/admin/api/settings', {
                    globalMaxClients: parsedMax,
                    safePublisherLimit: parsedPub,
                    publicBaseURL: $('set-base-url').value.trim(),
                    maxConnsPerIP: parsedIP,
                    autoDownshiftThreshold: parsedDS,
                    showPublicRooms: !!($('set-show-public') && $('set-show-public').checked),
                    autoConvertMP4: !!($('set-auto-convert-mp4') && $('set-auto-convert-mp4').checked),
                    deleteSourceAfterMP4: !!($('set-delete-after-mp4') && $('set-delete-after-mp4').checked),
                    autoMergeSessionMP4: $('set-auto-merge-mp4') ? !!$('set-auto-merge-mp4').checked : true,
                    deleteRawAfterMerge: !!($('set-delete-raw-merge') && $('set-delete-raw-merge').checked),
                    branding: {
                        brandName: $('brand-name').value.trim(),
                        homeTitle: $('brand-home-title').value.trim(),
                        welcomeText: $('brand-welcome').value.trim(),
                        primaryColor: $('brand-color-hex').value.trim(),
                    },
                });
                applyAdminBranding(saved.branding);
                showToast('تنظیمات و برندینگ ذخیره و فوراً اعمال شد.', 'success');
                refreshDashboard();
            } catch (err) {
                showToast(err.message, 'error');
            }
        });
        $('pw-form').addEventListener('submit', async function(e) {
            e.preventDefault();
            if ($('pw-new').value !== $('pw-new-confirm').value) {
                showToast('رمز جدید و تکرار آن مطابقت ندارند.', 'error');
                return;
            }
            try {
                await api('POST', '/admin/api/change-password', {
                    currentPassword: $('pw-current').value,
                    newPassword: $('pw-new').value,
                });
                $('pw-form').reset();
                showToast('رمز عبور سوپرادمین با موفقیت تغییر یافت.', 'success');
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        // Pause polling/SSE when tab hidden; restart SSE cleanly when returning
        document.addEventListener('visibilitychange', function() {
            if (document.hidden) {
                stopPolling();
            } else if (STATE.authenticated && STATE.activeTab === 'dashboard') {
                refreshDashboard();
                if (!STATE.eventSource)
                    startPolling();
            }
        });
        document.addEventListener('keydown', function(e) {
            if (e.key === 'Escape') {
                $('class-modal').classList.add('invisible');
                $('user-modal').classList.add('invisible');
                $('bulk-modal').classList.add('invisible');
                $('invite-modal').classList.add('invisible');
            }
        });
    }

    bindEvents();
    bootstrap();
})();
