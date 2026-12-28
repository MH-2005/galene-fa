// Lightweight client-side HTML5 Canvas Whiteboard (vector command engine).
// Stores compact vector strokes/text instead of raw ImageData snapshots (~KB instead of ~900 MB).
// Publishes via canvas.captureStream(15) as a native Galene video track (zero backend load).
// CSP-safe: PNG export uses canvas.toBlob() + blob: URL, inline text input uses CSSOM positioning.

'use strict';

(function() {
    const CANVAS_W = 1280;
    const CANVAS_H = 720;
    const BG_WHITE = '#ffffff';
    const BG_BOARD = '#18362a';
    const MAX_HISTORY = 100;

    /** @type {HTMLCanvasElement|null} */
    let canvas = null;
    /** @type {CanvasRenderingContext2D|null} */
    let ctx = null;
    /** @type {MediaStream|null} */
    let captureStream = null;
    /** @type {number|null} */
    let keepaliveTimer = null;
    /** @type {HTMLInputElement|null} */
    let activeTextInput = null;

    let tool = 'pen';
    let drawing = false;
    /** @type {any} */
    let activeStroke = null;
    let currentColor = '#1e293b';
    let currentSize = 4;
    let isSharing = false;
    let keepaliveTick = 0;

    /** @type {Array<{ bg: string, commands: Array<any>, redo: Array<any> }>} */
    let slides = [];
    let slideIndex = 0;

    /** @type {{ onStartShare?: (stream: MediaStream) => Promise<void>, onStopShare?: () => void, onClose?: () => void, onError?: (err: unknown) => void }} */
    let callbacks = {};

    function i18n() {
        return /** @type {any} */(window['SkyroomI18n']);
    }

    function reportError(err) {
        if (callbacks.onError)
            callbacks.onError(err);
        else
            console.error(err);
    }

    function newSlide(bg) {
        return {
            bg: bg || BG_WHITE,
            commands: [],
            redo: [],
        };
    }

    function fillBackground(bg) {
        if (!ctx)
            return;
        ctx.save();
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
        ctx.restore();
    }

    function drawCommand(cmd) {
        if (!ctx || !cmd)
            return;
        if (cmd.type === 'clear') {
            fillBackground(cmd.bg || BG_WHITE);
            return;
        }
        if (cmd.type === 'text') {
            ctx.save();
            ctx.fillStyle = cmd.color;
            ctx.font = '600 ' + cmd.fontSize + 'px Vazirmatn, Tahoma, sans-serif';
            ctx.textBaseline = 'top';
            ctx.direction = 'rtl';
            const lines = String(cmd.text || '').split('\n');
            for (let i = 0; i < lines.length; i++) {
                ctx.fillText(lines[i], cmd.x, cmd.y + i * cmd.fontSize * 1.35);
            }
            ctx.restore();
            return;
        }
        if (cmd.type === 'stroke' && cmd.points && cmd.points.length > 0) {
            ctx.save();
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            if (cmd.tool === 'eraser') {
                ctx.strokeStyle = cmd.bg || BG_WHITE;
                ctx.lineWidth = Math.max(12, cmd.size * 4);
                ctx.globalAlpha = 1;
            } else if (cmd.tool === 'highlighter') {
                ctx.strokeStyle = cmd.color;
                ctx.lineWidth = Math.max(16, cmd.size * 4);
                ctx.globalAlpha = 0.28;
            } else {
                ctx.strokeStyle = cmd.color;
                ctx.lineWidth = cmd.size;
                ctx.globalAlpha = 1;
            }
            ctx.beginPath();
            ctx.moveTo(cmd.points[0][0], cmd.points[0][1]);
            if (cmd.points.length === 1) {
                ctx.lineTo(cmd.points[0][0] + 0.1, cmd.points[0][1] + 0.1);
            } else {
                for (let i = 1; i < cmd.points.length; i++) {
                    ctx.lineTo(cmd.points[i][0], cmd.points[i][1]);
                }
            }
            // Single stroke() call keeps translucent highlighter smooth with zero overlapping dots
            ctx.stroke();
            ctx.restore();
        }
    }

    function renderCurrentSlide(pendingStroke) {
        const slide = slides[slideIndex];
        if (!slide || !ctx)
            return;
        fillBackground(slide.bg);
        for (let i = 0; i < slide.commands.length; i++) {
            drawCommand(slide.commands[i]);
        }
        if (pendingStroke) {
            drawCommand(pendingStroke);
        }
    }

    function pushCommand(cmd) {
        const slide = slides[slideIndex];
        if (!slide)
            return;
        slide.commands.push(cmd);
        if (slide.commands.length > MAX_HISTORY) {
            slide.commands.shift();
        }
        slide.redo = [];
        syncToolbar();
    }

    function syncToolbar() {
        const slide = slides[slideIndex];
        const ind = document.getElementById('wb-slide-indicator');
        if (ind) {
            const fn = i18n() ? i18n().toPersianDigits : String;
            ind.textContent = fn(slideIndex + 1) + ' / ' + fn(slides.length);
        }
        const undoBtn = /** @type {HTMLButtonElement|null} */(document.getElementById('wb-undo'));
        const redoBtn = /** @type {HTMLButtonElement|null} */(document.getElementById('wb-redo'));
        if (undoBtn)
            undoBtn.disabled = !(slide && slide.commands.length > 0);
        if (redoBtn)
            redoBtn.disabled = !(slide && slide.redo.length > 0);
        const prevBtn = /** @type {HTMLButtonElement|null} */(document.getElementById('wb-prev-slide'));
        const nextBtn = /** @type {HTMLButtonElement|null} */(document.getElementById('wb-next-slide'));
        if (prevBtn)
            prevBtn.disabled = slideIndex <= 0;
        if (nextBtn)
            nextBtn.disabled = slideIndex >= slides.length - 1;
        const bgBtn = document.getElementById('wb-bg-toggle');
        if (bgBtn && slide)
            bgBtn.textContent = slide.bg === BG_BOARD ? 'تخته سیاه' : 'تخته سفید';
        const shareBtn = document.getElementById('wb-share-btn');
        if (shareBtn) {
            shareBtn.textContent = isSharing ? 'توقف اشتراک تخته' : 'شروع اشتراک تخته';
            shareBtn.classList.toggle('btn-danger', isSharing);
            shareBtn.classList.toggle('btn-primary', !isSharing);
        }
    }

    function getCanvasCoords(e) {
        if (!canvas)
            return { x: 0, y: 0 };
        const rect = canvas.getBoundingClientRect();
        const scaleX = CANVAS_W / (rect.width || CANVAS_W);
        const scaleY = CANVAS_H / (rect.height || CANVAS_H);
        return {
            x: Math.max(0, Math.min(CANVAS_W, (e.clientX - rect.left) * scaleX)),
            y: Math.max(0, Math.min(CANVAS_H, (e.clientY - rect.top) * scaleY)),
        };
    }

    function removeInlineTextInput() {
        if (activeTextInput && activeTextInput.parentElement) {
            activeTextInput.parentElement.removeChild(activeTextInput);
        }
        activeTextInput = null;
    }

    function openInlineTextInput(clientX, clientY, canvasX, canvasY) {
        if (!canvas || !ctx)
            return;
        removeInlineTextInput();
        const wrap = canvas.parentElement;
        if (!wrap)
            return;
        const wrapRect = wrap.getBoundingClientRect();
        const fontSize = Math.max(20, currentSize * 6);
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'sr-wb-inline-input';
        input.placeholder = 'متن را بنویسید و Enter بزنید...';
        const relLeft = Math.max(8, Math.min(wrapRect.width - 180, clientX - wrapRect.left));
        const relTop = Math.max(8, Math.min(wrapRect.height - 44, clientY - wrapRect.top));
        input.style.left = relLeft + 'px';
        input.style.top = relTop + 'px';

        let finished = false;
        const commit = function() {
            if (finished)
                return;
            finished = true;
            const value = input.value;
            removeInlineTextInput();
            if (value && value.trim()) {
                const cmd = {
                    type: 'text',
                    color: currentColor,
                    fontSize: fontSize,
                    x: canvasX,
                    y: canvasY,
                    text: value.trim(),
                };
                pushCommand(cmd);
                renderCurrentSlide(null);
            }
        };
        const cancel = function() {
            if (finished)
                return;
            finished = true;
            removeInlineTextInput();
        };

        input.addEventListener('keydown', function(ev) {
            if (ev.key === 'Enter') {
                ev.preventDefault();
                commit();
            } else if (ev.key === 'Escape') {
                ev.preventDefault();
                cancel();
            }
        });
        input.addEventListener('blur', commit);
        wrap.appendChild(input);
        activeTextInput = input;
        input.focus();
    }

    function onPointerDown(e) {
        if (!canvas || !ctx)
            return;
        const pt = getCanvasCoords(e);
        if (tool === 'text') {
            e.preventDefault();
            openInlineTextInput(e.clientX, e.clientY, pt.x, pt.y);
            return;
        }
        removeInlineTextInput();
        e.preventDefault();
        drawing = true;
        const slide = slides[slideIndex];
        activeStroke = {
            type: 'stroke',
            tool: tool,
            color: currentColor,
            size: currentSize,
            bg: slide ? slide.bg : BG_WHITE,
            points: [[Math.round(pt.x * 10) / 10, Math.round(pt.y * 10) / 10]],
        };
        try {
            canvas.setPointerCapture(e.pointerId);
        } catch (err) {
            // ignore
        }
        renderCurrentSlide(activeStroke);
    }

    function onPointerMove(e) {
        if (!drawing || !activeStroke)
            return;
        e.preventDefault();
        const pt = getCanvasCoords(e);
        const rx = Math.round(pt.x * 10) / 10;
        const ry = Math.round(pt.y * 10) / 10;
        const pts = activeStroke.points;
        const last = pts[pts.length - 1];
        if (last && Math.hypot(rx - last[0], ry - last[1]) < 1.2)
            return;
        pts.push([rx, ry]);
        renderCurrentSlide(activeStroke);
    }

    function onPointerUp() {
        if (!drawing || !activeStroke)
            return;
        drawing = false;
        const finished = activeStroke;
        activeStroke = null;
        pushCommand(finished);
        renderCurrentSlide(null);
    }

    function loadSlide(idx) {
        if (idx < 0 || idx >= slides.length)
            return;
        removeInlineTextInput();
        slideIndex = idx;
        renderCurrentSlide(null);
        syncToolbar();
    }

    function addSlide() {
        removeInlineTextInput();
        const bg = slides[slideIndex] ? slides[slideIndex].bg : BG_WHITE;
        slides.push(newSlide(bg));
        slideIndex = slides.length - 1;
        renderCurrentSlide(null);
        syncToolbar();
    }

    function clearCurrentSlide() {
        removeInlineTextInput();
        const slide = slides[slideIndex];
        if (!slide)
            return;
        pushCommand({ type: 'clear', bg: slide.bg });
        renderCurrentSlide(null);
    }

    function toggleBackground() {
        removeInlineTextInput();
        const slide = slides[slideIndex];
        if (!slide)
            return;
        slide.bg = slide.bg === BG_BOARD ? BG_WHITE : BG_BOARD;
        const colorEl = /** @type {HTMLInputElement|null} */(document.getElementById('wb-color'));
        if (slide.bg === BG_BOARD && currentColor === '#1e293b') {
            currentColor = '#f8fafc';
            if (colorEl) colorEl.value = currentColor;
        } else if (slide.bg === BG_WHITE && currentColor === '#f8fafc') {
            currentColor = '#1e293b';
            if (colorEl) colorEl.value = currentColor;
        }
        renderCurrentSlide(null);
        syncToolbar();
    }

    function downloadPNG() {
        if (!canvas || !canvas.toBlob)
            return;
        canvas.toBlob(function(blob) {
            if (!blob)
                return;
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'whiteboard-slide-' + (slideIndex + 1) + '.png';
            a.click();
            setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
        }, 'image/png');
    }

    function startKeepalive() {
        stopKeepalive();
        // Gently nudge static canvas so late joiners receive current slide immediately
        keepaliveTimer = window.setInterval(function() {
            if (!isSharing || !ctx || !captureStream)
                return;
            const tracks = captureStream.getVideoTracks();
            if (tracks.length > 0 && typeof tracks[0]['requestFrame'] === 'function') {
                tracks[0]['requestFrame']();
                return;
            }
            keepaliveTick = (keepaliveTick + 1) % 2;
            const slide = slides[slideIndex];
            ctx.save();
            ctx.fillStyle = slide ? slide.bg : BG_WHITE;
            ctx.globalAlpha = keepaliveTick === 0 ? 1 : 0.999;
            ctx.fillRect(0, 0, 1, 1);
            ctx.restore();
        }, 1000);
    }

    function stopKeepalive() {
        if (keepaliveTimer !== null) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = null;
        }
    }

    async function startShare() {
        if (!canvas || isSharing)
            return;
        if (typeof canvas.captureStream !== 'function') {
            throw new Error('مرورگر شما از اشتراک تخته سفید پشتیبانی نمی‌کند.');
        }
        captureStream = canvas.captureStream(15);
        isSharing = true;
        startKeepalive();
        syncToolbar();
        if (callbacks.onStartShare) {
            try {
                await callbacks.onStartShare(captureStream);
            } catch (err) {
                stopShare(true);
                throw err;
            }
        }
    }

    function stopShare(silent) {
        if (!isSharing && !captureStream)
            return;
        isSharing = false;
        stopKeepalive();
        if (captureStream) {
            captureStream.getTracks().forEach(function(t) {
                try { t.stop(); } catch (e) { /* ignore */ }
            });
            captureStream = null;
        }
        syncToolbar();
        if (!silent && callbacks.onStopShare)
            callbacks.onStopShare();
    }

    function open() {
        const panel = document.getElementById('whiteboard-panel');
        if (panel)
            panel.classList.remove('invisible');
        const btn = document.getElementById('whiteboardbutton');
        if (btn)
            btn.classList.add('is-active');
        syncToolbar();
    }

    function close() {
        removeInlineTextInput();
        const panel = document.getElementById('whiteboard-panel');
        if (panel)
            panel.classList.add('invisible');
        const btn = document.getElementById('whiteboardbutton');
        if (btn)
            btn.classList.remove('is-active');
        if (callbacks.onClose)
            callbacks.onClose();
    }

    function isOpen() {
        const panel = document.getElementById('whiteboard-panel');
        return !!panel && !panel.classList.contains('invisible');
    }

    function setTool(nextTool) {
        removeInlineTextInput();
        tool = nextTool;
        document.querySelectorAll('[data-wb-tool]').forEach(function(el) {
            el.classList.toggle('is-active', el.getAttribute('data-wb-tool') === nextTool);
        });
    }

    function init(opts) {
        callbacks = opts || {};
        canvas = /** @type {HTMLCanvasElement|null} */(document.getElementById('whiteboard-canvas'));
        if (!canvas)
            return;
        ctx = canvas.getContext('2d');
        if (!ctx)
            return;

        if (slides.length === 0) {
            slides.push(newSlide(BG_WHITE));
            slideIndex = 0;
            renderCurrentSlide(null);
        }

        canvas.addEventListener('pointerdown', onPointerDown);
        canvas.addEventListener('pointermove', onPointerMove);
        canvas.addEventListener('pointerup', onPointerUp);
        canvas.addEventListener('pointercancel', onPointerUp);

        document.querySelectorAll('[data-wb-tool]').forEach(function(btn) {
            btn.addEventListener('click', function() {
                const t = btn.getAttribute('data-wb-tool');
                if (t) setTool(t);
            });
        });

        const colorInput = /** @type {HTMLInputElement|null} */(document.getElementById('wb-color'));
        if (colorInput) {
            currentColor = colorInput.value || currentColor;
            colorInput.addEventListener('input', function() {
                currentColor = colorInput.value;
            });
        }
        const sizeSelect = /** @type {HTMLSelectElement|null} */(document.getElementById('wb-size'));
        if (sizeSelect) {
            currentSize = parseInt(sizeSelect.value, 10) || 4;
            sizeSelect.addEventListener('change', function() {
                currentSize = parseInt(sizeSelect.value, 10) || 4;
            });
        }

        const bind = function(id, fn) {
            const el = document.getElementById(id);
            if (el) el.addEventListener('click', fn);
        };
        bind('wb-undo', function() {
            const s = slides[slideIndex];
            if (!s || s.commands.length === 0) return;
            s.redo.push(s.commands.pop());
            renderCurrentSlide(null);
            syncToolbar();
        });
        bind('wb-redo', function() {
            const s = slides[slideIndex];
            if (!s || s.redo.length === 0) return;
            s.commands.push(s.redo.pop());
            renderCurrentSlide(null);
            syncToolbar();
        });
        bind('wb-clear', clearCurrentSlide);
        bind('wb-bg-toggle', toggleBackground);
        bind('wb-prev-slide', function() { loadSlide(slideIndex - 1); });
        bind('wb-next-slide', function() { loadSlide(slideIndex + 1); });
        bind('wb-add-slide', addSlide);
        bind('wb-download', downloadPNG);
        bind('wb-share-btn', function() {
            if (isSharing)
                stopShare(false);
            else
                startShare().catch(reportError);
        });
        bind('wb-close-btn', function() {
            if (isSharing)
                stopShare(false);
            close();
        });

        syncToolbar();
    }

    window['SkyroomWhiteboard'] = {
        init: init,
        open: open,
        close: close,
        isOpen: isOpen,
        isSharing: function() { return isSharing; },
        startShare: startShare,
        stopShare: stopShare,
    };
})();
