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

    function applyBranding(b) {
        if (!b || typeof b !== 'object')
            return;
        window['FastRoomBranding'] = b;
        var rgb = hexToRgb(b.primaryColor);
        if (rgb) {
            var root = document.documentElement.style;
            root.setProperty('--primary', b.primaryColor);
            root.setProperty('--primary-hover', darkenHex(b.primaryColor, 0.84));
            root.setProperty('--primary-soft', 'rgba(' + rgb.r + ', ' + rgb.g + ', ' + rgb.b + ', 0.16)');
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

    if (typeof fetch === 'function') {
        fetch('/branding.json', { credentials: 'same-origin' })
            .then(function(r) { return r.ok ? r.json() : null; })
            .then(function(data) { if (data) applyBranding(data); })
            .catch(function() { /* keep defaults */ });
    }
})();
