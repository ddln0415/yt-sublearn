/**
 * Runs in page MAIN world — player APIs, timedtext intercept, caption fetch.
 */
(function () {
  if (window.__sublearnInjected) return;
  window.__sublearnInjected = true;

  let capturedCaption = null; // { text, url, at }

  // --- Intercept timedtext (player requests include pot= when needed) ---
  function maybeCapture(url, text) {
    if (!url || !text || text.length < 20) return;
    const u = String(url);
    if (!u.includes("timedtext") && !u.includes("/api/timedtext")) return;
    // ignore list-only
    if (u.includes("type=list")) return;
    capturedCaption = { text, url: u, at: Date.now() };
    window.postMessage(
      {
        source: "sublearn-page",
        type: "TIMEDTEXT_CAPTURED",
        bytes: text.length,
      },
      "*"
    );
  }

  try {
    const origFetch = window.fetch;
    if (typeof origFetch === "function") {
      window.fetch = async function (...args) {
        const res = await origFetch.apply(this, args);
        try {
          const req = args[0];
          const url =
            typeof req === "string"
              ? req
              : req && req.url
                ? req.url
                : String(req || "");
          if (String(url).includes("timedtext")) {
            const clone = res.clone();
            clone.text().then((t) => maybeCapture(url, t)).catch(() => {});
          }
        } catch (_) {}
        return res;
      };
    }
  } catch (_) {}

  try {
    const OrigXHR = window.XMLHttpRequest;
    if (OrigXHR) {
      const open = OrigXHR.prototype.open;
      const send = OrigXHR.prototype.send;
      OrigXHR.prototype.open = function (method, url, ...rest) {
        this.__slUrl = url;
        return open.call(this, method, url, ...rest);
      };
      OrigXHR.prototype.send = function (...args) {
        this.addEventListener("load", function () {
          try {
            if (this.__slUrl && String(this.__slUrl).includes("timedtext")) {
              maybeCapture(this.__slUrl, this.responseText || "");
            }
          } catch (_) {}
        });
        return send.apply(this, args);
      };
    }
  } catch (_) {}

  function getPlayer() {
    return (
      document.getElementById("movie_player") ||
      document.querySelector(".html5-video-player")
    );
  }

  function getPlayerResponse() {
    try {
      const player = getPlayer();
      if (player && typeof player.getPlayerResponse === "function") {
        const pr = player.getPlayerResponse();
        if (pr?.captions) return pr;
      }
    } catch (_) {}

    try {
      if (window.ytInitialPlayerResponse?.captions) {
        return window.ytInitialPlayerResponse;
      }
    } catch (_) {}

    try {
      const scripts = document.querySelectorAll("script");
      for (const s of scripts) {
        const t = s.textContent || "";
        if (!t.includes("ytInitialPlayerResponse")) continue;
        const pr = extractJsonAssign(t, "ytInitialPlayerResponse");
        if (pr?.captions) return pr;
      }
    } catch (_) {}

    return null;
  }

  function extractJsonAssign(source, varName) {
    const marker = varName;
    let idx = source.indexOf(marker);
    while (idx !== -1) {
      let i = idx + marker.length;
      while (/\s/.test(source[i])) i++;
      if (source[i] !== "=") {
        idx = source.indexOf(marker, idx + 1);
        continue;
      }
      i++;
      while (/\s/.test(source[i])) i++;
      if (source[i] !== "{") {
        idx = source.indexOf(marker, idx + 1);
        continue;
      }
      const json = sliceBalancedObject(source, i);
      if (!json) return null;
      try {
        return JSON.parse(json);
      } catch {
        idx = source.indexOf(marker, idx + 1);
      }
    }
    return null;
  }

  function sliceBalancedObject(str, start) {
    let depth = 0;
    let inStr = false;
    let quote = "";
    let escape = false;
    for (let i = start; i < str.length; i++) {
      const ch = str[i];
      if (inStr) {
        if (escape) escape = false;
        else if (ch === "\\") escape = true;
        else if (ch === quote) inStr = false;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inStr = true;
        quote = ch;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) return str.slice(start, i + 1);
      }
    }
    return null;
  }

  function listCaptionTracks() {
    const pr = getPlayerResponse();
    const tracks =
      pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    return tracks.map((t) => ({
      baseUrl: t.baseUrl,
      languageCode: t.languageCode || "",
      name: t.name?.simpleText || t.name?.runs?.[0]?.text || t.languageCode || "",
      kind: t.kind || "",
      vssId: t.vssId || "",
      isTranslatable: !!t.isTranslatable,
    }));
  }

  function getVideoId() {
    try {
      const player = getPlayer();
      if (player?.getVideoData) {
        const d = player.getVideoData();
        if (d?.video_id) return d.video_id;
      }
    } catch (_) {}
    const m = location.href.match(/[?&]v=([^&]+)/);
    if (m) return m[1];
    const s = location.pathname.match(/\/shorts\/([^/?]+)/);
    return s ? s[1] : "";
  }

  function appendFmt(baseUrl, fmt) {
    if (!baseUrl) return baseUrl;
    if (baseUrl.includes("fmt=")) return baseUrl;
    return baseUrl + (baseUrl.includes("?") ? "&" : "?") + "fmt=" + fmt;
  }

  async function fetchCaptionText(baseUrl) {
    const clean = (baseUrl || "")
      .replace(/\\u0026/g, "&")
      .replace(/&amp;/g, "&");
    const urls = [appendFmt(clean, "json3"), clean];
    let lastErr = "";
    for (const url of urls) {
      try {
        const res = await fetch(url, { credentials: "include" });
        if (!res.ok) {
          lastErr = `HTTP ${res.status}`;
          continue;
        }
        const text = await res.text();
        if (text && text.length > 10) {
          maybeCapture(url, text);
          return {
            ok: true,
            text,
            contentType: res.headers.get("content-type") || "",
          };
        }
        lastErr = "empty body";
      } catch (e) {
        lastErr = String(e);
      }
    }
    return { ok: false, error: lastErr || "fetch failed" };
  }

  function enableCaptions(lang = "en") {
    try {
      const player = getPlayer();
      if (!player) return false;
      if (typeof player.loadModule === "function") {
        try {
          player.loadModule("captions");
        } catch (_) {}
      }
      // Try setOption track
      if (typeof player.setOption === "function") {
        try {
          player.setOption("captions", "track", { languageCode: lang });
        } catch (_) {
          try {
            player.setOption("captions", "track", { languageCode: "en", kind: "asr" });
          } catch (__) {}
        }
      }
      // Toggle CC button if present
      const btn = document.querySelector(".ytp-subtitles-button");
      if (btn && btn.getAttribute("aria-pressed") === "false") {
        btn.click();
      }
      return true;
    } catch {
      return false;
    }
  }

  window.addEventListener("message", async (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== "sublearn-content") return;

    if (data.type === "GET_CAPTION_TRACKS") {
      window.postMessage(
        {
          source: "sublearn-page",
          type: "CAPTION_TRACKS",
          requestId: data.requestId,
          videoId: getVideoId(),
          tracks: listCaptionTracks(),
          hasPlayer: !!getPlayer(),
          hasPlayerResponse: !!getPlayerResponse(),
        },
        "*"
      );
    }

    if (data.type === "FETCH_CAPTION") {
      const result = await fetchCaptionText(data.baseUrl || "");
      window.postMessage(
        {
          source: "sublearn-page",
          type: "CAPTION_TEXT",
          requestId: data.requestId,
          ...result,
        },
        "*"
      );
    }

    if (data.type === "ENABLE_CAPTIONS") {
      const ok = enableCaptions(data.lang || "en");
      window.postMessage(
        {
          source: "sublearn-page",
          type: "CAPTIONS_ENABLED",
          requestId: data.requestId,
          ok,
        },
        "*"
      );
    }

    if (data.type === "GET_CAPTURED_CAPTION") {
      window.postMessage(
        {
          source: "sublearn-page",
          type: "CAPTURED_CAPTION",
          requestId: data.requestId,
          ok: !!(capturedCaption && capturedCaption.text),
          text: capturedCaption?.text || "",
          url: capturedCaption?.url || "",
        },
        "*"
      );
    }

    if (data.type === "PING") {
      window.postMessage(
        {
          source: "sublearn-page",
          type: "PONG",
          requestId: data.requestId,
          videoId: getVideoId(),
        },
        "*"
      );
    }
  });

  window.postMessage({ source: "sublearn-page", type: "INJECTED_READY" }, "*");
})();
