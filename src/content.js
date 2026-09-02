/**
 * SubLearn — content script (ISOLATED world)
 * Dual bilingual subtitles on YouTube + word lookup + auto-pause + panel.
 */
(function () {
  "use strict";

  // From shared.js / captions-parse.js (classic content scripts, same world)
  const DEFAULT_SETTINGS = SL_DEFAULT_SETTINGS;
  const stemFallbacks = slStemFallbacks;
  const cleanWordToken = typeof slCleanWord === "function" ? slCleanWord : (w) =>
    String(w || "").toLowerCase().replace(/[^a-z'-]/gi, "");
  const isHardWordToken = typeof slIsHardWord === "function" ? slIsHardWord : null;
  const escapeHtml = slEscapeHtml;
  const escapeAttr = slEscapeAttr;
  const formatTime = slFormatTime;
  const scoreCaptionTrack = slScoreCaptionTrack;
  const appendFmtSafe = slAppendFmt;
  const {
    parseCaptionPayload,
    mergeShortCues,
    assignWordTimings,
    getTracksFromDomScripts,
    cueTextFingerprint,
  } = SLCaptions;

  const STATE = {
    settings: null,
    videoId: "",
    cues: [], // { start, end, text, translation }
    activeIndex: -1,
    loading: false,
    loadToken: 0,
    panelOpen: false,
    lastAutoPauseIndex: -1,
    lastActiveWordIdx: -1,
    lastActiveGroupIdx: -1,
    dictCache: new Map(),
    pageReady: false,
    vocabWords: new Set(),
    tickerRunning: false,
    /** @type {{ start: number, end: number } | null} AB loop on current sentence */
    sentenceLoop: null,
  };

  // ---------- utilities ----------
  function $(sel, root = document) {
    return root.querySelector(sel);
  }
  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }
  function send(msg, timeoutMs = 8000) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve({ ok: false, error: "timeout" });
        }
      }, timeoutMs);

      try {
        chrome.runtime.sendMessage(msg, (res) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            if (chrome.runtime.lastError) {
              resolve({ ok: false, error: chrome.runtime.lastError.message });
            } else {
              resolve(res || { ok: false });
            }
          }
        });
      } catch (e) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ ok: false, error: String(e) });
        }
      }
    });
  }

  function getVideoId() {
    const u = new URL(location.href);
    if (u.pathname === "/watch") return u.searchParams.get("v") || "";
    const m = u.pathname.match(/\/shorts\/([^/?]+)/);
    return m ? m[1] : "";
  }

    // 缓存 videoEl 引用，避免高频 timeupdate 时频繁执行多重 querySelector
    let cachedVideoEl = null;

    function getVideoEl() {
      if (cachedVideoEl && document.body.contains(cachedVideoEl)) {
        return cachedVideoEl;
      }
      cachedVideoEl = (
        document.querySelector("#movie_player video.html5-main-video") ||
        document.querySelector("#movie_player video") ||
        document.querySelector("ytd-player video") ||
        document.querySelector("video.html5-main-video") ||
        document.querySelector("video")
      );
      return cachedVideoEl;
    }

  // ---------- page bridge (MAIN world injected.js) ----------
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const d = event.data;
    if (!d || d.source !== "sublearn-page") return;
    if (d.type === "INJECTED_READY") STATE.pageReady = true;
  });

  function ensurePageBridge() {
    // Prefer MAIN-world content_script; also try dynamic inject as fallback
    if (document.documentElement.dataset.sublearnBridge === "1") return;
    document.documentElement.dataset.sublearnBridge = "1";
    try {
      const s = document.createElement("script");
      s.src = chrome.runtime.getURL("src/injected.js");
      s.onload = () => s.remove();
      (document.documentElement || document.head).appendChild(s);
    } catch (_) {}
  }

  function pageRequest(type, payload = {}, timeout = 5000) {
    return new Promise((resolve) => {
      const requestId = Math.random().toString(36).slice(2);
      let done = false;
      let timeoutId = 0;
      const onMsg = (event) => {
        if (event.source !== window) return;
        const d = event.data;
        if (!d || d.source !== "sublearn-page") return;
        if (d.requestId !== requestId) return;
        done = true;
        clearTimeout(timeoutId);
        window.removeEventListener("message", onMsg);
        resolve(d);
      };
      window.addEventListener("message", onMsg);
      window.postMessage(
        { source: "sublearn-content", type, requestId, ...payload },
        "*"
      );
      timeoutId = setTimeout(() => {
        if (done) return;
        window.removeEventListener("message", onMsg);
        resolve(null);
      }, timeout);
    });
  }

  async function waitForPageBridge(maxMs = 4000) {
    ensurePageBridge();
    const t0 = Date.now();
    while (Date.now() - t0 < maxMs) {
      const pong = await pageRequest("PING", {}, 400);
      if (pong?.type === "PONG" || pong?.videoId !== undefined) {
        STATE.pageReady = true;
        return true;
      }
      await sleep(150);
    }
    return false;
  }

  // Caption pure-parse lives in captions-parse.js (SLCaptions)

  async function getTracksViaTimedtextList(videoId) {
    try {
      const url = `https://www.youtube.com/api/timedtext?type=list&v=${videoId}`;
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) return [];
      const xml = await res.text();
      const parser = new DOMParser();
      const doc = parser.parseFromString(xml, "text/xml");
      return [...doc.querySelectorAll("track")].map((t) => {
        const lang = t.getAttribute("lang_code") || "";
        const name = t.getAttribute("name") || "";
        const kind = t.getAttribute("kind") || "";
        const params = new URLSearchParams({ v: videoId, lang });
        if (name) params.set("name", name);
        if (kind) params.set("kind", kind);
        return {
          baseUrl: `https://www.youtube.com/api/timedtext?${params.toString()}`,
          languageCode: lang,
          name: name || lang,
          kind,
        };
      });
    } catch (e) {
      console.warn("[SubLearn] timedtext list failed", e);
      return [];
    }
  }

  async function collectTracks(videoId) {
    // 1) MAIN world player
    await waitForPageBridge(2500);
    for (let attempt = 0; attempt < 6; attempt++) {
      const resp = await pageRequest("GET_CAPTION_TRACKS", {}, 2000);
      if (resp?.tracks?.length) {
        console.info("[SubLearn] tracks from player:", resp.tracks.length);
        return resp.tracks;
      }
      await sleep(300 + attempt * 150);
    }

    // 2) Parse DOM scripts in isolated world
    let tracks = getTracksFromDomScripts();
    if (tracks.length) {
      console.info("[SubLearn] tracks from DOM scripts:", tracks.length);
      return tracks;
    }

    // 3) timedtext list API
    tracks = await getTracksViaTimedtextList(videoId);
    if (tracks.length) {
      console.info("[SubLearn] tracks from timedtext list:", tracks.length);
      return tracks;
    }

    return [];
  }


  async function fetchCaptionsRaw(baseUrl) {
    const clean = (baseUrl || "")
      .replace(/\\u0026/g, "&")
      .replace(/&amp;/g, "&");
    if (!clean) return [];

    // Background fetch (no CORS, no URL re-encoding)
    const bg = await send({ type: "FETCH_CAPTION_URL", url: clean });
    if (bg?.ok && bg.text) {
      const cues = parseCaptionPayload(bg.text);
      if (cues.length) return cues;
    }

    // Page-context fetch (may include pot if player already attached it)
    const pageRes = await pageRequest("FETCH_CAPTION", { baseUrl: clean }, 12000);
    if (pageRes?.ok && pageRes.text) {
      const cues = parseCaptionPayload(pageRes.text);
      if (cues.length) return cues;
    }

    // Isolated-world fetch — append fmt by string only
    for (const url of [appendFmtSafe(clean, "json3"), clean]) {
      try {
        const res = await fetch(url, { credentials: "include" });
        if (!res.ok) continue;
        const text = await res.text();
        const cues = parseCaptionPayload(text);
        if (cues.length) return cues;
      } catch (e) {
        console.warn("[SubLearn] caption fetch fail", e);
      }
    }
    return [];
  }

  /** Primary path: ANDROID/IOS Innertube (avoids WEB PoToken empty body) */
  async function fetchCaptionsViaInnertube(videoId) {
    updateStatus("Innertube 拉取字幕…");
    const res = await send({
      type: "FETCH_VIDEO_CAPTIONS",
      videoId,
      preferredLang: STATE.settings?.targetLang || "en",
    });
    if (!res?.ok || !res.text) {
      console.warn("[SubLearn] innertube captions failed", res?.error);
      return { cues: [], meta: null, error: res?.error || "innertube fail" };
    }
    const cues = parseCaptionPayload(res.text);
    console.info(
      "[SubLearn] innertube ok",
      res.client,
      res.track,
      "cues",
      cues.length,
      "bytes",
      res.text.length
    );
    return {
      cues,
      meta: {
        name: res.track?.name || res.track?.languageCode || res.client,
        kind: res.track?.kind || "",
        client: res.client,
      },
      error: cues.length ? "" : "parsed 0 cues",
    };
  }

  function translationCacheFingerprint(cues) {
    const engine = STATE.settings?.translationEngine || "glm";
    const model =
      engine === "siliconflow"
        ? STATE.settings?.siliconflowModel || ""
        : engine === "gemini"
        ? STATE.settings?.geminiModel || ""
        : engine === "glm"
        ? STATE.settings?.glmModel || ""
        : "";
    return `${engine}|${model}|${cueTextFingerprint(cues)}`;
  }

  function getTranslationCacheKey(videoId) {
    const engine = STATE.settings?.translationEngine || "glm";
    const sfModel =
      engine === "siliconflow"
        ? `_${STATE.settings?.siliconflowModel || ""}`
        : engine === "gemini"
        ? `_${STATE.settings?.geminiModel || ""}`
        : engine === "glm"
        ? `_${STATE.settings?.glmModel || ""}`
        : "";
    return `tr_${engine}${sfModel}_${videoId}`;
  }

  async function loadCachedTranslations(videoId, cues) {
    try {
      const key = getTranslationCacheKey(videoId);
      const stored = await chrome.storage.local.get(key);
      const cache = stored[key];
      if (
        !cache?.translations?.length ||
        cache.fp !== translationCacheFingerprint(cues)
      ) {
        return false;
      }
      if (cache.translations.length !== cues.length) return false;
      const filledCount = cache.translations.filter(Boolean).length;
      if (filledCount < Math.max(1, cues.length * 0.3)) {
        return false;
      }
      for (let i = 0; i < cues.length; i++) {
        cues[i].translation = cache.translations[i] || "";
      }
      return true;
    } catch {
      return false;
    }
  }

  async function saveCachedTranslations(videoId, cues) {
    try {
      const key = getTranslationCacheKey(videoId);
      const translations = cues.map((c) => c.translation || "");
      // Only cache if most sentences translated
      const filled = translations.filter(Boolean).length;
      if (filled < cues.length * 0.5) return;
      await chrome.storage.local.set({
        [key]: {
          fp: translationCacheFingerprint(cues),
          translations,
          at: Date.now(),
        },
      });
      // Prune old translation caches (keep newest 30 video entries)
      pruneTranslationCache().catch(() => {});
    } catch (_) {}
  }

  /** Drop in-memory + local translation cache for current video and re-fetch. */
  async function retranslateCurrentVideo() {
    const videoId = STATE.videoId || getVideoId();
    if (!videoId) return;
    if (!STATE.cues.length) {
      await loadCuesForVideo(videoId);
      return;
    }
    for (const c of STATE.cues) c.translation = "";
    try {
      const all = await chrome.storage.local.get(null);
      const toRemove = Object.keys(all).filter((k) => k.startsWith("tr_") && k.endsWith(`_${videoId}`));
      if (toRemove.length) await chrome.storage.local.remove(toRemove);
    } catch (_) {}
    const token = ++STATE.loadToken;
    updatePanelTranslations(0, STATE.cues.length);
    if (STATE.activeIndex >= 0) renderCue(STATE.activeIndex);
    showToast("正在通过新引擎进行翻译…");
    await translateCuesProgressive(token, videoId);
  }

  async function pruneTranslationCache() {
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all).filter((k) => k.startsWith("tr_"));
    if (keys.length <= 30) return;
    const ranked = keys
      .map((k) => ({ k, at: all[k]?.at || 0 }))
      .sort((a, b) => b.at - a.at);
    const drop = ranked.slice(30).map((x) => x.k);
    if (drop.length) await chrome.storage.local.remove(drop);
  }

  function toBcp47(lang) {
    const l = String(lang || "").toLowerCase();
    if (l.startsWith("zh")) return "zh";
    if (l.startsWith("en")) return "en";
    return l.split("-")[0] || "en";
  }

  /**
   * Built-in offline AI in the page context (Translator / Gemini Nano).
   * Preferred over service worker — Chrome AI APIs are more reliable here.
   */
  async function translateBatchBuiltinLocal(texts, from, to) {
    const sourceLanguage = toBcp47(from);
    const targetLanguage = toBcp47(to);

    const TranslatorAPI =
      typeof Translator !== "undefined"
        ? Translator
        : typeof ai !== "undefined" && ai?.translator
          ? ai.translator
          : typeof window !== "undefined" && window?.ai?.translator
            ? window.ai.translator
            : typeof translation !== "undefined"
              ? translation
              : null;

    if (TranslatorAPI) {
      try {
        let avail = "readily";
        if (typeof TranslatorAPI.availability === "function") {
          avail = await TranslatorAPI.availability({ sourceLanguage, targetLanguage });
        } else if (typeof TranslatorAPI.capabilities === "function") {
          const caps = await TranslatorAPI.capabilities({ sourceLanguage, targetLanguage });
          avail = caps?.available || caps;
        }
        if (avail !== "no" && avail !== "unavailable") {
          const createOpts = {
            sourceLanguage,
            targetLanguage,
            monitor(m) {
              if (m && typeof m.addEventListener === "function") {
                m.addEventListener("downloadprogress", (e) => {
                  const p = e.total > 0 ? Number(((e.loaded / e.total) * 100).toFixed(1)) : 0;
                  console.log(`[SubLearn Content] Translator 下载进度: ${p}%`);
                });
              }
            }
          };
          const translator = typeof TranslatorAPI.create === "function"
            ? await TranslatorAPI.create(createOpts)
            : await TranslatorAPI.createTranslator(createOpts);

          const out = [];
          for (const t of texts) {
            if (!t?.trim()) {
              out.push("");
              continue;
            }
            out.push(String(await translator.translate(t)));
          }
          if (typeof translator.destroy === "function") {
            try { translator.destroy(); } catch (_) {}
          }
          return out;
        }
      } catch (e) {
        console.warn("[SubLearn Content] Translator local fail, try LanguageModel", e);
      }
    }

    const LM =
      typeof LanguageModel !== "undefined"
        ? LanguageModel
        : typeof ai !== "undefined" && ai?.languageModel
          ? ai.languageModel
          : typeof window !== "undefined" && window?.ai?.languageModel
            ? window.ai.languageModel
            : null;
    if (!LM) {
      throw new Error("Built-in AI APIs not present");
    }

    const createOpts = {
      temperature: 0.2,
      topK: 3,
      monitor(m) {
        if (m && typeof m.addEventListener === "function") {
          m.addEventListener("downloadprogress", (e) => {
            const p = e.total > 0 ? Number(((e.loaded / e.total) * 100).toFixed(1)) : 0;
            console.log(`[SubLearn Content] Gemini Nano 下载进度: ${p}%`);
          });
        }
      }
    };

    let session;
    try {
      session = await LM.create({
        ...createOpts,
        initialPrompts: [
          {
            role: "system",
            content:
              "You are a professional translator. Translate English subtitle lines to Simplified Chinese. Reply with ONLY the translation.",
          },
        ],
      });
    } catch (_) {
      session = await LM.create({
        ...createOpts,
        systemPrompt:
          "You are a professional translator. Translate English subtitle lines to Simplified Chinese. Reply with ONLY the translation.",
      });
    }

    const out = [];
    for (const t of texts) {
      if (!t?.trim()) {
        out.push("");
        continue;
      }
      const reply = await session.prompt(`Translate to Simplified Chinese:\n${t}`);
      out.push(String(reply || "").trim());
    }
    if (typeof session.destroy === "function") {
      try {
        session.destroy();
      } catch (_) {}
    }
    return out;
  }

  async function translateBatch(texts, from, to) {
    const engine = STATE.settings?.translationEngine || "google";
    if (engine === "builtin") {
      try {
        const local = await translateBatchBuiltinLocal(texts, from, to);
        if (local?.length) return { ok: true, translations: local };
      } catch (e) {
        console.warn("[SubLearn] local builtin AI fail, try background", e);
      }
    }
    return send({ type: "TRANSLATE_BATCH", texts, from, to });
  }

  async function translateOneLine(text, from, to) {
    const res = await send({ type: "TRANSLATE_ONE", text, from, to });
    if (res?.ok && res.text != null) return String(res.text);
    // 回退 batch 单句
    const batch = await translateBatch([text], from, to);
    return batch?.ok ? batch.translations?.[0] || "" : "";
  }

  /** 播放到未译句时立即插队翻译（不阻塞主循环） */
  const urgentTranslateInflight = new Set();
  function cueNeedsTranslation(cue) {
    return !!(cue && !cue.translation && !cue._trDone);
  }
  function ensureCueTranslated(index) {
    if (index < 0 || index >= STATE.cues.length) return;
    const cue = STATE.cues[index];
    if (!cueNeedsTranslation(cue) || urgentTranslateInflight.has(index)) return;

    const engine = STATE.settings?.translationEngine || "google";
    if (engine === "glm" && !STATE.settings?.glmApiKey) return;
    if (engine === "gemini" && !STATE.settings?.geminiApiKey) return;
    if (engine === "siliconflow" && !STATE.settings?.siliconflowApiKey) return;

    const from = "en";
    const to = STATE.settings?.nativeLang || "zh-CN";
    const loadToken = STATE.loadToken;
    urgentTranslateInflight.add(index);

    translateOneLine(cue.text, from, to)
      .then((zh) => {
        if (loadToken !== STATE.loadToken) return;
        if (cue.translation) {
          cue._trDone = true;
          return;
        }
        if (zh) {
          cue.translation = zh;
          if (STATE.activeIndex === index) renderCue(index);
          updatePanelTranslations(index, index + 1);
        }
        cue._trDone = true;
      })
      .catch((e) => {
        console.warn("[SubLearn] urgent translate fail", e);
        cue._trDone = true;
      })
      .finally(() => {
        urgentTranslateInflight.delete(index);
      });
  }

  async function translateCuesProgressive(token, videoId) {
    if (!STATE.cues.length) return;
    const engine = STATE.settings?.translationEngine || "google";
    // LLM：当前句单译秒出 + 多路并行小批预取，避免「整批干等」
    const isLlm =
      engine === "glm" || engine === "gemini" || engine === "siliconflow";
    const BATCH = isLlm ? 10 : engine === "google" ? 32 : 12;
    const CONCURRENCY = 1;
    const from = "en";
    const to = STATE.settings?.nativeLang || "zh-CN";

    // 与读缓存并行：立刻开当前句单译，尽量缩短首屏等待
    const focus0 = STATE.activeIndex >= 0 ? STATE.activeIndex : 0;
    ensureCueTranslated(focus0);
    // 再预取紧随其后的 1–2 句
    ensureCueTranslated(focus0 + 1);
    ensureCueTranslated(focus0 + 2);

    // Apply cache first — skip network if hit
    const cached = await loadCachedTranslations(videoId, STATE.cues);
    if (token !== STATE.loadToken) return;
    if (cached) {
      if (STATE.activeIndex >= 0) renderCue(STATE.activeIndex);
      updatePanelTranslations(0, STATE.cues.length);
      updateStatus(`就绪 · ${STATE.cues.length} 句`);
      return;
    }

    if (engine === "glm" && !STATE.settings?.glmApiKey) {
      updateStatus("请先在设置中填写 GLM API Key");
      showToast("⚠️ 请先在扩展设置中填写 GLM API Key！", 4500);
      return;
    }

    if (engine === "gemini" && !STATE.settings?.geminiApiKey) {
      updateStatus("请先在设置中填写 Gemini API Key");
      showToast("⚠️ 请先在扩展设置中填写 Gemini API Key！", 4500);
      return;
    }

    if (engine === "siliconflow" && !STATE.settings?.siliconflowApiKey) {
      updateStatus("请先在设置中填写 SiliconFlow API Key");
      showToast("⚠️ 请先在扩展设置中填写 SiliconFlow API Key！", 4500);
      return;
    }

    const totalCues = STATE.cues.length;
    // 已被 worker 认领、尚未写回的索引，防止并行重复请求
    const claimed = new Set();

    function countFilled() {
      return STATE.cues.reduce(
        (n, c) => n + (c.translation || c._trDone ? 1 : 0),
        0
      );
    }

    function applyTranslations(indices, translations) {
      if (!translations?.length || !indices?.length) {
        indices?.forEach((i) => claimed.delete(i));
        return 0;
      }
      let wrote = 0;
      let minI = indices[0];
      let maxI = indices[0];
      for (let j = 0; j < indices.length; j++) {
        const idx = indices[j];
        claimed.delete(idx);
        const zh = translations[j] || "";
        minI = Math.min(minI, idx);
        maxI = Math.max(maxI, idx);
        STATE.cues[idx]._trDone = true;
        // 紧急单译可能已写入，不覆盖非空结果
        if (STATE.cues[idx].translation) continue;
        STATE.cues[idx].translation = zh;
        if (zh) wrote++;
      }
      if (STATE.activeIndex >= minI && STATE.activeIndex <= maxI) {
        renderCue(STATE.activeIndex);
      }
      updatePanelTranslations(minI, maxI + 1);
      return wrote;
    }

    /** 认领从 preferFrom 起最多 maxN 条未译连续句 */
    function claimSegment(preferFrom, maxN) {
      let start = -1;
      for (let i = Math.max(0, preferFrom); i < totalCues; i++) {
        if (cueNeedsTranslation(STATE.cues[i]) && !claimed.has(i)) {
          start = i;
          break;
        }
      }
      if (start < 0) {
        for (let i = 0; i < totalCues; i++) {
          if (cueNeedsTranslation(STATE.cues[i]) && !claimed.has(i)) {
            start = i;
            break;
          }
        }
      }
      if (start < 0) return null;
      const indices = [];
      for (let i = start; i < totalCues && indices.length < maxN; i++) {
        if (!cueNeedsTranslation(STATE.cues[i]) || claimed.has(i)) {
          if (indices.length) break;
          continue;
        }
        if (indices.length && i !== indices[indices.length - 1] + 1) break;
        claimed.add(i);
        indices.push(i);
      }
      return indices.length ? indices : null;
    }

    async function translateIndices(indices) {
      if (!indices?.length) return 0;
      if (token !== STATE.loadToken) {
        indices.forEach((i) => claimed.delete(i));
        return 0;
      }
      // 单句走 ONE，延迟更低
      try {
        if (indices.length === 1) {
          const zh = await translateOneLine(
            STATE.cues[indices[0]].text,
            from,
            to
          );
          if (token !== STATE.loadToken) {
            indices.forEach((i) => claimed.delete(i));
            return 0;
          }
          return applyTranslations(indices, [zh]);
        }
        const texts = indices.map((i) => STATE.cues[i].text);
        const tr = await translateBatch(texts, from, to);
        if (token !== STATE.loadToken) {
          indices.forEach((i) => claimed.delete(i));
          return 0;
        }
        if (!tr?.ok) {
          indices.forEach((i) => claimed.delete(i));
          return 0;
        }
        return applyTranslations(indices, tr.translations);
      } catch (err) {
        console.warn("[SubLearn] translateIndices fail", err);
        indices.forEach((i) => claimed.delete(i));
        return 0;
      }
    }

    updateStatus(`翻译中… 0/${totalCues}`);

    // 先等当前句紧急单译一小会儿，让用户尽快看到中文（最多 ~1.2s）
    const t0 = Date.now();
    while (
      token === STATE.loadToken &&
      !STATE.cues[focus0]?.translation &&
      Date.now() - t0 < 1200
    ) {
      await sleep(40);
    }
    if (STATE.cues[focus0]?.translation) {
      renderCue(focus0);
      updateStatus(`翻译中… ${countFilled()}/${totalCues}`);
    }

    // 多 worker 并行：始终优先播放位置前方
    let consecutiveEmpty = 0;
    async function worker(workerId) {
      while (token === STATE.loadToken) {
        if (countFilled() >= totalCues) return;
        const focus = STATE.activeIndex >= 0 ? STATE.activeIndex : 0;
        // worker0 紧跟播放点；其它 worker 略向前探，铺满缓冲
        const prefer =
          workerId === 0 ? focus : focus + workerId * BATCH;
        const indices = claimSegment(prefer, BATCH);
        if (!indices) {
          // 可能全被 claim 或已填满
          if (countFilled() + claimed.size >= totalCues) {
            // 等其它 worker 完成
            await sleep(80);
            if (countFilled() >= totalCues) return;
            if (claimed.size === 0) return;
            continue;
          }
          consecutiveEmpty++;
          if (consecutiveEmpty > 20) return;
          await sleep(60);
          continue;
        }
        consecutiveEmpty = 0;
        const wrote = await translateIndices(indices);
        if (token !== STATE.loadToken) return;
        if (wrote === 0 && indices.every((i) => !STATE.cues[i].translation)) {
          // 失败：短暂退避，避免打爆 API
          await sleep(200 * (workerId + 1));
        }
        updateStatus(`翻译中… ${countFilled()}/${totalCues}`);
      }
    }

    await Promise.all(
      Array.from({ length: CONCURRENCY }, (_, id) => worker(id))
    );

    if (token === STATE.loadToken) {
      const filled = STATE.cues.filter((c) => c.translation).length;
      if (filled === 0 && engine === "builtin") {
        updateStatus("内置 AI 不可用，请换 GLM / Gemini / Google 或更新 Chrome");
        showToast("⚠️ 内置 AI 未就绪：请先在扩展弹窗中点击『初始化 / 下载内置 AI 模型』", 5000);
      } else if (filled === 0 && engine === "glm") {
        updateStatus("GLM 翻译失败，请检查 API Key / 网络");
        showToast("⚠️ GLM 翻译失败，请检查 API Key / 网络设置", 5000);
      } else if (filled === 0 && engine === "gemini") {
        updateStatus("Gemini 翻译失败，请检查 API Key / 网络");
        showToast("⚠️ Gemini 翻译失败，请检查 API Key / 网络设置", 5000);
      } else if (filled === 0 && engine === "siliconflow") {
        updateStatus("SiliconFlow 翻译失败，请检查 API Key / 网络");
        showToast("⚠️ SiliconFlow 翻译失败，请检查 API Key / 网络设置", 5000);
      } else {
        updateStatus(`就绪 · ${STATE.cues.length} 句`);
      }
      await saveCachedTranslations(videoId, STATE.cues);
    }
  }

  function updatePanelTranslations(from, to) {
    for (let i = from; i < to; i++) {
      const row = document.querySelector(`.sl-panel-item[data-i="${i}"] .sl-panel-zh`);
      if (row && STATE.cues[i]) row.textContent = STATE.cues[i].translation || "";
    }
  }

  async function loadCuesForVideo(videoId) {
    if (!videoId) return;
    const token = ++STATE.loadToken;
    STATE.loading = true;
    STATE.cues = [];
    STATE.activeIndex = -1;
    STATE.lastAutoPauseIndex = -1;
    hideNativeCaptions(false); // keep YT captions until we succeed
    updateStatus("加载字幕中…");
    renderCue(-1);

    try {
      ensurePageBridge();

      let cues = [];
      let used = null;

      // 1) Preferred: ANDROID/IOS Innertube (no WEB PoToken)
      const it = await fetchCaptionsViaInnertube(videoId);
      if (token !== STATE.loadToken) return;
      if (it.cues.length) {
        cues = it.cues;
        used = it.meta;
      }

      // 2) Fallback: page player tracks (may fail on exp=xpe without pot)
      if (!cues.length) {
        updateStatus("尝试播放器字幕轨道…");
        const tracks = await collectTracks(videoId);
        if (token !== STATE.loadToken) return;

        if (!tracks.length) {
          updateStatus("未找到字幕（视频可能没有 CC）");
          showToast("此视频没有可用字幕");
          console.warn("[SubLearn] no tracks", it.error);
          return;
        }

        const preferred = STATE.settings?.targetLang || "en";
        const ordered = [...tracks].sort(
          (a, b) => scoreCaptionTrack(b, preferred) - scoreCaptionTrack(a, preferred)
        );

        for (const track of ordered.slice(0, 6)) {
          if (!track.baseUrl) continue;
          updateStatus(`拉取字幕… ${track.languageCode || track.name}`);
          cues = await fetchCaptionsRaw(track.baseUrl);
          if (cues.length) {
            used = track;
            break;
          }
        }
      }

      // 3) Wait for intercepted timedtext if player loads CC with pot
      if (!cues.length) {
        updateStatus("等待播放器字幕网络请求…");
        showToast("请打开视频 CC 字幕，扩展将自动捕获");
        await pageRequest("ENABLE_CAPTIONS", { lang: "en" }, 2000);
        for (let i = 0; i < 15; i++) {
          if (token !== STATE.loadToken) return;
          const cap = await pageRequest("GET_CAPTURED_CAPTION", {}, 500);
          if (cap?.ok && cap.text) {
            cues = parseCaptionPayload(cap.text);
            if (cues.length) {
              used = { name: "player-capture", kind: "capture" };
              break;
            }
          }
          await sleep(400);
        }
      }

      if (token !== STATE.loadToken) return;

      if (!cues.length) {
        updateStatus("字幕下载失败");
        showToast("无法下载字幕。请开 CC 后点 ↻，或换一个视频");
        console.warn("[SubLearn] all caption methods failed", it.error);
        return;
      }

      cues = mergeShortCues(cues);
      STATE.cues = cues.map((c) => {
        const item = { ...c, translation: "" };
        assignWordTimings(item, c.segs);
        return item;
      });

      hideNativeCaptions(!!STATE.settings?.enabled);
      renderPanelList();
      onTimeUpdate();
      updateStatus(`英文已就绪 · 翻译中… (${STATE.cues.length})`);
      const label =
        used?.name || used?.languageCode || used?.client || "en";
      showToast(
        `已加载 ${STATE.cues.length} 句 · ${label}${
          used?.kind === "asr" ? "（自动）" : ""
        }`
      );

      translateCuesProgressive(token, videoId).catch((e) => {
        console.warn("[SubLearn] translate error", e);
        updateStatus(`就绪 · ${STATE.cues.length} 句（翻译部分失败）`);
      });
    } catch (e) {
      console.error("[SubLearn] load failed", e);
      updateStatus("加载失败: " + (e.message || e));
      showToast("字幕加载失败，打开控制台查看日志");
    } finally {
      if (token === STATE.loadToken) STATE.loading = false;
    }
  }

  // ---------- UI ----------
  function ensureUI() {
    if ($("#sublearn-root")) return;

    const root = document.createElement("div");
    root.id = "sublearn-root";
    root.innerHTML = `
      <div id="sublearn-dict" class="sl-dict" hidden>
        <div class="sl-dict-header">
          <span class="sl-dict-word" id="sl-dict-word"></span>
          <span class="sl-dict-phonetic" id="sl-dict-phonetic"></span>
          <button class="sl-dict-audio-btn" id="sl-dict-audio" title="发音" style="display: none;">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>
          </button>
          <button class="sl-dict-close" id="sl-dict-close" title="关闭">×</button>
        </div>
        <div class="sl-dict-zh" id="sl-dict-zh"></div>
        <div class="sl-dict-body" id="sl-dict-body"></div>
        <div class="sl-dict-actions">
          <button class="sl-btn sl-btn-primary" id="sl-save-word">★ 加入生词本</button>
        </div>
      </div>

      <div id="sublearn-toolbar" class="sl-toolbar">
        <button class="sl-tb-btn" id="sl-toggle" title="开关字幕">Aa</button>
        <button class="sl-tb-btn" id="sl-panel-btn" title="字幕列表">☰</button>
        <button class="sl-tb-btn" id="sl-pause-btn" title="句末自动暂停">⏸</button>
        <button class="sl-tb-btn" id="sl-reload-btn" title="重新加载字幕">↻</button>
        <button class="sl-tb-btn" id="sl-prev-btn" title="上一句 (A)">‹</button>
        <button class="sl-tb-btn" id="sl-next-btn" title="下一句 (D)">›</button>
        <button class="sl-tb-btn" id="sl-replay-btn" title="重播本句 (S)">↺</button>
        <button class="sl-tb-btn" id="sl-loop-btn" title="句循环 (R)">🔁</button>
        <span class="sl-status" id="sl-status">SubLearn</span>
      </div>

      <aside id="sublearn-panel" class="sl-panel" hidden>
        <div class="sl-panel-head">
          <strong>字幕列表</strong>
          <button class="sl-dict-close" id="sl-panel-close">×</button>
        </div>
        <div class="sl-panel-hint">点击句子跳转 · A/D 上下句 · S 重播 · R 句循环 · ↻ 重新加载</div>
        <div class="sl-panel-list" id="sl-panel-list"></div>
      </aside>

      <div id="sublearn-toast" class="sl-toast" hidden></div>
    `;
    if (document.body) {
      document.body.appendChild(root);
    } else {
      document.documentElement.appendChild(root);
    }

    $("#sl-toggle").addEventListener("click", () => {
      const next = !STATE.settings.enabled;
      applySettings({ ...STATE.settings, enabled: next });
      send({ type: "SAVE_SETTINGS", settings: { enabled: next } });
      if (next && !STATE.cues.length && getVideoId()) {
        loadCuesForVideo(getVideoId());
      }
    });
    $("#sl-panel-btn").addEventListener("click", () => {
      STATE.panelOpen = !STATE.panelOpen;
      $("#sublearn-panel").hidden = !STATE.panelOpen;
      if (STATE.panelOpen) scrollPanelToActive();
    });
    $("#sl-panel-close").addEventListener("click", () => {
      STATE.panelOpen = false;
      $("#sublearn-panel").hidden = true;
    });
    $("#sl-pause-btn").addEventListener("click", () => {
      const next = !STATE.settings.autoPause;
      applySettings({ ...STATE.settings, autoPause: next });
      send({ type: "SAVE_SETTINGS", settings: { autoPause: next } });
      showToast(next ? "已开启句末自动暂停" : "已关闭自动暂停");
    });
    $("#sl-reload-btn").addEventListener("click", async () => {
      const vid = getVideoId();
      if (!vid) return;
      STATE.videoId = "";
      // Drop translation cache for this video so reload re-fetches everything
      try {
        await chrome.storage.local.remove(`tr_${vid}`);
      } catch (_) {}
      showToast("重新加载字幕…");
      await loadCuesForVideo(vid);
      STATE.videoId = vid;
    });
    $("#sl-prev-btn").addEventListener("click", () => jumpCue(-1));
    $("#sl-next-btn").addEventListener("click", () => jumpCue(1));
    $("#sl-replay-btn").addEventListener("click", () => replayCue());
    $("#sl-loop-btn").addEventListener("click", () => toggleSentenceLoop());
    $("#sl-dict-close").addEventListener("click", hideDict);
    $("#sl-dict-audio").addEventListener("click", () => {
      const word = $("#sl-dict-word").textContent;
      if (word) {
        let currentCueText = "";
        if (STATE.activeIndex >= 0 && STATE.cues[STATE.activeIndex]) {
          currentCueText = STATE.cues[STATE.activeIndex].text || "";
        }
        if (typeof slPlayWordAudio === "function") {
          slPlayWordAudio(word, {
            targetLang: STATE.settings?.targetLang,
            context: currentCueText,
          });
        } else {
          const srcLang = STATE.settings?.targetLang || "fr";
          const isFrench = srcLang.startsWith("fr") || /[àâæçéèêëîïôœùûüÿÀÂÆÇÉÈÊËÎÏÔŒÙÛÜŸ]/i.test(word + " " + currentCueText);
          if (isFrench) {
            const gUrl = `https://translate.googleapis.com/translate_tts?client=gtx&ie=UTF-8&tl=fr&q=${encodeURIComponent(word)}`;
            const audio = new Audio(gUrl);
            audio.play().catch(() => {
              if ("speechSynthesis" in window) {
                window.speechSynthesis.cancel();
                const utter = new SpeechSynthesisUtterance(word);
                utter.lang = "fr-FR";
                window.speechSynthesis.speak(utter);
              }
            });
          } else {
            const youdaoUrl = `https://dict.youdao.com/dictvoice?type=2&audio=${encodeURIComponent(word)}`;
            const audio = new Audio(youdaoUrl);
            audio.play().catch(() => {
              if ("speechSynthesis" in window) {
                window.speechSynthesis.cancel();
                const utter = new SpeechSynthesisUtterance(word);
                utter.lang = "en-US";
                window.speechSynthesis.speak(utter);
              }
            });
          }
        }
      }
    });

    document.addEventListener("click", (e) => {
      const dict = $("#sublearn-dict");
      if (!dict || dict.hidden) return;
      if (!dict.contains(e.target) && !e.target.closest?.(".sl-word")) hideDict();
    });

    applySettings(STATE.settings || {});
  }

  function ensureOverlayUI() {
    const player = document.getElementById("movie_player") || document.querySelector(".html5-video-player");
    if (!player) return;

    let overlay = $("#sublearn-overlay");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "sublearn-overlay";
      overlay.className = "sl-overlay";
      overlay.setAttribute("aria-live", "polite");
      overlay.innerHTML = `
        <div class="sl-line sl-target" id="sl-target"></div>
        <div class="sl-line sl-native" id="sl-native"></div>
      `;
      player.appendChild(overlay);

      $("#sl-target").addEventListener("click", onWordClick);
      overlay.addEventListener("mouseenter", () => {
        if (STATE.settings?.hoverReveal) $("#sl-native").classList.add("sl-visible");
      });
      overlay.addEventListener("mouseleave", () => {
        if (STATE.settings?.hoverReveal) $("#sl-native").classList.remove("sl-visible");
      });
    } else if (overlay.parentElement !== player) {
      player.appendChild(overlay);
    }

    if (STATE.settings) {
      overlay.classList.toggle("sl-disabled", !STATE.settings.enabled);
      overlay.style.setProperty("--sl-font-size", String(STATE.settings.fontSize || 20));
      overlay.style.setProperty("--sl-opacity", String(STATE.settings.opacity ?? 0.92));
      overlay.classList.toggle("sl-pos-top", STATE.settings.position === "top");
    }
  }

  function updateStatus(text) {
    const el = $("#sl-status");
    if (el) el.textContent = text;
  }

  function showToast(msg, ms = 2600) {
    const el = $("#sublearn-toast");
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => {
      el.hidden = true;
    }, ms);
  }

  function applySettings(s) {
    if (!s) return;
    STATE.settings = { ...STATE.settings, ...s };
    const root = $("#sublearn-root");
    if (!root) return;

    root.classList.toggle("sl-disabled", !STATE.settings.enabled);
    // Only hide YT captions when we actually have our own cues
    hideNativeCaptions(!!STATE.settings.enabled && STATE.cues.length > 0);
    // 设置变更后，若当前句仍无译文则再插队一次
    if (STATE.settings.enabled && STATE.activeIndex >= 0) {
      ensureCueTranslated(STATE.activeIndex);
    }

    root.style.setProperty("--sl-font-size", String(STATE.settings.fontSize || 20));
    root.style.setProperty("--sl-opacity", String(STATE.settings.opacity ?? 0.92));

    const overlay = $("#sublearn-overlay");
    if (overlay) {
      overlay.classList.toggle("sl-disabled", !STATE.settings.enabled);
      overlay.style.setProperty("--sl-font-size", String(STATE.settings.fontSize || 20));
      overlay.style.setProperty("--sl-opacity", String(STATE.settings.opacity ?? 0.92));
      overlay.classList.toggle("sl-pos-top", STATE.settings.position === "top");
    }

    const native = $("#sl-native");
    const target = $("#sl-target");
    if (native) {
      native.style.display = STATE.settings.showNative === false ? "none" : "";
      native.classList.toggle("sl-hover-mode", !!STATE.settings.hoverReveal);
      native.classList.toggle("sl-blur", !!STATE.settings.blurNative);
      if (STATE.settings.hoverReveal) native.classList.remove("sl-visible");
    }
    if (target) {
      target.style.display = STATE.settings.showTarget === false ? "none" : "";
    }

    $("#sl-pause-btn")?.classList.toggle("sl-active", !!STATE.settings.autoPause);
    $("#sl-toggle")?.classList.toggle("sl-active", !!STATE.settings.enabled);
    $("#sl-loop-btn")?.classList.toggle("sl-active", !!STATE.sentenceLoop);
  }

  function isWordInVocab(cleanWord) {
    if (!STATE.vocabWords?.size) return false;
    if (STATE.vocabWords.has(cleanWord)) return true;
    for (const fallback of stemFallbacks(cleanWord)) {
      if (STATE.vocabWords.has(fallback)) return true;
    }
    return false;
  }

  function isHardHighlight(rawWord, sentenceText) {
    if (typeof EASY_WORDS === "undefined") return false;
    if (isHardWordToken) return isHardWordToken(rawWord, EASY_WORDS, sentenceText);
    // Fallback if shared helper missing (old cache)
    const cleanWord = cleanWordToken(rawWord);
    return cleanWord.length >= 2 && !EASY_WORDS.has(cleanWord);
  }

  function tokenizeToWords(cue, cueIndex) {
    if (!cue) return "";
    const sentenceText = cue.text || "";
    // Include curly apostrophes so they're / I'll stay one token
    const parts = sentenceText.split(/([a-zA-Z]+(?:[''\u2018\u2019][a-zA-Z]+)?)/);
    let wordIdx = 0;
    return parts
      .filter((p) => p.length)
      .map((p) => {
        if (/^[a-zA-Z]/.test(p)) {
          const wIdx = wordIdx++;
          const groupInfo = cue.wordGroups && cue.wordGroups[wIdx];
          const cleanWord = cleanWordToken(p);
          const isSaved = isWordInVocab(cleanWord);
          const isHard = !isSaved && isHardHighlight(p, sentenceText);
          const highlightClass = isSaved ? "sl-word-saved" : (isHard ? "sl-word-hard" : "");
          const wordHtml = `<span class="sl-word ${highlightClass}" data-word-idx="${wIdx}" data-word="${escapeAttr(p)}" data-cue-idx="${cueIndex !== undefined ? cueIndex : ""}">${escapeHtml(p)}</span>`;
          if (groupInfo && groupInfo.size > 1) {
            return `<span class="sl-group sl-group-${groupInfo.type}" data-group-idx="${groupInfo.groupIdx}">${wordHtml}</span>`;
          }
          return wordHtml;
        }
        return `<span class="sl-punct">${escapeHtml(p)}</span>`;
      })
      .join("");
  }

  function tokenizeSidebarWords(text, cueIndex) {
    if (!text) return "";
    const parts = text.split(/([a-zA-Z]+(?:[''\u2018\u2019][a-zA-Z]+)?)/);
    return parts
      .filter((p) => p.length)
      .map((p) => {
        if (/^[a-zA-Z]/.test(p)) {
          const cleanWord = cleanWordToken(p);
          const isSaved = isWordInVocab(cleanWord);
          const isHard = !isSaved && isHardHighlight(p, text);
          const highlightClass = isSaved ? "sl-word-saved" : (isHard ? "sl-word-hard" : "");
          return `<span class="sl-word ${highlightClass}" data-word="${escapeAttr(p)}" data-cue-idx="${cueIndex}">${escapeHtml(p)}</span>`;
        }
        return `<span>${escapeHtml(p)}</span>`;
      })
      .join("");
  }


  function renderCue(index) {
    const target = $("#sl-target");
    const native = $("#sl-native");
    if (!target || !native) return;

    // Reset word highlight cache when cue changes
    STATE.lastActiveWordIdx = -1;
    STATE.lastActiveGroupIdx = -1;

    if (index < 0 || index >= STATE.cues.length) {
      target.innerHTML = "";
      native.textContent = "";
      target.classList.remove("sl-has-text");
      native.classList.remove("sl-has-text");
      return;
    }
    const cue = STATE.cues[index];
    target.innerHTML = tokenizeToWords(cue, index);
    native.textContent = cue.translation || "";
    target.classList.toggle("sl-has-text", !!cue.text);
    native.classList.toggle("sl-has-text", !!cue.translation);
    // 切到未译句时立刻插队单译，避免干等后台大循环
    if (!cue.translation) ensureCueTranslated(index);

    const prevActive = document.querySelector(".sl-panel-item.sl-active");
    if (prevActive) prevActive.classList.remove("sl-active");
    const row = document.querySelector(`.sl-panel-item[data-i="${index}"]`);
    if (row) {
      row.classList.add("sl-active");
      // Seeking can produce several cue changes per second. Avoid queueing a
      // smooth-scroll animation for each update while keeping the row visible.
      if (STATE.panelOpen) row.scrollIntoView({ block: "nearest" });
    }
  }

  let panelScrollTimer = 0;
  function renderPanelList() {
    const list = $("#sl-panel-list");
    if (!list) return;

    const total = STATE.cues.length;
    if (total === 0) {
      list.innerHTML = "";
      return;
    }

    const ITEM_HEIGHT = 56;
    const scrollTop = list.scrollTop || 0;
    const containerHeight = list.clientHeight || 400;
    const BUFFER = 15;

    const startIndex = Math.max(0, Math.floor(scrollTop / ITEM_HEIGHT) - BUFFER);
    const endIndex = Math.min(total, Math.ceil((scrollTop + containerHeight) / ITEM_HEIGHT) + BUFFER);

    const topSpacer = startIndex * ITEM_HEIGHT;
    const bottomSpacer = (total - endIndex) * ITEM_HEIGHT;

    let itemsHtml = `<div style="height: ${topSpacer}px;"></div>`;
    for (let i = startIndex; i < endIndex; i++) {
      const c = STATE.cues[i];
      const activeClass = i === STATE.activeIndex ? " sl-active" : "";
      itemsHtml += `
      <div class="sl-panel-item${activeClass}" data-i="${i}">
        <div class="sl-panel-time">${formatTime(c.start)}</div>
        <div class="sl-panel-en">${tokenizeSidebarWords(c.text, i)}</div>
        <div class="sl-panel-zh">${escapeHtml(c.translation || "")}</div>
      </div>`;
    }
    itemsHtml += `<div style="height: ${bottomSpacer}px;"></div>`;

    list.innerHTML = itemsHtml;

    if (!list.dataset.slBound) {
      list.dataset.slBound = "1";
      list.addEventListener("scroll", () => {
        if (!STATE.panelOpen || !STATE.cues.length) return;
        clearTimeout(panelScrollTimer);
        panelScrollTimer = setTimeout(() => {
          renderPanelList();
        }, 30);
      });
      list.addEventListener("click", (e) => {
        const word = e.target.closest(".sl-word");
        if (word) {
          onWordClick(e);
          return;
        }
        const item = e.target.closest(".sl-panel-item");
        if (item?.dataset.i != null) {
          seekToCue(Number(item.dataset.i), true);
        }
      });
    }
  }

  function scrollPanelToActive() {
    const list = $("#sl-panel-list");
    if (!list || STATE.activeIndex < 0 || STATE.activeIndex >= STATE.cues.length) return;
    const ITEM_HEIGHT = 56;
    const targetScroll = Math.max(0, STATE.activeIndex * ITEM_HEIGHT - (list.clientHeight || 400) / 2 + ITEM_HEIGHT / 2);
    list.scrollTop = targetScroll;
    renderPanelList();
  }


  // ---------- playback sync ----------
  function findCueIndex(time) {
    const cues = STATE.cues;
    if (!cues.length) return -1;
    let lo = 0,
      hi = cues.length - 1,
      ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= time) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (ans < 0) return -1;
    if (time <= cues[ans].end + 0.25) return ans;
    if (ans + 1 < cues.length && time + 0.05 >= cues[ans + 1].start) {
      return ans + 1;
    }
    return -1;
  }

  function onTimeUpdate() {
    if (!STATE.settings?.enabled) return;
    const video = getVideoEl();
    if (!video) return;

    const t = video.currentTime;

    // Sentence AB loop: jump back to start when past end
    // (works even before cues finish loading, for vocab deep-links)
    if (STATE.sentenceLoop && !video.paused) {
      const { start, end } = STATE.sentenceLoop;
      if (Number.isFinite(end) && t >= end - 0.04) {
        video.currentTime = start + 0.01;
        STATE.lastAutoPauseIndex = -1;
        if (STATE.cues.length) {
          const loopIdx = findCueIndex(start + 0.01);
          if (loopIdx !== STATE.activeIndex) {
            STATE.activeIndex = loopIdx;
            renderCue(loopIdx);
          }
          updateWordHighlight(start + 0.01);
        }
        return;
      }
    }

    if (!STATE.cues.length) return;

    const idx = findCueIndex(t);

    if (idx !== STATE.activeIndex) {
      if (
        STATE.settings.autoPause &&
        !STATE.sentenceLoop &&
        STATE.activeIndex >= 0 &&
        idx > STATE.activeIndex &&
        STATE.lastAutoPauseIndex !== STATE.activeIndex &&
        !video.paused
      ) {
        const prev = STATE.cues[STATE.activeIndex];
        if (prev && t >= prev.end - 0.05) {
          video.pause();
          STATE.lastAutoPauseIndex = STATE.activeIndex;
          return;
        }
      }
      STATE.activeIndex = idx;
      renderCue(idx);
      ensureCueTranslated(idx);
      ensureCueTranslated(idx + 1);
      ensureCueTranslated(idx + 2);
    }

    updateWordHighlight(t);
  }

  function updateWordHighlight(currentTime) {
    if (STATE.activeIndex < 0 || STATE.activeIndex >= STATE.cues.length) return;
    const cue = STATE.cues[STATE.activeIndex];
    if (!cue?.words?.length) return;

    let activeWordIdx = -1;
    // Linear scan is fine (few words per cue); early-exit once past window
    for (let i = 0; i < cue.words.length; i++) {
      const w = cue.words[i];
      if (currentTime < w.start) break;
      if (currentTime <= w.end) {
        activeWordIdx = i;
        break;
      }
    }

    let activeGroupIdx = -1;
    if (activeWordIdx !== -1 && cue.wordGroups?.[activeWordIdx]) {
      activeGroupIdx = cue.wordGroups[activeWordIdx].groupIdx;
    }

    // Skip DOM work when highlight target unchanged
    if (
      activeWordIdx === STATE.lastActiveWordIdx &&
      activeGroupIdx === STATE.lastActiveGroupIdx
    ) {
      return;
    }
    STATE.lastActiveWordIdx = activeWordIdx;
    STATE.lastActiveGroupIdx = activeGroupIdx;

    const target = $("#sl-target");
    if (!target) return;

    const wordEls = target.querySelectorAll(".sl-word");
    for (let i = 0; i < wordEls.length; i++) {
      const el = wordEls[i];
      const idx = parseInt(el.dataset.wordIdx, 10);
      let isActive = false;
      if (activeGroupIdx !== -1 && cue.wordGroups?.[idx]) {
        isActive = cue.wordGroups[idx].groupIdx === activeGroupIdx;
      } else {
        isActive = idx === activeWordIdx;
      }
      el.classList.toggle("sl-word-active", isActive);
    }

    const groupEls = target.querySelectorAll(".sl-group");
    for (let i = 0; i < groupEls.length; i++) {
      const el = groupEls[i];
      const gIdx = parseInt(el.dataset.groupIdx, 10);
      el.classList.toggle("sl-group-active", gIdx === activeGroupIdx);
    }
  }

  function seekToCue(index, play = false) {
    if (index < 0 || index >= STATE.cues.length) return;
    const video = getVideoEl();
    if (!video) return;
    const cue = STATE.cues[index];
    video.currentTime = cue.start + 0.01;
    STATE.activeIndex = index;
    STATE.lastAutoPauseIndex = -1;
    // Keep AB loop bound to the current sentence when navigating
    if (STATE.sentenceLoop) {
      STATE.sentenceLoop = { start: cue.start, end: cue.end };
    }
    renderCue(index);
    ensureCueTranslated(index);
    ensureCueTranslated(index + 1);
    ensureCueTranslated(index + 2);
    if (play) video.play().catch(() => {});
  }

  function jumpCue(delta) {
    let i = STATE.activeIndex;
    if (i < 0) i = 0;
    else i = Math.max(0, Math.min(STATE.cues.length - 1, i + delta));
    seekToCue(i, true);
  }

  function replayCue() {
    if (STATE.activeIndex < 0) return;
    STATE.lastAutoPauseIndex = -1;
    seekToCue(STATE.activeIndex, true);
  }

  /** Toggle AB loop on the active cue (or off). */
  function toggleSentenceLoop() {
    if (STATE.sentenceLoop) {
      STATE.sentenceLoop = null;
      $("#sl-loop-btn")?.classList.remove("sl-active");
      showToast("已关闭句循环");
      return;
    }
    if (STATE.activeIndex < 0 || !STATE.cues[STATE.activeIndex]) {
      showToast("当前无字幕句可循环");
      return;
    }
    const cue = STATE.cues[STATE.activeIndex];
    STATE.sentenceLoop = { start: cue.start, end: cue.end };
    $("#sl-loop-btn")?.classList.add("sl-active");
    showToast("句循环已开 · 再按 R 关闭");
    seekToCue(STATE.activeIndex, true);
  }

  /**
   * From vocab jump links: #sl=START-END (seconds, float).
   * Seeks precisely and enables one-sentence loop for shadowing.
   */
  function applyDeepLink() {
    const hash = location.hash || "";
    const m = hash.match(/#sl=([\d.]+)-([\d.]+)/);
    if (!m) return false;
    const start = parseFloat(m[1]);
    const end = parseFloat(m[2]);
    if (!Number.isFinite(start) || start < 0) return false;

    const video = getVideoEl();
    if (!video) return false;

    let idx = findCueIndex(start + 0.05);
    if (idx < 0 && STATE.cues.length) {
      // Nearest cue by start time
      let best = 0;
      let bestDist = Infinity;
      for (let i = 0; i < STATE.cues.length; i++) {
        const d = Math.abs(STATE.cues[i].start - start);
        if (d < bestDist) {
          bestDist = d;
          best = i;
        }
      }
      idx = best;
    }

    const cue = idx >= 0 ? STATE.cues[idx] : null;
    const loopStart = cue ? cue.start : start;
    const loopEnd =
      Number.isFinite(end) && end > start
        ? end
        : cue
          ? cue.end
          : start + 3;

    STATE.sentenceLoop = { start: loopStart, end: loopEnd };
    $("#sl-loop-btn")?.classList.add("sl-active");
    STATE.lastAutoPauseIndex = -1;

    if (cue) {
      STATE.activeIndex = idx;
      video.currentTime = loopStart + 0.01;
      renderCue(idx);
    } else {
      video.currentTime = start + 0.01;
    }

    video.play().catch(() => {});
    showToast("已跳回原句 · 句循环已开");

    // Clear hash so refresh / share does not re-trigger forever
    try {
      history.replaceState(null, "", location.pathname + location.search);
    } catch (_) {}
    return true;
  }

  // ---------- dictionary ----------
  async function onWordClick(e) {
    const span = e.target.closest(".sl-word");
    if (!span) return;
    e.preventDefault();
    e.stopPropagation();
    const word = span.dataset.word;
    if (!word) return;

    document
      .querySelectorAll(".sl-word.sl-selected")
      .forEach((w) => w.classList.remove("sl-selected"));
    span.classList.add("sl-selected");

    const dict = $("#sublearn-dict");
    const rect = span.getBoundingClientRect();
    dict.hidden = false;
    dict.style.left = Math.min(Math.max(8, rect.left), window.innerWidth - 340) + "px";
    dict.style.top = Math.max(8, rect.top - 12) + "px";
    dict.style.transform = "translateY(-100%)";

    $("#sl-dict-word").textContent = word;
    $("#sl-dict-phonetic").textContent = "…";
    $("#sl-dict-zh").textContent = "";
    $("#sl-dict-audio").style.display = "none";
    $("#sl-dict-body").innerHTML = "<div class='sl-muted'>查询中…</div>";

    const cueIdxStr = span.dataset.cueIdx;
    const cueIdx =
      cueIdxStr !== undefined && cueIdxStr !== ""
        ? Number(cueIdxStr)
        : STATE.activeIndex;
    const cue = STATE.cues[cueIdx];
    // Include neighboring cues so split subtitles still match idioms
    // e.g. cue N "for the sake" + cue N+1 "of privacy"
    const contextParts = [];
    if (cueIdx > 0 && STATE.cues[cueIdx - 1]?.text) {
      contextParts.push(STATE.cues[cueIdx - 1].text);
    }
    if (cue?.text) contextParts.push(cue.text);
    if (cueIdx >= 0 && cueIdx < STATE.cues.length - 1 && STATE.cues[cueIdx + 1]?.text) {
      contextParts.push(STATE.cues[cueIdx + 1].text);
    }
    const contextText = contextParts.join(" ").trim();

    // Cache key includes context so same word in different sentences can differ.
    // Bump prefix when disambiguation logic changes so stale 清酒 results are dropped.
    const cacheKey = contextText
      ? `v2|${word.toLowerCase()}|${contextText.slice(0, 120)}`
      : `v2|${word.toLowerCase()}`;
    let entry = STATE.dictCache.get(cacheKey);
    if (!entry) {
      const prefLang = STATE.settings?.targetLang;
      const isFr = typeof slDetectIsFrench === "function"
        ? slDetectIsFrench(word, contextText, prefLang)
        : ((prefLang || "").startsWith("fr") || /[àâæçéèêëîïôœùûüÿ]/i.test(word + " " + contextText));
      const srcLang = isFr ? "fr" : (prefLang && prefLang !== "auto" ? prefLang : "en");
      const res = await send({
        type: "LOOKUP_WORD",
        word,
        context: contextText,
        lang: srcLang,
        from: srcLang,
      });
      if (res?.error && (res.error.includes("context") || res.error.includes("invalidated"))) {
        $("#sl-dict-body").innerHTML =
          "<div class='sl-muted'>插件已更新或重新安装，请<a href='javascript:location.reload()' style='color:var(--sl-accent);text-decoration:underline;'>刷新页面</a>后继续使用。</div>";
        return;
      }
      entry = res?.entry;
      if (entry) {
        STATE.dictCache.set(cacheKey, entry);
        // Cap dict cache size
        if (STATE.dictCache.size > 200) {
          const first = STATE.dictCache.keys().next().value;
          STATE.dictCache.delete(first);
        }
      }
    }

    if (!entry) {
      $("#sl-dict-body").innerHTML = "<div class='sl-muted'>未找到释义</div>";
      return;
    }

    $("#sl-dict-word").textContent = entry.word;
    $("#sl-dict-phonetic").textContent = entry.phonetic || "";
    $("#sl-dict-audio").style.display = "inline-flex";
    if (entry.zh && /[\u4e00-\u9fff]/.test(entry.zh)) {
      const prefix =
        entry.zhSource === "gloss" || entry.zhSource === "context"
          ? "语境"
          : "中文";
      $("#sl-dict-zh").textContent = `${prefix}：${entry.zh}`;
      $("#sl-dict-zh").style.display = "block";
    } else {
      $("#sl-dict-zh").textContent = "暂无中文释义";
      $("#sl-dict-zh").style.display = "block";
    }

    const body = (entry.meanings || [])
      .map((m) => {
        const defs = (m.definitions || [])
          .map(
            (d) =>
              `<li>${escapeHtml(d.definition)}${
                d.example
                  ? `<div class="sl-example">e.g. ${escapeHtml(d.example)}</div>`
                  : ""
              }</li>`
          )
          .join("");
        return `<div class="sl-pos">${escapeHtml(
          m.partOfSpeech || ""
        )}</div><ul>${defs}</ul>`;
      })
      .join("");
    $("#sl-dict-body").innerHTML = body || "<div class='sl-muted'>无详细释义</div>";

    $("#sl-save-word").onclick = async () => {
      const res = await send({
        type: "ADD_VOCAB",
        word: entry.word,
        meaning:
          entry.zh || entry.meanings?.[0]?.definitions?.[0]?.definition || "",
        phonetic: entry.phonetic || "",
        longman: entry.meanings?.[0]?.definitions?.[0]?.definition || "",
        context: cue?.text || "",
        lang: srcLang || "en",
        videoId: STATE.videoId,
        videoTitle: document.title.replace(/ - YouTube$/, ""),
        sourceType: "youtube",
        start: typeof cue?.start === "number" ? cue.start : null,
        end: typeof cue?.end === "number" ? cue.end : null,
      });
      if (res?.error && (res.error.includes("context") || res.error.includes("invalidated"))) {
        showToast("插件已被重装/更新，请刷新页面后再试");
      } else if (res?.ok) {
        showToast(res.duplicated ? `已在生词本中并置顶：${entry.word}` : `已收藏：${entry.word}`);
      } else {
        showToast("收藏失败");
      }
    };
  }

  function hideDict() {
    const dict = $("#sublearn-dict");
    if (dict) dict.hidden = true;
    document
      .querySelectorAll(".sl-word.sl-selected")
      .forEach((w) => w.classList.remove("sl-selected"));
  }

  // ---------- keyboard ----------
  function onKeyDown(e) {
    if (!STATE.settings?.enabled || STATE.settings?.hotkeysEnabled === false) return;
    const tag = (e.target?.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || e.target?.isContentEditable) return;
    if (e.altKey || e.ctrlKey || e.metaKey) return;

    switch (e.key.toLowerCase()) {
      case "a":
        e.preventDefault();
        e.stopPropagation();
        jumpCue(-1);
        break;
      case "d":
        e.preventDefault();
        e.stopPropagation();
        jumpCue(1);
        break;
      case "s":
        if (!e.shiftKey) {
          e.preventDefault();
          e.stopPropagation();
          replayCue();
        }
        break;
      case "r":
        if (!e.shiftKey) {
          e.preventDefault();
          e.stopPropagation();
          toggleSentenceLoop();
        }
        break;
      case "c": {
        const next = !STATE.settings.showNative;
        applySettings({ ...STATE.settings, showNative: next });
        send({ type: "SAVE_SETTINGS", settings: { showNative: next } });
        break;
      }
      default:
        break;
    }
  }

  // ---------- lifecycle ----------
  async function initSettings() {
    const res = await send({ type: "GET_SETTINGS" });
    STATE.settings = res?.settings
      ? { ...DEFAULT_SETTINGS, ...res.settings }
      : { ...DEFAULT_SETTINGS };

    const vocabRes = await send({ type: "GET_VOCAB" });
    if (vocabRes?.vocab) {
      STATE.vocabWords = new Set(vocabRes.vocab.map((v) => v.word.toLowerCase()));
      for (const v of vocabRes.vocab) {
        if (!v || !v.word) continue;
        const entry = {
          word: v.word,
          phonetic: (v.phonetic || "").replace(/^\/+|\/+$/g, ""),
          zh: v.meaning || "",
          meanings: v.longman ? [{ partOfSpeech: "", definitions: [{ definition: v.longman }] }] : [],
        };
        STATE.dictCache.set(`v2|${v.word.toLowerCase()}`, entry);
      }
    }
  }

  let timeRaf = 0;
  function startTicker() {
    if (STATE.tickerRunning) return;
    STATE.tickerRunning = true;
    const tick = () => {
      if (!STATE.tickerRunning) return;
      onTimeUpdate();
      const video = getVideoEl();
      // Pause RAF loop when video is paused/ended to save CPU
      if (video && !video.paused && !video.ended) {
        timeRaf = requestAnimationFrame(tick);
      } else {
        STATE.tickerRunning = false;
        timeRaf = 0;
      }
    };
    timeRaf = requestAnimationFrame(tick);
  }

  function stopTicker() {
    STATE.tickerRunning = false;
    if (timeRaf) {
      cancelAnimationFrame(timeRaf);
      timeRaf = 0;
    }
  }

  function bindVideo() {
    const video = getVideoEl();
    if (!video || video.dataset.sublearnBound) return;
    video.dataset.sublearnBound = "1";
    video.addEventListener("seeked", () => {
      onTimeUpdate();
    });
    video.addEventListener("timeupdate", () => {
      // Fallback at ~4Hz when RAF not running (paused seek scrubbing etc.)
      if (!STATE.tickerRunning) onTimeUpdate();
    });
    video.addEventListener("play", () => {
      if (STATE.lastAutoPauseIndex === STATE.activeIndex) {
        STATE.lastAutoPauseIndex = -1;
      }
      startTicker();
    });
    video.addEventListener("pause", () => {
      // One final sync, then stop high-frequency loop
      onTimeUpdate();
      stopTicker();
    });
    video.addEventListener("ended", stopTicker);
    if (!video.paused && !video.ended) startTicker();
  }

  function hideNativeCaptions(hide) {
    const styleId = "sublearn-hide-yt-captions";
    let style = document.getElementById(styleId);
    if (!hide) {
      style?.remove();
      return;
    }
    if (style) return;
    style = document.createElement("style");
    style.id = styleId;
    style.textContent = `
      .ytp-caption-window-container,
      .caption-window {
        opacity: 0 !important;
        pointer-events: none !important;
      }
    `;
    document.documentElement.appendChild(style);
  }

  async function onNavigate() {
    const vid = getVideoId();
    if (!vid) {
      const root = $("#sublearn-root");
      if (root) root.style.display = "none";
      const overlay = $("#sublearn-overlay");
      if (overlay) overlay.style.display = "none";
      return;
    }

    ensureUI();
    ensureOverlayUI();
    $("#sublearn-root").style.display = "";
    const overlay = $("#sublearn-overlay");
    if (overlay) overlay.style.display = "";
    bindVideo();

    if (vid === STATE.videoId && STATE.cues.length) {
      // Same video: still honor deep-link hash (e.g. jump from vocab)
      applyDeepLink();
      return;
    }

    // New video: clear sentence loop bound to previous cues
    STATE.sentenceLoop = null;
    $("#sl-loop-btn")?.classList.remove("sl-active");

    STATE.videoId = vid;
    if (STATE.settings?.enabled !== false) {
      await loadCuesForVideo(vid);
      // Wait a beat for video element / YT t= seek, then refine via #sl=
      setTimeout(() => applyDeepLink(), 400);
      setTimeout(() => applyDeepLink(), 1200);
    } else {
      updateStatus("已关闭 — 点击 Aa 开启");
    }
  }

  function watchNavigation() {
    let last = location.href;
    let navTimer = 0;
    const scheduleNav = (delay = 500) => {
      clearTimeout(navTimer);
      navTimer = setTimeout(onNavigate, delay);
    };

    // Low-frequency poll as safety net (YouTube SPA can miss history hooks)
    setInterval(() => {
      if (location.href !== last) {
        last = location.href;
        scheduleNav(600);
      }
      // Cheap: re-bind video / re-parent overlay if player remounted
      bindVideo();
      ensureOverlayUI();
    }, 1500);

    document.addEventListener("yt-navigate-finish", () => {
      last = location.href;
      scheduleNav(400);
    });
    document.addEventListener("yt-page-data-updated", () => {
      last = location.href;
      scheduleNav(500);
    });

    const _push = history.pushState;
    const _replace = history.replaceState;
    history.pushState = function () {
      _push.apply(this, arguments);
      last = location.href;
      scheduleNav(500);
    };
    history.replaceState = function () {
      _replace.apply(this, arguments);
      if (location.href !== last) {
        last = location.href;
        scheduleNav(500);
      }
    };
    window.addEventListener("popstate", () => {
      last = location.href;
      scheduleNav(400);
    });
  }

  function handleSettingsChange(newSettings) {
    if (!newSettings) return;
    const prevEngine = STATE.settings?.translationEngine || "glm";
    const nextEngine = newSettings.translationEngine || "glm";
    const prevModel = STATE.settings?.siliconflowModel || "";
    const nextModel = newSettings.siliconflowModel || "";
    const prevKey = STATE.settings?.siliconflowApiKey || "";
    const nextKey = newSettings.siliconflowApiKey || "";

    const prevGlmModel = STATE.settings?.glmModel || "";
    const nextGlmModel = newSettings.glmModel || "";
    const prevGlmKey = STATE.settings?.glmApiKey || "";
    const nextGlmKey = newSettings.glmApiKey || "";

    const prevGModel = STATE.settings?.geminiModel || "";
    const nextGModel = newSettings.geminiModel || "";
    const prevGKey = STATE.settings?.geminiApiKey || "";
    const nextGKey = newSettings.geminiApiKey || "";

    const engineChanged =
      prevEngine !== nextEngine ||
      prevModel !== nextModel ||
      prevGModel !== nextGModel ||
      prevGlmModel !== nextGlmModel ||
      (prevKey !== nextKey && (prevEngine === "siliconflow" || nextEngine === "siliconflow")) ||
      (prevGKey !== nextGKey && (prevEngine === "gemini" || nextEngine === "gemini")) ||
      (prevGlmKey !== nextGlmKey && (prevEngine === "glm" || nextEngine === "glm"));

    applySettings(newSettings);

    if (engineChanged) {
      const labelMap = {
        glm: `智谱清言 (${nextGlmModel || "glm-4-flash-250414"})`,
        gemini: `Google Gemini (${nextGModel || "2.5-flash"})`,
        google: "Google 翻译",
        siliconflow: `SiliconFlow (${nextModel === "Qwen/Qwen2.5-7B-Instruct" ? "Qwen2.5-7B" : "DeepSeek-V3"})`,
        builtin: "内置 AI (Gemini Nano)"
      };
      const label = labelMap[nextEngine] || nextEngine;
      showToast(`已切换至：${label}，正在重新翻译…`, 3500);

      if (nextEngine === "glm" && !nextGlmKey) {
        showToast("⚠️ 请先在扩展设置中填写 GLM API Key！", 4500);
      } else if (nextEngine === "gemini" && !nextGKey) {
        showToast("⚠️ 请先在扩展设置中填写 Gemini API Key！", 4500);
      } else if (nextEngine === "siliconflow" && !nextKey) {
        showToast("⚠️ 请先在扩展设置中填写 SiliconFlow API Key！", 4500);
      }

      if (STATE.cues.length || getVideoId()) {
        retranslateCurrentVideo().catch((e) =>
          console.warn("[SubLearn] retranslate after engine change", e)
        );
      }
    } else if (newSettings.enabled && !STATE.cues.length && getVideoId()) {
      loadCuesForVideo(getVideoId());
    }
  }

  try {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === "sync") {
        chrome.storage.sync.get(DEFAULT_SETTINGS).then((stored) => {
          handleSettingsChange(stored);
        }).catch(() => {});
      }
    });
  } catch (_) {}

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === "SETTINGS_UPDATED" && msg.settings) {
      handleSettingsChange(msg.settings);
    }
    if (msg.type === "VOCAB_UPDATED") {
      STATE.vocabWords = new Set((msg.vocab || []).map((v) => v.word.toLowerCase()));
      renderCue(STATE.activeIndex);
      // Full panel rebuild is heavy; only when sidebar is open
      if (STATE.panelOpen) renderPanelList();
    }
  });

  (async function main() {
    console.info("[SubLearn] content script boot");
    ensurePageBridge();
    ensureUI();
    applySettings(STATE.settings || DEFAULT_SETTINGS);
    watchNavigation();
    document.addEventListener("keydown", onKeyDown, true);

    try {
      await initSettings();
      applySettings(STATE.settings);
    } catch (e) {
      console.warn("[SubLearn] initSettings fail:", e);
    }

    if (getVideoId()) {
      // Give player time to hydrate captions metadata
      setTimeout(onNavigate, 800);
      setTimeout(() => {
        if (!STATE.cues.length && getVideoId() && STATE.settings?.enabled) {
          console.info("[SubLearn] retry load after delay");
          STATE.videoId = "";
          onNavigate();
        }
      }, 3500);
    }
  })();
})();
