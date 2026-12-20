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


def hashcheck(renew_id, destination):
    target = os.environ.get("LINK_ID", "").strip().lower()
    if not target:
        print("HASHCHECK skipped: no LINK_ID", flush=True)
        return
    import hashlib
    sid = os.environ.get("SERVER_ID", "")
    code = LINK.rstrip("/").split("/")[-1] if LINK else ""
    cands = {"renewId": renew_id, "destination": destination,
             "renewPath": "/renew/" + renew_id, "serverId": sid,
             "shortLink": LINK, "shortCode": code}
    for sep in ["", ":", "-", "_", "/"]:
        cands["renewId" + (sep or "+") + "serverId"] = renew_id + sep + sid
        cands["serverId" + (sep or "+") + "renewId"] = sid + sep + renew_id
    cands["shortLink+renewId"] = LINK + renew_id
    cands["renewId+shortLink"] = renew_id + LINK
    any_match = False
    for name, val in cands.items():
        m = bool(val) and hashlib.sha256(str(val).encode()).hexdigest() == target
        any_match = any_match or m
        print(f"HASHCHECK {name} {'MATCH' if m else 'no'}", flush=True)
    print(f"HASHCHECK summary {'MATCH_FOUND' if any_match else 'NO_MATCH'} idLen={len(target)}", flush=True)

def claim_api(renew_id):
    if os.environ.get("CLAIM") != "1" or not os.environ.get("PELLA_ACCOUNT"):
        return
    import json as _json
    import subprocess
    import urllib.parse
    import urllib.request as _rq
    if os.environ.get("IS_PROXY") == "vpngate":
        subprocess.run("sudo pkill openvpn || true", shell=True, timeout=15)
        time.sleep(4)
    line = os.environ["PELLA_ACCOUNT"].splitlines()[0]
    email, password = [x.strip() for x in line.split("-----", 1)]
    V = "__clerk_api_version=2025-11-10&_clerk_js_version=5.125.3"
    base = {"Content-Type": "application/x-www-form-urlencoded",
            "Origin": "https://www.pella.app", "Referer": "https://www.pella.app/"}
    def post(url, data, headers):
        req = _rq.Request(url, data=data, headers=headers, method="POST")
        try:
            with _rq.urlopen(req, timeout=60) as r:
                return r.status, r.read().decode(errors="ignore"), r.headers
        except Exception as e:
            body = e.read().decode(errors="ignore") if hasattr(e, "read") else ""
            return getattr(e, "code", 0), body, getattr(e, "headers", {}) or {}
    _, body, headers = post(f"https://clerk.pella.app/v1/client/sign_ins?{V}",
        urllib.parse.urlencode({"locale": "zh-CN", "identifier": email,
                                "password": password, "strategy": "password"}).encode(), base)
    ld = _json.loads(body or "{}")
    token = (((ld.get("client") or {}).get("sessions") or [{}])[0].get("last_active_token") or {}).get("jwt")
    session_id = (ld.get("response") or {}).get("created_session_id") or (((ld.get("client") or {}).get("sessions") or [{}])[0].get("id"))
    cookie = ""
    for part in (headers.get("Set-Cookie") or "").split(";"):
        if "__client=" in part:
            cookie = part.split("__client=", 1)[1]
    if not token and session_id:
        _, body, _ = post(f"https://clerk.pella.app/v1/client/sessions/{session_id}/tokens?{V}",
                          b"", {**base, "Cookie": f"__client={cookie}" if cookie else ""})
        token = (_json.loads(body or "{}")).get("jwt")
    print("claim login", "OK" if token else "FAIL", flush=True)
    if not token:
        return
    H = {"Authorization": f"Bearer {token}", "Content-Type": "application/json",
         "Origin": "https://pella.app", "Referer": f"https://pella.app/renew/{renew_id}"}
    def get_servers():
        req = _rq.Request("https://api.pella.app/user/servers", headers=H)
        with _rq.urlopen(req, timeout=60) as r:
            return _json.loads(r.read().decode(errors="ignore"))
    try:
        srv0 = (get_servers().get("servers") or [{}])[0]
        print("before expiry=", srv0.get("expiry"), "status=", srv0.get("status"), flush=True)
    except Exception as e:
        print("before check error", str(e)[:120], flush=True)
    status, body, _ = post(f"https://api.pella.app/server/renew?id={renew_id}", b"{}", H)
    print("claim POST ->", status, body[:300], flush=True)
    try:
        srv1 = (get_servers().get("servers") or [{}])[0]
        print("after expiry=", srv1.get("expiry"), "status=", srv1.get("status"), flush=True)
        print("after renew_links=", _json.dumps(
            [{"reward": l.get("reward"), "claimed": l.get("claimed")} for l in srv1.get("renew_links") or []]), flush=True)
    except Exception as e:
        print("after check error", str(e)[:120], flush=True)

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
            renew_id = final.split("/renew/")[1].split("/")[0].split("?")[0].split("#")[0]
            print(f"::add-mask::{renew_id}", flush=True)
            print(f"sbase renew_done renewId len={len(renew_id)}", flush=True)
            hashcheck(renew_id, final)
            claim_api(renew_id)
            sys.exit(0)
except Exception:
    traceback.print_exc()
    sys.exit(1)

print("sbase destination_not_found", flush=True)
sys.exit(2)
