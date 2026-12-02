function bufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBlob(base64, contentType = "application/octet-stream") {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: contentType });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;

  if (msg.type === "WORKER_STATUS") {
    fetch("http://127.0.0.1:18765/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(msg.payload || {})
    }).catch(() => {});
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "GM_FETCH") {
    (async () => {
      const controller = new AbortController();
      const timeoutMs = msg.timeout || 45000;
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const opts = {
          method: msg.method || "GET",
          headers: msg.headers || {},
          signal: controller.signal
        };

        if (msg.bodyKind === "blob" && msg.bodyData) {
          opts.body = base64ToBlob(msg.bodyData.base64, msg.bodyData.type || "image/jpeg");
        } else if (msg.bodyKind === "formdata" && Array.isArray(msg.bodyData)) {
          const fd = new FormData();
          for (const item of msg.bodyData) {
            if (item.isBlob) {
              const b = base64ToBlob(item.base64, item.type || "image/jpeg");
              fd.append(item.key, b, item.filename || "file.jpg");
            } else {
              fd.append(item.key, item.value);
            }
          }
          opts.body = fd;
        } else if (msg.bodyKind === "raw" && msg.bodyData !== null && msg.bodyData !== undefined) {
          opts.body = msg.bodyData;
        }

        const res = await fetch(msg.url, opts);
        if (msg.responseType === "blob") {
          const ab = await res.arrayBuffer();
          const mime = res.headers.get("content-type") || "image/jpeg";
          sendResponse({
            ok: true,
            status: res.status,
            isBlob: true,
            mime,
            base64: bufferToBase64(ab)
          });
        } else {
          const text = await res.text();
          sendResponse({
            ok: true,
            status: res.status,
            isBlob: false,
            responseText: text
          });
        }
      } catch (err) {
        const errMsg = err && err.name === "AbortError" ? "Request timeout" : (err.message || "Network error");
        sendResponse({ ok: false, error: errMsg });
      } finally {
        clearTimeout(timer);
      }
    })();
    return true;
  }

  return false;
});
