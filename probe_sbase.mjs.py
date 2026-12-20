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
        sb.sleep(8)
        print(f"sbase url={driver.current_url[:140]}", flush=True)
        print(f"sbase title={driver.title[:100]}", flush=True)
        for selector in [
            'button#submit-button',
            'button#submit-button[data-ref="first"]',
            'button#submit-button[data-ref="captcha"]',
            'button.btn-captcha',
            '#captchaShortlink iframe',
            'iframe[src*="challenges.cloudflare"]',
            'input[name="cf-turnstile-response"]',
        ]:
            try:
                els = driver.find_elements('css selector', selector)
                states = []
                for el in els[:4]:
                    try:
                        states.append({
                            'visible': el.is_displayed(),
                            'enabled': el.is_enabled(),
                            'text': (el.text or '')[:40],
                            'ref': el.get_attribute('data-ref'),
                            'id': el.get_attribute('id'),
                        })
                    except Exception:
                        pass
                print(f"sbase selector={selector} count={len(els)} states={states}", flush=True)
            except Exception as exc:
                print(f"sbase selector={selector} error={str(exc)[:100]}", flush=True)
        try:
            print(f"sbase body={(driver.find_element('tag name','body').text or '')[:500]}", flush=True)
        except Exception:
            pass
except Exception:
    traceback.print_exc()
    sys.exit(1)
