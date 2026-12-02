(function () {
    'use strict';

    const pageWin = window;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const cfg = (typeof window !== "undefined" && window.RW_CONFIG) ? window.RW_CONFIG : {};
    const slotNum = Number(cfg.slotNum || 0);
    const slotName = String(cfg.slotName || "");
    const hasOtherSlots = Boolean(cfg.hasOtherSlots);
    const isTestMode = Boolean(cfg.testMode);

    function GM_getValue(k, def) {
        try {
            const v = localStorage.getItem("rw_" + k);
            return v === null ? def : JSON.parse(v);
        } catch (_) { return def; }
    }
    function GM_setValue(k, val) {
        try { localStorage.setItem("rw_" + k, JSON.stringify(val)); } catch (_) {}
    }

    function reportWorkerStatus(st, msg = "") {
        try {
            chrome.runtime.sendMessage({
                type: "WORKER_STATUS",
                payload: { state: st, msg: String(msg || ""), done: doneCount, slot: slotNum, ts: Date.now() }
            }, () => { void chrome.runtime.lastError; });
        } catch (_) {}
    }

    let doneCount = Number(GM_getValue("rw_done_count", 0) || 0);

    if (location.hostname.includes("accounts.google.com")) {
        reportWorkerStatus("logged_out", "Google login required");
        setInterval(() => reportWorkerStatus("logged_out", "Google login required"), 4000);
        return;
    }

    let renderUrl = String(cfg.renderUrl || GM_getValue("rw_render_url", "") || "").replace(/\/+$/, "");
    let extToken = String(cfg.extToken || GM_getValue("rw_ext_token", "1573") || "");
    let imgTimeoutSec = Math.max(15, Math.min(120, Number(cfg.imgTimeoutSec || 25)));
    let isListening = isTestMode ? false : (cfg.autoStart ? true : Boolean(GM_getValue("rw_listening", false)));
    let busy = false;
    let isWorkingTask = false;
    let turnsInChat = 0;
    let consecutiveSoftErrs = 0;
    let pausedByLimitMsg = "";
    let noInputSince = 0;

    const WAKE_IDLE_GRACE_MS = 45000;
    let wakeGraceUntil = Number(GM_getValue("rw_wake_until", 0) || 0);
    const refBlobCache = new Map();

    function extendWakeGrace(ms = WAKE_IDLE_GRACE_MS) {
        wakeGraceUntil = Date.now() + ms;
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

    let wakeLockSentinel = null, wakeLockPending = false;
    async function ensureWakeLock() {
        if (!shouldKeepScreenAwake()) {
            if (wakeLockSentinel) { try { await wakeLockSentinel.release(); } catch (_) {} wakeLockSentinel = null; }
            return;
        }
        if (!("wakeLock" in navigator) || document.visibilityState !== "visible") return;
        if (wakeLockPending || (wakeLockSentinel && !wakeLockSentinel.released)) return;
        wakeLockPending = true;
        try {
            wakeLockSentinel = await navigator.wakeLock.request("screen");
            wakeLockSentinel.addEventListener("release", () => { wakeLockSentinel = null; });
        } catch (_) {} finally { wakeLockPending = false; }
    }

    function applyAntiZoomLock() {
        try {
            if (window.innerWidth <= 650) {
                const desired = "width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no";
                let meta = document.querySelector('meta[name="viewport"]');
                if (!meta) {
                    meta = document.createElement("meta");
                    meta.name = "viewport";
                    meta.content = desired;
                    (document.head || document.documentElement).appendChild(meta);
                } else if (meta.content !== desired) meta.content = desired;
            }
        } catch (_) {}
    }

    async function dismissAnyOverlay() {
        const hasOverlay = document.querySelector('.cdk-overlay-backdrop, .mat-mdc-menu-panel, [role="menu"], .sidenav-backdrop');
        if (!hasOverlay) return;
        try {
            const escEv = new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true });
            document.dispatchEvent(escEv);
            document.body.dispatchEvent(escEv);
        } catch (_) {}
        const bd = document.querySelector(".cdk-overlay-backdrop, .sidenav-backdrop");
        if (bd) { try { bd.click(); } catch (_) {} }
        await sleep(150);
    }

    function blobToBase64Parts(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => {
                const dataUrl = String(reader.result || "");
                const idx = dataUrl.indexOf(",");
                resolve({ base64: idx >= 0 ? dataUrl.slice(idx + 1) : "", type: blob.type || "image/jpeg" });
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
        let bodyKind = "none", bodyData = null;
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
                } else bodyData.push({ key, isBlob: false, value: String(val) });
            }
        } else if (data !== null && data !== undefined) {
            bodyKind = "raw";
            bodyData = String(data);
        }

        return new Promise((resolve, reject) => {
            chrome.runtime.sendMessage(
                { type: "GM_FETCH", method, url, headers: finalHeaders, bodyKind, bodyData, responseType, timeout },
                (res) => {
                    if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message || "Extension error"));
                    if (!res || !res.ok) return reject(new Error((res && res.error) || "Network error"));
                    if (res.isBlob) resolve({ status: res.status, response: base64ToBlobLocal(res.base64, res.mime || "image/jpeg") });
                    else resolve({ status: res.status, responseText: res.responseText || "" });
                }
            );
        });
    }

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

    async function extractImageBlob(imgEl) {
        const src = imgEl.src || "";
        if (src.startsWith("blob:") || src.startsWith("data:")) {
            try {
                const canvas = document.createElement("canvas");
                canvas.width = imgEl.naturalWidth;
                canvas.height = imgEl.naturalHeight;
                canvas.getContext("2d").drawImage(imgEl, 0, 0);
                return await canvasToJpegBlob(canvas, 0.94);
            } catch (_) {}
            const r = await fetch(src);
            return await r.blob();
        }
        try {
            const res = await gmRequest({ method: "GET", url: src, responseType: "blob", timeout: 45000, includeAuth: false });
            if (res.status === 200 && res.response) return res.response;
        } catch (_) {}
        const canvas = document.createElement("canvas");
        canvas.width = imgEl.naturalWidth;
        canvas.height = imgEl.naturalHeight;
        canvas.getContext("2d").drawImage(imgEl, 0, 0);
        return await canvasToJpegBlob(canvas, 0.94);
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

    async function fetchRefBlobCached(refItem) {
        const cacheKey = refItem.cache_key || refItem.url;
        if (refBlobCache.has(cacheKey)) return refBlobCache.get(cacheKey);
        const res = await gmRequest({ method: "GET", url: refItem.url, responseType: "blob", timeout: 45000, includeAuth: false });
        if (res.status !== 200 || !res.response) throw new Error(`Ref fetch failed (${res.status})`);
        if (refBlobCache.size >= 20) refBlobCache.delete(refBlobCache.keys().next().value);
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
                const sRatio = (img.naturalWidth || img.width) / (img.naturalHeight || img.height);
                const dRatio = tileW / tileH;
                let sx = 0, sy = 0, sw = img.naturalWidth || img.width, sh = img.naturalHeight || img.height;
                if (sRatio > dRatio) { sw = sh * dRatio; sx = ((img.naturalWidth || img.width) - sw) / 2; }
                else { sh = sw / dRatio; sy = ((img.naturalHeight || img.height) - sh) / 2; }
                ctx.drawImage(img, sx, sy, sw, sh, x, y, tileW, tileH);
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
                    timeout: 45000,
                    includeAuth: false,
                });
                if (res.status >= 200 && res.status < 300) return true;
                lastErr = "R2 HTTP " + res.status;
            } catch (e) { lastErr = e.message || "Network error"; }
            await sleep(400);
        }
        throw new Error(lastErr || "R2 PUT failed");
    }

    const INPUT_SELECTORS = [
        '.ql-editor[contenteditable="true"]',
        'rich-textarea [contenteditable="true"]',
        'div[contenteditable="true"][role="textbox"]',
        'input-area-v2 [contenteditable="true"]',
    ];

    function isVisibleEl(el) {
        if (!el || el.disabled || el.getAttribute("aria-disabled") === "true") return false;
        const st = getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 4 && r.height > 4;
    }

    function findInputBox() {
        for (const sel of INPUT_SELECTORS) {
            for (const n of document.querySelectorAll(sel)) {
                if (isVisibleEl(n)) return n;
            }
        }
        return null;
    }

    function getInputBoxContainer(inputEl) {
        if (!inputEl) return document.querySelector('input-area-v2, input-area, .input-area-container') || null;
        return inputEl.closest('input-area-v2, input-area, .input-area-container, fieldset, form') || inputEl.parentElement || inputEl;
    }

    function findEnabledSendBtn(inputEl = null) {
        const box = getInputBoxContainer(inputEl || findInputBox());
        if (!box) return null;
        const isSafe = (n) => isVisibleEl(n) && !n.closest("conversations-list, .conversations-container, mat-sidenav, side-nav, #rw-pill, #rw-box");

        for (const sel of ['button.send-button:not(.stop)', 'button[data-test-id*="send" i]:not(.stop)', 'button[aria-label*="Send" i]:not(.stop)']) {
            for (const n of box.querySelectorAll(sel)) {
                if (isSafe(n)) return n;
            }
        }
        for (const b of box.querySelectorAll("button")) {
            if (!isSafe(b)) continue;
            const ic = b.querySelector("mat-icon");
            if (!ic) continue;
            const iconName = (ic.getAttribute("fonticon") || ic.getAttribute("data-mat-icon-name") || ic.textContent || "").trim().toLowerCase();
            if (iconName === "send" || iconName === "arrow_upward") return b;
        }
        return null;
    }

    function isPromoOrLogoImage(im) {
        const src = String(im.src || "").toLowerCase();
        if (!src) return true;
        if (src.includes("gstatic.com") || src.includes("data:image/svg") || src.includes("sparkle") || src.includes("logo") || src.includes("avatar")) return true;
        return Boolean(im.closest("input-area-v2, .input-area-container, #rw-box, user-query, bard-avatar, [class*='upsell'], [class*='promo']"));
    }

    function getRawResponseImages() {
        return Array.from(document.querySelectorAll("model-response img, .response-container img, generated-image img, single-image img")).filter((im) => !isPromoOrLogoImage(im));
    }

    function getGeneratedImages() {
        return getRawResponseImages().filter((im) => im.complete && im.naturalWidth >= 200 && im.naturalHeight >= 200);
    }

    function isGeminiGenerating() {
        return !!document.querySelector('button.send-button.stop, button[aria-label="Stop response"], button[aria-label="Stop generating"]');
    }

    async function clickStopIfGenerating() {
        const stopBtn = document.querySelector('button.send-button.stop, button[aria-label="Stop response"], button[aria-label="Stop generating"]');
        if (stopBtn) {
            try { stopBtn.click(); } catch (_) {}
            for (let i = 0; i < 6; i++) {
                await sleep(200);
                if (!isGeminiGenerating()) break;
            }
        }
    }

    function countInputAttachments(container) {
        if (!container) return 0;
        return container.querySelectorAll('uploader-file-preview, .file-preview-container, [data-test-id*="file-preview"], img[src^="blob:"]').length;
    }

    async function removeAttachmentsInComposer(container) {
        if (!container) return;
        for (const b of container.querySelectorAll('uploader-file-preview button, [data-test-id*="file-preview"] button, button[aria-label*="Remove" i], button[aria-label*="Delete" i]')) {
            try { b.click(); } catch (_) {}
        }
        await sleep(250);
    }

    // চ্যাট খালি করার ফাস্ট ফাংশন (পেজ রিফ্রেশ বা লম্বা খোঁজাখুঁজি ছাড়াই ৫–১০ মিলিসেকেন্ডে টেক্সট ও অ্যাটাচমেন্ট সাফ করে)
    async function quickCleanComposer() {
        const inputEl = findInputBox();
        if (!inputEl) return;
        const container = getInputBoxContainer(inputEl);
        if (countInputAttachments(container) > 0) {
            await removeAttachmentsInComposer(container);
        }
        try {
            const p = inputEl.querySelector("p") || inputEl;
            p.textContent = "";
            inputEl.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
        } catch (_) {}
    }

    function findVisibleNewChatBtn() {
        const candidates = Array.from(document.querySelectorAll(
            'button[data-test-id*="new-chat"], a[data-test-id*="new-chat"], [data-test-id="new-chat-button"] button, [data-test-id="new-chat-button"] a, side-nav-action-button button, a[href="/app"]'
        ));
        let found = candidates.find((n) => isVisibleEl(n) && !n.closest("#rw-pill, #rw-box"));
        if (found) return found;
        return Array.from(document.querySelectorAll('button, a')).find((b) => {
            if (!isVisibleEl(b) || b.closest("#rw-pill, #rw-box")) return false;
            const txt = (b.innerText || "").trim().toLowerCase();
            return txt === "new chat" || txt.startsWith("new chat") || Boolean(b.querySelector('mat-icon[fonticon="edit_square"]'));
        }) || null;
    }

    // হালকা এবং নন-ব্লকিং নিউ চ্যাট (না পারলে রিফ্রেশ ছাড়া চ্যাটেই কনটিনিউ করে)
    async function fastPrepareChat() {
        await dismissAnyOverlay();
        await clickStopIfGenerating();
        await quickCleanComposer();

        // ৫ সিনের বেশি হলে তবেই একবার নিউ চ্যাট বাটন মারে
        if (turnsInChat >= 5) {
            const btn = findVisibleNewChatBtn();
            if (btn) {
                try {
                    btn.click();
                    turnsInChat = 0;
                    await sleep(400);
                } catch (_) {}
            }
        }
    }

    async function attachImageToGemini(inputEl, blob, filename) {
        const container = getInputBoxContainer(inputEl);
        const beforeCount = countInputAttachments(container);

        const ab = await blob.arrayBuffer();
        const pBlob = new pageWin.Blob([new pageWin.Uint8Array(ab)], { type: "image/jpeg" });
        const pFile = new pageWin.File([pBlob], filename, { type: "image/jpeg" });
        const dt = new pageWin.DataTransfer();
        dt.items.add(pFile);

        const dropTarget = container.querySelector('.text-input-field, .ql-editor') || inputEl;
        for (const ev of ["dragenter", "dragover", "drop"]) {
            dropTarget.dispatchEvent(new pageWin.DragEvent(ev, { bubbles: true, cancelable: true, dataTransfer: dt }));
        }

        const start = Date.now();
        while (Date.now() - start < 8000) {
            if (countInputAttachments(container) > beforeCount) {
                // আপলোড স্পিনার না থাকলে রেডি
                if (!container.querySelector('mat-progress-spinner, mat-spinner, [role="progressbar"]')) {
                    await sleep(300);
                    return;
                }
            }
            await sleep(180);
        }
    }

    async function insertPromptText(inputEl, text) {
        try {
            const p = inputEl.querySelector("p") || inputEl;
            p.textContent = text;
            inputEl.classList.remove("ql-blank");
            inputEl.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: text }));
            inputEl.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
            inputEl.dispatchEvent(new Event("change", { bubbles: true }));
        } catch (_) {}

        if (!findEnabledSendBtn(inputEl)) {
            try {
                inputEl.focus({ preventScroll: true });
                document.execCommand("selectAll", false, null);
                document.execCommand("insertText", false, text);
            } catch (_) {}
        }
    }

    function getActiveResponseText(prevCount) {
        const resps = document.querySelectorAll("model-response, .response-container");
        return resps.length > prevCount ? (resps[resps.length - 1].innerText || "").trim() : "";
    }

    async function executeRemoteTask(task) {
        applyAntiZoomLock();
        ensureWakeLock();

        await fastPrepareChat();

        const inputEl = findInputBox();
        if (!inputEl) throw new Error("Gemini input box not found");

        setStatus(`শুরু: ${task.label}`);
        addLog(`▶ কাজ শুরু (Slot #${slotNum || '-'}): ${task.label}`);

        if (task.has_ref) {
            if (Array.isArray(task.refs) && task.refs.length === 1) {
                setStatus(`Ref লোড হচ্ছে...`);
                const refBlob = await fetchRefBlobCached(task.refs[0]);
                await attachImageToGemini(inputEl, refBlob, "reference.jpg");
            } else if (Array.isArray(task.refs) && task.refs.length >= 2) {
                setStatus(`Collage তৈরি হচ্ছে...`);
                const collageBlob = await buildLabeledCollageBlob(task.refs);
                await attachImageToGemini(inputEl, collageBlob, "reference_collage.jpg");
            }
        }

        let finalPrompt = String(task.prompt || "");
        if (task.expect_image && !/DO NOT generate a video/i.test(finalPrompt)) {
            finalPrompt = "Generate a single static still image illustration (DO NOT generate a video). " + finalPrompt;
        }

        await insertPromptText(inputEl, finalPrompt);
        await sleep(250);

        const prevImgs = getGeneratedImages();
        const prevSrcSet = new Set(prevImgs.map((im) => im.src));
        const prevRespCount = document.querySelectorAll("model-response, .response-container").length;

        let sendBtn = findEnabledSendBtn(inputEl);
        if (!sendBtn) {
            const startW = Date.now();
            while (Date.now() - startW < 4000) {
                sendBtn = findEnabledSendBtn(inputEl);
                if (sendBtn) break;
                await sleep(150);
            }
        }

        if (!sendBtn) {
            turnsInChat = 99;
            throw new Error("Send বাটন এভেইলেবল হয়নি");
        }

        sendBtn.click();
        turnsInChat++;

        const maxWaitMs = task.expect_image ? (imgTimeoutSec * 1000) : 60000;
        const start = Date.now();

        while (true) {
            if (!isListening) throw new Error("Worker stopped");

            const elapsedMs = Date.now() - start;
            const elapsed = Math.floor(elapsedMs / 1000);
            if (elapsedMs >= maxWaitMs) break;

            setStatus(`বানাচ্ছে (${elapsed}/${imgTimeoutSec}s): ${task.label}`);
            reportWorkerStatus("working", `${task.label} (${elapsed}s)`);

            const generating = isGeminiGenerating();
            const lastTxt = getActiveResponseText(prevRespCount);

            if (/reached your limit|generation limit|too many requests|verify you're not a robot/i.test(lastTxt)) {
                const err = new Error("Gemini লিমিট এসেছে");
                err.isLimit = true;
                throw err;
            }

            if (/something went wrong|try your request again|an error occurred/i.test(lastTxt)) {
                await clickStopIfGenerating();
                consecutiveSoftErrs++;
                if (consecutiveSoftErrs >= 4) {
                    const err = new Error("Gemini বারবার এরর দিচ্ছে");
                    err.isLimit = true;
                    throw err;
                }
                await sleep(1500);
                throw new Error("Gemini সাময়িক এরর — রিট্রাই");
            }

            if (task.expect_image) {
                const currImgs = getGeneratedImages();
                const newImgs = currImgs.filter((im) => !prevSrcSet.has(im.src));
                const targetImg = newImgs.length > 0 ? newImgs[newImgs.length - 1] : null;

                if (targetImg && !generating) {
                    setStatus(`ছবি পাওয়া গেছে!`);
                    await sleep(400);

                    const rawBlob = await extractImageBlob(targetImg);
                    let uploadedDirect = false;
                    let styleAnchorUploaded = false;

                    if (task.upload_url) {
                        try {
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
                            addLog(`⚠️ Direct R2 ব্যর্থ, ফলব্যাক...`);
                        }
                    }

                    if (uploadedDirect) {
                        await gmRequest({
                            method: "POST",
                            url: `${renderUrl}/api/ext/submit`,
                            headers: { "Content-Type": "application/json" },
                            data: JSON.stringify({
                                task_id: task.task_id,
                                r2_uploaded: true,
                                style_anchor_uploaded: styleAnchorUploaded,
                                slot: slotNum,
                            }),
                            timeout: 25000,
                        });
                    } else {
                        const fd = new FormData();
                        fd.append("task_id", task.task_id);
                        fd.append("image", rawBlob, "out.jpg");
                        await gmRequest({ method: "POST", url: `${renderUrl}/api/ext/submit`, data: fd, timeout: 50000 });
                    }

                    consecutiveSoftErrs = 0;
                    doneCount++;
                    GM_setValue("rw_done_count", doneCount);
                    addLog(`✅ সম্পন্ন (${elapsed}s): ${task.label}`);
                    reportWorkerStatus("task_done", task.label);
                    return;
                }
            }
            await sleep(450);
        }

        await clickStopIfGenerating();
        throw new Error(`Timeout (${imgTimeoutSec}s) — রিট্রাই`);
    }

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
            if (isTestMode) {
                pillEl.textContent = `🧪 ${txt.slice(0, 24)}`;
                pillEl.style.borderColor = "#38bdf8";
                pillEl.style.color = "#38bdf8";
            } else if (!isListening) {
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
        while (logNode.children.length > 30) logNode.lastChild.remove();
    }

    function mountWorkerUI() {
        applyAntiZoomLock();
        ensureWakeLock();
        if (document.getElementById("rw-pill") || !document.body) return;

        pillEl = el("button", "position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#0f172a;color:#4ade80;border:2px solid #22c55e;border-radius:99px;padding:8px 18px;font-weight:700;font-size:13px;font-family:system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.4);cursor:pointer;white-space:nowrap;");
        pillEl.id = "rw-pill";

        boxEl = el("div", "display:none;position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:2147483647;width:min(90vw,380px);max-height:80vh;overflow-y:auto;background:#0f172a;color:#e2e8f0;border:2px solid #38bdf8;border-radius:14px;padding:14px;font-family:system-ui,sans-serif;box-sizing:border-box;");
        boxEl.id = "rw-box";

        const slotTag = slotNum > 0 ? `Slot #${slotNum} ${slotName}` : "Cloud Ext";
        const hdr = el("div", "display:flex;align-items:center;margin-bottom:10px;");
        hdr.appendChild(el("b", "color:#38bdf8;font-size:14px;", `Fast Worker v2.19 (${slotTag})`));
        const closeBtn = el("button", "margin-left:auto;background:#1e293b;color:#cbd5e1;border:1px solid #475569;border-radius:6px;padding:4px 10px;cursor:pointer;font-weight:700;font-size:12px;", "Close");
        hdr.appendChild(closeBtn);
        boxEl.appendChild(hdr);

        statusNode = el("div", "font-size:12.5px;color:#38bdf8;font-weight:600;margin-bottom:8px;", "Ready");
        logNode = el("div", "max-height:120px;overflow-y:auto;background:#020617;padding:6px;border-radius:6px;font-size:11.5px;color:#94a3b8;border:1px solid #1e293b;");

        pillEl.onclick = () => { pillEl.style.display = "none"; boxEl.style.display = "block"; };
        closeBtn.onclick = () => { boxEl.style.display = "none"; pillEl.style.display = "block"; };

        boxEl.appendChild(statusNode);
        boxEl.appendChild(logNode);
        document.body.appendChild(pillEl);
        document.body.appendChild(boxEl);
        setStatus(isTestMode ? "Testing..." : (isListening ? `Listening (Done: ${doneCount})` : "Stopped"));
    }

    async function pollTestMode() {
        if (!isTestMode) return;
        const signInNode = document.querySelector('a[href*="accounts.google.com/ServiceLogin"], a[href*="ServiceLogin"], button[data-action="sign in"]');
        if (findInputBox() && !signInNode) {
            await sleep(500);
            setStatus("Test OK!");
            reportWorkerStatus("test_ok", "Gemini ready");
            return;
        }
        if (!noInputSince) noInputSince = Date.now();
        if (signInNode && Date.now() - noInputSince > 6000) {
            setStatus("Logged Out!");
            reportWorkerStatus("logged_out", "Sign-in required");
        }
    }

    async function pollOnce() {
        if (isTestMode) { await pollTestMode(); return; }
        if (!isListening || busy || !renderUrl) return;
        await ensureWakeLock();
        busy = true;
        try {
            if (!findInputBox()) {
                const signInNode = document.querySelector('a[href*="accounts.google.com/ServiceLogin"], a[href*="ServiceLogin"], button[data-action="sign in"]');
                if (signInNode) {
                    if (!noInputSince) noInputSince = Date.now();
                    if (Date.now() - noInputSince > 10000) {
                        setStatus("❌ Gmail লগআউট");
                        reportWorkerStatus("logged_out", "Gemini sign-in required");
                    }
                } else {
                    noInputSince = 0;
                    setStatus("বক্স লোড হচ্ছে...");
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
                    reportWorkerStatus("working", data.task.label || "Running");
                    try {
                        await executeRemoteTask(data.task);
                    } catch (taskErr) {
                        turnsInChat = 99;
                        addLog(`❌ ${taskErr.message}`);
                        setStatus(`Err: ${taskErr.message}`);

                        const doSwitch = Boolean(taskErr.isLimit && hasOtherSlots);
                        if (taskErr.isLimit) {
                            pausedByLimitMsg = taskErr.message;
                            clearWakeGrace();
                            reportWorkerStatus("paused_limit", pausedByLimitMsg);
                        }

                        try {
                            await gmRequest({
                                method: "POST",
                                url: `${renderUrl}/api/ext/fail`,
                                headers: { "Content-Type": "application/json" },
                                data: JSON.stringify({
                                    task_id: data.task.task_id,
                                    error: taskErr.message,
                                    pause_job: Boolean(taskErr.isLimit && !doSwitch),
                                    switch_retry: doSwitch,
                                }),
                            });
                        } catch (_) {}
                    } finally {
                        isWorkingTask = false;
                        if (!pausedByLimitMsg) extendWakeGrace(WAKE_IDLE_GRACE_MS);
                    }
                } else {
                    if (pausedByLimitMsg) {
                        clearWakeGrace();
                        setStatus(`Paused: Limit`);
                        reportWorkerStatus("paused_limit", pausedByLimitMsg);
                    } else {
                        reportWorkerStatus("idle", "No task");
                        setStatus(`Ready / Idle (${doneCount})`);
                    }
                }
            }
        } catch (e) {
            setStatus("Poll: " + (e.message || "Network"));
        } finally {
            busy = false;
        }
    }

    applyAntiZoomLock();
    setInterval(pollOnce, isTestMode ? 1000 : 1500);
    setTimeout(pollOnce, 800);
    mountWorkerUI();
})();
