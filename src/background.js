/**
 * SubLearn — Background Service Worker Entry Point
 * Imports sub-modules and manages runtime messaging & extension lifecycle events.
 */
importScripts("shared.js", "bg-translate.js", "bg-dict.js", "bg-sync.js");

// Spaced repetition intervals (seconds) – simple Anki‑like schedule
const REVIEW_INTERVALS = [5 * 60, 30 * 60, 12 * 60 * 60, 24 * 60 * 60, 3 * 24 * 60 * 60];
function calcNextReview(reviewCount, lastReview) {
  const idx = Math.min(reviewCount, REVIEW_INTERVALS.length - 1);
  return Date.now() + REVIEW_INTERVALS[idx] * 1000;
}

const DEFAULT_SETTINGS = SL_DEFAULT_SETTINGS;

// --- Message Hub ---
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.type) {
          case "REVIEW_FLASHCARD": {
            const { vocab = [] } = await chrome.storage.local.get("vocab");
            const item = vocab.find(v => v.id === msg.id);
            if (item) {
              const prevCount = item.reviewCount ?? 0;
              item.reviewCount = prevCount + 1;
              item.lastReview = Date.now();
              item.nextReview = calcNextReview(item.reviewCount, item.lastReview);
              await chrome.storage.local.set({ vocab });
              await broadcastVocabUpdate();
              sendResponse({ ok: true, item });
            } else {
              sendResponse({ ok: false, error: "vocab not found" });
            }
            break;
          }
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
          const srcLang = msg.lang || msg.from || "en";
          const entry = await lookupWord(msg.word, msg.context || "", srcLang);
          sendResponse({ ok: true, entry });
          break;
        }
        case "CHECK_BUILTIN_AI": {
          const result = await checkBuiltinAIAvailability(
            msg.from || "en",
            msg.to || "zh-CN"
          );
          sendResponse(result);
          break;
        }
        case "INIT_BUILTIN_AI": {
          try {
            const result = await initBuiltinAISession(
              msg.from || "en",
              msg.to || "zh-CN"
            );
            sendResponse(result);
          } catch (err) {
            sendResponse({ ok: false, message: err.message || String(err) });
          }
          break;
        }
        case "PLAY_AUDIO": {
          const text = msg.text || "";
          const lang = msg.lang || "en";
          const isFr = lang.startsWith("fr");
          const urls = isFr
            ? [
                `https://translate.googleapis.com/translate_tts?client=gtx&ie=UTF-8&tl=fr&q=${encodeURIComponent(text)}`,
                `https://translate.google.com/translate_tts?ie=UTF-8&tl=fr&client=tw-ob&q=${encodeURIComponent(text)}`
              ]
            : [
                `https://dict.youdao.com/dictvoice?type=2&audio=${encodeURIComponent(text)}`,
                `https://translate.googleapis.com/translate_tts?client=gtx&ie=UTF-8&tl=en&q=${encodeURIComponent(text)}`
              ];

          let success = false;
          for (const u of urls) {
            try {
              const resp = await fetch(u);
              if (resp.ok) {
                const buf = await resp.arrayBuffer();
                const bytes = new Uint8Array(buf);
                let binary = "";
                for (let i = 0; i < bytes.length; i++) {
                  binary += String.fromCharCode(bytes[i]);
                }
                const b64 = btoa(binary);
                const contentType = resp.headers.get("content-type") || "audio/mpeg";
                const dataUrl = "data:" + contentType + ";base64," + b64;
                sendResponse({ ok: true, audioDataUrl: dataUrl });
                success = true;
                break;
              }
            } catch (_) {}
          }

          if (!success) {
            if (chrome.tts) {
              try {
                chrome.tts.stop();
                chrome.tts.speak(text, { lang: isFr ? "fr-FR" : "en-US", rate: 1.0 });
              } catch (_) {}
            }
            sendResponse({ ok: true, usedTts: true });
          }
          break;
        }
        case "GET_SETTINGS": {
          const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
          sendResponse({ ok: true, settings: { ...DEFAULT_SETTINGS, ...stored } });
          break;
        }
        case "SAVE_SETTINGS": {
          await chrome.storage.sync.set(msg.settings || {});
          const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
          const fullSettings = { ...DEFAULT_SETTINGS, ...stored };
          try {
            const tabs = await chrome.tabs.query({});
            for (const tab of tabs) {
              try {
                chrome.tabs.sendMessage(tab.id, {
                  type: "SETTINGS_UPDATED",
                  settings: fullSettings,
                });
              } catch (_) {}
            }
          } catch (_) {}
          sendResponse({ ok: true, settings: fullSettings });
          break;
        }
        case "GET_VOCAB": {
          const { vocab = [] } = await chrome.storage.local.get("vocab");
          sendResponse({ ok: true, vocab });
          break;
        }
        case "SYNC_VOCAB": {
          const vocab = await syncVocabWithCloud();
          sendResponse({ ok: true, vocab });
          break;
        }
        case "IMPORT_VOCAB": {
          const items = msg.items || [];
          const { vocab = [] } = await chrome.storage.local.get("vocab");
          const map = new Map(vocab.map(v => [v.word.toLowerCase(), v]));
          let count = 0;
          for (const raw of items) {
            if (!raw || !raw.word) continue;
            const w = raw.word.toLowerCase();
            if (!map.has(w)) {
              const item = {
                id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
                word: raw.word,
                meaning: raw.meaning || "",
                phonetic: raw.phonetic || "",
                context: raw.context || "",
                longman: raw.longman || "",
                videoId: raw.videoId || "",
                videoTitle: raw.videoTitle || "",
                chapterTitle: raw.chapterTitle || "",
                url: raw.url || "",
                pageTitle: raw.pageTitle || "",
                sourceType: raw.sourceType || (raw.videoId ? "youtube" : (raw.url ? "web" : "")),
                start: typeof raw.start === "number" ? raw.start : null,
                end: typeof raw.end === "number" ? raw.end : null,
                createdAt: raw.createdAt || Date.now(),
                // spaced‑repetition fields (default for imported items)
                reviewCount: raw.reviewCount ?? 0,
                lastReview: raw.lastReview ?? null,
                nextReview: raw.nextReview ?? Date.now(),
              };
              vocab.unshift(item);
              map.set(w, item);
              count++;
            }
          }
          if (count > 0) {
            await chrome.storage.local.set({ vocab: vocab.slice(0, 2000) });
            await broadcastVocabUpdate();
            await saveVocabToSync(vocab);
          }
          sendResponse({ ok: true, importedCount: count });
          break;
        }
        case "ADD_VOCAB": {
          const { vocab = [] } = await chrome.storage.local.get("vocab");
          const start =
            typeof msg.start === "number" && Number.isFinite(msg.start)
              ? msg.start
              : null;
          const end =
            typeof msg.end === "number" && Number.isFinite(msg.end)
              ? msg.end
              : null;
          const cleanWord = String(msg.word || "").trim();
          let meaning = String(msg.meaning || "").trim();
          let phonetic = String(msg.phonetic || "").trim();
          let longman = String(msg.longman || "").trim();
          const context = String(msg.context || "").trim();
          const srcLang = msg.lang || (msg.isFrench ? "fr" : "en") || "en";

          // Auto-enrich word with Chinese meaning, IPA phonetic and English dictionary definitions if missing
          if (!meaning || !phonetic || !longman) {
            try {
              const lookup = await lookupWord(cleanWord, context, srcLang);
              if (!meaning && lookup?.zh) meaning = lookup.zh;
              if (!phonetic && lookup?.phonetic) phonetic = lookup.phonetic;
              if (!longman && lookup?.meanings?.[0]?.definitions?.[0]?.definition) {
                longman = lookup.meanings[0].definitions[0].definition;
              }
            } catch (_) {}

            if (!meaning) {
              try {
                const tr = await translateOne(cleanWord, srcLang, "zh-CN");
                if (tr && /[\u4e00-\u9fff]/.test(tr)) meaning = tr;
              } catch (_) {}
            }

            if (!longman && srcLang === "en") {
              try {
                const lm = await getLongmanDefinition(cleanWord, context, meaning);
                if (lm && lm !== "未找到朗文释义") longman = lm;
              } catch (_) {}
            }
          }

          const item = {
            id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            word: cleanWord,
            meaning: meaning,
            phonetic: phonetic,
            context: context,
            longman: longman,
            videoId: msg.videoId || "",
            videoTitle: msg.videoTitle || "",
            chapterTitle: msg.chapterTitle || "",
            url: msg.url || "",
            pageTitle: msg.pageTitle || "",
            sourceType: msg.sourceType || (msg.videoId ? "youtube" : (msg.url ? "web" : "book")),
            lang: srcLang,
            start,
            end,
            createdAt: Date.now(),
            // spaced‑repetition fields
            reviewCount: 0,
            lastReview: null,
            nextReview: Date.now(),
          };

          const existingIdx = vocab.findIndex(
            (v) => (v.word || "").toLowerCase() === cleanWord.toLowerCase()
          );
          if (existingIdx !== -1) {
            const existingItem = vocab[existingIdx];
            existingItem.meaning = item.meaning || existingItem.meaning;
            existingItem.phonetic = item.phonetic || existingItem.phonetic;
            existingItem.context = item.context || existingItem.context;
            existingItem.longman = item.longman || existingItem.longman;
            existingItem.videoId = item.videoId || existingItem.videoId;
            existingItem.videoTitle = item.videoTitle || existingItem.videoTitle;
            existingItem.chapterTitle = item.chapterTitle || existingItem.chapterTitle;
            existingItem.url = item.url || existingItem.url;
            existingItem.pageTitle = item.pageTitle || existingItem.pageTitle;
            existingItem.sourceType = item.sourceType || existingItem.sourceType;
            existingItem.lang = item.lang || existingItem.lang;
            existingItem.createdAt = Date.now();

            vocab.splice(existingIdx, 1);
            vocab.unshift(existingItem);
            const sliced = vocab.slice(0, 2000);
            await chrome.storage.local.set({ vocab: sliced });
            await broadcastVocabUpdate();
            sendResponse({ ok: true, item: existingItem, duplicated: true, updated: true });

            saveVocabToSync(sliced).catch(() => {});
          } else {
            vocab.unshift(item);
            const sliced = vocab.slice(0, 2000);
            await chrome.storage.local.set({ vocab: sliced });
            await broadcastVocabUpdate();
            sendResponse({ ok: true, item, duplicated: false });

            saveVocabToSync(sliced).catch(() => {});
          }
          break;
        }
        case "UPDATE_VOCAB_PHONETIC": {
          const { vocab = [] } = await chrome.storage.local.get("vocab");
          let updated = false;
          let targetItem = null;
          const newVocab = vocab.map((v) => {
            if (v.id === msg.id) {
              v.phonetic = msg.phonetic || "";
              updated = true;
              targetItem = v;
            }
            return v;
          });
          if (updated) {
            await chrome.storage.local.set({ vocab: newVocab });
            await broadcastVocabUpdate();
            sendResponse({ ok: true });

            saveVocabToSync(newVocab).catch(() => {});
            if (targetItem) {
              try {
                fetch("http://127.0.0.1:8123/api/vocab", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(targetItem)
                }).catch(() => {});
              } catch (_) {}
            }
          } else {
            sendResponse({ ok: true });
          }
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
          let targetItem = null;
          const newVocab = vocab.map((v) => {
            if (v.id === msg.id) {
              v.longman = msg.longman || "";
              updated = true;
              targetItem = v;
            }
            return v;
          });
          if (updated) {
            await chrome.storage.local.set({ vocab: newVocab });
            await broadcastVocabUpdate();
            sendResponse({ ok: true });

            saveVocabToSync(newVocab).catch(() => {});
            if (targetItem) {
              try {
                fetch("http://127.0.0.1:8123/api/vocab", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(targetItem)
                }).catch(() => {});
              } catch (_) {}
            }
          } else {
            sendResponse({ ok: true });
          }
          break;
        }
        case "REMOVE_VOCAB": {
          const { vocab = [] } = await chrome.storage.local.get("vocab");
          const targetItem = vocab.find((v) => v.id === msg.id);
          const newVocab = vocab.filter((v) => v.id !== msg.id);
          await chrome.storage.local.set({ vocab: newVocab });
          await broadcastVocabUpdate();
          sendResponse({ ok: true });

          saveVocabToSync(newVocab).catch(() => {});
          if (targetItem) {
            try {
              fetch(`http://127.0.0.1:8123/api/vocab/${targetItem.id}`, {
                method: "DELETE"
              }).catch(e => console.log("Sync remove vocab failed:", e));
            } catch (_) {}
          }
          break;
        }
        case "CLEAR_VOCAB": {
          await chrome.storage.local.set({ vocab: [] });
          await broadcastVocabUpdate();
          sendResponse({ ok: true });

          saveVocabToSync([]).catch(() => {});
          try {
            fetch("http://127.0.0.1:8123/api/vocab/clear", {
              method: "POST"
            }).catch(e => console.log("Sync clear vocab failed:", e));
          } catch (_) {}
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

async function enrichExistingVocab() {
  try {
    const { vocab = [] } = await chrome.storage.local.get("vocab");
    if (!Array.isArray(vocab) || vocab.length === 0) return;

    let modified = false;
    for (let i = 0; i < vocab.length; i++) {
      const v = vocab[i];
      if (!v || !v.word) continue;
      let itemChanged = false;

      if (!v.meaning || !v.phonetic) {
        try {
          const lookup = await lookupWord(v.word, v.context || "", v.lang || "en");
          if (!v.meaning && lookup?.zh) {
            v.meaning = lookup.zh;
            itemChanged = true;
          }
          if (!v.phonetic && lookup?.phonetic) {
            v.phonetic = lookup.phonetic;
            itemChanged = true;
          }
          if (!v.longman && lookup?.meanings?.[0]?.definitions?.[0]?.definition) {
            v.longman = lookup.meanings[0].definitions[0].definition;
            itemChanged = true;
          }
        } catch (_) {}
      }

      if (!v.meaning) {
        try {
          const tr = await translateOne(v.word, v.lang || "en", "zh-CN");
          if (tr && /[\u4e00-\u9fff]/.test(tr)) {
            v.meaning = tr;
            itemChanged = true;
          }
        } catch (_) {}
      }

      if (!v.longman && (v.lang === "en" || !v.lang)) {
        try {
          const lm = await getLongmanDefinition(v.word, v.context || "", v.meaning || "");
          if (lm && lm !== "未找到朗文释义") {
            v.longman = lm;
            itemChanged = true;
          }
        } catch (_) {}
      }

      if (itemChanged) {
        modified = true;
      }
    }

    if (modified) {
      await chrome.storage.local.set({ vocab });
      await broadcastVocabUpdate();
      await saveVocabToSync(vocab);
    }
  } catch (err) {
    console.warn("[SubLearn] enrichExistingVocab error:", err);
  }
}

// --- Event Listeners ---
chrome.storage.onChanged.addListener(async (changes, areaName) => {
  if (isSavingVocabToSync) return;
  if (
    areaName === "sync" &&
    (changes.vocab_meta || Object.keys(changes).some((k) => k.startsWith("vocab_chunk_")))
  ) {
    console.log("[SubLearn] Synced vocab changed from cloud! Merging...");
    await syncVocabWithCloud();
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.sync.get(null);
  if (!Object.keys(stored).length) {
    await chrome.storage.sync.set(DEFAULT_SETTINGS);
  }
  await syncVocabWithCloud();
  setTimeout(enrichExistingVocab, 2000);
});

if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(async () => {
    await syncVocabWithCloud();
    setTimeout(enrichExistingVocab, 3000);
  });
}

