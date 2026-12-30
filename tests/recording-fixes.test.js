const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

test('whiteboard z-index stays below header, dropdowns, and local recording bar', () => {
    const css = fs.readFileSync(path.join(root, 'static/skyroom.css'), 'utf8');
    const getVar = (name) => {
        const m = css.match(new RegExp(`--${name}:\\s*(\\d+)`));
        assert.ok(m, `missing CSS var --${name}`);
        return Number(m[1]);
    };
    const wb = getVar('z-whiteboard');
    const header = getVar('z-header');
    const dropdown = getVar('z-dropdown');
    const banner = getVar('z-banner');
    assert.ok(wb < header, `expected --z-whiteboard (${wb}) < --z-header (${header})`);
    assert.ok(header < dropdown, `expected --z-header (${header}) < --z-dropdown (${dropdown})`);
    assert.ok(dropdown < banner, `expected --z-dropdown (${dropdown}) < --z-banner (${banner})`);

    const barMatch = css.match(/\.sr-local-rec-bar\s*\{[^}]*z-index:\s*([^;]+);/);
    assert.ok(barMatch, 'missing z-index on .sr-local-rec-bar');
    assert.match(barMatch[1], /var\(--z-banner\)|var\(--z-modal\)/,
        `expected .sr-local-rec-bar z-index above whiteboard, got ${barMatch[1]}`);
});

test('syncRecordingIndicator updates record button title and aria-label', () => {
    const js = fs.readFileSync(path.join(root, 'static/galene.js'), 'utf8');
    const start = js.indexOf('function syncRecordingIndicator()');
    assert.ok(start >= 0, 'missing syncRecordingIndicator');
    const body = js.slice(start, start + 900);
    assert.match(body, /btn\.title\s*=/, 'syncRecordingIndicator should update btn.title');
    assert.match(body, /setAttribute\(\s*['"]aria-label['"]/, 'syncRecordingIndicator should update aria-label');
    assert.match(body, /توقف ضبط/, 'syncRecordingIndicator should include Persian stop-recording label');
});

test('startLocalRecording isolates per-session OPFS state from subsequent recordings', () => {
    const js = fs.readFileSync(path.join(root, 'static/galene.js'), 'utf8');
    const start = js.indexOf('function startLocalRecording()');
    assert.ok(start >= 0, 'missing startLocalRecording');
    const end = js.indexOf('let localRecDlClose', start);
    const body = js.slice(start, end > start ? end : start + 6000);
    assert.match(body, /const sessionName\s*=/, 'expected session-scoped file name');
    assert.match(body, /let sessionChunks\s*=/, 'expected session-scoped chunks array');
    assert.match(body, /let sessionOpfsWritable\s*=/, 'expected session-scoped OPFS writable');
    assert.match(body, /let sessionWriteChain\s*=/, 'expected session-scoped OPFS write chain');
    const onstopStart = body.indexOf('rec.onstop');
    assert.ok(onstopStart >= 0, 'missing rec.onstop');
    const guardIdx = body.indexOf('if(localMediaRecorder === rec)', onstopStart);
    assert.ok(guardIdx > onstopStart, 'onstop should guard global cleanup with localMediaRecorder === rec');
    const onstopBody = body.slice(onstopStart, guardIdx);
    assert.doesNotMatch(onstopBody, /localRecOpfsName/, 'onstop must not read mutable global localRecOpfsName');
    assert.doesNotMatch(onstopBody, /localRecOpfsWritable/, 'onstop must not read mutable global localRecOpfsWritable');
    assert.doesNotMatch(onstopBody, /localRecChunks/, 'onstop must not read mutable global localRecChunks');
});

test('local recording prefers universal H.264/AAC MP4 before WebM fallback', () => {
    const js = fs.readFileSync(path.join(root, 'static/galene.js'), 'utf8');
    assert.match(js, /video\/mp4;codecs=avc1/, 'should prefer H.264/AAC MP4 when supported');
    assert.match(js, /audio\/mp4;codecs=mp4a\.40\.2/, 'should prefer AAC MP4 for audio-only recording');
    assert.match(js, /const ext = mimeType\.startsWith\(['"]video\/mp4['"]\) \|\| mimeType\.startsWith\(['"]audio\/mp4['"]\) \? 'mp4' : 'webm'/,
        'should derive download extension from selected mimeType');
});

test('admin panel exposes MP4 conversion controls and auto-convert settings', () => {
    const html = fs.readFileSync(path.join(root, 'static/admin/index.html'), 'utf8');
    const js = fs.readFileSync(path.join(root, 'static/admin/admin.js'), 'utf8');
    assert.match(html, /id="set-auto-convert-mp4"/, 'missing autoConvertMP4 toggle');
    assert.match(html, /id="set-delete-after-mp4"/, 'missing deleteSourceAfterMP4 toggle');
    assert.match(js, /\/convert-mp4/, 'missing convert-mp4 endpoint call in admin.js');
    assert.match(js, /autoConvertMP4/, 'admin.js must load/save autoConvertMP4');
    assert.match(js, /deleteSourceAfterMP4/, 'admin.js must load/save deleteSourceAfterMP4');
});
