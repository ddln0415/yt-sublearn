"""
Generate compact easy_words.js from google-10000-english word list.

Usage (from repo root):
  python tools/generate_words.py
  python tools/generate_words.py --count 5000
  python tools/generate_words.py --from-existing   # recompress current file
"""
from __future__ import annotations

import argparse
import os
import re
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TARGET = os.path.join(ROOT, "src", "easy_words.js")
SOURCE_URL = (
    "https://raw.githubusercontent.com/first20hours/google-10000-english/"
    "master/google-10000-english-no-swears.txt"
)


def download_words() -> list[str]:
    print(f"Downloading from {SOURCE_URL}...")
    with urllib.request.urlopen(SOURCE_URL, timeout=30) as response:
        content = response.read().decode("utf-8")
    return [w.strip().lower() for w in content.splitlines() if w.strip()]


def words_from_existing() -> list[str]:
    if not os.path.exists(TARGET):
        raise SystemExit(f"Missing {TARGET}")
    text = open(TARGET, encoding="utf-8").read()
    # quoted form: "word",
    quoted = re.findall(r'"([a-z0-9\'-]+)"', text)
    if quoted:
        return quoted
    # compact form: "w1 w2 w3".split(" ")
    chunks = re.findall(r'"([^"]+)"\.split\(" "\)', text)
    words: list[str] = []
    for ch in chunks:
        words.extend(ch.split(" "))
    if not words:
        raise SystemExit("Could not parse existing easy_words.js")
    return words


def write_compact(words: list[str], chunk_size: int = 200) -> None:
    # Filter to simple tokens only
    clean = [w for w in words if re.fullmatch(r"[a-z0-9'-]+", w)]
    lines = [
        f"// Auto-generated: top {len(clean)} most common English words (compact)",
        "// Rebuild: python tools/generate_words.py",
        "var EASY_WORDS = new Set(",
        "  [].concat(",
    ]
    parts = []
    for i in range(0, len(clean), chunk_size):
        chunk = clean[i : i + chunk_size]
        parts.append(f'    "{" ".join(chunk)}".split(" ")')
    lines.append(",\n".join(parts))
    lines.append("  )")
    lines.append(");")
    lines.append("")

    os.makedirs(os.path.dirname(TARGET), exist_ok=True)
    with open(TARGET, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(lines))
    size = os.path.getsize(TARGET)
    print(f"Wrote {TARGET} ({len(clean)} words, {size} bytes)")


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate easy_words.js")
    parser.add_argument(
        "--count",
        type=int,
        default=7000,
        help="How many top words to keep (default 7000)",
    )
    parser.add_argument(
        "--from-existing",
        action="store_true",
        help="Recompress from current easy_words.js instead of downloading",
    )
    args = parser.parse_args()

    if args.from_existing:
        words = words_from_existing()
    else:
        try:
            words = download_words()
        except Exception as e:
            print(f"Download failed ({e}), falling back to --from-existing")
            words = words_from_existing()

    write_compact(words[: args.count])


if __name__ == "__main__":
    main()
