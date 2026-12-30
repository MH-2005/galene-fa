// Copyright (c) 2020-2026 by Juliusz Chroboczek.
// Modified for FastRoom Persian UI: persist non-ephemeral preferences in localStorage
// while keeping tab-scoped state (localMute) in sessionStorage.

'use strict';

/**
 * @typedef {Object} settings - the type of stored settings
 * @property {boolean} [localMute]
 * @property {string} [video]
 * @property {string} [audio]
 * @property {string} [simulcast]
 * @property {string} [send]
 * @property {string} [request]
 * @property {boolean} [activityDetection]
 * @property {boolean} [displayAll]
 * @property {Array.<number>} [resolution]
 * @property {boolean} [mirrorView]
 * @property {boolean} [blackboardMode]
 * @property {string} [filter]
 * @property {boolean} [preprocessing]
 * @property {boolean} [hqaudio]
 * @property {boolean} [forceRelay]
 * @property {string} [preset]
 * @property {boolean} [chimeEnabled]
 */

const PERSISTENT_STORAGE_KEY = 'fastroom.settings';
const LEGACY_PERSISTENT_STORAGE_KEY = 'skyroom.settings';
const SESSION_STORAGE_KEY = 'settings';
const SESSION_ONLY_KEYS = { localMute: true };

/** @type {settings} */
let fallbackSettings = null;

/**
 * @param {Storage|undefined} store
 * @param {string} key
 * @returns {settings}
 */
function readJSONStore(store, key) {
    if (!store)
        return {};
    try {
        let raw = store.getItem(key);
        if (!raw)
            return {};
        let parsed = JSON.parse(raw);
        return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (e) {
        console.warn("Couldn't retrieve settings:", e);
        return {};
    }
}

/**
 * Overwrite settings with the parameter. Non-ephemeral keys go to localStorage,
 * while tab-scoped keys (like localMute) go to sessionStorage.
 *
 * @param {settings} settings
 */
function storeSettings(settings) {
    /** @type {settings} */
    let persistent = {};
    /** @type {settings} */
    let session = {};
    for (let key in settings) {
        if (SESSION_ONLY_KEYS[key])
            session[key] = settings[key];
        else
            persistent[key] = settings[key];
    }

    let ok = false;
    try {
        if (window.localStorage) {
            window.localStorage.setItem(PERSISTENT_STORAGE_KEY, JSON.stringify(persistent));
            ok = true;
        }
    } catch (e) {
        console.warn("Couldn't store persistent settings:", e);
    }
    try {
        if (window.sessionStorage) {
            window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
            ok = true;
        }
    } catch (e) {
        console.warn("Couldn't store session settings:", e);
    }
    fallbackSettings = ok ? null : Object.assign({}, settings);
}

/**
 * Return the merged value of stored settings (localStorage + sessionStorage).
 *
 * @returns {settings}
 */
function getSettings() {
    if (fallbackSettings)
        return Object.assign({}, fallbackSettings);
    let persistent = {};
    try {
        if (window.localStorage) {
            persistent = readJSONStore(window.localStorage, PERSISTENT_STORAGE_KEY);
            if (Object.keys(persistent).length === 0) {
                let legacy = readJSONStore(window.localStorage, LEGACY_PERSISTENT_STORAGE_KEY);
                if (Object.keys(legacy).length > 0) {
                    persistent = legacy;
                    window.localStorage.setItem(PERSISTENT_STORAGE_KEY, JSON.stringify(legacy));
                    window.localStorage.removeItem(LEGACY_PERSISTENT_STORAGE_KEY);
                }
            }
        }
    } catch (e) {
        // ignore storage access/migration errors (e.g. blocked third-party storage)
    }
    let session = {};
    try {
        if (window.sessionStorage)
            session = readJSONStore(window.sessionStorage, SESSION_STORAGE_KEY);
    } catch (e) {
        // ignore storage access errors
    }
    return Object.assign({}, persistent, session);
}

/**
 * Update stored settings with the key/value pairs stored in the parameter.
 *
 * @param {settings} settings
 */
function updateSettings(settings) {
    let s = getSettings();
    for (let key in settings)
        s[key] = settings[key];
    storeSettings(s);
}

/**
 * Update a single key/value pair in the stored settings.
 *
 * @param {string} key
 * @param {any} value
 */
function delSetting(key) {
    let s = getSettings();
    if (!(key in s))
        return;
    delete s[key];
    storeSettings(s);
}

/**
 * Update a single key/value pair in the stored settings.
 *
 * @param {string} key
 * @param {any} value
 */
function updateSetting(key, value) {
    let s = {};
    s[key] = value;
    updateSettings(s);
}
