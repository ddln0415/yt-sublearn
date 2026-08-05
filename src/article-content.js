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

  // --- Load Settings & Setup ---
  async function init() {
    initEasySet();
    await initSavedSet();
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

    // Listen for settings and vocab changes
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

  // Client-side fallback translator for instant Google GTX fetching if Service Worker messaging is unavailable or returns no translation
  async function fetchDirectGtxTranslate(text, from = "en", to = "zh-CN") {
    if (!text || !text.trim()) return "";
    try {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${from}&tl=${to}&dt=t&q=${encodeURIComponent(text.trim())}`;
      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        return (data[0] || []).map((s) => s[0] || "").join("").trim();
      }
    } catch (_) {}
    return "";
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
        node.closest("#sublearn-dict-modal") ||
        node.closest("#sublearn-reader-overlay") ||
        node.closest("nav") ||
        node.closest("header") ||
        node.closest("footer")
      ) {
        return false;
      }
      const text = node.textContent?.trim() || "";
      if (text.length < 10) return false;
      return /[a-zA-Z]{3,}/.test(text);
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

      let translations = null;
      const res = await sendMsg({
        type: "TRANSLATE_BATCH",
        texts: batchTexts,
        from: "en",
        to: "zh-CN",
      });

      if (res && res.ok && Array.isArray(res.translations) && res.translations.some((t) => t)) {
        translations = res.translations;
      }

      if (!translations || translations.length === 0) {
        translations = await Promise.all(batchTexts.map((t) => fetchDirectGtxTranslate(t, "en", "zh-CN")));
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

  function setupLookupListeners() {
    function processSelection(e) {
      if (!STATE.settings.articleEnabled || !STATE.settings.articleDblClickLookup) return;
      const selection = window.getSelection();
      const rawText = selection ? selection.toString().trim() : "";
      if (!rawText || rawText.length > 100) return;

      const cleanWord = typeof slCleanWord === "function" ? slCleanWord(rawText) : rawText.toLowerCase().replace(/[^a-z'-]/g, "");
      if (!cleanWord || cleanWord.length < 2 || cleanWord.length > 50) return;

      const clientX = e.clientX || (e.changedTouches && e.changedTouches[0] ? e.changedTouches[0].clientX : 200);
      const clientY = e.clientY || (e.changedTouches && e.changedTouches[0] ? e.changedTouches[0].clientY : 200);

      handleWordLookup(rawText, clientX, clientY);
    }

    // Double-click lookup
    document.addEventListener("dblclick", (e) => {
      processSelection(e);
    });

    // Mouseup selection release lookup
    document.addEventListener("mouseup", (e) => {
      setTimeout(() => {
        if (STATE.activeDictModal && STATE.activeDictModal.contains(e.target)) return;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && sel.toString().trim().length >= 2) {
          processSelection(e);
        }
      }, 20);
    });

    // Click hard word elements
    document.addEventListener("click", (e) => {
      const hardWordEl = e.target ? e.target.closest(".sl-hard-word") : null;
      if (hardWordEl) {
        e.stopPropagation();
        const word = hardWordEl.dataset.word || hardWordEl.textContent;
        handleWordLookup(word, e.clientX, e.clientY, hardWordEl);
      }
    });

    // Close dict modal when clicking outside modal
    document.addEventListener("mousedown", (e) => {
      if (STATE.activeDictModal && !STATE.activeDictModal.contains(e.target)) {
        closeDictModal();
      }
    });
  }

  function closeDictModal() {
    if (STATE.activeDictModal) {
      STATE.activeDictModal.remove();
      STATE.activeDictModal = null;
    }
  }

  // Extract sentence context around selection/word
  function getSurroundingContext(targetWord, clickedEl = null) {
    let text = "";
    if (clickedEl) {
      const parentBlock = clickedEl.closest("p, div, li, blockquote, article, section");
      if (parentBlock) {
        text = parentBlock.textContent || "";
      }
    }
    if (!text) {
      const selection = window.getSelection();
      if (selection && selection.anchorNode) {
        const parent = selection.anchorNode.parentElement;
        text = parent ? parent.textContent : "";
      }
    }
    if (!text) {
      text = document.body.innerText || "";
    }
    const sentences = text.split(/(?<=[.!?])\s+/);
    const match = sentences.find((s) => s.toLowerCase().includes(targetWord.toLowerCase()));
    return (match || targetWord).trim().slice(0, 300);
  }

  async function handleWordLookup(rawWord, clientX, clientY, clickedEl = null) {
    const cleanWord = typeof slCleanWord === "function" ? slCleanWord(rawWord) : rawWord.toLowerCase();
    if (!cleanWord || cleanWord.length < 2) return;

    closeDictModal();

    const contextText = getSurroundingContext(cleanWord, clickedEl);

    // Create Tooltip Modal with max z-index and viewport coordinate safety
    const modal = document.createElement("div");
    modal.id = "sublearn-dict-modal";

    const posX = Math.min(Math.max(10, clientX + 10), window.innerWidth - 360);
    const posY = Math.min(Math.max(10, clientY + 15), window.innerHeight - 340);

    modal.style.position = "fixed";
    modal.style.zIndex = "2147483647";
    modal.style.left = `${posX}px`;
    modal.style.top = `${posY}px`;

    modal.innerHTML = `
      <div class="sl-dict-header">
        <div class="sl-dict-title">
          <span class="sl-dict-word" id="sl-dict-word">${slEscapeHtml(rawWord)}</span>
          <span class="sl-dict-phonetic" id="sl-dict-phonetic">查询中...</span>
        </div>
        <button class="sl-dict-audio-btn" id="sl-dict-audio" title="朗读发音">🔊</button>
      </div>
      <div class="sl-dict-zh" id="sl-dict-zh" style="color: #a6ccf5;"><font color="#a6ccf5">正在获取释义...</font></div>
      <div class="sl-dict-meanings" id="sl-dict-meanings"><div class="sl-meaning-item">查询中...</div></div>
      <div class="sl-dict-footer">
        <button class="sl-add-vocab-btn" id="sl-btn-add-vocab">➕ 加入生词本</button>
      </div>
    `;

    document.body.appendChild(modal);
    STATE.activeDictModal = modal;

    // Audio TTS handler (Web Speech + Youdao Audio fallback)
    const audioBtn = modal.querySelector("#sl-dict-audio");
    audioBtn.addEventListener("click", () => {
      try {
        const audio = new Audio(`https://dict.youdao.com/dictvoice?type=2&audio=${encodeURIComponent(cleanWord)}`);
        audio.play().catch(() => {
          if ("speechSynthesis" in window) {
            const synth = window.speechSynthesis;
            synth.cancel();
            const utter = new SpeechSynthesisUtterance(rawWord);
            utter.lang = "en-US";
            synth.speak(utter);
          }
        });
      } catch (_) {
        if ("speechSynthesis" in window) {
          const synth = window.speechSynthesis;
          synth.cancel();
          const utter = new SpeechSynthesisUtterance(rawWord);
          utter.lang = "en-US";
          synth.speak(utter);
        }
      }
    });

    try {
      const res = await sendMsg({
        type: "LOOKUP_WORD",
        word: cleanWord,
        context: contextText,
      });
      if (!modal.isConnected) return;

      let entry = res?.entry;
      let zhText = entry?.zh || "";

      if (!zhText || !/[\u4e00-\u9fff]/.test(zhText)) {
        const transRes = await sendMsg({
          type: "TRANSLATE_ONE",
          text: cleanWord,
          from: "en",
          to: "zh-CN",
        });
        if (transRes && transRes.ok && transRes.text && /[\u4e00-\u9fff]/.test(transRes.text)) {
          zhText = transRes.text;
        }
      }

      // Ultimate failsafe: direct client-side fetch from Google Translate GTX if background messaging returned no Chinese
      if (!zhText || !/[\u4e00-\u9fff]/.test(zhText)) {
        const directZh = await fetchDirectGtxTranslate(cleanWord, "en", "zh-CN");
        if (directZh && /[\u4e00-\u9fff]/.test(directZh)) {
          zhText = directZh;
        }
      }

      const displayZh = (zhText && /[\u4e00-\u9fff]/.test(zhText)) ? zhText : "";

      modal.querySelector("#sl-dict-word").textContent = entry?.word || rawWord;
      modal.querySelector("#sl-dict-phonetic").textContent = entry?.phonetic ? `/${entry.phonetic}/` : "";

      const zhBox = modal.querySelector("#sl-dict-zh");
      if (displayZh) {
        zhBox.innerHTML = `<font color="#a6ccf5">中文释义：${slEscapeHtml(displayZh)}</font>`;
        zhBox.style.display = "block";
      } else {
        zhBox.innerHTML = `<font color="#a6ccf5">暂无中文释义</font>`;
        zhBox.style.display = "block";
      }

      const meaningsBox = modal.querySelector("#sl-dict-meanings");
      if (entry?.meanings && entry.meanings.length) {
        meaningsBox.innerHTML = entry.meanings
          .map(
            (m) => `
            <div class="sl-meaning-item">
              ${m.partOfSpeech ? `<span class="sl-pos-tag">${slEscapeHtml(m.partOfSpeech)}.</span>` : ""}
              ${(m.definitions || [])
                .map(
                  (d) => `<div>${slEscapeHtml(d.definition)}</div>${
                    d.example ? `<div class="sl-dict-example">e.g. ${slEscapeHtml(d.example)}</div>` : ""
                  }`
                )
                .join("")}
            </div>
          `
          )
          .join("");
      } else if (displayZh) {
        meaningsBox.innerHTML = `
          <div class="sl-meaning-item">
            <div><font color="#a6ccf5">【释义】 ${slEscapeHtml(displayZh)}</font></div>
            ${contextText ? `<div class="sl-dict-example">原句: ${slEscapeHtml(contextText.slice(0, 120))}...</div>` : ""}
          </div>
        `;
      } else {
        meaningsBox.innerHTML = `<div class="sl-meaning-item"><div>暂无更多详细释义</div></div>`;
      }

      // Handle "Add to Vocab"
      const addBtn = modal.querySelector("#sl-btn-add-vocab");
      const cleanWordLower = (entry?.word || cleanWord).toLowerCase();
      if (STATE.savedSet && STATE.savedSet.has(cleanWordLower)) {
        addBtn.textContent = "✓ 已在生词本中";
        addBtn.style.background = "#10b981";
      }

      addBtn.addEventListener("click", async () => {
        if (STATE.savedSet && STATE.savedSet.has(cleanWordLower)) return;
        addBtn.disabled = true;
        addBtn.textContent = "保存中...";
        const addRes = await sendMsg({
          type: "ADD_VOCAB",
          word: entry?.word || cleanWord,
          meaning: displayZh || (entry?.meanings?.[0]?.definitions?.[0]?.definition || ""),
          phonetic: entry?.phonetic || "",
          context: contextText,
          url: location.href,
          pageTitle: document.title || "网页文章",
          sourceType: "web",
        });

        if (addRes && addRes.ok) {
          STATE.savedSet.add(cleanWordLower);
          addBtn.textContent = addRes.duplicated ? "✓ 已在生词本中" : "✓ 已添加";
          addBtn.style.background = "#10b981";
          updateSavedHighlightsInDOM();
        } else {
          addBtn.textContent = "添加失败";
          addBtn.disabled = false;
        }
      });
    } catch (err) {
      console.warn("[SubLearn] handleWordLookup error", err);
      if (!modal.isConnected) return;
      modal.querySelector("#sl-dict-phonetic").textContent = "";
      modal.querySelector("#sl-dict-zh").innerHTML = `<font color="#a6ccf5">暂无中文释义</font>`;
      modal.querySelector("#sl-dict-meanings").innerHTML = `<div class="sl-meaning-item"><div>无法获取详细词义</div></div>`;
    }
  }

  // --- Safe DOM TextNode Hard Word Highlighting ---

  function highlightHardWordsInArticle() {
    if (!STATE.easySet || STATE.easySet.size === 0) return;

    const rootSelectors = "article, main, .article, .post-content, .entry-content, .content, body";
    const roots = document.querySelectorAll(rootSelectors);

    roots.forEach((root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: function (node) {
          if (!node || !node.nodeValue) return NodeFilter.FILTER_REJECT;
          const text = node.nodeValue.trim();
          if (text.length < 3 || !/[a-zA-Z]{3,}/.test(text)) return NodeFilter.FILTER_SKIP;

          const parent = node.parentElement;
          if (!parent) return NodeFilter.FILTER_REJECT;

          const tag = parent.tagName.toLowerCase();
          if (
            tag === "script" ||
            tag === "style" ||
            tag === "textarea" ||
            tag === "input" ||
            tag === "code" ||
            tag === "pre" ||
            parent.isContentEditable ||
            parent.closest("#sublearn-float-widget") ||
            parent.closest("#sublearn-dict-modal") ||
            parent.closest("#sublearn-reader-overlay") ||
            parent.classList.contains("sl-hard-word") ||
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

      nodesToProcess.forEach((textNode) => {
        const text = textNode.nodeValue;
        if (!text) return;

        const parts = text.split(/(\b[a-zA-Z'-]+\b)/);
        let changed = false;
        const frag = document.createDocumentFragment();

        parts.forEach((part) => {
          if (/^[a-zA-Z'-]+$/.test(part) && part.length >= 3) {
            if (typeof slIsHardWord === "function" && slIsHardWord(part, STATE.easySet, text)) {
              changed = true;
              const lower = part.toLowerCase();
              const isSaved = STATE.savedSet && STATE.savedSet.has(lower);
              const span = document.createElement("span");
              span.className = isSaved ? "sl-hard-word sl-saved" : "sl-hard-word";
              span.dataset.word = part;
              span.textContent = part;
              frag.appendChild(span);
              return;
            }
          }
          frag.appendChild(document.createTextNode(part));
        });

        if (changed && textNode.parentNode) {
          textNode.parentNode.replaceChild(frag, textNode);
        }
      });
    });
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
    `;

    document.body.appendChild(overlay);
    STATE.readerOverlay = overlay;

    document.body.style.overflow = "hidden";

    const closeBtn = overlay.querySelector("#sl-reader-close");
    const closeReader = () => {
      overlay.remove();
      STATE.readerOverlay = null;
      document.body.style.overflow = "";
    };
    closeBtn.addEventListener("click", closeReader);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && STATE.readerOverlay) closeReader();
    });

    const readerBody = overlay.querySelector("#sl-reader-body");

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
          <button class="sl-reader-mini-btn sl-btn-para-tts">🔊 朗读</button>
        </div>
        <div class="sl-reader-translation" style="display:none;"><font color="#a6ccf5"></font></div>
      `;

      // Word Click Lookup within Reader
      cardEl.querySelectorAll(".sl-reader-word").forEach((wEl) => {
        wEl.addEventListener("click", (e) => {
          e.stopPropagation();
          const word = wEl.dataset.word;
          handleWordLookup(word, e.clientX, e.clientY);
        });
      });

      // Chunk TTS Audio
      cardEl.querySelector(".sl-btn-para-tts").addEventListener("click", () => {
        try {
          const audio = new Audio(`https://dict.youdao.com/dictvoice?type=2&audio=${encodeURIComponent(chunkText.slice(0, 200))}`);
          audio.play().catch(() => {
            if ("speechSynthesis" in window) {
              window.speechSynthesis.cancel();
              const utter = new SpeechSynthesisUtterance(chunkText);
              utter.lang = "en-US";
              window.speechSynthesis.speak(utter);
            }
          });
        } catch (_) {
          if ("speechSynthesis" in window) {
            window.speechSynthesis.cancel();
            const utter = new SpeechSynthesisUtterance(chunkText);
            utter.lang = "en-US";
            window.speechSynthesis.speak(utter);
          }
        }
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
        const res = await sendMsg({
          type: "TRANSLATE_ONE",
          text: chunkText,
          from: "en",
          to: "zh-CN",
        });
        if (res && res.ok && res.text) {
          transText = res.text;
        }
        if (!transText || !/[\u4e00-\u9fff]/.test(transText)) {
          transText = await fetchDirectGtxTranslate(chunkText, "en", "zh-CN");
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

    // Translate All Action
    overlay.querySelector("#sl-reader-translate-all").addEventListener("click", async () => {
      const translateBtn = overlay.querySelector("#sl-reader-translate-all");
      translateBtn.textContent = "正在全文翻译...";
      translateBtn.disabled = true;

      const pElements = readerBody.querySelectorAll(".sl-reader-paragraph");
      const texts = sentenceChunks;

      let translations = null;
      const batchRes = await sendMsg({
        type: "TRANSLATE_BATCH",
        texts: texts,
        from: "en",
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
  }

  // Execute initialization
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
