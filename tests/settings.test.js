'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function makeStorage() {
    const data = new Map();
    return {
        getItem(k) { return data.has(k) ? data.get(k) : null; },
        setItem(k, v) { data.set(String(k), String(v)); },
        removeItem(k) { data.delete(k); },
        dump() { return Object.fromEntries(data.entries()); },
    };
}

function loadSettings(localStorage, sessionStorage) {
    const abs = path.join(__dirname, '..', 'static', 'settings.js');
    const code = fs.readFileSync(abs, 'utf8');
    const sandbox = {
        console: { warn() {} },
        localStorage: localStorage,
        sessionStorage: sessionStorage,
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, { filename: 'static/settings.js' });
    return sandbox;
}

test('settings: persists non-ephemeral preferences in localStorage across tabs', () => {
    const ls = makeStorage();
    const ss1 = makeStorage();
    const s1 = loadSettings(ls, ss1);

    s1.updateSettings({
        video: 'cam-1',
        audio: 'mic-1',
        send: 'normal',
        resolution: [1280, 720],
        preset: 'balanced',
        chimeEnabled: true,
        localMute: false,
    });

    // Simulate new tab/session: empty sessionStorage, same localStorage
    const ss2 = makeStorage();
    const s2 = loadSettings(ls, ss2);
    const loaded = s2.getSettings();

    assert.equal(loaded.video, 'cam-1');
    assert.equal(loaded.audio, 'mic-1');
    assert.equal(loaded.send, 'normal');
    assert.deepEqual(JSON.parse(JSON.stringify(loaded.resolution)), [1280, 720]);
    assert.equal(loaded.preset, 'balanced');
    assert.equal(loaded.chimeEnabled, true);
    // localMute is tab-scoped so re-entering never unexpectedly shares unmuted state
    assert.equal(loaded.localMute, undefined);
});

test('settings: delSetting removes key from both storages', () => {
    const ls = makeStorage();
    const ss = makeStorage();
    const s = loadSettings(ls, ss);
    s.updateSetting('video', 'cam-2');
    s.updateSetting('localMute', true);
    s.delSetting('video');
    s.delSetting('localMute');
    const loaded = s.getSettings();
    assert.equal('video' in loaded, false);
    assert.equal('localMute' in loaded, false);
});

test('settings: migrates legacy skyroom.settings to fastroom.settings automatically', () => {
    const ls = makeStorage();
    ls.setItem('skyroom.settings', JSON.stringify({ video: 'legacy-cam', preset: 'low' }));
    const s = loadSettings(ls, makeStorage());
    const loaded = s.getSettings();
    assert.equal(loaded.video, 'legacy-cam');
    assert.equal(loaded.preset, 'low');
    assert.equal(ls.getItem('skyroom.settings'), null);
    assert.ok(ls.getItem('fastroom.settings'));
});
