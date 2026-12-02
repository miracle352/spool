"""Screenshot the console. Usage: python3 test/shoot.py http://localhost:9001 <ak> <sk> <outdir> [width]"""
import sys
from playwright.sync_api import sync_playwright

url, ak, sk, out = sys.argv[1:5]
width = int(sys.argv[5]) if len(sys.argv) > 5 else 1360
with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])
    pg = b.new_page(viewport={"width": width, "height": 860})
    logs = []
    pg.on("console", lambda m: logs.append(f"{m.type}: {m.text}"))
    pg.on("response", lambda r: logs.append(f"{r.status} {r.request.method} {r.url[:140]}") if r.status >= 400 else None)
    pg.on("pageerror", lambda e: logs.append(f"pageerror: {e}"))
    pg.goto(url + "/console")
    pg.screenshot(path=f"{out}/1-signin.png")
    pg.fill("input[name=ak]", ak)
    pg.fill("input[name=sk]", sk)
    pg.click("button[type=submit]")
    pg.wait_for_timeout(1500)
    pg.screenshot(path=f"{out}/2-bucket.png")
    pg.click(".buckets >> text=team-backups")
    pg.wait_for_timeout(800)
    pg.click("td >> text=media/")
    pg.wait_for_timeout(800)
    pg.click("td >> text=launch-teaser.mp4")
    pg.wait_for_timeout(2500)
    pg.screenshot(path=f"{out}/3-detail.png")
    pg.click("text=Connect a tool")
    pg.wait_for_timeout(400)
    pg.screenshot(path=f"{out}/4-connect.png")
    print("\n".join(logs) or "no console messages")
    b.close()
