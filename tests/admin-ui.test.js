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
    assert.doesNotMatch(html, /https?:\/\//i);
    assert.doesNotMatch(html, /\bstyle="/i);
    assert.doesNotMatch(html, /<style\b/i);
    assert.doesNotMatch(html, /\bon[a-z]+="/i);
    assert.doesNotMatch(html, /data:image/i);
    assert.doesNotMatch(html, /fontawesome/i);

    const requiredIds = [
        'auth-view', 'auth-form', 'auth-username', 'auth-password',
        'admin-app', 'tab-dashboard', 'tab-classes', 'tab-users', 'tab-settings',
        'cap-gauge-bar', 'cap-total-text', 'pub-count-text', 'pub-warning-banner',
        'health-ram-text', 'health-cpu-text', 'health-goroutines-text', 'health-uptime-text',
        'rooms-tbody', 'classes-tbody', 'users-tbody',
        'class-modal', 'user-modal', 'bulk-modal', 'settings-form', 'pw-form',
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

test('admin-ui: JS avoids innerHTML and sends required CSRF/security headers', () => {
    const js = read('static/admin/admin.js');
    assert.doesNotMatch(js, /\.innerHTML\s*=/, 'avoid innerHTML to prevent XSS');
    assert.match(js, /X-Requested-With/);
    assert.match(js, /SkyroomAdmin/);
    assert.match(js, /X-CSRF-Token/);
    assert.match(js, /visibilitychange/);
});

test('admin-ui: HTML pattern attributes compile cleanly under RegExp v-mode', () => {
    const html = read('static/admin/index.html');
    for (const m of html.matchAll(/\bpattern="([^"]+)"/g)) {
        assert.doesNotThrow(() => new RegExp(`^(?:${m[1]})$`, 'v'), `Invalid v-mode pattern: ${m[1]}`);
    }
});
