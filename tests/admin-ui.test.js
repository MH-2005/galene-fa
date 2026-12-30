'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('admin-ui: HTML is RTL Persian, CSP-safe, zero CDN, and has all required views', () => {
    const html = read('static/admin/index.html');
    assert.match(html, /lang="fa"/);
    assert.match(html, /dir="rtl"/);
    assert.doesNotMatch(html, /<(?:script|link|img|video|audio|source|iframe|embed|object)\b[^>]*(?:src|href|data)\s*=\s*["']?https?:\/\//i);
    assert.doesNotMatch(html, /\bstyle="/i);
    assert.doesNotMatch(html, /<style\b/i);
    assert.doesNotMatch(html, /\bon[a-z]+="/i);
    assert.doesNotMatch(html, /data:image/i);
    assert.doesNotMatch(html, /fontawesome/i);

    const requiredIds = [
        'auth-view', 'auth-form', 'auth-username', 'auth-password',
        'admin-app', 'tab-dashboard', 'tab-classes', 'tab-users', 'tab-attendance', 'tab-recordings', 'tab-settings',
        'cap-gauge-bar', 'cap-total-text', 'pub-count-text', 'pub-warning-banner',
        'health-ram-text', 'health-cpu-text', 'health-goroutines-text', 'health-uptime-text',
        'rooms-tbody', 'classes-tbody', 'users-tbody', 'att-tbody', 'rec-tbody', 'inv-tbody',
        'class-modal', 'user-modal', 'bulk-modal', 'invite-modal', 'settings-form', 'pw-form',
        'brand-name', 'brand-home-title', 'brand-welcome', 'brand-color-picker', 'brand-color-hex',
    ];
    for (const id of requiredIds) {
        assert.ok(html.includes(`id="${id}"`), `Missing required element id="${id}"`);
    }
});

test('admin-ui: CSS is self-contained with zero external URLs or data URIs', () => {
    const css = read('static/admin/admin.css');
    assert.doesNotMatch(css, /https?:\/\//i);
    assert.doesNotMatch(css, /data:image/i);
});

test('admin-ui: all SVG icon references exist in static/icons.svg', () => {
    const svg = read('static/icons.svg');
    const defined = new Set([...svg.matchAll(/<symbol\s+id="([^"]+)"/g)].map(m => m[1]));
    for (const rel of ['static/admin/index.html', 'static/admin/admin.js']) {
        const text = read(rel);
        for (const m of text.matchAll(/\/icons\.svg#([a-z0-9-]+)/g)) {
            assert.ok(defined.has(m[1]), `Missing icon #${m[1]} referenced in ${rel}`);
        }
    }
});

test('admin-ui: JS avoids unsafe HTML sinks and sends required CSRF/security headers', () => {
    const js = read('static/admin/admin.js');
    assert.doesNotMatch(js, /\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML\s*\(/, 'avoid unsafe HTML sinks to prevent XSS');
    assert.match(js, /X-Requested-With/);
    assert.match(js, /FastRoomAdmin/);
    assert.match(js, /X-CSRF-Token/);
    assert.match(js, /visibilitychange/);
});

test('admin-ui: external anchor hrefs only allow mr-hk.ir', () => {
    const html = read('static/admin/index.html');
    for (const m of html.matchAll(/<a\b[^>]*\bhref="(https?:\/\/[^"]+)"/gi)) {
        const u = new URL(m[1]);
        assert.ok(u.hostname === 'mr-hk.ir' || u.hostname.endsWith('.mr-hk.ir'),
            `Unexpected external link in admin HTML: ${m[1]}`);
    }
});

test('admin-ui: HTML pattern attributes compile cleanly in strict unicode/v-compatible mode', () => {
    const html = read('static/admin/index.html');
    for (const m of html.matchAll(/\bpattern="([^"]+)"/g)) {
        const pat = m[1];
        assert.doesNotThrow(() => new RegExp(`^(?:${pat})$`, 'u'), `Invalid unicode pattern: ${pat}`);
        // Node 18 lacks RegExp 'v' flag; manually ensure '-' inside [...] is escaped unless between valid endpoints
        for (const cls of pat.matchAll(/\[([^\]]+)\]/g)) {
            const body = cls[1];
            for (let i = 0; i < body.length; i++) {
                if (body[i] === '\\') { i++; continue; }
                if (body[i] === '-') {
                    assert.ok(i > 0 && i < body.length - 1, `Unescaped leading/trailing '-' in pattern class [${body}]`);
                    assert.ok(body[i - 1] !== '-' && body[i + 1] !== '-', `Unescaped '-' in pattern class [${body}]`);
                    // If preceding char is escaped or following char is non-range, reject
                    const prev = body[i - 1];
                    const next = body[i + 1];
                    assert.ok(/[a-zA-Z0-9]/.test(prev) && /[a-zA-Z0-9]/.test(next) && prev.charCodeAt(0) <= next.charCodeAt(0),
                        `Unescaped '-' outside range in pattern class [${body}]`);
                }
            }
        }
    }
});
