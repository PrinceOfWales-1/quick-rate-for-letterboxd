# Quick Rate for Letterboxd

Free browser extension for Chrome, Edge and Firefox. It adds a **Rate** button to Letterboxd's header: press it and you get one film at a time that you haven't logged on Letterboxd yet, picked from your favourites. Give it stars and it saves to your Letterboxd profile. Haven't seen it? Swipe left to skip, or right to add it to your watchlist.

Website: https://princeofwales-1.github.io/quick-rate-for-letterboxd/

## What it does

- **Picked for you.** Reads the films you rated 4½★ or more (4★ or more if you have only a few), then scores what Letterboxd lists as *similar* to each, plus other films by directors behind two or more of your favourites. When those run out it moves on to Letterboxd's popular list. Suggestions are cached for 12 hours.
- **Saved as you go.** Ratings save to your own account through your normal Letterboxd sign-in in that browser. The film stays on screen with a **Next** button, so you can change the stars before moving on.
- **Nothing twice.** Films you've watched, rated or watchlisted never appear. Skipped films stay away for 30 days, then come back in case you've seen them since.

| To | Click / swipe | Key |
|---|---|---|
| Open | ★ Rate in Letterboxd's header, or the toolbar icon | |
| Rate | A star (left half = half star) | 1–5, Shift+number for a half (Shift+4 = 3½) |
| Next film | Next → | Enter or → |
| Not seen | ✕ Not seen, or swipe left | X or ← |
| Add to watchlist | + Watchlist, or swipe right | W |
| Close | ✕, or click outside | Esc |

## Try it now (no store needed)

Download the zips from the [latest release](https://github.com/PrinceOfWales-1/quick-rate-for-letterboxd/releases/latest), unzip, and sign in to letterboxd.com in the browser.

- **Chrome / Edge:** `chrome://extensions` (or `edge://extensions`) → turn on **Developer mode** → **Load unpacked** → pick the unzipped `quick-rate-chrome-edge` folder.
- **Firefox:** `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** → pick `manifest.json` in the unzipped `quick-rate-firefox` folder. (Temporary add-ons go away when Firefox restarts.)

## Developing

```
python3 build.py                      # builds dist/chrome-edge, dist/firefox and both zips
python3 tests/test_deck.py dist/chrome-edge shots   # end-to-end test against a mocked letterboxd.com (needs Playwright)
```

All code is in `src/`: `background.js` (toolbar button) and `content.js` (the header button and the deck, drawn in a Shadow DOM over letterboxd.com). One source tree; `build.py` writes a Manifest V3 manifest for Chromium (service worker) and one for Firefox (background script, add-on ID, data-collection declaration).

## Releasing

Bump `version` in `build.py` and push to `main`. Then publish a release whose tag matches the version (e.g. `v0.3.0`), either with `git tag v0.3.0 && git push --tags` or on github.com under **Releases → Draft a new release** (type the tag, **Create new tag**, **Publish**).

GitHub Actions builds, lints and tests, creates a GitHub Release with both zips, and submits to every store whose keys are saved as repository secrets (**Settings → Secrets and variables → Actions**):

| Store | Secrets |
|---|---|
| Chrome Web Store | `CHROME_EXTENSION_ID`, `CHROME_CLIENT_ID`, `CHROME_CLIENT_SECRET`, `CHROME_REFRESH_TOKEN` |
| Firefox Add-ons | `AMO_JWT_ISSUER`, `AMO_JWT_SECRET` |
| Edge Add-ons | `EDGE_PRODUCT_ID`, `EDGE_CLIENT_ID`, `EDGE_API_KEY` |

Stores without secrets are skipped. Each store needs its first version uploaded by hand in its dashboard; after that, tags do the rest.

## How it talks to Letterboxd

Letterboxd's official API is invite-only, so the extension uses the same requests the website's own buttons make, from inside a letterboxd.com tab:

| Purpose | Request |
|---|---|
| Popular films | `GET /csi/films/films-browser-list/popular/page/N/` |
| Your favourites | `GET /<you>/films/rated/4.5-5/` |
| Similar films | `GET /film/<slug>/similar/` |
| Director's films | `GET /director/<name>/` |
| Your status | `POST /ajax/letterboxd-metadata/` with `productions=film:<id>` |
| Film details / poster | `GET /film/<slug>/json/`, `/film/<slug>/poster/std/230/` |
| Rate (1–10 = half stars) | `POST /s/film:<id>/rate/` with `rating`, `__csrf` |
| Watchlist | `POST /film/<slug>/add-to-watchlist/` |

If Letterboxd changes these, the deck shows an error rather than guessing; the paths all live in `src/content.js`.

## Licence

MIT. An independent fan project, not made or endorsed by Letterboxd. See [PRIVACY.md](PRIVACY.md).
