'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('audit: admin.js writes fastroom.theme (not legacy skyroom.theme)', () => {
    const js = read('static/admin/admin.js');
    assert.doesNotMatch(js, /setItem\(\s*'skyroom\.theme'/);
    assert.match(js, /setItem\(\s*'fastroom\.theme'/);
});

test('audit: whiteboard uses backing layer, destination-out eraser, and keeps old strokes', () => {
    const wb = read('static/whiteboard.js');
    assert.match(wb, /destination-out/, 'eraser must use destination-out on transparent drawing layer');
    assert.match(wb, /committedCanvas/, 'old drawings must flatten onto committedCanvas instead of disappearing');
    assert.match(wb, /baseCanvas/, 'must use backing canvas for O(1) incremental pointermove rendering');
    assert.doesNotMatch(wb, /slide\.commands\.shift\(\);?\s*\}/, 'must not drop old strokes silently');
});

test('audit: filter.js removes dead 404 tasks-vision probe', () => {
    const flt = read('static/filter.js');
    assert.doesNotMatch(flt, /vision_bundle\.mjs/, 'must not trigger 404 HEAD probe for missing tasks-vision');
});

test('audit: Dockerfile binds :8443, runs non-root fastroom user, and exposes UDP range', () => {
    const df = read('Dockerfile');
    assert.match(df, /:8443/);
    assert.doesNotMatch(df, /127\.0\.0\.1:8443/);
    assert.match(df, /USER\s+fastroom/);
    assert.match(df, /40000-41000\/udp/);
});
