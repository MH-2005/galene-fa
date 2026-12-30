'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('opt-v3: PWA manifest, Service Worker bypass list, and precompress script', () => {
    const manifest = JSON.parse(read('static/manifest.json'));
    assert.equal(manifest.lang, 'fa');
    assert.equal(manifest.dir, 'rtl');
    assert.equal(manifest.display, 'standalone');

    const sw = read('static/sw.js');
    for (const prefix of ['/ws', '/galene-api/', '/admin/api/', '/recordings/', '/metrics', '/branding.json']) {
        assert.ok(sw.includes(`'${prefix}'`), `sw.js must bypass ${prefix}`);
    }
    const themeInit = read('static/theme-init.js');
    assert.match(themeInit, /serviceWorker\.register\('\/sw\.js'\)/);

    const precompress = read('scripts/precompress.mjs');
    assert.match(precompress, /gzipSync/);
    assert.match(precompress, /brotliCompressSync/);
});

test('opt-v3: galene.html links manifest, lazy-loads whiteboard.js, and adds Q&A + Active Speaker controls', () => {
    const html = read('static/galene.html');
    assert.match(html, /rel="manifest" href="\/manifest\.json"/);
    assert.doesNotMatch(html, /<script src="\/whiteboard\.js"/);
    assert.match(html, /id="qa-btn"/);
    assert.match(html, /id="qa-modal"/);
    assert.match(html, /id="active-speaker-btn"/);

    const idx = read('static/index.html');
    assert.match(idx, /rel="manifest" href="\/manifest\.json"/);
});

test('opt-v3: galene.js adds Virtual Scroll, 2-layer SFU-compatible simulcast, Active Speaker, Q&A, OPFS, and lazy whiteboard', () => {
    const js = read('static/galene.js');
    assert.match(js, /const VIRTUAL_USER_THRESHOLD = 120;/);
    assert.match(js, /function renderVirtualUserWindow/);
    assert.match(js, /p\.encodings\.length !== 2/);
    assert.match(js, /activeSpeakerLimit/);
    assert.match(js, /recentSpeakers/);
    assert.match(js, /case 'qa':/);
    assert.match(js, /function renderQAList/);
    assert.match(js, /navigator\.storage\.getDirectory/);
    assert.match(js, /createWritable/);
    assert.match(js, /function ensureWhiteboardLoaded/);
    assert.match(js, /pendingWbVecEvents/);
    assert.match(js, /lastReactionBySender/);
    assert.match(js, /if\(audioOnlyMode\)\s*return;/);
});

test('opt-v3: admin.js parses bulk CSV in client and exposes optional S3 offload action', () => {
    const js = read('static/admin/admin.js');
    assert.match(js, /function parseBulkCSVClient/);
    assert.match(js, /rows:\s*parsedBulkValidRows/);
    assert.match(js, /sum\.s3Enabled/);
    assert.match(js, /\/offload/);
});
