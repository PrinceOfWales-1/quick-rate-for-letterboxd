#!/usr/bin/env python3
"""Build Quick Rate for Letterboxd for each browser store.

    python3 build.py

Writes:
  dist/chrome-edge/                 unpacked, for "Load unpacked" in Chrome or Edge
  dist/firefox/                     unpacked, for about:debugging in Firefox
  dist/quick-rate-chrome-edge.zip   upload to Chrome Web Store and Edge Add-ons
  dist/quick-rate-firefox.zip       upload to addons.mozilla.org
"""
import json, shutil, zipfile
from pathlib import Path

ROOT = Path(__file__).parent
SRC, DIST = ROOT / "src", ROOT / "dist"

BASE = {
    "manifest_version": 3,
    "name": "Quick Rate for Letterboxd",
    "version": "0.3.0",
    "description": "Rate films on Letterboxd one at a time. Picks from your favourites, half stars, swipe to skip or add to watchlist.",
    "icons": {s: f"icons/icon-{s}.png" for s in ("16", "32", "48", "128")},
    "action": {
        "default_title": "Quick rate films",
        "default_icon": {s: f"icons/icon-{s}.png" for s in ("16", "32", "48")},
    },
    "permissions": ["storage"],
    "host_permissions": ["https://letterboxd.com/*"],
    "content_scripts": [{
        "matches": ["https://letterboxd.com/*"],
        "js": ["content.js"],
        "run_at": "document_idle",
    }],
}

TARGETS = {
    "chrome-edge": {
        "background": {"service_worker": "background.js"},
        "minimum_chrome_version": "110",
    },
    "firefox": {
        "background": {"scripts": ["background.js"]},
        "browser_specific_settings": {
            "gecko": {
                "id": "quick-rate-for-letterboxd@extension",
                "strict_min_version": "140.0",
                "data_collection_permissions": {"required": ["none"]},
            },
            "gecko_android": {"strict_min_version": "142.0"},
        },
    },
}


def build():
    if DIST.exists():
        shutil.rmtree(DIST)
    for name, extra in TARGETS.items():
        out = DIST / name
        shutil.copytree(SRC, out)
        (out / "manifest.json").write_text(json.dumps({**BASE, **extra}, indent=2) + "\n")
        zpath = DIST / f"quick-rate-{name}.zip"
        with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as z:
            for f in sorted(out.rglob("*")):
                if f.is_file():
                    z.write(f, f.relative_to(out).as_posix())
        print("built", zpath.relative_to(ROOT))


if __name__ == "__main__":
    build()
