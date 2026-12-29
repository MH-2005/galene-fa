'use strict';

(function() {
    /** @type {any} */
    const i18n = window['SkyroomI18n'] || {
        toPersianDigits: function(v) { return String(v); },
        formatCount: function(n) { return n + ' نفر'; },
        translateError: function(e) { return String(e); },
    };

    function syncThemeIcon() {
        const useEl = document.getElementById('theme-toggle-icon');
        if (!useEl)
            return;
        const theme = document.documentElement.getAttribute('data-theme') || 'dark';
        useEl.setAttribute('href', theme === 'dark' ? '/icons.svg#icon-sun' : '/icons.svg#icon-moon');
    }

    const themeBtn = document.getElementById('theme-toggle');
    if (themeBtn) {
        syncThemeIcon();
        themeBtn.addEventListener('click', function() {
            const current = document.documentElement.getAttribute('data-theme') || 'dark';
            const next = current === 'dark' ? 'light' : 'dark';
            document.documentElement.setAttribute('data-theme', next);
            try {
                window.localStorage.setItem('fastroom.theme', next);
            } catch (e) {
                // ignore storage errors
            }
            syncThemeIcon();
        });
    }

    let publicRoomsLoaded = false;
    function applyBrandingToPortal(b) {
        if (!b || typeof b !== 'object')
            return;
        if (b.brandName) {
            document.title = b.brandName + ' — ورود به اتاق جلسه';
            const fb = document.getElementById('footer-brand');
            if (fb) fb.textContent = b.brandName;
        }
        if (b.homeTitle) {
            const t = document.getElementById('title');
            if (t) t.textContent = b.homeTitle;
        }
        if (b.welcomeText) {
            const w = document.getElementById('welcome-text');
            if (w) w.textContent = b.welcomeText;
        }
        const div = document.getElementById('public-groups');
        if (b.showPublicRooms === true) {
            if (!publicRoomsLoaded) {
                publicRoomsLoaded = true;
                listPublicGroups();
            }
        } else if (div) {
            div.classList.remove('groups');
            div.classList.add('nogroups');
        }
    }
    if (window['FastRoomBranding'])
        applyBrandingToPortal(window['FastRoomBranding']);
    document.addEventListener('fastroom:branding', function(ev) {
        applyBrandingToPortal(/** @type {CustomEvent} */(ev).detail);
    });

    let clearErrorTimeout = null;

    function clearError() {
        if (clearErrorTimeout != null) {
            clearTimeout(clearErrorTimeout);
            clearErrorTimeout = null;
        }
        const p = document.getElementById('errormessage');
        if (p)
            p.textContent = '';
    }

    function displayError(message) {
        clearError();
        const p = document.getElementById('errormessage');
        if (p)
            p.textContent = message;
        clearErrorTimeout = setTimeout(clearError, 4000);
    }

    const form = document.getElementById('groupform');
    if (form) {
        form.onsubmit = async function(e) {
            e.preventDefault();
            clearError();
            const groupinput = /** @type {HTMLInputElement} */(document.getElementById('group'));
            const button = /** @type {HTMLButtonElement} */(document.getElementById('submitbutton'));

            const raw = groupinput.value.trim().replace(/^\/+|\/+$/g, '');
            if (raw === '') {
                displayError('لطفاً نام اتاق را وارد کنید.');
                return;
            }
            const encoded = raw.split('/').map(encodeURIComponent).join('/');
            const url = '/group/' + encoded + '/';
            const statusUrl = url + '.status';

            try {
                groupinput.disabled = true;
                button.disabled = true;
                const resp = await fetch(statusUrl, { method: 'HEAD' });
                if (!resp.ok) {
                    if (resp.status === 404)
                        displayError('اتاقی با این نام پیدا نشد.');
                    else
                        displayError('خطای سرور: ' + i18n.toPersianDigits(resp.status));
                    return;
                }
            } catch (err) {
                displayError(i18n.translateError(err));
                return;
            } finally {
                groupinput.disabled = false;
                button.disabled = false;
            }

            location.href = url;
        };
    }

    async function listPublicGroups() {
        const div = document.getElementById('public-groups');
        const listEl = document.getElementById('public-groups-list');
        if (!div || !listEl)
            return;

        let groups;
        try {
            const r = await fetch('/public-groups.json');
            if (!r.ok)
                throw new Error(String(r.status));
            groups = await r.json();
        } catch (err) {
            publicRoomsLoaded = false;
            listEl.textContent = 'امکان دریافت فهرست اتاق‌ها وجود ندارد.';
            div.classList.remove('nogroups');
            div.classList.add('groups');
            return;
        }

        if (!Array.isArray(groups) || groups.length === 0) {
            div.classList.remove('groups');
            div.classList.add('nogroups');
            return;
        }

        div.classList.remove('nogroups');
        div.classList.add('groups');
        listEl.replaceChildren();

        const frag = document.createDocumentFragment();
        for (let i = 0; i < groups.length; i++) {
            const group = groups[i];
            const item = document.createElement('a');
            item.className = 'portal-group-item';
            item.href = group.location;

            const info = document.createElement('div');
            info.className = 'portal-group-info';

            const name = document.createElement('span');
            name.className = 'portal-group-name';
            name.textContent = group.displayName || group.name;
            info.appendChild(name);

            if (group.description) {
                const desc = document.createElement('span');
                desc.className = 'portal-group-desc';
                desc.textContent = group.description;
                info.appendChild(desc);
            }
            item.appendChild(info);

            const meta = document.createElement('span');
            meta.className = 'portal-group-meta tabular-nums';
            if (group.redirect) {
                meta.textContent = 'خارجی';
            } else {
                const count = typeof group.clientCount === 'number' ? group.clientCount : 0;
                if (group.locked) {
                    meta.classList.add('is-locked');
                    meta.textContent = i18n.formatCount(count) + ' • قفل';
                } else {
                    meta.textContent = i18n.formatCount(count);
                }
            }
            item.appendChild(meta);
            frag.appendChild(item);
        }
        listEl.appendChild(frag);
    }

    // Public rooms list stays hidden by default unless enabled in Admin Settings (branding.showPublicRooms === true).
})();
