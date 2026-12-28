'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const HTML_FILES = [
    'static/index.html',
    'static/galene.html',
    'static/404.html',
    'static/change-password.html',
    'static/stats.html',
];

const CSS_FILES = [
    'static/common.css',
    'static/skyroom.css',
    'static/mainpage.css',
    'static/404.css',
    'static/change-password.css',
];

test('static: all HTML pages are RTL Persian, CSP-safe, and free of external CDNs', () => {
    for (const rel of HTML_FILES) {
        const html = read(rel);
        assert.match(html, /lang="fa"/, `${rel} must declare lang="fa"`);
        assert.match(html, /dir="rtl"/, `${rel} must declare dir="rtl"`);
        assert.doesNotMatch(html, /<(?:script|link|img|video|audio|source|iframe|embed|object)\b[^>]*(?:src|href|data)\s*=\s*["']?https?:\/\//i, `${rel} must not load external CDN resources`);
        // Only allow mr-hk.ir author link in <a href="...">
        for (const m of html.matchAll(/<a\b[^>]*href\s*=\s*["'](https?:\/\/[^"']+)["']/gi)) {
            assert.match(m[1], /^https:\/\/mr-hk\.ir\/?$/i, `${rel} has unexpected external anchor URL: ${m[1]}`);
        }
        assert.doesNotMatch(html, /\bstyle="/i, `${rel} must not contain inline style attributes (CSP)`);
        assert.doesNotMatch(html, /<style\b/i, `${rel} must not contain inline <style> tags (CSP)`);
        assert.doesNotMatch(html, /\bon[a-z]+="/i, `${rel} must not contain inline event handlers (CSP)`);
        assert.doesNotMatch(html, /fontawesome/i, `${rel} must not reference FontAwesome`);
        assert.doesNotMatch(html, /contextual\.js/i, `${rel} must not load contextual.js`);
        assert.doesNotMatch(html, /data:image/i, `${rel} must not use data:image URLs (CSP)`);
    }
});

test('static: all CSS files are self-contained with local Vazirmatn font', () => {
    for (const rel of CSS_FILES) {
        const css = read(rel);
        assert.doesNotMatch(css, /https?:\/\//i, `${rel} must not load remote resources`);
        assert.doesNotMatch(css, /data:image/i, `${rel} must not embed data:image URIs (CSP)`);
    }
    const common = read('static/common.css');
    assert.match(common, /\/fonts\/Vazirmatn-Variable\.woff2/);
    assert.equal(fs.existsSync(path.join(ROOT, 'static/fonts/Vazirmatn-Variable.woff2')), true);
});

test('static: every /icons.svg#id reference exists in static/icons.svg', () => {
    const svg = read('static/icons.svg');
    const defined = new Set([...svg.matchAll(/<symbol\s+id="([^"]+)"/g)].map(m => m[1]));
    assert.ok(defined.size >= 50, 'icons.svg should define sprite symbols');

    const scanTargets = [
        ...HTML_FILES,
        ...fs.readdirSync(path.join(ROOT, 'static'))
            .filter(f => f.endsWith('.js') && f !== 'protocol.js' && f !== 'filter.js' && f !== 'camera-test.js' && f !== 'management.js' && f !== 'background-blur-worker.js')
            .map(f => 'static/' + f),
    ];

    for (const rel of scanTargets) {
        const text = read(rel);
        for (const m of text.matchAll(/\/icons\.svg#([a-z0-9-]+)/g)) {
            assert.ok(defined.has(m[1]), `Missing icon #${m[1]} referenced in ${rel}`);
        }
    }
});

test('config: groups/seminar.json.example exists and matches Galene schema', () => {
    const p = path.join(ROOT, 'groups/seminar.json.example');
    assert.equal(fs.existsSync(p), true, 'groups/seminar.json.example must exist');
    const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
    const allowedKeys = new Set([
        'displayName', 'description', 'contact', 'comment', 'public', 'redirect',
        'max-clients', 'max-history-age', 'expires', 'not-before', 'allow-recording',
        'unrestricted-tokens', 'auto-subgroups', 'autolock', 'autokick',
        'users', 'wildcard-user', 'authKeys', 'authServer', 'authPortal', 'codecs',
    ]);
    for (const k of Object.keys(obj)) {
        assert.ok(allowedKeys.has(k), `Unknown Galene Description key: ${k}`);
    }
    assert.equal(obj['allow-recording'], true);
    assert.equal(obj['autokick'], false);
    assert.ok(obj['wildcard-user'], 'wildcard-user must be configured for guest entry');
    assert.equal(obj['wildcard-user'].password.type, 'wildcard');
    assert.equal(obj['wildcard-user'].permissions, 'message');
    assert.ok(obj.users && Object.keys(obj.users).length >= 1, 'at least one op account required');
});

test('galene.js: avoids known upstream bugs (array system check, /msg arg order, RTL resizer)', () => {
    const js = read('static/galene.js');
    assert.doesNotMatch(js, /permissions\["system"\]/, 'must not index permissions array with string key');
    assert.doesNotMatch(js, /addToChatbox\(serverConnection\.id,\s*null,\s*id/, 'must not swap id/peerId in /msg');
    assert.doesNotMatch(js, /start_width\s*\+\s*e\.clientX\s*-\s*start_x/, 'RTL resizer must invert horizontal delta');
});
