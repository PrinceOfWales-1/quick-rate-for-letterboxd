"""End-to-end test: load the built Chrome extension, fake letterboxd.com, drive the deck.

    PLAYWRIGHT_BROWSERS_PATH=... python3 tests/test_deck.py dist/chrome-edge shots/
"""
import json, re, sys, tempfile, base64
from urllib.parse import parse_qs
from playwright.sync_api import sync_playwright

EXT, SHOTS = sys.argv[1], sys.argv[2]

F = {i: dict(uid=f"film:{i}", slug=f"film-{i}", name=f"Test Film {i}", year=1950 + i) for i in range(1, 120)}
# Favourites 101-103 (rated 4.5-5). 101 and 102 share director "dir-a".
FAVS = [101, 102, 103]
SIMILAR = {101: [101, 50, 51, 2], 102: [102, 50, 52], 103: [103, 53, 50]}
DIRECTOR = {101: "dir-a", 102: "dir-a", 103: "dir-b"}
DIRECTOR_FILMS = {"dir-a": [101, 102, 60, 61]}
POPULAR = {1: [1, 2, 3], 2: [4, 5, 6], 3: [7, 8, 9]}
WATCHED = ["film:2"]
RATED = ["film:3"]
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")
posts, gets = [], []
MODE = {"signed_in": True, "bare_meta": False}


def posters(ids):
    out = []
    for i in ids:
        f = F[i]
        ident = json.dumps({"lid": "x", "uid": f["uid"], "type": "film", "typeName": "film"}).replace('"', "&quot;")
        out.append(f'<li><div class="react-component" data-item-name="{f["name"]} ({f["year"]})" data-item-slug="{f["slug"]}" '
                   f'data-item-full-display-name="{f["name"]} ({f["year"]})" data-postered-identifier="{ident}"></div></li>')
    return "<ul>" + "".join(out) + "</ul>"


def handle(route):
    req, url = route.request, route.request.url
    html = lambda b: route.fulfill(status=200, content_type="text/html", body=b)
    j = lambda o: route.fulfill(status=200, content_type="application/json", body=json.dumps(o))
    if url.startswith("https://a.ltrbxd.com/"):
        return route.fulfill(status=200, content_type="image/png", body=PNG)
    gets.append(url)
    if m := re.search(r"/csi/films/films-browser-list/popular/page/(\d+)/", url):
        return html(posters(POPULAR.get(int(m.group(1)), [])))
    if "/owaindutfield/films/rated/4.5-5/" in url:
        return html(posters(FAVS))
    if m := re.search(r"/film/film-(\d+)/similar/", url):
        return html(posters(SIMILAR.get(int(m.group(1)), [])))
    if m := re.search(r"/director/([a-z-]+)/$", url):
        return html(posters(DIRECTOR_FILMS.get(m.group(1), [])))
    if "/ajax/letterboxd-metadata/" in url:
        if MODE["bare_meta"]:
            return j({"result": True, "csrf": "tok-meta"})  # no lists at all: must NOT mean signed out
        return j({"result": True, "csrf": "tok-meta", "watched": WATCHED, "ratings": [{"uid": u, "rating": 8} for u in RATED], "liked": [], "watchlisted": []})
    if m := re.search(r"/film/film-(\d+)/json/", url):
        i = int(m.group(1))
        return j({"result": True, "csrf": "tok-json", "id": i, "name": F[i]["name"], "releaseYear": F[i]["year"], "runTime": 101,
                  "directors": [{"name": DIRECTOR.get(i, "Someone")}]})
    if re.search(r"/film/film-\d+/poster/std/230/", url):
        return j({"url": "https://a.ltrbxd.com/p.png", "url2x": "https://a.ltrbxd.com/p2.png"})
    if m := re.search(r"/film/film-(\d+)/$", url):
        i = int(m.group(1))
        return html(f'<html><body><a href="/director/{DIRECTOR.get(i, "x")}/">Dir</a></body></html>')
    if req.method == "POST":
        if m := re.search(r"/s/(film:\d+)/(rate|watch)/", url):
            posts.append((m.group(2), m.group(1), parse_qs(req.post_data or "")))
            return j({"result": True, "csrf": "tok-after-post"})
        if m := re.search(r"/film/(film-\d+)/(add-to-watchlist|remove-from-watchlist)/", url):
            posts.append((m.group(2), m.group(1), parse_qs(req.post_data or "")))
            return j({"result": True, "csrf": "tok-after-post"})
    who = ('username: \"owaindutfield\"\n , loggedIn: true', 'logged-in') if MODE["signed_in"] else ('username: \"\"\n , loggedIn: false', 'logged-out')
    return html("<html><head><script>var x = 1, person = {\n " + who[0] + "\n , showAds: true };</script></head>"
                "<body class='" + who[1] + "'><header id='header'><nav class='main-nav'><ul class='navitems'><li class='navitem'><a>+ Log</a></li></ul></nav></header>"
                "<h1>Letterboxd (mock)</h1></body></html>")


def sh(page, js):
    return page.evaluate(f"(() => {{ const r = document.getElementById('quickrate-host').shadowRoot; return {js}; }})()")


def title(page):
    return sh(page, "r.querySelector('.title')?.textContent")


def wait_title(page, t):
    page.wait_for_function(f"document.getElementById('quickrate-host').shadowRoot.querySelector('.title')?.textContent === {json.dumps(t)}", timeout=8000)


def check(cond, msg):
    if not cond:
        raise AssertionError(msg)
    print("  ok:", msg)


with sync_playwright() as p:
    ctx = p.chromium.launch_persistent_context(tempfile.mkdtemp(), headless=True, channel="chromium",
        args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}"], viewport={"width": 900, "height": 860})
    ctx.route("https://letterboxd.com/**", handle)
    ctx.route("https://a.ltrbxd.com/**", handle)
    page = ctx.new_page()
    page.goto("https://letterboxd.com/films/popular/")
    page.wait_for_selector("header nav.main-nav ul.navitems #quickrate-nav", timeout=8000)
    check(page.inner_text("#quickrate-nav") == "★ RATE" or page.inner_text("#quickrate-nav").upper() == "★ RATE", "Rate button sits in Letterboxd's header")
    page.screenshot(path=f"{SHOTS}/0-header.png", clip={"x": 0, "y": 0, "width": 900, "height": 120})
    page.click("#quickrate-nav")
    page.wait_for_function("document.getElementById('quickrate-host')?.shadowRoot?.querySelector('.card img')", timeout=10000)
    page.wait_for_timeout(300)

    # For you: film 50 is similar to all three favourites -> first. Director films 60/61 (dir-a made 2 favs) next.
    print("  first title:", title(page)); print("  gets:", [g.split(".com")[1] for g in gets][:30])
    check(title(page) == "Test Film 50", "For you puts the film all three favourites point to first")
    page.screenshot(path=f"{SHOTS}/1-deck.png")

    # Rate: card stays, shows Saved + Next
    page.keyboard.press("4")
    page.wait_for_function("document.getElementById('quickrate-host').shadowRoot.querySelector('.saved').textContent.startsWith('Saved')")
    check(title(page) == "Test Film 50", "rating keeps the film on screen")
    check(sh(page, "!!r.querySelector('.btn.go')"), "Next button appears after saving")
    check(sh(page, "[...r.querySelectorAll('.row .btn')].filter(b => b.offsetParent).map(b => b.textContent)") == ["Next →"], "rated card shows only Next")
    page.wait_for_timeout(400)
    check(sh(page, "r.querySelector('.saved').textContent") == "Saved ★★★★ to Letterboxd", "Saved message shows the stars")
    page.screenshot(path=f"{SHOTS}/2-rated.png")
    # change mind: 3.5 stars via half star click
    sh(page, "r.querySelectorAll('.star')[3].querySelector('.h.l').click()")
    page.wait_for_function("document.getElementById('quickrate-host').shadowRoot.querySelector('.saved').textContent === 'Saved ★★★½ to Letterboxd'")
    check(True, "changing the rating re-saves")
    page.keyboard.press("Enter")
    page.wait_for_timeout(200)
    t2 = title(page)
    check(t2 in ("Test Film 60", "Test Film 61"), f"Enter moves on to a director pick ({t2})")

    # Watchlist with W
    page.keyboard.press("w")
    page.wait_for_timeout(300)
    t3 = title(page)
    # Enter on the focused "Not seen" button presses it
    before = title(page)
    sh(page, "[...r.querySelectorAll('.row .btn')].find(b => b.textContent.includes('Not seen')).focus()")
    page.keyboard.press("Enter"); page.wait_for_timeout(300)
    check(title(page) != before, f"Enter on a focused button presses it ({before})")
    t3 = title(page)
    # Skip with X
    page.keyboard.press("x")
    page.wait_for_timeout(300)
    check(title(page) not in (t3,), f"X moves on ({t3})")
    # Swipe right = watchlist, swipe left = skip
    def swipe(dx):
        b = page.evaluate("(() => { const c = document.getElementById('quickrate-host').shadowRoot.querySelector('.card').getBoundingClientRect(); return [c.x + c.width/2, c.y + c.height/2]; })()")
        page.mouse.move(*b); page.mouse.down(); page.mouse.move(b[0] + dx * 0.4, b[1], steps=4)
        if dx > 0:
            page.screenshot(path=f"{SHOTS}/3-swipe-right.png")
        page.mouse.move(b[0] + dx, b[1], steps=4); page.mouse.up(); page.wait_for_timeout(400)
    before = title(page); swipe(220); check(title(page) != before, f"swipe right moves on ({before})")
    before = title(page); swipe(-220); check(title(page) != before, f"swipe left moves on ({before})")

    # Eventually falls back to popular list, skipping watched (2) and rated (3)
    seen = []
    for _ in range(12):
        t = title(page)
        if not t:
            break
        seen.append(t)
        page.keyboard.press("x"); page.wait_for_timeout(250)
    print("  later cards:", seen)
    check("Test Film 1" in seen and "Test Film 2" not in seen and "Test Film 3" not in seen, "falls back to Popular and hides watched/rated films")
    check(all(f"Test Film {i}" not in seen for i in FAVS), "never shows your own favourites")

    stored = ctx.service_workers[0].evaluate("chrome.storage.local.get(['skips','recs'])")
    check(isinstance(stored["skips"], dict) and all(isinstance(v, (int, float)) for v in stored["skips"].values()), "skips are stored with dates (so they can come back)")
    check(stored["recs"]["user"] == "owaindutfield" and stored["recs"]["list"][0]["uid"] == "film:50", "recommendations are cached")

    # Expired skips come back: age every skip by 31 days, reopen
    ctx.service_workers[0].evaluate("chrome.storage.local.get('skips').then(s => { const o = {}; for (const k in s.skips) o[k] = s.skips[k] - 31*864e5; return chrome.storage.local.set({skips:o}); })")
    page.reload()
    page.evaluate("location.hash = ''")
    sw = ctx.service_workers[0]
    sw.evaluate("chrome.tabs.query({url:'https://letterboxd.com/*'}).then(t => chrome.tabs.sendMessage(t[0].id, {type:'quickrate-toggle'}))")
    page.wait_for_function("document.getElementById('quickrate-host')?.shadowRoot?.querySelector('.card')", timeout=8000)
    page.wait_for_timeout(300)
    back = []
    for _ in range(6):
        back.append(title(page)); page.keyboard.press("x"); page.wait_for_timeout(250)
    print("  after 31 days:", back)
    check("Test Film 53" in back and "Test Film 51" in back, "films skipped 31 days ago come back")

    page.set_viewport_size({"width": 375, "height": 760}); page.wait_for_timeout(200)
    page.screenshot(path=f"{SHOTS}/4-narrow.png")

    rates = [(u, q["rating"][0]) for a, u, q in posts if a == "rate"]
    print("  posts:", [(a, u, q.get("rating", q.get("watched", [""]))[0] if q else "") for a, u, q in posts])
    check(rates[:2] == [("film:50", "8"), ("film:50", "7")], "both ratings were sent for film 50")
    check(any(a == "add-to-watchlist" for a, _, _ in posts), "watchlist add was sent")
    check(all(q.get("__csrf") for _, _, q in posts), "every write carries the CSRF token")
    # A status reply with no lists is not "signed out"
    MODE["bare_meta"] = True
    ctx.service_workers[0].evaluate("chrome.storage.local.clear()")
    p2 = ctx.new_page(); p2.goto("https://letterboxd.com/films/popular/#quickrate")
    p2.wait_for_function("document.getElementById('quickrate-host')?.shadowRoot?.querySelector('.card')", timeout=8000)
    check(True, "missing watched/rated lists still shows films")
    p2.close()
    # A genuinely signed-out page asks you to sign in
    MODE["bare_meta"] = False; MODE["signed_in"] = False
    p3 = ctx.new_page(); p3.goto("https://letterboxd.com/films/popular/#quickrate")
    p3.wait_for_function("document.getElementById('quickrate-host')?.shadowRoot?.querySelector('.empty .title')?.textContent === 'Sign in to Letterboxd first'", timeout=8000)
    check(True, "signed-out page shows 'Sign in to Letterboxd first'")
    p3.screenshot(path=f"{SHOTS}/5-signed-out.png")
    ctx.close()
print("ALL CHECKS PASSED")
