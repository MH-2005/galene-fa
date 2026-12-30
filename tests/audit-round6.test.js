const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

test('sw.js activate only deletes fastroom-shell- caches', () => {
    const sw = fs.readFileSync(path.join(root, 'static/sw.js'), 'utf8');
    assert.match(sw, /startsWith\(\s*['"]fastroom-shell-['"]\s*\)/,
        'activate must only purge caches owned by fastroom-shell-');
});

test('whiteboard addSlide does not double-extend slides and supports empty clear', () => {
    const wb = fs.readFileSync(path.join(root, 'static/whiteboard.js'), 'utf8');
    assert.match(wb, /if\s*\(\s*evt\.action\s*!==\s*'addSlide'\s*&&\s*typeof evt\.slideIndex/,
        'generic slideIndex auto-extend must skip addSlide to avoid creating 2 slides');
    assert.match(wb, /evt\.action\s*===\s*'open'[\s\S]*?Array\.isArray\(evt\.commands\)/,
        'open snapshot should accept empty commands array for explicit clear');
    assert.match(wb, /else if\s*\(\s*evt\.action\s*===\s*'slide'\s*\)[\s\S]*?Array\.isArray\(evt\.commands\)/,
        'slide transition should sync destination commands when provided');
});

test('admin.js guards dashboard, attendance, recordings, and invites against stale responses', () => {
    const js = fs.readFileSync(path.join(root, 'static/admin/admin.js'), 'utf8');
    assert.match(js, /let dashReqSeq\s*=\s*0;/, 'missing dashReqSeq');
    assert.match(js, /let attReqSeq\s*=\s*0;/, 'missing attReqSeq');
    assert.match(js, /let recReqSeq\s*=\s*0;/, 'missing recReqSeq');
    assert.match(js, /let inviteReqSeq\s*=\s*0;/, 'missing inviteReqSeq');
    assert.match(js, /if\s*\(\s*seq\s*!==\s*inviteReqSeq\s*\)\s*return;/, 'loadInvites must discard stale responses');
});
