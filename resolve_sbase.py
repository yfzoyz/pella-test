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

def enabled(driver, selector):
    try:
        el = driver.find_element('css selector', selector)
        return el.is_displayed() and el.is_enabled()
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
    except Exception:
        try:
            driver.switch_to.window(current)
        except Exception:
            pass

def wait_enabled(driver, selector, seconds=30):
    deadline = time.time() + seconds
    while time.time() < deadline:
        if enabled(driver, selector):
            return True
        time.sleep(1)
    return False

def prepare_turnstile(driver):
    script = """
    (() => {
      const box = document.querySelector('#captchaShortlink');
      const input = document.querySelector('input[name="cf-turnstile-response"]');
      const ts = window.turnstile;
      if (!box || !ts) return {ok:false, hasBox:!!box, hasTs:!!ts};
      if (ts.getResponse && ts.getResponse()) return {ok:true, source:'existing'};
      try {
        if (ts.execute) {
          const r = ts.execute(box, {action:'managed'});
          if (r && r.then) r.catch(()=>{});
          return {ok:true, source:'execute'};
        }
        if (ts.render && !box.querySelector('iframe')) {
          ts.render(box, {sitekey: box.dataset.sitekey || '0x4AAAAAABpMIvjgfpDTfgEj'});
          return {ok:true, source:'render'};
        }
      } catch (e) {
        return {ok:false, error:String(e).slice(0,160)};
      }
      return {ok:false};
    })()
    """
    return driver.execute_script(script)

def inject_token(driver):
    return driver.execute_script("""
    (() => {
      const input = document.querySelector('input[name="cf-turnstile-response"]');
      const ts = window.turnstile;
      const token = (ts && ts.getResponse && ts.getResponse()) || (input && input.value) || '';
      if (!token) return {ok:false, len:0};
      if (input) {
        input.value = token;
        input.dispatchEvent(new Event('input', {bubbles:true}));
        input.dispatchEvent(new Event('change', {bubbles:true}));
      }
      const box = document.querySelector('#captchaShortlink');
      const cb = box && box.getAttribute('data-callback');
      if (cb && window[cb]) { try { window[cb](token); } catch(e) {} }
      return {ok:true, len:token.length};
    })()
    """)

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
            prep = prepare_turnstile(driver) or {'ok': False, 'source': 'none'}
            print(f"sbase turnstile prep={prep}", flush=True)

            try:
                sb.uc_gui_click_captcha()
                print(f"sbase captcha click={attempt}", flush=True)
            except Exception as exc:
                print(f"sbase captcha error={str(exc)[:160]}", flush=True)

            for i in range(10):
                sb.sleep(2)
                tok = inject_token(driver) or {}
                if tok.get('ok') or enabled(driver, 'button.btn-captcha'):
                    print(f"sbase token ready={i} {tok}", flush=True)
                    break

            if enabled(driver, 'button.btn-captcha'):
                driver.js_click('button.btn-captcha')
                print(f"sbase continue clicked={attempt}", flush=True)
                sb.sleep(5)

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
            print("sbase renew_done", flush=True)
            sys.exit(0)
except Exception:
    traceback.print_exc()
    sys.exit(1)

print("sbase destination_not_found", flush=True)
sys.exit(2)
