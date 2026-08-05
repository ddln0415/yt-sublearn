/**
 * SubLearn — pure caption parsing / cue processing
 * Depends on shared.js (slDecodeHtml). Attaches API to global SLCaptions.
 */
/* global slDecodeHtml */
var SLCaptions = (function () {
  "use strict";

  var COMMON_PHRASES = new Set([
    "look at",
    "look for",
    "look up",
    "look after",
    "look forward to",
    "get up",
    "get out",
    "get in",
    "get off",
    "get on",
    "get away",
    "get over",
    "go on",
    "go out",
    "go in",
    "go off",
    "go through",
    "go back",
    "go away",
    "take off",
    "take out",
    "take over",
    "take in",
    "take care of",
    "put on",
    "put off",
    "put out",
    "put up",
    "put down",
    "give up",
    "give in",
    "give away",
    "give back",
    "turn on",
    "turn off",
    "turn up",
    "turn down",
    "turn out",
    "turn around",
    "run out",
    "run away",
    "run into",
    "run over",
    "come on",
    "come out",
    "come in",
    "come back",
    "come up",
    "come across",
    "find out",
    "figure out",
    "point out",
    "carry out",
    "work out",
    "set up",
    "set out",
    "set off",
    "make up",
    "make out",
    "make sure",
    "of course",
    "by the way",
    "at all",
    "at least",
    "at most",
    "at first",
    "at last",
    "in front of",
    "so that",
    "such as",
    "according to",
    "due to",
    "because of",
    "instead of",
    "as well as",
    "as long as",
    "as soon as",
    "up to",
    "so far",
  ]);

  function cleanCueText(text) {
    return slDecodeHtml(text || "")
      .replace(/\n/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function parseXmlCaptions(xmlText) {
    var parser = new DOMParser();
    var doc = parser.parseFromString(xmlText, "text/xml");
    var cues = [];

    var nodes = doc.querySelectorAll("text");
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      var start = parseFloat(n.getAttribute("start") || "0");
      var dur = parseFloat(n.getAttribute("dur") || "0");
      var text = cleanCueText(n.textContent || "");
      if (text) cues.push({ start: start, end: start + (dur || 2.5), text: text });
    }
    if (cues.length) return cues;

    nodes = doc.querySelectorAll("body > p, timedtext p, p");
    for (var j = 0; j < nodes.length; j++) {
      var p = nodes[j];
      var tAttr = p.getAttribute("t");
      var dAttr = p.getAttribute("d");
      if (tAttr == null) continue;
      var startMs = parseFloat(tAttr);
      var durMs = parseFloat(dAttr || "2500");
      var st = startMs;
      var du = durMs;
      if (startMs > 50 || Number.isInteger(startMs)) {
        st = startMs / 1000;
        du = (durMs || 2500) / 1000;
      }
      var pText = cleanCueText(p.textContent || "");
      if (pText) cues.push({ start: st, end: st + (du || 2.5), text: pText });
    }
    return cues;
  }

  function parseJson3Captions(jsonText) {
    try {
      var data = JSON.parse(jsonText);
      var events = data.events || [];
      var cues = [];
      var pending = null;

      for (var i = 0; i < events.length; i++) {
        var ev = events[i];
        if (!ev.segs) continue;
        var piece = ev.segs
          .map(function (s) {
            return s.utf8 || "";
          })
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
        var start = (ev.tStartMs || 0) / 1000;
        var dur = (ev.dDurationMs || 2500) / 1000;
        pending = {
          start: start,
          end: start + dur,
          text: cleanCueText(piece),
          segs: ev.segs,
        };
      }
      if (pending && pending.text) cues.push(pending);
      return cues.filter(function (c) {
        return c.text;
      });
    } catch (_) {
      return [];
    }
  }

  function parseVttCaptions(vtt) {
    var cues = [];
    var blocks = vtt.replace(/\r/g, "").split(/\n\n+/);
    for (var b = 0; b < blocks.length; b++) {
      var lines = blocks[b].split("\n").filter(Boolean);
      if (!lines.length) continue;
      var timeLine = null;
      for (var li = 0; li < lines.length; li++) {
        if (lines[li].indexOf("-->") !== -1) {
          timeLine = lines[li];
          break;
        }
      }
      if (!timeLine) continue;
      var m = timeLine.match(
        /(\d{1,2}:)?(\d{1,2}):(\d{2}\.\d{3})\s*-->\s*(\d{1,2}:)?(\d{1,2}):(\d{2}\.\d{3})/
      );
      if (!m) continue;
      function toSec(h, min, sec) {
        return (h ? parseInt(h, 10) * 3600 : 0) + parseInt(min, 10) * 60 + parseFloat(sec);
      }
      var start = toSec(m[1], m[2], m[3]);
      var end = toSec(m[4], m[5], m[6]);
      var tIdx = lines.indexOf(timeLine);
      var text = cleanCueText(
        lines
          .slice(tIdx + 1)
          .join(" ")
          .replace(/<[^>]+>/g, "")
      );
      if (text) cues.push({ start: start, end: end, text: text });
    }
    return cues;
  }

  function parseCaptionPayload(text) {
    if (!text) return [];
    var trimmed = text.trim();
    if (trimmed.charAt(0) === "{") return parseJson3Captions(trimmed);
    if (trimmed.indexOf("WEBVTT") === 0 || trimmed.indexOf("-->") !== -1) {
      var vtt = parseVttCaptions(trimmed);
      if (vtt.length) return vtt;
    }
    if (
      trimmed.charAt(0) === "<" ||
      trimmed.indexOf("<text") !== -1 ||
      trimmed.indexOf("<p ") !== -1 ||
      trimmed.indexOf("timedtext") !== -1
    ) {
      return parseXmlCaptions(trimmed);
    }
    try {
      return parseJson3Captions(trimmed);
    } catch (_) {
      return [];
    }
  }

  function mergeShortCues(cues, maxGap, maxLen) {
    maxGap = maxGap == null ? 0.4 : maxGap;
    maxLen = maxLen == null ? 100 : maxLen;
    if (!cues.length) return [];
    var out = [];
    var cur = Object.assign({}, cues[0]);
    for (var i = 1; i < cues.length; i++) {
      var n = cues[i];
      var gap = n.start - cur.end;
      if (gap <= maxGap && (cur.text + " " + n.text).length <= maxLen) {
        cur.text = (cur.text + " " + n.text).replace(/\s+/g, " ").trim();
        cur.end = Math.max(cur.end, n.end);
        if (cur.segs && n.segs) {
          var offsetMs = (n.start - cur.start) * 1000;
          var adjustedSegs = n.segs.map(function (s) {
            return Object.assign({}, s, {
              tOffsetMs:
                s.tOffsetMs !== undefined ? s.tOffsetMs + offsetMs : offsetMs,
            });
          });
          cur.segs = cur.segs.concat(adjustedSegs);
        }
      } else {
        out.push(cur);
        cur = Object.assign({}, n);
      }
    }
    out.push(cur);
    return out;
  }

  function findPhrasesAndLiaisons(words) {
    var n = words.length;
    var groups = [];
    var groupedIndices = new Set();

    // 1) 优化短语匹配：从 O(n^2 ~ n^3) 优化为线性 O(n) 的 Set 查找
    // 先找出句子中所有可能的 2 词和 3 词组合，直接用 Set 查找
    for (var len = 3; len >= 2; len--) {
      for (var i = 0; i <= n - len; i++) {
        var alreadyGrouped = false;
        for (var k = 0; k < len; k++) {
          if (groupedIndices.has(i + k)) {
            alreadyGrouped = true;
            break;
          }
        }
        if (alreadyGrouped) continue;

        // 避免重复多次 lowercase 转换，words 传入时已经是 lowercase 了
        var phraseStr = words.slice(i, i + len).join(" ");
        if (COMMON_PHRASES.has(phraseStr)) {
          var indices = [];
          for (var k2 = 0; k2 < len; k2++) {
            indices.push(i + k2);
            groupedIndices.add(i + k2);
          }
          groups.push({ type: "phrase", indices: indices });
        }
      }
    }

    function isVowel(ch) {
      return "aeiou".indexOf(ch.toLowerCase()) !== -1;
    }
    function isConsonant(ch) {
      return /^[b-df-hj-np-tv-z]$/i.test(ch);
    }
    function endsWithConsonantSound(w) {
      if (!w) return false;
      var last = w[w.length - 1].toLowerCase();
      if (isConsonant(last)) return true;
      if (last === "e" && w.length >= 2) {
        var prev = w[w.length - 2].toLowerCase();
        if (isConsonant(prev) && prev !== "e") return true;
      }
      return false;
    }
    function startsWithVowelSound(w) {
      return !!w && isVowel(w[0]);
    }

    for (var i2 = 0; i2 < n - 1; i2++) {
      if (groupedIndices.has(i2) || groupedIndices.has(i2 + 1)) continue;
      if (endsWithConsonantSound(words[i2]) && startsWithVowelSound(words[i2 + 1])) {
        groups.push({ type: "liaison", indices: [i2, i2 + 1] });
        groupedIndices.add(i2);
        groupedIndices.add(i2 + 1);
        i2++;
      }
    }

    for (var i3 = 0; i3 < n; i3++) {
      if (!groupedIndices.has(i3)) {
        groups.push({ type: "single", indices: [i3] });
      }
    }

    groups.sort(function (a, b) {
      return a.indices[0] - b.indices[0];
    });
    return groups;
  }

  function assignWordTimings(cue, segs) {
    var wordRegex = /[a-zA-Z]+(?:[''][a-zA-Z]+)?/g;
    var matches = cue.text.match(wordRegex) || [];
    if (!matches.length) {
      cue.words = [];
      cue.wordGroups = [];
      return;
    }

    var dur = cue.end - cue.start;
    var timings = [];

    if (segs && segs.length) {
      for (var si = 0; si < segs.length; si++) {
        var seg = segs[si];
        var segText = seg.utf8 || "";
        var segWords = segText.match(wordRegex) || [];
        var tOffset =
          seg.tOffsetMs !== undefined ? seg.tOffsetMs / 1000 : null;
        for (var wi = 0; wi < segWords.length; wi++) {
          timings.push({
            word: segWords[wi].toLowerCase(),
            start: tOffset !== null ? cue.start + tOffset : null,
          });
        }
      }
    }

    cue.words = matches.map(function (m, idx) {
      var start = null;
      if (timings[idx] && timings[idx].start !== null) {
        start = timings[idx].start;
      }
      return { text: m, start: start, end: null };
    });

    var hasSegmentTimings = cue.words.some(function (w) {
      return w.start !== null && w.start > cue.start;
    });

    if (hasSegmentTimings) {
      var lastStart = cue.start;
      for (var i = 0; i < cue.words.length; i++) {
        if (cue.words[i].start === null) {
          var nextStart = cue.end;
          for (var j = i + 1; j < cue.words.length; j++) {
            if (cue.words[j].start !== null) {
              nextStart = cue.words[j].start;
              break;
            }
          }
          cue.words[i].start = lastStart + (nextStart - lastStart) / 2;
        }
        lastStart = cue.words[i].start;
      }
      for (var i2 = 0; i2 < cue.words.length; i2++) {
        cue.words[i2].end =
          i2 + 1 < cue.words.length ? cue.words[i2 + 1].start : cue.end;
      }
    } else {
      var wordDur = dur / cue.words.length;
      for (var i3 = 0; i3 < cue.words.length; i3++) {
        cue.words[i3].start = cue.start + i3 * wordDur;
        cue.words[i3].end = cue.start + (i3 + 1) * wordDur;
      }
    }

    var wordListLower = matches.map(function (w) {
      return w.toLowerCase();
    });
    var groups = findPhrasesAndLiaisons(wordListLower);
    var wordGroups = new Array(matches.length);
    groups.forEach(function (g, gIdx) {
      g.indices.forEach(function (wIdx) {
        wordGroups[wIdx] = {
          groupIdx: gIdx,
          type: g.type,
          size: g.indices.length,
        };
      });
    });
    cue.wordGroups = wordGroups;
  }

  function extractJsonAssign(source, varName) {
    var marker = varName;
    var idx = source.indexOf(marker);
    while (idx !== -1) {
      var i = idx + marker.length;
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
      var json = sliceBalancedObject(source, i);
      if (!json) return null;
      try {
        return JSON.parse(json);
      } catch (_) {
        idx = source.indexOf(marker, idx + 1);
      }
    }
    return null;
  }

  function sliceBalancedObject(str, start) {
    var depth = 0;
    var inStr = false;
    var quote = "";
    var escape = false;
    for (var i = start; i < str.length; i++) {
      var ch = str[i];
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
    var tracks =
      (pr &&
        pr.captions &&
        pr.captions.playerCaptionsTracklistRenderer &&
        pr.captions.playerCaptionsTracklistRenderer.captionTracks) ||
      [];
    return tracks.map(function (t) {
      return {
        baseUrl: t.baseUrl,
        languageCode: t.languageCode || "",
        name:
          (t.name && t.name.simpleText) ||
          (t.name && t.name.runs && t.name.runs[0] && t.name.runs[0].text) ||
          t.languageCode ||
          "",
        kind: t.kind || "",
        vssId: t.vssId || "",
      };
    });
  }

  function getTracksFromDomScripts() {
    try {
      var scripts = document.querySelectorAll("script");
      for (var i = 0; i < scripts.length; i++) {
        var t = scripts[i].textContent || "";
        if (
          t.indexOf("captionTracks") === -1 &&
          t.indexOf("ytInitialPlayerResponse") === -1
        ) {
          continue;
        }
        if (t.indexOf("ytInitialPlayerResponse") !== -1) {
          var pr = extractJsonAssign(t, "ytInitialPlayerResponse");
          var tracks = tracksFromPlayerResponse(pr);
          if (tracks.length) return tracks;
        }
        var m = t.match(/"captionTracks"\s*:\s*(\[[\s\S]*?\])\s*,\s*"/);
        if (m) {
          try {
            var arr = JSON.parse(m[1].replace(/\\u0026/g, "&"));
            if (Array.isArray(arr) && arr.length) {
              return arr.map(function (x) {
                return {
                  baseUrl: (x.baseUrl || "").replace(/\\u0026/g, "&"),
                  languageCode: x.languageCode || "",
                  name:
                    (x.name && x.name.simpleText) || x.languageCode || "",
                  kind: x.kind || "",
                  vssId: x.vssId || "",
                };
              });
            }
          } catch (_) {}
        }
      }
    } catch (e) {
      console.warn("[SubLearn] DOM script parse failed", e);
    }
    return [];
  }

  function cueTextFingerprint(cues) {
    if (!cues.length) return "0";
    var chars = 0;
    for (var i = 0; i < cues.length; i++) {
      chars += (cues[i].text || "").length;
    }
    var head = cues
      .slice(0, 3)
      .map(function (c) {
        return c.text;
      })
      .join("|");
    var tail = cues
      .slice(-2)
      .map(function (c) {
        return c.text;
      })
      .join("|");
    return cues.length + ":" + chars + ":" + head + "::" + tail;
  }

  return {
    parseCaptionPayload: parseCaptionPayload,
    mergeShortCues: mergeShortCues,
    assignWordTimings: assignWordTimings,
    getTracksFromDomScripts: getTracksFromDomScripts,
    tracksFromPlayerResponse: tracksFromPlayerResponse,
    extractJsonAssign: extractJsonAssign,
    cueTextFingerprint: cueTextFingerprint,
    cleanCueText: cleanCueText,
  };
})();
