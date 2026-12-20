import os
import sys
import time
import traceback
from seleniumbase import SB

LINK = os.environ.get("SHORT_LINK", "").strip()
PROXY = os.environ.get("PROXY_SERVER", "").strip()

if not LINK:
    print("SHORT_LINK missing", flush=True)
    sys.exit(1)

print(f"sbase start host={LINK.split('/')[2] if '://' in LINK else '?'}", flush=True)

def visible(driver, selector):
    try:
        return driver.is_element_visible(selector)
    except Exception:
        return False

def close_popups(driver, current):
    try:
        for handle in list(driver.window_handles):
            if handle == current:
                continue
            driver.switch_to.window(handle)
            driver.close()
        driver.switch_to.window(current)
        return True
    except Exception:
        try:
            driver.switch_to.window(current)
        except Exception:
            pass
        return False

def click_button(driver, selector):
    try:
        if visible(driver, selector) and driver.is_element_enabled(selector):
            driver.js_click(selector)
            return True
    except Exception:
        pass
    return False

def wait_captcha_frame(driver, seconds=45):
    deadline = time.time() + seconds
    while time.time() < deadline:
        try:
            if driver.find_elements('css selector', '#captchaShortlink iframe'):
                return True
            if driver.find_elements('css selector', 'iframe[src*="challenges.cloudflare"]'):
                return True
        except Exception:
            pass
        time.sleep(1)
    return False

try:
    with SB(uc=True, xvfb=True, headless=False,
            proxy=PROXY or None,
            chromium_arg="--no-sandbox,--disable-dev-shm-usage,--disable-gpu") as sb:
        driver = sb.driver
        sb.uc_open_with_reconnect(LINK, 10)
        sb.sleep(5)

        for attempt in range(1, 6):
            url = driver.current_url or ""
            print(f"sbase attempt={attempt} url={url[:120]}", flush=True)
            if "/renew/" in url and "pella.app" in url:
                break

            current = driver.current_window_handle
            close_popups(driver, current)

            first = click_button(driver, 'button#submit-button[data-ref="first"]')
            if not first:
                first = click_button(driver, 'button.btn-captcha')
            if first:
                print(f"sbase first clicked={attempt}", flush=True)

            if not wait_captcha_frame(driver, 45):
                print(f"sbase captcha frame missing={attempt}", flush=True)
                sb.sleep(3)
                continue
            print(f"sbase captcha frame ready={attempt}", flush=True)

            try:
                sb.uc_gui_click_captcha()
                print(f"sbase captcha click={attempt}", flush=True)
            except Exception as exc:
                print(f"sbase captcha error={str(exc)[:160]}", flush=True)

            # Wait for Continue to become enabled after Turnstile succeeds.
            for _ in range(20):
                sb.sleep(2)
                if click_button(driver, 'button.btn-captcha'):
                    print(f"sbase continue clicked={attempt}", flush=True)
                    break

            sb.sleep(4)
            current = driver.current_window_handle
            close_popups(driver, current)

            url = driver.current_url or ""
            if "pella.app" not in url:
                print(f"sbase ad redirect={url[:100]} back", flush=True)
                try:
                    driver.back()
                except Exception:
                    pass
                sb.sleep(3)

        final = driver.current_url or ""
        print(f"sbase final url={final[:140]}", flush=True)
        if "/renew/" in final and "pella.app" in final:
            for _ in range(30):
                try:
                    if "claiming" not in driver.page_source.lower():
                        break
                except Exception:
                    pass
                sb.sleep(2)
            print(f"sbase renew_done url={final[:120]}", flush=True)
            sys.exit(0)
except Exception:
    traceback.print_exc()
    sys.exit(1)

print("sbase destination_not_found", flush=True)
sys.exit(2)
