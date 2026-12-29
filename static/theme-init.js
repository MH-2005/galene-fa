'use strict';

(function() {
    function readMigrated(newKey, oldKey) {
        try {
            var val = window.localStorage.getItem(newKey);
            if (val !== null)
                return val;
            var legacy = window.localStorage.getItem(oldKey);
            if (legacy !== null) {
                window.localStorage.setItem(newKey, legacy);
                window.localStorage.removeItem(oldKey);
                return legacy;
            }
        } catch (e) {
            // ignore storage errors
        }
        return null;
    }

    function hexToRgb(hex) {
        var m = /^#([0-9a-f]{6})$/i.exec(String(hex || '').trim());
        if (!m)
            return null;
        var n = parseInt(m[1], 16);
        return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
    }

    function darkenHex(hex, factor) {
        var rgb = hexToRgb(hex);
        if (!rgb)
            return hex;
        var toHex = function(v) {
            return Math.max(0, Math.min(255, Math.round(v * factor))).toString(16).padStart(2, '0');
        };
        return '#' + toHex(rgb.r) + toHex(rgb.g) + toHex(rgb.b);
    }

    var activeBrandRgb = null;

    function syncPrimarySoft() {
        if (!activeBrandRgb)
            return;
        var isLight = document.documentElement.getAttribute('data-theme') === 'light';
        var alpha = isLight ? '0.11' : '0.16';
        document.documentElement.style.setProperty(
            '--primary-soft',
            'rgba(' + activeBrandRgb.r + ', ' + activeBrandRgb.g + ', ' + activeBrandRgb.b + ', ' + alpha + ')'
        );
    }

    function applyBranding(b) {
        if (!b || typeof b !== 'object')
            return;
        window['FastRoomBranding'] = b;
        var rgb = hexToRgb(b.primaryColor);
        if (rgb) {
            activeBrandRgb = rgb;
            var root = document.documentElement.style;
            root.setProperty('--primary', b.primaryColor);
            root.setProperty('--primary-hover', darkenHex(b.primaryColor, 0.84));
            syncPrimarySoft();
        }
        try {
            document.dispatchEvent(new CustomEvent('fastroom:branding', { detail: b }));
        } catch (e) {
            // ignore legacy browsers
        }
    }

    var saved = readMigrated('fastroom.theme', 'skyroom.theme');
    var theme = (saved === 'light' || saved === 'dark') ? saved : 'dark';
    document.documentElement.setAttribute('data-theme', theme);
    window['FastRoomReadStorage'] = readMigrated;
    window['FastRoomApplyBranding'] = applyBranding;

    if (typeof MutationObserver === 'function') {
        new MutationObserver(function() {
            syncPrimarySoft();
            syncToggleButtons();
        }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    }

    function syncToggleButtons() {
        var cur = document.documentElement.getAttribute('data-theme') || 'dark';
        var href = cur === 'dark' ? '/icons.svg#icon-sun' : '/icons.svg#icon-moon';
        var nodes = document.querySelectorAll('[data-theme-toggle] use');
        for (var i = 0; i < nodes.length; i++)
            nodes[i].setAttribute('href', href);
    }

    function setPasswordVisibility(inputOrId, show) {
        var inp = typeof inputOrId === 'string' ? document.getElementById(inputOrId) : inputOrId;
        if (!inp) return false;
        var reveal = !!show;
        inp.type = reveal ? 'text' : 'password';
        var id = inp.id;
        if (id) {
            var btns = document.querySelectorAll('[data-pw-toggle="' + id + '"]');
            var label = reveal ? 'مخفی کردن رمز عبور' : 'نمایش رمز عبور';
            var iconHref = reveal ? '/icons.svg#icon-eye-off' : '/icons.svg#icon-eye';
            for (var i = 0; i < btns.length; i++) {
                btns[i].setAttribute('aria-pressed', reveal ? 'true' : 'false');
                btns[i].setAttribute('title', label);
                btns[i].setAttribute('aria-label', label);
                var useEl = btns[i].querySelector('use');
                if (useEl) useEl.setAttribute('href', iconHref);
            }
        }
        return reveal;
    }

    window.FastRoomSetPasswordVisibility = setPasswordVisibility;

    function wirePasswordToggles() {
        var btns = document.querySelectorAll('[data-pw-toggle]');
        for (var i = 0; i < btns.length; i++) {
            btns[i].addEventListener('click', function() {
                var targetId = this.getAttribute('data-pw-toggle');
                var inp = targetId ? document.getElementById(targetId) : null;
                if (!inp) return;
                setPasswordVisibility(inp, inp.type === 'password');
            });
        }
    }

    function wireThemeToggles() {
        var buttons = document.querySelectorAll('[data-theme-toggle]');
        for (var i = 0; i < buttons.length; i++) {
            buttons[i].addEventListener('click', function() {
                var cur = document.documentElement.getAttribute('data-theme') || 'dark';
                var next = cur === 'dark' ? 'light' : 'dark';
                document.documentElement.setAttribute('data-theme', next);
                try { window.localStorage.setItem('fastroom.theme', next); } catch (e) { /* ignore */ }
                syncToggleButtons();
            });
        }
        syncToggleButtons();
        wirePasswordToggles();
    }

    if (document.readyState === 'loading')
        document.addEventListener('DOMContentLoaded', wireThemeToggles);
    else
        wireThemeToggles();

    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
        window.addEventListener('load', function() {
            navigator.serviceWorker.register('/sw.js').catch(function() { /* non-fatal */ });
        });
    }

    if (typeof fetch === 'function') {
        fetch('/branding.json', { credentials: 'same-origin' })
            .then(function(r) { return r.ok ? r.json() : null; })
            .then(function(data) { if (data) applyBranding(data); })
            .catch(function() { /* keep defaults */ });
    }
})();
