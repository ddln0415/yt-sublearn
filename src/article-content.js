/**
 * SubLearn — Web Article Content Script
 * Provides Word Lookup, Hard Word Highlighting, Floating Assistant, In-Page Bilingual Translation, and Sentence-Chunked Reader View on English web pages.
 */

(function () {
  // Do not run on YouTube pages (handled by content.js)
  if (location.hostname.includes("youtube.com")) return;

  let STATE = {
    settings: {
      articleEnabled: true,
      articleDblClickLookup: true,
      articleHighlightHard: false,
      articleShowFloatBtn: true,
    },
    easySet: null,
    savedSet: new Set(),
    activeDictModal: null,
    readerOverlay: null,
    inpageTranslated: false,
    inpageTranslating: false,
    hoverTimer: null,
    leaveTimer: null,
    isModalPinned: false,
    activeLookupWord: null,
    lookupSeq: 0,
    isRestoring: false,
    isReaderRestoring: false,
    restoredSuccessfully: false,
  };

  // Safe runtime message helper
  function sendMsg(msg, timeoutMs = 20000) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      }, timeoutMs);

      try {
        chrome.runtime.sendMessage(msg, (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (chrome.runtime.lastError) {
            resolve(null);
          } else {
            resolve(res || null);
          }
        });
      } catch (_) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(null);
        }
      }
    });
  }

  // --- Initialize Easy Words & Saved Vocab Set ---
  function initEasySet() {
    if (typeof EASY_WORDS !== "undefined") {
      if (Array.isArray(EASY_WORDS)) {
        STATE.easySet = new Set(EASY_WORDS.map((w) => w.toLowerCase()));
      } else if (EASY_WORDS instanceof Set) {
        STATE.easySet = EASY_WORDS;
      }
    }
  }

  async function initSavedSet() {
    const res = await sendMsg({ type: "GET_VOCAB" });
    if (res && res.ok && Array.isArray(res.vocab)) {
      STATE.savedSet = new Set(res.vocab.map((v) => (v.word || "").toLowerCase()));
    }
  }

  function updateSavedHighlightsInDOM() {
    document.querySelectorAll(".sl-hard-word").forEach((el) => {
      const word = (el.dataset.word || "").toLowerCase();
      if (word && STATE.savedSet && STATE.savedSet.has(word)) {
        el.classList.add("sl-saved");
      } else {
        el.classList.remove("sl-saved");
      }
    });
  }

  // Page-level Reading Notification Toast
  function showPageToast(msg) {
    let toast = document.getElementById("sublearn-page-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.id = "sublearn-page-toast";
      toast.className = "sl-page-toast";
      (document.body || document.documentElement).appendChild(toast);
    }
    toast.textContent = msg;
    toast.classList.add("sl-show");
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => {
      toast.classList.remove("sl-show");
    }, 2400);
  }

  // --- Reading Position Memory Storage ---
  function cleanUrlForReadingKey() {
    try {
      const u = new URL(location.href);
      const tracking = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "fbclid", "gclid", "_ga", "ref"];
      tracking.forEach((p) => u.searchParams.delete(p));
      return u.origin + u.pathname + (u.search ? u.search : "") + (u.hash ? u.hash : "");
    } catch (_) {
      return location.href;
    }
  }

  function getPageStorageKey() {
    return "sl_read_pos_" + encodeURIComponent(cleanUrlForReadingKey());
  }

  async function saveReadingState(data) {
    try {
      const key = getPageStorageKey();
      let existing = {};
      try {
        existing = JSON.parse(localStorage.getItem(key) || "{}");
      } catch (_) {}
      const merged = {
        ...existing,
        ...data,
        url: cleanUrlForReadingKey(),
        pageTitle: document.title || "",
        updatedAt: Date.now(),
      };
      try {
        localStorage.setItem(key, JSON.stringify(merged));
      } catch (_) {}

      if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
        chrome.storage.local.set({ [key]: merged }).catch(() => {});
      }
    } catch (_) {}
  }

  async function loadReadingState() {
    try {
      const key = getPageStorageKey();
      let localData = null;
      try {
        const raw = localStorage.getItem(key);
        if (raw) localData = JSON.parse(raw);
      } catch (_) {}

      let chromeData = null;
      if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
        try {
          const res = await chrome.storage.local.get(key);
          if (res && res[key]) chromeData = res[key];
        } catch (_) {}
      }

      if (!localData && !chromeData) return null;
      if (localData && !chromeData) return localData;
      if (!localData && chromeData) return chromeData;
      return (localData.updatedAt || 0) >= (chromeData.updatedAt || 0) ? localData : chromeData;
    } catch (_) {
      return null;
    }
  }

  function normalizeTextSnippet(str) {
    return String(str || "")
      .toLowerCase()
      .replace(/[\s\r\n\t\u00A0\u200B.,'"“”‘’?!:;()—–-]+/g, "");
  }

  function getReadableElements() {
    const selectors =
      "article p, main p, .content p, .article p, section p, .post p, .entry-content p, .chapter-content p, .text p, .read-content p, #content p, [class*='chapter'] p, [class*='reader'] p, [class*='article'] p, p, h1, h2, h3, h4, h5, h6, li, blockquote, .paragraph, [class*='line'], [class*='para']";
    const candidates = document.querySelectorAll(selectors);

    let list = Array.from(candidates).filter((el) => {
      if (
        el.closest("#sublearn-float-widget") ||
        el.closest("#sublearn-dict, #sublearn-dict-modal") ||
        el.closest("#sublearn-reader-overlay") ||
        el.closest("#sublearn-page-toast") ||
        el.closest("nav") ||
        el.closest("header") ||
        el.closest("footer")
      ) {
        return false;
      }
      const txt = (el.textContent || "").trim();
      return txt.length >= 10 && /[a-zA-Z\u00C0-\u024F\u1E00-\u1EFF]/.test(txt);
    });

    if (list.length === 0) {
      const allDivs = document.querySelectorAll("div, section");
      list = Array.from(allDivs).filter((el) => {
        if (
          el.closest("#sublearn-float-widget, #sublearn-dict, #sublearn-dict-modal, #sublearn-reader-overlay, #sublearn-page-toast, nav, header, footer")
        ) {
          return false;
        }
        if (el.children.length > 2) return false;
        const txt = (el.textContent || "").trim();
        return txt.length >= 18 && /[a-zA-Z\u00C0-\u024F\u1E00-\u1EFF]/.test(txt);
      });
    }

    return list;
  }

  function captureCurrentReadingAnchor() {
    // 1. Try finding element directly under reading line (top 15-25% of viewport)
    const midX = window.innerWidth / 2;
    const testPoints = [
      Math.min(180, window.innerHeight * 0.25),
      Math.min(120, window.innerHeight * 0.18),
      Math.min(260, window.innerHeight * 0.35),
    ];

    for (const testY of testPoints) {
      const el = document.elementFromPoint(midX, testY);
      if (el && !el.closest("#sublearn-float-widget, #sublearn-dict, #sublearn-dict-modal, #sublearn-reader-overlay, #sublearn-page-toast, nav, header, footer")) {
        const textBlock = el.closest("p, h1, h2, h3, h4, h5, h6, li, blockquote, div, section");
        if (textBlock) {
          const txt = (textBlock.textContent || "").trim().replace(/\s+/g, " ");
          if (txt.length >= 12 && /[a-zA-Z\u00C0-\u024F\u1E00-\u1EFF]/.test(txt)) {
            return {
              anchorText: txt.slice(0, 70),
              anchorNorm: normalizeTextSnippet(txt).slice(0, 35),
            };
          }
        }
      }
    }

    // 2. Scan readable elements
    const elements = getReadableElements();
    if (elements.length === 0) return null;

    const headerOffset = 90;
    let bestEl = null;
    let bestIdx = 0;

    for (let i = 0; i < elements.length; i++) {
      const rect = elements[i].getBoundingClientRect();
      if (rect.top >= headerOffset - 30 && rect.top <= window.innerHeight * 0.45) {
        bestEl = elements[i];
        bestIdx = i;
        break;
      } else if (rect.bottom > headerOffset && rect.top < headerOffset) {
        bestEl = elements[i];
        bestIdx = i;
        break;
      }
    }

    if (!bestEl && elements.length > 0) {
      for (let i = elements.length - 1; i >= 0; i--) {
        const rect = elements[i].getBoundingClientRect();
        if (rect.top <= headerOffset) {
          bestEl = elements[i];
          bestIdx = i;
          break;
        }
      }
    }

    if (bestEl) {
      const txt = (bestEl.textContent || "").trim().replace(/\s+/g, " ");
      return {
        anchorText: txt.slice(0, 70),
        anchorNorm: normalizeTextSnippet(txt).slice(0, 35),
        anchorIndex: bestIdx,
        totalParagraphs: elements.length,
      };
    }
    return null;
  }

  function restoreWebPageProgress(savedState) {
    if (!savedState || savedState.readerOpen) return false;

    const elements = getReadableElements();
    let matchedEl = null;

    const targetNorm = savedState.anchorNorm || normalizeTextSnippet(savedState.anchorText);

    // 1. Semantic match by normalized anchor text snippet
    if (targetNorm && targetNorm.length >= 6 && elements.length > 0) {
      const sub = targetNorm.slice(0, 24);
      matchedEl = elements.find((el) => {
        const norm = normalizeTextSnippet(el.textContent);
        return norm.includes(sub);
      });
    }

    // 2. Search anywhere in document if not found in filtered elements
    if (!matchedEl && targetNorm && targetNorm.length >= 6) {
      const sub = targetNorm.slice(0, 24);
      const allCandidates = document.querySelectorAll("p, div, span, h1, h2, h3, h4, li, blockquote");
      for (const node of allCandidates) {
        if (node.closest("#sublearn-float-widget, #sublearn-reader-overlay, #sublearn-dict, #sublearn-dict-modal, #sublearn-page-toast, nav, header, footer")) continue;
        if (node.children.length > 2) continue;
        const norm = normalizeTextSnippet(node.textContent);
        if (norm.includes(sub)) {
          matchedEl = node;
          break;
        }
      }
    }

    // 3. Fallback to anchorIndex
    if (!matchedEl && typeof savedState.anchorIndex === "number" && elements[savedState.anchorIndex]) {
      matchedEl = elements[savedState.anchorIndex];
    }

    if (matchedEl) {
      matchedEl.scrollIntoView({ block: "start", behavior: "auto" });
      if (window.scrollY > 0) {
        window.scrollBy({ top: -75, behavior: "auto" });
      }

      matchedEl.classList.add("sl-reading-active-para");
      setTimeout(() => matchedEl.classList.remove("sl-reading-active-para"), 3500);
      return true;
    }

    // 4. Proportional scroll / exact pixel offset fallback
    const maxScroll = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    if (typeof savedState.pageScrollY === "number" && savedState.pageScrollY > 40) {
      let targetY = savedState.pageScrollY;
      if (typeof savedState.pageScrollRatio === "number" && savedState.pageScrollRatio > 0 && maxScroll > 100) {
        targetY = Math.max(savedState.pageScrollY, Math.round(savedState.pageScrollRatio * maxScroll));
      }
      if (document.documentElement.scrollHeight > targetY) {
        window.scrollTo({ top: targetY, behavior: "auto" });
        return true;
      }
    }

    return false;
  }

  function saveCurrentPageReadingPosition() {
    if (STATE.readerOverlay || STATE.isRestoring) return;
    const scrollY = window.scrollY || document.documentElement.scrollTop || document.body.scrollTop || 0;
    const maxScroll = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    const ratio = maxScroll > 0 ? scrollY / maxScroll : 0;
    const anchor = captureCurrentReadingAnchor();

    if (scrollY > 30 || (anchor && anchor.anchorText)) {
      saveReadingState({
        pageScrollY: scrollY,
        pageScrollRatio: ratio,
        ...(anchor || {}),
        readerOpen: false,
      });
    }
  }

  // --- Load Settings & Setup ---
  async function init() {
    initEasySet();
    await initSavedSet();
    initVocabCache();
    const res = await sendMsg({ type: "GET_SETTINGS" });
    if (res && res.ok && res.settings) {
      STATE.settings = { ...STATE.settings, ...res.settings };
    }

    if (!STATE.settings.articleEnabled) return;

    createFloatingWidget();
    setupLookupListeners();

    if (STATE.settings.articleHighlightHard) {
      highlightHardWordsInArticle();
    }

    // Auto-restore reading progress upon page load / refresh
    STATE.isRestoring = true;
    const savedState = await loadReadingState();
    if (savedState) {
      if (savedState.readerOpen) {
        setTimeout(() => {
          openReaderMode();
        }, 150);
      } else if (savedState.pageScrollY > 40 || savedState.anchorText || savedState.anchorNorm) {
        let attempts = 0;
        const maxAttempts = 10;
        const attemptRestore = () => {
          attempts++;
          const success = restoreWebPageProgress(savedState);
          if (success && !STATE.restoredSuccessfully) {
            STATE.restoredSuccessfully = true;
            showPageToast("📖 已为您恢复上次阅读位置");
          }
          if (!STATE.restoredSuccessfully && attempts < maxAttempts) {
            setTimeout(attemptRestore, attempts * 200);
          } else {
            setTimeout(() => {
              STATE.isRestoring = false;
            }, 500);
          }
        };

        attemptRestore();
        window.addEventListener(
          "load",
          () => {
            if (!STATE.restoredSuccessfully) attemptRestore();
          },
          { once: true }
        );

        // Dynamic content MutationObserver for chapters loaded asynchronously via AJAX
        let restoreObserver = new MutationObserver(() => {
          if (!STATE.restoredSuccessfully && !STATE.readerOverlay) {
            const success = restoreWebPageProgress(savedState);
            if (success) {
              STATE.restoredSuccessfully = true;
              showPageToast("📖 已为您恢复上次阅读位置");
              restoreObserver.disconnect();
              restoreObserver = null;
              setTimeout(() => {
                STATE.isRestoring = false;
              }, 400);
            }
          }
        });
        restoreObserver.observe(document.body || document.documentElement, {
          childList: true,
          subtree: true,
        });
        setTimeout(() => {
          if (restoreObserver) {
            restoreObserver.disconnect();
            restoreObserver = null;
          }
        }, 12000);
      } else {
        STATE.isRestoring = false;
      }
    } else {
      STATE.isRestoring = false;
    }

    // Release isRestoring immediately when user deliberately scrolls or presses keys
    const onUserManualInteract = () => {
      STATE.isRestoring = false;
      window.removeEventListener("wheel", onUserManualInteract);
      window.removeEventListener("touchstart", onUserManualInteract);
      window.removeEventListener("keydown", onUserManualInteract);
    };
    window.addEventListener("wheel", onUserManualInteract, { passive: true });
    window.addEventListener("touchstart", onUserManualInteract, { passive: true });
    window.addEventListener("keydown", onUserManualInteract, { passive: true });

    // Track page-level reading scroll with capture phase on any scroll container
    let pageScrollTimer = null;
    window.addEventListener(
      "scroll",
      () => {
        if (STATE.readerOverlay || STATE.isRestoring) return;
        clearTimeout(pageScrollTimer);
        pageScrollTimer = setTimeout(() => {
          if (STATE.readerOverlay || STATE.isRestoring) return;
          saveCurrentPageReadingPosition();
        }, 200);
      },
      { capture: true, passive: true }
    );

    // Save immediately on navigation / tab close / visibility change
    window.addEventListener("beforeunload", saveCurrentPageReadingPosition, { capture: true });
    window.addEventListener("pagehide", saveCurrentPageReadingPosition, { capture: true });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        saveCurrentPageReadingPosition();
      }
    });

    // Detect chapter change in SPA (Single Page Applications)
    const onChapterUrlChange = () => {
      saveCurrentPageReadingPosition();
      STATE.restoredSuccessfully = false;
      STATE.isRestoring = true;
      setTimeout(async () => {
        const newSaved = await loadReadingState();
        if (newSaved && !newSaved.readerOpen) {
          restoreWebPageProgress(newSaved);
        } else {
          STATE.isRestoring = false;
        }
      }, 200);
    };
    window.addEventListener("hashchange", onChapterUrlChange);
    window.addEventListener("popstate", onChapterUrlChange);

    // Real-time synchronization via storage changes
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "sync" || area === "local") {
          let updated = false;
          for (const key of Object.keys(STATE.settings)) {
            if (changes[key] && changes[key].newValue !== undefined) {
              STATE.settings[key] = changes[key].newValue;
              updated = true;
            }
          }
          if (updated) {
            if (STATE.settings.articleEnabled && STATE.settings.articleShowFloatBtn) {
              createFloatingWidget();
            } else if (floatWidgetEl) {
              floatWidgetEl.remove();
              floatWidgetEl = null;
            }
            updateFloatingWidgetState();
            if (STATE.settings.articleHighlightHard) {
              highlightHardWordsInArticle();
            } else {
              removeHardWordHighlights();
            }
          }
        }
      });
    }

    // Listen for runtime messages and vocab changes
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg.type === "VOCAB_UPDATED") {
        initSavedSet().then(() => {
          updateSavedHighlightsInDOM();
        });
      }
      if (msg.type === "SETTINGS_UPDATED" && msg.settings) {
        STATE.settings = { ...STATE.settings, ...msg.settings };
        if (STATE.settings.articleEnabled && STATE.settings.articleShowFloatBtn) {
          createFloatingWidget();
        } else if (floatWidgetEl) {
          floatWidgetEl.remove();
          floatWidgetEl = null;
        }
        updateFloatingWidgetState();
        if (STATE.settings.articleHighlightHard) {
          highlightHardWordsInArticle();
        } else {
          removeHardWordHighlights();
        }
      }
    });
  }

  // --- Floating Assistant Widget ---
  let floatWidgetEl = null;

  function createFloatingWidget() {
    if (document.getElementById("sublearn-float-widget")) return;
    if (!STATE.settings.articleShowFloatBtn) return;

    floatWidgetEl = document.createElement("div");
    floatWidgetEl.id = "sublearn-float-widget";
    floatWidgetEl.innerHTML = `
      <div class="sl-float-menu" id="sl-float-menu">
        <div class="sl-menu-item sl-reader-btn" id="sl-btn-inpage-trans">
          <span class="sl-item-left">🌐 原网页沉浸双语翻译</span>
          <span id="sl-badge-inpage-trans">${STATE.inpageTranslated ? "已开启" : "开启"}</span>
        </div>
        <div class="sl-menu-item" id="sl-btn-open-reader">
          <span class="sl-item-left">📖 清爽阅读面板</span>
        </div>
        <div class="sl-menu-item" id="sl-btn-toggle-lookup">
          <span class="sl-item-left">🔍 划词/双击查义</span>
          <span id="sl-badge-lookup">${STATE.settings.articleDblClickLookup ? "开" : "关"}</span>
        </div>
        <div class="sl-menu-item" id="sl-btn-toggle-hard">
          <span class="sl-item-left">✨ 网页生词高亮</span>
          <span id="sl-badge-hard">${STATE.settings.articleHighlightHard ? "开" : "关"}</span>
        </div>
        <div class="sl-menu-item" id="sl-btn-hide-float">
          <span class="sl-item-left">🚫 隐藏悬浮球</span>
        </div>
      </div>
      <div class="sl-float-btn" id="sl-float-trigger" title="SubLearn 网页阅读助手">
        <span class="sl-logo-icon">📖</span>
        <span>SubLearn</span>
      </div>
    `;

    (document.body || document.documentElement).appendChild(floatWidgetEl);

    const trigger = floatWidgetEl.querySelector("#sl-float-trigger");
    const menu = floatWidgetEl.querySelector("#sl-float-menu");

    trigger.addEventListener("click", (e) => {
      e.stopPropagation();
      menu.classList.toggle("sl-active");
    });

    document.addEventListener("click", (e) => {
      if (floatWidgetEl && !floatWidgetEl.contains(e.target)) {
        menu.classList.remove("sl-active");
      }
    });

    floatWidgetEl.querySelector("#sl-btn-inpage-trans").addEventListener("click", () => {
      menu.classList.remove("sl-active");
      toggleInpageBilingualTranslation();
    });

    floatWidgetEl.querySelector("#sl-btn-open-reader").addEventListener("click", () => {
      menu.classList.remove("sl-active");
      openReaderMode();
    });

    floatWidgetEl.querySelector("#sl-btn-toggle-lookup").addEventListener("click", () => {
      STATE.settings.articleDblClickLookup = !STATE.settings.articleDblClickLookup;
      sendMsg({ type: "SAVE_SETTINGS", settings: STATE.settings });
      updateFloatingWidgetState();
    });

    floatWidgetEl.querySelector("#sl-btn-toggle-hard").addEventListener("click", () => {
      STATE.settings.articleHighlightHard = !STATE.settings.articleHighlightHard;
      sendMsg({ type: "SAVE_SETTINGS", settings: STATE.settings });
      updateFloatingWidgetState();
      if (STATE.settings.articleHighlightHard) {
        highlightHardWordsInArticle();
      } else {
        removeHardWordHighlights();
      }
    });

    floatWidgetEl.querySelector("#sl-btn-hide-float").addEventListener("click", () => {
      STATE.settings.articleShowFloatBtn = false;
      sendMsg({ type: "SAVE_SETTINGS", settings: STATE.settings });
      if (floatWidgetEl) {
        floatWidgetEl.remove();
        floatWidgetEl = null;
      }
    });
  }

  function updateFloatingWidgetState() {
    if (!floatWidgetEl) return;
    const lookupBadge = floatWidgetEl.querySelector("#sl-badge-lookup");
    const hardBadge = floatWidgetEl.querySelector("#sl-badge-hard");
    const transBadge = floatWidgetEl.querySelector("#sl-badge-inpage-trans");
    if (lookupBadge) lookupBadge.textContent = STATE.settings.articleDblClickLookup ? "开" : "关";
    if (hardBadge) hardBadge.textContent = STATE.settings.articleHighlightHard ? "开" : "关";
    if (transBadge) {
      if (STATE.inpageTranslating) {
        transBadge.textContent = "翻译中...";
      } else {
        transBadge.textContent = STATE.inpageTranslated ? "已开启" : "开启";
      }
    }
  }

  async function fetchDirectYoudaoLookup(word) {
    if (!word || !word.trim()) return null;
    try {
      const url = `https://dict.youdao.com/suggest?num=1&doctype=json&q=${encodeURIComponent(word.trim())}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      let res;
      try {
        res = await fetch(url, { signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!res || !res.ok) return null;
      const data = await res.json();
      const entry = data?.data?.entries?.[0];
      if (!entry || !entry.explain) return null;

      const explain = String(entry.explain).trim();
      const posMatch = explain.match(/^([a-z]+\.)\s*(.*)$/i);
      const pos = posMatch ? posMatch[1] : "";
      const zh = posMatch ? posMatch[2] : explain;

      const meanings = [];
      if (zh) {
        meanings.push({
          partOfSpeech: pos,
          definitions: zh.split(/[；;]/).map((d) => ({ definition: d.trim() })).filter((d) => d.definition),
        });
      }

      return {
        word: entry.entry || word.trim(),
        phonetic: "",
        zh: zh || explain,
        meanings,
      };
    } catch (_) {
      return null;
    }
  }

  async function fetchDirectGtxWordLookup(word, srcLang = "en") {
    if (!word || !word.trim()) return null;
    const clean = word.trim();
    try {
      const sl = (srcLang || "en").toLowerCase().startsWith("fr") ? "fr" : (srcLang || "en");
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=zh-CN&dt=t&dt=bd&dt=md&dt=rm&q=${encodeURIComponent(clean)}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      let res;
      try {
        res = await fetch(url, { signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      if (res && res.ok) {
        const data = await res.json();
        const bareZh = (data[0] || []).map((s) => s[0] || "").join("").trim();
        let phonetic = "";
        if (data[0] && Array.isArray(data[0])) {
          for (const item of data[0]) {
            if (Array.isArray(item)) {
              if (item[3] && typeof item[3] === "string") {
                phonetic = item[3].trim();
                break;
              } else if (item[2] && typeof item[2] === "string" && !/[\u4e00-\u9fff]/.test(item[2])) {
                phonetic = item[2].trim();
                break;
              }
            }
          }
        }

        let bilingual = [];
        let meanings = [];
        if (data[1] && Array.isArray(data[1])) {
          for (const block of data[1]) {
            const pos = block[0] || "";
            const defs = (block[1] || []).slice(0, 3).map((d) => ({ definition: String(d).trim() }));
            if (defs.length > 0) {
              meanings.push({ partOfSpeech: pos, definitions: defs });
            }
            for (const e of block[2] || []) {
              if (e && e[0]) bilingual.push(String(e[0]).trim());
            }
          }
        }

        let displayZh = bareZh;
        if (!displayZh && bilingual.length) {
          displayZh = bilingual.slice(0, 3).join("；");
        }

        if (displayZh && /[\u4e00-\u9fff]/.test(displayZh)) {
          return {
            word: clean,
            phonetic: phonetic.replace(/^\/+|\/+$/g, ""),
            zh: displayZh,
            meanings,
          };
        }
      }
    } catch (_) {}

    // Fallback 1: 词形还原重试 Google
    if (typeof slStemFallbacks === "function") {
      const stems = slStemFallbacks(clean);
      for (const stem of stems) {
        try {
          const sl = (srcLang || "en").toLowerCase().startsWith("fr") ? "fr" : (srcLang || "en");
          const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=zh-CN&dt=t&dt=bd&dt=md&dt=rm&q=${encodeURIComponent(stem)}`;
          const res = await fetch(url, { signal: AbortSignal.timeout(3000) }).catch(() => null);
          if (res && res.ok) {
            const data = await res.json();
            const bareZh = (data[0] || []).map((s) => s[0] || "").join("").trim();
            if (bareZh && /[\u4e00-\u9fff]/.test(bareZh)) {
              return {
                word: clean,
                phonetic: "",
                zh: bareZh,
                meanings: [{ partOfSpeech: "", definitions: [{ definition: bareZh }] }],
              };
            }
          }
        } catch (_) {}
      }
    }

    // Fallback 2: 有道词典直连（国内极速秒开）
    const yd = await fetchDirectYoudaoLookup(clean);
    if (yd && yd.zh) return yd;
    if (typeof slStemFallbacks === "function") {
      const stems = slStemFallbacks(clean);
      for (const stem of stems) {
        const ydStem = await fetchDirectYoudaoLookup(stem);
        if (ydStem && ydStem.zh) return ydStem;
      }
    }

    return null;
  }

  function getEffectiveSourceLang(sampleText = "") {
    const settingLang = STATE.settings?.targetLang;
    if (settingLang && (settingLang.startsWith("fr") || settingLang === "fr")) return "fr";
    if (typeof slDetectIsFrench === "function" && slDetectIsFrench(sampleText, "", settingLang)) {
      return "fr";
    }
    const docLang = (document.documentElement.lang || document.body?.lang || "").toLowerCase();
    if (docLang.startsWith("fr") || /[àâæçéèêëîïôœùûüÿÀÂÆÇÉÈÊËÎÏÔŒÙÛÜŸ]/i.test(sampleText)) {
      return "fr";
    }
    return settingLang && settingLang !== "auto" ? settingLang : "en";
  }

  function playWordAudio(word, targetLang, context = "") {
    if (!word) return;
    const effectiveLang = getEffectiveSourceLang(word + " " + context);
    if (typeof slPlayWordAudio === "function") {
      slPlayWordAudio(word, {
        targetLang: effectiveLang,
        context: context,
        isFrench: effectiveLang === "fr"
      });
      return;
    }
    const clean = String(word).trim();
    const isFrench = effectiveLang === "fr";
    if (isFrench) {
      const gUrl = `https://translate.googleapis.com/translate_tts?client=gtx&ie=UTF-8&tl=fr&q=${encodeURIComponent(clean)}`;
      const audio = new Audio(gUrl);
      audio.play().catch(() => {
        if ("speechSynthesis" in window) {
          window.speechSynthesis.cancel();
          const utter = new SpeechSynthesisUtterance(clean);
          utter.lang = "fr-FR";
          window.speechSynthesis.speak(utter);
        }
      });
    } else {
      const youdaoUrl = `https://dict.youdao.com/dictvoice?type=2&audio=${encodeURIComponent(clean)}`;
      const audio = new Audio(youdaoUrl);
      audio.play().catch(() => {
        if ("speechSynthesis" in window) {
          window.speechSynthesis.cancel();
          const utter = new SpeechSynthesisUtterance(clean);
          utter.lang = "en-US";
          window.speechSynthesis.speak(utter);
        }
      });
    }
  }


  // Helper to determine if element has a dark background
  function isDarkBgNode(node) {
    let current = node;
    while (current && current !== document && current.nodeType === 1) {
      const bg = window.getComputedStyle(current).backgroundColor;
      if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") {
        const match = bg.match(/\d+/g);
        if (match && match.length >= 3) {
          const [r, g, b] = match.map(Number);
          const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
          return luminance < 0.5;
        }
      }
      current = current.parentElement;
    }
    return false;
  }

  // --- In-Page Bilingual Translation on Original Web Page ---

  async function toggleInpageBilingualTranslation() {
    if (STATE.inpageTranslating) return;

    const existingTrans = document.querySelectorAll(".sl-inpage-trans, .sl-inpage-heading-trans");
    if (existingTrans.length > 0) {
      const isHidden = existingTrans[0].style.display === "none";
      existingTrans.forEach((el) => {
        el.style.display = isHidden ? (el.classList.contains("sl-inpage-heading-trans") ? "inline" : "block") : "none";
      });
      STATE.inpageTranslated = isHidden;
      updateFloatingWidgetState();
      return;
    }

    STATE.inpageTranslating = true;
    updateFloatingWidgetState();

    const selectors = "article p, main p, .content p, .article p, section p, p, h1, h2, h3, h4, li, blockquote";
    const rawNodes = Array.from(document.querySelectorAll(selectors));

    const targetNodes = rawNodes.filter((node) => {
      if (
        node.closest("#sublearn-float-widget") ||
        node.closest("#sublearn-dict, #sublearn-dict-modal") ||
        node.closest("#sublearn-reader-overlay") ||
        node.closest("nav") ||
        node.closest("header") ||
        node.closest("footer")
      ) {
        return false;
      }
      const text = node.textContent?.trim() || "";
      if (text.length < 5) return false;
      return /[a-zA-Z\u00C0-\u024F\u1E00-\u1EFF]{2,}/.test(text);
    });

    if (targetNodes.length === 0) {
      STATE.inpageTranslating = false;
      updateFloatingWidgetState();
      return;
    }

    const batchSize = 10;
    const texts = targetNodes.map((n) => n.textContent.trim());

    for (let i = 0; i < targetNodes.length; i += batchSize) {
      const batchNodes = targetNodes.slice(i, i + batchSize);
      const batchTexts = texts.slice(i, i + batchSize);
      const srcLang = getEffectiveSourceLang(batchTexts[0] || "");

      let translations = null;
      const res = await sendMsg({
        type: "TRANSLATE_BATCH",
        texts: batchTexts,
        from: srcLang,
        to: "zh-CN",
      });

      if (res && res.ok && Array.isArray(res.translations) && res.translations.some((t) => t)) {
        translations = res.translations;
      }

      if (!translations || translations.length === 0) {
        translations = await Promise.all(batchTexts.map((t) => fetchDirectGtxTranslate(t, srcLang, "zh-CN")));
      }

      if (translations && translations.length > 0) {
        translations.forEach((transText, idx) => {
          const node = batchNodes[idx];
          if (!node || !transText) return;

          const isHeading = /^H[1-6]$/i.test(node.tagName);
          if (isHeading) {
            const span = document.createElement("span");
            span.className = "sl-inpage-heading-trans";
            span.textContent = ` (${transText})`;
            node.appendChild(span);
          } else {
            const isDark = isDarkBgNode(node);
            const textColor = isDark ? "#a6ccf5" : "#1d4ed8";
            const div = document.createElement("div");
            div.className = `sl-inpage-trans ${isDark ? "sl-dark-bg" : "sl-light-bg"}`;
            div.innerHTML = `<font color="${textColor}">${slEscapeHtml(transText)}</font>`;
            if (node.nextSibling) {
              node.parentNode.insertBefore(div, node.nextSibling);
            } else {
              node.parentNode.appendChild(div);
            }
          }
        });
      }
    }

    STATE.inpageTranslated = true;
    STATE.inpageTranslating = false;
    updateFloatingWidgetState();
  }

  // --- Word Lookup & Dict Tooltip Modal ---

  let dictUIEl = null;

  function ensureDictUI() {
    let dict = document.getElementById("sublearn-dict");
    if (!dict) {
      dict = document.createElement("div");
      dict.id = "sublearn-dict";
      dict.className = "sl-dict";
      dict.hidden = true;
      dict.innerHTML = `
        <div class="sl-dict-header">
          <div class="sl-dict-title">
            <span class="sl-dict-word" id="sl-dict-word"></span>
            <span class="sl-dict-phonetic" id="sl-dict-phonetic"></span>
          </div>
          <button class="sl-dict-audio-btn" id="sl-dict-audio" title="朗读发音" style="display: none;">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>
          </button>
        </div>
        <div class="sl-dict-zh" id="sl-dict-zh"></div>
        <div class="sl-dict-meanings" id="sl-dict-meanings"></div>
        <div class="sl-dict-footer">
          <button class="sl-add-vocab-btn" id="sl-btn-add-vocab">➕ 加入生词本</button>
        </div>
      `;
      (document.body || document.documentElement).appendChild(dict);

      dict.addEventListener("mouseenter", () => {
        clearTimeout(STATE.leaveTimer);
      });

      dict.addEventListener("mouseleave", () => {
        if (!STATE.isModalPinned) {
          clearTimeout(STATE.leaveTimer);
          STATE.leaveTimer = setTimeout(() => {
            if (!STATE.isModalPinned) closeDictModal();
          }, 220);
        }
      });
    }
    dictUIEl = dict;
    return dict;
  }

  function closeDictModal() {
    STATE.isModalPinned = false;
    STATE.activeLookupWord = null;
    clearTimeout(STATE.hoverTimer);
    clearTimeout(STATE.leaveTimer);
    const dict = document.getElementById("sublearn-dict") || dictUIEl;
    if (dict) dict.hidden = true;
    document.querySelectorAll(".sl-hard-word.sl-selected, .sl-reader-word.sl-selected, .sl-word.sl-selected").forEach((el) => {
      el.classList.remove("sl-selected");
    });
    STATE.activeDictModal = null;
  }

  function setupLookupListeners() {
    function clearHoverTimers() {
      clearTimeout(STATE.hoverTimer);
      clearTimeout(STATE.leaveTimer);
    }

    function processSelection(e) {
      if (!STATE.settings.articleEnabled || !STATE.settings.articleDblClickLookup) return;
      const selection = window.getSelection();
      const rawText = selection ? selection.toString().trim() : "";
      if (!rawText || rawText.length > 100) return;

      const cleanWord = typeof slCleanWord === "function" ? slCleanWord(rawText) : rawText.toLowerCase().replace(/[^a-z'-]/g, "");
      if (!cleanWord || cleanWord.length < 2 || cleanWord.length > 50) return;

      const clientX = e.clientX || (e.changedTouches && e.changedTouches[0] ? e.changedTouches[0].clientX : 200);
      const clientY = e.clientY || (e.changedTouches && e.changedTouches[0] ? e.changedTouches[0].clientY : 200);
      const targetEl = e.target || (selection && selection.anchorNode ? (selection.anchorNode.nodeType === Node.ELEMENT_NODE ? selection.anchorNode : selection.anchorNode.parentElement) : null);

      clearHoverTimers();
      STATE.isModalPinned = true;
      handleWordLookup(rawText, clientX, clientY, targetEl);
    }

    // Double-click lookup
    document.addEventListener("dblclick", (e) => {
      processSelection(e);
    });

    // Mouseup selection release lookup
    document.addEventListener("mouseup", (e) => {
      setTimeout(() => {
        const dict = document.getElementById("sublearn-dict");
        if (dict && !dict.hidden && dict.contains(e.target)) return;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && sel.toString().trim().length >= 2) {
          processSelection(e);
        }
      }, 20);
    });

    // Hover lookup on highlighted words (.sl-hard-word and .sl-reader-word)
    document.addEventListener("mouseover", (e) => {
      // Proactively clear conflicting third-party hover popups (e.g. TransOver, shadow hosts)
      try {
        const thirdPartyNodes = document.querySelectorAll(
          "#transover-popup, [id*='transover'], .transover-popup, [class*='transover'], transover-popup"
        );
        thirdPartyNodes.forEach((el) => {
          el.style.setProperty("display", "none", "important");
          el.remove();
        });
      } catch (_) {}

      const targetEl = e.target ? e.target.closest(".sl-hard-word, .sl-reader-word") : null;
      if (targetEl) {
        clearTimeout(STATE.leaveTimer);
        const word = targetEl.dataset.word || targetEl.textContent;
        if (!word || STATE.activeLookupWord === word.toLowerCase()) return;

        clearTimeout(STATE.hoverTimer);
        STATE.hoverTimer = setTimeout(() => {
          const dict = document.getElementById("sublearn-dict");
          if (dict && !dict.hidden && STATE.isModalPinned && dict.contains(e.target)) return;
          STATE.isModalPinned = false;
          handleWordLookup(word, null, null, targetEl);
        }, 60);
        return;
      }

      const dict = document.getElementById("sublearn-dict");
      if (dict && !dict.hidden && dict.contains(e.target)) {
        clearTimeout(STATE.leaveTimer);
        return;
      }
    });

    document.addEventListener("mouseout", (e) => {
      const targetEl = e.target ? e.target.closest(".sl-hard-word, .sl-reader-word") : null;
      if (targetEl) {
        clearTimeout(STATE.hoverTimer);
        if (!STATE.isModalPinned) {
          clearTimeout(STATE.leaveTimer);
          STATE.leaveTimer = setTimeout(() => {
            const dict = document.getElementById("sublearn-dict");
            if (!STATE.isModalPinned && dict && !dict.hidden && !dict.matches(":hover")) {
              closeDictModal();
            }
          }, 250);
        }
      }
    });

    // Click hard word elements
    document.addEventListener("click", (e) => {
      const hardWordEl = e.target ? e.target.closest(".sl-hard-word, .sl-reader-word") : null;
      if (hardWordEl) {
        e.stopPropagation();
        clearHoverTimers();
        STATE.isModalPinned = true;
        const word = hardWordEl.dataset.word || hardWordEl.textContent;
        handleWordLookup(word, null, null, hardWordEl);
        return;
      }

      const dict = document.getElementById("sublearn-dict");
      if (dict && !dict.hidden && dict.contains(e.target)) {
        STATE.isModalPinned = true;
        return;
      }
    });

    // Close dict modal when clicking outside modal
    document.addEventListener("mousedown", (e) => {
      const dict = document.getElementById("sublearn-dict");
      if (dict && !dict.hidden && !dict.contains(e.target) && !e.target.closest(".sl-hard-word, .sl-reader-word")) {
        closeDictModal();
      }
    });
  }

  // Extract sentence context around selection/word
  function getSurroundingContext(targetWord, clickedEl = null) {
    let block = null;
    if (clickedEl && typeof clickedEl.closest === "function") {
      block = clickedEl.closest("p, div, li, blockquote, article, section, h1, h2, h3, h4, h5, h6, dd, dt, td, th, main, .sl-inpage-article");
    }
    if (!block && clickedEl) {
      block = clickedEl.parentElement || clickedEl;
    }
    if (!block) {
      const sel = window.getSelection();
      if (sel && sel.anchorNode) {
        const el = sel.anchorNode.nodeType === Node.ELEMENT_NODE
          ? sel.anchorNode
          : sel.anchorNode.parentElement;
        if (el && typeof el.closest === "function") {
          block = el.closest("p, div, li, blockquote, article, section, h1, h2, h3, h4, h5, h6, dd, dt, td, th, main, .sl-inpage-article");
        }
        if (!block) block = el;
      }
    }

    // NEVER use document.body.innerText — causes full DOM reflow, freezes main thread
    let text = "";
    if (block) {
      text = (block.textContent || "").trim().replace(/\s+/g, " ").slice(0, 800);
    }
    if (!text) return targetWord || "";

    const sentences = text
      .split(/(?<=[.!?。！？\n])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    const lowerWord = (targetWord || "").toLowerCase();

    // 1. Direct match in sentence
    let match = sentences.find((s) => s.toLowerCase().includes(lowerWord));

    // 2. If targetWord is a base form / lemma or inflected form, try stem fallbacks
    if (!match && typeof slStemFallbacks === "function") {
      const stems = slStemFallbacks(lowerWord);
      match = sentences.find((s) => {
        const sLower = s.toLowerCase();
        return stems.some((st) => sLower.includes(st));
      });
    }

    // 3. Fallback to first substantive sentence
    if (!match && sentences.length > 0) {
      match = sentences.find((s) => s.length >= 10) || sentences[0];
    }

    if (match && match.length > lowerWord.length) {
      return match.trim().slice(0, 300);
    }

    return text.slice(0, 300);
  }

  const PAGE_LOOKUP_CACHE = new Map();

  function formatDictMeaningsHtml(meanings, contextText = "", fallbackZh = "") {
    if (!meanings || !meanings.length) {
      if (fallbackZh) {
        const ex = contextText ? `<div class="sl-dict-example">e.g. ${slEscapeHtml(contextText)}</div>` : "";
        return `<div class="sl-meaning-item"><div class="sl-dict-def">${slEscapeHtml(fallbackZh)}</div>${ex}</div>`;
      }
      return "<div class='sl-muted'>暂无更多详细释义</div>";
    }
    return meanings
      .map((m) => {
        const posHtml = m.partOfSpeech ? `<div class="sl-pos-tag">${slEscapeHtml(m.partOfSpeech)}</div>` : "";
        const defsHtml = (m.definitions || [])
          .map(
            (d) =>
              `<div class="sl-dict-def">${slEscapeHtml(d.definition)}</div>${
                d.example ? `<div class="sl-dict-example">e.g. ${slEscapeHtml(d.example)}</div>` : ""
              }`
          )
          .join("");
        const contextExHtml = (!m.definitions?.[0]?.example && contextText)
          ? `<div class="sl-dict-example">e.g. ${slEscapeHtml(contextText)}</div>`
          : "";
        return `<div class="sl-meaning-item">${posHtml}${defsHtml}${contextExHtml}</div>`;
      })
      .join("");
  }

  function suppressExternalPopups() {
    try {
      const candidates = document.querySelectorAll("div, aside, section, [id*='trans'], [class*='trans'], [id*='popup'], [class*='popup'], [id*='tooltip'], [class*='tooltip']");
      for (const el of candidates) {
        if (el.closest("#sublearn-dict, #sublearn-dict-modal, #sublearn-root, #sublearn-float-widget, #sublearn-reader-overlay, #sublearn-page-toast")) continue;
        const txt = el.textContent || "";
        const idCls = (el.id || "") + " " + (el.className || "");
        if (
          txt.includes("Translating \"") ||
          txt.startsWith("Translating ") ||
          /transover|translate_popup|word_lookup_popup/i.test(idCls)
        ) {
          el.style.setProperty("display", "none", "important");
          el.style.setProperty("visibility", "hidden", "important");
          el.style.setProperty("opacity", "0", "important");
          el.style.setProperty("pointer-events", "none", "important");

          let p = el;
          while (p && p !== document.body && p !== document.documentElement) {
            const comp = window.getComputedStyle(p);
            if (comp.position === "fixed" || comp.position === "absolute") {
              p.style.setProperty("display", "none", "important");
              p.style.setProperty("visibility", "hidden", "important");
              p.style.setProperty("opacity", "0", "important");
              p.style.setProperty("pointer-events", "none", "important");
              break;
            }
            p = p.parentElement;
          }
        }
      }
    } catch (_) {}
  }

  // Observe DOM for any newly injected translation bubbles from page scripts
  try {
    const observer = new MutationObserver(() => {
      suppressExternalPopups();
    });
    observer.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true,
    });
  } catch (_) {}

  async function handleWordLookup(rawWord, clientX = null, clientY = null, clickedEl = null) {
    suppressExternalPopups();

    const cleanWord = typeof slCleanWord === "function" ? slCleanWord(rawWord) : rawWord.toLowerCase();
    if (!cleanWord || cleanWord.length < 2) return;

    const currentSeq = ++STATE.lookupSeq;
    STATE.activeLookupWord = cleanWord;

    const contextText = getSurroundingContext(cleanWord, clickedEl);
    const srcLang = getEffectiveSourceLang(rawWord || contextText);
    const cacheKey = `${cleanWord}|${srcLang}`;

    const dict = ensureDictUI();
    STATE.activeDictModal = dict;

    // Highlight selected word in DOM (same as YouTube)
    document.querySelectorAll(".sl-hard-word.sl-selected, .sl-reader-word.sl-selected, .sl-word.sl-selected").forEach((el) => {
      el.classList.remove("sl-selected");
    });
    if (clickedEl && clickedEl.classList) {
      clickedEl.classList.add("sl-selected");
    }

    // Precise sticky positioning relative to target word element
    let rect = null;
    if (clickedEl && typeof clickedEl.getBoundingClientRect === "function") {
      rect = clickedEl.getBoundingClientRect();
    } else {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0) {
        rect = sel.getRangeAt(0).getBoundingClientRect();
      }
    }

    dict.hidden = false;
    const targetLeft = rect ? rect.left : (clientX || 100);
    const targetTop = rect ? rect.top : (clientY || 200);
    const targetBottom = rect ? rect.bottom : (clientY ? clientY + 20 : 220);

    dict.style.left = Math.min(Math.max(8, targetLeft), window.innerWidth - 350) + "px";
    if (targetTop >= 220) {
      dict.style.top = Math.max(8, targetTop - 8) + "px";
      dict.style.transform = "translateY(-100%)";
    } else {
      dict.style.top = (targetBottom + 8) + "px";
      dict.style.transform = "none";
    }

    const wordEl = dict.querySelector("#sl-dict-word");
    const phoneticEl = dict.querySelector("#sl-dict-phonetic");
    const audioBtn = dict.querySelector("#sl-dict-audio");
    const zhBox = dict.querySelector("#sl-dict-zh");
    const meaningsBox = dict.querySelector("#sl-dict-meanings");
    const addBtn = dict.querySelector("#sl-btn-add-vocab");

    // Audio TTS event
    audioBtn.onclick = () => {
      playWordAudio(rawWord || cleanWord, STATE.settings?.targetLang, contextText);
    };

    function setupAddVocabBtn(wordVal, meaningVal, phoneticVal, longmanVal) {
      if (!addBtn) return;
      const cleanWordLower = wordVal.toLowerCase();
      if (STATE.savedSet && STATE.savedSet.has(cleanWordLower)) {
        addBtn.textContent = "✓ 已在生词本中";
        addBtn.classList.add("sl-saved");
        addBtn.disabled = true;
      } else {
        addBtn.textContent = "➕ 加入生词本";
        addBtn.classList.remove("sl-saved");
        addBtn.disabled = false;
      }

      addBtn.onclick = async (e) => {
        if (e) e.stopPropagation();
        addBtn.disabled = true;
        addBtn.textContent = "保存中...";
        const chTitle = document.querySelector("h1, h2, .chapter-title, .title")?.textContent?.trim() || "";
        const addRes = await sendMsg({
          type: "ADD_VOCAB",
          word: wordVal,
          meaning: meaningVal,
          phonetic: phoneticVal,
          longman: longmanVal,
          context: contextText,
          lang: srcLang || "en",
          url: location.href,
          pageTitle: document.title || "网页文章",
          chapterTitle: chTitle.length <= 60 ? chTitle : "",
          sourceType: "web",
        });

        if (addRes && addRes.ok) {
          STATE.savedSet.add(cleanWordLower);
          addBtn.textContent = "✓ 已加入生词本";
          addBtn.classList.add("sl-saved");
          addBtn.disabled = true;
          updateSavedHighlightsInDOM();

          // 同步更新当前词在内存缓存中的生词本状态
          const existing = PAGE_LOOKUP_CACHE.get(cacheKey) || {};
          PAGE_LOOKUP_CACHE.set(cacheKey, {
            ...existing,
            word: wordVal,
            phonetic: phoneticVal,
            displayZh: meaningVal || existing.displayZh || "",
            bodyHtml: existing.bodyHtml || formatDictMeaningsHtml(null, contextText, meaningVal),
            longman: longmanVal,
          });
        } else {
          addBtn.textContent = "添加失败";
          addBtn.disabled = false;
        }
      };
    }

    // Check fast cache
    const cached = PAGE_LOOKUP_CACHE.get(cacheKey);
    if (cached) {
      wordEl.textContent = cached.word || rawWord;
      phoneticEl.textContent = cached.phonetic ? `/${cached.phonetic}/` : "";
      audioBtn.style.display = "inline-flex";

      // Clean prefix to avoid double "中文释义：中文："
      const cleanZh = (cached.displayZh || "").replace(/^(中文|语境)[：:]\s*/, "");
      zhBox.textContent = cleanZh ? `中文释义：${cleanZh}` : "";
      zhBox.style.display = cleanZh ? "block" : "none";
      meaningsBox.innerHTML = cached.bodyHtml || formatDictMeaningsHtml(null, contextText, cleanZh);
      setupAddVocabBtn(cached.word || cleanWord, cleanZh, cached.phonetic || "", cached.longman || "");
      return;
    }

    // Instant skeleton loading state
    wordEl.textContent = rawWord;
    phoneticEl.textContent = "…";
    audioBtn.style.display = "inline-flex";
    zhBox.textContent = "正在获取释义...";
    zhBox.style.display = "block";
    meaningsBox.innerHTML = "<div class='sl-muted'>查询中…</div>";
    setupAddVocabBtn(cleanWord, "", "", "");

    try {
      // 优先走 Service Worker LOOKUP_WORD
      const swRes = await sendMsg({ type: "LOOKUP_WORD", word: cleanWord, context: contextText, lang: srcLang });
      let entry = swRes?.entry || null;

      // SW 未响应或缓存未命中时，兜底直连 GTX API
      if (!entry) {
        entry = await fetchDirectGtxWordLookup(cleanWord, srcLang);
      }

      if (currentSeq !== STATE.lookupSeq) return;

      dict.hidden = false;
      const rawZh = (entry?.zh && /[\u4e00-\u9fff]/.test(entry.zh)) ? entry.zh.replace(/^(中文|语境)[：:]\s*/, "") : "";
      const displayZh = rawZh || "暂无中文释义";
      const wordVal = entry?.word || rawWord;
      const phoneticVal = entry?.phonetic ? entry.phonetic.replace(/^\/+|\/+$/g, "") : "";
      const longmanVal = entry?.meanings?.[0]?.definitions?.[0]?.definition || "";

      wordEl.textContent = wordVal;
      phoneticEl.textContent = phoneticVal ? `/${phoneticVal}/` : "";
      audioBtn.style.display = "inline-flex";

      zhBox.textContent = `中文释义：${displayZh}`;
      zhBox.style.display = "block";

      const bodyHtml = formatDictMeaningsHtml(entry?.meanings, contextText, rawZh);
      meaningsBox.innerHTML = bodyHtml;

      // 写入页面内存缓存（下次同页悬停 0ms 命中）
      PAGE_LOOKUP_CACHE.set(cacheKey, {
        word: wordVal,
        phonetic: phoneticVal,
        displayZh: rawZh,
        bodyHtml,
        longman: longmanVal,
      });

      setupAddVocabBtn(wordVal, rawZh || displayZh, phoneticVal, longmanVal);
    } catch (err) {
      if (currentSeq !== STATE.lookupSeq) return;
      dict.hidden = false;
      phoneticEl.textContent = "";
      zhBox.textContent = "中文释义：暂无释义";
      zhBox.style.display = "block";
      meaningsBox.innerHTML = "<div class='sl-muted'>未找到释义</div>";
    }
  }

  // --- Safe DOM TextNode Hard Word Highlighting ---

  function removeHardWordHighlights() {
    const hardSpans = document.querySelectorAll(".sl-hard-word");
    hardSpans.forEach((span) => {
      const parent = span.parentNode;
      if (!parent) return;
      parent.replaceChild(document.createTextNode(span.textContent), span);
      parent.normalize();
    });
  }

  function highlightHardWordsInArticle() {
    removeHardWordHighlights();
    initEasySet();
    const isFr = getEffectiveSourceLang() === "fr";
    const easySet = isFr && typeof EASY_WORDS_FR !== "undefined" ? EASY_WORDS_FR : STATE.easySet;
    if (!easySet || easySet.size === 0) return;

    const root = document.body;
    if (!root) return;

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        if (!node || !node.nodeValue) return NodeFilter.FILTER_REJECT;
        const text = node.nodeValue.trim();
        if (text.length < 3 || !/[a-zA-Z\u00C0-\u024F\u1E00-\u1EFF]{3,}/.test(text)) return NodeFilter.FILTER_SKIP;

        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;

        const tag = parent.tagName.toLowerCase();
        if (
          tag === "script" ||
          tag === "style" ||
          tag === "textarea" ||
          tag === "input" ||
          tag === "select" ||
          tag === "button" ||
          tag === "code" ||
          tag === "pre" ||
          tag === "noscript" ||
          tag === "svg" ||
          tag === "canvas" ||
          parent.isContentEditable ||
          parent.closest("#sublearn-float-widget") ||
          parent.closest("#sublearn-dict, #sublearn-dict-modal") ||
          parent.closest("#sublearn-reader-overlay") ||
          parent.closest(".sl-inpage-translation") ||
          parent.closest(".sl-hard-word") ||
          parent.hasAttribute("data-sl-processed")
        ) {
          return NodeFilter.FILTER_REJECT;
        }

        return NodeFilter.FILTER_ACCEPT;
      },
    });

    const nodesToProcess = [];
    while (walker.nextNode()) {
      nodesToProcess.push(walker.currentNode);
    }

    const hardWordsFound = [];
    nodesToProcess.forEach((textNode) => {
      const text = textNode.nodeValue;
      if (!text) return;

      const parts = text.split(/([a-zA-Z\u00C0-\u024F\u1E00-\u1EFF'-]+)/);
      let changed = false;
      const frag = document.createDocumentFragment();

      parts.forEach((part) => {
        if (/^[a-zA-Z\u00C0-\u024F\u1E00-\u1EFF'-]+$/.test(part) && part.length >= 3) {
          if (typeof slIsHardWord === "function" && slIsHardWord(part, easySet, text, isFr)) {
            changed = true;
            const lower = part.toLowerCase();
            const isSaved = STATE.savedSet && STATE.savedSet.has(lower);
            const span = document.createElement("span");
            span.className = isSaved ? "sl-hard-word sl-saved" : "sl-hard-word";
            span.dataset.word = part;
            span.textContent = part;
            frag.appendChild(span);
            hardWordsFound.push(part);
            return;
          }
        }
        frag.appendChild(document.createTextNode(part));
      });

      if (changed && textNode.parentNode) {
        textNode.parentNode.replaceChild(frag, textNode);
      }
    });

    if (hardWordsFound.length > 0) {
      prefetchHardWords(hardWordsFound, isFr ? "fr" : "en");
    }
  }

  async function prefetchHardWords(wordList, srcLang = "en") {
    if (!Array.isArray(wordList) || wordList.length === 0) return;
    const uniqueWords = Array.from(
      new Set(
        wordList
          .map((w) => (typeof slCleanWord === "function" ? slCleanWord(w) : String(w).toLowerCase()))
          .filter((w) => w && w.length >= 2 && !PAGE_LOOKUP_CACHE.has(`${w}|${srcLang}`))
      )
    ).slice(0, 100);

    if (uniqueWords.length === 0) return;

    // 新词写入持久化缓存（跨页面 0ms 命中），批量写以减少 storage 调用次数
    const newPersistEntries = {};

    for (let i = 0; i < uniqueWords.length; i += 10) {
      const chunk = uniqueWords.slice(i, i + 10);
      try {
        // 逐词请求完整数据（dt=t 译文 + dt=bd 双语释义 + dt=md 词性定义 + dt=rm 音标）
        // 批量合并查询（\n 分隔）在 dt=bd/md 模式下无法正确返回每个词的词义，故改为并发单词查询
        const results = await Promise.all(
          chunk.map(async (w) => {
            try {
              const sl = srcLang.startsWith("fr") ? "fr" : "en";
              const url =
                `https://translate.googleapis.com/translate_a/single?client=gtx` +
                `&sl=${encodeURIComponent(sl)}&tl=zh-CN` +
                `&dt=t&dt=bd&dt=md&dt=rm` +
                `&q=${encodeURIComponent(w)}`;
              const res = await fetch(url, { signal: AbortSignal.timeout(3000) }).catch(() => null);
              if (!res || !res.ok) return null;
              const data = await res.json();

              // 提取中文译文
              const bareZh = (data[0] || []).map((s) => s[0] || "").join("").trim();

              // 提取音标（data[0] 各段的第3或第4字段）
              let phonetic = "";
              if (data[0] && Array.isArray(data[0])) {
                for (const item of data[0]) {
                  if (Array.isArray(item)) {
                    if (item[3] && typeof item[3] === "string") { phonetic = item[3].trim(); break; }
                    if (item[2] && typeof item[2] === "string" && !/[\u4e00-\u9fff]/.test(item[2])) { phonetic = item[2].trim(); break; }
                  }
                }
              }

              // 提取双语词义（data[1]），构建 bodyHtml
              let displayZh = bareZh;
              let bodyHtml = "";
              if (data[1] && Array.isArray(data[1])) {
                const bilingualGlosses = [];
                const meanings = [];
                for (const block of data[1]) {
                  const pos = block[0] || "";
                  const defs = (block[1] || []).slice(0, 3).map((d) => ({ definition: String(d).trim() }));
                  if (defs.length > 0) meanings.push({ partOfSpeech: pos, definitions: defs });
                  for (const e of block[2] || []) {
                    if (e && e[0]) bilingualGlosses.push(String(e[0]).trim());
                  }
                }
                if (!displayZh && bilingualGlosses.length) {
                  displayZh = bilingualGlosses.slice(0, 3).join("；");
                }
                if (meanings.length) {
                  bodyHtml = formatDictMeaningsHtml(meanings);
                }
              }

              if (!displayZh || !/[\u4e00-\u9fff]/.test(displayZh)) return null;

              return {
                word: w,
                phonetic: phonetic.replace(/^\/+|\/+$/g, ""),
                displayZh: `中文：${displayZh}`,
                bodyHtml: bodyHtml || "<div class='sl-muted'>无详细释义</div>",
                longman: "",
              };
            } catch (_) {
              return null;
            }
          })
        );

        // 写入内存缓存 + 收集待持久化条目
        for (let j = 0; j < chunk.length; j++) {
          const w = chunk[j];
          const entry = results[j];
          if (!entry) continue;
          const key = `${w}|${srcLang}`;
          if (!PAGE_LOOKUP_CACHE.has(key)) {
            PAGE_LOOKUP_CACHE.set(key, entry);
          }
          // 收集新词条用于持久化（已在 initVocabCache 中加载的词不需要重复写入）
          newPersistEntries[`${w}||${srcLang}`] = entry;
        }
      } catch (_) {}
    }

    // 批量持久化到 chrome.storage.local，下次页面加载直接 0ms 命中
    if (Object.keys(newPersistEntries).length > 0) {
      try {
        const stored = await chrome.storage.local.get("sl_word_prefetch_cache").catch(() => ({}));
        const existing = (stored && stored.sl_word_prefetch_cache) || {};
        const merged = { ...existing, ...newPersistEntries };
        // 最多保留 800 条，按 key 截断旧数据
        const keys = Object.keys(merged);
        if (keys.length > 800) {
          const trimmed = {};
          keys.slice(keys.length - 800).forEach((k) => { trimmed[k] = merged[k]; });
          await chrome.storage.local.set({ sl_word_prefetch_cache: trimmed }).catch(() => {});
        } else {
          await chrome.storage.local.set({ sl_word_prefetch_cache: merged }).catch(() => {});
        }
      } catch (_) {}
    }
  }

  async function initVocabCache() {
    try {
      const { vocab = [] } = await chrome.storage.local.get("vocab");
      if (Array.isArray(vocab)) {
        for (const item of vocab) {
          if (!item || !item.word) continue;
          const clean = typeof slCleanWord === "function" ? slCleanWord(item.word) : item.word.toLowerCase();
          const srcLang = item.lang || "en";
          const key = `${clean}|${srcLang}`;
          if (!PAGE_LOOKUP_CACHE.has(key)) {
            const meanings = item.longman ? [{ partOfSpeech: "", definitions: [{ definition: item.longman }] }] : [];
            PAGE_LOOKUP_CACHE.set(key, {
              word: item.word,
              phonetic: (item.phonetic || "").replace(/^\/+|\/+$/g, ""),
              displayZh: item.meaning ? `中文：${item.meaning}` : "",
              bodyHtml: formatDictMeaningsHtml(meanings),
              longman: item.longman || "",
            });
          }
        }
      }
    } catch (_) {}

    // 加载跨页面持久化预取缓存（sl_word_prefetch_cache）
    // 生词本中已有的词优先级更高，不被预取缓存覆盖
    try {
      const stored = await chrome.storage.local.get("sl_word_prefetch_cache");
      const cache = (stored && stored.sl_word_prefetch_cache) || {};
      for (const compoundKey of Object.keys(cache)) {
        // compoundKey 格式: "word||srcLang"（与 PAGE_LOOKUP_CACHE 的 "word|srcLang" 不同，防止冲突）
        const sepIdx = compoundKey.lastIndexOf("||");
        if (sepIdx === -1) continue;
        const word = compoundKey.slice(0, sepIdx);
        const srcLang = compoundKey.slice(sepIdx + 2);
        const pageKey = `${word}|${srcLang}`;
        if (!PAGE_LOOKUP_CACHE.has(pageKey)) {
          PAGE_LOOKUP_CACHE.set(pageKey, cache[compoundKey]);
        }
      }
    } catch (_) {}
  }

  // --- Smart Sentence Chunking for Reader Mode ---

  function splitTextIntoSentenceChunks(text, maxSentences = 3) {
    if (!text) return [];
    const sentences = text.match(/[^.!?]+[.!?]+(?:\s+|$)|[^.!?]+$/g) || [text];
    const chunks = [];
    let current = [];

    for (const s of sentences) {
      const trimmed = s.trim();
      if (!trimmed) continue;
      current.push(trimmed);
      if (current.length >= maxSentences) {
        chunks.push(current.join(" "));
        current = [];
      }
    }
    if (current.length > 0) {
      chunks.push(current.join(" "));
    }
    return chunks;
  }

  // Extract paragraphs for reader mode
  function extractArticleParagraphs() {
    const candidates = Array.from(document.querySelectorAll("article, main, .article, .post, .entry-content, .article-body, body"));
    let bestContainer = candidates[0] || document.body;
    let maxParagraphs = 0;

    for (const el of candidates) {
      const pCount = el.querySelectorAll("p").length;
      if (pCount > maxParagraphs) {
        maxParagraphs = pCount;
        bestContainer = el;
      }
    }

    let paragraphs = Array.from(bestContainer.querySelectorAll("p"))
      .map((p) => p.textContent.trim())
      .filter((t) => t.length > 25 && /[a-zA-Z]{3,}/.test(t));

    // Fallback if no <p> tags are found
    if (paragraphs.length === 0) {
      const blocks = Array.from(bestContainer.querySelectorAll("div, section, li, blockquote"))
        .map((el) => el.textContent.trim())
        .filter((t) => t.length > 40 && /[a-zA-Z]{5,}/.test(t));
      paragraphs = Array.from(new Set(blocks)).slice(0, 80);
    }

    return paragraphs;
  }

  // --- Reader Mode Overlay ---

  function openReaderMode() {
    if (document.getElementById("sublearn-reader-overlay")) return;

    const articleTitle = document.querySelector("h1")?.textContent?.trim() || document.title || "英文文章阅读";
    const rawParagraphs = extractArticleParagraphs();

    if (rawParagraphs.length === 0) {
      alert("未能在当前网页检测到可读长文本正文。");
      return;
    }

    // Split paragraphs into chunks of AT MOST 3 SENTENCES
    const sentenceChunks = rawParagraphs.flatMap((pText) => splitTextIntoSentenceChunks(pText, 3));

    const overlay = document.createElement("div");
    overlay.id = "sublearn-reader-overlay";

    overlay.innerHTML = `
      <div class="sl-reader-container">
        <div class="sl-reader-header">
          <div>
            <div class="sl-reader-title">${slEscapeHtml(articleTitle)}</div>
            <div class="sl-reader-meta">
              <span>共 ${sentenceChunks.length} 个阅读块 (每块≤3句)</span>
              <span id="sl-reader-progress-meta"></span>
              <span>来源: ${slEscapeHtml(location.hostname)}</span>
            </div>
          </div>
          <div class="sl-reader-actions">
            <button class="sl-reader-btn-icon" id="sl-reader-translate-all">🌐 全文翻译</button>
            <button class="sl-reader-btn-icon sl-close" id="sl-reader-close">✕ 关闭</button>
          </div>
        </div>
        <div class="sl-reader-body" id="sl-reader-body"></div>
      </div>
      <div class="sl-reader-toast" id="sl-reader-toast"></div>
    `;

    document.body.appendChild(overlay);
    STATE.readerOverlay = overlay;
    STATE.isReaderRestoring = true;

    document.body.style.overflow = "hidden";
    saveReadingState({ readerOpen: true });

    function showReaderToast(msg) {
      const toast = overlay.querySelector("#sl-reader-toast");
      if (!toast) return;
      toast.textContent = msg;
      toast.classList.add("sl-show");
      clearTimeout(toast._timer);
      toast._timer = setTimeout(() => {
        toast.classList.remove("sl-show");
      }, 2200);
    }

    const closeBtn = overlay.querySelector("#sl-reader-close");
    const closeReader = () => {
      saveReadingState({ readerOpen: false });
      overlay.remove();
      STATE.readerOverlay = null;
      STATE.isReaderRestoring = false;
      document.body.style.overflow = "";
    };
    closeBtn.addEventListener("click", closeReader);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && STATE.readerOverlay) closeReader();
    });

    const readerBody = overlay.querySelector("#sl-reader-body");

    // Track and save reader scroll position & current chunk in real time
    let readerScrollTimer = null;
    overlay.addEventListener(
      "scroll",
      () => {
        if (STATE.isReaderRestoring) return;
        clearTimeout(readerScrollTimer);
        readerScrollTimer = setTimeout(() => {
          if (STATE.isReaderRestoring) return;
          const scrollTop = overlay.scrollTop;
          const paragraphs = readerBody.querySelectorAll(".sl-reader-paragraph");
          let activeIdx = 0;
          const overlayRect = overlay.getBoundingClientRect();
          for (let i = 0; i < paragraphs.length; i++) {
            const rect = paragraphs[i].getBoundingClientRect();
            if (rect.top >= overlayRect.top - 60 && rect.top <= overlayRect.top + 350) {
              activeIdx = i;
              break;
            } else if (rect.top < overlayRect.top) {
              activeIdx = i;
            }
          }
          const maxScroll = overlay.scrollHeight - overlay.clientHeight;
          const progress = maxScroll > 0 ? Math.min(100, Math.round((scrollTop / maxScroll) * 100)) : 0;

          saveReadingState({
            readerScrollTop: scrollTop,
            readerChunkIdx: activeIdx,
            readerProgress: progress,
            readerOpen: true,
          });

          const metaSpan = overlay.querySelector("#sl-reader-progress-meta");
          if (metaSpan) {
            metaSpan.textContent = `· 进度: 第 ${activeIdx + 1}/${paragraphs.length} 块 (${progress}%)`;
          }
        }, 150);
      },
      { passive: true }
    );

    sentenceChunks.forEach((chunkText, cIdx) => {
      const cardEl = document.createElement("div");
      cardEl.className = "sl-reader-paragraph";
      cardEl.dataset.cIdx = cIdx;

      const words = chunkText.split(/(\b[a-zA-Z'-]+\b)/);
      const sentenceHtml = words
        .map((w) => {
          if (/^[a-zA-Z'-]+$/.test(w)) {
            return `<span class="sl-reader-word" data-word="${slEscapeHtml(w)}">${slEscapeHtml(w)}</span>`;
          }
          return slEscapeHtml(w);
        })
        .join("");

      cardEl.innerHTML = `
        <div class="sl-reader-sentence">${sentenceHtml}</div>
        <div class="sl-reader-sentence-toolbar">
          <button class="sl-reader-mini-btn sl-btn-para-translate">🌐 翻译此句/块</button>
          <button class="sl-reader-mini-btn sl-btn-para-audio">🔊 朗读</button>
        </div>
        <div class="sl-reader-translation" style="display:none;"><font color="#a6ccf5"></font></div>
      `;

      // Chunk TTS Audio
      const audioBtn = cardEl.querySelector(".sl-btn-para-audio");
      audioBtn.addEventListener("click", () => {
        playWordAudio(chunkText.slice(0, 250), STATE.settings?.targetLang);
      });

      // Chunk Translation
      const transBtn = cardEl.querySelector(".sl-btn-para-translate");
      const transBox = cardEl.querySelector(".sl-reader-translation");

      transBtn.addEventListener("click", async () => {
        if (transBox.style.display !== "none") {
          transBox.style.display = "none";
          transBtn.textContent = "🌐 翻译此句/块";
          return;
        }
        transBtn.textContent = "翻译中...";
        let transText = "";
        const srcLang = getEffectiveSourceLang(chunkText);
        const res = await sendMsg({
          type: "TRANSLATE_ONE",
          text: chunkText,
          from: srcLang,
          to: "zh-CN",
        });
        if (res && res.ok && res.text) {
          transText = res.text;
        }
        if (!transText || !/[\u4e00-\u9fff]/.test(transText)) {
          transText = await fetchDirectGtxTranslate(chunkText, srcLang, "zh-CN");
        }

        if (transText) {
          transBox.innerHTML = `<font color="#a6ccf5">${slEscapeHtml(transText)}</font>`;
          transBox.style.display = "block";
          transBtn.textContent = "隐藏翻译";
        } else {
          transBtn.textContent = "翻译失败";
        }
      });

      readerBody.appendChild(cardEl);
    });

    const readerWords = Array.from(readerBody.querySelectorAll(".sl-reader-word"))
      .map((el) => el.dataset.word)
      .filter(Boolean);
    if (readerWords.length > 0) {
      prefetchHardWords(readerWords, getEffectiveSourceLang());
    }

    // Translate All Action
    overlay.querySelector("#sl-reader-translate-all").addEventListener("click", async () => {
      const translateBtn = overlay.querySelector("#sl-reader-translate-all");
      translateBtn.textContent = "正在全文翻译...";
      translateBtn.disabled = true;

      const pElements = readerBody.querySelectorAll(".sl-reader-paragraph");
      const texts = sentenceChunks;
      const srcLang = getEffectiveSourceLang(texts[0] || "");

      let translations = null;
      const batchRes = await sendMsg({
        type: "TRANSLATE_BATCH",
        texts: texts,
        from: srcLang,
        to: "zh-CN",
      });

      if (batchRes && batchRes.ok && Array.isArray(batchRes.translations) && batchRes.translations.some((t) => t)) {
        translations = batchRes.translations;
      }

      if (!translations || translations.length === 0) {
        translations = await Promise.all(texts.map((t) => fetchDirectGtxTranslate(t, "en", "zh-CN")));
      }

      if (translations && translations.length > 0) {
        translations.forEach((transText, i) => {
          if (pElements[i]) {
            const transBox = pElements[i].querySelector(".sl-reader-translation");
            const transBtn = pElements[i].querySelector(".sl-btn-para-translate");
            if (transBox && transText) {
              transBox.innerHTML = `<font color="#a6ccf5">${slEscapeHtml(transText)}</font>`;
              transBox.style.display = "block";
              if (transBtn) transBtn.textContent = "隐藏翻译";
            }
          }
        });
        translateBtn.textContent = "✓ 翻译完成";
      } else {
        translateBtn.textContent = "全文翻译失败";
        translateBtn.disabled = false;
      }
    });

    // Restore previously saved reading position
    loadReadingState().then((saved) => {
      if (saved) {
        if (typeof saved.readerChunkIdx === "number" && saved.readerChunkIdx > 0 && readerBody.children[saved.readerChunkIdx]) {
          const targetCard = readerBody.children[saved.readerChunkIdx];
          if (targetCard) {
            overlay.scrollTop = Math.max(0, targetCard.offsetTop - 20);
            targetCard.classList.add("sl-reader-highlight-active");
            setTimeout(() => targetCard.classList.remove("sl-reader-highlight-active"), 2500);
            showReaderToast(`📖 已为您恢复上次阅读位置 (第 ${saved.readerChunkIdx + 1}/${sentenceChunks.length} 块)`);
          }
        } else if (typeof saved.readerScrollTop === "number" && saved.readerScrollTop > 0) {
          overlay.scrollTop = saved.readerScrollTop;
        }
      }
      setTimeout(() => {
        STATE.isReaderRestoring = false;
      }, 500);
    });
  }

  // Execute initialization
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
