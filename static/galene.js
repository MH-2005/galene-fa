// Copyright (c) 2020 by Juliusz Chroboczek.

// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.  IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.

'use strict';

/**
 * Skyroom localization and pure core helpers.
 * @type {any}
 */
const SR_I18N = window['SkyroomI18n'];
/** @type {any} */
const SR_CORE = window['SkyroomCore'];
/** @type {any} */
const SR_SHELL = window['SkyroomShell'];

/**
 * Skyroom runtime state (roles, reconnect, private chat, whiteboard, stats).
 */
let lastPermissions = [];
let groupData = {};
let manualDisconnect = false;
let wasKicked = false;
let fatalJoinError = false;
let wasJoined = false;
let reconnectAttempt = 0;
let reconnectTimer = null;
let isReconnectAttempt = false;
let lastJoinUsername = '';
let lastJoinPassword = '';
let privateTargetId = null;
let privateTargetName = '';
let unreadChatCount = 0;
let pinnedLocalId = null;
let whiteboardStreamId = null;
let slidesSessionPromise = null;
let slidesSessionToken = '';
let statsPollTimer = null;
let prevStatsSnapshot = null;
let desiredCamAudio = false;
let desiredCamVideo = false;
let localMediaBusy = false;
let lastLocalRecBlobUrl = '';
let activeAudioCtx = null;
let hiddenTabPaused = false;
let hiddenTabTimer = null;
let pushToTalkActive = false;
let audioOnlyMode = false;
let audioSaverSuggested = false;
let autoDownshiftThreshold = 50;
let autoDownshiftTier = 'normal';
let autoDownshiftCap = { tier: 'normal', width: 0, height: 0, maxBitrate: 0 };

function readAutoDownshiftFromBranding(b) {
    if(b && typeof b.autoDownshiftThreshold === 'number')
        autoDownshiftThreshold = b.autoDownshiftThreshold;
}
readAutoDownshiftFromBranding(window['FastRoomBranding']);
document.addEventListener('fastroom:branding', function(ev) {
    readAutoDownshiftFromBranding(/** @type {CustomEvent} */(ev).detail);
    if(typeof updateAttendeeCounts === 'function')
        updateAttendeeCounts();
});
let activeSpeakerLimit = false;
let activeChatTab = 'public'; // 'public' | 'mods'
let wantModMsg = false;
let modInboxThreads = {};
let activeModThreadId = null;
let modInboxTotalUnread = 0;
/** @type {Map<string, number>} */
let recentSpeakers = new Map();
const VIRTUAL_USER_THRESHOLD = 120;
const VIRTUAL_ROW_HEIGHT = 46;
const VIRTUAL_OVERSCAN = 8;
/** @type {Array<{ id: string, el: HTMLElement }>} */
let virtualSortedRows = [];
let virtualScrollBound = false;
let virtualRenderScheduled = false;
/** @type {Array<any>} */
let qaItems = [];
const QA_MAX_ITEMS = 200;
let qaRenderScheduled = false;
let pollRenderScheduled = false;
let lastVirtualRange = '';
/** @type {Map<string, number>} */
let lastReactionBySender = new Map();
/** @type {Array<any>} */
let pendingWbVecEvents = [];
/** @type {Promise<any>|null} */
let whiteboardLoadingPromise = null;
const CHAT_DOM_MAX = 200;
/** @type {Array<HTMLElement>} */
let olderChatRows = [];
let lastReactionSentAt = 0;
/** @type {any} */
let activePoll = null;
/** @type {any} */
let localMediaRecorder = null;
/** @type {Array<Blob>} */
let localRecChunks = [];
/** @type {any} */
let localRecOpfsDir = null;
/** @type {any} */
let localRecOpfsWritable = null;
let localRecOpfsName = '';
/** @type {Promise<void>} */
let localRecWriteChain = Promise.resolve();
/** @type {AudioContext|null} */
let localRecAudioCtx = null;
/** @type {MediaStreamAudioDestinationNode|null} */
let localRecMixedDest = null;
/** @type {WeakSet<MediaStream>} */
let localRecAudioSources = new WeakSet();
/** @type {MediaStream|null} */
let localRecStream = null;
/** @type {IntersectionObserver|null} */
let peerVisibilityObserver = null;
/** @type {Map<Element, string>} */
let observedPeers = new Map();

/**
 * Play a gentle two-note Web Audio chime when an operator grants presenting rights.
 */
function playPromotionChime() {
    if (getSettings().chimeEnabled === false)
        return;
    try {
        const AudioCtx = window.AudioContext || window['webkitAudioContext'];
        if (!AudioCtx)
            return;
        if (!activeAudioCtx)
            activeAudioCtx = new AudioCtx();
        if (activeAudioCtx.state === 'suspended')
            activeAudioCtx.resume();
        const now = activeAudioCtx.currentTime;
        const notes = [523.25, 659.25]; // C5 -> E5
        notes.forEach(function(freq, i) {
            const osc = activeAudioCtx.createOscillator();
            const gain = activeAudioCtx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(freq, now + i * 0.12);
            gain.gain.setValueAtTime(0.001, now + i * 0.12);
            gain.gain.exponentialRampToValueAtTime(0.08, now + i * 0.12 + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.12 + 0.28);
            osc.connect(gain);
            gain.connect(activeAudioCtx.destination);
            osc.start(now + i * 0.12);
            osc.stop(now + i * 0.12 + 0.3);
        });
    } catch (e) {
        // ignore audio errors
    }
}

/**
 * The name of the group that we join.
 *
 * @type {string}
 */
let group;

/**
 * The connection to the server.
 *
 * @type {ServerConnection}
 */
let serverConnection;

/**
 * The group status.  This is set twice, once over HTTP in the start
 * function in order to obtain the WebSocket address, and a second time
 * after joining.
 *
 * @type {Record<string,any>}
 */
let groupStatus = {};

/**
 * True if we need to request a password.
 *
 * @type {boolean}
 */
let pwAuth = false;

/**
 * The token we use to login.  This is erased as soon as possible.
 *
 * @type {string}
 */
let token = null;

/**
 * The state of the login automaton.
 *
 * @type {"probing" | "need-username" | "success"}
 */
let probingState = null;

/**
 * getElementById, then assert that the result is an HTMLSelectElement.
 *
 * @param {string} id
 */
function getSelectElement(id) {
    let elt = document.getElementById(id);
    if(!elt || !(elt instanceof HTMLSelectElement))
        throw new Error(`Couldn't find ${id}`);
    return elt;
}

/**
 * getElementById, then assert that the result is an HTMLInputElement.
 *
 * @param {string} id
 */
function getInputElement(id) {
    let elt = document.getElementById(id);
    if(!elt || !(elt instanceof HTMLInputElement))
        throw new Error(`Couldn't find ${id}`);
    return elt;
}

/**
 * getElementById, then assert that the result is an HTMLButtonElement.
 *
 * @param {string} id
 */
function getButtonElement(id) {
    let elt = document.getElementById(id);
    if(!elt || !(elt instanceof HTMLButtonElement))
        throw new Error(`Couldn't find ${id}`);
    return elt;
}

/**
 * Ensure that the UI reflects the stored settings.
 */
function reflectSettings() {
    let settings = getSettings();
    let store = false;

    setLocalMute(settings.localMute);

    let videoselect = getSelectElement('videoselect');
    if(!settings.hasOwnProperty('video') ||
       !selectOptionAvailable(videoselect, settings.video)) {
        settings.video = selectOptionDefault(videoselect);
        store = true;
    }
    videoselect.value = settings.video;

    let audioselect = getSelectElement('audioselect');
    if(!settings.hasOwnProperty('audio') ||
       !selectOptionAvailable(audioselect, settings.audio)) {
        settings.audio = selectOptionDefault(audioselect);
        store = true;
    }
    audioselect.value = settings.audio;

    if(settings.hasOwnProperty('filter')) {
        getSelectElement('filterselect').value = settings.filter;
    } else {
        let s = getSelectElement('filterselect').value;
        if(s) {
            settings.filter = s;
            store = true;
        }
    }

    if(settings.hasOwnProperty('request')) {
        getSelectElement('requestselect').value = settings.request;
    } else {
        settings.request = getSelectElement('requestselect').value;
        store = true;
    }

    if(settings.hasOwnProperty('send')) {
        getSelectElement('sendselect').value = settings.send;
    } else {
        settings.send = getSelectElement('sendselect').value;
        store = true;
    }

    if(settings.hasOwnProperty('simulcast')) {
        getSelectElement('simulcastselect').value = settings.simulcast
    } else {
        settings.simulcast = getSelectElement('simulcastselect').value;
        store = true;
    }

    if(settings.hasOwnProperty('blackboardMode')) {
        getInputElement('blackboardbox').checked = settings.blackboardMode;
    } else {
        settings.blackboardMode = getInputElement('blackboardbox').checked;
        store = true;
    }

    if(settings.hasOwnProperty('mirrorView')) {
        getInputElement('mirrorbox').checked = settings.mirrorView;
    } else {
        settings.mirrorView = getInputElement('mirrorbox').checked;
        store = true;
    }

    if(settings.hasOwnProperty('activityDetection')) {
        getInputElement('activitybox').checked = settings.activityDetection;
    } else {
        settings.activityDetection = getInputElement('activitybox').checked;
        store = true;
    }

    if(settings.hasOwnProperty('displayAll')) {
        getInputElement('displayallbox').checked = settings.displayAll;
    } else {
        settings.displayAll = getInputElement('displayallbox').checked;
        store = true;
    }

    if(settings.hasOwnProperty('preprocessing')) {
        getInputElement('preprocessingbox').checked = settings.preprocessing;
    } else {
        settings.preprocessing = getInputElement('preprocessingbox').checked;
        store = true;
    }

    if(settings.hasOwnProperty('hqaudio')) {
        getInputElement('hqaudiobox').checked = settings.hqaudio;
    } else {
        settings.hqaudio = getInputElement('hqaudiobox').checked;
        store = true;
    }

    let chimebox = document.getElementById('chimebox');
    if(chimebox instanceof HTMLInputElement) {
        if(settings.hasOwnProperty('chimeEnabled'))
            chimebox.checked = settings.chimeEnabled !== false;
        else {
            settings.chimeEnabled = chimebox.checked;
            store = true;
        }
    }

    let preset = settings.preset || 'balanced';
    document.querySelectorAll('.sr-preset-card').forEach(function(card) {
        card.classList.toggle('is-active', card.getAttribute('data-preset') === preset);
    });

    if(!settings.hasOwnProperty('resolution') && SR_CORE) {
        let p = SR_CORE.resolveMediaPreset(preset);
        settings.resolution = p.resolution;
        store = true;
    }

    if(store)
        storeSettings(settings);
}

/**
 * Returns true if we should use the mobile layout.  This should be kept
 * in sync with the CSS.
 */
function isMobileLayout() {
    return !!window.matchMedia('only screen and (max-width: 1024px)').matches
}

/**
 * Conditionally hide the video pane and toggle the Persian empty-stage state.
 *
 * @param {boolean} [force]
 */
function hideVideo(force) {
    let stageCount = document.getElementById('peers').childElementCount;
    let stripCount = document.getElementById('webcam-strip').childElementCount;
    let total = stageCount + stripCount;
    if(total > 0 && !force) {
        updateMediaStageLayout();
        return;
    }
    setVisibility('video-container', false);
    setVisibility('stage-empty', true);
    let ws = document.getElementById('mainrow');
    if(ws) ws.setAttribute('data-has-stage', 'false');
    scheduleReconsiderDownRate();
}

/**
 * Show the video pane and update Skyroom stage/strip layout.
 */
function showVideo() {
    updateMediaStageLayout();
    scheduleReconsiderDownRate();
}

/**
 * Route media tiles cleanly between #peers (Main Stage) and #webcam-strip.
 * When no screen share / whiteboard / media / pinned camera is active,
 * webcams gracefully expand into the main stage grid.
 */
function updateMediaStageLayout() {
    let peersDiv = document.getElementById('peers');
    let stripDiv = document.getElementById('webcam-strip');
    let ws = document.getElementById('mainrow');
    if(!peersDiv || !stripDiv)
        return;

    let allStreams = [];
    if(serverConnection) {
        for(let id in serverConnection.up)
            allStreams.push(serverConnection.up[id]);
        for(let id in serverConnection.down)
            allStreams.push(serverConnection.down[id]);
    }

    if(pinnedLocalId && !allStreams.some(s => s.localId === pinnedLocalId))
        pinnedLocalId = null;

    let hasStageContent = false;
    allStreams.forEach(s => {
        if(SR_CORE && SR_CORE.routeStreamZone(s.label, s.localId === pinnedLocalId) === 'stage')
            hasStageContent = true;
    });

    if(ws)
        ws.setAttribute('data-has-stage', hasStageContent ? 'true' : 'false');

    let stageVisible = 0;
    let stripVisible = 0;

    allStreams.forEach(s => {
        let el = document.getElementById('peer-' + s.localId);
        if(!el)
            return;
        let isHidden = el.classList.contains('peer-hidden');
        let zone = (hasStageContent && SR_CORE)
            ? SR_CORE.routeStreamZone(s.label, s.localId === pinnedLocalId)
            : 'stage';
        if(zone === 'strip') {
            if(el.parentElement !== stripDiv)
                stripDiv.appendChild(el);
            if(!isHidden)
                stripVisible++;
        } else {
            if(el.parentElement !== peersDiv)
                peersDiv.appendChild(el);
            if(!isHidden)
                stageVisible++;
        }
    });

    stripDiv.classList.toggle('is-empty', stripVisible === 0);
    setVisibility('video-container', stageVisible > 0);
    setVisibility('stage-empty', stageVisible === 0);
}

/**
 * Returns true if we are running on Safari.
 */
function isSafari() {
    let ua = navigator.userAgent.toLowerCase();
    return ua.indexOf('safari') >= 0 && ua.indexOf('chrome') < 0;
}

/**
 * Returns true if we are running on Firefox.
 */
function isFirefox() {
    let ua = navigator.userAgent.toLowerCase();
    return ua.indexOf('firefox') >= 0;
}

/**
 * setConnected is called whenever we connect or disconnect to the server.
 *
 * @param{boolean} connected
 */
function setConnected(connected) {
    let userbox = document.getElementById('profile');
    let connectionbox = document.getElementById('login-container');
    if(connected) {
        clearChat();
        let testCamera = /** @type{HTMLDetailsElement} */
            (document.getElementById('test-camera'));
        if(testCamera)
            testCamera.open = false;
        userbox.classList.remove('invisible');
        connectionbox.classList.add('invisible');
        displayUsername();
        window.onresize = function(e) {
            scheduleReconsiderDownRate();
        };
    } else {
        userbox.classList.add('invisible');
        if(!reconnectTimer)
            connectionbox.classList.remove('invisible');
        hideVideo();
        window.onresize = null;
    }
}

function setLoginBusy(busy) {
    let btn = /** @type {HTMLButtonElement|null} */(document.getElementById('connectbutton'));
    if(!btn) return;
    btn.disabled = !!busy;
    btn.textContent = busy ? 'در حال ورود...' : 'ورود به اتاق';
}

function saveSessionToken(g, tok) {
    try {
        if(!g) return;
        const key = 'fastroom.token.' + g;
        if(tok) sessionStorage.setItem(key, tok);
        else sessionStorage.removeItem(key);
    } catch(e) { /* ignore */ }
}

function loadSessionToken(g) {
    try {
        if(!g) return null;
        return sessionStorage.getItem('fastroom.token.' + g) || null;
    } catch(e) { return null; }
}

/**
 * Called when we connect to the server.
 * Keep the login overlay visible until the server explicitly confirms join().
 *
 * @this {ServerConnection}
 */
async function gotConnected() {
    await join();
}

/**
 * Sets the href field of the "change password" link.
 *
 * @param {string} username
 */
function setChangePassword(username) {
    let s = document.getElementById('chpwspan');
    let a = s.children[0];
    if(!(a instanceof HTMLAnchorElement))
        throw new Error('Bad type for chpwspan');
    if(username) {
        a.href = `/change-password.html?group=${encodeURIComponent(group)}&username=${encodeURIComponent(username)}`;
        a.target = '_blank';
        s.classList.remove('invisible');
    } else {
        a.removeAttribute('href');
        s.classList.add('invisible');
    }
}

/**
 * Join a group.
 */
async function join() {
    let username = isReconnectAttempt && lastJoinUsername
        ? lastJoinUsername
        : getInputElement('username').value.trim();
    let credentials;
    if(token) {
        pwAuth = false;
        credentials = {
            type: 'token',
            token: token,
        };
        switch(probingState) {
        case null:
            // when logging in with a token, we need to give the user
            // a chance to interact with the page in order to enable
            // autoplay.  Probe the group first in order to determine if
            // we need a username.  We should really extend the protocol
            // to have a simpler protocol for probing.
            probingState = 'probing';
            username = null;
            break;
        case 'need-username':
        case 'success':
            probingState = null;
            break
        default:
            console.warn(`Unexpected probing state ${probingState}`);
            probingState = null;
            break;
        }
    } else {
        if(probingState !== null) {
            console.warn(`Unexpected probing state ${probingState}`);
            probingState = null;
        }
        let pwInput = getInputElement('password');
        let pw = isReconnectAttempt ? lastJoinPassword : pwInput.value;
        pwInput.value = '';
        if(!isReconnectAttempt) {
            lastJoinUsername = username;
            lastJoinPassword = pw;
        }
        if(!groupStatus.authServer) {
            pwAuth = true;
            credentials = pw;
        } else {
            pwAuth = false;
            credentials = {
                type: 'authServer',
                authServer: groupStatus.authServer,
                location: location.href,
                password: pw,
            };
        }
    }
    isReconnectAttempt = false;

    try {
        await serverConnection.join(group, username, credentials);
    } catch(e) {
        console.error(e);
        displayError(e);
        serverConnection.close();
    }
}

/**
 * @this {ServerConnection}
 */
function onPeerConnection() {
    if(!getSettings().forceRelay)
        return null;
    let old = this.rtcConfiguration;
    /** @type {RTCConfiguration} */
    let conf = {};
    for(let key in old)
        conf[key] = old[key];
    conf.iceTransportPolicy = 'relay';
    return conf;
}

function cancelReconnect() {
    if(reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    setVisibility('reconnect-banner', false);
}

function scheduleReconnect() {
    if(reconnectTimer !== null)
        return;
    let delay = SR_CORE ? SR_CORE.getReconnectDelay(reconnectAttempt) : 3000;
    reconnectAttempt++;
    let textEl = document.getElementById('reconnect-text');
    if(textEl) {
        let secs = SR_I18N ? SR_I18N.toPersianDigits(Math.round(delay / 1000)) : String(Math.round(delay / 1000));
        let att = SR_I18N ? SR_I18N.toPersianDigits(reconnectAttempt) : String(reconnectAttempt);
        textEl.textContent = `ارتباط با سرور قطع شد — تلاش مجدد (${att}) تا ${secs} ثانیه دیگر...`;
    }
    setVisibility('reconnect-banner', true);
    reconnectTimer = setTimeout(async function() {
        reconnectTimer = null;
        if(manualDisconnect || wasKicked || fatalJoinError)
            return;
        try {
            isReconnectAttempt = true;
            await serverConnect();
        } catch(e) {
            isReconnectAttempt = false;
            console.warn('Reconnect failed:', e);
        }
    }, delay);
}

/**
 * @this {ServerConnection}
 * @param {number} code
 * @param {string} reason
 */
function gotClose(code, reason) {
    closeUpMedia();
    closeSafariStream();
    if(window['SkyroomWhiteboard']) {
        if(window['SkyroomWhiteboard'].isSharing())
            window['SkyroomWhiteboard'].stopShare(true);
        if(window['SkyroomWhiteboard'].isVectorSharing && window['SkyroomWhiteboard'].isVectorSharing())
            window['SkyroomWhiteboard'].stopVectorShare(true);
    }
    stopLocalRecording();
    whiteboardStreamId = null;
    slidesSessionPromise = null;
    slidesSessionToken = '';
    desiredCamAudio = false;
    desiredCamVideo = false;
    lastPermissions = [];
    pinnedLocalId = null;
    stopStatsPolling();
    releasePushToTalk();

    let shouldRetry = SR_CORE ? SR_CORE.shouldAutoReconnect({
        manualDisconnect: manualDisconnect,
        wasKicked: wasKicked,
        fatalJoinError: fatalJoinError,
        wasJoined: wasJoined,
        closeCode: code,
    }) : false;

    if(shouldRetry) {
        setConnected(false);
        scheduleReconnect();
    } else {
        cancelReconnect();
        wasJoined = false;
        lastJoinPassword = '';
        setLoginBusy(false);
        setConnected(false);
    }
    if(code !== 1000) {
        console.warn('Socket close', code, reason);
    }
    setButtonsVisibility();
}

/**
 * @this {ServerConnection}
 * @param {Stream} c
 */
function gotDownStream(c) {
    c.onclose = function(replace) {
        if(!replace)
            delMedia(c.localId);
    };
    c.onerror = function(e) {
        console.error(e);
        displayError(e);
    };
    c.ondowntrack = function(track, transceiver, stream) {
        setMedia(c);
    };
    c.onnegotiationcompleted = function() {
        resetMedia(c);
    }
    c.onstatus = function(status) {
        setMediaStatus(c);
    };
    c.onstats = gotDownStats;
    if(getSettings().activityDetection)
        c.setStatsInterval(activityDetectionInterval);

    setMedia(c);
}

// Store current browser viewport height in css variable
function setViewportHeight() {
    document.documentElement.style.setProperty(
        '--vh', `${window.innerHeight/100}px`,
    );
    if (!getVisibility('left')) {
        showVideo();
    }
    // Ajust video component size
    resizePeers();
}

// On resize and orientation change, we update viewport height
addEventListener('resize', setViewportHeight);
addEventListener('orientationchange', setViewportHeight);

getButtonElement('presentbutton').onclick = async function(e) {
    e.preventDefault();
    let button = this;
    if(!(button instanceof HTMLButtonElement))
        throw new Error('Unexpected type for this.');
    // there's a potential race condition here: the user might click the
    // button a second time before the stream is set up and the button hidden.
    button.disabled = true;
    try {
        let id = findUpMedia('camera');
        if(!id)
            await addLocalMedia();
    } finally {
        button.disabled = false;
    }
};

getButtonElement('unpresentbutton').onclick = function(e) {
    e.preventDefault();
    closeUpMedia('camera');
    resizePeers();
};

/**
 * @param {string} id
 * @param {boolean} visible
 */
function setVisibility(id, visible) {
    let elt = document.getElementById(id);
    if(visible)
        elt.classList.remove('invisible');
    else
        elt.classList.add('invisible');
}

/**
 * getVisibility tells whether specified element is visible.
 *
 * @param {string} id
 */
function getVisibility(id) {
    let elt = document.getElementById(id);
    return !elt.classList.contains('invisible');
}

/**
 * Shows and hides various UI elements depending on the protocol state.
 */
function setButtonsVisibility() {
    let connected = serverConnection && serverConnection.socket;
    let permissions = (serverConnection && serverConnection.permissions) || [];
    let canWebrtc = !(typeof RTCPeerConnection === 'undefined');
    let isOp = permissions.indexOf('op') >= 0;
    let canPresent = canWebrtc &&
        ('mediaDevices' in navigator) &&
        ('getUserMedia' in navigator.mediaDevices) &&
        permissions.indexOf('present') >= 0;
    let canShare = canWebrtc &&
        ('mediaDevices' in navigator) &&
        ('getDisplayMedia' in navigator.mediaDevices) &&
        permissions.indexOf('present') >= 0;
    let canRecord = isOp && permissions.indexOf('record') >= 0;
    let canToken = permissions.indexOf('token') >= 0;
    let canMessage = permissions.indexOf('message') >= 0;
    let chatLocked = getEffectiveChatMode() === 'closed';
    let qaLocked = !!(groupData && groupData.qaLocked);
    let reactionsLocked = !!(groupData && groupData.reactionsLocked);
    let modeNow = getEffectiveChatMode();
    let allowPrivNow = getAllowPrivateToOps();
    let canSendChat = connected && canMessage && (!chatLocked || isOp);
    let canCompose = connected && (isOp || (canMessage && (
        (activeChatTab === 'mods' && allowPrivNow && modeNow !== 'closed') ||
        (modeNow === 'mods-only' && allowPrivNow) ||
        modeNow === 'public' ||
        modeNow === 'both'
    )));

    // Unified Skyroom toolbar hides legacy Enable/Disable buttons
    setVisibility('presentbutton', false);
    setVisibility('unpresentbutton', false);

    setVisibility('mutebutton', !!connected && canPresent);
    setVisibility('webcambutton', !!connected && canPresent);
    setVisibility('sharebutton', !!connected && canShare);
    setVisibility('whiteboardbutton', !!connected && canPresent);
    setVisibility('slides-upload-btn', !!connected && canPresent);
    setVisibility('mediabutton', !!connected && canPresent && canFile());
    setVisibility('recordbutton', !!connected && canRecord);
    setVisibility('local-rec-btn', !!connected && (isOp || canPresent) && typeof window.MediaRecorder === 'function');
    setVisibility('reaction-btn', !!connected && canSendChat && (!reactionsLocked || isOp));
    if(reactionsLocked && !isOp) {
        let reactPop = document.getElementById('reaction-popover');
        let reactBtn = document.getElementById('reaction-btn');
        if(reactPop) reactPop.classList.add('invisible');
        if(reactBtn) reactBtn.setAttribute('aria-expanded', 'false');
    }
    setVisibility('poll-btn', !!connected && (isOp || canPresent));
    setVisibility('qa-btn', !!connected);
    setVisibility('qa-clear-btn', !!connected && isOp);
    setVisibility('raisehandbutton', !!connected);

    let qaForm = document.getElementById('qa-form');
    let qaInput = /** @type {HTMLInputElement|null} */(document.getElementById('qa-input'));
    let qaSubmit = /** @type {HTMLButtonElement|null} */(document.getElementById('qa-submit-btn'));
    if(qaForm) qaForm.classList.toggle('is-locked', qaLocked && !isOp);
    if(qaInput) {
        qaInput.disabled = qaLocked && !isOp;
        qaInput.placeholder = (qaLocked && !isOp) ? 'بخش پرسش و پاسخ بسته است.' : 'سوال خود را مطرح کنید...';
    }
    if(qaSubmit) qaSubmit.disabled = qaLocked && !isOp;

    let qaLockLabel = document.getElementById('qa-lock-label');
    if(qaLockLabel) qaLockLabel.textContent = qaLocked ? 'باز کردن پرسش و پاسخ' : 'بستن پرسش و پاسخ';
    let qaLockIcon = document.getElementById('qa-lock-icon');
    if(qaLockIcon) qaLockIcon.setAttribute('href', qaLocked ? '/icons.svg#icon-unlock' : '/icons.svg#icon-lock');

    let reactLockLabel = document.getElementById('reactions-lock-label');
    if(reactLockLabel) reactLockLabel.textContent = reactionsLocked ? 'فعال کردن واکنش‌ها' : 'غیرفعال کردن واکنش‌ها';
    let reactLockIcon = document.getElementById('reactions-lock-icon');
    if(reactLockIcon) reactLockIcon.setAttribute('href', reactionsLocked ? '/icons.svg#icon-unlock' : '/icons.svg#icon-lock');

    setVisibility('mediaoptions', canPresent);
    setVisibility('sendform', canPresent);
    setVisibility('simulcastform', canPresent);

    // Operator menus
    setVisibility('chat-menu-btn', !!connected && isOp);
    setVisibility('menu-close-room-btn', !!connected && isOp);
    setVisibility('menu-invite-btn', !!connected && canToken);
    let recLink = /** @type {HTMLAnchorElement|null} */(document.getElementById('menu-recordings-link'));
    if(recLink) {
        if(connected && canRecord && group) {
            recLink.href = '/recordings/' + group.split('/').map(encodeURIComponent).join('/') + '/';
            recLink.classList.remove('invisible');
        } else {
            recLink.classList.add('invisible');
        }
    }

    // Room & Chat lock indicators
    let isLocked = !!(groupStatus && groupStatus.locked);
    setVisibility('locked-badge', isLocked);
    let lockRoomLabel = document.getElementById('chat-lock-room-label');
    if(lockRoomLabel)
        lockRoomLabel.textContent = isLocked ? 'باز کردن ورود به اتاق' : 'قفل کردن ورود به اتاق';
    let lockRoomIcon = document.getElementById('chat-lock-room-icon');
    if(lockRoomIcon)
        lockRoomIcon.setAttribute('href', isLocked ? '/icons.svg#icon-unlock' : '/icons.svg#icon-lock');

    let chatLockLabel = document.getElementById('chat-lock-label');
    if(chatLockLabel)
        chatLockLabel.textContent = chatLocked ? 'باز کردن ارسال پیام' : 'قفل کردن ارسال پیام';
    let chatLockIcon = document.getElementById('chat-lock-icon');
    if(chatLockIcon)
        chatLockIcon.setAttribute('href', chatLocked ? '/icons.svg#icon-unlock' : '/icons.svg#icon-lock');
    setVisibility('chat-lock-banner', chatLocked);

    // Chat read-only state
    setVisibility('chat-readonly-bar', !!connected && !canCompose);
    setVisibility('chat-composer', !connected || canCompose);
    let inputEl = /** @type {HTMLTextAreaElement|null} */(document.getElementById('input'));
    let sendBtn = /** @type {HTMLButtonElement|null} */(document.getElementById('inputbutton'));
    if(inputEl) inputEl.disabled = !canCompose;
    if(sendBtn) sendBtn.disabled = !canCompose;

    // Sync active toolbar indicators
    syncMediaToolbarState();
    syncRaiseHandButton();
    syncRecordingIndicator();
    syncChatWorkspaceUI();
}

function getEffectiveChatMode() {
    if(groupData && typeof groupData.chatMode === 'string' &&
       ['public', 'mods-only', 'both', 'closed'].indexOf(groupData.chatMode) >= 0) {
        return groupData.chatMode;
    }
    return (groupData && groupData.chatLocked) ? 'closed' : 'public';
}

function getAllowPrivateToOps() {
    return !(groupData && groupData.allowPrivateToOps === false);
}

function clearModInboxUI() {
    modInboxThreads = {};
    activeModThreadId = null;
    modInboxTotalUnread = 0;
    if(activeChatTab === 'mods')
        activeChatTab = 'public';
    updateModInboxBadge();
    renderModInbox();
}

function updateModInboxBadge() {
    let badge = document.getElementById('mod-inbox-badge');
    if(!badge) return;
    badge.textContent = SR_I18N.toPersianDigits(modInboxTotalUnread);
    badge.classList.toggle('invisible', modInboxTotalUnread <= 0);
}

function setActiveChatTab(tab) {
    let isOp = lastPermissions.indexOf('op') >= 0;
    let mode = getEffectiveChatMode();
    if(tab === 'mods' && !isOp && !getAllowPrivateToOps())
        tab = 'public';
    if(!isOp && mode === 'mods-only' && getAllowPrivateToOps())
        tab = 'mods';
    activeChatTab = tab === 'mods' ? 'mods' : 'public';
    if(activeChatTab === 'mods' && !isOp) {
        modInboxTotalUnread = 0;
        updateModInboxBadge();
    }
    syncChatWorkspaceUI();
}

function syncChatWorkspaceUI() {
    let connected = serverConnection && serverConnection.socket;
    let perms = (serverConnection && serverConnection.permissions) || lastPermissions || [];
    let isOp = perms.indexOf('op') >= 0;
    let canMessage = perms.indexOf('message') >= 0;
    let mode = getEffectiveChatMode();
    let allowPriv = getAllowPrivateToOps();

    let tabsEl = document.getElementById('chat-tabs');
    let pubTab = document.getElementById('chat-tab-public');
    let modsTab = document.getElementById('chat-tab-mods');
    let modsTabLbl = document.getElementById('chat-tab-mods-label');
    let showTabs = !!connected && (isOp || (allowPriv && mode !== 'closed' && (mode === 'both' || mode === 'mods-only')));
    if(tabsEl) tabsEl.classList.toggle('invisible', !showTabs);
    if(modsTabLbl) modsTabLbl.textContent = isOp ? 'پیام‌های خصوصی' : 'پیام به مدیران';

    if(!showTabs) activeChatTab = 'public';
    else if(!isOp && mode === 'mods-only' && allowPriv) activeChatTab = 'mods';
    let onModsTab = activeChatTab === 'mods';
    if(pubTab) {
        pubTab.classList.toggle('is-active', !onModsTab);
        pubTab.setAttribute('aria-selected', !onModsTab ? 'true' : 'false');
    }
    if(modsTab) {
        modsTab.classList.toggle('is-active', onModsTab);
        modsTab.setAttribute('aria-selected', onModsTab ? 'true' : 'false');
    }

    let pubView = document.getElementById('chat-public-view');
    let modPanel = document.getElementById('mod-inbox-panel');
    let opListWrap = document.getElementById('mod-op-list-wrap');
    let threadView = document.getElementById('mod-thread-view');
    let backBtn = document.getElementById('mod-thread-back-btn');
    if(pubView) pubView.classList.toggle('invisible', onModsTab);
    if(modPanel) modPanel.classList.toggle('invisible', !onModsTab);
    if(onModsTab) {
        if(isOp) {
            let hasThread = !!(activeModThreadId && modInboxThreads[activeModThreadId]);
            if(opListWrap) opListWrap.classList.toggle('invisible', hasThread);
            if(threadView) threadView.classList.toggle('invisible', !hasThread);
            if(backBtn) backBtn.classList.remove('invisible');
        } else {
            if(opListWrap) opListWrap.classList.add('invisible');
            if(threadView) threadView.classList.remove('invisible');
            if(backBtn) backBtn.classList.add('invisible');
        }
        renderModInbox();
    }

    let modeBanner = document.getElementById('chat-mode-banner');
    let modeBannerTxt = document.getElementById('chat-mode-banner-text');
    if(modeBanner) {
        let showPrivBanner = !isOp && (mode === 'mods-only' || (mode === 'both' && wantModMsg) || onModsTab);
        modeBanner.classList.toggle('invisible', !showPrivBanner);
        if(modeBannerTxt && showPrivBanner) {
            modeBannerTxt.textContent = allowPriv
                ? 'حالت پیام خصوصی فعال است — پیام شما فقط برای مدیران این کلاس قابل مشاهده خواهد بود.'
                : 'ارسال پیام خصوصی به مدیران در این کلاس غیرفعال است.';
        }
    }

    let destRow = document.getElementById('chat-dest-row');
    let destPub = document.getElementById('chat-dest-public-btn');
    let destMods = document.getElementById('chat-dest-mods-btn');
    let showDest = !!connected && !isOp && canMessage && allowPriv && mode === 'both' && !privateTargetId && !onModsTab;
    if(destRow) destRow.classList.toggle('invisible', !showDest);
    if(destPub) destPub.classList.toggle('is-active', !wantModMsg);
    if(destMods) destMods.classList.toggle('is-active', wantModMsg);

    let modeSel = /** @type {HTMLSelectElement|null} */(document.getElementById('chat-mode-select'));
    if(modeSel && modeSel.value !== mode) modeSel.value = mode;
    let allowChk = /** @type {HTMLInputElement|null} */(document.getElementById('chat-allow-modmsg-chk'));
    if(allowChk) allowChk.checked = allowPriv;

    let inputEl = /** @type {HTMLTextAreaElement|null} */(document.getElementById('input'));
    if(inputEl && connected) {
        if(onModsTab && isOp) {
            inputEl.placeholder = activeModThreadId ? 'پاسخ خصوصی به کاربر...' : 'ابتدا یک مکالمه را انتخاب کنید...';
        } else if(onModsTab || (!isOp && (mode === 'mods-only' || (mode === 'both' && wantModMsg)))) {
            inputEl.placeholder = '🔒 پیام خصوصی به مدیران کلاس...';
        } else if(privateTargetId) {
            inputEl.placeholder = `پیام خصوصی به ${privateTargetName}...`;
        } else {
            inputEl.placeholder = SR_I18N.strings.chatPlaceholder;
        }
    }
}

function renderModInbox() {
    let perms = (serverConnection && serverConnection.permissions) || lastPermissions || [];
    let isOp = perms.indexOf('op') >= 0;
    let myId = (serverConnection && serverConnection.id) || '';

    if(isOp) {
        let listEl = document.getElementById('mod-thread-list');
        let emptyEl = document.getElementById('mod-thread-empty');
        let searchEl = /** @type {HTMLInputElement|null} */(document.getElementById('mod-inbox-search'));
        let q = (searchEl ? searchEl.value : '').trim().toLowerCase();
        if(listEl) {
            let items = Object.keys(modInboxThreads)
                .map(k => modInboxThreads[k])
                .filter(th => !q || (th.name || '').toLowerCase().indexOf(q) >= 0)
                .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
            if(emptyEl) emptyEl.classList.toggle('invisible', items.length > 0);
            listEl.replaceChildren();
            items.forEach(function(th) {
                let btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'sr-mod-thread-item' + (th.threadId === activeModThreadId ? ' is-selected' : '');
                let top = document.createElement('div');
                top.className = 'sr-mod-thread-top';
                let nm = document.createElement('span');
                let online = !!(serverConnection && serverConnection.users && serverConnection.users[th.threadId]);
                nm.textContent = (online ? '● ' : '○ ') + (th.name || SR_I18N.strings.anonymous);
                top.appendChild(nm);
                if(th.unread > 0) {
                    let b = document.createElement('span');
                    b.className = 'sr-inbox-badge tabular-nums';
                    b.textContent = SR_I18N.toPersianDigits(th.unread);
                    top.appendChild(b);
                }
                let last = th.messages[th.messages.length - 1];
                let prev = document.createElement('div');
                prev.className = 'sr-mod-thread-preview';
                prev.textContent = last ? ((last.isOp ? 'پاسخ: ' : '') + last.text) : '';
                btn.append(top, prev);
                btn.addEventListener('click', function() {
                    activeModThreadId = th.threadId;
                    if(th.unread > 0) {
                        modInboxTotalUnread = Math.max(0, modInboxTotalUnread - th.unread);
                        th.unread = 0;
                        updateModInboxBadge();
                    }
                    syncChatWorkspaceUI();
                });
                listEl.appendChild(btn);
            });
        }
    }

    let targetThreadId = isOp ? activeModThreadId : myId;
    let th = targetThreadId ? modInboxThreads[targetThreadId] : null;
    let titleEl = document.getElementById('mod-thread-title');
    let statusEl = document.getElementById('mod-thread-status');
    let msgsEl = document.getElementById('mod-thread-messages');
    if(titleEl) {
        titleEl.textContent = isOp
            ? (th ? ('گفت‌وگو با ' + (th.name || SR_I18N.strings.anonymous)) : 'انتخاب مکالمه')
            : 'گفت‌وگو با مدیران کلاس';
    }
    if(statusEl) {
        if(isOp && th) {
            let online = !!(serverConnection && serverConnection.users && serverConnection.users[th.threadId]);
            statusEl.textContent = online ? 'آنلاین' : 'آفلاین';
            statusEl.className = 'sr-badge ' + (online ? 'sr-badge-count' : 'sr-badge-locked');
        } else {
            statusEl.textContent = '🔒 خصوصی';
            statusEl.className = 'sr-badge sr-badge-count';
        }
    }
    if(!msgsEl) return;
    msgsEl.replaceChildren();
    let list = (th && th.messages) ? th.messages : [];
    list.forEach(function(m) {
        let div = document.createElement('div');
        let mine = m.senderId === myId;
        div.className = 'sr-mod-msg' + (mine ? ' is-mine' : '') + (m.isOp ? ' is-op' : '');
        let meta = document.createElement('div');
        meta.className = 'sr-mod-msg-meta';
        let who = document.createElement('span');
        if(mine) who.textContent = 'شما 🔒';
        else if(m.isOp) who.textContent = (m.responderName || m.senderName || 'مدیر کلاس') + ' 🔒';
        else who.textContent = m.senderName || SR_I18N.strings.anonymous;
        let tm = document.createElement('span');
        tm.className = 'tabular-nums';
        tm.textContent = m.time ? formatTime(new Date(m.time)) : '';
        meta.append(who, tm);
        let body = document.createElement('div');
        body.textContent = m.text || '';
        div.append(meta, body);
        msgsEl.appendChild(div);
    });
    msgsEl.scrollTop = msgsEl.scrollHeight;
}

function findDesktopShare() {
    if(!serverConnection) return null;
    for(let id in serverConnection.up) {
        let c = serverConnection.up[id];
        if(c && c.label === 'screenshare' && c.id !== whiteboardStreamId && !(c.userdata && c.userdata.isWhiteboard))
            return c;
    }
    return null;
}

function syncMediaToolbarState() {
    let cam = findUpMedia('camera');
    let hasAudio = !!(cam && cam.stream && cam.stream.getAudioTracks().length > 0);
    let hasVideo = !!(cam && cam.stream && cam.stream.getVideoTracks().length > 0);
    let isMuted = !!getSettings().localMute || !hasAudio;

    let muteBtn = document.getElementById('mutebutton');
    let muteIcon = document.getElementById('mute-icon');
    if(muteBtn) {
        muteBtn.classList.toggle('is-muted', isMuted);
        muteBtn.classList.toggle('is-on-success', !isMuted && hasAudio);
    }
    if(muteIcon)
        muteIcon.setAttribute('href', isMuted ? '/icons.svg#icon-mic-off' : '/icons.svg#icon-mic');

    let wb = document.getElementById('webcambutton');
    let wbIcon = document.getElementById('webcam-icon');
    if(wb) {
        wb.classList.toggle('is-on-success', hasVideo);
        wb.classList.toggle('is-muted', !hasVideo);
    }
    if(wbIcon)
        wbIcon.setAttribute('href', hasVideo ? '/icons.svg#icon-video' : '/icons.svg#icon-video-off');

    let shareBtn = document.getElementById('sharebutton');
    if(shareBtn)
        shareBtn.classList.toggle('is-active', !!findDesktopShare());
}

function syncRaiseHandButton() {
    let btn = document.getElementById('raisehandbutton');
    if(!btn || !serverConnection)
        return;
    let me = serverConnection.users[serverConnection.id];
    let raised = !!(me && me.data && me.data.raisehand);
    btn.classList.toggle('is-hand-raised', raised);
    btn.title = raised ? 'پایین آوردن دست' : 'بالا بردن دست (درخواست صحبت)';
    btn.setAttribute('aria-label', btn.title);
    let lbl = btn.querySelector('.sr-tool-label');
    if(lbl)
        lbl.textContent = raised ? 'پایین آوردن دست' : 'بالا بردن دست';
}

function syncRecordingIndicator() {
    let recording = serverConnection && SR_CORE
        ? SR_CORE.isRecordingActive(serverConnection.users)
        : false;
    setVisibility('recording-badge', recording);
    setVisibility('close-room-rec-warning', recording);
    setVisibility('close-room-stop-rec-btn', recording);
    let btn = document.getElementById('recordbutton');
    let icon = document.getElementById('record-icon');
    let label = document.getElementById('record-label');
    if(btn) {
        btn.classList.toggle('is-recording', recording);
        btn.title = recording ? 'توقف ضبط جلسه روی سرور' : 'ضبط جلسه روی سرور';
        btn.setAttribute('aria-label', btn.title);
    }
    if(icon)
        icon.setAttribute('href', recording ? '/icons.svg#icon-stop-square' : '/icons.svg#icon-record');
    if(label)
        label.textContent = recording ? 'توقف ضبط' : 'ضبط';
}

/**
 * Sets the local mute state. If reflect is true, updates the stored settings.
 *
 * @param {boolean} mute
 * @param {boolean} [reflect]
 */
function setLocalMute(mute, reflect) {
    muteLocalTracks(mute);
    if(reflect)
        updateSettings({localMute: mute});
    syncMediaToolbarState();
}

getSelectElement('videoselect').onchange = function(e) {
    e.preventDefault();
    if(!(this instanceof HTMLSelectElement))
        throw new Error('Unexpected type for this');
    updateSettings({video: this.value});
    replaceCameraStream();
};

getSelectElement('audioselect').onchange = function(e) {
    e.preventDefault();
    if(!(this instanceof HTMLSelectElement))
        throw new Error('Unexpected type for this');
    updateSettings({audio: this.value});
    replaceCameraStream();
};

getInputElement('mirrorbox').onchange = function(e) {
    e.preventDefault();
    if(!(this instanceof HTMLInputElement))
        throw new Error('Unexpected type for this');
    updateSettings({mirrorView: this.checked});
    // no need to reopen the camera
    replaceUpStreams('camera');
};

getInputElement('blackboardbox').onchange = function(e) {
    e.preventDefault();
    if(!(this instanceof HTMLInputElement))
        throw new Error('Unexpected type for this');
    updateSettings({blackboardMode: this.checked});
    replaceCameraStream();
};

getInputElement('preprocessingbox').onchange = function(e) {
    e.preventDefault();
    if(!(this instanceof HTMLInputElement))
        throw new Error('Unexpected type for this');
    updateSettings({preprocessing: this.checked});
    replaceCameraStream();
};

getInputElement('hqaudiobox').onchange = function(e) {
    e.preventDefault();
    if(!(this instanceof HTMLInputElement))
        throw new Error('Unexpected type for this');
    updateSettings({hqaudio: this.checked});
    replaceCameraStream();
};

document.getElementById('mutebutton').onclick = async function(e) {
    e.preventDefault();
    let cam = findUpMedia('camera');
    let hasAudio = !!(cam && cam.stream && cam.stream.getAudioTracks().length > 0);
    if(!cam) {
        let prevAudio = desiredCamAudio;
        let prevVideo = desiredCamVideo;
        desiredCamAudio = true;
        desiredCamVideo = false;
        setLocalMute(false, true);
        let ok = await addLocalMedia(null, { audioOnly: true });
        if(!ok) {
            desiredCamAudio = prevAudio;
            desiredCamVideo = prevVideo;
        }
        syncMediaToolbarState();
        return;
    }
    if(!hasAudio) {
        let prevAudio = desiredCamAudio;
        let prevVideo = desiredCamVideo;
        desiredCamAudio = true;
        desiredCamVideo = cam.stream.getVideoTracks().length > 0;
        setLocalMute(false, true);
        let ok = await addLocalMedia(cam.localId, { forceAudio: true, forceVideo: desiredCamVideo });
        if(!ok) {
            desiredCamAudio = prevAudio;
            desiredCamVideo = prevVideo;
        }
        syncMediaToolbarState();
        return;
    }
    let nextMute = !getSettings().localMute;
    desiredCamAudio = !nextMute;
    setLocalMute(nextMute, true);
};

document.getElementById('webcambutton').onclick = async function(e) {
    e.preventDefault();
    let cam = findUpMedia('camera');
    let hasVideo = !!(cam && cam.stream && cam.stream.getVideoTracks().length > 0);
    if(!cam) {
        let prevVideo = desiredCamVideo;
        desiredCamVideo = true;
        let audioOn = desiredCamAudio;
        let ok = await addLocalMedia(null, { forceVideo: true, forceAudio: audioOn });
        if(!ok)
            desiredCamVideo = prevVideo;
        syncMediaToolbarState();
        return;
    }
    if(hasVideo) {
        let hasAudio = cam.stream.getAudioTracks().length > 0 && !getSettings().localMute;
        desiredCamVideo = false;
        if(hasAudio) {
            await addLocalMedia(cam.localId, { audioOnly: true });
        } else {
            closeUpMedia('camera');
        }
    } else {
        let prevVideo = desiredCamVideo;
        desiredCamVideo = true;
        let hasAudio = cam.stream.getAudioTracks().length > 0;
        let ok = await addLocalMedia(cam.localId, { forceVideo: true, forceAudio: hasAudio });
        if(!ok)
            desiredCamVideo = prevVideo;
    }
    syncMediaToolbarState();
};

document.getElementById('sharebutton').onclick = function(e) {
    e.preventDefault();
    let existing = findDesktopShare();
    if(existing) {
        existing.close();
        syncMediaToolbarState();
    } else {
        addShareMedia();
    }
};

document.getElementById('raisehandbutton').onclick = function(e) {
    e.preventDefault();
    if(!serverConnection || !serverConnection.socket)
        return;
    let me = serverConnection.users[serverConnection.id];
    let raised = !!(me && me.data && me.data.raisehand);
    serverConnection.userAction('setdata', serverConnection.id, {
        raisehand: raised ? null : true,
    });
    displayMessage(raised ? SR_I18N.strings.handLoweredToast : SR_I18N.strings.handRaisedToast);
};

document.getElementById('mediabutton').onclick = function(e) {
    e.preventDefault();
    presentFile();
};

document.getElementById('whiteboardbutton').onclick = async function(e) {
    e.preventDefault();
    const wb = await ensureWhiteboardLoaded();
    if(!wb)
        return;
    if(wb.isOpen())
        wb.close();
    else
        wb.open(true);
};

document.getElementById('recordbutton').onclick = function(e) {
    e.preventDefault();
    if(!serverConnection || !serverConnection.socket)
        return;
    let recording = SR_CORE.isRecordingActive(serverConnection.users);
    if(!recording) {
        let hasTrack = false;
        let checkMap = function(map) {
            for(let id in map) {
                let st = map[id] && map[id].stream;
                if(st && st.getTracks && st.getTracks().some(function(t) { return t.readyState === 'live'; }))
                    return true;
            }
            return false;
        };
        hasTrack = checkMap(serverConnection.up) || checkMap(serverConnection.down);
        if(!hasTrack) {
            displayWarning('برای ضبط روی سرور، ابتدا میکروفون، وبکم، اشتراک صفحه یا «ضبط تصویری تخته» را فعال کنید.');
            return;
        }
    }
    serverConnection.groupAction(recording ? 'unrecord' : 'record');
};

getSelectElement('filterselect').onchange = async function(e) {
    if(!(this instanceof HTMLSelectElement))
        throw new Error('Unexpected type for this');
    updateSettings({filter: this.value});
    let c = findUpMedia('camera');
    if(c) {
        let filter = (this.value && filters[this.value]) || null;
        if(filter)
            c.userdata.filterDefinition = filter;
        else
            delete c.userdata.filterDefinition;
        replaceUpStream(c);
    }
};

/**
 * Returns the desired max video throughput depending on the settings.
 *
 * @returns {number}
 */
function getMaxVideoThroughput() {
    let v = getSettings().send;
    let base = SR_CORE ? SR_CORE.bitrateForSendSetting(v) : 700000;
    if(autoDownshiftCap && autoDownshiftCap.maxBitrate > 0)
        return base > 0 ? Math.min(base, autoDownshiftCap.maxBitrate) : autoDownshiftCap.maxBitrate;
    return base;
}

getSelectElement('sendselect').onchange = async function(e) {
    if(!(this instanceof HTMLSelectElement))
        throw new Error('Unexpected type for this');
    updateSettings({send: this.value});
    await reconsiderSendParameters();
};

getSelectElement('simulcastselect').onchange = async function(e) {
    if(!(this instanceof HTMLSelectElement))
        throw new Error('Unexpected type for this');
    updateSettings({simulcast: this.value});
    await reconsiderSendParameters();
};

/**
 * Maps the state of the receive UI element to a protocol request.
 *
 * @param {string} what
 * @returns {Record<string,Array<string>>}
 */

function mapRequest(what) {
    switch(what) {
    case '':
        return {'': []};
    case 'audio':
        return {'': ['audio']};
    case 'screenshare':
        return {screenshare: ['audio','video'], '': ['audio']};
    case 'everything-low':
        return {'': ['audio','video-low']};
    case 'everything':
        return {'': ['audio','video']}
    default:
        throw new Error(`Unknown value ${what} in request`);
    }
}

/**
 * Like mapRequest, but for a single label.
 *
 * @param {string} what
 * @param {string} label
 * @returns {Array<string>}
 */

function mapRequestLabel(what, label) {
    let r = mapRequest(what);
    if(label in r)
        return r[label];
    else
        return r[''];
}


getSelectElement('requestselect').onchange = function(e) {
    e.preventDefault();
    if(!(this instanceof HTMLSelectElement))
        throw new Error('Unexpected type for this');
    updateSettings({request: this.value});
    serverConnection.request(mapRequest(this.value));
    reconsiderDownRate();
};

const activityDetectionInterval = 200;
const activityDetectionPeriod = 700;
const activityDetectionThreshold = 0.2;

getInputElement('activitybox').onchange = function(e) {
    if(!(this instanceof HTMLInputElement))
        throw new Error('Unexpected type for this');
    updateSettings({activityDetection: this.checked});
    for(let id in serverConnection.down) {
        let c = serverConnection.down[id];
        if(this.checked)
            c.setStatsInterval(activityDetectionInterval);
        else {
            c.setStatsInterval(0);
            setActive(c, false);
        }
    }
};

getInputElement('displayallbox').onchange = function(e) {
    if(!(this instanceof HTMLInputElement))
        throw new Error('Unexpected type for this');
    updateSettings({displayAll: this.checked});
    for(let id in serverConnection.down) {
        let c = serverConnection.down[id];
        let elt = document.getElementById('peer-' + c.localId);
        showHideMedia(c, elt);
    }
};


/**
 * @this {Stream}
 * @param {Record<string,any>} stats
 */
function gotUpStats(stats) {
    let c = this;

    let values = [];

    for(let id in stats) {
        if(stats[id] && stats[id]['outbound-rtp']) {
            let rate = stats[id]['outbound-rtp'].rate;
            if(typeof rate === 'number') {
                values.push(rate);
            }
        }
    }

    if(values.length === 0) {
        setUpLabel(c, '');
    } else {
        values.sort((x,y) => x - y);
        setUpLabel(c, values
                 .map(x => Math.round(x / 1000).toString())
                 .reduce((x, y) => x + '+' + y));
    }
}

/**
 * @param {Stream} c
 * @param {boolean} value
 */
function setActive(c, value) {
    if(value && c && c.source) {
        recentSpeakers.set(c.source, Date.now());
        if(activeSpeakerLimit)
            scheduleReconsiderDownRate();
    }
    let peer = document.getElementById('peer-' + c.localId);
    if(peer) {
        if(value)
            peer.classList.add('peer-active');
        else
            peer.classList.remove('peer-active');
    }

    let user = document.getElementById('user-' + c.source);
    if(user) {
        if(value)
            user.classList.add('user-status-active');
        else
            user.classList.remove('user-status-active');
    }
}

/**
 * @this {Stream}
 * @param {Record<string,any>} stats
 */
function gotDownStats(stats) {
    if(!getInputElement('activitybox').checked)
        return;

    let c = this;

    let maxEnergy = 0;

    c.pc.getReceivers().forEach(r => {
        let tid = r.track && r.track.id;
        let s = tid && stats[tid];
        let energy = s && s['inbound-rtp'] && s['inbound-rtp'].audioEnergy;
        if(typeof energy === 'number')
            maxEnergy = Math.max(maxEnergy, energy);
    });

    // totalAudioEnergy is defined as the integral of the square of the
    // volume, so square the threshold.
    if(maxEnergy > activityDetectionThreshold * activityDetectionThreshold) {
        c.userdata.lastVoiceActivity = Date.now();
        setActive(c, true);
    } else {
        let last = c.userdata.lastVoiceActivity;
        if(!last || Date.now() - last > activityDetectionPeriod)
            setActive(c, false);
    }
}

/**
 * Add an option to an HTMLSelectElement.
 *
 * @param {HTMLSelectElement} select
 * @param {string} label
 * @param {string} [value]
 */
function addSelectOption(select, label, value) {
    if(!value)
        value = label;
    for(let i = 0; i < select.children.length; i++) {
        let child = select.children[i];
        if(!(child instanceof HTMLOptionElement)) {
            console.warn('Unexpected select child');
            continue;
        }
        if(child.value === value) {
            if(child.label !== label) {
                child.label = label;
            }
            return;
        }
    }

    let option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    select.appendChild(option);
}

/**
 * Returns true if an HTMLSelectElement has an option with a given value.
 *
 * @param {HTMLSelectElement} select
 * @param {string} value
 */
function selectOptionAvailable(select, value) {
    let children = select.children;
    for(let i = 0; i < children.length; i++) {
        let child = select.children[i];
        if(!(child instanceof HTMLOptionElement)) {
            console.warn('Unexpected select child');
            continue;
        }
        if(child.value === value)
            return true;
    }
    return false;
}

/**
 * @param {HTMLSelectElement} select
 * @returns {string}
 */
function selectOptionDefault(select) {
    /* First non-empty option. */
    for(let i = 0; i < select.children.length; i++) {
        let child = select.children[i];
        if(!(child instanceof HTMLOptionElement)) {
            console.warn('Unexpected select child');
            continue;
        }
        if(child.value)
            return child.value;
    }
    /* The empty option is always available. */
    return '';
}

/**
  * True if we already went through setMediaChoices twice.
  *
  * @type {boolean}
  */
let mediaChoicesDone = false;

/**
 * Populate the media choices menu.
 *
 * Since media names might not be available before we call
 * getDisplayMedia, we call this function twice, the second time in order
 * to update the menu with user-readable labels.
 *
 * @param{boolean} done
 */
async function setMediaChoices(done) {
    if(mediaChoicesDone)
        return;

    let devices = [];
    try {
        if('mediaDevices' in navigator)
            devices = await navigator.mediaDevices.enumerateDevices();
    } catch(e) {
        console.error(e);
        return;
    }

    let cn = 1, mn = 1;

    devices.forEach(d => {
        let label = d.label;
        if(d.kind === 'videoinput') {
            if(!label)
                label = `Camera ${cn}`;
            addSelectOption(getSelectElement('videoselect'),
                            label, d.deviceId);
            cn++;
        } else if(d.kind === 'audioinput') {
            if(!label)
                label = `Microphone ${mn}`;
            addSelectOption(getSelectElement('audioselect'),
                            label, d.deviceId);
            mn++;
        }
    });

    mediaChoicesDone = done;
}


/**
 * @param {string} [localId]
 */
function newUpStream(localId) {
    if(!serverConnection)
        throw new Error("Not connected");
    let c = serverConnection.newUpStream(localId);
    c.onstatus = function(status) {
        setMediaStatus(c);
    };
    c.onerror = function(e) {
        console.error(e);
        displayError(e);
    };
    return c;
}

/**
 * Sets an up stream's video throughput and simulcast parameters.
 *
 * @param {Stream} c
 * @param {number} bps
 * @param {boolean} simulcast
 */
async function setSendParameters(c, bps, simulcast) {
    if(!c.up)
        throw new Error('Setting throughput of down stream');
    if(c.label === 'screenshare')
        simulcast = false;
    let senders = c.pc.getSenders();
    for(let i = 0; i < senders.length; i++) {
        let s = senders[i];
        if(!s.track || s.track.kind !== 'video')
            continue;
        let p = s.getParameters();
        if((!p.encodings ||
            !simulcast && p.encodings.length !== 1) ||
           (simulcast && p.encodings.length !== 2)) {
            await replaceUpStream(c);
            return;
        }
        p.encodings.forEach(e => {
            if(!e.rid || e.rid === 'h')
                e.maxBitrate = bps || unlimitedRate;
            else if(e.rid === 'l')
                e.maxBitrate = Math.min(simulcastRate, bps || simulcastRate);
        });
        try {
            await s.setParameters(p);
        } catch(e) {
            console.warn('setParameters failed:', e);
        }
    }
}

let reconsiderParametersTimer = null;

/**
 * Sets the send parameters for all up streams.
 */
async function reconsiderSendParameters() {
    cancelReconsiderParameters();
    let t = getMaxVideoThroughput();
    let s = doSimulcast();
    let promises = [];
    for(let id in serverConnection.up) {
        let c = serverConnection.up[id];
        promises.push(setSendParameters(c, t, s));
    }
    await Promise.all(promises);
}

/**
 * Schedules a call to reconsiderSendParameters after a delay.
 * The delay avoids excessive flapping.
 */
function scheduleReconsiderParameters() {
    cancelReconsiderParameters();
    reconsiderParametersTimer =
        setTimeout(reconsiderSendParameters, 10000 + Math.random() * 10000);
}

function cancelReconsiderParameters() {
    if(reconsiderParametersTimer) {
        clearTimeout(reconsiderParametersTimer);
        reconsiderParametersTimer = null;
    }
}

const unlimitedRate = 1000000000;
const simulcastRate = 100000;
const hqAudioRate = 128000;

/**
 * Decide whether we want to send simulcast.
 *
 * @returns {boolean}
 */
function doSimulcast() {
    switch(getSettings().simulcast) {
    case 'on':
        return true;
    case 'off':
        return false;
    default:
        let count = 0;
        for(let n in serverConnection.users) {
            if(!SR_I18N.isSystemClient(serverConnection.users[n].permissions)) {
                count++;
                if(count > 2)
                    break;
            }
        }
        if(count <= 2)
            return false;
        let bps = getMaxVideoThroughput();
        return bps <= 0 || bps >= 2 * simulcastRate;
    }
}

/**
 * Sets up c to send the given stream.  Some extra parameters are stored
 * in c.userdata.
 *
 * @param {Stream} c
 * @param {MediaStream} stream
 */

async function setUpStream(c, stream) {
    if(c.stream !== null)
        throw new Error("Setting nonempty stream");

    c.setStream(stream);

    // set up the handler early, in case setFilter fails.
    c.onclose = async replace => {
        await removeFilter(c);
        if(!replace) {
            stopStream(c.stream);
            if(c.userdata.onclose)
                c.userdata.onclose.call(c);
            delMedia(c.localId);
        }
    }

    await setFilter(c);

    /**
     * @param {MediaStreamTrack} t
     */
    function addUpTrack(t) {
        let settings = getSettings();
        if(c.label === 'camera') {
            if(t.kind === 'audio') {
                if(settings.localMute)
                    t.enabled = false;
            } else if(t.kind === 'video') {
                if(settings.blackboardMode) {
                    t.contentHint = 'detail';
                } else {
                    t.contentHint = 'motion';
                }
            }
        } else if(c.label === 'screenshare' && t.kind === 'video') {
            t.contentHint = 'detail';
        }
        t.onended = e => {
            stream.onaddtrack = null;
            stream.onremovetrack = null;
            c.close();
        };

        let encodings = [];
        let simulcast = c.label !== 'screenshare' && doSimulcast();
        if(t.kind === 'video') {
            let bps = getMaxVideoThroughput();
            // Firefox doesn't like us setting the RID if we're not
            // simulcasting.
            if(simulcast) {
                encodings.push({
                    rid: 'h',
                    maxBitrate: bps || unlimitedRate,
                });
                encodings.push({
                    rid: 'l',
                    scaleResolutionDownBy: 2,
                    maxBitrate: Math.min(simulcastRate, bps || simulcastRate),
                });
            } else {
                encodings.push({
                    maxBitrate: bps || unlimitedRate,
                });
            }
        } else {
            if(settings.hqaudio) {
                encodings.push({
                    maxBitrate: hqAudioRate,
                });
            }
        }
        let tr = c.pc.addTransceiver(t, {
            direction: 'sendonly',
            streams: [c.stream || stream],
            sendEncodings: encodings,
        });

        // Firefox before 110 does not implement sendEncodings, and
        // requires this hack, which throws an exception on Chromium.
        try {
            let p = tr.sender.getParameters();
            if(!p.encodings) {
                p.encodings = encodings;
                tr.sender.setParameters(p);
            }
        } catch(e) {
        }
    }

    // c.stream might be different from stream if there's a filter
    c.stream.getTracks().forEach(addUpTrack);

    stream.onaddtrack = function(e) {
        addUpTrack(e.track);
    };

    stream.onremovetrack = function(e) {
        let t = e.track;

        /** @type {RTCRtpSender} */
        let sender;
        c.pc.getSenders().forEach(s => {
            if(s.track === t)
                sender = s;
        });
        if(sender) {
            c.pc.removeTrack(sender);
        } else {
            console.warn('Removing unknown track');
        }

        let found = false;
        c.pc.getSenders().forEach(s => {
            if(s.track)
                found = true;
        });
        if(!found) {
            stream.onaddtrack = null;
            stream.onremovetrack = null;
            c.close();
        }
    };

    c.onstats = gotUpStats;
    c.setStatsInterval(2000);
}

/**
 * Replaces c with a freshly created stream, duplicating any relevant
 * parameters in c.userdata.
 *
 * @param {Stream} c
 * @returns {Promise<Stream>}
 */
async function replaceUpStream(c) {
    await removeFilter(c);
    let cn = newUpStream(c.localId);
    cn.label = c.label;
    if(c.userdata.filterDefinition)
        cn.userdata.filterDefinition = c.userdata.filterDefinition;
    if(c.userdata.onclose)
        cn.userdata.onclose = c.userdata.onclose;
    let media = /** @type{HTMLVideoElement} */
        (document.getElementById('media-' + c.localId));
    try {
        await setUpStream(cn, c.stream);
    } catch(e) {
        console.error(e);
        displayError(e);
        cn.close();
        c.close();
        return null;
    }

    await setMedia(cn,
                   cn.label === 'camera' && getSettings().mirrorView,
                   cn.label === 'video' && media);

    return cn;
}

/**
 * Replaces all up streams with the given label.  If label is null,
 * replaces all up stream.
 *
 * @param {string} label
 */
async function replaceUpStreams(label) {
    let promises = [];
    for(let id in serverConnection.up) {
        let c = serverConnection.up[id];
        if(label && c.label !== label)
            continue
        promises.push(replaceUpStream(c));
    }
    await Promise.all(promises);
}

/**
 * Closes and reopens the camera then replaces the camera stream.
 */
function replaceCameraStream() {
    let c = findUpMedia('camera');
    if(c && c.stream) {
        addLocalMedia(c.localId, {
            forceAudio: c.stream.getAudioTracks().length > 0,
            forceVideo: c.stream.getVideoTracks().length > 0,
        });
    }
}

/**
 * @param {string} [localId]
 * @param {{ audioOnly?: boolean, forceAudio?: boolean, forceVideo?: boolean }} [opts]
 */
async function addLocalMedia(localId, opts) {
    if(localMediaBusy)
        return false;
    if(!localId && findUpMedia('camera')) {
        displayWarning('دوربین یا میکروفون هم‌اکنون فعال است.');
        return false;
    }
    localMediaBusy = true;
    let muteBtnEl = /** @type {HTMLButtonElement|null} */(document.getElementById('mutebutton'));
    let camBtnEl = /** @type {HTMLButtonElement|null} */(document.getElementById('webcambutton'));
    if(muteBtnEl) muteBtnEl.disabled = true;
    if(camBtnEl) camBtnEl.disabled = true;
    try {
    let settings = getSettings();
    let options = opts || {};

    let wantAudio = options.audioOnly ? true : (options.forceAudio !== undefined ? options.forceAudio : !!settings.audio);
    let wantVideo = options.audioOnly ? false : (options.forceVideo !== undefined ? options.forceVideo : !!settings.video);

    /** @type{boolean|MediaTrackConstraints} */
    let audio = wantAudio ? (settings.audio ? {deviceId: settings.audio} : {}) : false;
    /** @type{boolean|MediaTrackConstraints} */
    let video = wantVideo ? (settings.video ? {deviceId: settings.video} : {}) : false;

    if(video && typeof video === 'object') {
        let resolution = settings.resolution;
        if(resolution) {
            video.width = { ideal: resolution[0] };
            video.height = { ideal: resolution[1] };
        } else if(settings.blackboardMode) {
            video.width = { min: 640, ideal: 1920 };
            video.height = { min: 400, ideal: 1080 };
        } else {
            video.aspectRatio = { ideal: 16/9 };
        }
        if(autoDownshiftCap && autoDownshiftCap.width > 0 && autoDownshiftCap.height > 0 && !settings.blackboardMode) {
            let curW = (video.width && typeof video.width === 'object' && video.width.ideal) ? video.width.ideal : 1280;
            let curH = (video.height && typeof video.height === 'object' && video.height.ideal) ? video.height.ideal : 720;
            if(curW > autoDownshiftCap.width || curH > autoDownshiftCap.height) {
                video.width = { ideal: autoDownshiftCap.width };
                video.height = { ideal: autoDownshiftCap.height };
            }
        }
    }

    if(audio && typeof audio === 'object') {
        if(!settings.preprocessing) {
            audio.echoCancellation = false;
            audio.noiseSuppression = false;
            audio.autoGainControl = false;
        }
    }

    let old = serverConnection.findByLocalId(localId);
    if(old) {
        // make sure that the camera is released before we try to reopen it
        await removeFilter(old);
        stopStream(old.stream);
    }

    if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        if(old) {
            try { old.close(); } catch(err) { /* ignore */ }
        }
        displayError('دسترسی به دوربین و میکروفن فقط روی اتصال امن (HTTPS یا localhost) امکان‌پذیر است.');
        return false;
    }

    let constraints = {audio: audio, video: video};
    /** @type {MediaStream} */
    let stream = null;
    try {
        stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch(e) {
        if(old) {
            try { old.close(); } catch(err) { /* ignore */ }
        }
        displayError(e);
        return false;
    }

    setMediaChoices(true);

    let c;

    try {
        c = newUpStream(localId);
    } catch(e) {
        stopStream(stream);
        console.log(e);
        displayError(e);
        return false;
    }

    c.label = 'camera';

    if(video && settings.filter) {
        let filter = filters[settings.filter];
        if(filter)
            c.userdata.filterDefinition = filter;
        else
            displayWarning(`فیلتر ناشناخته: ${settings.filter}`);
    }

    let mediaOk = true;
    try {
        await setUpStream(c, stream);
        await setMedia(c, settings.mirrorView);
    } catch(e) {
        mediaOk = false;
        console.error(e);
        displayError(e);
        c.close();
    }
    setButtonsVisibility();
    return mediaOk;
    } finally {
        localMediaBusy = false;
        if(muteBtnEl) muteBtnEl.disabled = false;
        if(camBtnEl) camBtnEl.disabled = false;
    }
}

let safariScreenshareDone = false;

async function addShareMedia() {
    if(!safariScreenshareDone) {
        if(isSafari()) {
            let ok = confirm(
                'Screen sharing in Safari is broken.  ' +
                    'It will work at first, ' +
                    'but then your video will randomly freeze.  ' +
                    'Are you sure that you wish to enable screensharing?'
            );
            if(!ok)
                return
        }
        safariScreenshareDone = true;
    }

    /** @type {MediaStream} */
    let stream = null;
    try {
        if(!('getDisplayMedia' in navigator.mediaDevices))
            throw new Error('Your browser does not support screen sharing');
        stream = await navigator.mediaDevices.getDisplayMedia({
            video: true,
            audio: true,
        });
    } catch(e) {
        console.error(e);
        displayError(e);
        return;
    }

    let c = newUpStream();
    c.label = 'screenshare';
    await setUpStream(c, stream);
    await setMedia(c);
    setButtonsVisibility();
}

/**
 * @param {File} file
 */
async function addFileMedia(file) {
    let url = URL.createObjectURL(file);
    let video = document.createElement('video');
    video.src = url;
    video.controls = true;
    let stream;
    /** @ts-ignore */
    if(video.captureStream)
        /** @ts-ignore */
        stream = video.captureStream();
    /** @ts-ignore */
    else if(video.mozCaptureStream)
        /** @ts-ignore */
        stream = video.mozCaptureStream();
    else {
        displayError('مرورگر شما از پخش فایل مدیا پشتیبانی نمی‌کند.');
        return;
    }

    let c = newUpStream();
    c.label = 'video';
    c.userdata.onclose = function() {
        let media = /** @type{HTMLVideoElement} */
            (document.getElementById('media-' + this.localId));
        if(media && media.src) {
            URL.revokeObjectURL(media.src);
            media.removeAttribute('src');
        }
    };
    video.onended = function() {
        // Keep the media element open so the presenter can replay it without re-uploading.
        displayMessage('پخش فایل به پایان رسید؛ می‌توانید دوباره آن را پخش کنید یا با دکمه بستن حذف نمایید.');
    };
    await setUpStream(c, stream);

    let presenting = !!findUpMedia('camera');
    let muted = getSettings().localMute;
    if(presenting && !muted) {
        setLocalMute(true, true);
        displayWarning(SR_I18N.strings.mutedForMediaToast);
    }

    await setMedia(c, false, video);
    c.userdata.play = true;
    setButtonsVisibility();
}

/**
 * @param {MediaStream} s
 */
function stopStream(s) {
    s.getTracks().forEach(t => {
        try {
            t.stop();
        } catch(e) {
            console.warn(e);
        }
    });
}

/**
 * closeUpMedia closes all up connections with the given label.  If label
 * is null, it closes all up connections.
 *
 * @param {string} [label]
*/
function closeUpMedia(label) {
    for(let id in serverConnection.up) {
        let c = serverConnection.up[id];
        if(label && c.label !== label)
            continue
        c.close();
    }
}

/**
 * @param {string} label
 * @returns {Stream}
 */
function findUpMedia(label) {
    if(!serverConnection)
        return null;
    for(let id in serverConnection.up) {
        let c = serverConnection.up[id];
        if(c.label === label)
            return c;
    }
    return null;
}

/**
 * @param {boolean} mute
 */
function muteLocalTracks(mute) {
    if(!serverConnection)
        return;
    for(let id in serverConnection.up) {
        let c = serverConnection.up[id];
        if(c.label === 'camera') {
            let stream = c.stream;
            stream.getTracks().forEach(t => {
                if(t.kind === 'audio') {
                    t.enabled = !mute;
                }
            });
        }
    }
}

/**
 * @param {string} id
 * @param {boolean} force
 * @param {boolean} [value]
 */
function forceDownRate(id, force, value) {
    let c = serverConnection.down[id];
    if(!c)
        throw new Error("Unknown down stream");
    if('requested' in c.userdata) {
        if(force)
            c.userdata.requested.force = !!value;
        else
            delete(c.userdata.requested.force);
    } else {
        if(force)
            c.userdata.requested = {force: value};
    }
    reconsiderDownRate(id);
}

/**
 * Maps 'video' to 'video-low'.  Returns null if nothing changed.
 *
 * @param {string[]} requested
 * @returns {string[]}
 */
function mapVideoToLow(requested) {
    let result = [];
    let found = false;
    for(let i = 0; i < requested.length; i++) {
        let r = requested[i];
        if(r === 'video') {
            r = 'video-low';
            found = true;
        }
        result.push(r);
    }
    if(!found)
        return null;
    return result;
}

/**
 * Reconsider the video track requested for a given down stream.
 *
 * @param {string} [id] - the id of the track to reconsider, all if null.
 */
function reconsiderDownRate(id) {
    if(!serverConnection)
        return;
    if(!id) {
        for(let id in serverConnection.down) {
            reconsiderDownRate(id);
        }
        return;
    }
    let c = serverConnection.down[id];
    if(!c)
        throw new Error("Unknown down stream");
    let normalrequest = mapRequestLabel(getSettings().request, c.label);

    let requestlow = mapVideoToLow(normalrequest);
    if(requestlow === null)
        return;

    let old = c.userdata.requested;
    let low = false;
    if(old && ('force' in old)) {
        low = old.force;
    } else if(old && old.offscreen && c.label === 'camera' && c.localId !== pinnedLocalId) {
        low = true;
    } else if(activeSpeakerLimit && c.label === 'camera' && c.localId !== pinnedLocalId) {
        const camIds = [];
        for(let id in serverConnection.down) {
            const st = serverConnection.down[id];
            if(st && st.label === 'camera' && st.source)
                camIds.push({ src: st.source, ts: recentSpeakers.get(st.source) || 0 });
        }
        if(camIds.length > 3) {
            camIds.sort((a, b) => b.ts - a.ts);
            const keep = new Set(camIds.slice(0, 3).map(x => x.src));
            if(!keep.has(c.source))
                low = true;
        }
    } else {
        let media = /** @type {HTMLVideoElement} */
            (document.getElementById('media-' + c.localId));
        if(!media)
            return;
        let w = media.scrollWidth;
        let h = media.scrollHeight;
        if(w && h && w * h <= 320 * 240) {
            low = true;
        }
    }

    if(low !== !!(old && old.low)) {
        if('requested' in c.userdata)
            c.userdata.requested.low = low;
        else
            c.userdata.requested = {low: low};
        c.request(low ? requestlow : null);
    }
}

let reconsiderDownRateTimer = null;

/**
 * Schedules reconsiderDownRate() to be run later.  The delay avoids too
 * much recomputations when resizing the window.
 */
function scheduleReconsiderDownRate() {
    if(reconsiderDownRateTimer)
        return;
    reconsiderDownRateTimer =
        setTimeout(() => {
            reconsiderDownRateTimer = null;
            reconsiderDownRate();
        }, 200);
}

/**
 * setMedia adds a new media element corresponding to stream c.
 *
 * @param {Stream} c
 * @param {boolean} [mirror]
 *     - whether to mirror the video
 * @param {HTMLVideoElement} [video]
 *     - the video element to add.  If null, a new element with custom
 *       controls will be created.
 */
async function setMedia(c, mirror, video) {
    let div = document.getElementById('peer-' + c.localId);
    if(!div) {
        div = document.createElement('div');
        div.id = 'peer-' + c.localId;
        div.classList.add('peer');
        let peersdiv = document.getElementById('peers');
        peersdiv.appendChild(div);
    }

    showHideMedia(c, div)

    let media = /** @type {HTMLVideoElement} */
        (document.getElementById('media-' + c.localId));
    if(!media) {
        if(video) {
            media = video;
        } else {
            media = document.createElement('video');
            if(c.up)
                media.muted = true;
        }

        media.classList.add('media');
        media.autoplay = true;
        media.playsInline = true;
        media.id = 'media-' + c.localId;
        div.appendChild(media);
        addCustomControls(media, div, c, !!video);
    }

    if(mirror)
        media.classList.add('mirror');
    else
        media.classList.remove('mirror');

    if(!video && media.srcObject !== c.stream)
        media.srcObject = c.stream;
    attachStreamToLocalRecorder(c.stream);

    if(!c.up) {
        media.onfullscreenchange = function(e) {
            forceDownRate(c.id, document.fullscreenElement === media, false);
        }
    }

    let label = document.getElementById('label-' + c.localId);
    if(!label) {
        label = document.createElement('div');
        label.id = 'label-' + c.localId;
        label.classList.add('label');
        label.classList.add(c.up ? 'up-stream' : 'down-stream');
        label.dataset.defaultText = '';
        label.dataset.fallbackText = '';
        label.dataset.showFallback = 'false';
        label.onclick = function() {
            let showFallback = (label.dataset.showFallback === 'true');
            label.dataset.showFallback = showFallback ? 'false' : 'true';
            updateLabelElement(label);
        };
        div.appendChild(label);
    }

    setUpLabel(c, '');
    setMediaStatus(c);

    showVideo();
    resizePeers();
}


/**
 * @param {Stream} c
 * @param {HTMLElement} elt
 */
function syncVolumeControl(c) {
    let controls = document.getElementById('controls-' + c.localId);
    let media = /** @type {HTMLVideoElement|null} */(document.getElementById('media-' + c.localId));
    if(!controls)
        return;
    let volume = getVideoButton(controls, 'volume');
    if(!volume)
        return;
    let hasAudio = !!(c.stream && c.stream.getAudioTracks && c.stream.getAudioTracks().length > 0);
    volume.classList.toggle('invisible', !!(c.up || !hasAudio));
    if(!c.up && hasAudio && media) {
        setVolumeButton(media.muted,
                        getVideoButton(controls, "volume-mute"),
                        getVideoButton(controls, "volume-slider"));
    }
}

function showHideMedia(c, elt) {
    let hasVideo = false;
    if(c.stream) {
        let tracks = c.stream.getTracks();
        for(let i = 0; i < tracks.length; i++) {
            if(tracks[i].kind === 'video') {
                hasVideo = true;
                break;
            }
        }
    }
    syncVolumeControl(c);
    // Avoid showing an empty black webcam box for mic-only streams unless displayAll is enabled
    let display = hasVideo || c.label === 'video' || (!c.up && !!getSettings().displayAll);
    if(display)
        elt.classList.remove('peer-hidden');
    else
        elt.classList.add('peer-hidden');
    updateMediaStageLayout();
}

/**
 * resetMedia resets the source stream of the media element associated
 * with c.  This has the side-effect of resetting any frozen frames.
 *
 * @param {Stream} c
 */
function resetMedia(c) {
    let media = /** @type {HTMLVideoElement} */
        (document.getElementById('media-' + c.localId));
    if(!media) {
        console.error("Resetting unknown media element")
        return;
    }
    media.srcObject = media.srcObject;
}

/**
 * @param {Element} elt
 */
function cloneHTMLElement(elt) {
    if(!(elt instanceof HTMLElement))
        throw new Error('Unexpected element type');
    return /** @type{HTMLElement} */(elt.cloneNode(true));
}

/**
 * @param {HTMLVideoElement} media
 * @param {HTMLElement} container
 * @param {Stream} c
 * @param {boolean} toponly
 */
function addCustomControls(media, container, c, toponly) {
    if(!toponly && !document.getElementById('controls-' + c.localId)) {
        media.controls = false;

        let template =
            document.getElementById('videocontrols-template').firstElementChild;
        let controls = cloneHTMLElement(template);
        controls.id = 'controls-' + c.localId;

        let volume = getVideoButton(controls, 'volume');
        let hasAudio = !!(c.stream && c.stream.getAudioTracks && c.stream.getAudioTracks().length > 0);

        if(volume)
            volume.classList.toggle('invisible', !!(c.up || !hasAudio));
        if(!c.up && hasAudio) {
            setVolumeButton(media.muted,
                            getVideoButton(controls, "volume-mute"),
                            getVideoButton(controls, "volume-slider"));
        }
        if(c.stream && typeof c.stream.addEventListener === 'function') {
            c.stream.addEventListener('addtrack', function() { syncVolumeControl(c); });
            c.stream.addEventListener('removetrack', function() { syncVolumeControl(c); });
        }
        let playBtn = getVideoButton(controls, 'video-play');
        if(playBtn && c.label !== 'video') {
            playBtn.classList.add('invisible');
            media.addEventListener('pause', function() { playBtn.classList.remove('invisible'); });
            media.addEventListener('play', function() { playBtn.classList.add('invisible'); });
        }
        container.appendChild(controls);
    }

    if(c.up && !document.getElementById('topcontrols-' + c.localId)) {
        let toptemplate =
            document.getElementById('topvideocontrols-template').firstElementChild;
        let topcontrols = cloneHTMLElement(toptemplate);
        topcontrols.id = 'topcontrols-' + c.localId;
        container.appendChild(topcontrols);
    }
    registerControlHandlers(c.localId, media, container, c);
}

/**
 * @param {HTMLElement} container
 * @param {string} name
 */
function getVideoButton(container, name) {
    return /** @type {HTMLElement} */(container.getElementsByClassName(name)[0]);
}

/**
 * @param {boolean} muted
 * @param {HTMLElement} button
 * @param {HTMLElement} slider
 */
function setVolumeButton(muted, button, slider) {
    let useEl = button.querySelector ? button.querySelector('use') : null;
    if(useEl) {
        useEl.setAttribute('href', muted ? '/icons.svg#icon-volume-x' : '/icons.svg#icon-volume-2');
    }

    if(!(slider instanceof HTMLInputElement))
        throw new Error("Couldn't find volume slider");
    slider.disabled = muted;
}

/**
 * @param {string} localId
 * @param {HTMLVideoElement} media
 * @param {HTMLElement} container
 * @param {Stream} [streamObj]
 */
function registerControlHandlers(localId, media, container, streamObj) {
    let c = streamObj || (serverConnection && serverConnection.findByLocalId(localId));
    let play = getVideoButton(container, 'video-play');
    if(play) {
        play.onclick = function(event) {
            event.preventDefault();
            media.play();
        };
    }

    let pin = getVideoButton(container, 'video-pin');
    if(pin) {
        pin.onclick = function(event) {
            event.preventDefault();
            pinnedLocalId = (pinnedLocalId === localId) ? null : localId;
            updateMediaStageLayout();
            resizePeers();
            scheduleReconsiderDownRate();
        };
    }

    let stop = getVideoButton(container, 'video-stop');
    if(stop) {
        stop.onclick = function(event) {
            event.preventDefault();
            try {
                let c = serverConnection.findByLocalId(localId);
                if(!c)
                    throw new Error('Closing unknown stream');
                if(c.id === whiteboardStreamId && window['SkyroomWhiteboard'])
                    window['SkyroomWhiteboard'].stopShare(true);
                c.close();
            } catch(e) {
                console.error(e);
                displayError(e);
            }
        };
    }

    let volume = getVideoButton(container, 'volume');
    if(volume) {
        volume.onclick = function(event) {
            let target = /** @type{HTMLElement} */(event.target);
            let muteBtn = target.closest ? /** @type{HTMLElement|null} */(target.closest('.volume-mute')) : null;
            if(!muteBtn)
                return;
            event.preventDefault();
            media.muted = !media.muted;
            setVolumeButton(media.muted, muteBtn,
                            getVideoButton(volume, "volume-slider"));
        };
        volume.oninput = function() {
            let slider = /** @type{HTMLInputElement} */
                (getVideoButton(volume, "volume-slider"));
            media.volume = parseFloat(slider.value) / 100;
        };
    }

    let pip = getVideoButton(container, 'pip');
    if(pip) {
        if(HTMLVideoElement.prototype.requestPictureInPicture) {
            pip.onclick = function(e) {
                e.preventDefault();
                if(media.requestPictureInPicture) {
                    media.requestPictureInPicture();
                } else {
                    displayWarning('قابلیت تصویر در تصویر پشتیبانی نمی‌شود.');
                }
            };
        } else {
            pip.classList.add('invisible');
        }
    }

    let fs = getVideoButton(container, 'fullscreen');
    if(fs) {
        if(HTMLVideoElement.prototype.requestFullscreen ||
           /** @ts-ignore */
           HTMLVideoElement.prototype.webkitRequestFullscreen) {
            fs.onclick = function(e) {
                e.preventDefault();
                if(media.requestFullscreen) {
                    media.requestFullscreen();
                /** @ts-ignore */
                } else if(media.webkitRequestFullscreen) {
                    /** @ts-ignore */
                    media.webkitRequestFullscreen();
                } else {
                    displayWarning('حالت تمام‌صفحه پشتیبانی نمی‌شود.');
                }
            };
        } else {
            fs.classList.add('invisible');
        }
    }

    if(c && !c.up && c.label === 'camera' && typeof IntersectionObserver !== 'undefined') {
        if(!peerVisibilityObserver) {
            peerVisibilityObserver = new IntersectionObserver(function(entries) {
                entries.forEach(function(entry) {
                    let lid = observedPeers.get(entry.target);
                    if(!lid || !serverConnection) return;
                    let st = serverConnection.down[lid];
                    if(!st) return;
                    if(!st.userdata.requested)
                        st.userdata.requested = {};
                    let isOff = !entry.isIntersecting;
                    if(!!st.userdata.requested.offscreen !== isOff) {
                        st.userdata.requested.offscreen = isOff;
                        reconsiderDownRate(lid);
                    }
                });
            }, { rootMargin: '120px', threshold: 0.01 });
        }
        observedPeers.set(container, c.id);
        peerVisibilityObserver.observe(container);
    }
}

/**
 * @param {string} localId
 */
function delMedia(localId) {
    let peer = document.getElementById('peer-' + localId);
    if(!peer)
        return;

    if(peerVisibilityObserver && observedPeers.has(peer)) {
        peerVisibilityObserver.unobserve(peer);
        observedPeers.delete(peer);
    }

    let media = /** @type{HTMLVideoElement} */
        (document.getElementById('media-' + localId));

    if(media)
        media.srcObject = null;
    if(peer.parentElement)
        peer.parentElement.removeChild(peer);
    if(pinnedLocalId === localId)
        pinnedLocalId = null;

    setButtonsVisibility();
    updateMediaStageLayout();
    resizePeers();
    hideVideo();
}

/**
 * @param {Stream} c
 */
function setMediaStatus(c) {
    let state = c && c.pc && c.pc.iceConnectionState;
    let good = state === 'connected' || state === 'completed';

    let media = document.getElementById('media-' + c.localId);
    if(!media) {
        console.warn('Setting status of unknown media.');
        return;
    }
    if(good) {
        media.classList.remove('media-failed');
        if(c.userdata.play) {
            if(media instanceof HTMLMediaElement)
                media.play().catch(e => {
                    console.error(e);
                    displayError(e);
                });
            delete(c.userdata.play);
        }
    } else {
        media.classList.add('media-failed');
    }

    if(!c.up && state === 'failed') {
        let from = c.username ?
            `از کاربر ${c.username}` :
            'از کاربر ناشناس';
        displayWarning(`دریافت مدیا ${from} ناموفق بود؛ تلاش مجدد ادامه دارد...`);
    }
}


/**
 * @param {Stream} c
 * @param {string} [fallback]
 */
function setUpLabel(c, fallback) {
    let label = document.getElementById('label-' + c.localId);
    if(!label)
        return;
    label.dataset.defaultText = c.username;
    label.dataset.fallbackText = fallback;
    updateLabelElement(label);
}

/**
 * @param {HTMLElement} label
 */
function updateLabelElement(label) {
    let defaultText = label.dataset.defaultText;
    let fallbackText = label.dataset.fallbackText;
    let showFallback = (label.dataset.showFallback === 'true');
    if(showFallback) {
        label.textContent = fallbackText || '(unknown)';
        label.classList.add('label-fallback');
    } else {
        label.textContent = defaultText;
        label.classList.remove('label-fallback');
    }
}

function resizePeers() {
    if (!serverConnection)
        return;
    let peers = document.getElementById('peers');
    if (!peers)
        return;
    let visibleStage = 0;
    for (let i = 0; i < peers.children.length; i++) {
        if (!peers.children[i].classList.contains('peer-hidden'))
            visibleStage++;
    }
    if (!visibleStage)
        return;
    let cols = visibleStage === 1 ? 1 : Math.ceil(Math.sqrt(visibleStage));
    let rows = Math.ceil(visibleStage / cols);
    peers.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    peers.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
    let media_list = peers.querySelectorAll(".media");
    for (let i = 0; i < media_list.length; i++) {
        let media = media_list[i];
        if (media instanceof HTMLMediaElement)
            media.style.maxHeight = '';
    }
}

/**
 * Lexicographic order, with case differences secondary.
 * @param{string} a
 * @param{string} b
 */
function stringCompare(a, b) {
    let la = a.toLowerCase();
    let lb = b.toLowerCase();
    if(la < lb)
        return -1;
    else if(la > lb)
        return +1;
    else if(a < b)
        return -1;
    else if(a > b)
        return +1;
    return 0
}

/**
 * @param {string} v
 */
function dateFromInput(v) {
    let d = new Date(v);
    if(d.toString() === 'Invalid Date')
        throw new Error('Invalid date');
    return d;
}

/**
 * @param {Date} d
 */
function dateToInput(d) {
    let dd = new Date(d);
    dd.setMinutes(dd.getMinutes() - dd.getTimezoneOffset());
    return dd.toISOString().slice(0, -1);
}

function inviteMenu() {
    let d = /** @type {HTMLDialogElement} */
        (document.getElementById('invite-dialog'));
    if(!('HTMLDialogElement' in window) || !d.showModal) {
        displayError('مرورگر شما از پنجره محاوره‌ای پشتیبانی نمی‌کند.');
        return;
    }
    d.returnValue = '';
    let c = getButtonElement('invite-cancel');
    c.onclick = function(e) { d.close('cancel'); };
    let u = getInputElement('invite-username');
    u.value = '';
    let roleSel = /** @type {HTMLSelectElement|null} */(document.getElementById('invite-role'));
    if(roleSel) {
        let perms = (serverConnection && serverConnection.permissions) || [];
        let isOp = perms.indexOf('op') >= 0;
        let canPresent = perms.indexOf('present') >= 0;
        Array.from(roleSel.options).forEach(function(opt) {
            if(opt.value === 'op') opt.disabled = !isOp;
            else if(opt.value === 'present') opt.disabled = !(isOp || canPresent);
        });
        roleSel.value = isOp ? 'message' : (canPresent ? 'present' : 'message');
    }
    let now = new Date();
    now.setMilliseconds(0);
    now.setSeconds(0);
    let nb = getInputElement('invite-not-before');
    nb.min = dateToInput(now);
    let ex = getInputElement('invite-expires');
    let expires = new Date(now);
    expires.setDate(expires.getDate() + 2);
    ex.min = dateToInput(now);
    ex.value = dateToInput(expires);
    d.showModal();
}

document.getElementById('invite-dialog').onclose = function(e) {
    if(!(this instanceof HTMLDialogElement))
        throw new Error('Unexpected type for this');
    let dialog = /** @type {HTMLDialogElement} */(this);
    if(dialog.returnValue !== 'invite')
        return;
    let u = getInputElement('invite-username');
    let username = u.value.trim() || null;
    let nb = getInputElement('invite-not-before');
    let notBefore = null;
    if(nb.value) {
        try {
            notBefore = dateFromInput(nb.value);
        } catch(e) {
            displayError(`تاریخ نامعتبر (${nb.value}): ${e.message}`);
            return;
        }
    }
    let ex = getInputElement('invite-expires');
    let expires = null;
    if(ex.value) {
        try {
            expires = dateFromInput(ex.value);
        } catch(e) {
            displayError(`تاریخ نامعتبر (${ex.value}): ${e.message}`);
            return;
        }
    }
    let template = {}
    let roleSel = /** @type {HTMLSelectElement|null} */(document.getElementById('invite-role'));
    let chosenRole = roleSel ? roleSel.value : 'message';
    let permsMap = {
        observe: ['observe'],
        message: ['message'],
        present: ['present', 'message'],
        op: ['op', 'present', 'message'],
    };
    if(chosenRole === 'observe')
        template.permissions = [];
    else
        template.permissions = permsMap[chosenRole] || ['message'];
    if(username)
        template.username = username;
    if(notBefore)
        template['not-before'] = notBefore;
    if(expires)
        template.expires = expires;
    makeToken(template);
};

// =========================================================================
// Skyroom Incremental Users List (optimized for 200 concurrent attendees)
// =========================================================================
const userRows = new Map();
const raisedTimestamps = new Map();
const dirtyUserIds = new Set();
let userListFlushScheduled = false;
let userListNeedsSort = false;
let expandedUserId = null;
let userSearchQuery = '';
let userSearchDebounce = null;
let raiseOrderCounter = 1;

function makeSvgIcon(iconName, extraClass) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'icon icon-sm' + (extraClass ? ' ' + extraClass : ''));
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '/icons.svg#' + iconName);
    svg.appendChild(use);
    return svg;
}

function makeActionChip(label, action, userId, cls, roleArg) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sr-chip-btn' + (cls ? ' ' + cls : '');
    btn.textContent = label;
    btn.dataset.action = action;
    btn.dataset.userId = userId;
    if (roleArg)
        btn.dataset.role = roleArg;
    return btn;
}

function buildUserActionsDrawer(id, userinfo) {
    const wrap = document.createElement('div');
    wrap.className = 'sr-user-actions';
    const isSelf = id === serverConnection.id;
    const myPerms = serverConnection.permissions || [];
    const amOp = myPerms.indexOf('op') >= 0;

    if (isSelf) {
        const row = document.createElement('div');
        row.className = 'sr-user-quick-row';
        const raised = !!(userinfo.data && userinfo.data.raisehand);
        row.appendChild(makeActionChip(raised ? 'پایین آوردن دست' : 'بالا بردن دست', 'toggle-hand', id, raised ? 'is-approve' : ''));
        row.appendChild(makeActionChip('تازه‌سازی صدا و تصویر', 'renegotiate', id, ''));
        if (myPerms.indexOf('present') >= 0 && canFile())
            row.appendChild(makeActionChip('پخش فایل مدیا', 'broadcast-file', id, ''));
        if (myPerms.indexOf('token') >= 0)
            row.appendChild(makeActionChip('دعوت کاربر', 'invite', id, ''));
        wrap.appendChild(row);
        return wrap;
    }

    const perms = userinfo.permissions || [];
    const hasPresent = perms.indexOf('present') >= 0;
    const hasMessage = perms.indexOf('message') >= 0;
    const handRaised = !!(userinfo.data && userinfo.data.raisehand);
    const roleMeta = SR_I18N.getRoleMeta(perms);

    if (amOp) {
        const quick = document.createElement('div');
        quick.className = 'sr-user-quick-row';
        if (handRaised && !hasPresent) {
            quick.appendChild(makeActionChip('تأیید صحبت', 'approve-hand', id, 'is-approve'));
        }
        quick.appendChild(makeActionChip(hasPresent ? 'لغو ارائه' : 'اعطای ارائه', hasPresent ? 'unpresent' : 'present', id, hasPresent ? 'is-danger' : 'is-approve'));
        if (hasPresent)
            quick.appendChild(makeActionChip('قطع میکروفون', 'mute', id, ''));
        wrap.appendChild(quick);

        const roleRow = document.createElement('div');
        roleRow.className = 'sr-user-quick-row';
        roleRow.appendChild(makeActionChip('اپراتور', 'set-role', id, roleMeta.key === 'op' ? 'is-selected' : '', 'op'));
        roleRow.appendChild(makeActionChip('ارائه‌دهنده', 'set-role', id, roleMeta.key === 'present' ? 'is-selected' : '', 'present'));
        roleRow.appendChild(makeActionChip('کاربر عادی', 'set-role', id, roleMeta.key === 'guest' ? 'is-selected' : '', 'guest'));
        wrap.appendChild(roleRow);
    }

    const opsRow = document.createElement('div');
    opsRow.className = 'sr-user-quick-row';
    opsRow.appendChild(makeActionChip('پیام خصوصی', 'private-msg', id, 'is-primary'));
    opsRow.appendChild(makeActionChip('ارسال فایل', 'send-file', id, ''));
    if (amOp) {
        opsRow.appendChild(makeActionChip(hasMessage ? 'بستن چت' : 'باز کردن چت', hasMessage ? 'shutup' : 'unshutup', id, ''));
        opsRow.appendChild(makeActionChip('اطلاعات IP', 'identify', id, ''));
        opsRow.appendChild(makeActionChip('اخراج', 'kick', id, 'is-danger'));
    }
    wrap.appendChild(opsRow);
    return wrap;
}

function createUserRowEntry(id) {
    const item = document.createElement('div');
    item.id = 'user-' + id;
    item.className = 'sr-user-item';
    item.setAttribute('role', 'listitem');
    item.dataset.userId = id;

    const row = document.createElement('div');
    row.className = 'sr-user-row';

    const avatar = document.createElement('div');
    avatar.className = 'sr-user-avatar';

    const meta = document.createElement('div');
    meta.className = 'sr-user-meta';

    const nameEl = document.createElement('span');
    nameEl.className = 'sr-user-name';
    meta.appendChild(nameEl);

    const selfTag = document.createElement('span');
    selfTag.className = 'sr-user-self-tag invisible';
    selfTag.textContent = SR_I18N.strings.selfBadge;
    meta.appendChild(selfTag);

    const indicators = document.createElement('div');
    indicators.className = 'sr-user-indicators';

    const handBadge = document.createElement('span');
    handBadge.className = 'sr-hand-badge invisible';
    handBadge.title = 'درخواست صحبت (دست بالا)';
    handBadge.appendChild(makeSvgIcon('icon-hand'));

    const micBadge = document.createElement('span');
    micBadge.className = 'sr-media-badge is-on invisible';
    micBadge.title = 'میکروفون فعال';
    micBadge.appendChild(makeSvgIcon('icon-mic'));

    const camBadge = document.createElement('span');
    camBadge.className = 'sr-media-badge is-on invisible';
    camBadge.title = 'وبکم فعال';
    camBadge.appendChild(makeSvgIcon('icon-video'));

    const screenBadge = document.createElement('span');
    screenBadge.className = 'sr-media-badge is-on invisible';
    screenBadge.title = 'اشتراک صفحه';
    screenBadge.appendChild(makeSvgIcon('icon-screen-share'));

    const chatMuteBadge = document.createElement('span');
    chatMuteBadge.className = 'sr-media-badge is-chat-muted invisible';
    chatMuteBadge.title = 'امکان ارسال پیام بسته است';
    chatMuteBadge.appendChild(makeSvgIcon('icon-lock'));

    indicators.appendChild(handBadge);
    indicators.appendChild(screenBadge);
    indicators.appendChild(camBadge);
    indicators.appendChild(micBadge);
    indicators.appendChild(chatMuteBadge);

    row.appendChild(avatar);
    row.appendChild(meta);
    row.appendChild(indicators);
    item.appendChild(row);

    return {
        el: item,
        avatarEl: avatar,
        nameEl: nameEl,
        selfTagEl: selfTag,
        handEl: handBadge,
        micEl: micBadge,
        camEl: camBadge,
        screenEl: screenBadge,
        chatMuteEl: chatMuteBadge,
        actionsEl: null,
        roleKey: '',
    };
}

function patchUserRow(id, entry, userinfo) {
    const perms = userinfo.permissions || [];
    const roleMeta = SR_I18N.getRoleMeta(perms);
    const displayName = userinfo.username ? userinfo.username : SR_I18N.strings.anonymous;
    const isSelf = serverConnection && id === serverConnection.id;

    if (entry.roleKey !== roleMeta.colorClass) {
        if (entry.roleKey)
            entry.el.classList.remove(entry.roleKey);
        entry.el.classList.add(roleMeta.colorClass);
        entry.roleKey = roleMeta.colorClass;
    }

    entry.nameEl.textContent = displayName;
    entry.avatarEl.textContent = displayName.trim().charAt(0) || '؟';
    entry.selfTagEl.classList.toggle('invisible', !isSelf);
    entry.el.title = displayName + ' — ' + roleMeta.label;

    const handRaised = !!(userinfo.data && userinfo.data.raisehand);
    entry.el.classList.toggle('is-hand-raised', handRaised);
    entry.handEl.classList.toggle('invisible', !handRaised);

    let hasMic = false, hasCam = false, hasScreen = false;
    if (userinfo.streams) {
        for (let label in userinfo.streams) {
            const kinds = userinfo.streams[label];
            if (label === 'screenshare' || label === 'video')
                hasScreen = true;
            else {
                if (kinds.audio) hasMic = true;
                if (kinds.video) hasCam = true;
            }
        }
    }
    entry.micEl.classList.toggle('invisible', !hasMic);
    entry.camEl.classList.toggle('invisible', !hasCam);
    entry.screenEl.classList.toggle('invisible', !hasScreen);
    entry.chatMuteEl.classList.toggle('invisible', perms.indexOf('message') >= 0);

    const matchesSearch = !userSearchQuery || displayName.toLowerCase().indexOf(userSearchQuery) >= 0;
    entry.el.classList.toggle('is-hidden', !matchesSearch);

    const isExpanded = expandedUserId === id;
    entry.el.classList.toggle('is-expanded', isExpanded);
    if (isExpanded) {
        const nextDrawer = buildUserActionsDrawer(id, userinfo);
        if (entry.actionsEl)
            entry.el.replaceChild(nextDrawer, entry.actionsEl);
        else
            entry.el.appendChild(nextDrawer);
        entry.actionsEl = nextDrawer;
    } else if (entry.actionsEl) {
        entry.el.removeChild(entry.actionsEl);
        entry.actionsEl = null;
    }
}

function updateAttendeeCounts() {
    const count = (serverConnection && SR_CORE) ? SR_CORE.countAttendees(serverConnection.users) : 0;
    const onlineText = document.getElementById('online-count-text');
    const panelCount = document.getElementById('users-panel-count');
    if (onlineText)
        onlineText.textContent = SR_I18N.formatCount(count);
    if (panelCount)
        panelCount.textContent = SR_I18N.toPersianDigits(count);
    if (SR_CORE && typeof SR_CORE.recommendVideoCap === 'function') {
        const nextCap = SR_CORE.recommendVideoCap(count, autoDownshiftThreshold);
        if (nextCap && nextCap.tier !== autoDownshiftTier) {
            const prevTier = autoDownshiftTier;
            autoDownshiftTier = nextCap.tier;
            autoDownshiftCap = nextCap;
            if (nextCap.tier !== 'normal' && typeof displayWarning === 'function' && findUpMedia('camera')) {
                displayWarning(`تعداد حاضران بالا رفت؛ برای پایداری سرور، کیفیت وبکم خودکار به ${SR_I18N.toPersianDigits(nextCap.height)}p تنظیم شد.`);
            }
            if (prevTier !== nextCap.tier && typeof reconsiderSendParameters === 'function') {
                reconsiderSendParameters();
            }
        } else if (nextCap) {
            autoDownshiftCap = nextCap;
        }
    }
}

function flushUserList() {
    userListFlushScheduled = false;
    const container = document.getElementById('users');
    if (!container || !serverConnection)
        return;

    // 1. Patch only dirty rows (incremental updates for 200 users)
    dirtyUserIds.forEach(function(id) {
        const info = serverConnection.users[id];
        const existing = userRows.get(id);
        if (!info || SR_I18N.isSystemClient(info.permissions)) {
            if (existing) {
                if (existing.el.parentElement === container)
                    container.removeChild(existing.el);
                userRows.delete(id);
            }
            raisedTimestamps.delete(id);
            if (expandedUserId === id)
                expandedUserId = null;
            return;
        }
        const entry = existing || createUserRowEntry(id);
        if (!existing) {
            userRows.set(id, entry);
            userListNeedsSort = true;
        }
        if (info.data && info.data.raisehand) {
            if (!raisedTimestamps.has(id))
                raisedTimestamps.set(id, raiseOrderCounter++);
        } else {
            raisedTimestamps.delete(id);
        }
        patchUserRow(id, entry, info);
    });
    dirtyUserIds.clear();

    // 2. Build sorted visible list & use Virtual Scroll when > VIRTUAL_USER_THRESHOLD
    const list = [];
    let visibleCount = 0;
    userRows.forEach(function(entry, id) {
        const info = serverConnection.users[id];
        if (!info) return;
        const hidden = entry.el.classList.contains('is-hidden');
        if (!hidden) visibleCount++;
        list.push({
            id: id,
            username: info.username || '',
            permissions: info.permissions || [],
            data: info.data || {},
            raisedAt: raisedTimestamps.get(id) || 0,
            el: entry.el,
            hidden: hidden,
        });
    });

    const sortedChanged = userListNeedsSort;
    if (userListNeedsSort) {
        userListNeedsSort = false;
        list.sort(function(a, b) { return SR_CORE.compareUsers(a, b, SR_I18N); });
    } else if (visibleCount > VIRTUAL_USER_THRESHOLD && virtualSortedRows.length !== visibleCount) {
        list.sort(function(a, b) { return SR_CORE.compareUsers(a, b, SR_I18N); });
    }

    if (visibleCount > VIRTUAL_USER_THRESHOLD) {
        if (sortedChanged || virtualSortedRows.length !== visibleCount) {
            virtualSortedRows = list.filter(x => !x.hidden);
            lastVirtualRange = '';
        }
        bindVirtualUserScroll(container);
        renderVirtualUserWindow(container, sortedChanged);
    } else {
        virtualSortedRows = [];
        lastVirtualRange = '';
        container.querySelectorAll('.sr-vs-spacer').forEach(sp => container.removeChild(sp));
        let cursor = container.firstElementChild;
        for (let i = 0; i < list.length; i++) {
            const node = list[i].el;
            if (node !== cursor)
                container.insertBefore(node, cursor);
            else
                cursor = cursor.nextElementSibling;
        }
    }

    // 3. Empty search notice
    const emptyEl = document.getElementById('users-empty');
    if (emptyEl)
        emptyEl.classList.toggle('invisible', visibleCount > 0 || userRows.size === 0);

    updateAttendeeCounts();
    syncRecordingIndicator();
    syncRaiseHandButton();
}

function bindVirtualUserScroll(container) {
    if (virtualScrollBound) return;
    virtualScrollBound = true;
    container.addEventListener('scroll', function() {
        if (virtualSortedRows.length <= VIRTUAL_USER_THRESHOLD || virtualRenderScheduled)
            return;
        virtualRenderScheduled = true;
        requestAnimationFrame(function() {
            virtualRenderScheduled = false;
            renderVirtualUserWindow(container);
        });
    }, { passive: true });
}

function renderVirtualUserWindow(container, force) {
    const total = virtualSortedRows.length;
    if (total === 0) {
        lastVirtualRange = '';
        container.replaceChildren();
        return;
    }
    const viewH = container.clientHeight || 360;
    const scrollTop = container.scrollTop || 0;
    const start = Math.max(0, Math.floor(scrollTop / VIRTUAL_ROW_HEIGHT) - VIRTUAL_OVERSCAN);
    const end = Math.min(total, Math.ceil((scrollTop + viewH) / VIRTUAL_ROW_HEIGHT) + VIRTUAL_OVERSCAN);
    const rangeKey = `${start}:${end}:${total}:${expandedUserId || ''}`;
    if (!force && rangeKey === lastVirtualRange)
        return;
    lastVirtualRange = rangeKey;
    const expandedExtra = expandedUserId ? 92 : 0;
    const frag = document.createDocumentFragment();
    const topSp = document.createElement('div');
    topSp.className = 'sr-vs-spacer';
    let topH = start * VIRTUAL_ROW_HEIGHT;
    if (expandedExtra && start > 0) {
        for (let i = 0; i < start; i++) {
            if (virtualSortedRows[i].id === expandedUserId) { topH += expandedExtra; break; }
        }
    }
    topSp.style.height = topH + 'px';
    frag.appendChild(topSp);
    for (let i = start; i < end; i++)
        frag.appendChild(virtualSortedRows[i].el);
    const botSp = document.createElement('div');
    botSp.className = 'sr-vs-spacer';
    let botH = (total - end) * VIRTUAL_ROW_HEIGHT;
    if (expandedExtra && end < total) {
        for (let i = end; i < total; i++) {
            if (virtualSortedRows[i].id === expandedUserId) { botH += expandedExtra; break; }
        }
    }
    botSp.style.height = botH + 'px';
    frag.appendChild(botSp);
    container.replaceChildren(frag);
}

function scheduleUserListFlush(id, resort) {
    if (id)
        dirtyUserIds.add(id);
    if (resort)
        userListNeedsSort = true;
    if (userListFlushScheduled)
        return;
    userListFlushScheduled = true;
    if (typeof requestAnimationFrame === 'function')
        requestAnimationFrame(flushUserList);
    else
        setTimeout(flushUserList, 16);
}

function handleUserRowAction(action, id, roleArg) {
    if (!serverConnection || !serverConnection.users[id])
        return;
    const target = serverConnection.users[id];
    const targetName = target.username || SR_I18N.strings.anonymous;
    switch (action) {
    case 'toggle-hand': {
        const raised = !!(target.data && target.data.raisehand);
        serverConnection.userAction('setdata', serverConnection.id, {
            raisehand: raised ? null : true,
        });
        break;
    }
    case 'renegotiate':
        renegotiateStreams();
        displayMessage('اتصال صدا و تصویر تازه‌سازی شد.');
        break;
    case 'broadcast-file':
        presentFile();
        break;
    case 'invite':
        inviteMenu();
        break;
    case 'approve-hand':
        serverConnection.userAction('present', id);
        displaySuccess(`درخواست صحبت «${targetName}» تأیید شد.`);
        break;
    case 'present':
        serverConnection.userAction('present', id);
        break;
    case 'unpresent':
        serverConnection.userAction('unpresent', id);
        break;
    case 'mute':
        serverConnection.userMessage('mute', id);
        displayMessage(`دستور قطع میکروفون به «${targetName}» ارسال شد.`);
        break;
    case 'set-role': {
        const verbs = SR_CORE.computeRoleActions(target.permissions || [], roleArg);
        verbs.forEach(function(verb) {
            serverConnection.userAction(verb, id);
        });
        displaySuccess(`نقش «${targetName}» به‌روزرسانی شد.`);
        break;
    }
    case 'private-msg':
        setPrivateTarget(id, targetName);
        if (SR_SHELL && isMobileLayout())
            SR_SHELL.setMobileTab('chat');
        else if (SR_SHELL && document.getElementById('left-sidebar').getAttribute('data-side-mode') === 'tabs')
            SR_SHELL.setSideTab('chat');
        break;
    case 'send-file':
        sendFile(id);
        break;
    case 'shutup':
        serverConnection.userAction('shutup', id);
        break;
    case 'unshutup':
        serverConnection.userAction('unshutup', id);
        break;
    case 'identify':
        if (confirm(SR_I18N.strings.confirmIdentify))
            serverConnection.userAction('identify', id);
        break;
    case 'kick':
        if (confirm(`${SR_I18N.strings.confirmKickPrefix}\n(${targetName})`))
            serverConnection.userAction('kick', id, 'اخراج توسط اپراتور');
        break;
    }
}

function initUsersListDelegation() {
    const container = document.getElementById('users');
    if (container) {
        container.addEventListener('click', function(e) {
            const target = /** @type {HTMLElement} */(e.target);
            const actionBtn = target.closest ? /** @type {HTMLElement|null} */(target.closest('[data-action]')) : null;
            if (actionBtn) {
                e.stopPropagation();
                handleUserRowAction(actionBtn.dataset.action, actionBtn.dataset.userId, actionBtn.dataset.role);
                return;
            }
            const item = target.closest ? /** @type {HTMLElement|null} */(target.closest('.sr-user-item')) : null;
            if (!item || !item.dataset.userId)
                return;
            const clickedId = item.dataset.userId;
            const prev = expandedUserId;
            expandedUserId = (expandedUserId === clickedId) ? null : clickedId;
            if (prev)
                scheduleUserListFlush(prev, false);
            scheduleUserListFlush(clickedId, false);
        });
    }

    const searchInput = /** @type {HTMLInputElement|null} */(document.getElementById('user-search'));
    if (searchInput) {
        searchInput.addEventListener('input', function() {
            if (userSearchDebounce !== null)
                clearTimeout(userSearchDebounce);
            userSearchDebounce = setTimeout(function() {
                userSearchDebounce = null;
                userSearchQuery = searchInput.value.trim().toLowerCase();
                userRows.forEach(function(_, id) { dirtyUserIds.add(id); });
                scheduleUserListFlush(null, false);
            }, 100);
        });
    }
}

/**
 * @param {string} id
 * @param {string} kind
 */
function ensureSlidesSession() {
    if(!serverConnection || !serverConnection.slidesViewToken || !group)
        return Promise.resolve();
    const tok = serverConnection.slidesViewToken;
    if(slidesSessionPromise && slidesSessionToken === tok)
        return slidesSessionPromise;
    slidesSessionToken = tok;
    const url = '/slides-session/' + group.split('/').map(encodeURIComponent).join('/');
    slidesSessionPromise = fetch(url, {
        method: 'POST',
        headers: { 'X-Slides-View-Token': tok },
        credentials: 'same-origin',
    }).then(function(resp) {
        if(!resp || !resp.ok) {
            slidesSessionPromise = null;
            slidesSessionToken = '';
        }
    }, function() {
        slidesSessionPromise = null;
        slidesSessionToken = '';
    });
    return slidesSessionPromise;
}

function gotUser(id, kind, deletedUser) {
    switch(kind) {
    case 'add':
        scheduleUserListFlush(id, true);
        if(SR_CORE.countAttendees(serverConnection.users) === 3)
            reconsiderSendParameters();
        // Sync active whiteboard / PDF / PowerPoint slide snapshot directly to late joiners or reconnecting users
        if(id && id !== serverConnection.id && window['SkyroomWhiteboard'] &&
           typeof window['SkyroomWhiteboard'].isVectorSharing === 'function' &&
           window['SkyroomWhiteboard'].isVectorSharing() &&
           typeof window['SkyroomWhiteboard'].getSnapshotPayload === 'function') {
            serverConnection.userMessage('wbvec', id, window['SkyroomWhiteboard'].getSnapshotPayload(), true);
        }
        break;
    case 'delete': {
        let leaving = (serverConnection && serverConnection.users && serverConnection.users[id]) || deletedUser || null;
        scheduleUserListFlush(id, true);
        if(SR_CORE.countAttendees(serverConnection.users) < 3)
            scheduleReconsiderParameters();
        if(leaving && !SR_I18N.isSystemClient(leaving.permissions) && id !== serverConnection.id &&
           SR_CORE.countAttendees(serverConnection.users) <= 30) {
            displayMessage(`کاربر «${leaving.username || SR_I18N.strings.anonymous}» از اتاق خارج شد.`);
        }
        if(activeChatTab === 'mods' && activeModThreadId === id)
            renderModInbox();
        break;
    }
    case 'change':
        scheduleUserListFlush(id, true);
        break;
    default:
        console.warn('Unknown user kind', kind);
        break;
    }
}

function displayUsername() {
    let userspan = document.getElementById('userspan');
    let permspan = document.getElementById('permspan');
    if(!userspan || !permspan)
        return;
    userspan.textContent = (serverConnection && serverConnection.username) || '';
    let meta = SR_I18N.getRoleMeta((serverConnection && serverConnection.permissions) || []);
    permspan.textContent = meta.label;
    permspan.className = 'sr-dropdown-role sr-role-text ' + meta.colorClass;
}

let presentRequested = null;

/**
 * @param {string} s
 */
function capitalise(s) {
    if(s.length <= 0)
        return s;
    return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * @param {string} title
 */
function setTitle(title) {
    let text = title || SR_I18N.strings.appName;
    document.title = text;
    let titleEl = document.getElementById('title');
    if(titleEl) titleEl.textContent = text;
    let loginTitle = document.getElementById('login-room-title');
    if(loginTitle) loginTitle.textContent = text;
}

/**
 * Under Safari, we request access to the camera at startup in order to
 * enable autoplay.  The camera stream is stored in safariStream.
 *
 * @type {MediaStream}
 */
let safariStream = null;

async function openSafariStream() {
    if(!isSafari())
        return;

    if(!safariStream)
        safariStream = await navigator.mediaDevices.getUserMedia({audio: true})
}

async function closeSafariStream() {
    if(!safariStream)
        return;
    stopStream(safariStream);
    safariStream = null;
}

/**
 * @this {ServerConnection}
 * @param {string} kind
 * @param {string} group
 * @param {Array<string>} perms
 * @param {Record<string,any>} status
 * @param {Record<string,any>} data
 * @param {string} error
 * @param {string} message
 */
async function gotJoined(kind, joinedGroup, perms, status, data, error, message) {
    let targetGroup = joinedGroup || group;
    let present = presentRequested;
    presentRequested = null;

    switch(kind) {
    case 'fail': {
        fatalJoinError = true;
        cancelReconnect();
        if(probingState === 'probing' && error === 'need-username') {
            probingState = 'need-username';
            if(SR_SHELL)
                SR_SHELL.setLoginTab('guest');
            setVisibility('passwordform', false);
            setVisibility('guest-password-wrap', false);
            let tabs = document.querySelector('.sr-tabs');
            if(tabs) tabs.classList.add('invisible');
        } else {
            lastJoinPassword = '';
            saveSessionToken(targetGroup, null);
            token = null;
            let form = document.getElementById('loginform');
            if(form) form.removeAttribute('data-token-ready');
            let isGuestMode = form && form.getAttribute('data-login-mode') === 'guest';
            let faMsg = (isGuestMode && /^not authori/i.test(String(message || '')))
                ? SR_I18N.strings.guestReservedError
                : SR_I18N.translateError(message);
            let loginErr = document.getElementById('login-error');
            if(loginErr) {
                loginErr.textContent = faMsg;
                loginErr.classList.remove('invisible');
            }
            displayError(faMsg);
        }
        closeSafariStream();
        this.close();
        setLoginBusy(false);
        setButtonsVisibility();
        return;
    }
    case 'redirect':
        fatalJoinError = true;
        lastJoinPassword = '';
        saveSessionToken(targetGroup, null);
        closeSafariStream();
        this.close();
        setLoginBusy(false);
        token = null;
        document.location.href = message;
        return;
    case 'leave':
        groupData = {};
        clearModInboxUI();
        setPrivateTarget(null, '');
        closeSafariStream();
        this.close();
        setButtonsVisibility();
        setChangePassword(null);
        return;
    case 'join':
    case 'change': {
        if(probingState === 'probing') {
            probingState = 'success';
            let form = document.getElementById('loginform');
            if(form) form.setAttribute('data-token-ready', 'true');
            if(SR_SHELL)
                SR_SHELL.setLoginTab('account');
            let tabs = document.querySelector('.sr-tabs');
            if(tabs) tabs.classList.add('invisible');
            setVisibility('userform', false);
            setVisibility('passwordform', false);
            setVisibility('guest-password-wrap', false);
            closeSafariStream();
            this.close();
            setButtonsVisibility();
            return;
        } else {
            let form = document.getElementById('loginform');
            if(form) form.removeAttribute('data-token-ready');
            if(kind === 'join' && token)
                saveSessionToken(targetGroup, token);
            token = null;
            if(kind === 'join') {
                setLoginBusy(false);
                setConnected(true);
            }
        }

        let prevLocked = !!groupStatus.locked;
        let prevChatMode = getEffectiveChatMode();
        let prevQaLocked = !!groupData.qaLocked;
        let prevReactionsLocked = !!groupData.reactionsLocked;
        let prevPerms = lastPermissions.slice();

        // Replace snapshot keys so server-omitted flags (e.g. locked) are cleared,
        // while keeping endpoint and location from the initial HTTP status response.
        if(status && typeof status === 'object') {
            let keepEndpoint = groupStatus.endpoint;
            let keepLocation = groupStatus.location;
            groupStatus = Object.assign({}, status);
            if(!groupStatus.endpoint && keepEndpoint)
                groupStatus.endpoint = keepEndpoint;
            if(!groupStatus.location && keepLocation)
                groupStatus.location = keepLocation;
        }
        // Replace groupData completely whenever server includes a snapshot (even {} after clearing locks)
        if(data && typeof data === 'object')
            groupData = Object.assign({}, data);

        lastPermissions = (perms || []).slice();
        if(lastPermissions.indexOf('op') < 0 && getEffectiveChatMode() === 'mods-only' && getAllowPrivateToOps()) {
            activeChatTab = 'mods';
        }
        setTitle((status && status.displayName) || capitalise(targetGroup));
        displayUsername();
        setButtonsVisibility();
        if(serverConnection.slidesViewToken && targetGroup)
            ensureSlidesSession();
        setChangePassword(pwAuth && !!groupStatus.canChangePassword &&
                          serverConnection.username);
        openSafariStream();

        if(kind === 'change') {
            let diff = SR_CORE.diffPermissions(prevPerms, lastPermissions);
            if(diff.presentGranted) {
                playPromotionChime();
                displaySuccess(SR_I18N.strings.promotedToast);
                let me = serverConnection.users[serverConnection.id];
                if(me && me.data && me.data.raisehand) {
                    serverConnection.userAction('setdata', serverConnection.id, {raisehand: null});
                }
            } else if(diff.presentRevoked) {
                if(window['SkyroomWhiteboard'] && window['SkyroomWhiteboard'].isSharing())
                    window['SkyroomWhiteboard'].stopShare(true);
                whiteboardStreamId = null;
                closeUpMedia();
                desiredCamAudio = false;
                desiredCamVideo = false;
                displayWarning(SR_I18N.strings.demotedToast);
            }
            if(diff.opGranted)
                displaySuccess(SR_I18N.strings.opGrantedToast);
            else if(diff.opRevoked) {
                clearModInboxUI();
                displayWarning(SR_I18N.strings.opRevokedToast);
            }
            if(diff.messageGranted)
                displaySuccess(SR_I18N.strings.chatUnmutedToast);
            else if(diff.messageRevoked)
                displayWarning(SR_I18N.strings.chatMutedToast);

            if(!!groupStatus.locked !== prevLocked) {
                displayWarning(groupStatus.locked ? SR_I18N.strings.roomLockedToast : SR_I18N.strings.roomUnlockedToast);
            }
            let curMode = getEffectiveChatMode();
            if(curMode !== prevChatMode) {
                const modeLabels = {
                    'public': 'گفت‌وگوی کلاس به حالت «عمومی» تغییر یافت.',
                    'mods-only': 'گفت‌وگوی کلاس به حالت «فقط پیام به مدیران» تغییر یافت.',
                    'both': 'گفت‌وگوی کلاس به حالت «عمومی و خصوصی به مدیران» تغییر یافت.',
                    'closed': SR_I18N.strings.chatLockedToast,
                };
                displayWarning(modeLabels[curMode] || SR_I18N.strings.chatUnlockedToast);
            }
            if(!!groupData.qaLocked !== prevQaLocked) {
                displayWarning(groupData.qaLocked ? 'بخش پرسش و پاسخ توسط اپراتور بسته شد.' : 'بخش پرسش و پاسخ باز شد.');
            }
            if(!!groupData.reactionsLocked !== prevReactionsLocked) {
                displayWarning(groupData.reactionsLocked ? 'ارسال واکنش توسط اپراتور غیرفعال شد.' : 'ارسال واکنش دوباره فعال شد.');
            }
            return;
        }
        wasJoined = true;
        fatalJoinError = false;
        wasKicked = false;
        reconnectAttempt = 0;
        cancelReconnect();
        break;
    }
    default:
        token = null;
        displayError('پیام ورود ناشناخته از سرور دریافت شد.');
        closeSafariStream();
        this.close();
        setLoginBusy(false);
        return;
    }

    let loginErr = document.getElementById('login-error');
    if(loginErr) {
        loginErr.textContent = '';
        loginErr.classList.add('invisible');
    }

    let input = /** @type{HTMLTextAreaElement} */
        (document.getElementById('input'));
    if(input)
        input.placeholder = SR_I18N.strings.chatPlaceholder;

    if(status && status.locked)
        displayWarning(SR_I18N.strings.roomLockedToast);

    if(typeof RTCPeerConnection === 'undefined')
        displayWarning('مرورگر شما از WebRTC پشتیبانی نمی‌کند.');
    else
        this.request(mapRequest(getSettings().request));

    if(('mediaDevices' in navigator) &&
       ('getUserMedia' in navigator.mediaDevices) &&
       serverConnection.permissions.indexOf('present') >= 0 &&
       !findUpMedia('camera')) {
        if(present) {
            let wantVideo = present === 'both';
            desiredCamAudio = true;
            desiredCamVideo = wantVideo;
            setLocalMute(false, true);
            await addLocalMedia(null, { forceAudio: true, forceVideo: wantVideo });
        }
    }
    setButtonsVisibility();
}

/**
 * @param {TransferredFile} f
 */
function gotFileTransfer(f) {
    f.onevent = gotFileTransferEvent;
    let p = document.createElement('p');
    if(f.up)
        p.textContent =
        `پیشنهاد ارسال فایل «${f.name}» برای ${f.username} ثبت شد.`;
    else
        p.textContent =
        `کاربر ${f.username} فایل «${f.name}» با حجم ${SR_I18N.formatBytesFa(f.size)} برای شما ارسال کرده است.`;
    let bno = null, byes = null;
    if(!f.up) {
        byes = document.createElement('button');
        byes.className = 'btn btn-sm btn-success';
        byes.textContent = 'دریافت';
        byes.onclick = function(e) {
            f.receive();
        };
        byes.id = "byes-" + f.fullid();
    }
    bno = document.createElement('button');
    bno.className = 'btn btn-sm btn-danger';
    bno.textContent = f.up ? 'لغو ارسال' : 'رد کردن';
    bno.onclick = function(e) {
        f.cancel();
    };
    bno.id = "bno-" + f.fullid();
    let status = document.createElement('span');
    status.id = 'status-' + f.fullid();
    if(!f.up) {
        status.textContent =
            '(پذیرش فایل، آدرس IP شما را برای فرستنده نمایان می‌کند.)';
    }
    let statusp = document.createElement('p');
    statusp.id = 'statusp-' + f.fullid();
    statusp.appendChild(status);
    let div = document.createElement('div');
    div.id = 'file-' + f.fullid();
    div.appendChild(p);
    if(byes)
        div.appendChild(byes);
    if(bno)
        div.appendChild(bno);
    div.appendChild(statusp);
    div.classList.add('message');
    div.classList.add('message-private');
    div.classList.add('message-row');
    let box = document.getElementById('box');
    box.appendChild(div);
    return div;
}

/**
 * @param {TransferredFile} f
 * @param {string} status
 * @param {number} [value]
 */
function setFileStatus(f, status, value) {
    let statuselt = document.getElementById('status-' + f.fullid());
    if(!statuselt)
        throw new Error("Couldn't find statusp");
    statuselt.textContent = status;
    if(value) {
        let progress = document.getElementById('progress-' + f.fullid());
         if(!progress || !(progress instanceof HTMLProgressElement))
            throw new Error("Couldn't find progress element");
        progress.value = value;
        let label = document.getElementById('progresstext-' + f.fullid());
        let percent = Math.round(100 * value / progress.max);
        label.textContent = `${percent}%`;
    }
}

/**
 * @param {TransferredFile} f
 * @param {number} [max]
 */
function createFileProgress(f, max) {
    let statusp = document.getElementById('statusp-' + f.fullid());
    if(!statusp)
        throw new Error("Couldn't find status div");
    /** @type HTMLProgressElement */
    let progress = document.createElement('progress');
    progress.id = 'progress-' + f.fullid();
    progress.classList.add('file-progress');
    progress.max = max;
    progress.value = 0;
    statusp.appendChild(progress);
    let progresstext = document.createElement('span');
    progresstext.id = 'progresstext-' + f.fullid();
    progresstext.textContent = '0%';
    statusp.appendChild(progresstext);
}

/**
 * @param {TransferredFile} f
 * @param {boolean} delyes
 * @param {boolean} delno
 * @param {boolean} [delprogress]
 */
function delFileStatusButtons(f, delyes, delno, delprogress) {
    let div = document.getElementById('file-' + f.fullid());
    if(!div)
        throw new Error("Couldn't find file div");
    if(delyes) {
        let byes = document.getElementById('byes-' + f.fullid())
        if(byes)
            div.removeChild(byes);
    }
    if(delno) {
        let bno = document.getElementById('bno-' + f.fullid())
        if(bno)
            div.removeChild(bno);
    }
    if(delprogress) {
        let statusp = document.getElementById('statusp-' + f.fullid());
        let progress = document.getElementById('progress-' + f.fullid());
        let progresstext =
            document.getElementById('progresstext-' + f.fullid());
        if(progress)
            statusp.removeChild(progress);
        if(progresstext)
            statusp.removeChild(progresstext);
    }
}

/**
 * @this {TransferredFile}
 * @param {string} state
 * @param {any} [data]
 */
function gotFileTransferEvent(state, data) {
    let f = this;
    switch(state) {
    case 'inviting':
        break;
    case 'connecting':
        delFileStatusButtons(f, true, false);
        setFileStatus(f, 'در حال اتصال...');
        createFileProgress(f, f.size);
        break;
    case 'connected':
        setFileStatus(f, f.up ? 'در حال ارسال...' : 'در حال دریافت...', f.datalen);
        break;
    case 'done':
        delFileStatusButtons(f, true, true, true);
        setFileStatus(f, 'انتقال با موفقیت انجام شد.');
        if(!f.up) {
            let url = URL.createObjectURL(data);
            let a = document.createElement('a');
            a.href = url;
            a.textContent = f.name;
            a.download = f.name;
            a.type = f.mimetype;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
        break;
    case 'cancelled':
        delFileStatusButtons(f, true, true, true);
        if(data)
            setFileStatus(f, `لغو شد: ${SR_I18N.translateError(data)}`);
        else
            setFileStatus(f, 'لغو شد.');
        break;
    case 'closed':
        break;
    default:
        console.error(`Unexpected state "${state}"`);
        f.cancel(`unexpected state "${state}" (this shouldn't happen)`);
        break;
    }
}

function groupsBase() {
    let url = window.location.href;
    if(!url.endsWith(group + '/'))
       return '';
    return url.slice(0, -(group.length + 1));
}

/**
 * @param {HTMLElement} elt
 * @param {string} title
 * @param {string} appearance
 */
function addButton(elt, title, appearance) {
    let button = document.createElement('button');
    button.type = 'button';
    button.title = title;
    button.classList.add('message-button');
    let icon = document.createElement('i');
    icon.classList.add('fas', appearance);
    icon.setAttribute('aria-hidden', 'true');
    button.appendChild(icon);
    elt.appendChild(button);
    return button;
}

/**
 * @param {string} id
 * @param {string} dest
 * @param {string} username
 * @param {Date} time
 * @param {boolean} privileged
 * @param {string} kind
 * @param {string} error
 * @param {any} message
 */
function gotUserMessage(id, dest, username, time, privileged, kind, error, message) {
    switch(kind) {
    case 'kicked':
    case 'error':
    case 'warning':
    case 'info': {
        if(!privileged) {
            console.error(`Got unprivileged message of kind ${kind}`);
            return;
        }
        if(kind === 'kicked') {
            wasKicked = true;
            lastJoinPassword = '';
            cancelReconnect();
        }
        let translated = SR_I18N.translateError(message);
        let text = id ? `${username || SR_I18N.strings.anonymous}: ${translated}` : translated;
        displayError(text, kind);
        break;
    }
    case 'mute': {
        if(!privileged) {
            console.error(`Got unprivileged message of kind ${kind}`);
            return;
        }
        desiredCamAudio = false;
        setLocalMute(true, true);
        let by = username ? ` توسط ${username}` : '';
        displayWarning(`میکروفون شما${by} قطع شد.`);
        break;
    }
    case 'clearchat': {
        if(!privileged) {
            console.error(`Got unprivileged message of kind ${kind}`);
            return;
        }
        let id = message && message.id;
        let userId = message && message.userId;
        clearChat(id, userId);
        break;
    }
    case 'wbvec': {
        let sender = serverConnection && id ? serverConnection.users[id] : null;
        let sp = (sender && sender.permissions) || [];
        let allowed = privileged || sp.indexOf('present') >= 0 || sp.indexOf('op') >= 0;
        if(!allowed)
            return;
        if(window['SkyroomWhiteboard'] && window['SkyroomWhiteboard']._fastroomInited) {
            window['SkyroomWhiteboard'].applyRemoteEvent(message);
        } else {
            if(pendingWbVecEvents.length < 200)
                pendingWbVecEvents.push(message);
            ensureWhiteboardLoaded();
        }
        break;
    }
    case 'modmsg':
    case 'modreply': {
        if(!message || !message.threadId || !message.text)
            return;
        let isOpNow = lastPermissions.indexOf('op') >= 0;
        let myId = (serverConnection && serverConnection.id) || '';
        // Defense-in-depth: never render another user's private thread unless op
        if(!isOpNow && message.threadId !== myId)
            return;
        let tid = String(message.threadId);
        let th = modInboxThreads[tid];
        if(!th) {
            let uInfo = serverConnection && serverConnection.users ? serverConnection.users[tid] : null;
            th = {
                threadId: tid,
                name: (kind === 'modmsg' ? message.senderName : (uInfo && uInfo.username)) || SR_I18N.strings.anonymous,
                messages: [],
                unread: 0,
                updatedAt: 0,
            };
            modInboxThreads[tid] = th;
        }
        if(th.messages.some(m => message.id && m.id === message.id))
            return;
        th.messages.push({
            id: message.id || '',
            senderId: message.senderId || id || '',
            senderName: message.senderName || username || '',
            responderName: message.responderName || '',
            isOp: !!message.isOp,
            text: String(message.text),
            time: message.time || new Date().toISOString(),
        });
        if(th.messages.length > 100)
            th.messages.splice(0, th.messages.length - 100);
        th.updatedAt = Date.now();
        let isMine = message.senderId === myId;
        let viewingThis = activeChatTab === 'mods' && (!isOpNow || activeModThreadId === tid);
        if(!isMine && !viewingThis) {
            th.unread++;
            modInboxTotalUnread++;
            updateModInboxBadge();
            displayMessage('پیام خصوصی جدید دریافت شد.');
        }
        if(activeChatTab === 'mods')
            syncChatWorkspaceUI();
        break;
    }
    case 'qa': {
        let senderQa = serverConnection && id ? serverConnection.users[id] : null;
        let sqp = (senderQa && senderQa.permissions) || [];
        if(groupData && groupData.qaLocked && !privileged && sqp.indexOf('op') < 0) return;
        if(!message || !message.id || !message.text) return;
        if(qaItems.some(q => q.id === message.id)) return;
        qaItems.push({
            id: String(message.id),
            author: username || SR_I18N.strings.anonymous,
            text: String(message.text).slice(0, 240),
            votes: {},
            answered: false,
            createdAt: Date.now(),
        });
        if(qaItems.length > QA_MAX_ITEMS)
            qaItems.splice(0, qaItems.length - QA_MAX_ITEMS);
        scheduleRenderQA();
        break;
    }
    case 'qa-vote': {
        let senderQv = serverConnection && id ? serverConnection.users[id] : null;
        let sqvp = (senderQv && senderQv.permissions) || [];
        if(groupData && groupData.qaLocked && !privileged && sqvp.indexOf('op') < 0) return;
        if(!message || !message.qid || !id) return;
        const item = qaItems.find(q => q.id === message.qid);
        if(!item) return;
        if(item.votes[id]) delete item.votes[id];
        else item.votes[id] = true;
        scheduleRenderQA();
        break;
    }
    case 'qa-answer': {
        let sender = serverConnection && id ? serverConnection.users[id] : null;
        let sp = (sender && sender.permissions) || [];
        if(!(privileged || sp.indexOf('present') >= 0 || sp.indexOf('op') >= 0)) return;
        if(!message || !message.qid) return;
        const item = qaItems.find(q => q.id === message.qid);
        if(!item) return;
        item.answered = !item.answered;
        scheduleRenderQA();
        break;
    }
    case 'qa-clear': {
        if(!privileged) return;
        qaItems = [];
        scheduleRenderQA();
        break;
    }
    case 'reaction': {
        let senderRx = serverConnection && id ? serverConnection.users[id] : null;
        let srxp = (senderRx && senderRx.permissions) || [];
        if(groupData && groupData.reactionsLocked && !privileged && srxp.indexOf('op') < 0)
            return;
        const ALLOWED_EMOJIS = ['👍', '👏', '❤️', '😂', '🎉'];
        let emoji = message && message.emoji;
        if(ALLOWED_EMOJIS.indexOf(emoji) < 0)
            return;
        const senderKey = id || username || 'anon';
        const now = Date.now();
        if(now - (lastReactionBySender.get(senderKey) || 0) < 1000)
            return;
        if(lastReactionBySender.size > 512)
            lastReactionBySender.clear();
        lastReactionBySender.set(senderKey, now);
        spawnFloatingReaction(emoji, username || '');
        break;
    }
    case 'poll': {
        let sender = serverConnection && id ? serverConnection.users[id] : null;
        let sp = (sender && sender.permissions) || [];
        if(!(privileged || sp.indexOf('present') >= 0 || sp.indexOf('op') >= 0))
            return;
        if(!message || typeof message !== 'object')
            return;
        if(message.action === 'close') {
            if(activePoll && activePoll.id === message.id)
                closeActivePollUI();
            return;
        }
        if(message.action === 'reveal') {
            if(activePoll && activePoll.id === message.id) {
                activePoll.revealed = true;
                if(Array.isArray(message.counts))
                    activePoll.revealedCounts = message.counts.map(n => Math.max(0, parseInt(n, 10) || 0));
                scheduleRenderPoll();
            }
            return;
        }
        if(message.id && message.question && Array.isArray(message.options) && message.options.length >= 2) {
            activePoll = {
                id: String(message.id),
                question: String(message.question).slice(0, 160),
                options: message.options.slice(0, 4).map(o => String(o).slice(0, 80)),
                hideResults: !!message.hideResults,
                revealed: !message.hideResults,
                revealedCounts: null,
                votes: {},
                myVote: null,
            };
            renderPollCard();
        }
        break;
    }
    case 'poll-vote': {
        if(!activePoll || !message || message.pollId !== activePoll.id)
            return;
        let idx = parseInt(message.optionIndex, 10);
        if(isNaN(idx) || idx < 0 || idx >= activePoll.options.length)
            return;
        if(id) {
            activePoll.votes[id] = idx;
            scheduleRenderPoll();
        }
        break;
    }
    case 'token': {
        if(!privileged) {
            console.error(`Got unprivileged message of kind ${kind}`);
            return;
        }
        if(error) {
            displayError(`خطا در عملیات دعوت‌نامه: ${SR_I18N.translateError(message)}`);
            return;
        }
        if(typeof message !== 'object') {
            displayError('پاسخ نامعتبر برای لینک دعوت دریافت شد.');
            return;
        }
        let f = formatToken(message, false);
        let body = formatText(f[0] + ': ' + f[1]);
        if(navigator.clipboard &&
           typeof navigator.clipboard.writeText === 'function') {
            let button = addButton(body, 'کپی لینک دعوت', 'fa-copy');
            let lbl = document.createElement('span');
            lbl.textContent = ' کپی';
            button.appendChild(lbl);
            button.onclick = async() => {
                try {
                    await navigator.clipboard.writeText(f[1]);
                    displaySuccess(SR_I18N.strings.inviteCopied);
                } catch(e) {
                    console.warn('Copy failed:', e);
                    displayError(SR_I18N.strings.inviteCopyFailed);
                }
            };
        }
        if(typeof navigator.share === 'function') {
            let button = addButton(body, 'اشتراک‌گذاری دعوت', 'fa-share-square');
            let lbl = document.createElement('span');
            lbl.textContent = ' اشتراک';
            button.appendChild(lbl);
            button.onclick = async () => {
                try {
                    await navigator.share({
                        title: `دعوت به اتاق ${message.group}`,
                        text: f[0],
                        url: f[1],
                    });
                } catch(e) {
                    if(e.name === 'AbortError')
                        return;
                    console.warn('Share failed:', e);
                    displayError('اشتراک‌گذاری انجام نشد.');
                }
            };
        }
        localMessage(body);
        break;
    }
    case 'tokenlist': {
        if(!privileged) {
            console.error(`Got unprivileged message of kind ${kind}`);
            return;
        }
        if(error) {
            displayError(`خطا در عملیات دعوت‌نامه: ${SR_I18N.translateError(message)}`);
            return;
        }
        let s = '';
        for(let i = 0; i < message.length; i++) {
            let f = formatToken(message[i], true);
            s = s + f[0] + ': ' + f[1] + "\n";
        }
        localMessage(s);
        break;
    }
    case 'userinfo': {
        if(!privileged) {
            console.error(`Got unprivileged message of kind ${kind}`);
            return;
        }
        let u = message.username ?
            'نام کاربری: ' + message.username :
            'نام کاربری نامشخص';
        let a = message.address ?
            'آدرس IP: ' + message.address :
            'آدرس نامشخص';
        localMessage(`اطلاعات کاربر — ${u} | ${a}`);
        break;
    }
    case 'subgrouplist': {
        if(id) {
            console.error(`Got message kind ${kind} not from server`);
            return;
        }
        let div = document.createElement('div');
        if(message.length == 0) {
            div.textContent = 'زیرگروهی وجود ندارد.';
        } else {
            let base = groupsBase();
            for(let i = 0; i < message.length; i++) {
                if(i != 0)
                    div.appendChild(document.createElement('br'));
                let sg = message[i];
                let g;
                if(base) {
                    g = document.createElement('a');
                    g.textContent = sg.name;
                    g.href = base + encodeURIComponent(sg.name) + '/';
                    g.target = '_blank';
                } else {
                    g = document.createTextNode(sg.name);
                }
                div.appendChild(g);
                let count =
                    !(sg.clientCount) ? ': خالی' :
                    `: ${SR_I18N.formatCount(sg.clientCount)}`;
                div.appendChild(document.createTextNode(count));
            }
        }
        localMessage(div);
        break;
    }
    default:
        console.warn(`Got unknown user message ${kind}`);
        break;
    }
};

/**
 * @param {Object} token
 * @param {boolean} [details]
 */
function formatToken(token, details) {
    let url = new URL(window.location.href);
    let params = new URLSearchParams();
    params.append('token', token.token);
    url.search = params.toString();
    let foruser = '', by = '', togroup = '';
    if(token.username)
        foruser = ` for user ${token.username}`;
    if(details) {
        if(token.issuedBy)
            by = ' issued by ' + token.issuedBy;
        if(token.issuedAt) {
            if(by === '')
                by = ' issued at ' + (new Date(token.issuedAt)).toLocaleString();
            else
                by = by + ' at ' + (new Date(token.issuedAt)).toLocaleString();
        }
    } else {
        if(token.group)
            togroup = ' to group ' + token.group;
    }
    let since = '';
    if(token["not-before"])
        since = ` since ${(new Date(token['not-before'])).toLocaleString()}`
    /** @type{Date} */
    let expires = null;
    let until = '';
    if(token.expires) {
        expires = new Date(token.expires)
        until = ` until ${expires.toLocaleString()}`;
    }
    return [
        (expires && (expires >= new Date())) ?
            `Invitation${foruser}${togroup}${by} valid${since}${until}` :
            `Expired invitation${foruser}${togroup}${by}`,
        url.toString(),
    ];
}

const urlRegexp = /https?:\/\/[-a-zA-Z0-9@:%/._\\+~#&()=?]+[-a-zA-Z0-9@:%/_\\+~#&()=]/g;

/**
 * @param {string} text
 * @returns {HTMLDivElement}
 */
function formatText(text) {
    let r = new RegExp(urlRegexp);
    let result = [];
    let pos = 0;
    while(true) {
        let m = r.exec(text);
        if(!m)
            break;
        result.push(document.createTextNode(text.slice(pos, m.index)));
        let a = document.createElement('a');
        a.href = m[0];
        a.textContent = m[0];
        a.target = '_blank';
        a.rel = 'noreferrer noopener';
        result.push(a);
        pos = m.index + m[0].length;
    }
    result.push(document.createTextNode(text.slice(pos)));

    let div = document.createElement('div');
    result.forEach(e => {
        div.appendChild(e);
    });
    return div;
}

/**
 * @param {Date} time
 * @returns {string}
 */
function formatTime(time) {
    return SR_I18N.formatTimeFa(time);
}

function setPrivateTarget(id, name) {
    privateTargetId = id || null;
    privateTargetName = name || '';
    let bar = document.getElementById('private-target-bar');
    let nameEl = document.getElementById('private-target-name');
    if(nameEl)
        nameEl.textContent = privateTargetName;
    if(bar)
        bar.classList.toggle('invisible', !privateTargetId);
    let inputEl = document.getElementById('input');
    if(inputEl && privateTargetId)
        inputEl.focus();
}

function isChatNearBottom(box) {
    return (box.scrollHeight - box.scrollTop - box.clientHeight) < 80;
}

function updateUnreadPill() {
    let pill = document.getElementById('new-messages-btn');
    let text = document.getElementById('new-messages-text');
    if(!pill || !text)
        return;
    if(unreadChatCount > 0) {
        text.textContent = `${SR_I18N.toPersianDigits(unreadChatCount)} پیام جدید`;
        pill.classList.remove('invisible');
    } else {
        pill.classList.add('invisible');
    }
}

let activeMsgPopover = null;
function closeMessagePopover() {
    if(activeMsgPopover && activeMsgPopover.parentElement)
        activeMsgPopover.parentElement.removeChild(activeMsgPopover);
    activeMsgPopover = null;
}

/**
 * @typedef {Object} lastMessage
 * @property {string} [nick]
 * @property {string} [peerId]
 * @property {string} [dest]
 * @property {Date} [time]
 */

/** @type {lastMessage} */
let lastMessage = {};

/**
 * @param {string} id
 * @param {string} peerId
 * @param {string} dest
 * @param {string} nick
 * @param {Date} time
 * @param {boolean} privileged
 * @param {boolean} history
 * @param {string} kind
 * @param {string|HTMLElement} message
 */
function addToChatbox(id, peerId, dest, nick, time, privileged, history, kind, message) {
    if(kind === 'caption') {
        displayCaption(message);
        return;
    }

    let isSelf = !!(serverConnection && peerId === serverConnection.id);
    let senderObj = (serverConnection && peerId) ? serverConnection.users[peerId] : null;
    let roleMeta = senderObj
        ? SR_I18N.getRoleMeta(senderObj.permissions || [])
        : (privileged ? { key: 'op', colorClass: 'role-op' } : { key: 'guest', colorClass: 'role-guest' });

    let row = document.createElement('div');
    row.classList.add('message-row');
    if(isSelf)
        row.classList.add('is-self');
    let container = document.createElement('div');
    container.classList.add('message');
    row.appendChild(container);
    let footer = document.createElement('p');
    footer.classList.add('message-footer');
    if(!peerId)
        container.classList.add('message-system');
    if(isSelf)
        container.classList.add('message-sender');
    if(privileged || roleMeta.key === 'op' || roleMeta.key === 'admin')
        container.classList.add('message-op');
    if(dest)
        container.classList.add('message-private');

    if(id)
        container.dataset.id = id;
    if(peerId) {
        container.dataset.peerId = peerId;
        container.dataset.username = nick;
        container.addEventListener('contextmenu', function(e) {
            e.preventDefault();
            chatMessageMenu(container, e);
        });
        container.addEventListener('click', function(e) {
            if(e.detail !== 2)
                return;
            chatMessageMenu(container, e);
        });
    }

    /** @type{HTMLElement} */
    let body;
    if(message instanceof HTMLElement) {
        body = message;
    } else if(typeof message === 'string') {
        body = formatText(message);
    } else {
        throw new Error('Cannot add element to chatbox');
    }

    if(kind !== 'me') {
        let doHeader = true;
        if(lastMessage.nick !== (nick || null) ||
           lastMessage.peerId !== (peerId || null) ||
           lastMessage.dest !== (dest || null) ||
           !time || !lastMessage.time) {
            doHeader = true;
        } else {
            let delta = time.getTime() - lastMessage.time.getTime();
            doHeader = delta < 0 || delta > 60000;
        }

        if(doHeader) {
            let header = document.createElement('p');
            let u = dest && serverConnection && serverConnection.users[dest];
            let name = (u && u.username);
            if(id || nick || peerId) {
                let user = document.createElement('span');
                if(dest)
                    user.textContent = `${nick || SR_I18N.strings.anonymous} ← ${name || SR_I18N.strings.anonymous}`;
                else
                    user.textContent = nick || SR_I18N.strings.anonymous;
                user.classList.add('message-user', 'sr-role-text', roleMeta.colorClass);
                header.appendChild(user);
            }
            header.classList.add('message-header');
            container.appendChild(header);
            if(time) {
                let tm = document.createElement('span');
                tm.textContent = formatTime(time);
                tm.classList.add('message-time');
                header.appendChild(tm);
            }
        }

        let p = document.createElement('p');
        p.appendChild(body);
        p.classList.add('message-content');
        container.appendChild(p);
        lastMessage.nick = (nick || null);
        lastMessage.peerId = peerId;
        lastMessage.dest = (dest || null);
        lastMessage.time = (time || null);
    } else {
        let asterisk = document.createElement('span');
        asterisk.textContent = '* ';
        let user = document.createElement('span');
        user.textContent = (nick || SR_I18N.strings.anonymous) + ' ';
        user.classList.add('sr-role-text', roleMeta.colorClass);
        body.classList.add('inline');
        container.appendChild(asterisk);
        container.appendChild(user);
        container.appendChild(body);
        lastMessage = {};
    }
    container.appendChild(footer);

    let box = document.getElementById('box');
    let stick = isSelf || history || isChatNearBottom(box);
    box.appendChild(row);
    while(box.children.length > CHAT_DOM_MAX) {
        let oldest = box.firstElementChild;
        if(!(oldest instanceof HTMLElement)) break;
        olderChatRows.push(oldest);
        box.removeChild(oldest);
    }
    updateLoadOlderBtn();
    if(stick) {
        box.scrollTop = box.scrollHeight;
        unreadChatCount = 0;
    } else {
        unreadChatCount++;
    }
    updateUnreadPill();
}

function updateLoadOlderBtn() {
    let btn = document.getElementById('chat-load-older-btn');
    if(!btn) return;
    if(olderChatRows.length > 0) {
        btn.textContent = `نمایش پیام‌های قبلی (${SR_I18N.toPersianDigits(olderChatRows.length)})`;
        btn.classList.remove('invisible');
    } else {
        btn.classList.add('invisible');
    }
}

/**
 * Lightweight RTL popover replacing legacy Contextual menu on chat messages.
 * @param {HTMLElement} elt
 * @param {MouseEvent} [ev]
 */
function chatMessageMenu(elt, ev) {
    closeMessagePopover();
    if(!(serverConnection && serverConnection.permissions &&
         serverConnection.permissions.indexOf('op') >= 0))
        return;

    let messageId = elt.dataset.id;
    let peerId = elt.dataset.peerId;
    if(!peerId)
        return;
    let username = elt.dataset.username || SR_I18N.strings.anonymous;

    let pop = document.createElement('div');
    pop.className = 'sr-popover';
    let addItem = function(label, danger, fn) {
        let b = document.createElement('button');
        b.type = 'button';
        b.className = 'sr-dropdown-item' + (danger ? ' is-danger' : '');
        b.textContent = label;
        b.onclick = function() {
            closeMessagePopover();
            fn();
        };
        pop.appendChild(b);
    };

    if(peerId !== serverConnection.id) {
        addItem(`پیام خصوصی به ${username}`, false, function() {
            setPrivateTarget(peerId, username);
        });
    }
    if(messageId) {
        addItem('حذف این پیام', true, function() {
            serverConnection.groupAction('clearchat', {
                id: messageId,
                userId: peerId,
            });
        });
    }
    addItem(`حذف همه پیام‌های ${username}`, true, function() {
        serverConnection.groupAction('clearchat', {
            userId: peerId,
        });
    });
    if(peerId !== serverConnection.id) {
        addItem(`اطلاعات IP کاربر ${username}`, false, function() {
            if(confirm(SR_I18N.strings.confirmIdentify))
                serverConnection.userAction('identify', peerId);
        });
        addItem(`اخراج ${username}`, true, function() {
            if(confirm(`${SR_I18N.strings.confirmKickPrefix}\n(${username})`))
                serverConnection.userAction('kick', peerId, 'اخراج توسط اپراتور');
        });
    }

    let rect = elt.getBoundingClientRect();
    let x = ev ? ev.clientX : rect.left;
    let y = ev ? ev.clientY : rect.bottom;
    pop.style.top = Math.min(window.innerHeight - 220, Math.max(8, y)) + 'px';
    pop.style.left = Math.min(window.innerWidth - 200, Math.max(8, x - 90)) + 'px';
    document.body.appendChild(pop);
    activeMsgPopover = pop;
}

/**
 * @param {string|HTMLElement} message
 */
function setCaption(message) {
    let container = document.getElementById('captions-container');
    let captions = document.getElementById('captions');
    if(!message) {
        captions.replaceChildren();
        container.classList.add('invisible');
    } else {
        if(message instanceof HTMLElement)
            captions.replaceChildren(message);
        else
            captions.textContent = message;
        container.classList.remove('invisible');
    }
}

let captionsTimer = null;

/**
 * @param {string|HTMLElement} message
 */
function displayCaption(message) {
    if(captionsTimer !== null) {
        clearTimeout(captionsTimer);
        captionsTimer = null;
    }
    setCaption(message);
    captionsTimer = setTimeout(() => setCaption(null), 3000);
}

/**
 * @param {string|HTMLElement} message
 */
function localMessage(message) {
    return addToChatbox(null, null, null, null, new Date(), false, false, '', message);
}

/**
 * @param {string} [id]
 * @param {string} [userId]
 */
function clearChat(id, userId) {
    lastMessage = {};

    let box = document.getElementById('box');
    if(!id && !userId) {
        box.textContent = '';
        olderChatRows = [];
        updateLoadOlderBtn();
        unreadChatCount = 0;
        updateUnreadPill();
        return;
    }

    let elts = box.children;
    let i = 0;
    while(i < elts.length) {
        let row = elts.item(i);
        if(row instanceof HTMLDivElement) {
            let div = row.firstChild;
            if(div instanceof HTMLDivElement)
                if((!id || div.dataset.id === id) &&
                   div.dataset.peerId === userId) {
                    box.removeChild(row);
                    continue;
                }
        }
        i++;
    }
    if(olderChatRows.length > 0) {
        olderChatRows = olderChatRows.filter(function(row) {
            let div = row.firstChild;
            if(div instanceof HTMLDivElement &&
               (!id || div.dataset.id === id) &&
               div.dataset.peerId === userId) {
                return false;
            }
            return true;
        });
        updateLoadOlderBtn();
    }
}

/**
 * A command known to the command-line parser.
 *
 * @typedef {Object} command
 * @property {string} [parameters]
 *     - A user-readable list of parameters.
 * @property {string} [description]
 *     - A user-readable description, null if undocumented.
 * @property {() => string} [predicate]
 *     - Returns null if the command is available.
 * @property {(c: string, r: string) => void} f
 */

/**
 * The set of commands known to the command-line parser.
 *
 * @type {Object.<string,command>}
 */
let commands = {};

function operatorPredicate() {
    if(serverConnection && serverConnection.permissions &&
       serverConnection.permissions.indexOf('op') >= 0)
        return null;
    return 'You are not an operator';
}

function recordingPredicate() {
    if(serverConnection && serverConnection.permissions &&
       serverConnection.permissions.indexOf('record') >= 0)
        return null;
    return 'You are not allowed to record';
}

commands.help = {
    description: 'نمایش راهنمای دستورات',
    f: (c, r) => {
        /** @type {string[]} */
        let cs = [];
        for(let cmd in commands) {
            let c = commands[cmd];
            if(!c.description)
                continue;
            if(c.predicate && c.predicate())
                continue;
            cs.push(`/${cmd}${c.parameters?' ' + c.parameters:''}: ${c.description}`);
        }
        localMessage(cs.sort().join('\n'));
    }
};

commands.me = {
    f: (c, r) => {
        // handled as a special case
        throw new Error("this shouldn't happen");
    }
};

commands.set = {
    f: (c, r) => {
        if(!r) {
            let settings = getSettings();
            let s = "";
            for(let key in settings)
                s = s + `${key}: ${JSON.stringify(settings[key])}\n`;
            localMessage(s);
            return;
        }
        let p = parseCommand(r);
        let value;
        if(p[1]) {
            value = JSON.parse(p[1]);
        } else {
            value = true;
        }
        updateSetting(p[0], value);
        reflectSettings();
    }
};

commands.unset = {
    f: (c, r) => {
        delSetting(r.trim());
        return;
    }
};

commands.leave = {
    description: 'خروج از اتاق',
    f: (c, r) => {
        if(!serverConnection)
            throw new Error('Not connected');
        manualDisconnect = true;
        wasJoined = false;
        lastJoinPassword = '';
        saveSessionToken(group, null);
        cancelReconnect();
        releasePushToTalk();
        serverConnection.close();
    }
};

commands.clear = {
    predicate: operatorPredicate,
    description: 'پاک کردن تاریخچه گفتگو',
    f: (c, r) => {
        serverConnection.groupAction('clearchat');
    }
};

commands.lock = {
    predicate: operatorPredicate,
    description: 'قفل کردن ورود به اتاق',
    parameters: '[message]',
    f: (c, r) => {
        serverConnection.groupAction('lock', r);
    }
};

commands.unlock = {
    predicate: operatorPredicate,
    description: 'باز کردن قفل اتاق',
    f: (c, r) => {
        serverConnection.groupAction('unlock');
    }
};

commands.record = {
    predicate: recordingPredicate,
    description: 'شروع ضبط جلسه',
    f: (c, r) => {
        serverConnection.groupAction('record');
    }
};

commands.unrecord = {
    predicate: recordingPredicate,
    description: 'توقف ضبط جلسه',
    f: (c, r) => {
        serverConnection.groupAction('unrecord');
    }
};

commands.subgroups = {
    predicate: operatorPredicate,
    description: 'فهرست زیرگروه‌ها',
    f: (c, r) => {
        serverConnection.groupAction('subgroups');
    }
};

commands.touchsubgroup = {
    f: (c, r) => {
        let p = parseCommand(r);
        if(!p[0])
            throw new Error(`/${c} requires parameters`);
        let url = document.location.href + p[0];
        fetch(url, {"method": "HEAD"})
            .then(r => {
                if(r.status >= 300) {
                    displayError(`Group ${p[0]}: ${r.status} ${r.statusText}`);
                }
            })
            .catch(e => displayError(e));
    }
}

commands.msgsubgroup = {
    f: (c, r) => {
        let p = parseCommand(r);
        if(!p[0] || !p[1])
            throw new Error(`/${c} requires parameters`);
        let id = findUserId(p[0]);
        if(!id)
            throw new Error(`Unknown user ${p[0]}`);
        let url = document.location.href + p[1];
        let m = `لطفاً به زیرگروه <${encodeURI(url)}/> بپیوندید.`;
        let isOp = serverConnection.permissions.indexOf('op') >= 0;
        serverConnection.chat('', id, m);
        addToChatbox(null, serverConnection.id, id, serverConnection.username,
                     new Date(), isOp, false, '', m);
    }
}

/**
 * @type {Record<string,number>}
 */
const units = {
    s: 1000,
    min: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
    mon: 31 * 24 * 60 * 60 * 1000,
    yr: 365 * 24 * 60 * 60 * 1000,
};

/**
 * @param {string} s
 * @returns {Date|number}
 */
function parseExpiration(s) {
    if(!s)
        return null;
    let re = /^([0-9]+)(s|min|h|d|mon|yr)$/
    let e = re.exec(s)
    if(e) {
        let unit = units[e[2]];
        if(!unit)
            throw new Error(`Couldn't find unit ${e[2]}`);
        return parseInt(e[1]) * unit;
    }
    let d = new Date(s);
    if(d.toString() === 'Invalid Date')
        throw new Error("Couldn't parse expiration date");
    return d;
}

function makeTokenPredicate() {
    return (serverConnection.permissions.indexOf('token') < 0 ?
            "You don't have permission to create tokens" : null);
}

function editTokenPredicate() {
    return (serverConnection.permissions.indexOf('token') < 0 ||
            serverConnection.permissions.indexOf('op') < 0 ?
            "You don't have permission to edit or list tokens" : null);
}

/**
 * @param {Object} [template]
 */
function makeToken(template) {
    if(!template)
        template = {};
    let v = {
        group: group,
    }
    if('username' in template)
        v.username = template.username;
    if('expires' in template)
        v.expires = template.expires;
    else
        v.expires = units.d;
    if('not-before' in template)
        v["not-before"] = template["not-before"];
    if('permissions' in template)
        v.permissions = template.permissions;
    else {
        v.permissions = [];
        if(serverConnection.permissions.indexOf('present') >= 0)
            v.permissions.push('present');
        if(serverConnection.permissions.indexOf('message') >= 0)
            v.permissions.push('message');
    }
    serverConnection.groupAction('maketoken', v);
}

commands.invite = {
    predicate: makeTokenPredicate,
    description: 'ساخت لینک دعوت',
    parameters: "[username] [expiration]",
    f: (c, r) => {
        let p = parseCommand(r);
        let template = {};
        if(p[0])
            template.username = p[0];
        let expires = parseExpiration(p[1]);
        if(expires)
            template.expires = expires;
        makeToken(template);
    }
}

/**
 * @param {string} t
 */
function parseToken(t) {
    let m = /^https?:\/\/.*?token=([^?]+)/.exec(t);
    if(m) {
        return m[1];
    } else if(!/^https?:\/\//.exec(t)) {
        return t
    } else {
        throw new Error("Couldn't parse link");
    }
}

commands.reinvite = {
    predicate: editTokenPredicate,
    description: 'تمدید لینک دعوت',
    parameters: "link [expiration]",
    f: (c, r) => {
        let p = parseCommand(r);
        let v = {}
        v.token = parseToken(p[0]);
        if(p[1])
            v.expires = parseExpiration(p[1]);
        else
            v.expires = units.d;
        serverConnection.groupAction('edittoken', v);
    }
}

commands.revoke = {
    predicate: editTokenPredicate,
    description: 'لغو لینک دعوت',
    parameters: "link",
    f: (c, r) => {
        let token = parseToken(r);
        serverConnection.groupAction('edittoken', {
            token: token,
            expires: -units.s,
        });
    }
}

commands.listtokens = {
    predicate: editTokenPredicate,
    description: 'فهرست لینک‌های دعوت',
    f: (c, r) => {
        serverConnection.groupAction('listtokens');
    }
}

function renegotiateStreams() {
    for(let id in serverConnection.up)
        serverConnection.up[id].restartIce();
    for(let id in serverConnection.down)
        serverConnection.down[id].restartIce();
}

commands.renegotiate = {
    description: 'تازه‌سازی استریم‌های مدیا',
    f: (c, r) => {
        renegotiateStreams();
    }
};

commands.replace = {
    f: (c, r) => {
        replaceUpStreams(null);
    }
};

commands.sharescreen = {
    description: 'شروع اشتراک صفحه',
    f: (c, r) => {
        addShareMedia();
    }
}

commands.unsharescreen = {
    description: 'توقف اشتراک صفحه',
    f: (c, r) => {
        closeUpMedia('screenshare');
    }
}

/**
 * parseCommand splits a string into two space-separated parts.  The first
 * part may be quoted and may include backslash escapes.
 *
 * @param {string} line
 * @returns {string[]}
 */
function parseCommand(line) {
    let i = 0;
    while(i < line.length && line[i] === ' ')
        i++;
    let start = ' ';
    if(i < line.length && (line[i] === '"' || line[i] === "'")) {
        start = line[i];
        i++;
    }
    let first = "";
    while(i < line.length) {
        if(line[i] === start) {
            if(start !== ' ')
                i++;
            break;
        }
        if(line[i] === '\\' && i < line.length - 1)
            i++;
        first = first + line[i];
        i++;
    }

    while(i < line.length && line[i] === ' ')
        i++;
    return [first, line.slice(i)];
}

/**
 * @param {string} user
 */
function findUserId(user) {
    if(user in serverConnection.users)
        return user;

    for(let id in serverConnection.users) {
        let u = serverConnection.users[id];
        if(u && u.username === user)
            return id;
    }
    return null;
}

commands.msg = {
    parameters: 'user message',
    description: 'ارسال پیام خصوصی',
    f: (c, r) => {
        let p = parseCommand(r);
        if(!p[0])
            throw new Error('/msg requires parameters');
        let id = findUserId(p[0]);
        if(!id)
            throw new Error(`Unknown user ${p[0]}`);
        let isOp = serverConnection.permissions.indexOf('op') >= 0;
        serverConnection.chat('', id, p[1]);
        addToChatbox(null, serverConnection.id, id, serverConnection.username,
                     new Date(), isOp, false, '', p[1]);
    }
};

/**
   @param {string} c
   @param {string} r
*/
function userCommand(c, r) {
    let p = parseCommand(r);
    if(!p[0])
        throw new Error(`/${c} requires parameters`);
    let id = findUserId(p[0]);
    if(!id)
        throw new Error(`Unknown user ${p[0]}`);
    serverConnection.userAction(c, id, p[1]);
}

function userMessage(c, r) {
    let p = parseCommand(r);
    if(!p[0])
        throw new Error(`/${c} requires parameters`);
    let id = findUserId(p[0]);
    if(!id)
        throw new Error(`Unknown user ${p[0]}`);
    serverConnection.userMessage(c, id, p[1]);
}

commands.kick = {
    parameters: 'user [message]',
    description: 'اخراج کاربر',
    predicate: operatorPredicate,
    f: userCommand,
};

commands.identify = {
    parameters: 'user [message]',
    description: 'مشاهده اطلاعات و IP کاربر',
    predicate: operatorPredicate,
    f: userCommand,
};

commands.op = {
    parameters: 'user',
    description: 'اعطای نقش اپراتور',
    predicate: operatorPredicate,
    f: userCommand,
};

commands.unop = {
    parameters: 'user',
    description: 'لغو نقش اپراتور',
    predicate: operatorPredicate,
    f: userCommand,
};

commands.present = {
    parameters: 'user',
    description: 'اعطای دسترسی ارائه',
    predicate: operatorPredicate,
    f: userCommand,
};

commands.unpresent = {
    parameters: 'user',
    description: 'لغو دسترسی ارائه',
    predicate: operatorPredicate,
    f: userCommand,
};

commands.shutup = {
    parameters: 'user',
    description: 'بستن امکان ارسال پیام کاربر',
    predicate: operatorPredicate,
    f: userCommand,
};

commands.unshutup = {
    parameters: 'user',
    description: 'باز کردن امکان ارسال پیام کاربر',
    predicate: operatorPredicate,
    f: userCommand,
};

commands.mute = {
    parameters: 'user',
    description: 'قطع میکروفون کاربر',
    predicate: operatorPredicate,
    f: userMessage,
};

commands.muteall = {
    description: 'قطع میکروفون همه کاربران',
    predicate: operatorPredicate,
    f: (c, r) => {
        serverConnection.userMessage('mute', '', null, true);
    }
}

commands.warn = {
    parameters: 'user message',
    description: 'ارسال هشدار به یک کاربر',
    predicate: operatorPredicate,
    f: (c, r) => {
        userMessage('warning', r);
    },
};

commands.wall = {
    parameters: 'message',
    description: 'ارسال پیام هشدار به همه',
    predicate: operatorPredicate,
    f: (c, r) => {
        if(!r)
            throw new Error('empty message');
        serverConnection.userMessage('warning', '', r);
    },
};

commands.raise = {
    description: 'بالا بردن دست',
    f: (c, r) => {
        serverConnection.userAction(
            "setdata", serverConnection.id, {"raisehand": true},
        );
    }
}

commands.unraise = {
    description: 'پایین آوردن دست',
    f: (c, r) => {
        serverConnection.userAction(
            "setdata", serverConnection.id, {"raisehand": null},
        );
    }
}

/** @returns {boolean} */
function canFile() {
    let v =
        /** @ts-ignore */
        !!HTMLVideoElement.prototype.captureStream ||
        /** @ts-ignore */
        !!HTMLVideoElement.prototype.mozCaptureStream;
    return v;
}

function presentFile() {
    let input = document.createElement('input');
    input.type = 'file';
    input.accept="audio/*,video/*";
    input.onchange = function(e) {
        if(!(this instanceof HTMLInputElement))
            throw new Error('Unexpected type for this');
        let files = this.files;
        for(let i = 0; i < files.length; i++) {
            addFileMedia(files[i]).catch(e => {
                console.error(e);
                displayError(e);
            });
        }
    };
    input.click();
}

commands.presentfile = {
    description: 'پخش فایل صوتی یا تصویری برای همه',
    f: (c, r) => {
        presentFile();
    },
    predicate: () => {
        if(!canFile())
            return 'Your browser does not support presenting arbitrary files';
        if(!serverConnection || !serverConnection.permissions ||
           serverConnection.permissions.indexOf('present') < 0)
            return 'You are not authorised to present.';
        return null;
    }
};


/**
 * @param {string} id
 */
function sendFile(id) {
    let input = document.createElement('input');
    input.type = 'file';
    input.onchange = function(e) {
        if(!(this instanceof HTMLInputElement))
            throw new Error('Unexpected type for this');
        let files = this.files;
        for(let i = 0; i < files.length; i++) {
            try {
                serverConnection.sendFile(id, files[i]);
            } catch(e) {
                console.error(e);
                displayError(e);
            }
        }
    };
    input.click();
}

commands.sendfile = {
    parameters: 'user',
    description: 'ارسال مستقیم فایل به کاربر (IP نمایش داده می‌شود)',
    f: (c, r) => {
        let p = parseCommand(r);
        if(!p[0])
            throw new Error(`/${c} requires parameters`);
        let id = findUserId(p[0]);
        if(!id)
            throw new Error(`Unknown user ${p[0]}`);
        sendFile(id);
    },
};

/**
 * Test loopback through a TURN relay.
 *
 * @returns {Promise<number>}
 */
async function relayTest() {
    if(!serverConnection)
        throw new Error('not connected');
    let conf = Object.assign({}, serverConnection.getRTCConfiguration());
    conf.iceTransportPolicy = 'relay';
    let pc1 = new RTCPeerConnection(conf);
    let pc2 = new RTCPeerConnection(conf);
    pc1.onicecandidate = e => {e.candidate && pc2.addIceCandidate(e.candidate);};
    pc2.onicecandidate = e => {e.candidate && pc1.addIceCandidate(e.candidate);};
    let timer = null;
    try {
        return await new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(new Error('timeout')), 5000);
            (async () => {
                let d1 = pc1.createDataChannel('loopbackTest');
                d1.onopen = () => {
                    d1.send(Date.now().toString());
                };

                pc2.ondatachannel = e => {
                    let d2 = e.channel;
                    d2.onmessage = ev => {
                        let t = parseInt(ev.data, 10);
                        if(isNaN(t))
                            reject(new Error('corrupt data'));
                        else
                            resolve(Date.now() - t);
                    };
                };

                let offer = await pc1.createOffer();
                await pc1.setLocalDescription(offer);
                await pc2.setRemoteDescription(pc1.localDescription);
                let answer = await pc2.createAnswer();
                await pc2.setLocalDescription(answer);
                await pc1.setRemoteDescription(pc2.localDescription);
            })().catch(reject);
        });
    } finally {
        if(timer !== null)
            clearTimeout(timer);
        pc1.close();
        pc2.close();
    }
}

commands['relay-test'] = {
    f: async (c, r) => {
        localMessage('در حال بررسی سرور Relay (TURN)...');
        try {
            let s = Date.now();
            let rtt = await relayTest();
            let e = Date.now();
            localMessage(`تست Relay موفق بود: زمان ${SR_I18N.toPersianDigits(e - s)}ms، تأخیر ${SR_I18N.toPersianDigits(rtt)}ms`);
        } catch(e) {
            localMessage(`تست Relay ناموفق بود: ${SR_I18N.translateError(e)}`);
        }
    }
}

function handleInput() {
    let input = /** @type {HTMLTextAreaElement} */
        (document.getElementById('input'));
    let data = input.value;
    input.value = '';

    let message, me;

    let trimmed = data.trim();
    if(trimmed === '')
        return;

    if(trimmed[0] === '/') {
        if(trimmed.length > 1 && trimmed[1] === '/') {
            message = trimmed.slice(1);
            me = false;
        } else {
            let cmd, rest;
            let space = trimmed.indexOf(' ');
            if(space < 0) {
                cmd = trimmed.slice(1);
                rest = '';
            } else {
                cmd = trimmed.slice(1, space);
                rest = trimmed.slice(space + 1);
            }

            if(cmd === 'me') {
                if(!rest.trim())
                    return;
                message = rest.trim();
                me = true;
            } else {
                let c = commands[cmd];
                if(!c) {
                    displayError(`دستور ناشناخته /${cmd} — برای راهنما /help را بنویسید.`);
                    return;
                }
                if(c.predicate) {
                    let s = c.predicate();
                    if(s) {
                        displayError(s);
                        return;
                    }
                }
                try {
                    c.f(cmd, rest);
                } catch(e) {
                    console.error(e);
                    displayError(e);
                }
                return;
            }
        }
    } else {
        message = data;
        me = false;
    }

    if(!serverConnection || !serverConnection.socket) {
        displayError("ارتباط با سرور برقرار نیست.");
        return;
    }

    try {
        let perms = (serverConnection && serverConnection.permissions) || lastPermissions || [];
        let isOp = perms.indexOf('op') >= 0;
        let canMessage = perms.indexOf('message') >= 0;

        // Moderator replying inside selected private thread
        if(activeChatTab === 'mods' && isOp) {
            if(!activeModThreadId) {
                input.value = data;
                displayWarning('ابتدا یک مکالمه را از صندوق پیام‌های خصوصی انتخاب کنید.');
                return;
            }
            if(!serverConnection.users || !serverConnection.users[activeModThreadId]) {
                input.value = data;
                displayWarning('کاربر مورد نظر دیگر در کلاس حضور ندارد؛ متن پیام شما حفظ شد.');
                return;
            }
            serverConnection.userMessage('modreply', activeModThreadId, { threadId: activeModThreadId, text: trimmed });
            return;
        }

        let targetInfo = privateTargetId && serverConnection.users ? serverConnection.users[privateTargetId] : null;
        let targetIsOp = !!(targetInfo && Array.isArray(targetInfo.permissions) && targetInfo.permissions.indexOf('op') >= 0);
        let decision = SR_CORE.resolveChatState({
            chatMode: getEffectiveChatMode(),
            allowPrivateToOps: getAllowPrivateToOps(),
            chatLocked: !!(groupData && groupData.chatLocked),
            isOp: isOp,
            canMessage: canMessage,
            wantModMsg: wantModMsg || (activeChatTab === 'mods' && !isOp),
            privateTargetId: privateTargetId,
            targetExists: !!targetInfo,
            targetIsOp: targetIsOp,
        });

        if(decision.route === 'block') {
            // Preserve draft text; NEVER silently fall back from private to public!
            input.value = data;
            displayWarning(decision.error || 'ارسال پیام ممکن نیست.');
            return;
        }
        if(decision.route === 'modmsg') {
            serverConnection.userMessage('modmsg', '', { text: trimmed });
            return;
        }
        if(decision.route === 'direct' && privateTargetId) {
            serverConnection.chat('', privateTargetId, message);
            addToChatbox(null, serverConnection.id, privateTargetId, serverConnection.username,
                         new Date(), isOp, false, '', message);
            return;
        }
        serverConnection.chat(me ? 'me' : '', '', message);
    } catch(e) {
        input.value = data;
        console.error(e);
        displayError(e);
    }
}

document.getElementById('inputform').onsubmit = function(e) {
    e.preventDefault();
    handleInput();
};

document.getElementById('input').onkeypress = function(e) {
    if(e.key === 'Enter' && !e.ctrlKey && !e.shiftKey && !e.metaKey) {
        e.preventDefault();
        handleInput();
    }
};

function chatResizer(e) {
    e.preventDefault();
    let resizer = document.getElementById('resizer');
    let side = document.getElementById('left-sidebar');
    if(!side || !resizer)
        return;
    let start_x = e.clientX;
    let start_width = side.offsetWidth;
    resizer.classList.add('is-dragging');

    function start_drag(ev) {
        // RTL: side panel is on the right edge, dragging left increases width
        let next_width = start_width + (start_x - ev.clientX);
        if(next_width < 280) next_width = 280;
        if(next_width > 480) next_width = 480;
        side.style.width = next_width + 'px';
    }
    function stop_drag() {
        resizer.classList.remove('is-dragging');
        document.documentElement.removeEventListener('mousemove', start_drag, false);
        document.documentElement.removeEventListener('mouseup', stop_drag, false);
        resizePeers();
        scheduleReconsiderDownRate();
    }

    document.documentElement.addEventListener('mousemove', start_drag, false);
    document.documentElement.addEventListener('mouseup', stop_drag, false);
}

document.getElementById('resizer').addEventListener('mousedown', chatResizer, false);

/**
 * @param {unknown} message
 * @param {string} [level]
 */
function displayError(message, level) {
    let text = SR_I18N ? SR_I18N.translateError(message) : String(message);
    if(!level)
        level = "error";
    let position = 'left';
    let gravity = 'bottom';

    switch(level) {
    case "info":
    case "success":
    case "warning":
        break;
    case "kicked":
        level = "error";
        break;
    }

    /** @ts-ignore */
    Toastify({
        text: text,
        duration: 4200,
        close: true,
        position: position,
        gravity: gravity,
        className: level,
    }).showToast();
}

/**
 * @param {unknown} message
 */
function displayWarning(message) {
    return displayError(message, "warning");
}

/**
 * @param {unknown} message
 */
function displayMessage(message) {
    return displayError(message, "info");
}

/**
 * @param {unknown} message
 */
function displaySuccess(message) {
    return displayError(message, "success");
}

document.getElementById('loginform').onsubmit = async function(e) {
    e.preventDefault();

    let form = this;
    if(!(form instanceof HTMLFormElement))
        throw new Error('Bad type for loginform');

    if(form.getAttribute('data-token-ready') !== 'true')
        setVisibility('passwordform', true);

    setLoginBusy(true);

    if(getInputElement('presentboth').checked)
        presentRequested = 'both';
    else if(getInputElement('presentmike').checked)
        presentRequested = 'mike';
    else
        presentRequested = null;
    getInputElement('presentoff').checked = true;

    // Connect to the server, gotConnected will join.
    serverConnect();
};


/** @type{CameraTest} */
let cameraTest = null;

document.getElementById('test-camera').ontoggle = async function(e) {
    let details = this;
    if(!(details instanceof HTMLDetailsElement))
        throw new Error('Unexpected type for this');
    if(details.open) {
        if(!cameraTest) {
            let video = document.getElementById('test-video');
            if(!(video instanceof HTMLVideoElement))
                throw new Error('Bad type for video');
            let canvas = document.getElementById('test-fft');
            if(!(canvas instanceof HTMLCanvasElement))
                throw new Error('Bad type for FFT canvas');
            cameraTest = new CameraTest(
                video, canvas,
                getSelectElement('test-videoselect'),
                getSelectElement('test-audioselect'),
            );
        }
        try {
            await cameraTest.setMediaChoices();
            if(!details.open)
                return;
            cameraTest.reflectSettings();
            if(cameraTest.video.srcObject != null)
                return;
            await cameraTest.setStream(true);
            if(!details.open) {
                await cameraTest.stopStream();
                await cameraTest.setAnalyser();
                return;
            }
            await cameraTest.setAnalyser();
        } catch(e) {
            displayError(e);
            await cameraTest.stopStream();
            await cameraTest.setAnalyser();
        }
    } else {
        if(!cameraTest)
            return;
        try {
            await cameraTest.stopStream();
            await cameraTest.setAnalyser();
        } catch(e) {
            displayError(e);
        }
    }
}

getSelectElement('test-videoselect').onchange = async function(e) {
    e.preventDefault();
    if(!(this instanceof HTMLSelectElement))
        throw new Error('Unexpected type for this');
    if(!cameraTest)
        throw new Error('Camera test not started');
    updateSettings({video: this.value});
    try {
        await cameraTest.setStream();
        await cameraTest.setAnalyser();
    } catch(e) {
        displayError(e);
    }
};

getSelectElement('test-audioselect').onchange = async function(e) {
    e.preventDefault();
    if(!(this instanceof HTMLSelectElement))
        throw new Error('Unexpected type for this');
    if(!cameraTest)
        throw new Error('Camera test not started');
    updateSettings({audio: this.value});
    try {
        await cameraTest.setStream();
        await cameraTest.setAnalyser();
    } catch(e) {
        displayError(e);
    }
};

document.getElementById('disconnectbutton').onclick = function(e) {
    manualDisconnect = true;
    wasJoined = false;
    lastJoinPassword = '';
    lastJoinUsername = '';
    saveSessionToken(group, null);
    isReconnectAttempt = false;
    cancelReconnect();
    if(serverConnection)
        serverConnection.close();
    if(SR_SHELL) {
        SR_SHELL.closeAllDropdowns();
        let tabs = document.querySelector('.sr-tabs');
        if(tabs) tabs.classList.remove('invisible');
    }
    if(hiddenTabTimer !== null) {
        clearTimeout(hiddenTabTimer);
        hiddenTabTimer = null;
    }
    hiddenTabPaused = false;
    pushToTalkActive = false;
    audioSaverSuggested = false;
    audioOnlyMode = false;
    document.documentElement.setAttribute('data-power-save', 'false');
    let aob = document.getElementById('audio-only-btn');
    if(aob) {
        aob.classList.remove('is-active');
        aob.setAttribute('aria-pressed', 'false');
    }
    let aoi = document.getElementById('audio-only-icon');
    if(aoi) aoi.setAttribute('href', '/icons.svg#icon-volume-2');
    stopLocalRecording();
    closeActivePollUI();
    qaItems = [];
    renderQAList();
    recentSpeakers.clear();
    activeSpeakerLimit = false;
    let asb = document.getElementById('active-speaker-btn');
    if(asb) {
        asb.classList.remove('is-active');
        asb.setAttribute('aria-pressed', 'false');
    }
    let lf = document.getElementById('loginform');
    if(lf) lf.removeAttribute('data-token-ready');
};

function releasePushToTalk() {
    if(!pushToTalkActive)
        return;
    pushToTalkActive = false;
    setLocalMute(true, false);
}

// Auto-pause video receiving in hidden tabs (keeps audio alive, saves egress bandwidth)
document.addEventListener('visibilitychange', function() {
    if(hiddenTabTimer !== null) {
        clearTimeout(hiddenTabTimer);
        hiddenTabTimer = null;
    }
    if(document.hidden) {
        releasePushToTalk();
        hiddenTabTimer = setTimeout(function() {
            hiddenTabTimer = null;
            if(audioOnlyMode)
                return;
            if(!document.hidden || !serverConnection || !serverConnection.socket)
                return;
            let req = getSettings().request;
            if(req === '' || req === 'audio')
                return;
            serverConnection.request({'': ['audio']});
            hiddenTabPaused = true;
        }, 3000);
    } else if(hiddenTabPaused) {
        hiddenTabPaused = false;
        if(audioOnlyMode)
            return;
        if(serverConnection && serverConnection.socket) {
            serverConnection.request(mapRequest(getSettings().request));
            for(let id in serverConnection.down) {
                let st = serverConnection.down[id];
                if(st && st.userdata && st.userdata.requested)
                    delete st.userdata.requested.low;
            }
            reconsiderDownRate();
        }
    }
});

/**
 * Return true when keyboard focus is inside a text-entry control.
 * @param {EventTarget|null} target
 * @returns {boolean}
 */
function isEditableTarget(target) {
    if(!(target instanceof HTMLElement))
        return false;
    let tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

document.addEventListener('keydown', function(e) {
    if(e.ctrlKey || e.metaKey || e.altKey || isEditableTarget(e.target))
        return;
    if(!serverConnection || !serverConnection.socket)
        return;
    if(e.code === 'Space') {
        if(e.repeat || pushToTalkActive) return;
        let cam = findUpMedia('camera');
        let hasAudio = !!(cam && cam.stream && cam.stream.getAudioTracks().length > 0);
        if(hasAudio && getSettings().localMute) {
            e.preventDefault();
            pushToTalkActive = true;
            setLocalMute(false, false);
        }
        return;
    }
    // Use physical key codes so shortcuts work identically on Persian & English layouts
    switch(e.code) {
    case 'KeyM': {
        let mb = document.getElementById('mutebutton');
        if(mb && !mb.classList.contains('invisible')) { e.preventDefault(); mb.click(); }
        break;
    }
    case 'KeyV': {
        let vb = document.getElementById('webcambutton');
        if(vb && !vb.classList.contains('invisible')) { e.preventDefault(); vb.click(); }
        break;
    }
    case 'KeyH': {
        let hb = document.getElementById('raisehandbutton');
        if(hb && !hb.classList.contains('invisible')) { e.preventDefault(); hb.click(); }
        break;
    }
    }
});

document.addEventListener('keyup', function(e) {
    if(e.code === 'Space')
        releasePushToTalk();
});

window.addEventListener('blur', releasePushToTalk);

// Close message popover on outside click
document.addEventListener('click', closeMessagePopover);

// Private chat chip cancel
let privateCancelBtn = document.getElementById('private-target-cancel');
if(privateCancelBtn)
    privateCancelBtn.addEventListener('click', function() { setPrivateTarget(null, ''); });

// Chat smart auto-scroll pill
let chatBoxEl = document.getElementById('box');
let newMsgBtn = document.getElementById('new-messages-btn');
if(chatBoxEl) {
    chatBoxEl.addEventListener('scroll', function() {
        if(isChatNearBottom(chatBoxEl)) {
            unreadChatCount = 0;
            updateUnreadPill();
        }
    });
}
if(newMsgBtn && chatBoxEl) {
    newMsgBtn.addEventListener('click', function() {
        chatBoxEl.scrollTop = chatBoxEl.scrollHeight;
        unreadChatCount = 0;
        updateUnreadPill();
    });
}

// Chat operator menu actions
let chatClearBtn = document.getElementById('chat-clear-btn');
if(chatClearBtn) {
    chatClearBtn.addEventListener('click', function() {
        if(SR_SHELL) SR_SHELL.closeAllDropdowns();
        if(serverConnection && confirm(SR_I18N.strings.confirmClearChat))
            serverConnection.groupAction('clearchat');
    });
}
let chatLockRoomBtn = document.getElementById('chat-lock-room-btn');
if(chatLockRoomBtn) {
    chatLockRoomBtn.addEventListener('click', function() {
        if(SR_SHELL) SR_SHELL.closeAllDropdowns();
        if(!serverConnection) return;
        serverConnection.groupAction(groupStatus.locked ? 'unlock' : 'lock');
    });
}
let chatLockBtn = document.getElementById('chat-lock-btn');
if(chatLockBtn) {
    chatLockBtn.addEventListener('click', function() {
        if(SR_SHELL) SR_SHELL.closeAllDropdowns();
        if(!serverConnection) return;
        let nextClosed = getEffectiveChatMode() !== 'closed';
        serverConnection.groupAction('setdata', {
            chatMode: nextClosed ? 'closed' : 'public',
            chatLocked: nextClosed ? true : null,
        });
    });
}
let chatModeSelect = /** @type {HTMLSelectElement|null} */(document.getElementById('chat-mode-select'));
if(chatModeSelect) {
    chatModeSelect.addEventListener('change', function() {
        if(!serverConnection) return;
        let nextMode = chatModeSelect.value;
        serverConnection.groupAction('setdata', {
            chatMode: nextMode,
            chatLocked: nextMode === 'closed' ? true : null,
        });
    });
}
let chatAllowModChk = /** @type {HTMLInputElement|null} */(document.getElementById('chat-allow-modmsg-chk'));
if(chatAllowModChk) {
    chatAllowModChk.addEventListener('change', function() {
        if(!serverConnection) return;
        serverConnection.groupAction('setdata', { allowPrivateToOps: !!chatAllowModChk.checked });
    });
}
let chatTabPubBtn = document.getElementById('chat-tab-public');
if(chatTabPubBtn) chatTabPubBtn.addEventListener('click', function() { setActiveChatTab('public'); });
let chatTabModsBtn = document.getElementById('chat-tab-mods');
if(chatTabModsBtn) chatTabModsBtn.addEventListener('click', function() { setActiveChatTab('mods'); });
let chatDestPubBtn = document.getElementById('chat-dest-public-btn');
if(chatDestPubBtn) {
    chatDestPubBtn.addEventListener('click', function() {
        wantModMsg = false;
        syncChatWorkspaceUI();
    });
}
let chatDestModsBtn = document.getElementById('chat-dest-mods-btn');
if(chatDestModsBtn) {
    chatDestModsBtn.addEventListener('click', function() {
        wantModMsg = true;
        syncChatWorkspaceUI();
    });
}
let modBackBtn = document.getElementById('mod-thread-back-btn');
if(modBackBtn) {
    modBackBtn.addEventListener('click', function() {
        activeModThreadId = null;
        syncChatWorkspaceUI();
    });
}
let modSearchInp = document.getElementById('mod-inbox-search');
if(modSearchInp) {
    modSearchInp.addEventListener('input', function() {
        renderModInbox();
    });
}
let qaLockBtn = document.getElementById('qa-lock-btn');
if(qaLockBtn) {
    qaLockBtn.addEventListener('click', function() {
        if(SR_SHELL) SR_SHELL.closeAllDropdowns();
        if(!serverConnection) return;
        let next = !(groupData && groupData.qaLocked);
        serverConnection.groupAction('setdata', { qaLocked: next ? true : null });
    });
}
let reactLockBtn = document.getElementById('reactions-lock-btn');
if(reactLockBtn) {
    reactLockBtn.addEventListener('click', function() {
        if(SR_SHELL) SR_SHELL.closeAllDropdowns();
        if(!serverConnection) return;
        let next = !(groupData && groupData.reactionsLocked);
        serverConnection.groupAction('setdata', { reactionsLocked: next ? true : null });
    });
}
let loginForgotBtn = document.getElementById('login-forgot-btn');
if(loginForgotBtn) {
    loginForgotBtn.addEventListener('click', function() {
        let hint = document.getElementById('login-forgot-hint');
        if(hint) hint.classList.toggle('invisible');
    });
}
let closeRoomStopRecBtn = document.getElementById('close-room-stop-rec-btn');
if(closeRoomStopRecBtn) {
    closeRoomStopRecBtn.addEventListener('click', function() {
        if(!serverConnection) return;
        serverConnection.groupAction('unrecord');
        displaySuccess('درخواست توقف و ذخیره ضبط ارسال شد.');
    });
}
let chatMuteAllBtn = document.getElementById('chat-muteall-btn');
if(chatMuteAllBtn) {
    chatMuteAllBtn.addEventListener('click', function() {
        if(SR_SHELL) SR_SHELL.closeAllDropdowns();
        if(!serverConnection) return;
        serverConnection.userMessage('mute', '', null, true);
        displaySuccess('دستور قطع میکروفون به تمام کاربران ارسال شد.');
    });
}

// Room Menu: Invite + Close Room modal actions
let menuInviteBtn = document.getElementById('menu-invite-btn');
if(menuInviteBtn) {
    menuInviteBtn.addEventListener('click', function() {
        if(SR_SHELL) SR_SHELL.closeAllDropdowns();
        inviteMenu();
    });
}
let lockOnlyBtn = document.getElementById('close-room-lock-only-btn');
if(lockOnlyBtn) {
    lockOnlyBtn.addEventListener('click', function() {
        if(SR_SHELL) SR_SHELL.closeModal('close-room-modal');
        if(!serverConnection) return;
        serverConnection.groupAction('lock', 'جلسه به پایان رسید');
        displaySuccess('ورود کاربران جدید قفل شد.');
    });
}
let endAllBtn = document.getElementById('close-room-end-all-btn');
if(endAllBtn) {
    endAllBtn.addEventListener('click', function() {
        if(SR_SHELL) SR_SHELL.closeModal('close-room-modal');
        if(!serverConnection) return;
        if(SR_CORE && SR_CORE.isRecordingActive(serverConnection.users)) {
            serverConnection.groupAction('unrecord');
        }
        serverConnection.groupAction('lock', 'جلسه توسط اپراتور به پایان رسید');
        for(let id in serverConnection.users) {
            if(id === serverConnection.id) continue;
            let u = serverConnection.users[id];
            if(!u || SR_I18N.isSystemClient(u.permissions)) continue;
            if((u.permissions || []).indexOf('op') >= 0) continue;
            serverConnection.userAction('kick', id, 'جلسه توسط اپراتور به پایان رسید');
        }
        displaySuccess('اتاق قفل شد و جلسه برای کاربران عادی به پایان رسید.');
    });
}

// 200-user video quality preset cards
document.querySelectorAll('.sr-preset-card').forEach(function(card) {
    card.addEventListener('click', async function() {
        let key = card.getAttribute('data-preset') || 'balanced';
        let preset = SR_CORE.resolveMediaPreset(key);
        updateSettings({
            preset: preset.preset,
            resolution: preset.resolution,
            send: preset.send,
            simulcast: preset.simulcast,
        });
        document.querySelectorAll('.sr-preset-card').forEach(function(c) {
            c.classList.toggle('is-active', c.getAttribute('data-preset') === preset.preset);
        });
        let sendSel = document.getElementById('sendselect');
        if(sendSel instanceof HTMLSelectElement)
            sendSel.value = preset.send;
        if(key === 'high')
            displayWarning('در جلسات پرجمعیت، استفاده هم‌زمان چند ارائه‌دهنده با کیفیت 1080p ممکن است پهنای باند سرور را پر کند.');
        if(serverConnection && serverConnection.socket) {
            await reconsiderSendParameters();
            let cam = findUpMedia('camera');
            if(cam && cam.stream && cam.stream.getVideoTracks().length > 0) {
                let hasAudio = cam.stream.getAudioTracks().length > 0;
                addLocalMedia(cam.localId, { forceVideo: true, forceAudio: hasAudio });
            }
        }
    });
});

let chimeInput = document.getElementById('chimebox');
if(chimeInput instanceof HTMLInputElement) {
    chimeInput.addEventListener('change', function() {
        updateSettings({ chimeEnabled: chimeInput.checked });
    });
}

// On-demand WebRTC Connection Quality Stats (zero background CPU when closed)
async function pollConnectionStats() {
    if(!serverConnection)
        return;
    let rxBytes = 0, txBytes = 0, packetsReceived = 0, packetsLost = 0;
    let rttSamples = [];
    const inspect = async function(map, isUp) {
        for(let id in map) {
            let st = map[id];
            if(!st || !st.pc || !st.pc.getStats) continue;
            try {
                let report = await st.pc.getStats();
                report.forEach(function(r) {
                    if(r.type === 'candidate-pair' && (r.nominated || r.selected || r.state === 'succeeded')) {
                        if(typeof r.currentRoundTripTime === 'number')
                            rttSamples.push(r.currentRoundTripTime);
                    } else if(!isUp && r.type === 'inbound-rtp') {
                        if(typeof r.bytesReceived === 'number') rxBytes += r.bytesReceived;
                        if(typeof r.packetsReceived === 'number') packetsReceived += r.packetsReceived;
                        if(typeof r.packetsLost === 'number') packetsLost += Math.max(0, r.packetsLost);
                    } else if(isUp && r.type === 'outbound-rtp') {
                        if(typeof r.bytesSent === 'number') txBytes += r.bytesSent;
                    }
                });
            } catch(e) {
                // ignore closed peer connection
            }
        }
    };
    await inspect(serverConnection.up, true);
    await inspect(serverConnection.down, false);

    let curr = {
        timestamp: Date.now(),
        rxBytes: rxBytes,
        txBytes: txBytes,
        packetsReceived: packetsReceived,
        packetsLost: packetsLost,
        rttSec: rttSamples.length > 0 ? rttSamples.reduce((a, b) => a + b, 0) / rttSamples.length : -1,
    };
    let stats = SR_CORE.computeBitrateAndLoss(prevStatsSnapshot, curr);
    prevStatsSnapshot = curr;

    let setTxt = function(id, val) {
        let el = document.getElementById(id);
        if(el) el.textContent = val;
    };
    setTxt('stat-rtt', stats.rttMs !== null ? `${SR_I18N.toPersianDigits(stats.rttMs)} ms` : '—');
    setTxt('stat-loss', `${SR_I18N.toPersianDigits(stats.lossPct)}%`);
    setTxt('stat-rx', `${SR_I18N.toPersianDigits(stats.rxKbps)} kbps`);
    setTxt('stat-tx', `${SR_I18N.toPersianDigits(stats.txKbps)} kbps`);
    let summary = document.getElementById('stat-summary');
    if(summary) {
        if(!serverConnection.socket)
            summary.textContent = 'اتصال برقرار نیست.';
        else if(stats.rttMs === null)
            summary.textContent = 'اتصال وب‌سوکت فعال است؛ در حال حاضر استریم مدیای فعالی وجود ندارد.';
        else if(stats.lossPct > 5 || stats.rttMs > 250)
            summary.textContent = 'کیفیت اتصال ضعیف است. پیشنهاد می‌شود از تنظیمات، دریافت تصویر را روی «کیفیت کم» بگذارید.';
        else
            summary.textContent = 'کیفیت اتصال پایدار و مطلوب است.';
    }
    if(!audioOnlyMode && !audioSaverSuggested && serverConnection.socket &&
       stats.rttMs !== null && (stats.lossPct >= 8 || stats.rttMs >= 400)) {
        audioSaverSuggested = true;
        displayWarning('افت کیفیت اینترنت تشخیص داده شد؛ برای پایداری صدا می‌توانید دکمه «حالت صرفه‌جویی (فقط صدا)» در نوار بالا را فعال کنید.');
    }
}

function startStatsPolling() {
    stopStatsPolling();
    prevStatsSnapshot = null;
    pollConnectionStats();
    statsPollTimer = setInterval(pollConnectionStats, 1500);
}

function stopStatsPolling() {
    if(statsPollTimer !== null) {
        clearInterval(statsPollTimer);
        statsPollTimer = null;
    }
    prevStatsSnapshot = null;
}
window['SkyroomStopStats'] = stopStatsPolling;

let menuStatsBtn = document.getElementById('menu-stats-btn');
if(menuStatsBtn)
    menuStatsBtn.addEventListener('click', startStatsPolling);
['stats-close-btn', 'stats-done-btn'].forEach(function(id) {
    let el = document.getElementById(id);
    if(el) el.addEventListener('click', stopStatsPolling);
});
let statsModalEl = document.getElementById('stats-modal');
if(statsModalEl) {
    statsModalEl.addEventListener('click', function(e) {
        if(e.target === statsModalEl) stopStatsPolling();
    });
}
let statsRenegBtn = document.getElementById('stats-renegotiate-btn');
if(statsRenegBtn) {
    statsRenegBtn.addEventListener('click', function() {
        renegotiateStreams();
        displayMessage('اتصال صدا و تصویر در حال تازه‌سازی است...');
    });
}

// Reconnect Banner controls & browser 'online' recovery
let retryBtn = document.getElementById('reconnect-retry-btn');
if(retryBtn) {
    retryBtn.addEventListener('click', function() {
        if(reconnectTimer !== null) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        isReconnectAttempt = true;
        serverConnect();
    });
}
let backLoginBtn = document.getElementById('reconnect-login-btn');
if(backLoginBtn) {
    backLoginBtn.addEventListener('click', function() {
        manualDisconnect = true;
        wasJoined = false;
        lastJoinPassword = '';
        lastJoinUsername = '';
        saveSessionToken(group, null);
        isReconnectAttempt = false;
        cancelReconnect();
        setConnected(false);
    });
}
window.addEventListener('online', function() {
    if(wasJoined && !manualDisconnect && !wasKicked && !fatalJoinError &&
       (!serverConnection || !serverConnection.socket)) {
        if(reconnectTimer !== null) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        isReconnectAttempt = true;
        serverConnect();
        return;
    }
    // Seamless Wi-Fi <-> 4G transition: trigger ICE restart without dropping the room
    if(serverConnection && serverConnection.socket) {
        [serverConnection.up, serverConnection.down].forEach(function(map) {
            for(let id in map) {
                let st = map[id];
                if(st && typeof st.restartIce === 'function')
                    st.restartIce();
            }
        });
    }
});

// Chat load-older restore handler
let loadOlderBtn = document.getElementById('chat-load-older-btn');
if(loadOlderBtn) {
    loadOlderBtn.addEventListener('click', function() {
        let box = document.getElementById('box');
        if(!box || olderChatRows.length === 0) return;
        let prevHeight = box.scrollHeight;
        let count = Math.min(50, olderChatRows.length);
        let frag = document.createDocumentFragment();
        let slice = olderChatRows.splice(olderChatRows.length - count, count);
        for(let i = 0; i < slice.length; i++)
            frag.appendChild(slice[i]);
        box.insertBefore(frag, box.firstChild);
        box.scrollTop = Math.max(0, box.scrollHeight - prevHeight);
        updateLoadOlderBtn();
    });
}

// Audio-Only data & battery saver mode
function setAudioOnlyMode(enabled) {
    audioOnlyMode = !!enabled;
    document.documentElement.setAttribute('data-power-save', audioOnlyMode ? 'true' : 'false');
    let btn = document.getElementById('audio-only-btn');
    let icon = document.getElementById('audio-only-icon');
    if(btn) {
        btn.classList.toggle('is-active', audioOnlyMode);
        btn.setAttribute('aria-pressed', audioOnlyMode ? 'true' : 'false');
        btn.setAttribute('aria-checked', audioOnlyMode ? 'true' : 'false');
    }
    if(icon)
        icon.setAttribute('href', audioOnlyMode ? '/icons.svg#icon-volume-x' : '/icons.svg#icon-volume-2');
    if(!serverConnection || !serverConnection.socket)
        return;
    if(audioOnlyMode) {
        serverConnection.request({'': ['audio']});
        displaySuccess('حالت صرفه‌جویی (فقط صدا) فعال شد.');
    } else {
        serverConnection.request(mapRequest(getSettings().request));
        for(let id in serverConnection.down) {
            let st = serverConnection.down[id];
            if(st && st.userdata && st.userdata.requested)
                delete st.userdata.requested.low;
        }
        reconsiderDownRate();
        displaySuccess('دریافت تصویر دوباره فعال شد.');
    }
}
let audioOnlyBtn = document.getElementById('audio-only-btn');
if(audioOnlyBtn)
    audioOnlyBtn.addEventListener('click', function() { setAudioOnlyMode(!audioOnlyMode); });

// Live Floating Reactions (WebSocket userMessage, zero server state)
function spawnFloatingReaction(emoji, name) {
    let layer = document.getElementById('reactions-layer');
    if(!layer) return;
    while(layer.children.length >= 16)
        layer.removeChild(layer.firstElementChild);
    let el = document.createElement('span');
    el.className = 'sr-reaction-float';
    let em = document.createElement('span');
    em.textContent = emoji;
    el.appendChild(em);
    if(name) {
        let nm = document.createElement('span');
        nm.className = 'sr-reaction-name';
        nm.textContent = name;
        el.appendChild(nm);
    }
    layer.appendChild(el);
    setTimeout(function() {
        if(el.parentElement) el.parentElement.removeChild(el);
    }, 2700);
}
let reactBtn = document.getElementById('reaction-btn');
let reactPop = document.getElementById('reaction-popover');
if(reactBtn && reactPop) {
    reactBtn.addEventListener('click', function(e) {
        e.stopPropagation();
        let wasHidden = reactPop.classList.contains('invisible');
        if(SR_SHELL && typeof SR_SHELL.closeAllDropdowns === 'function')
            SR_SHELL.closeAllDropdowns();
        if(wasHidden) {
            reactPop.classList.remove('invisible');
            reactBtn.setAttribute('aria-expanded', 'true');
        }
    });
    reactPop.querySelectorAll('.sr-react-opt').forEach(function(opt) {
        opt.addEventListener('click', function() {
            reactPop.classList.add('invisible');
            reactBtn.setAttribute('aria-expanded', 'false');
            let perms = (serverConnection && serverConnection.permissions) || [];
            if(groupData && groupData.reactionsLocked && perms.indexOf('op') < 0) {
                displayWarning('ارسال واکنش توسط اپراتور غیرفعال شده است.');
                return;
            }
            let now = Date.now();
            if(now - lastReactionSentAt < 1200) return;
            if(!serverConnection || !serverConnection.socket) return;
            lastReactionSentAt = now;
            let emoji = opt.getAttribute('data-emoji') || '👍';
            serverConnection.userMessage('reaction', '', { emoji: emoji });
        });
    });
    document.addEventListener('click', function(e) {
        if(!reactPop.contains(e.target) && e.target !== reactBtn) {
            reactPop.classList.add('invisible');
            reactBtn.setAttribute('aria-expanded', 'false');
        }
    });
}

// Quick Live Poll (zero backend state)
function closeActivePollUI() {
    activePoll = null;
    let card = document.getElementById('poll-overlay');
    if(card) card.classList.add('invisible');
}
function renderPollCard() {
    let card = document.getElementById('poll-overlay');
    if(!card || !activePoll) return;
    let qEl = document.getElementById('poll-card-question');
    let optsEl = document.getElementById('poll-card-options');
    let metaEl = document.getElementById('poll-card-meta');
    let closeBtn = document.getElementById('poll-card-close');
    if(qEl) qEl.textContent = activePoll.question;
    let perms = (serverConnection && serverConnection.permissions) || [];
    let isMod = perms.indexOf('op') >= 0 || perms.indexOf('present') >= 0;
    if(closeBtn)
        closeBtn.classList.toggle('invisible', !isMod);
    let canSeeResults = isMod || activePoll.revealed !== false;
    let revealBtn = document.getElementById('poll-card-reveal');
    if(revealBtn)
        revealBtn.classList.toggle('invisible', !(isMod && activePoll.revealed === false));
    let counts = activePoll.options.map(() => 0);
    let total = 0;
    if(!isMod && Array.isArray(activePoll.revealedCounts) && activePoll.revealedCounts.length === counts.length) {
        for(let i = 0; i < counts.length; i++) {
            counts[i] = activePoll.revealedCounts[i];
            total += counts[i];
        }
    } else {
        for(let uid in activePoll.votes) {
            let v = activePoll.votes[uid];
            if(v >= 0 && v < counts.length) {
                counts[v]++;
                total++;
            }
        }
    }
    if(optsEl) {
        optsEl.replaceChildren();
        activePoll.options.forEach(function(label, idx) {
            let b = document.createElement('button');
            b.type = 'button';
            b.className = 'sr-poll-opt' + (activePoll.myVote === idx ? ' is-voted' : '');
            let sp = document.createElement('span');
            sp.textContent = label;
            let pct = total > 0 ? Math.round((counts[idx] / total) * 100) : 0;
            let stat = document.createElement('span');
            stat.className = 'tabular-nums';
            stat.textContent = canSeeResults
                ? `${SR_I18N.toPersianDigits(counts[idx])} (${SR_I18N.toPersianDigits(pct)}%)`
                : (activePoll.myVote === idx ? 'ثبت شد' : '');
            b.appendChild(sp);
            b.appendChild(stat);
            b.addEventListener('click', function() {
                if(!serverConnection || !serverConnection.socket || !activePoll) return;
                activePoll.myVote = idx;
                if(serverConnection.id) activePoll.votes[serverConnection.id] = idx;
                serverConnection.userMessage('poll-vote', '', { pollId: activePoll.id, optionIndex: idx }, true);
                renderPollCard();
            });
            optsEl.appendChild(b);
        });
    }
    if(metaEl) {
        metaEl.textContent = canSeeResults
            ? `مجموع آرا: ${SR_I18N.toPersianDigits(total)}`
            : 'نتایج پس از افشا توسط ارائه‌دهنده نمایش داده می‌شود.';
    }
    card.classList.remove('invisible');
}
let pollBtn = document.getElementById('poll-btn');
let pollModal = document.getElementById('poll-modal');
if(pollBtn && pollModal) {
    pollBtn.addEventListener('click', function() { pollModal.classList.remove('invisible'); });
    ['poll-modal-close', 'poll-modal-cancel'].forEach(function(id) {
        let el = document.getElementById(id);
        if(el) el.addEventListener('click', function() { pollModal.classList.add('invisible'); });
    });
    let pollForm = document.getElementById('poll-form');
    if(pollForm) {
        pollForm.addEventListener('submit', function(e) {
            e.preventDefault();
            if(!serverConnection || !serverConnection.socket) return;
            let q = getInputElement('poll-question-input').value.trim();
            let opts = ['poll-opt-1', 'poll-opt-2', 'poll-opt-3', 'poll-opt-4']
                .map(id => getInputElement(id).value.trim())
                .filter(Boolean);
            if(!q || opts.length < 2) return;
            let pid = 'p-' + Date.now();
            let hideEl = /** @type {HTMLInputElement|null} */(document.getElementById('poll-hide-results'));
            let hideResults = !!(hideEl && hideEl.checked);
            serverConnection.userMessage('poll', '', { id: pid, question: q, options: opts, hideResults: hideResults });
            pollModal.classList.add('invisible');
            pollForm.reset();
        });
    }
}
let pollRevealBtn = document.getElementById('poll-card-reveal');
if(pollRevealBtn) {
    pollRevealBtn.addEventListener('click', function() {
        if(activePoll && serverConnection && serverConnection.socket) {
            let counts = activePoll.options.map(() => 0);
            for(let uid in activePoll.votes) {
                let v = activePoll.votes[uid];
                if(v >= 0 && v < counts.length) counts[v]++;
            }
            activePoll.revealed = true;
            activePoll.revealedCounts = counts;
            serverConnection.userMessage('poll', '', { action: 'reveal', id: activePoll.id, counts: counts });
            renderPollCard();
        }
    });
}
let pollCloseBtn = document.getElementById('poll-card-close');
if(pollCloseBtn) {
    pollCloseBtn.addEventListener('click', function() {
        if(activePoll && serverConnection && serverConnection.socket)
            serverConnection.userMessage('poll', '', { action: 'close', id: activePoll.id });
        closeActivePollUI();
    });
}

// Optional Client-Side Local Recording (live canvas compositor + dynamic audio mix!)
function attachStreamToLocalRecorder(stream) {
    if(!localRecAudioCtx || !localRecMixedDest || !stream) return;
    if(typeof stream.getAudioTracks !== 'function' || stream.getAudioTracks().length === 0) return;
    if(localRecAudioSources.has(stream)) return;
    try {
        let src = localRecAudioCtx.createMediaStreamSource(stream);
        src.connect(localRecMixedDest);
        localRecAudioSources.add(stream);
    } catch(e) { /* ignore incompatible stream */ }
}
function stopLocalRecording() {
    let btn = document.getElementById('local-rec-btn');
    let lbl = document.getElementById('local-rec-label');
    if(localMediaRecorder && localMediaRecorder.state !== 'inactive') {
        try { localMediaRecorder.stop(); } catch(e) { /* ignore */ }
    } else if(localRecAudioCtx) {
        try { localRecAudioCtx.close(); } catch(e) { /* ignore */ }
        localRecAudioCtx = null;
        localRecMixedDest = null;
        localRecAudioSources = new WeakSet();
        localRecStream = null;
    }
    if(btn) btn.classList.remove('is-active');
    if(lbl) lbl.textContent = 'ضبط محلی';
    setVisibility('local-rec-badge', false);
}
function startLocalRecording() {
    if(typeof window.MediaRecorder !== 'function') {
        displayError('مرورگر شما از ضبط محلی پشتیبانی نمی‌کند.');
        return;
    }
    const AudioCtx = window.AudioContext || window['webkitAudioContext'];
    /** @type {AudioContext|null} */
    let audioCtx = null;
    /** @type {MediaStreamAudioDestinationNode|null} */
    let mixedAudioDest = null;
    let fallbackAudioTrack = null;
    const sourcesSet = new WeakSet();
    const addAudioFrom = function(stream) {
        if(!stream || stream.getAudioTracks().length === 0 || sourcesSet.has(stream)) return;
        if(!AudioCtx) {
            if(!fallbackAudioTrack) fallbackAudioTrack = stream.getAudioTracks()[0];
            sourcesSet.add(stream);
            return;
        }
        if(!audioCtx) {
            audioCtx = new AudioCtx();
            if(audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function')
                audioCtx.resume().catch(function() { /* ignore */ });
            mixedAudioDest = audioCtx.createMediaStreamDestination();
        }
        try {
            let src = audioCtx.createMediaStreamSource(stream);
            src.connect(mixedAudioDest);
            sourcesSet.add(stream);
        } catch(e) { /* ignore */ }
    };
    const inspectMap = function(map) {
        for(let id in map) {
            let st = map[id];
            if(st && st.stream) addAudioFrom(st.stream);
        }
    };
    if(serverConnection) {
        inspectMap(serverConnection.up);
        inspectMap(serverConnection.down);
    }
    // Always initialize audio mixer so late speakers/unmutes are captured live!
    if(AudioCtx && !audioCtx) {
        try {
            audioCtx = new AudioCtx();
            if(audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function')
                audioCtx.resume().catch(function() { /* ignore */ });
            mixedAudioDest = audioCtx.createMediaStreamDestination();
        } catch(e) {
            audioCtx = null;
            mixedAudioDest = null;
        }
    }

    const compW = 1280, compH = 720;
    const canvas = document.createElement('canvas');
    canvas.width = compW;
    canvas.height = compH;
    const ctx = canvas.getContext('2d');
    const drawContain = function(el, x, y, w, h) {
        const vw = el.videoWidth || w;
        const vh = el.videoHeight || h;
        if(!vw || !vh) return;
        const scale = Math.min(w / vw, h / vh);
        const dw = Math.max(1, Math.round(vw * scale));
        const dh = Math.max(1, Math.round(vh * scale));
        const dx = Math.round(x + (w - dw) / 2);
        const dy = Math.round(y + (h - dh) / 2);
        try { ctx.drawImage(el, dx, dy, dw, dh); } catch(e) { /* ignore */ }
    };
    const drawFrame = function() {
        if(!ctx) return;
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(0, 0, compW, compH);
        const stageVids = [];
        const camVids = [];
        document.querySelectorAll('video.media').forEach(function(node) {
            const v = /** @type {HTMLVideoElement} */(node);
            if(v.readyState < 2 || !v.videoWidth || !v.videoHeight) return;
            const srcObj = v.srcObject;
            if(srcObj && 'getAudioTracks' in srcObj) addAudioFrom(/** @type {MediaStream} */(srcObj));
            const lid = v.id && v.id.startsWith('media-') ? v.id.slice(6) : '';
            const sc = serverConnection && lid ? (serverConnection.up[lid] || serverConnection.down[lid]) : null;
            if(sc && (sc.label === 'screenshare' || sc.label === 'video'))
                stageVids.push(v);
            else if(v.closest && v.closest('#stage-area, .sr-stage-videos'))
                stageVids.push(v);
            else
                camVids.push(v);
        });
        if(stageVids.length > 0) {
            drawContain(stageVids[0], 0, 0, compW, compH);
            camVids.slice(0, 4).forEach(function(cv, i) {
                const pw = 240, ph = 135;
                const px = 16;
                const py = compH - ph - 16 - i * (ph + 12);
                ctx.fillStyle = '#0f172a';
                ctx.fillRect(px - 2, py - 2, pw + 4, ph + 4);
                drawContain(cv, px, py, pw, ph);
            });
        } else if(camVids.length === 1) {
            drawContain(camVids[0], 0, 0, compW, compH);
        } else if(camVids.length === 2) {
            drawContain(camVids[0], 0, 0, compW / 2, compH);
            drawContain(camVids[1], compW / 2, 0, compW / 2, compH);
        } else if(camVids.length >= 3) {
            camVids.slice(0, 4).forEach(function(cv, i) {
                const col = i % 2, row = Math.floor(i / 2);
                drawContain(cv, col * (compW / 2), row * (compH / 2), compW / 2, compH / 2);
            });
        } else {
            ctx.fillStyle = '#94a3b8';
            ctx.font = '600 28px Vazirmatn, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText('در حال ضبط صدای جلسه…', compW / 2, compH / 2);
        }
    };
    let tracks = [];
    let sessionCanvasStream = null;
    let hasVideo = false;
    if(ctx && typeof canvas.captureStream === 'function') {
        drawFrame();
        sessionCanvasStream = canvas.captureStream(15);
        sessionCanvasStream.getVideoTracks().forEach(function(t) {
            tracks.push(t);
            hasVideo = true;
        });
    }
    if(mixedAudioDest)
        mixedAudioDest.stream.getAudioTracks().forEach(t => tracks.push(t));
    else if(fallbackAudioTrack)
        tracks.push(fallbackAudioTrack);
    if(tracks.length === 0) {
        displayWarning('مرورگر امکان ساخت استریم ضبط محلی را نداشت.');
        if(audioCtx) audioCtx.close().catch(() => {});
        return;
    }
    let stream = new MediaStream(tracks);
    const hasAudio = !!mixedAudioDest || !!fallbackAudioTrack;
    const candidates = hasVideo
        ? (hasAudio
            ? ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/webm;codecs=vp8,opus']
            : ['video/mp4;codecs=avc1.42E01E', 'video/mp4;codecs=avc1', 'video/webm;codecs=vp8'])
        : ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus'];
    let mimeType = '';
    if(typeof MediaRecorder.isTypeSupported === 'function') {
        for(let i = 0; i < candidates.length; i++) {
            if(MediaRecorder.isTypeSupported(candidates[i])) {
                mimeType = candidates[i];
                break;
            }
        }
    }
    const ext = mimeType.startsWith('video/mp4') || mimeType.startsWith('audio/mp4') ? 'mp4' : 'webm';
    const fallbackMime = ext === 'mp4' ? (hasVideo ? 'video/mp4' : 'audio/mp4') : (hasVideo ? 'video/webm' : 'audio/webm');
    let rec;
    try {
        rec = mimeType ? new MediaRecorder(stream, { mimeType: mimeType }) : new MediaRecorder(stream);
    } catch(err) {
        if(sessionCanvasStream) sessionCanvasStream.getTracks().forEach(t => { try { t.stop(); } catch(e) {} });
        if(audioCtx) audioCtx.close().catch(() => {});
        displayError('شروع ضبط محلی ناموفق بود: ' + SR_I18N.translateError(err));
        return;
    }
    const sessionDrawTimer = sessionCanvasStream ? window.setInterval(drawFrame, 67) : null;
    const sessionName = `fastroom-local-${new Date().toISOString().replace(/[:.]/g, '-')}.${ext}`;
    let sessionChunks = [];
    let sessionOpfsDir = null;
    let sessionOpfsWritable = null;
    let sessionWriteChain = Promise.resolve();
    const sessionAudioCtx = audioCtx;
    const sessionStream = stream;
    let sessionOpfsFailed = false;

    localRecChunks = sessionChunks;
    localRecOpfsDir = null;
    localRecOpfsWritable = null;
    localRecOpfsName = sessionName;
    localRecWriteChain = sessionWriteChain;
    localRecAudioCtx = sessionAudioCtx;
    localRecMixedDest = mixedAudioDest;
    localRecAudioSources = sourcesSet;
    localRecStream = sessionStream;

    // Stream chunks to OPFS when available so multi-hour recordings do not exhaust browser RAM
    const opfsReady = (navigator.storage && typeof navigator.storage.getDirectory === 'function')
        ? navigator.storage.getDirectory().then(async function(dir) {
            const fh = await dir.getFileHandle(sessionName, { create: true });
            if(typeof fh.createWritable !== 'function') {
                sessionOpfsFailed = true;
                displayWarning('مرورگر از ذخیره مستقیم OPFS پشتیبانی نمی‌کند؛ ضبط موقتاً در حافظه رم نگهداری می‌شود.');
                return;
            }
            const wr = await fh.createWritable();
            sessionOpfsDir = dir;
            sessionOpfsWritable = wr;
            if(localMediaRecorder === rec) {
                localRecOpfsDir = dir;
                localRecOpfsWritable = wr;
            }
        }).catch(function() {
            sessionOpfsFailed = true;
            displayWarning('دسترسی به فضای OPFS ممکن نشد؛ ضبط موقتاً در حافظه رم نگهداری می‌شود.');
        })
        : Promise.resolve().then(function() {
            sessionOpfsFailed = true;
            displayWarning('ذخیره مستقیم OPFS در دسترس نیست؛ برای جلسات خیلی طولانی ممکن است مصرف رم بالا برود.');
        });

    rec.ondataavailable = function(ev) {
        if(!ev.data || ev.data.size === 0) return;
        const chunk = ev.data;
        sessionWriteChain = sessionWriteChain.then(async function() {
            await opfsReady;
            if(!sessionOpfsFailed && sessionOpfsWritable) {
                try {
                    await sessionOpfsWritable.write(chunk);
                    return;
                } catch(e) {
                    sessionOpfsFailed = true;
                    try { await sessionOpfsWritable.close(); } catch(err) { /* ignore */ }
                    try {
                        if(sessionOpfsDir) {
                            const fh = await sessionOpfsDir.getFileHandle(sessionName);
                            const existing = await fh.getFile();
                            if(existing.size > 0) sessionChunks.unshift(existing);
                            await sessionOpfsDir.removeEntry(sessionName);
                        }
                    } catch(err) { /* ignore */ }
                    sessionOpfsWritable = null;
                    sessionOpfsDir = null;
                    if(localMediaRecorder === rec) {
                        localRecOpfsWritable = null;
                        localRecOpfsDir = null;
                    }
                    displayWarning('فضای دیسک مرورگر پر شد؛ ادامه ضبط به حافظه رم منتقل شد.');
                }
            }
            sessionChunks.push(chunk);
        });
        if(localMediaRecorder === rec)
            localRecWriteChain = sessionWriteChain;
    };
    rec.onerror = function(ev) {
        displayError('خطا در ضبط محلی: ' + ((ev && ev.error && ev.error.message) || 'خطای ناشناخته'));
        if(localMediaRecorder === rec)
            stopLocalRecording();
    };
    rec.onstop = async function() {
        await sessionWriteChain;
        let blob = null;
        if(!sessionOpfsFailed && sessionOpfsWritable && sessionOpfsDir) {
            try {
                await sessionOpfsWritable.close();
                const fh = await sessionOpfsDir.getFileHandle(sessionName);
                blob = await fh.getFile();
            } catch(e) {
                blob = sessionChunks.length > 0 ? new Blob(sessionChunks, { type: rec.mimeType || fallbackMime }) : null;
            }
            try { await sessionOpfsDir.removeEntry(sessionName); } catch(e) { /* ignore */ }
            sessionOpfsWritable = null;
            sessionOpfsDir = null;
        } else {
            blob = new Blob(sessionChunks, { type: rec.mimeType || fallbackMime });
        }
        sessionChunks = [];
        if(blob && blob.size > 0) {
            if(lastLocalRecBlobUrl) {
                try { URL.revokeObjectURL(lastLocalRecBlobUrl); } catch(e) { /* ignore */ }
            }
            let url = URL.createObjectURL(blob);
            lastLocalRecBlobUrl = url;
            let bar = document.getElementById('local-rec-download-bar');
            let dlLink = /** @type {HTMLAnchorElement|null} */(document.getElementById('local-rec-download-link'));
            let dlText = document.getElementById('local-rec-download-text');
            if(dlLink) {
                dlLink.href = url;
                dlLink.download = sessionName;
            }
            if(dlText) dlText.textContent = `فایل ضبط محلی (${SR_I18N.formatBytesFa(blob.size)}) آماده است:`;
            if(bar) bar.classList.remove('invisible');
            let a = document.createElement('a');
            a.href = url;
            a.download = sessionName;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            displaySuccess(`فایل ضبط محلی در پوشه Downloads ذخیره شد (${sessionName}). اگر دانلود شروع نشد از دکمه پایین صفحه استفاده کنید.`);
        } else {
            displayWarning('فایل ضبط محلی خالی بود؛ مطمئن شوید میکروفون، دوربین یا اشتراک صفحه فعال بوده است.');
        }
        if(sessionDrawTimer !== null)
            clearInterval(sessionDrawTimer);
        if(sessionCanvasStream)
            sessionCanvasStream.getTracks().forEach(t => { try { t.stop(); } catch(e) {} });
        if(sessionAudioCtx) {
            try { sessionAudioCtx.close(); } catch(e) { /* ignore */ }
        }
        if(localMediaRecorder === rec) {
            localRecOpfsWritable = null;
            localRecOpfsDir = null;
            localRecChunks = [];
            localRecAudioCtx = null;
            localRecMixedDest = null;
            localRecAudioSources = new WeakSet();
            localRecStream = null;
            localMediaRecorder = null;
        }
    };
    localMediaRecorder = rec;
    try {
        rec.start(2000);
    } catch(err) {
        if(sessionDrawTimer !== null)
            clearInterval(sessionDrawTimer);
        if(sessionCanvasStream)
            sessionCanvasStream.getTracks().forEach(t => { try { t.stop(); } catch(e) {} });
        localMediaRecorder = null;
        localRecStream = null;
        localRecMixedDest = null;
        localRecAudioSources = new WeakSet();
        if(localRecAudioCtx) {
            try { localRecAudioCtx.close(); } catch(e) { /* ignore */ }
            localRecAudioCtx = null;
        }
        displayError('شروع ضبط محلی ناموفق بود: ' + SR_I18N.translateError(err));
        return;
    }
    let btn = document.getElementById('local-rec-btn');
    let lbl = document.getElementById('local-rec-label');
    if(btn) btn.classList.add('is-active');
    if(lbl) lbl.textContent = 'توقف ضبط محلی';
    setVisibility('local-rec-badge', true);
    displaySuccess('ضبط محلی آغاز شد (نشانگر «ضبط محلی» در بالای صفحه نمایش داده می‌شود).');
}
let localRecDlClose = document.getElementById('local-rec-download-close');
if(localRecDlClose) {
    localRecDlClose.addEventListener('click', function() {
        setVisibility('local-rec-download-bar', false);
        if(lastLocalRecBlobUrl) {
            try { URL.revokeObjectURL(lastLocalRecBlobUrl); } catch(e) { /* ignore */ }
            lastLocalRecBlobUrl = '';
        }
    });
}
let localRecBtn = document.getElementById('local-rec-btn');
if(localRecBtn) {
    localRecBtn.addEventListener('click', function() {
        if(localMediaRecorder && localMediaRecorder.state !== 'inactive')
            stopLocalRecording();
        else
            startLocalRecording();
    });
}

// Green Room 3-level connection quality test
let grPingBtn = document.getElementById('greenroom-ping-btn');
let grPingBadge = document.getElementById('greenroom-ping-badge');
if(grPingBtn && grPingBadge) {
    grPingBtn.addEventListener('click', async function() {
        grPingBadge.className = 'sr-conn-badge tabular-nums';
        grPingBadge.textContent = 'در حال بررسی...';
        grPingBadge.classList.remove('invisible');
        try {
            let samples = [];
            for(let i = 0; i < 3; i++) {
                let t0 = performance.now();
                let resp = await fetch('/public-groups.json', { cache: 'no-store' });
                if(!resp.ok) throw new Error('status ' + resp.status);
                await resp.text();
                samples.push(performance.now() - t0);
            }
            let avg = Math.round(samples.reduce((a, b) => a + b, 0) / samples.length);
            if(avg < 120) {
                grPingBadge.classList.add('is-good');
                grPingBadge.textContent = `عالی (${SR_I18N.toPersianDigits(avg)} ms)`;
            } else if(avg < 300) {
                grPingBadge.classList.add('is-mid');
                grPingBadge.textContent = `متوسط (${SR_I18N.toPersianDigits(avg)} ms)`;
            } else {
                grPingBadge.classList.add('is-bad');
                grPingBadge.textContent = `ضعیف (${SR_I18N.toPersianDigits(avg)} ms)`;
            }
        } catch(e) {
            grPingBadge.classList.add('is-bad');
            grPingBadge.textContent = 'ضعیف / خطا در اتصال';
        }
    });
}

// Active Speaker Limiting toggle
let activeSpeakerBtn = document.getElementById('active-speaker-btn');
if(activeSpeakerBtn) {
    activeSpeakerBtn.addEventListener('click', function() {
        activeSpeakerLimit = !activeSpeakerLimit;
        activeSpeakerBtn.classList.toggle('is-active', activeSpeakerLimit);
        activeSpeakerBtn.setAttribute('aria-pressed', activeSpeakerLimit ? 'true' : 'false');
        activeSpeakerBtn.setAttribute('aria-checked', activeSpeakerLimit ? 'true' : 'false');
        if(serverConnection && serverConnection.socket)
            reconsiderDownRate();
        displaySuccess(activeSpeakerLimit
            ? 'حالت سخنران فعال روشن شد (تمرکز کیفیت روی ۳ سخنران اخیر).'
            : 'حالت سخنران فعال خاموش شد.');
    });
}

// Independent Q&A panel (zero backend bloat)
function renderQAList() {
    const listEl = document.getElementById('qa-list');
    const emptyEl = document.getElementById('qa-empty');
    if(!listEl) return;
    const perms = (serverConnection && serverConnection.permissions) || [];
    const canMod = perms.indexOf('op') >= 0 || perms.indexOf('present') >= 0;
    const sorted = qaItems.slice().sort(function(a, b) {
        if(a.answered !== b.answered) return a.answered ? 1 : -1;
        const va = Object.keys(a.votes).length;
        const vb = Object.keys(b.votes).length;
        if(va !== vb) return vb - va;
        return a.createdAt - b.createdAt;
    });
    listEl.replaceChildren();
    if(emptyEl) emptyEl.classList.toggle('invisible', sorted.length > 0);
    sorted.forEach(function(q) {
        const card = document.createElement('div');
        card.className = 'sr-qa-item' + (q.answered ? ' is-answered' : '');
        const p = document.createElement('p');
        p.className = 'sr-qa-text';
        p.textContent = q.text;
        const meta = document.createElement('div');
        meta.className = 'sr-qa-meta';
        const author = document.createElement('span');
        author.textContent = q.author + (q.answered ? ' • پاسخ داده شد' : '');
        const actions = document.createElement('div');
        actions.className = 'sr-qa-actions';
        const voteBtn = document.createElement('button');
        voteBtn.type = 'button';
        const count = Object.keys(q.votes).length;
        const voted = !!(serverConnection && q.votes[serverConnection.id]);
        voteBtn.className = 'btn btn-sm ' + (voted ? 'btn-primary' : 'btn-ghost');
        voteBtn.textContent = `▲ ${SR_I18N.toPersianDigits(count)}`;
        voteBtn.addEventListener('click', function() {
            if(!serverConnection || !serverConnection.socket) return;
            serverConnection.userMessage('qa-vote', '', { qid: q.id });
        });
        actions.appendChild(voteBtn);
        if(canMod) {
            const ansBtn = document.createElement('button');
            ansBtn.type = 'button';
            ansBtn.className = 'btn btn-sm btn-ghost';
            ansBtn.textContent = q.answered ? 'بازگشایی' : 'پاسخ داده شد';
            ansBtn.addEventListener('click', function() {
                if(!serverConnection || !serverConnection.socket) return;
                serverConnection.userMessage('qa-answer', '', { qid: q.id });
            });
            actions.appendChild(ansBtn);
        }
        meta.appendChild(author);
        meta.appendChild(actions);
        card.appendChild(p);
        card.appendChild(meta);
        listEl.appendChild(card);
    });
}
const qaBtn = document.getElementById('qa-btn');
const slidesUploadBtn = document.getElementById('slides-upload-btn');
const slidesFileInput = /** @type {HTMLInputElement|null} */(document.getElementById('wb-slides-input'));
if(slidesUploadBtn && slidesFileInput) {
    slidesUploadBtn.addEventListener('click', function(e) {
        e.preventDefault();
        // Trigger file input synchronously to preserve user gesture across browsers
        slidesFileInput.click();
    });
}
if(slidesFileInput) {
    slidesFileInput.addEventListener('change', async function() {
        const file = slidesFileInput.files && slidesFileInput.files[0];
        slidesFileInput.value = '';
        if(!file) return;
        const wb = await ensureWhiteboardLoaded();
        if(!wb) return;
        if(typeof wb.isUploadingSlides === 'function' && wb.isUploadingSlides())
            return;
        wb.open(true);
        if(typeof wb.uploadSlideFile === 'function')
            await wb.uploadSlideFile(file);
    });
}
const qaModal = document.getElementById('qa-modal');
if(qaBtn && qaModal) {
    qaBtn.addEventListener('click', function() {
        renderQAList();
        qaModal.classList.remove('invisible');
    });
    const qaClose = document.getElementById('qa-modal-close');
    if(qaClose) qaClose.addEventListener('click', function() { qaModal.classList.add('invisible'); });
    const qaClear = document.getElementById('qa-clear-btn');
    if(qaClear) {
        qaClear.addEventListener('click', function() {
            if(!serverConnection || !serverConnection.socket) return;
            serverConnection.userMessage('qa-clear', '', {});
        });
    }
    const qaForm = document.getElementById('qa-form');
    if(qaForm) {
        qaForm.addEventListener('submit', function(e) {
            e.preventDefault();
            if(!serverConnection || !serverConnection.socket) return;
            let perms = (serverConnection && serverConnection.permissions) || [];
            if(groupData && groupData.qaLocked && perms.indexOf('op') < 0) {
                displayWarning('بخش پرسش و پاسخ توسط اپراتور بسته شده است.');
                return;
            }
            const input = getInputElement('qa-input');
            const text = input.value.trim();
            if(!text) return;
            serverConnection.userMessage('qa', '', { id: 'q-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6), text: text });
            input.value = '';
        });
    }
}

// Lazy-load whiteboard.js only when first opened or when a presenter broadcasts wbvec
function initWhiteboardInstance() {
    const wb = window['SkyroomWhiteboard'];
    if(!wb) return null;
    if(wb._fastroomInited) return wb;
    wb._fastroomInited = true;
    wb.init({
        onError: function(err) {
            displayError(SR_I18N.translateError(err));
        },
        onVectorEvent: function(evt) {
            if(serverConnection && serverConnection.socket)
                serverConnection.userMessage('wbvec', '', evt, true);
        },
        ensureSlidesSession: ensureSlidesSession,
        onDeleteDeck: async function(groupKey, deckId) {
            if(!serverConnection || !serverConnection.slidesToken || !group || !groupKey || !deckId)
                return;
            const url = `/slides/${encodeURIComponent(groupKey)}/${encodeURIComponent(deckId)}?group=${encodeURIComponent(group)}`;
            const resp = await fetch(url, {
                method: 'DELETE',
                headers: { 'X-Slides-Token': serverConnection.slidesToken },
            });
            if(!resp.ok) {
                let data = null;
                try { data = await resp.json(); } catch(e) { /* ignore */ }
                throw new Error((data && data.error) || 'حذف فایل اسلاید ناموفق بود.');
            }
            displaySuccess('فایل اسلایدها از سرور حذف شد.');
        },
        onUploadSlides: async function(file, setStatus) {
            if(!serverConnection || !serverConnection.slidesToken || !group) {
                throw new Error('دسترسی بارگذاری اسلاید در این اتاق فعال نیست.');
            }
            await ensureSlidesSession();
            const report = typeof setStatus === 'function' ? setStatus : function() {};
            const groupPath = group.split('/').map(encodeURIComponent).join('/');
            const lower = (file.name || '').toLowerCase();

            // Compute SHA-256 hash when Web Crypto is available to skip duplicate conversions/uploads
            let sha256Hex = '';
            try {
                if(window.crypto && window.crypto.subtle && typeof file.arrayBuffer === 'function') {
                    const buf = await file.arrayBuffer();
                    const digest = await window.crypto.subtle.digest('SHA-256', buf);
                    sha256Hex = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
                }
            } catch(e) { /* ignore hashing failure */ }

            if(sha256Hex) {
                try {
                    const cr = await fetch(`/slides-images/${groupPath}?sha256=${sha256Hex}`, {
                        headers: { 'X-Slides-Token': serverConnection.slidesToken },
                    });
                    if(cr.ok) {
                        const cd = await cr.json();
                        if(cd && cd.cached && Array.isArray(cd.slides) && cd.slides.length > 0) {
                            displaySuccess(`تعداد ${SR_I18N.toPersianDigits(cd.count || cd.slides.length)} اسلاید از کش آماده شد.`);
                            return cd;
                        }
                    }
                } catch(e) { /* proceed normally */ }
            }

            // Client-side PDF rendering via locally bundled pdf.js (zero server CPU/RAM load)
            if(lower.endsWith('.pdf')) {
                try {
                    const rendered = await renderPDFClientSide(file, report);
                    if(rendered && rendered.length > 0) {
                        report('در حال ارسال اسلایدها...');
                        const imgForm = new FormData();
                        if(sha256Hex) imgForm.append('sha256', sha256Hex);
                        imgForm.append('name', file.name || 'slides.pdf');
                        rendered.forEach(function(item, i) {
                            imgForm.append('page', item.blob, `slide-${String(i + 1).padStart(3, '0')}.${item.ext}`);
                        });
                        const ir = await fetch('/slides-images/' + groupPath, {
                            method: 'POST',
                            headers: { 'X-Slides-Token': serverConnection.slidesToken },
                            body: imgForm,
                        });
                        let idata = null;
                        try { idata = await ir.json(); } catch(e) { /* ignore */ }
                        if(ir.ok && idata && idata.ok && Array.isArray(idata.slides)) {
                            displaySuccess(`تعداد ${SR_I18N.toPersianDigits(idata.count || idata.slides.length)} اسلاید با موفقیت آماده شد.`);
                            return idata;
                        }
                    }
                } catch(pdfErr) {
                    console.warn('Client PDF render failed, falling back to server:', pdfErr);
                    report('تبدیل در مرورگر ناموفق بود؛ ارسال به سرور...');
                }
            }

            // Server upload: synchronous fallback for PDF, asynchronous jobId+polling for PowerPoint
            const form = new FormData();
            form.append('file', file);
            const url = '/slides/' + groupPath;
            const resp = await fetch(url, {
                method: 'POST',
                headers: { 'X-Slides-Token': serverConnection.slidesToken },
                body: form,
            });
            let data = null;
            try { data = await resp.json(); } catch(e) { /* ignore */ }
            if(!resp.ok || !data || !data.ok) {
                throw new Error((data && data.error) || 'بارگذاری یا تبدیل فایل ناموفق بود.');
            }
            if(data.async && data.jobId) {
                data = await pollSlideJob(data.jobId, report);
            }
            displaySuccess(`تعداد ${SR_I18N.toPersianDigits(data.count || data.slides.length)} اسلاید با موفقیت آماده شد.`);
            return data;
        },
        onStartShare: async function(stream) {
            let c = newUpStream();
            c.label = 'screenshare';
            c.userdata.isWhiteboard = true;
            whiteboardStreamId = c.id;
            await setUpStream(c, stream);
            let origClose = c.onclose;
            c.onclose = async function(replace) {
                if(!replace && whiteboardStreamId === c.id) {
                    whiteboardStreamId = null;
                    wb.stopShare(true);
                }
                if(origClose)
                    await origClose.call(c, replace);
            };
            await setMedia(c, false);
            setButtonsVisibility();
        },
        onStopShare: function() {
            if(whiteboardStreamId && serverConnection && serverConnection.up[whiteboardStreamId]) {
                let c = serverConnection.up[whiteboardStreamId];
                whiteboardStreamId = null;
                c.close();
            } else {
                whiteboardStreamId = null;
            }
            setButtonsVisibility();
        },
    });
    if(pendingWbVecEvents.length > 0 && typeof wb.applyRemoteEvent === 'function') {
        const queued = pendingWbVecEvents.splice(0, pendingWbVecEvents.length);
        queued.forEach(function(evt) { wb.applyRemoteEvent(evt); });
    }
    return wb;
}
function scheduleRenderQA() {
    if(qaRenderScheduled) return;
    qaRenderScheduled = true;
    requestAnimationFrame(function() {
        qaRenderScheduled = false;
        renderQAList();
    });
}
function scheduleRenderPoll() {
    if(pollRenderScheduled) return;
    pollRenderScheduled = true;
    requestAnimationFrame(function() {
        pollRenderScheduled = false;
        renderPollCard();
    });
}
let pdfJsLoadPromise = null;
function ensurePdfJsLoaded() {
    if(window['pdfjsLib'])
        return Promise.resolve(window['pdfjsLib']);
    if(pdfJsLoadPromise)
        return pdfJsLoadPromise;
    pdfJsLoadPromise = new Promise(function(resolve, reject) {
        const sc = document.createElement('script');
        sc.src = '/third-party/pdfjs/pdf.min.js';
        sc.async = true;
        sc.onload = function() {
            const lib = window['pdfjsLib'];
            if(!lib) {
                pdfJsLoadPromise = null;
                reject(new Error('pdf.js unavailable'));
                return;
            }
            if(lib.GlobalWorkerOptions)
                lib.GlobalWorkerOptions.workerSrc = '/third-party/pdfjs/pdf.worker.min.js';
            resolve(lib);
        };
        sc.onerror = function() {
            pdfJsLoadPromise = null;
            reject(new Error('بارگذاری pdf.js ناموفق بود.'));
        };
        document.head.appendChild(sc);
    });
    return pdfJsLoadPromise;
}

function canvasToSlideBlob(cvs) {
    return new Promise(function(resolve) {
        if(cvs.toBlob) {
            cvs.toBlob(function(blob) {
                if(blob && blob.size > 0) {
                    resolve({ blob: blob, ext: blob.type === 'image/webp' ? 'webp' : 'jpg' });
                } else {
                    cvs.toBlob(function(jb) {
                        resolve(jb ? { blob: jb, ext: 'jpg' } : null);
                    }, 'image/jpeg', 0.85);
                }
            }, 'image/webp', 0.82);
        } else {
            resolve(null);
        }
    });
}

async function renderPDFClientSide(file, report) {
    report('در حال بارگذاری نمایشگر PDF...');
    const lib = await ensurePdfJsLoaded();
    const buf = await file.arrayBuffer();
    const task = lib.getDocument({ data: new Uint8Array(buf), isEvalSupported: false });
    const pdf = await task.promise;
    const total = Math.min(pdf.numPages || 0, 60);
    if(total === 0)
        throw new Error('فایل PDF صفحه‌ای ندارد.');
    const pages = [];
    const cvs = document.createElement('canvas');
    const cctx = cvs.getContext('2d');
    if(!cctx) throw new Error('ساخت بوم رندر PDF ممکن نشد.');
    for(let p = 1; p <= total; p++) {
        report(`رندر صفحه ${SR_I18N.toPersianDigits(p)} از ${SR_I18N.toPersianDigits(total)}...`);
        const page = await pdf.getPage(p);
        const baseVp = page.getViewport({ scale: 1 });
        const scale = Math.min(2, 1280 / Math.max(1, baseVp.width));
        const vp = page.getViewport({ scale: scale });
        cvs.width = Math.max(1, Math.round(vp.width));
        cvs.height = Math.max(1, Math.round(vp.height));
        cctx.fillStyle = '#ffffff';
        cctx.fillRect(0, 0, cvs.width, cvs.height);
        await page.render({ canvasContext: cctx, viewport: vp }).promise;
        const item = await canvasToSlideBlob(cvs);
        if(!item) throw new Error('تبدیل صفحه PDF به تصویر ناموفق بود.');
        pages.push(item);
        if(typeof page.cleanup === 'function') page.cleanup();
    }
    if(typeof pdf.destroy === 'function')
        await pdf.destroy();
    return pages;
}

async function pollSlideJob(jobId, report) {
    const maxAttempts = 90;
    for(let i = 0; i < maxAttempts; i++) {
        await new Promise(function(r) { setTimeout(r, 1500); });
        const resp = await fetch(`/slides/job/${encodeURIComponent(jobId)}`, {
            headers: { 'X-Slides-Token': serverConnection.slidesToken },
        });
        let data = null;
        try { data = await resp.json(); } catch(e) { /* ignore */ }
        if(!resp.ok || !data || !data.ok)
            throw new Error((data && data.error) || 'دریافت وضعیت تبدیل اسلاید ناموفق بود.');
        if(data.stage)
            report(data.stage);
        if(data.status === 'done' && Array.isArray(data.slides) && data.slides.length > 0)
            return data;
        if(data.status === 'error')
            throw new Error(data.error || 'تبدیل فایل PowerPoint ناموفق بود.');
    }
    throw new Error('زمان تبدیل فایل PowerPoint به پایان رسید.');
}

function ensureWhiteboardLoaded() {
    if(window['SkyroomWhiteboard'])
        return Promise.resolve(initWhiteboardInstance());
    if(whiteboardLoadingPromise)
        return whiteboardLoadingPromise;
    whiteboardLoadingPromise = new Promise(function(resolve) {
        const sc = document.createElement('script');
        sc.src = '/whiteboard.js';
        sc.async = true;
        sc.onload = function() { resolve(initWhiteboardInstance()); };
        sc.onerror = function() {
            whiteboardLoadingPromise = null;
            displayError('بارگذاری ماژول تخته سفید ناموفق بود.');
            resolve(null);
        };
        document.head.appendChild(sc);
    });
    return whiteboardLoadingPromise;
}

// Initialize delegated incremental user list handlers
initUsersListDelegation();

async function serverConnect() {
    manualDisconnect = false;
    fatalJoinError = false;
    if(serverConnection && serverConnection.socket)
        serverConnection.close();
    serverConnection = new ServerConnection();
    serverConnection.onconnected = gotConnected;
    serverConnection.onerror = function(e) {
        console.error(e);
        displayError(e);
    };
    serverConnection.onpeerconnection = onPeerConnection;
    serverConnection.onclose = gotClose;
    serverConnection.ondownstream = gotDownStream;
    serverConnection.onuser = gotUser;
    serverConnection.onjoined = gotJoined;
    serverConnection.onchat = addToChatbox;
    serverConnection.onusermessage = gotUserMessage;
    serverConnection.onfiletransfer = gotFileTransfer;

    let url = groupStatus.endpoint;
    if(!url) {
        console.warn("no endpoint in status");
        url = `ws${location.protocol === 'https:' ? 's' : ''}://${location.host}/ws`;
    }

    try {
        await serverConnection.connect(url);
    } catch(e) {
        console.error(e);
        setLoginBusy(false);
        displayError('اتصال به سرور برقرار نشد.');
    }
}

async function start() {
    try {
        let r = await fetch(".status")
        if(!r.ok)
            throw new Error(`${r.status} ${r.statusText}`);
        groupStatus = await r.json()
    } catch(e) {
        console.error(e);
        displayWarning('امکان دریافت وضعیت اتاق وجود ندارد.');
        groupStatus = {};
    }

    if(groupStatus.name) {
        group = groupStatus.name;
    } else {
        console.warn("no group name in status");
        group = decodeURIComponent(
            location.pathname.replace(/^\/[a-z]*\//, '').replace(/\/$/, ''),
        );
    }

    let parms = new URLSearchParams(window.location.search);
    if(window.location.search)
        window.history.replaceState(null, '', window.location.pathname);
    setTitle(groupStatus.displayName || capitalise(group));
    if(groupStatus.description) {
        let descEl = document.getElementById('login-room-desc');
        if(descEl) {
            descEl.textContent = groupStatus.description;
            descEl.classList.remove('invisible');
        }
    }
    setVisibility('guest-password-wrap', !!groupStatus.guestPasswordRequired);

    addFilters();
    await setMediaChoices(false);
    // Disable simulcast on Firefox by default unless the user explicitly persisted a choice
    if(isFirefox() && !getSettings().hasOwnProperty('simulcast'))
        updateSettings({simulcast: 'off'});
    reflectSettings();

    if(parms.has('token')) {
        token = parms.get('token');
        saveSessionToken(group, token);
    } else {
        // Restore room-scoped invite token from sessionStorage on refresh so role is preserved.
        token = loadSessionToken(group);
    }

    if(token) {
        await serverConnect();
    } else if(groupStatus.authPortal) {
        window.location.href = groupStatus.authPortal;
    } else {
        setVisibility('login-container', true);
        let guestInput = document.getElementById('guest-name');
        if(guestInput)
            guestInput.focus();
    }
    setViewportHeight();
}

start();
