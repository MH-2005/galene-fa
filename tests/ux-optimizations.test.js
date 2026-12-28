'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('ux: galene.js pauses video in hidden tabs and restores on return', () => {
    const js = read('static/galene.js');
    assert.match(js, /visibilitychange/);
    assert.match(js, /hiddenTabPaused/);
    assert.match(js, /'audio'/);
});

test('ux: galene.js adds keyboard shortcuts M/V/H and Space push-to-talk ignoring inputs', () => {
    const js = read('static/galene.js');
    assert.match(js, /function isEditableTarget/);
    assert.match(js, /pushToTalkActive/);
    assert.match(js, /e\.code === 'Space'/);
    assert.match(js, /case 'KeyM':/);
    assert.match(js, /case 'KeyV':/);
    assert.match(js, /case 'KeyH':/);
    assert.match(js, /function releasePushToTalk/);
    assert.match(js, /window\.addEventListener\('blur', releasePushToTalk\)/);
});

test('ux: galene.js uses IntersectionObserver to downshift offscreen camera tiles', () => {
    const js = read('static/galene.js');
    assert.match(js, /IntersectionObserver/);
    assert.match(js, /offscreen/);
});

test('ux: galene.html upgrades Green Room labels and shortcut tooltips', () => {
    const html = read('static/galene.html');
    assert.match(html, /اتاق انتظار/);
    assert.match(html, /سطح صدای میکروفون/);
    assert.match(html, /title="میکروفون \(M/);
    assert.match(html, /title="وبکم \(V\)"/);
    assert.match(html, /title="بالا بردن دست/);
});

test('ux: admin White-Label includes 3 matte color presets without inline styles', () => {
    const html = read('static/admin/index.html');
    assert.match(html, /data-brand-preset="#0d9488"/);
    assert.match(html, /data-brand-preset="#b45309"/);
    assert.match(html, /data-brand-preset="#0369a1"/);
    assert.doesNotMatch(html, /\bstyle="/i);

    const js = read('static/admin/admin.js');
    assert.match(js, /data-brand-preset/);
});
