/**
 * SubLearn — background service worker
 * Handles translation, dictionary lookup, and storage bridging.
 */

const DEFAULT_SETTINGS = {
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

// --- Translation ---
async function translateTexts(texts, from = "en", to = "zh-CN") {
  if (!texts?.length) return [];
  const results = new Array(texts.length).fill("");
  const CONCURRENCY = 5;
  let cursor = 0;

  async function worker() {
    while (cursor < texts.length) {
      const i = cursor++;
      results[i] = await translateOne(texts[i], from, to);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, texts.length) }, () => worker())
  );
  return results;
}

async function translateOne(text, from, to) {
  if (!text?.trim()) return "";

  // 1) Google free endpoint
  try {
    const url =
      `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${from}&tl=${to}&dt=t&q=${encodeURIComponent(
        text
      )}`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      const out = (data[0] || []).map((s) => s[0]).join("");
      if (out) return out;
    }
  } catch (e) {
    console.warn("[SubLearn] gtx translate fail", e);
  }

  // 2) MyMemory fallback
  try {
    const langpair = `${from}|${to === "zh-CN" ? "zh-CN" : to}`;
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(
      text.slice(0, 450)
    )}&langpair=${encodeURIComponent(langpair)}`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      const out = data?.responseData?.translatedText;
      if (out && !/MYMEMORY WARNING/i.test(out)) return out;
    }
  } catch (e) {
    console.warn("[SubLearn] mymemory fail", e);
  }

  return "";
}

// --- Dictionary ---
async function lookupWord(word, context = "") {
  const clean = (word || "").toLowerCase().replace(/[^a-z'-]/gi, "");
  if (!clean) return null;

  // Get context-aware translation if context is provided
  let zh = "";
  if (context) {
    try {
      const ctxQuery = `the word '${clean}' in the sentence '${context}'`;
      const ctxTranslation = await translateOne(ctxQuery, "en", "zh-CN");
      
      const matches = [];
      const regex = /[“"']([^“”"']+)[”"']/g;
      let m;
      while ((m = regex.exec(ctxTranslation)) !== null) {
        matches.push(m[1].trim());
      }
      
      let candidate = "";
      if (matches.length >= 2) {
        candidate = matches[1];
      } else if (matches.length === 1) {
        candidate = matches[0];
      }
      
      if (candidate && candidate.length <= 8) {
        zh = candidate;
      }
    } catch (e) {
      console.warn("[SubLearn] context translate fail", e);
    }
  }

  // Fallback to normal word translation
  if (!zh) {
    zh = await translateOne(clean, "en", "zh-CN");
  }

  try {
    const res = await fetch(
      `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(clean)}`
    );
    if (!res.ok) {
      return {
        word: clean,
        phonetic: "",
        meanings: [{ partOfSpeech: "", definitions: [{ definition: zh || clean }] }],
        zh,
        source: "translate",
      };
    }
    const data = await res.json();
    const entry = data[0];
    const meanings = (entry.meanings || []).slice(0, 3).map((m) => ({
      partOfSpeech: m.partOfSpeech || "",
      definitions: (m.definitions || []).slice(0, 2).map((d) => ({
        definition: d.definition,
        example: d.example || "",
      })),
    }));
    return {
      word: entry.word || clean,
      phonetic: entry.phonetic || entry.phonetics?.[0]?.text || "",
      meanings,
      zh,
      source: "dictionary",
    };
  } catch (e) {
    console.warn("[SubLearn] dictionary error", e);
    return {
      word: clean,
      phonetic: "",
      meanings: [{ partOfSpeech: "", definitions: [{ definition: zh || clean }] }],
      zh,
      source: "translate",
    };
  }
}

// --- YouTube captions via Innertube (ANDROID/IOS avoid WEB PoToken / exp=xpe) ---
const INNERTUBE_KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const INNERTUBE_CLIENTS = [
  {
    clientName: "ANDROID",
    clientVersion: "20.10.38",
    androidSdkVersion: 30,
    hl: "en",
    gl: "US",
  },
  {
    clientName: "IOS",
    clientVersion: "20.10.4",
    deviceMake: "Apple",
    deviceModel: "iPhone16,2",
    hl: "en",
    gl: "US",
  },
];

function scoreTrack(t, preferred = "en") {
  const lang = (t.languageCode || "").toLowerCase();
  let s = 0;
  if (lang === preferred || lang.startsWith(preferred + "-")) s += 100;
  if (lang.startsWith("en")) s += 80;
  if (t.kind !== "asr") s += 25;
  return s;
}

function appendFmt(baseUrl, fmt) {
  // NEVER re-parse signed URLs with URLSearchParams — breaks signature.
  if (!baseUrl) return baseUrl;
  if (baseUrl.includes("fmt=")) return baseUrl;
  return baseUrl + (baseUrl.includes("?") ? "&" : "?") + "fmt=" + fmt;
}

async function innertubePlayer(videoId, client) {
  const body = JSON.stringify({
    context: { client },
    videoId,
  });
  const res = await fetch(
    `https://www.youtube.com/youtubei/v1/player?key=${INNERTUBE_KEY}&prettyPrint=false`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": UA,
      },
      body,
    }
  );
  if (!res.ok) throw new Error(`player HTTP ${res.status}`);
  return res.json();
}

async function fetchUrlText(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA },
    credentials: "omit",
  });
  if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, text: "" };
  const text = await res.text();
  return { ok: !!text && text.length > 20, text, error: text ? "" : "empty body" };
}

async function fetchVideoCaptions(videoId, preferredLang = "en") {
  const errors = [];
  for (const client of INNERTUBE_CLIENTS) {
    try {
      const data = await innertubePlayer(videoId, client);
      const tracks =
        data?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
      if (!tracks.length) {
        errors.push(`${client.clientName}: no tracks`);
        continue;
      }
      const ordered = [...tracks].sort(
        (a, b) => scoreTrack(b, preferredLang) - scoreTrack(a, preferredLang)
      );

      for (const track of ordered) {
        const base = (track.baseUrl || "")
          .replace(/\\u0026/g, "&")
          .replace(/&amp;/g, "&");
        if (!base) continue;

        // Prefer json3, then raw xml/srv3
        const candidates = [
          appendFmt(base, "json3"),
          base,
          appendFmt(base, "srv3"),
        ];
        // de-dupe
        const seen = new Set();
        for (const url of candidates) {
          if (seen.has(url)) continue;
          seen.add(url);
          const result = await fetchUrlText(url);
          if (result.ok) {
            return {
              ok: true,
              text: result.text,
              track: {
                languageCode: track.languageCode || "",
                name:
                  track.name?.simpleText ||
                  track.name?.runs?.[0]?.text ||
                  track.languageCode ||
                  "",
                kind: track.kind || "",
              },
              client: client.clientName,
              urlPreview: url.slice(0, 120),
            };
          }
          errors.push(
            `${client.clientName}/${track.languageCode}: ${result.error || "fail"}`
          );
        }
      }
    } catch (e) {
      errors.push(`${client.clientName}: ${e.message || e}`);
    }
  }
  return { ok: false, error: errors.join(" | ") || "all clients failed" };
}

async function fetchCaptionUrl(url) {
  const clean = (url || "").replace(/\\u0026/g, "&").replace(/&amp;/g, "&");
  if (!clean) return { ok: false, error: "empty url" };
  // If WEB url has exp=xpe it usually returns empty without pot — still try once
  const candidates = [appendFmt(clean, "json3"), clean];
  const seen = new Set();
  for (const u of candidates) {
    if (seen.has(u)) continue;
    seen.add(u);
    const r = await fetchUrlText(u);
    if (r.ok) return { ok: true, text: r.text };
  }
  return { ok: false, error: "empty or blocked (possibly PoToken required)" };
}

// --- Longman Dictionary Lookup ---
async function getLongmanDefinition(word, context = "", wordZh = "") {
  const clean = (word || "").toLowerCase().replace(/[^a-z'-]/gi, "");
  if (!clean) return "";

  async function fetchSenses(w) {
    try {
      const url = `https://www.ldoceonline.com/dictionary/${encodeURIComponent(w)}`;
      const res = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
        }
      });
      if (!res.ok) return [];
      const html = await res.text();
      if (html.includes("class=\"didyoumean\"") || html.includes("Suggestions for ")) {
        return [];
      }
      
      const sensesRaw = html.split('<span class="Sense"');
      const results = [];
      for (let i = 1; i < sensesRaw.length; i++) {
        const senseHtml = sensesRaw[i];
        const defMatch = senseHtml.match(/<span class="DEF"[^>]*>([\s\S]*?)<\/span>/);
        if (!defMatch) continue;
        const def = defMatch[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
        
        const exampleRegex = /<span class="EXAMPLE"[^>]*>([\s\S]*?)<\/span>/g;
        const examples = [];
        let exMatch;
        while ((exMatch = exampleRegex.exec(senseHtml)) !== null) {
          let ex = exMatch[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
          if (ex) examples.push(ex);
        }
        results.push({ def, examples });
      }
      
      if (results.length === 0) {
        const defRegex = /<span class="DEF"[^>]*>([\s\S]*?)<\/span>/g;
        let match;
        while ((match = defRegex.exec(html)) !== null) {
          let d = match[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
          if (d) results.push({ def: d, examples: [] });
        }
      }
      return results;
    } catch (e) {
      console.warn(`[SubLearn] fetchSenses error for ${w}:`, e);
      return [];
    }
  }

  async function getBestMatch(sensesList) {
    if (!sensesList || sensesList.length === 0) return "";
    
    if (context || wordZh) {
      try {
        const topSenses = sensesList.slice(0, 20);
        const batchText = topSenses.map(s => s.def).join("\n---\n");
        const translatedBatch = await translateOne(batchText, "en", "zh-CN");
        const translatedDefs = translatedBatch.split(/\s*\n---\n\s*/);
        
        let bestScore = -1;
        let bestIndex = 0;
        
        for (let i = 0; i < topSenses.length; i++) {
          const s = topSenses[i];
          const defZh = translatedDefs[i] || "";
          let score = 0;
          
          if (context) {
            const cleanCtx = context.toLowerCase();
            for (const ex of s.examples) {
              const cleanEx = ex.toLowerCase();
              if (cleanCtx.includes(cleanEx) || cleanEx.includes(cleanCtx)) {
                score += 150;
              }
              const exWords = new Set(cleanEx.match(/[a-z]+/gi) || []);
              const ctxWords = new Set(cleanCtx.match(/[a-z]+/gi) || []);
              const stopWords = new Set(['and', 'the', 'should', 'be', 'at', 'a', 'in', 'of', 'to', 'is', 'are', 'was', 'were', 'it', 'there']);
              let commonCount = 0;
              for (const w of exWords) {
                if (ctxWords.has(w) && !stopWords.has(w)) {
                  commonCount++;
                }
              }
              score += commonCount * 10;
            }
          }
          
          if (wordZh) {
            const cleanWordZh = wordZh.trim();
            if (defZh.includes(cleanWordZh)) {
              score += 80;
            }
            let commonChars = 0;
            const wordZhSet = new Set(cleanWordZh);
            for (const char of new Set(defZh)) {
              if (wordZhSet.has(char)) {
                commonChars++;
              }
            }
            score += commonChars * 20;
          }
          
          if (score > bestScore) {
            bestScore = score;
            bestIndex = i;
          }
        }
        
        if (bestScore > 0) {
          return topSenses[bestIndex].def;
        }
      } catch (err) {
        console.warn("[SubLearn] scoring definitions failed, falling back", err);
      }
    }
    
    return sensesList.slice(0, 2).map(s => s.def).join("; ");
  }

  let senses = await fetchSenses(clean);
  if (senses.length > 0) {
    const matched = await getBestMatch(senses);
    if (matched) return matched;
  }

  let fallbacks = [];
  if (clean.endsWith("ies")) {
    fallbacks.push(clean.slice(0, -3) + "y");
  }
  if (clean.endsWith("es") && clean.length > 3) {
    fallbacks.push(clean.slice(0, -2));
  }
  if (clean.endsWith("s") && !clean.endsWith("ss") && clean.length > 2) {
    fallbacks.push(clean.slice(0, -1));
  }
  if (clean.endsWith("ed") && clean.length > 3) {
    fallbacks.push(clean.slice(0, -2));
    fallbacks.push(clean.slice(0, -1));
  }
  if (clean.endsWith("ing") && clean.length > 4) {
    fallbacks.push(clean.slice(0, -3));
    fallbacks.push(clean.slice(0, -3) + "e");
  }

  for (const fallback of fallbacks) {
    senses = await fetchSenses(fallback);
    if (senses.length > 0) {
      const matched = await getBestMatch(senses);
      if (matched) return matched;
    }
  }

  return "";
}

async function broadcastVocabUpdate() {
  const { vocab = [] } = await chrome.storage.local.get("vocab");
  const tabs = await chrome.tabs.query({
    url: ["*://www.youtube.com/*", "*://youtube.com/*", "*://m.youtube.com/*"],
  });
  for (const tab of tabs) {
    try {
      chrome.tabs.sendMessage(tab.id, {
        type: "VOCAB_UPDATED",
        vocab,
      });
    } catch (_) {}
  }
}

// --- Message hub ---
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.type) {
        case "FETCH_VIDEO_CAPTIONS": {
          const result = await fetchVideoCaptions(
            msg.videoId,
            msg.preferredLang || "en"
          );
          sendResponse(result);
          break;
        }
        case "FETCH_CAPTION_URL": {
          const result = await fetchCaptionUrl(msg.url);
          sendResponse(result);
          break;
        }
        case "TRANSLATE_BATCH": {
          const translations = await translateTexts(
            msg.texts,
            msg.from || "en",
            msg.to || "zh-CN"
          );
          sendResponse({ ok: true, translations });
          break;
        }
        case "TRANSLATE_ONE": {
          const text = await translateOne(
            msg.text,
            msg.from || "en",
            msg.to || "zh-CN"
          );
          sendResponse({ ok: true, text });
          break;
        }
        case "LOOKUP_WORD": {
          const entry = await lookupWord(msg.word);
          sendResponse({ ok: true, entry });
          break;
        }
        case "GET_SETTINGS": {
          const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
          sendResponse({ ok: true, settings: { ...DEFAULT_SETTINGS, ...stored } });
          break;
        }
        case "SAVE_SETTINGS": {
          await chrome.storage.sync.set(msg.settings || {});
          const tabs = await chrome.tabs.query({
            url: ["*://www.youtube.com/*", "*://youtube.com/*", "*://m.youtube.com/*"],
          });
          for (const tab of tabs) {
            try {
              chrome.tabs.sendMessage(tab.id, {
                type: "SETTINGS_UPDATED",
                settings: msg.settings,
              });
            } catch (_) {}
          }
          sendResponse({ ok: true });
          break;
        }
        case "GET_VOCAB": {
          const { vocab = [] } = await chrome.storage.local.get("vocab");
          sendResponse({ ok: true, vocab });
          break;
        }
        case "ADD_VOCAB": {
          const { vocab = [] } = await chrome.storage.local.get("vocab");
          const item = {
            id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            word: msg.word,
            meaning: msg.meaning || "",
            phonetic: msg.phonetic || "",
            context: msg.context || "",
            videoId: msg.videoId || "",
            videoTitle: msg.videoTitle || "",
            createdAt: Date.now(),
          };
          const exists = vocab.find(
            (v) => v.word.toLowerCase() === item.word.toLowerCase()
          );
          if (!exists) {
            vocab.unshift(item);
            await chrome.storage.local.set({ vocab: vocab.slice(0, 2000) });
            await broadcastVocabUpdate();
          }
          sendResponse({ ok: true, item, duplicated: !!exists });
          break;
        }
        case "UPDATE_VOCAB_PHONETIC": {
          const { vocab = [] } = await chrome.storage.local.get("vocab");
          let updated = false;
          const newVocab = vocab.map((v) => {
            if (v.id === msg.id) {
              v.phonetic = msg.phonetic || "";
              updated = true;
            }
            return v;
          });
          if (updated) {
            await chrome.storage.local.set({ vocab: newVocab });
            await broadcastVocabUpdate();
          }
          sendResponse({ ok: true });
          break;
        }
        case "GET_LONGMAN_DEF": {
          const def = await getLongmanDefinition(msg.word, msg.context, msg.meaning);
          sendResponse({ ok: true, definition: def });
          break;
        }
        case "UPDATE_VOCAB_LONGMAN": {
          const { vocab = [] } = await chrome.storage.local.get("vocab");
          let updated = false;
          const newVocab = vocab.map((v) => {
            if (v.id === msg.id) {
              v.longman = msg.longman || "";
              updated = true;
            }
            return v;
          });
          if (updated) {
            await chrome.storage.local.set({ vocab: newVocab });
            await broadcastVocabUpdate();
          }
          sendResponse({ ok: true });
          break;
        }
        case "REMOVE_VOCAB": {
          const { vocab = [] } = await chrome.storage.local.get("vocab");
          await chrome.storage.local.set({
            vocab: vocab.filter((v) => v.id !== msg.id),
          });
          await broadcastVocabUpdate();
          sendResponse({ ok: true });
          break;
        }
        case "CLEAR_VOCAB": {
          await chrome.storage.local.set({ vocab: [] });
          await broadcastVocabUpdate();
          sendResponse({ ok: true });
          break;
        }
        default:
          sendResponse({ ok: false, error: "unknown type" });
      }
    } catch (err) {
      sendResponse({ ok: false, error: String(err) });
    }
  })();
  return true;
});

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.sync.get(null);
  if (!Object.keys(stored).length) {
    await chrome.storage.sync.set(DEFAULT_SETTINGS);
  }
});
