(function () {
    'use strict';

    const pageWin = window;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const cfg = (typeof window !== "undefined" && window.RW_CONFIG) ? window.RW_CONFIG : {};

    function GM_getValue(k, def) {
        try {
            const v = localStorage.getItem("rw_" + k);
            if (v === null) return def;
            return JSON.parse(v);
        } catch (_) {
            return def;
        }
    }

    function GM_setValue(k, val) {
        try {
            localStorage.setItem("rw_" + k, JSON.stringify(val));
        } catch (_) {}
    }

    function reportWorkerStatus(st, msg = "") {
        try {
            chrome.runtime.sendMessage({
                type: "WORKER_STATUS",
                payload: { state: st, msg: String(msg || ""), done: doneCount, ts: Date.now() }
            }, () => { void chrome.runtime.lastError; });
        } catch (_) {}
    }

    if (location.hostname.includes("accounts.google.com")) {
        let doneCount = 0;
        reportWorkerStatus("logged_out", "Google login page opened");
        setInterval(() => reportWorkerStatus("logged_out", "Google login required"), 5000);
        return;
    }

    let renderUrl = String(cfg.renderUrl || GM_getValue("rw_render_url", "") || "").replace(/\/+$/, "");
    let extToken = String(cfg.extToken || GM_getValue("rw_ext_token", "1573") || "");
    let imgTimeoutSec = Math.max(15, Math.min(120, Number(cfg.imgTimeoutSec || GM_getValue("rw_img_timeout_sec", 25) || 25)));
    let isListening = cfg.autoStart ? true : Boolean(GM_getValue("rw_listening", false));
    let doneCount = Number(GM_getValue("rw_done_count", 0) || 0);
    let busy = false;
    let isWorkingTask = false;
    let turnsInChat = 0;
    let consecutiveSoftErrs = 0;
    let pausedByLimitMsg = "";
    let noInputSince = 0;

    const WAKE_IDLE_GRACE_MS = 45000;
    let wakeGraceUntil = Number(GM_getValue("rw_wake_until", 0) || 0);
    const refBlobCache = new Map();

    // ================= Screen Wake Lock =================
    let wakeLockSentinel = null;
    let wakeLockPending = false;
    let wakeIdleLogged = false;

    function extendWakeGrace(ms = WAKE_IDLE_GRACE_MS) {
        wakeGraceUntil = Date.now() + ms;
        wakeIdleLogged = false;
        GM_setValue("rw_wake_until", wakeGraceUntil);
    }

    function clearWakeGrace() {
        wakeGraceUntil = 0;
        GM_setValue("rw_wake_until", 0);
    }

    function shouldKeepScreenAwake() {
        if (!isListening || pausedByLimitMsg) return false;
        return isWorkingTask || Date.now() < wakeGraceUntil;
    }

    async function ensureWakeLock() {
        if (!shouldKeepScreenAwake()) {
            const hadLock = Boolean(wakeLockSentinel);
            await releaseWakeLock();
            if (hadLock && isListening && !wakeIdleLogged) {
                wakeIdleLogged = true;
                addLog("💤 কাজ শেষ/বিরতি — স্ক্রিন এখন স্বাভাবিক নিয়মে বন্ধ হবে");
            }
            return;
        }
        if (!("wakeLock" in navigator) || document.visibilityState !== "visible") return;
        if (wakeLockPending || (wakeLockSentinel && !wakeLockSentinel.released)) return;
        wakeLockPending = true;
        try {
            wakeLockSentinel = await navigator.wakeLock.request("screen");
            wakeIdleLogged = false;
            wakeLockSentinel.addEventListener("release", () => {
                wakeLockSentinel = null;
            });
        } catch (_) {
        } finally {
            wakeLockPending = false;
        }
    }

    async function releaseWakeLock() {
        if (wakeLockSentinel) {
            try { await wakeLockSentinel.release(); } catch (_) {}
            wakeLockSentinel = null;
        }
    }

    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && shouldKeepScreenAwake()) {
            ensureWakeLock();
        }
    });
    document.addEventListener("pointerdown", () => {
        if (shouldKeepScreenAwake()) ensureWakeLock();
    }, { passive: true });

    // ================= Anti-Zoom লক =================
    function applyAntiZoomLock() {
        try {
            if (window.innerWidth <= 650) {
                const desired = "width=device-width, initial-scale=1.0, maximum-scale=1.0, minimum-scale=1.0, user-scalable=no";
                let meta = document.querySelector('meta[name="viewport"]');
                if (!meta) {
                    meta = document.createElement("meta");
                    meta.name = "viewport";
                    meta.content = desired;
                    (document.head || document.documentElement).appendChild(meta);
                } else if (meta.content !== desired) {
                    meta.content = desired;
                }
            }

            if (!document.getElementById("rw-anti-zoom-style")) {
                const st = document.createElement("style");
                st.id = "rw-anti-zoom-style";
                st.textContent = `
                    html, body {
                        touch-action: manipulation !important;
                        -webkit-text-size-adjust: 100% !important;
                        text-size-adjust: 100% !important;
                        overscroll-behavior: contain !important;
                    }
                    #rw-box input {
                        font-size: 16px !important;
                        touch-action: manipulation !important;
                    }
                `;
                (document.head || document.documentElement).appendChild(st);
            }
        } catch (_) {}
    }

    function safeFocusNoZoom(elNode) {
        if (!elNode) return;
        try { elNode.setAttribute("inputmode", "none"); } catch (_) {}
        try { elNode.focus({ preventScroll: true }); } catch (_) {
            try { elNode.focus(); } catch (__) {}
        }
    }

    function safeBlur(elNode) {
        try {
            if (document.activeElement && typeof document.activeElement.blur === "function") {
                document.activeElement.blur();
            }
            if (elNode && typeof elNode.blur === "function") {
                elNode.blur();
            }
        } catch (_) {}
    }

    async function dismissAnyOverlay() {
        const hasOverlay = document.querySelector(
            '.cdk-overlay-backdrop, .mat-mdc-menu-panel, [role="menu"], .sidenav-backdrop'
        );
        if (!hasOverlay) return;
        try {
            const escEv = new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true });
            document.dispatchEvent(escEv);
            document.body.dispatchEvent(escEv);
        } catch (_) {}
        const bd = document.querySelector(".cdk-overlay-backdrop, .sidenav-backdrop");
        if (bd) {
            try { bd.click(); } catch (_) {}
        }
        await sleep(350);
    }

    // ================= Extension CORS-Free Request Bridge =================
    function blobToBase64Parts(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => {
                const dataUrl = String(reader.result || "");
                const idx = dataUrl.indexOf(",");
                const base64 = idx >= 0 ? dataUrl.slice(idx + 1) : "";
                resolve({ base64, type: blob.type || "image/jpeg" });
            };
            reader.onerror = () => reject(new Error("Blob encode failed"));
            reader.readAsDataURL(blob);
        });
    }

    function base64ToBlobLocal(base64, mime = "image/jpeg") {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return new Blob([bytes], { type: mime });
    }

    async function gmRequest({ method = "GET", url, headers = {}, data = null, responseType = "text", timeout = 45000, includeAuth = true }) {
        const finalHeaders = includeAuth ? { "X-Ext-Token": extToken, ...headers } : { ...headers };
        let bodyKind = "none";
        let bodyData = null;

        if (data instanceof Blob) {
            bodyKind = "blob";
            bodyData = await blobToBase64Parts(data);
        } else if (typeof FormData !== "undefined" && data instanceof FormData) {
            bodyKind = "formdata";
            bodyData = [];
            for (const [key, val] of data.entries()) {
                if (val instanceof Blob) {
                    const parts = await blobToBase64Parts(val);
                    bodyData.push({ key, isBlob: true, filename: val.name || "out.jpg", base64: parts.base64, type: parts.type });
                } else {
                    bodyData.push({ key, isBlob: false, value: String(val) });
                }
            }
        } else if (data !== null && data !== undefined) {
            bodyKind = "raw";
            bodyData = String(data);
        }

        return new Promise((resolve, reject) => {
            chrome.runtime.sendMessage(
                { type: "GM_FETCH", method, url, headers: finalHeaders, bodyKind, bodyData, responseType, timeout },
                (res) => {
                    if (chrome.runtime.lastError) {
                        return reject(new Error(chrome.runtime.lastError.message || "Extension error"));
                    }
                    if (!res || !res.ok) {
                        return reject(new Error((res && res.error) || "Network error"));
                    }
                    if (res.isBlob) {
                        resolve({ status: res.status, response: base64ToBlobLocal(res.base64, res.mime || "image/jpeg") });
                    } else {
                        resolve({ status: res.status, responseText: res.responseText || "" });
                    }
                }
            );
        });
    }

    // ================= Canvas ইমেজ হেল্পার =================
    function loadImageFromBlob(blob) {
        return new Promise((resolve, reject) => {
            const objUrl = URL.createObjectURL(blob);
            const img = new Image();
            img.onload = () => { URL.revokeObjectURL(objUrl); resolve(img); };
            img.onerror = () => { URL.revokeObjectURL(objUrl); reject(new Error("Blob decode failed")); };
            img.src = objUrl;
        });
    }

    function canvasToJpegBlob(canvas, quality = 0.93) {
        return new Promise((resolve, reject) => {
            canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Empty blob"))), "image/jpeg", quality);
        });
    }

    function imgElementToBlob(imgEl) {
        return new Promise((resolve, reject) => {
            try {
                const canvas = document.createElement("canvas");
                canvas.width = imgEl.naturalWidth;
                canvas.height = imgEl.naturalHeight;
                canvas.getContext("2d").drawImage(imgEl, 0, 0);
                canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Empty blob"))), "image/jpeg", 0.94);
            } catch (e) { reject(e); }
        });
    }

    async function extractImageBlob(imgEl) {
        const src = imgEl.src || "";
        if (src.startsWith("blob:") || src.startsWith("data:")) {
            try { return await imgElementToBlob(imgEl); } catch (_) {}
            const r = await fetch(src);
            return await r.blob();
        }
        try {
            const res = await gmRequest({ method: "GET", url: src, responseType: "blob", timeout: 45000, includeAuth: false });
            if (res.status === 200 && res.response) return res.response;
        } catch (_) {}
        return await imgElementToBlob(imgEl);
    }

    async function normalizeAndWatermarkBlob(rawBlob, watermarkText) {
        const img = await loadImageFromBlob(rawBlob);
        const canvas = document.createElement("canvas");
        canvas.width = img.naturalWidth || img.width;
        canvas.height = img.naturalHeight || img.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0);

        const text = String(watermarkText || "").trim();
        if (text) {
            const fontSize = Math.max(16, Math.round(canvas.height * 0.022));
            ctx.font = `600 ${fontSize}px system-ui, -apple-system, sans-serif`;
            ctx.textBaseline = "top";
            ctx.fillStyle = "rgba(255, 255, 255, 0.32)";
            ctx.fillText(text, 20, 18);
        }
        return await canvasToJpegBlob(canvas, 0.92);
    }

    function drawImageCover(ctx, img, dx, dy, dWidth, dHeight) {
        const sWidth = img.naturalWidth || img.width;
        const sHeight = img.naturalHeight || img.height;
        const sRatio = sWidth / sHeight;
        const dRatio = dWidth / dHeight;
        let sx = 0, sy = 0, sw = sWidth, sh = sHeight;
        if (sRatio > dRatio) {
            sw = sHeight * dRatio;
            sx = (sWidth - sw) / 2;
        } else {
            sh = sWidth / dRatio;
            sy = (sHeight - sh) / 2;
        }
        ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dWidth, dHeight);
    }

    async function fetchRefBlobCached(refItem) {
        const cacheKey = refItem.cache_key || refItem.url;
        if (refBlobCache.has(cacheKey)) return refBlobCache.get(cacheKey);
        const res = await gmRequest({ method: "GET", url: refItem.url, responseType: "blob", timeout: 45000, includeAuth: false });
        if (res.status !== 200 || !res.response) throw new Error(`R2 Ref fetch failed (${res.status})`);
        if (refBlobCache.size >= 25) refBlobCache.delete(refBlobCache.keys().next().value);
        refBlobCache.set(cacheKey, res.response);
        return res.response;
    }

    async function buildLabeledCollageBlob(refItems) {
        const tileW = 380, tileH = 420, labelH = 48, gap = 14, margin = 14;
        const count = refItems.length;
        const totalW = margin * 2 + count * tileW + (count - 1) * gap;
        const totalH = margin * 2 + tileH + labelH;

        const canvas = document.createElement("canvas");
        canvas.width = totalW;
        canvas.height = totalH;
        const ctx = canvas.getContext("2d");

        ctx.fillStyle = "#f5f7fa";
        ctx.fillRect(0, 0, totalW, totalH);

        for (let i = 0; i < count; i++) {
            const x = margin + i * (tileW + gap);
            const y = margin;
            try {
                const blob = await fetchRefBlobCached(refItems[i]);
                const img = await loadImageFromBlob(blob);
                drawImageCover(ctx, img, x, y, tileW, tileH);
            } catch (_) {
                ctx.fillStyle = "#dce0e6";
                ctx.fillRect(x, y, tileW, tileH);
            }
            ctx.fillStyle = "#0f172a";
            ctx.fillRect(x, y + tileH, tileW, labelH);

            const labelTxt = String(refItems[i].label || "CHAR").toUpperCase().slice(0, 24);
            ctx.fillStyle = "#ffffff";
            ctx.font = "700 22px system-ui, -apple-system, sans-serif";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(labelTxt, x + tileW / 2, y + tileH + labelH / 2);
        }
        return await canvasToJpegBlob(canvas, 0.92);
    }

    async function uploadBlobDirectToR2(presignedUrl, blob) {
        let lastErr = "";
        for (let t = 1; t <= 2; t++) {
            try {
                const res = await gmRequest({
                    method: "PUT",
                    url: presignedUrl,
                    headers: { "Content-Type": "image/jpeg" },
                    data: blob,
                    timeout: 60000,
                    includeAuth: false,
                });
                if (res.status >= 200 && res.status < 300) return true;
                lastErr = "R2 HTTP " + res.status;
            } catch (e) {
                lastErr = e.message || "Network error";
            }
            await sleep(900);
        }
        throw new Error(lastErr || "R2 PUT failed");
    }

    // ================= DOM ও Fresh Chat হেল্পার =================
    const INPUT_SELECTORS = [
        '.ql-editor[contenteditable="true"]',
        'rich-textarea [contenteditable="true"]',
        'div[contenteditable="true"][role="textbox"]',
        'input-area-v2 [contenteditable="true"]',
    ];

    function isVisibleEl(elNode) {
        if (!elNode) return false;
        if (elNode.disabled || elNode.getAttribute("aria-disabled") === "true" || elNode.classList.contains("disabled")) return false;
        const st = getComputedStyle(elNode);
        if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return false;
        const r = elNode.getBoundingClientRect();
        return r.width > 4 && r.height > 4 && r.left >= -5 && r.right <= window.innerWidth + 10 && r.top >= -5 && r.bottom <= window.innerHeight + 10;
    }

    function findInputBox() {
        for (const sel of INPUT_SELECTORS) {
            const nodes = document.querySelectorAll(sel);
            for (const n of nodes) {
                const st = getComputedStyle(n);
                if (st.display !== "none" && st.visibility !== "hidden") {
                    const r = n.getBoundingClientRect();
                    if (r.width > 20 && r.height > 10) return n;
                }
            }
        }
        return null;
    }

    function getInputBoxContainer(inputEl) {
        if (!inputEl) return document.querySelector('input-area-v2, input-area, .input-area-container') || null;
        const byClosest = inputEl.closest('input-area-v2, input-area, .input-area-container, fieldset, form');
        if (byClosest) return byClosest;
        let cur = inputEl;
        for (let i = 0; i < 4 && cur && cur.parentElement; i++) {
            const p = cur.parentElement;
            if (p.tagName === "BODY" || p.querySelector("conversations-list, .conversations-container")) break;
            cur = p;
        }
        return cur || inputEl.parentElement || inputEl;
    }

    function findEnabledSendBtn(inputEl = null) {
        const box = getInputBoxContainer(inputEl || findInputBox());
        if (!box) return null;

        const isSafeSendNode = (n) => {
            if (!isVisibleEl(n)) return false;
            if (n.closest("conversations-list, .conversations-container, .conversation-items-container, mat-sidenav, side-nav, #rw-pill, #rw-box")) return false;
            return true;
        };

        const selectors = [
            'button.send-button:not(.stop)',
            'button[data-test-id*="send" i]:not(.stop)',
            'button[aria-label*="Send" i]:not(.stop)',
            'button[aria-label*="Submit" i]:not(.stop)',
        ];
        for (const sel of selectors) {
            const nodes = box.querySelectorAll(sel);
            for (const n of nodes) {
                if (isSafeSendNode(n)) return n;
            }
        }

        const btns = box.querySelectorAll("button");
        for (const b of btns) {
            if (!isSafeSendNode(b)) continue;
            const ic = b.querySelector("mat-icon");
            if (!ic) continue;
            const iconName = (ic.getAttribute("fonticon") || ic.getAttribute("data-mat-icon-name") || ic.textContent || "").trim().toLowerCase();
            if (iconName === "send" || iconName === "arrow_upward") return b;
        }
        return null;
    }

    async function waitForSendBtn(inputEl, timeoutMs = 6000) {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
            const btn = findEnabledSendBtn(inputEl);
            if (btn) return btn;
            await sleep(250);
        }
        return null;
    }

    async function waitForEl(selectors, timeoutMs = 15000) {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
            for (const sel of selectors) {
                const node = document.querySelector(sel);
                if (node && isVisibleEl(node)) return node;
            }
            await sleep(250);
        }
        return null;
    }

    function isPromoOrLogoImage(im) {
        const src = String(im.src || "").toLowerCase();
        if (!src) return true;
        if (
            src.includes("gstatic.com") || src.includes("data:image/svg") || src.includes(".svg") ||
            src.includes("sparkle") || src.includes("logo") || src.includes("avatar") ||
            src.includes("play.google") || src.includes("badge") || src.includes("upsell") || src.includes("promo")
        ) return true;
        if (im.closest("input-area-v2, .input-area-container, #rw-box, user-query, bard-avatar, .upsell-container, .promo-card, [class*='upsell'], [class*='promo']")) return true;
        return false;
    }

    function getRawResponseImages() {
        return Array.from(document.querySelectorAll("model-response img, .response-container img, generated-image img, single-image img")).filter((im) => !isPromoOrLogoImage(im));
    }

    function getGeneratedImages() {
        return getRawResponseImages().filter((im) => im.complete && im.naturalWidth >= 200 && im.naturalHeight >= 200);
    }

    function isGeminiGenerating() {
        return !!document.querySelector('button.send-button.stop, button[aria-label="Stop response"], button[aria-label="Stop generating"], mat-icon[data-mat-icon-name="stop"]');
    }

    async function clickStopIfGenerating() {
        const stopBtn = document.querySelector('button.send-button.stop, button[aria-label="Stop response"], button[aria-label="Stop generating"]') ||
            document.querySelector('mat-icon[data-mat-icon-name="stop"]')?.closest("button");
        if (stopBtn) {
            try { stopBtn.click(); } catch (_) {}
            for (let i = 0; i < 8; i++) {
                await sleep(250);
                if (!isGeminiGenerating()) break;
            }
        }
    }

    function isChatCleanNow() {
        if (isGeminiGenerating()) return false;
        if (document.querySelectorAll("user-query, model-response").length > 0) return false;
        if (getGeneratedImages().length > 0) return false;
        if (location.pathname.startsWith("/app/") && location.pathname.length > 5) return false;
        return Boolean(findInputBox());
    }

    function findVisibleNewChatBtn() {
        const candidates = Array.from(document.querySelectorAll(
            'button[data-test-id*="new-chat"], a[data-test-id*="new-chat"], [data-test-id="new-chat-button"] button, [data-test-id="new-chat-button"] a, [data-test-id="new-chat-button"], side-nav-action-button button, side-nav-action-button a, button[aria-label*="New chat" i], a[aria-label*="New chat" i], a[href="/app"]'
        ));
        let found = candidates.find((n) => isVisibleEl(n) && !n.closest("#rw-pill, #rw-box"));
        if (found) return found;

        const btns = Array.from(document.querySelectorAll('button, a, [role="button"]'));
        return btns.find((b) => {
            if (!isVisibleEl(b) || b.closest("#rw-pill, #rw-box")) return false;
            const txt = (b.innerText || "").trim().toLowerCase();
            if (txt === "new chat" || txt.startsWith("new chat") || txt.includes("edit_square")) return true;
            if (b.querySelector('mat-icon[fonticon="edit_square"], mat-icon[data-mat-icon-name="edit_square"]')) return true;
            return false;
        }) || null;
    }

    function findSafeMainMenuBtn() {
        const candidates = Array.from(document.querySelectorAll(
            'button[aria-label="Main menu"], button[data-test-id="side-nav-menu-button"], button[aria-label*="main menu" i], button[aria-label*="navigation" i]'
        ));
        return candidates.find((n) => {
            if (!isVisibleEl(n) || n.closest("#rw-pill, #rw-box")) return false;
            if (n.closest("conversations-list, .conversations-container, .conversation-items-container, [data-test-id*='conversation'], .conversation")) return false;
            return true;
        }) || null;
    }

    function countInputAttachments(container) {
        if (!container) return 0;
        return container.querySelectorAll(
            'uploader-file-preview, .file-preview-container, [data-test-id*="file-preview"], [data-test-id*="image-preview"], img[src^="blob:"], img[src^="data:"], button[aria-label*="Remove"], button[aria-label*="Cancel upload"]'
        ).length;
    }

    function isAttachmentUploading(container) {
        if (!container) return false;
        return !!container.querySelector('mat-progress-spinner, mat-spinner, mat-progress-bar, [role="progressbar"], button[aria-label*="Cancel upload" i], .uploading');
    }

    function hasAttachmentUploadError(container) {
        if (!container) return false;
        const preview = container.querySelector('uploader-file-preview, .file-preview-container, [data-test-id*="file-preview"], [data-test-id*="image-preview"]');
        if (!preview) return false;
        if (preview.querySelector('.error, [class*="error"], mat-icon[fonticon="error"], mat-icon[data-mat-icon-name="error"], mat-icon[fonticon="warning"]')) return true;
        for (const ic of preview.querySelectorAll('mat-icon')) {
            const t = (ic.textContent || "").trim().toLowerCase();
            if (t === "error" || t === "error_outline" || t === "warning" || t === "priority_high") return true;
        }
        const previewTxt = (preview.innerText || "").toLowerCase();
        return previewTxt.includes("error code") || previewTxt.includes("transport") || previewTxt.includes("failed");
    }

    async function removeAttachmentsInComposer(container) {
        if (!container) return;
        const btns = container.querySelectorAll('uploader-file-preview button, .file-preview-container button, [data-test-id*="file-preview"] button, button[aria-label*="Remove" i], button[aria-label*="Delete" i], button[aria-label*="Cancel" i]');
        for (const b of btns) { try { b.click(); } catch (_) {} }
        await sleep(550);
    }

    async function clearComposerIfDirty() {
        const inputEl = findInputBox();
        if (!inputEl) return;
        const container = getInputBoxContainer(inputEl);
        if (countInputAttachments(container) > 0) await removeAttachmentsInComposer(container);
        try {
            if ((inputEl.innerText || "").trim().length > 0) {
                const p = inputEl.querySelector("p") || inputEl;
                p.textContent = "";
                inputEl.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward", data: null }));
            }
        } catch (_) {}
    }

    function hardReloadFreshChat() {
        addLog("↻ নতুন ফ্রেশ চ্যাট ট্যাব লোড হচ্ছে...");
        turnsInChat = 0;
        if (isWorkingTask) extendWakeGrace(WAKE_IDLE_GRACE_MS);
        window.location.replace("https://gemini.google.com/app?pli=1&_t=" + Date.now());
    }

    async function resetToNewChatIfDue(allowReload = true) {
        await dismissAnyOverlay();
        await clickStopIfGenerating();
        await clearComposerIfDirty();

        if (isChatCleanNow()) {
            turnsInChat = 0;
            return true;
        }

        setStatus("New Chat (Clean)...");
        await sleep(300);
        let btn = findVisibleNewChatBtn();
        let openedMenu = false;

        if (!btn) {
            const menuBtn = findSafeMainMenuBtn();
            if (menuBtn) {
                menuBtn.click();
                openedMenu = true;
                await sleep(650);
                btn = findVisibleNewChatBtn();
            }
        }

        if (btn) {
            btn.click();
            for (let i = 0; i < 20; i++) {
                await sleep(250);
                if (isChatCleanNow()) {
                    if (openedMenu) {
                        const bd = document.querySelector(".cdk-overlay-backdrop, .sidenav-backdrop");
                        if (bd) bd.click();
                    }
                    turnsInChat = 0;
                    addLog("🆕 নতুন চ্যাট খোলা হয়েছে (রিফ্রেশ ছাড়াই)");
                    await sleep(350);
                    return true;
                }
            }
        }

        if (!allowReload) return false;
        hardReloadFreshChat();
        await sleep(6000);
        return false;
    }

    async function waitAttachmentReady(container, beforeCount, timeoutMs = 15000) {
        const start = Date.now();
        let appeared = false;
        while (Date.now() - start < 4500) {
            if (countInputAttachments(container) > beforeCount) { appeared = true; break; }
            await sleep(250);
        }
        if (!appeared) return "missing";

        while (Date.now() - start < timeoutMs) {
            if (hasAttachmentUploadError(container)) return "upload_error";
            if (!isAttachmentUploading(container)) {
                await sleep(500);
                if (hasAttachmentUploadError(container)) return "upload_error";
                return "ok";
            }
            await sleep(300);
        }
        return hasAttachmentUploadError(container) ? "upload_error" : "ok";
    }

    async function makePageDataTransfer(blob, filename) {
        const ab = await blob.arrayBuffer();
        const u8 = new pageWin.Uint8Array(ab);
        const pBlob = new pageWin.Blob([u8], { type: "image/jpeg" });
        const pFile = new pageWin.File([pBlob], filename, { type: "image/jpeg" });
        const dt = new pageWin.DataTransfer();
        dt.items.add(pFile);
        return dt;
    }

    async function attachImageToGemini(inputEl, blob, filename) {
        const container = getInputBoxContainer(inputEl);

        for (let retry = 1; retry <= 2; retry++) {
            const beforeCount = countInputAttachments(container);

            try {
                const dt2 = await makePageDataTransfer(blob, filename);
                const dropTarget = container.querySelector('.text-input-field, .ql-editor') || inputEl;
                for (const evName of ["dragenter", "dragover", "drop"]) {
                    dropTarget.dispatchEvent(new pageWin.DragEvent(evName, { bubbles: true, cancelable: true, dataTransfer: dt2 }));
                    await sleep(120);
                }
                const st = await waitAttachmentReady(container, beforeCount, 15000);
                if (st === "ok") { addLog("📎 Ref অ্যাটাচ (Zero-Zoom Drop)"); return; }
                if (st === "upload_error") {
                    addLog(`⚠️ Ref আপলোড এরর (!), আবার চেষ্টা (${retry}/2)...`);
                    await removeAttachmentsInComposer(container);
                    await sleep(800);
                    continue;
                }
            } catch (_) {}

            try {
                let fileInp = container.querySelector('input[type="file"]') || document.querySelector('input[type="file"]');
                if (!fileInp) {
                    const plusBtn = container.querySelector('button[aria-label*="Add"], button[aria-label*="Upload"], button.upload-card-button, [data-test-id*="upload"]');
                    if (plusBtn) { plusBtn.click(); await sleep(600); fileInp = document.querySelector('input[type="file"]'); }
                }
                if (fileInp) {
                    const dt3 = await makePageDataTransfer(blob, filename);
                    fileInp.files = dt3.files;
                    fileInp.dispatchEvent(new pageWin.Event("change", { bubbles: true }));
                    fileInp.dispatchEvent(new pageWin.Event("input", { bubbles: true }));
                    const st = await waitAttachmentReady(container, beforeCount, 15000);
                    if (st === "ok") { addLog("📎 Ref অ্যাটাচ (File Input)"); return; }
                    if (st === "upload_error") {
                        addLog(`⚠️ Ref আপলোড এরর (!), আবার চেষ্টা (${retry}/2)...`);
                        await removeAttachmentsInComposer(container);
                        await sleep(800);
                        continue;
                    }
                }
            } catch (_) {}

            try {
                const dt1 = await makePageDataTransfer(blob, filename);
                safeFocusNoZoom(inputEl);
                inputEl.dispatchEvent(new pageWin.ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt1 }));
                const st = await waitAttachmentReady(container, beforeCount, 15000);
                safeBlur(inputEl);
                if (st === "ok") { addLog("📎 Ref অ্যাটাচ (Paste)"); return; }
                if (st === "upload_error") {
                    addLog(`⚠️ Ref আপলোড এরর (!), আবার চেষ্টা (${retry}/2)...`);
                    await removeAttachmentsInComposer(container);
                    await sleep(800);
                    continue;
                }
            } catch (_) {
                safeBlur(inputEl);
            }
        }
        throw new Error("রেফারেন্স ছবি ইনপুটে আপলোড হয়নি (নেটওয়ার্ক এরর)");
    }

    async function insertPromptText(inputEl, text) {
        try {
            const p = inputEl.querySelector("p") || inputEl;
            p.textContent = text;
            inputEl.classList.remove("ql-blank");
            inputEl.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: text }));
            inputEl.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
            inputEl.dispatchEvent(new Event("change", { bubbles: true }));
            await sleep(300);
            if (findEnabledSendBtn(inputEl)) return;
        } catch (_) {}

        const prevFontSize = inputEl.style.fontSize;
        try {
            inputEl.style.fontSize = "32px";
            safeFocusNoZoom(inputEl);
            let ok = false;
            try {
                document.execCommand("selectAll", false, null);
                ok = document.execCommand("insertText", false, text);
            } catch (_) {}
            if (!ok || !inputEl.innerText.includes(text.slice(0, 12))) {
                const p = inputEl.querySelector("p") || inputEl;
                p.textContent = text;
                inputEl.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
            } else {
                inputEl.dispatchEvent(new Event("input", { bubbles: true }));
            }
            await sleep(200);
        } finally {
            inputEl.style.fontSize = prevFontSize;
            safeBlur(inputEl);
        }
    }

    function getActiveResponseAndAlertText(prevRespCount) {
        const resps = document.querySelectorAll("model-response, .response-container");
        const lastTxt = resps.length > prevRespCount ? (resps[resps.length - 1].innerText || "").trim() : "";
        const alerts = Array.from(document.querySelectorAll('[role="alert"], mat-snack-bar-container, .snack-bar, simple-snack-bar'))
            .filter((el) => !el.closest('#rw-pill, #rw-box, bard-sidenav, side-nav, conversations-list'))
            .map((el) => (el.innerText || "").trim())
            .filter(Boolean)
            .join(" ");
        return { lastTxt, alertTxt: alerts };
    }

    async function executeRemoteTask(task) {
        applyAntiZoomLock();
        ensureWakeLock();
        await dismissAnyOverlay();

        if (!isChatCleanNow()) {
            const cleaned = await resetToNewChatIfDue(true);
            if (!cleaned) return;
        }

        await clearComposerIfDirty();
        setStatus(`শুরু: ${task.label}`);
        addLog(`▶ কাজ শুরু (Fresh Chat): ${task.label}`);

        const inputEl = findInputBox() || await waitForEl(INPUT_SELECTORS, 10000);
        if (!inputEl) throw new Error("Gemini input box not found");

        if (task.has_ref) {
            if (Array.isArray(task.refs) && task.refs.length === 1) {
                setStatus(`R2 Ref ডাউনলোড...`);
                const refBlob = await fetchRefBlobCached(task.refs[0]);
                await attachImageToGemini(inputEl, refBlob, "reference.jpg");
                addLog("☁️ Ref সরাসরি R2 থেকে নেওয়া হয়েছে");
            } else if (Array.isArray(task.refs) && task.refs.length >= 2) {
                setStatus(`R2 Collage তৈরি...`);
                const collageBlob = await buildLabeledCollageBlob(task.refs);
                await attachImageToGemini(inputEl, collageBlob, "reference_collage.jpg");
                addLog(`☁️ ${task.refs.length} Ref দিয়ে Canvas Collage তৈরি`);
            } else if (task.ref_path) {
                setStatus(`Ref ডাউনলোড...`);
                const refRes = await gmRequest({
                    method: "GET",
                    url: `${renderUrl}${task.ref_path}?token=${encodeURIComponent(extToken)}`,
                    responseType: "blob",
                });
                if (refRes.status !== 200 || !refRes.response) throw new Error("Ref fetch failed: " + refRes.status);
                await attachImageToGemini(inputEl, refRes.response, "reference.jpg");
            }
        }

        let finalPrompt = String(task.prompt || "");
        if (task.expect_image && !/DO NOT generate a video/i.test(finalPrompt)) {
            finalPrompt = "Generate a single static still image illustration (DO NOT generate a video). " + finalPrompt;
        }

        await insertPromptText(inputEl, finalPrompt);
        await sleep(450);
        await dismissAnyOverlay();

        const prevImgs = getGeneratedImages();
        const prevSrcSet = new Set(prevImgs.map((im) => im.src));
        const prevRawCount = getRawResponseImages().length;
        const prevVidCount = document.querySelectorAll("video").length;
        const prevRespCount = document.querySelectorAll("model-response, .response-container").length;

        const sendBtn = findEnabledSendBtn(inputEl) || await waitForSendBtn(inputEl, 6000);
        if (!sendBtn) {
            turnsInChat = 99;
            throw new Error("Send বাটন চালু হয়নি — নতুন চ্যাটে রিট্রাই");
        }

        const promptLenBefore = (inputEl.innerText || "").trim().length;
        sendBtn.click();
        safeBlur(inputEl);

        let sentOk = false;
        for (let s = 0; s < 10; s++) {
            await sleep(450);
            const currLen = (inputEl.innerText || "").trim().length;
            if (currLen < Math.min(10, promptLenBefore) || isGeminiGenerating()) {
                sentOk = true;
                break;
            }
            if (s === 4) {
                await dismissAnyOverlay();
                const retrySend = findEnabledSendBtn(inputEl);
                if (retrySend) retrySend.click();
                safeBlur(inputEl);
            }
        }
        if (!sentOk) {
            turnsInChat = 99;
            if (hasAttachmentUploadError(getInputBoxContainer(inputEl))) {
                throw new Error("Ref আপলোডে এরর (!) আসায় সেন্ড হয়নি — রিট্রাই");
            }
            throw new Error("প্রম্পট সেন্ড হয়নি — রিট্রাই");
        }

        turnsInChat++;
        const maxWaitMs = task.expect_image ? (imgTimeoutSec * 1000) : 60000;
        const start = Date.now();
        let textOnlySince = null;

        while (true) {
            if (!isListening) throw new Error("Worker stopped");

            const elapsedMs = Date.now() - start;
            const elapsed = Math.floor(elapsedMs / 1000);
            const rawImgsNow = getRawResponseImages();
            const imageArriving = rawImgsNow.length > prevRawCount;
            const hardLimitMs = imageArriving ? (maxWaitMs + 5000) : maxWaitMs;

            if (elapsedMs >= hardLimitMs) break;

            setStatus(`বানাচ্ছে (${elapsed}/${imgTimeoutSec}s): ${task.label}`);
            reportWorkerStatus("working", `${task.label} (${elapsed}s)`);

            const generating = isGeminiGenerating();
            const { lastTxt, alertTxt } = getActiveResponseAndAlertText(prevRespCount);
            const checkTxt = `${lastTxt} ${alertTxt}`.trim();

            if (/reached your limit|image generation limit|generation limit|too many requests|verify you're not a robot|confirm you're not a robot|unusual traffic/i.test(checkTxt)) {
                const err = new Error("Gemini লিমিট বা ভেরিফিকেশন এসেছে");
                err.isLimit = true;
                throw err;
            }

            if (/something went wrong|try your request again|try again later|an error occurred/i.test(checkTxt)) {
                await clickStopIfGenerating();
                consecutiveSoftErrs++;
                turnsInChat = 99;
                if (consecutiveSoftErrs >= 5) {
                    const err = new Error(`Gemini একটানা ${consecutiveSoftErrs} বার এরর দিয়েছে — Pause`);
                    err.isLimit = true;
                    throw err;
                }
                await sleep(3000);
                throw new Error(`Gemini সাময়িক এরর (${consecutiveSoftErrs}/5) — নতুন চ্যাটে রিট্রাই`);
            }

            if (task.expect_image) {
                const vidAdded = document.querySelectorAll("video").length > prevVidCount;
                const vidText = /generating your video|creating your video|generating video/i.test(lastTxt);
                if (vidAdded || vidText) {
                    await clickStopIfGenerating();
                    turnsInChat = 99;
                    throw new Error("Gemini ভুল করে ভিডিও শুরু করেছিল — নতুন চ্যাটে রিট্রাই");
                }
            }

            if (task.expect_image) {
                const currImgs = getGeneratedImages();
                const newImgs = currImgs.filter((im) => !prevSrcSet.has(im.src));
                const targetImg = newImgs.length > 0 ? newImgs[newImgs.length - 1] : (currImgs.length > prevImgs.length ? currImgs[currImgs.length - 1] : null);

                if (!targetImg && !imageArriving && !generating && elapsed >= 3) {
                    if (/cannot (create|generate|make|fulfill)|can't (create|generate|make|help)|unable to (create|generate)|don't have the ability|against.*(policy|guidelines)|violate|not able to generate|language model|continue in the gemini app|get the gemini app|open in the gemini app/i.test(lastTxt)) {
                        turnsInChat = 99;
                        throw new Error("Gemini ছবি বানাতে অস্বীকৃতি জানিয়েছে — নতুন চ্যাটে রিট্রাই");
                    }

                    if (lastTxt.length >= 20) {
                        if (!textOnlySince) textOnlySince = Date.now();
                        if (Date.now() - textOnlySince >= 4000) {
                            turnsInChat = 99;
                            throw new Error("Gemini ছবির বদলে শুধু টেক্সট দিয়েছে — নতুন চ্যাটে রিট্রাই");
                        }
                    } else {
                        textOnlySince = null;
                    }
                } else {
                    textOnlySince = null;
                }

                if (targetImg && !generating) {
                    setStatus(`ছবি পাওয়া গেছে!`);
                    await sleep(900);

                    const rawBlob = await extractImageBlob(targetImg);
                    let uploadedDirect = false;
                    let styleAnchorUploaded = false;

                    if (task.upload_url) {
                        try {
                            setStatus(`Direct R2-তে পাঠাচ্ছে...`);
                            const wmText = String(task.watermark_text || "");
                            const finalBlob = await normalizeAndWatermarkBlob(rawBlob, wmText);

                            if (task.style_anchor_upload_url) {
                                try {
                                    const anchorBlob = wmText ? await normalizeAndWatermarkBlob(rawBlob, "") : finalBlob;
                                    await uploadBlobDirectToR2(task.style_anchor_upload_url, anchorBlob);
                                    styleAnchorUploaded = true;
                                } catch (_) {}
                            }

                            await uploadBlobDirectToR2(task.upload_url, finalBlob);
                            uploadedDirect = true;
                        } catch (r2Err) {
                            addLog(`⚠️ Direct R2 ব্যর্থ (${r2Err.message}), Render ফলব্যাক চলছে...`);
                        }
                    }

                    let submitted = false;
                    let lastSubErr = "";
                    for (let t = 1; t <= 2; t++) {
                        try {
                            let subRes;
                            if (uploadedDirect) {
                                subRes = await gmRequest({
                                    method: "POST",
                                    url: `${renderUrl}/api/ext/submit`,
                                    headers: { "Content-Type": "application/json" },
                                    data: JSON.stringify({
                                        task_id: task.task_id,
                                        r2_uploaded: true,
                                        style_anchor_uploaded: styleAnchorUploaded,
                                    }),
                                    timeout: 30000,
                                });
                            } else {
                                setStatus(`Render-এ পাঠাচ্ছে...`);
                                const fd = new FormData();
                                fd.append("task_id", task.task_id);
                                fd.append("image", rawBlob, "out.jpg");
                                subRes = await gmRequest({ method: "POST", url: `${renderUrl}/api/ext/submit`, data: fd, timeout: 60000 });
                            }
                            if (subRes.status === 200) { submitted = true; break; }
                            lastSubErr = "HTTP " + subRes.status;
                        } catch (se) {
                            lastSubErr = se.message;
                        }
                        await sleep(1200);
                    }
                    if (!submitted) throw new Error("Submit ব্যর্থ: " + lastSubErr);

                    consecutiveSoftErrs = 0;
                    pausedByLimitMsg = "";
                    doneCount++;
                    GM_setValue("rw_done_count", doneCount);
                    addLog(`✅ সম্পন্ন${uploadedDirect ? " (Direct R2)" : ""}: ${task.label} (মোট: ${doneCount})`);
                    return;
                }
            } else {
                const responses = document.querySelectorAll("model-response, .response-container");
                if (responses.length > prevRespCount && !generating) {
                    const txt = (responses[responses.length - 1].innerText || "").trim();
                    if (txt.length > 5) {
                        await sleep(500);
                        await gmRequest({
                            method: "POST",
                            url: `${renderUrl}/api/ext/submit`,
                            headers: { "Content-Type": "application/json" },
                            data: JSON.stringify({ task_id: task.task_id, text: txt }),
                        });
                        consecutiveSoftErrs = 0;
                        pausedByLimitMsg = "";
                        addLog(`✅ টেক্সট পাঠানো হয়েছে: ${task.label}`);
                        return;
                    }
                }
            }
            await sleep(750);
        }

        await clickStopIfGenerating();
        turnsInChat = 99;
        throw new Error(`Gemini timeout (${imgTimeoutSec}s) — নতুন চ্যাটে রিট্রাই`);
    }

    // ================= লাইভ স্ট্যাটাস প্যানেল =================
    function el(tag, styles = "", text = "") {
        const n = document.createElement(tag);
        if (styles) n.style.cssText = styles;
        if (text) n.textContent = text;
        return n;
    }

    let pillEl = null, boxEl = null, statusNode = null, logNode = null;

    function setStatus(txt) {
        if (statusNode) statusNode.textContent = txt;
        if (pillEl) {
            if (!isListening) {
                pillEl.textContent = "🔴 Worker OFF";
                pillEl.style.borderColor = "#ef4444";
                pillEl.style.color = "#f87171";
            } else if (pausedByLimitMsg) {
                pillEl.textContent = `⛔ ${txt.slice(0, 24)}`;
                pillEl.style.borderColor = "#f59e0b";
                pillEl.style.color = "#fbbf24";
            } else {
                pillEl.textContent = `🟢 ${txt.slice(0, 24)}`;
                pillEl.style.borderColor = "#22c55e";
                pillEl.style.color = "#4ade80";
            }
        }
    }

    function addLog(txt) {
        if (!logNode) return;
        const d = new Date();
        const t = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        const row = el("div", "margin-bottom:3px;line-height:1.35;", `[${t}] ${txt}`);
        logNode.prepend(row);
        while (logNode.children.length > 40) logNode.lastChild.remove();
    }

    function mountWorkerUI() {
        applyAntiZoomLock();
        ensureWakeLock();
        if (document.getElementById("rw-pill") || !document.body) return;

        pillEl = el("button", "position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#0f172a;color:#4ade80;border:2px solid #22c55e;border-radius:99px;padding:9px 20px;font-weight:700;font-size:14px;font-family:system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.5);cursor:pointer;white-space:nowrap;");
        pillEl.id = "rw-pill";

        boxEl = el("div", "display:none;position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:2147483647;width:min(92vw,420px);max-height:85vh;overflow-y:auto;background:#0f172a;color:#e2e8f0;border:2px solid #38bdf8;border-radius:16px;padding:18px;font-family:system-ui,sans-serif;box-shadow:0 20px 50px rgba(0,0,0,.85);box-sizing:border-box;");
        boxEl.id = "rw-box";

        const hdr = el("div", "display:flex;align-items:center;margin-bottom:12px;");
        hdr.appendChild(el("b", "color:#38bdf8;font-size:15px;", "Remote Worker v2.17 (Cloud Ext)"));
        const closeBtn = el("button", "margin-left:auto;background:#1e293b;color:#cbd5e1;border:1px solid #475569;border-radius:8px;padding:6px 14px;cursor:pointer;font-weight:700;font-size:13px;", "Close —");
        hdr.appendChild(closeBtn);

        boxEl.appendChild(hdr);
        boxEl.appendChild(el("div", "font-size:12px;color:#94a3b8;margin-bottom:4px;", "Render URL:"));
        const urlInp = el("input", "width:100%;padding:10px;margin-bottom:10px;background:#1e293b;color:#fff;border:1px solid #475569;border-radius:8px;font-size:16px;box-sizing:border-box;");
        urlInp.placeholder = "https://your-app.onrender.com";
        urlInp.value = renderUrl;

        boxEl.appendChild(urlInp);
        boxEl.appendChild(el("div", "font-size:12px;color:#94a3b8;margin-bottom:4px;", "EXT_TOKEN:"));
        const tokInp = el("input", "width:100%;padding:10px;margin-bottom:10px;background:#1e293b;color:#fff;border:1px solid #475569;border-radius:8px;font-size:16px;box-sizing:border-box;");
        tokInp.placeholder = "157300";
        tokInp.value = extToken;

        boxEl.appendChild(tokInp);
        boxEl.appendChild(el("div", "font-size:12px;color:#94a3b8;margin-bottom:4px;", "Max Wait Per Image (Seconds, Default 25s):"));
        const toInp = el("input", "width:100%;padding:10px;margin-bottom:12px;background:#1e293b;color:#fff;border:1px solid #475569;border-radius:8px;font-size:16px;box-sizing:border-box;");
        toInp.type = "number";
        toInp.min = "15";
        toInp.max = "120";
        toInp.value = String(imgTimeoutSec);

        const toggleBtn = el("button", "width:100%;padding:12px;border:none;border-radius:10px;font-weight:700;font-size:14px;cursor:pointer;color:#fff;margin-bottom:10px;");
        statusNode = el("div", "font-size:13px;color:#38bdf8;font-weight:600;margin-bottom:8px;", "Ready");
        logNode = el("div", "max-height:130px;overflow-y:auto;background:#020617;padding:8px;border-radius:8px;font-size:12px;color:#94a3b8;border:1px solid #1e293b;");

        function refreshToggle() {
            toggleBtn.textContent = isListening ? "⏸ Stop Listening" : "▶ Save & Start Listening";
            toggleBtn.style.background = isListening ? "#ef4444" : "#22c55e";
            setStatus(isListening ? `Listening (Done: ${doneCount})` : "Stopped");
        }

        pillEl.onclick = () => { pillEl.style.display = "none"; boxEl.style.display = "block"; ensureWakeLock(); };
        closeBtn.onclick = () => { boxEl.style.display = "none"; pillEl.style.display = "block"; };

        toggleBtn.onclick = () => {
            renderUrl = urlInp.value.trim().replace(/\/+$/, "");
            extToken = tokInp.value.trim();
            imgTimeoutSec = Math.max(15, Math.min(120, Number(toInp.value || 25)));
            if (!renderUrl) { alert("Render URL দিন!"); return; }
            isListening = !isListening;
            consecutiveSoftErrs = 0;
            pausedByLimitMsg = "";
            GM_setValue("rw_render_url", renderUrl);
            GM_setValue("rw_ext_token", extToken);
            GM_setValue("rw_img_timeout_sec", imgTimeoutSec);
            GM_setValue("rw_listening", isListening);
            refreshToggle();
            if (isListening) {
                extendWakeGrace(60000);
                ensureWakeLock();
                boxEl.style.display = "none";
                pillEl.style.display = "block";
                pollOnce();
            } else {
                clearWakeGrace();
                releaseWakeLock();
            }
        };

        boxEl.appendChild(toInp);
        boxEl.appendChild(toggleBtn);
        boxEl.appendChild(statusNode);
        boxEl.appendChild(logNode);
        document.body.appendChild(pillEl);
        document.body.appendChild(boxEl);
        refreshToggle();
    }

    async function pollOnce() {
        if (!isListening || busy || !renderUrl) return;
        await ensureWakeLock();
        busy = true;
        try {
            if (!findInputBox()) {
                if (!noInputSince) noInputSince = Date.now();
                const signInNode = document.querySelector('a[href*="accounts.google.com/ServiceLogin"], a[href*="ServiceLogin"], button[data-action="sign in"]');
                if (signInNode && Date.now() - noInputSince > 15000) {
                    setStatus("❌ Gmail লগআউট অবস্থায় আছে");
                    reportWorkerStatus("logged_out", "Gemini sign-in button detected");
                } else {
                    setStatus("Gemini বক্স লোড হচ্ছে...");
                }
                return;
            }
            noInputSince = 0;

            const res = await gmRequest({ method: "GET", url: `${renderUrl}/api/ext/next-task?idle=1` });
            if (res.status === 200) {
                const data = JSON.parse(res.responseText || "{}");
                if (data.task) {
                    pausedByLimitMsg = "";
                    isWorkingTask = true;
                    extendWakeGrace(WAKE_IDLE_GRACE_MS);
                    ensureWakeLock();
                    reportWorkerStatus("working", data.task.label || "Task running");
                    try {
                        await executeRemoteTask(data.task);
                        await resetToNewChatIfDue(true);
                    } catch (taskErr) {
                        turnsInChat = 99;
                        addLog(`❌ ${taskErr.message}`);
                        setStatus(`Err: ${taskErr.message}`);

                        if (taskErr.isLimit) {
                            pausedByLimitMsg = taskErr.message;
                            clearWakeGrace();
                            await releaseWakeLock();
                            reportWorkerStatus("paused_limit", pausedByLimitMsg);
                        }

                        let spaCleaned = false;
                        if (!taskErr.isLimit) {
                            spaCleaned = await resetToNewChatIfDue(false);
                        }

                        try {
                            await gmRequest({
                                method: "POST",
                                url: `${renderUrl}/api/ext/fail`,
                                headers: { "Content-Type": "application/json" },
                                data: JSON.stringify({
                                    task_id: data.task.task_id,
                                    error: taskErr.message,
                                    pause_job: Boolean(taskErr.isLimit),
                                }),
                            });
                        } catch (_) {}

                        if (!taskErr.isLimit && !spaCleaned) {
                            hardReloadFreshChat();
                            await sleep(6000);
                        }
                    } finally {
                        isWorkingTask = false;
                        if (!pausedByLimitMsg) extendWakeGrace(WAKE_IDLE_GRACE_MS);
                    }
                } else {
                    if (pausedByLimitMsg) {
                        clearWakeGrace();
                        await releaseWakeLock();
                        setStatus(`Paused: Limit/Err`);
                        reportWorkerStatus("paused_limit", pausedByLimitMsg);
                    } else {
                        reportWorkerStatus("idle", "No task");
                        if (!shouldKeepScreenAwake()) {
                            await ensureWakeLock();
                            setStatus(`Done / Idle (${doneCount})`);
                        } else {
                            setStatus(`Listening (Done: ${doneCount})`);
                        }
                    }
                }
            } else if (res.status === 401) {
                setStatus("❌ Token মেলেনি (401)");
                addLog("❌ EXT_TOKEN ভুল!");
                reportWorkerStatus("auth_401", "EXT_TOKEN mismatch (401)");
            } else {
                setStatus(`Server HTTP ${res.status}`);
            }
        } catch (e) {
            setStatus("Poll err: " + (e.message || "Network"));
        } finally {
            busy = false;
        }
    }

    applyAntiZoomLock();
    setInterval(pollOnce, 2500);
    setTimeout(pollOnce, 2000);
    setInterval(mountWorkerUI, 1500);
    mountWorkerUI();
})();
