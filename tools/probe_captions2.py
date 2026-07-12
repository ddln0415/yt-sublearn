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

# Try different innertube clients that may not need poToken for captions
clients = [
    {
        "clientName": "ANDROID",
        "clientVersion": "20.10.38",
        "androidSdkVersion": 30,
        "hl": "en",
        "gl": "US",
    },
    {
        "clientName": "IOS",
        "clientVersion": "20.10.4",
        "deviceMake": "Apple",
        "deviceModel": "iPhone16,2",
        "hl": "en",
        "gl": "US",
    },
    {
        "clientName": "TVHTML5_SIMPLY_EMBEDDED_PLAYER",
        "clientVersion": "2.0",
        "hl": "en",
        "gl": "US",
    },
    {
        "clientName": "MWEB",
        "clientVersion": "2.20240101.00.00",
        "hl": "en",
        "gl": "US",
    },
]

key = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8"

for client in clients:
    payload = json.dumps(
        {"context": {"client": client}, "videoId": vid}
    ).encode()
    req = urllib.request.Request(
        f"https://www.youtube.com/youtubei/v1/player?key={key}&prettyPrint=false",
        data=payload,
        headers={**ua, "Content-Type": "application/json", "X-YouTube-Client-Name": "3"},
        method="POST",
    )
    try:
        data = json.loads(urllib.request.urlopen(req, timeout=20).read())
        tracks = (
            data.get("captions", {})
            .get("playerCaptionsTracklistRenderer", {})
            .get("captionTracks", [])
        )
        print(client["clientName"], "tracks", len(tracks), "status", data.get("playabilityStatus", {}).get("status"))
        if tracks:
            b = tracks[0]["baseUrl"]
            print("  base has exp=", "exp=xpe" in b, "pot=", "pot=" in b)
            print("  base", b[:140])
            for suffix in ["", "&fmt=json3"]:
                url = b + suffix
                r = urllib.request.Request(url, headers=ua)
                with urllib.request.urlopen(r, timeout=15) as resp:
                    body = resp.read()
                    print("   ", repr(suffix), "len", len(body))
                    if body:
                        print("    sample", body[:120])
    except Exception as e:
        print(client["clientName"], "ERR", e)
