const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

test('local recording uses live canvas compositor and dynamic audio mixer', () => {
    const js = fs.readFileSync(path.join(root, 'static/galene.js'), 'utf8');
    assert.match(js, /function attachStreamToLocalRecorder\(/, 'missing live audio mixer helper');
    assert.match(js, /canvas\.captureStream\(15\)/, 'local recorder should composite room video via canvas');
    assert.match(js, /clearInterval\(sessionDrawTimer\)/, 'must stop compositor interval on stop');
    const setMediaStart = js.indexOf('async function setMedia(');
    const setMediaBody = js.slice(setMediaStart, setMediaStart + 2500);
    assert.match(setMediaBody, /attachStreamToLocalRecorder\(c\.stream\)/,
        'setMedia should connect newly arriving streams to active local recording mixer');
});

test('admin panel exposes composite merge-mp4 controls and auto-merge settings', () => {
    const html = fs.readFileSync(path.join(root, 'static/admin/index.html'), 'utf8');
    const js = fs.readFileSync(path.join(root, 'static/admin/admin.js'), 'utf8');
    assert.match(html, /id="set-auto-merge-mp4"/, 'missing autoMergeSessionMP4 setting');
    assert.match(html, /id="set-delete-raw-merge"/, 'missing deleteRawAfterMerge setting');
    assert.match(html, /id="rec-merge-btn"/, 'missing manual merge button');
    assert.match(html, /id="rec-select-all"/, 'missing select-all checkbox');
    assert.match(js, /\/merge-mp4/, 'missing merge-mp4 API call');
    assert.match(js, /autoMergeSessionMP4/, 'admin.js must load/save autoMergeSessionMP4');
    assert.match(js, /deleteRawAfterMerge/, 'admin.js must load/save deleteRawAfterMerge');
});
