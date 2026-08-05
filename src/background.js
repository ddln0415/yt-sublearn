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
          const entry = await lookupWord(msg.word, msg.context || "");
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
          syncVocabWithCloud().catch(() => {});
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
                videoId: raw.videoId || "",
                videoTitle: raw.videoTitle || "",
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
          const item = {
            id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            word: msg.word,
            meaning: msg.meaning || "",
            phonetic: msg.phonetic || "",
            context: msg.context || "",
            videoId: msg.videoId || "",
            videoTitle: msg.videoTitle || "",
            url: msg.url || "",
            pageTitle: msg.pageTitle || "",
            sourceType: msg.sourceType || (msg.videoId ? "youtube" : (msg.url ? "web" : "web")),
            start,
            end,
            createdAt: Date.now(),
            // spaced‑repetition fields
            reviewCount: 0,
            lastReview: null,
            nextReview: Date.now(),
          };
          const exists = vocab.find(
            (v) => v.word.toLowerCase() === item.word.toLowerCase()
          );
          if (!exists) {
            vocab.unshift(item);
            const sliced = vocab.slice(0, 2000);
            await chrome.storage.local.set({ vocab: sliced });
            await broadcastVocabUpdate();
            sendResponse({ ok: true, item, duplicated: false });

            saveVocabToSync(sliced).catch(() => {});
            fetch("http://127.0.0.1:8123/api/vocab", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(item)
            }).catch(e => console.log("Sync add vocab failed:", e));
          } else {
            sendResponse({ ok: true, item, duplicated: true });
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
});

if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(async () => {
    await syncVocabWithCloud();
  });
}
