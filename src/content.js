/**
 * SubLearn — content script (ISOLATED world)
 * Dual bilingual subtitles on YouTube + word lookup + auto-pause + panel.
 */
(function () {
  "use strict";

  const STATE = {
    settings: null,
    videoId: "",
    cues: [], // { start, end, text, translation }
    activeIndex: -1,
    loading: false,
    loadToken: 0,
    panelOpen: false,
    lastAutoPauseIndex: -1,
    dictCache: new Map(),
    pageReady: false,
    vocabWords: new Set(),
  };

  // ---------- utilities ----------
  function $(sel, root = document) {
    return root.querySelector(sel);
  }
  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }
  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(res || { ok: false });
          }
        });
      } catch (e) {
        resolve({ ok: false, error: String(e) });
      }
    });
  }

  function getVideoId() {
    const u = new URL(location.href);
    if (u.pathname === "/watch") return u.searchParams.get("v") || "";
    const m = u.pathname.match(/\/shorts\/([^/?]+)/);
    return m ? m[1] : "";
  }

  function getVideoEl() {
    return (
      document.querySelector("#movie_player video.html5-main-video") ||
      document.querySelector("#movie_player video") ||
      document.querySelector("ytd-player video") ||
      document.querySelector("video.html5-main-video") ||
      document.querySelector("video")
    );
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
      const onMsg = (event) => {
        if (event.source !== window) return;
        const d = event.data;
        if (!d || d.source !== "sublearn-page") return;
        if (d.requestId !== requestId) return;
        done = true;
        window.removeEventListener("message", onMsg);
        resolve(d);
      };
      window.addEventListener("message", onMsg);
      window.postMessage(
        { source: "sublearn-content", type, requestId, ...payload },
        "*"
      );
      setTimeout(() => {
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

  // ---------- caption parsing ----------
  function cleanCueText(text) {
    return decodeHtml(text || "")
      .replace(/\n/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function parseXmlCaptions(xmlText) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, "text/xml");
    const cues = [];

    // Classic: <text start="1.2" dur="2.1">...</text>
    for (const n of doc.querySelectorAll("text")) {
      const start = parseFloat(n.getAttribute("start") || "0");
      const dur = parseFloat(n.getAttribute("dur") || "0");
      const text = cleanCueText(n.textContent || "");
      if (text) cues.push({ start, end: start + (dur || 2.5), text });
    }
    if (cues.length) return cues;

    // timedtext format 3 (ANDROID): <p t="1200" d="2160">...  (ms)
    for (const n of doc.querySelectorAll("body > p, timedtext p, p")) {
      const tAttr = n.getAttribute("t");
      const dAttr = n.getAttribute("d");
      if (tAttr == null) continue;
      const startMs = parseFloat(tAttr);
      const durMs = parseFloat(dAttr || "2500");
      // If values look like seconds already (< 10 and has decimals), treat as sec
      let start = startMs;
      let dur = durMs;
      if (startMs > 50 || Number.isInteger(startMs)) {
        start = startMs / 1000;
        dur = (durMs || 2500) / 1000;
      }
      const text = cleanCueText(n.textContent || "");
      if (text) cues.push({ start, end: start + (dur || 2.5), text });
    }
    return cues;
  }

  function parseJson3Captions(jsonText) {
    try {
      const data = JSON.parse(jsonText);
      const events = data.events || [];
      const cues = [];
      let pending = null;

      for (const ev of events) {
        if (!ev.segs) continue;
        const piece = ev.segs
          .map((s) => s.utf8 || "")
          .join("")
          .replace(/\n/g, " ");
        if (!piece || piece === "\n") continue;

        if (ev.aAppend && pending) {
          pending.text = cleanCueText(pending.text + " " + piece);
          if (ev.dDurationMs) {
            pending.end = pending.start + ev.dDurationMs / 1000;
          }
          if (pending.segs) {
            pending.segs = pending.segs.concat(ev.segs);
          }
          continue;
        }

        if (pending) cues.push(pending);
        const start = (ev.tStartMs || 0) / 1000;
        const dur = (ev.dDurationMs || 2500) / 1000;
        pending = {
          start,
          end: start + dur,
          text: cleanCueText(piece),
          segs: ev.segs
        };
      }
      if (pending?.text) cues.push(pending);
      return cues.filter((c) => c.text);
    } catch {
      return [];
    }
  }

  function parseVttCaptions(vtt) {
    const cues = [];
    const blocks = vtt.replace(/\r/g, "").split(/\n\n+/);
    for (const block of blocks) {
      const lines = block.split("\n").filter(Boolean);
      if (!lines.length) continue;
      const timeLine = lines.find((l) => l.includes("-->"));
      if (!timeLine) continue;
      const m = timeLine.match(
        /(\d{1,2}:)?(\d{1,2}):(\d{2}\.\d{3})\s*-->\s*(\d{1,2}:)?(\d{1,2}):(\d{2}\.\d{3})/
      );
      if (!m) continue;
      const toSec = (h, min, sec) =>
        (h ? parseInt(h, 10) * 3600 : 0) + parseInt(min, 10) * 60 + parseFloat(sec);
      const start = toSec(m[1], m[2], m[3]);
      const end = toSec(m[4], m[5], m[6]);
      const text = cleanCueText(
        lines
          .slice(lines.indexOf(timeLine) + 1)
          .join(" ")
          .replace(/<[^>]+>/g, "")
      );
      if (text) cues.push({ start, end, text });
    }
    return cues;
  }

  function parseCaptionPayload(text) {
    if (!text) return [];
    const trimmed = text.trim();
    if (trimmed.startsWith("{")) return parseJson3Captions(trimmed);
    if (trimmed.startsWith("WEBVTT") || trimmed.includes("-->")) {
      const vtt = parseVttCaptions(trimmed);
      if (vtt.length) return vtt;
    }
    if (
      trimmed.startsWith("<") ||
      trimmed.includes("<text") ||
      trimmed.includes("<p ") ||
      trimmed.includes("timedtext")
    ) {
      return parseXmlCaptions(trimmed);
    }
    try {
      return parseJson3Captions(trimmed);
    } catch {
      return [];
    }
  }

  function decodeHtml(str) {
    const el = document.createElement("textarea");
    el.innerHTML = str;
    return el.value
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">");
  }

  function pickBestTrack(tracks, preferred = "en") {
    if (!tracks?.length) return null;
    const score = (t) => {
      let s = 0;
      const lang = (t.languageCode || "").toLowerCase();
      if (lang === preferred || lang.startsWith(preferred + "-")) s += 100;
      if (lang.startsWith("en")) s += 80;
      if (lang === "en-US" || lang === "en-GB") s += 10;
      if (t.kind !== "asr") s += 25;
      // prefer non-empty name tracks slightly less than manual
      return s;
    };
    return [...tracks].sort((a, b) => score(b) - score(a))[0];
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

  function tracksFromPlayerResponse(pr) {
    const tracks =
      pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    return tracks.map((t) => ({
      baseUrl: t.baseUrl,
      languageCode: t.languageCode || "",
      name: t.name?.simpleText || t.name?.runs?.[0]?.text || t.languageCode || "",
      kind: t.kind || "",
      vssId: t.vssId || "",
    }));
  }

  function getTracksFromDomScripts() {
    try {
      const scripts = document.querySelectorAll("script");
      for (const s of scripts) {
        const t = s.textContent || "";
        if (!t.includes("captionTracks") && !t.includes("ytInitialPlayerResponse")) {
          continue;
        }
        if (t.includes("ytInitialPlayerResponse")) {
          const pr = extractJsonAssign(t, "ytInitialPlayerResponse");
          const tracks = tracksFromPlayerResponse(pr);
          if (tracks.length) return tracks;
        }
        // raw captionTracks array snippet
        const m = t.match(/"captionTracks"\s*:\s*(\[[\s\S]*?\])\s*,\s*"/);
        if (m) {
          try {
            // baseUrl is often escaped; try JSON parse of array
            const arr = JSON.parse(m[1].replace(/\\u0026/g, "&"));
            if (Array.isArray(arr) && arr.length) {
              return arr.map((x) => ({
                baseUrl: (x.baseUrl || "").replace(/\\u0026/g, "&"),
                languageCode: x.languageCode || "",
                name: x.name?.simpleText || x.languageCode || "",
                kind: x.kind || "",
                vssId: x.vssId || "",
              }));
            }
          } catch (_) {}
        }
      }
    } catch (e) {
      console.warn("[SubLearn] DOM script parse failed", e);
    }
    return [];
  }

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

  function appendFmtSafe(baseUrl, fmt) {
    if (!baseUrl) return baseUrl;
    if (baseUrl.includes("fmt=")) return baseUrl;
    return baseUrl + (baseUrl.includes("?") ? "&" : "?") + "fmt=" + fmt;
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

  function mergeShortCues(cues, maxGap = 0.4, maxLen = 100) {
    if (!cues.length) return [];
    const out = [];
    let cur = { ...cues[0] };
    for (let i = 1; i < cues.length; i++) {
      const n = cues[i];
      const gap = n.start - cur.end;
      if (gap <= maxGap && (cur.text + " " + n.text).length <= maxLen) {
        cur.text = (cur.text + " " + n.text).replace(/\s+/g, " ").trim();
        cur.end = Math.max(cur.end, n.end);
        if (cur.segs && n.segs) {
          const offsetMs = (n.start - cur.start) * 1000;
          const adjustedSegs = n.segs.map((s) => ({
            ...s,
            tOffsetMs: s.tOffsetMs !== undefined ? s.tOffsetMs + offsetMs : offsetMs,
          }));
          cur.segs = cur.segs.concat(adjustedSegs);
        }
      } else {
        out.push(cur);
        cur = { ...n };
      }
    }
    out.push(cur);
    return out;
  }

  const COMMON_PHRASES = new Set([
    "look at", "look for", "look up", "look after", "look forward to",
    "get up", "get out", "get in", "get off", "get on", "get away", "get over",
    "go on", "go out", "go in", "go off", "go through", "go back", "go away",
    "take off", "take out", "take over", "take in", "take care of",
    "put on", "put off", "put out", "put up", "put down",
    "give up", "give in", "give away", "give back",
    "turn on", "turn off", "turn up", "turn down", "turn out", "turn around",
    "run out", "run away", "run into", "run over",
    "come on", "come out", "come in", "come back", "come up", "come across",
    "find out", "figure out", "point out", "carry out", "work out",
    "set up", "set out", "set off",
    "make up", "make out", "make sure",
    "of course", "by the way", "at all", "at least", "at most", "at first", "at last",
    "in front of", "so that", "such as", "according to", "due to", "because of",
    "instead of", "as well as", "as long as", "as soon as", "up to", "so far"
  ]);

  function findPhrasesAndLiaisons(words) {
    const n = words.length;
    const groups = [];
    const groupedIndices = new Set();

    // 1) Find phrases (longest match first)
    for (let len = 3; len >= 2; len--) {
      for (let i = 0; i <= n - len; i++) {
        let alreadyGrouped = false;
        for (let k = 0; k < len; k++) {
          if (groupedIndices.has(i + k)) {
            alreadyGrouped = true;
            break;
          }
        }
        if (alreadyGrouped) continue;

        const slice = words.slice(i, i + len).map((w) => w.toLowerCase());
        const phraseStr = slice.join(" ");
        if (COMMON_PHRASES.has(phraseStr)) {
          const indices = [];
          for (let k = 0; k < len; k++) {
            indices.push(i + k);
            groupedIndices.add(i + k);
          }
          groups.push({ type: "phrase", indices });
        }
      }
    }

    const isVowel = (ch) => "aeiou".includes(ch.toLowerCase());
    const isConsonant = (ch) => /^[b-df-hj-np-tv-z]$/i.test(ch);

    const endsWithConsonantSound = (w) => {
      if (!w) return false;
      const len = w.length;
      const last = w[len - 1].toLowerCase();
      if (isConsonant(last)) return true;
      if (last === "e" && len >= 2) {
        const prev = w[len - 2].toLowerCase();
        if (isConsonant(prev) && prev !== "e") return true;
      }
      return false;
    };

    const startsWithVowelSound = (w) => {
      if (!w) return false;
      const first = w[0].toLowerCase();
      return isVowel(first);
    };

    // 2) Find liaisons (linking sounds)
    for (let i = 0; i < n - 1; i++) {
      if (groupedIndices.has(i) || groupedIndices.has(i + 1)) continue;

      const w1 = words[i];
      const w2 = words[i + 1];

      if (endsWithConsonantSound(w1) && startsWithVowelSound(w2)) {
        groups.push({ type: "liaison", indices: [i, i + 1] });
        groupedIndices.add(i);
        groupedIndices.add(i + 1);
        i++;
      }
    }

    // 3) Single words
    for (let i = 0; i < n; i++) {
      if (!groupedIndices.has(i)) {
        groups.push({ type: "single", indices: [i] });
      }
    }

    groups.sort((a, b) => a.indices[0] - b.indices[0]);
    return groups;
  }

  function assignWordTimings(cue, segs = null) {
    const wordRegex = /[a-zA-Z]+(?:[''][a-zA-Z]+)?/g;
    const matches = cue.text.match(wordRegex) || [];
    if (!matches.length) {
      cue.words = [];
      cue.wordGroups = [];
      return;
    }

    const dur = cue.end - cue.start;
    let timings = [];

    if (segs && segs.length) {
      for (const seg of segs) {
        const segText = seg.utf8 || "";
        const segWords = segText.match(wordRegex) || [];
        const tOffset = seg.tOffsetMs !== undefined ? seg.tOffsetMs / 1000 : null;
        for (const w of segWords) {
          timings.push({
            word: w.toLowerCase(),
            start: tOffset !== null ? cue.start + tOffset : null,
          });
        }
      }
    }

    cue.words = matches.map((m, idx) => {
      let start = null;
      if (timings[idx] && timings[idx].start !== null) {
        start = timings[idx].start;
      }
      return {
        text: m,
        start: start,
        end: null,
      };
    });

    const hasSegmentTimings = cue.words.some((w) => w.start !== null && w.start > cue.start);

    if (hasSegmentTimings) {
      let lastStart = cue.start;
      for (let i = 0; i < cue.words.length; i++) {
        if (cue.words[i].start === null) {
          let nextStart = cue.end;
          for (let j = i + 1; j < cue.words.length; j++) {
            if (cue.words[j].start !== null) {
              nextStart = cue.words[j].start;
              break;
            }
          }
          cue.words[i].start = lastStart + (nextStart - lastStart) / 2;
        }
        lastStart = cue.words[i].start;
      }

      for (let i = 0; i < cue.words.length; i++) {
        cue.words[i].end = i + 1 < cue.words.length ? cue.words[i + 1].start : cue.end;
      }
    } else {
      const wordDur = dur / cue.words.length;
      for (let i = 0; i < cue.words.length; i++) {
        cue.words[i].start = cue.start + i * wordDur;
        cue.words[i].end = cue.start + (i + 1) * wordDur;
      }
    }

    // Partition words into phrases and liaisons
    const wordListLower = matches.map((w) => w.toLowerCase());
    const groups = findPhrasesAndLiaisons(wordListLower);

    const wordGroups = new Array(matches.length);
    groups.forEach((g, gIdx) => {
      g.indices.forEach((wIdx) => {
        wordGroups[wIdx] = {
          groupIdx: gIdx,
          type: g.type,
          size: g.indices.length,
        };
      });
    });
    cue.wordGroups = wordGroups;
  }

  async function translateCuesProgressive(token) {
    if (!STATE.cues.length) return;
    const BATCH = 12;
    const from = "en";
    const to = STATE.settings?.nativeLang || "zh-CN";

    for (let i = 0; i < STATE.cues.length; i += BATCH) {
      if (token !== STATE.loadToken) return;
      const slice = STATE.cues.slice(i, i + BATCH);
      const texts = slice.map((c) => c.text);
      const tr = await send({
        type: "TRANSLATE_BATCH",
        texts,
        from,
        to,
      });
      if (token !== STATE.loadToken) return;
      const translations = tr?.ok ? tr.translations : null;
      if (translations) {
        for (let j = 0; j < slice.length; j++) {
          STATE.cues[i + j].translation = translations[j] || "";
        }
        // refresh active line + panel
        if (STATE.activeIndex >= i && STATE.activeIndex < i + BATCH) {
          renderCue(STATE.activeIndex);
        }
        // lightweight panel refresh of translated range
        updatePanelTranslations(i, i + slice.length);
      }
      updateStatus(
        `翻译中… ${Math.min(i + BATCH, STATE.cues.length)}/${STATE.cues.length}`
      );
    }
    if (token === STATE.loadToken) {
      updateStatus(`就绪 · ${STATE.cues.length} 句`);
      renderPanelList();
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
        const ordered = [...tracks].sort((a, b) => {
          const score = (t) => {
            const lang = (t.languageCode || "").toLowerCase();
            let s = 0;
            if (lang.startsWith("en")) s += 50;
            if (lang === preferred) s += 30;
            if (t.kind !== "asr") s += 15;
            // WEB tracks with exp=xpe often empty without pot
            if ((t.baseUrl || "").includes("exp=xpe")) s -= 40;
            return s;
          };
          return score(b) - score(a);
        });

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

      translateCuesProgressive(token).catch((e) => {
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
        <span class="sl-status" id="sl-status">SubLearn</span>
      </div>

      <aside id="sublearn-panel" class="sl-panel" hidden>
        <div class="sl-panel-head">
          <strong>字幕列表</strong>
          <button class="sl-dict-close" id="sl-panel-close">×</button>
        </div>
        <div class="sl-panel-hint">点击句子跳转 · A/D 上下句 · S 重播 · ↻ 重新加载</div>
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
    $("#sl-reload-btn").addEventListener("click", () => {
      const vid = getVideoId();
      if (!vid) return;
      STATE.videoId = "";
      showToast("重新加载字幕…");
      loadCuesForVideo(vid).then(() => {
        STATE.videoId = vid;
      });
    });
    $("#sl-prev-btn").addEventListener("click", () => jumpCue(-1));
    $("#sl-next-btn").addEventListener("click", () => jumpCue(1));
    $("#sl-replay-btn").addEventListener("click", () => replayCue());
    $("#sl-dict-close").addEventListener("click", hideDict);
    $("#sl-dict-audio").addEventListener("click", () => {
      const word = $("#sl-dict-word").textContent;
      if (word) {
        const audio = new Audio(`https://dict.youdao.com/dictvoice?type=2&audio=${encodeURIComponent(word)}`);
        audio.play().catch(err => console.error("Audio play failed:", err));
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
  }

  function isWordInVocab(cleanWord) {
    if (!STATE.vocabWords) return false;
    if (STATE.vocabWords.has(cleanWord)) return true;

    const fallbacks = [];
    if (cleanWord.endsWith("ies")) {
      fallbacks.push(cleanWord.slice(0, -3) + "y");
    }
    if (cleanWord.endsWith("es") && cleanWord.length > 3) {
      fallbacks.push(cleanWord.slice(0, -2));
    }
    if (cleanWord.endsWith("s") && !cleanWord.endsWith("ss") && cleanWord.length > 2) {
      fallbacks.push(cleanWord.slice(0, -1));
    }
    if (cleanWord.endsWith("ed") && cleanWord.length > 3) {
      fallbacks.push(cleanWord.slice(0, -2));
      fallbacks.push(cleanWord.slice(0, -1));
    }
    if (cleanWord.endsWith("ing") && cleanWord.length > 4) {
      fallbacks.push(cleanWord.slice(0, -3));
      fallbacks.push(cleanWord.slice(0, -3) + "e");
    }

    for (const fallback of fallbacks) {
      if (STATE.vocabWords.has(fallback)) return true;
    }
    return false;
  }

  function tokenizeToWords(cue, cueIndex) {
    if (!cue) return "";
    const parts = cue.text.split(/([a-zA-Z]+(?:[''][a-zA-Z]+)?)/);
    let wordIdx = 0;
    return parts
      .filter((p) => p.length)
      .map((p) => {
        if (/^[a-zA-Z]/.test(p)) {
          const wIdx = wordIdx++;
          const groupInfo = cue.wordGroups && cue.wordGroups[wIdx];
          const cleanWord = p.toLowerCase().replace(/[^a-z'-]/g, "");
          const isSaved = isWordInVocab(cleanWord);
          const isHard = typeof EASY_WORDS !== "undefined" && !EASY_WORDS.has(cleanWord);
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
    const parts = text.split(/([a-zA-Z]+(?:[''][a-zA-Z]+)?)/);
    return parts
      .filter((p) => p.length)
      .map((p) => {
        if (/^[a-zA-Z]/.test(p)) {
          const cleanWord = p.toLowerCase().replace(/[^a-z'-]/g, "");
          const isSaved = isWordInVocab(cleanWord);
          const isHard = typeof EASY_WORDS !== "undefined" && !EASY_WORDS.has(cleanWord);
          const highlightClass = isSaved ? "sl-word-saved" : (isHard ? "sl-word-hard" : "");
          return `<span class="sl-word ${highlightClass}" data-word="${escapeAttr(p)}" data-cue-idx="${cueIndex}">${escapeHtml(p)}</span>`;
        }
        return `<span>${escapeHtml(p)}</span>`;
      })
      .join("");
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
  function escapeAttr(s) {
    return escapeHtml(s).replace(/'/g, "&#39;");
  }

  function renderCue(index) {
    const target = $("#sl-target");
    const native = $("#sl-native");
    if (!target || !native) return;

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

    document.querySelectorAll(".sl-panel-item.sl-active").forEach((el) => {
      el.classList.remove("sl-active");
    });
    const row = document.querySelector(`.sl-panel-item[data-i="${index}"]`);
    if (row) {
      row.classList.add("sl-active");
      if (STATE.panelOpen) row.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }

  function renderPanelList() {
    const list = $("#sl-panel-list");
    if (!list) return;
    list.innerHTML = STATE.cues
      .map(
        (c, i) => `
      <div class="sl-panel-item" data-i="${i}">
        <div class="sl-panel-time">${formatTime(c.start)}</div>
        <div class="sl-panel-en">${tokenizeSidebarWords(c.text, i)}</div>
        <div class="sl-panel-zh">${escapeHtml(c.translation || "")}</div>
      </div>`
      )
      .join("");
    list.querySelectorAll(".sl-panel-item").forEach((el) => {
      el.addEventListener("click", (e) => {
        if (e.target.closest(".sl-word")) return;
        seekToCue(Number(el.dataset.i), true);
      });
    });
    list.querySelectorAll(".sl-word").forEach((wordSpan) => {
      wordSpan.addEventListener("click", onWordClick);
    });
  }

  function scrollPanelToActive() {
    document
      .querySelector(`.sl-panel-item[data-i="${STATE.activeIndex}"]`)
      ?.scrollIntoView({ block: "center" });
  }

  function formatTime(sec) {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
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
    if (!video || !STATE.cues.length) return;

    const t = video.currentTime;
    const idx = findCueIndex(t);

    if (idx !== STATE.activeIndex) {
      if (
        STATE.settings.autoPause &&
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
    }

    updateWordHighlight(t);
  }

  function updateWordHighlight(currentTime) {
    if (STATE.activeIndex < 0 || STATE.activeIndex >= STATE.cues.length) return;
    const cue = STATE.cues[STATE.activeIndex];
    if (!cue || !cue.words || !cue.words.length) return;

    let activeWordIdx = -1;
    for (let i = 0; i < cue.words.length; i++) {
      const w = cue.words[i];
      if (currentTime >= w.start && currentTime <= w.end) {
        activeWordIdx = i;
        break;
      }
    }

    const target = $("#sl-target");
    if (!target) return;

    let activeGroupIdx = -1;
    if (activeWordIdx !== -1 && cue.wordGroups && cue.wordGroups[activeWordIdx]) {
      activeGroupIdx = cue.wordGroups[activeWordIdx].groupIdx;
    }

    const wordEls = target.querySelectorAll(".sl-word");
    wordEls.forEach((el) => {
      const idx = parseInt(el.dataset.wordIdx, 10);
      let isActive = false;
      if (activeGroupIdx !== -1 && cue.wordGroups && cue.wordGroups[idx]) {
        isActive = cue.wordGroups[idx].groupIdx === activeGroupIdx;
      } else {
        isActive = idx === activeWordIdx;
      }

      if (isActive) {
        el.classList.add("sl-word-active");
      } else {
        el.classList.remove("sl-word-active");
      }
    });

    const groupEls = target.querySelectorAll(".sl-group");
    groupEls.forEach((el) => {
      const gIdx = parseInt(el.dataset.groupIdx, 10);
      if (gIdx === activeGroupIdx) {
        el.classList.add("sl-group-active");
      } else {
        el.classList.remove("sl-group-active");
      }
    });
  }

  function seekToCue(index, play = false) {
    if (index < 0 || index >= STATE.cues.length) return;
    const video = getVideoEl();
    if (!video) return;
    const cue = STATE.cues[index];
    video.currentTime = cue.start + 0.01;
    STATE.activeIndex = index;
    STATE.lastAutoPauseIndex = -1;
    renderCue(index);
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

    let entry = STATE.dictCache.get(word.toLowerCase());
    if (!entry) {
      const res = await send({ type: "LOOKUP_WORD", word });
      if (res?.error && (res.error.includes("context") || res.error.includes("invalidated"))) {
        $("#sl-dict-body").innerHTML = "<div class='sl-muted'>插件已更新或重新安装，请<a href='javascript:location.reload()' style='color:var(--sl-accent);text-decoration:underline;'>刷新页面</a>后继续使用。</div>";
        return;
      }
      entry = res?.entry;
      if (entry) STATE.dictCache.set(word.toLowerCase(), entry);
    }

    if (!entry) {
      $("#sl-dict-body").innerHTML = "<div class='sl-muted'>未找到释义</div>";
      return;
    }

    $("#sl-dict-word").textContent = entry.word;
    $("#sl-dict-phonetic").textContent = entry.phonetic || "";
    $("#sl-dict-audio").style.display = "inline-flex";
    $("#sl-dict-zh").textContent = entry.zh ? `中文：${entry.zh}` : "";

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

    const cueIdxStr = span.dataset.cueIdx;
    const cueIdx = (cueIdxStr !== undefined && cueIdxStr !== "") ? Number(cueIdxStr) : STATE.activeIndex;
    const cue = STATE.cues[cueIdx];
    $("#sl-save-word").onclick = async () => {
      const res = await send({
        type: "ADD_VOCAB",
        word: entry.word,
        meaning:
          entry.zh || entry.meanings?.[0]?.definitions?.[0]?.definition || "",
        phonetic: entry.phonetic || "",
        context: cue?.text || "",
        videoId: STATE.videoId,
        videoTitle: document.title.replace(/ - YouTube$/, ""),
      });
      if (res?.error && (res.error.includes("context") || res.error.includes("invalidated"))) {
        showToast("插件已被重装/更新，请刷新页面后再试");
      } else if (res?.duplicated) {
        showToast("生词本中已有该词");
      } else if (res?.ok) {
        showToast(`已收藏：${entry.word}`);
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
    if (!STATE.settings?.enabled) return;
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
    STATE.settings = res?.settings || {
      enabled: true,
      showNative: true,
      showTarget: true,
      targetLang: "en",
      nativeLang: "zh-CN",
      autoPause: false,
      hoverReveal: false,
      fontSize: 20,
      opacity: 0.92,
      position: "bottom",
      blurNative: false,
    };

    const vocabRes = await send({ type: "GET_VOCAB" });
    if (vocabRes && vocabRes.vocab) {
      STATE.vocabWords = new Set(vocabRes.vocab.map((v) => v.word.toLowerCase()));
    }
  }

  let timeRaf = 0;
  function startTicker() {
    cancelAnimationFrame(timeRaf);
    const tick = () => {
      onTimeUpdate();
      timeRaf = requestAnimationFrame(tick);
    };
    timeRaf = requestAnimationFrame(tick);
  }

  function bindVideo() {
    const video = getVideoEl();
    if (!video || video.dataset.sublearnBound) return;
    video.dataset.sublearnBound = "1";
    video.addEventListener("seeked", onTimeUpdate);
    video.addEventListener("play", () => {
      if (STATE.lastAutoPauseIndex === STATE.activeIndex) {
        STATE.lastAutoPauseIndex = -1;
      }
    });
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

    if (vid === STATE.videoId && STATE.cues.length) return;

    STATE.videoId = vid;
    if (STATE.settings?.enabled !== false) {
      await loadCuesForVideo(vid);
    } else {
      updateStatus("已关闭 — 点击 Aa 开启");
    }
  }

  function watchNavigation() {
    let last = location.href;
    setInterval(() => {
      if (location.href !== last) {
        last = location.href;
        setTimeout(onNavigate, 700);
      }
      bindVideo();
      ensureOverlayUI();
    }, 800);

    document.addEventListener("yt-navigate-finish", () => {
      setTimeout(onNavigate, 500);
    });
    const _push = history.pushState;
    history.pushState = function () {
      _push.apply(this, arguments);
      setTimeout(onNavigate, 600);
    };
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === "SETTINGS_UPDATED" && msg.settings) {
      applySettings(msg.settings);
      if (msg.settings.enabled && !STATE.cues.length && getVideoId()) {
        loadCuesForVideo(getVideoId());
      }
    }
    if (msg.type === "VOCAB_UPDATED") {
      STATE.vocabWords = new Set((msg.vocab || []).map((v) => v.word.toLowerCase()));
      renderCue(STATE.activeIndex);
      renderPanelList();
    }
  });

  (async function main() {
    console.info("[SubLearn] content script boot");
    await initSettings();
    ensurePageBridge();
    ensureUI();
    applySettings(STATE.settings);
    startTicker();
    watchNavigation();
    document.addEventListener("keydown", onKeyDown, true);

    if (getVideoId()) {
      // Give player time to hydrate captions metadata
      setTimeout(onNavigate, 1000);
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
