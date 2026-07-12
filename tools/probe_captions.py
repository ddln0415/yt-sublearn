import json
import re
import urllib.request

vid = "jNQXAC9IVRw"
ua = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    )
}

req = urllib.request.Request(f"https://www.youtube.com/watch?v={vid}", headers=ua)
html = urllib.request.urlopen(req, timeout=20).read().decode("utf-8", "replace")
m = re.search(r'"INNERTUBE_API_KEY":"([^"]+)"', html)
print("key", m.group(1) if m else None)
print("has captionTracks", "captionTracks" in html)

# extract baseUrl from page
for pattern in [
    r'"baseUrl":"(https:[^"]+timedtext[^"]+)"',
    r'"baseUrl":"(https:\\/\\/www\.youtube\.com\\/api\\/timedtext[^"]+)"',
]:
    urls = re.findall(pattern, html)
    print("pattern matches", len(urls), pattern[:40])
    if urls:
        raw = urls[0]
        base = raw.encode("utf-8").decode("unicode_escape").replace("\\/", "/")
        base = base.replace("\\u0026", "&")
        print("base", base[:180])
        for suffix in ["", "&fmt=json3", "&fmt=srv3", "&fmt=vtt", "&fmt=ttml"]:
            url = base + suffix
            try:
                r = urllib.request.Request(url, headers=ua)
                with urllib.request.urlopen(r, timeout=15) as resp:
                    body = resp.read()
                    print("  suffix", repr(suffix), "len", len(body), body[:90])
            except Exception as e:
                print("  suffix", repr(suffix), "ERR", e)
        break

key = m.group(1) if m else "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8"
payload = json.dumps(
    {
        "context": {
            "client": {
                "clientName": "WEB",
                "clientVersion": "2.20240101.00.00",
                "hl": "en",
                "gl": "US",
            }
        },
        "videoId": vid,
    }
).encode()
req2 = urllib.request.Request(
    f"https://www.youtube.com/youtubei/v1/player?key={key}&prettyPrint=false",
    data=payload,
    headers={**ua, "Content-Type": "application/json"},
    method="POST",
)
try:
    data = json.loads(urllib.request.urlopen(req2, timeout=20).read())
    tracks = (
        data.get("captions", {})
        .get("playerCaptionsTracklistRenderer", {})
        .get("captionTracks", [])
    )
    print("innertube tracks", len(tracks))
    if tracks:
        b = tracks[0]["baseUrl"]
        print("it base", b[:160])
        for suffix in ["", "&fmt=json3"]:
            url = b + suffix
            r = urllib.request.Request(url, headers=ua)
            with urllib.request.urlopen(r, timeout=15) as resp:
                body = resp.read()
                print("  it", repr(suffix), "len", len(body), body[:100])
except Exception as e:
    print("innertube err", e)
