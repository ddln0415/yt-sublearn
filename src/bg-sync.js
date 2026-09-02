/**
 * SubLearn — Background Sync Module
 * Handles chunked Chrome Storage Sync and local server HTTP synchronization for vocabulary.
 */

const SYNC_CHUNK_SIZE = 7000;
let isSavingVocabToSync = false;

async function broadcastVocabUpdate() {
  const { vocab = [] } = await chrome.storage.local.get("vocab");
  
  // Broadcast to popup / extension internal views
  try {
    chrome.runtime.sendMessage({
      type: "VOCAB_UPDATED",
      vocab,
    }).catch(() => {});
  } catch (_) {}

  // Broadcast to all active tabs (YouTube, article pages, etc.)
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      try {
        chrome.tabs.sendMessage(tab.id, {
          type: "VOCAB_UPDATED",
          vocab,
        }).catch(() => {});
      } catch (_) {}
    }
  } catch (_) {}
}

async function saveVocabToSync(vocab) {
  if (isSavingVocabToSync) return;
  isSavingVocabToSync = true;
  try {
    const syncList = (vocab || []).slice(0, 400);
    const jsonStr = JSON.stringify(syncList);
    
    const chunks = [];
    for (let i = 0; i < jsonStr.length; i += SYNC_CHUNK_SIZE) {
      chunks.push(jsonStr.slice(i, i + SYNC_CHUNK_SIZE));
    }

    const syncData = {
      vocab_meta: {
        count: chunks.length,
        totalItems: syncList.length,
        updatedAt: Date.now()
      }
    };
    for (let i = 0; i < chunks.length; i++) {
      syncData[`vocab_chunk_${i}`] = chunks[i];
    }

    const oldMeta = await chrome.storage.sync.get("vocab_meta");
    const oldCount = oldMeta?.vocab_meta?.count || 0;
    if (oldCount > chunks.length) {
      const keysToRemove = [];
      for (let i = chunks.length; i < oldCount; i++) {
        keysToRemove.push(`vocab_chunk_${i}`);
      }
      await chrome.storage.sync.remove(keysToRemove);
    }

    await chrome.storage.sync.set(syncData);
  } catch (err) {
    console.warn("[SubLearn] saveVocabToSync fail:", err);
  } finally {
    setTimeout(() => {
      isSavingVocabToSync = false;
    }, 800);
  }
}

async function loadVocabFromSync() {
  try {
    // 1) Chunked sync format
    const metaRes = await chrome.storage.sync.get("vocab_meta");
    const count = metaRes?.vocab_meta?.count || 0;
    if (count > 0) {
      const keys = [];
      for (let i = 0; i < count; i++) {
        keys.push(`vocab_chunk_${i}`);
      }
      const chunksRes = await chrome.storage.sync.get(keys);
      let fullJson = "";
      for (let i = 0; i < count; i++) {
        fullJson += chunksRes[`vocab_chunk_${i}`] || "";
      }
      if (fullJson) {
        const parsed = JSON.parse(fullJson);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    }

    // 2) Legacy unchunked sync format fallback
    const legacyRes = await chrome.storage.sync.get("vocab");
    if (Array.isArray(legacyRes?.vocab) && legacyRes.vocab.length > 0) {
      return legacyRes.vocab;
    }
    return [];
  } catch (err) {
    console.warn("[SubLearn] loadVocabFromSync fail:", err);
    return [];
  }
}

async function syncVocabWithCloud() {
  try {
    const cloudVocab = await loadVocabFromSync();
    const { vocab: localVocab = [] } = await chrome.storage.local.get("vocab");
    const legacyRes = await chrome.storage.sync.get("vocab");
    const legacyVocab = Array.isArray(legacyRes?.vocab) ? legacyRes.vocab : [];

    const mergedMap = new Map();

    const addOrMerge = (item) => {
      if (!item || !item.word) return;
      const key = item.word.toLowerCase();
      const existing = mergedMap.get(key);
      if (!existing) {
        mergedMap.set(key, { ...item });
      } else {
        for (const f of ["meaning", "phonetic", "context", "longman", "videoTitle", "videoId", "chapterTitle", "lang", "start", "end"]) {
          if (!existing[f] && item[f]) {
            existing[f] = item[f];
          }
        }
        if ((item.createdAt || 0) > (existing.createdAt || 0)) {
          existing.createdAt = item.createdAt;
        }
      }
    };

    for (const v of localVocab) addOrMerge(v);
    for (const v of legacyVocab) addOrMerge(v);
    for (const v of cloudVocab) addOrMerge(v);

    const mergedList = Array.from(mergedMap.values()).sort(
      (a, b) => (b.createdAt || 0) - (a.createdAt || 0)
    );

    if (mergedList.length > 0) {
      await chrome.storage.local.set({ vocab: mergedList.slice(0, 2000) });
      await broadcastVocabUpdate();
      await saveVocabToSync(mergedList);
    }
    await syncVocabFromServer();
    return mergedList;
  } catch (e) {
    console.warn("[SubLearn] syncVocabWithCloud failed:", e);
    const { vocab: fallback = [] } = await chrome.storage.local.get("vocab");
    return fallback;
  }
}

async function syncVocabFromServer() {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 600);
    const res = await fetch("http://127.0.0.1:8123/api/vocab", { signal: controller.signal }).catch(() => null);
    clearTimeout(timer);
    if (!res || !res.ok) return;
    const serverVocab = await res.json();
    const { vocab = [] } = await chrome.storage.local.get("vocab");

    const localMap = new Map(vocab.map((v) => [v.word.toLowerCase(), v]));
    const serverMap = new Map(serverVocab.map((v) => [v.word.toLowerCase(), v]));

    let changed = false;

    // 1) Push local items missing from server to the server
    for (const [wordLower, item] of localMap.entries()) {
      if (!serverMap.has(wordLower)) {
        try {
          const postCtrl = new AbortController();
          const pTimer = setTimeout(() => postCtrl.abort(), 400);
          await fetch("http://127.0.0.1:8123/api/vocab", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(item),
            signal: postCtrl.signal,
          }).catch(() => {});
          clearTimeout(pTimer);
        } catch (_) {}
      }
    }

    // 2) Pull server items missing from local to local storage
    for (const [wordLower, item] of serverMap.entries()) {
      if (!localMap.has(wordLower)) {
        vocab.unshift(item);
        changed = true;
      }
    }

    // 3) For items present in both, merge missing fields
    for (const [wordLower, serverItem] of serverMap.entries()) {
      const localItem = localMap.get(wordLower);
      if (localItem) {
        let localChanged = false;
        let serverChanged = false;

        for (const key of ["chapterTitle", "longman", "phonetic", "context", "meaning", "videoTitle", "videoId", "lang"]) {
          if (serverItem[key] && !localItem[key]) {
            localItem[key] = serverItem[key];
            localChanged = true;
          }
          if (localItem[key] && !serverItem[key]) {
            serverItem[key] = localItem[key];
            serverChanged = true;
          }
        }

        if (localChanged) {
          changed = true;
        }

        if (serverChanged) {
          try {
            const patchCtrl = new AbortController();
            const ptTimer = setTimeout(() => patchCtrl.abort(), 400);
            await fetch("http://127.0.0.1:8123/api/vocab", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(localItem),
              signal: patchCtrl.signal,
            }).catch(() => {});
            clearTimeout(ptTimer);
          } catch (_) {}
        }
      }
    }

    if (changed) {
      const sortedVocab = vocab.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      await chrome.storage.local.set({ vocab: sortedVocab.slice(0, 2000) });
      await broadcastVocabUpdate();
      await saveVocabToSync(sortedVocab);
    }
  } catch (e) {
    // Offline or server not running, ignore
  }
}
