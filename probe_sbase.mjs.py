import os
import sys
import traceback
from seleniumbase import SB

LINK = os.environ.get("SHORT_LINK", "").strip()
if not LINK:
    print("SHORT_LINK missing", flush=True)
    sys.exit(1)

try:
    with SB(uc=True, xvfb=True, headless=False,
            chromium_arg="--no-sandbox,--disable-dev-shm-usage,--disable-gpu") as sb:
        driver = sb.driver
        sb.uc_open_with_reconnect(LINK, 10)
        sb.sleep(10)
        html = driver.page_source or ''
        print(f"sbase url={driver.current_url[:140]}", flush=True)
        print(f"sbase html_len={len(html)}", flush=True)
        for needle in ['captchaShortlink', 'cf-turnstile', 'challenges.cloudflare', 'turnstile', 'submit-button']:
            pos = html.lower().find(needle.lower())
            print(f"sbase needle={needle} pos={pos}", flush=True)
            if pos >= 0:
                print(html[max(0, pos - 300):pos + 800].replace('\n', ' ')[:1100], flush=True)
        print('sbase iframes', flush=True)
        for el in driver.find_elements('tag name', 'iframe'):
            print({'src': el.get_attribute('src'), 'id': el.get_attribute('id'), 'display': el.is_displayed(), 'w': el.size.get('width'), 'h': el.size.get('height')}, flush=True)
except Exception:
    traceback.print_exc()
    sys.exit(1)
