"""Screenshots of the studio for review. Usage: python3 ui/studio/shot.py [route ...]
Reads the dev server URL from .studio-url (start it with: node test/studio-dev.mjs &).
Writes /workspace/work/studio-shots/<device>-<route>.png and prints console errors."""
import sys, os, pathlib
from playwright.sync_api import sync_playwright

root = pathlib.Path(__file__).resolve().parents[2]
url = pathlib.Path(os.environ.get("STUDIO_URL_FILE", root / ".studio-url")).read_text().strip()
routes = sys.argv[1:] or ["chat/lead_1", "swarm", "settings", "nav"]
out = pathlib.Path(os.environ.get("SHOTS_DIR", "/workspace/work/studio-shots")); out.mkdir(parents=True, exist_ok=True)
devices = {"phone": dict(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True),
           "desktop": dict(viewport={"width": 1440, "height": 900})}
with sync_playwright() as p:
    browser = p.chromium.launch()
    for name, opts in devices.items():
        page = browser.new_context(**opts).new_page()
        errors = []
        page.on("console", lambda m: m.type in ("error", "warning") and errors.append(f"{m.type}: {m.text}"))
        page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
        for route in routes:
            if route == "nav":
                page.goto(url + "#/chat/lead_1"); page.wait_for_timeout(1200)
                btn = page.query_selector("[data-action=menu], .menu-btn, [aria-label*=enu]")
                if btn and name == "phone": btn.click(); page.wait_for_timeout(500)
            else:
                page.goto(url + "#/" + route); page.wait_for_timeout(1500)
            file = out / f"{name}-{route.replace('/', '_')}.png"
            page.screenshot(path=str(file))
            print("shot", file)
        for e in errors: print(name, e)
    browser.close()
