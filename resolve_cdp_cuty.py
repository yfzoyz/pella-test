
# cuty chain via SeleniumBase UC, adapted from pella-sb.py reference flow:
# mobile UA, headed xvfb, data-ref first/captcha buttons, uc_gui_click_captcha,
# long waits, human click on final Go, ad-popup cleanup + back/retry.
# No cookie handling here: auto.mjs already collected link/id, claim via API.
import hashlib
import json as _json
import os
import random
import subprocess
import sys
import time
import urllib.parse
import urllib.request as _rq

LINK = os.environ.get("SHORT_LINK", "").strip()
PROXY = os.environ.get("PROXY_SERVER", "").strip() or None
UA = os.environ.get("USER_AGENT",
    "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36")
if not LINK:
    print("SHORT_LINK missing", flush=True); sys.exit(1)
print("sbase-cuty start", flush=True)

def host_of(u):
    try: return u.split("/")[2]
    except Exception: return "?"

def hashcheck(renew_id, destination):
    target = os.environ.get("LINK_ID", "").strip().lower()
    if not target:
        print("HASHCHECK skipped: no LINK_ID", flush=True); return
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
    sessions = (ld.get("client") or {}).get("sessions") or [{}]
    token = (sessions[0].get("last_active_token") or {}).get("jwt")
    session_id = (ld.get("response") or {}).get("created_session_id") or sessions[0].get("id")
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


# ---- CDP Mode flow (cloudflare-bypass-2026 bypass_cdp.py) ----
from seleniumbase import sb_cdp

def js(sb, script):
    for name in ("execute_script", "eval", "execute"):
        fn = getattr(sb, name, None)
        if fn:
            try: return fn(script)
            except TypeError: pass
    return None

def cur_url(sb):
    for name in ("get_current_url", "get_url"):
        fn = getattr(sb, name, None)
        if fn:
            try: return fn() or ""
            except Exception: pass
    try: return js(sb, "return location.href") or ""
    except Exception: return ""

def visible_cdp(sb, selector):
    try:
        return bool(js(sb, "(()=>{const e=document.querySelector(%r); if(!e) return false;"
                           "const r=e.getBoundingClientRect(),s=getComputedStyle(e);"
                           "return r.height>0 && s.display!=='none' && s.visibility!=='hidden'})()" % selector))
    except Exception:
        return False

def click_sel(sb, selector):
    fn = getattr(sb, "click", None)
    if fn:
        try: fn(selector); return True
        except Exception as e: print("cdp click error", str(e)[:100], flush=True)
    try:
        js(sb, "(()=>{const e=document.querySelector(%r); if(e) e.click(); return !!e})()" % selector)
        return True
    except Exception:
        return False

def token_len_cdp(sb):
    try:
        return js(sb, "(()=>{const i=document.querySelector('[name=\"cf-turnstile-response\"]');"
                      "return i && i.value ? i.value.length : 0})()") or 0
    except Exception:
        return 0

def close_popups_cdp(sb):
    try:
        drv = getattr(sb, "driver", None)
        if drv is None: return
        handles = drv.window_handles
        if len(handles) > 1:
            print(f"cdp-cuty popups {len(handles)} closing extras", flush=True)
            for h in handles[1:]:
                try:
                    drv.switch_to.window(h); drv.close()
                except Exception: pass
            drv.switch_to.window(handles[0])
    except Exception as e:
        print("cdp-cuty popup cleanup error", str(e)[:100], flush=True)

def diag_cdp(sb, tag):
    try:
        info = js(sb, """(() => { const d=document.querySelector(".cf-turnstile,[data-sitekey]");
          const b=document.querySelector("#submit-button");
          return {title:document.title.slice(0,60), btnRef:b?b.getAttribute("data-ref"):null,
            tsDiv:d?{htmlLen:d.innerHTML.length,rect:[d.getBoundingClientRect().x,d.getBoundingClientRect().y,d.getBoundingClientRect().width,d.getBoundingClientRect().height]}:null,
            tsGlobal:typeof window.turnstile, webdriver:navigator.webdriver,
            ua:navigator.userAgent.slice(0,80)} })()""")
        print(f"cdp-cuty diag {tag} {info}", flush=True)
    except Exception as e:
        print(f"cdp-cuty diag {tag} error", str(e)[:120], flush=True)

destination = None
sb = None
try:
    print("cdp-cuty start", flush=True)
    args = ("--disable-blink-features=AutomationControlled,--no-sandbox,"
            "--disable-dev-shm-usage,--disable-gpu,--window-size=1920,1080,"
            "--disable-web-security,--allow-running-insecure-content")
    kwargs_variants = [
        {"proxy": PROXY, "chromium_arg": args},
        {"proxy": PROXY},
        {},
    ]
    last_err = None
    for kw in kwargs_variants:
        kw = {k: v for k, v in kw.items() if v}
        try:
            sb = sb_cdp.Chrome(**kw)
            print(f"cdp-cuty Chrome kwargs={sorted(kw)}", flush=True)
            break
        except TypeError as e:
            last_err = e; sb = None
    if sb is None:
        raise RuntimeError(f"sb_cdp.Chrome init failed: {last_err}")
    sb.open(LINK)
    sb.sleep(5)
    print("cdp-cuty opened host=", host_of(cur_url(sb)), flush=True)
    # 1) first Continue
    for i in range(5):
        if "/renew/" in cur_url(sb): break
        if visible_cdp(sb, 'button#submit-button[data-ref="first"]'):
            print(f"cdp-cuty first click {i}", flush=True)
            click_sel(sb, 'button#submit-button[data-ref="first"]')
            sb.sleep(3); close_popups_cdp(sb)
            if not visible_cdp(sb, 'button#submit-button[data-ref="first"]'): break
        else:
            break
    # 2) captcha via CDP solve/gui click
    for i in range(10):
        if "/renew/" in cur_url(sb): break
        sb.sleep(1)
        btn = visible_cdp(sb, "#submit-button")
        print(f"cdp-cuty captcha round {i} btn={btn} tokenLen={token_len_cdp(sb)}", flush=True)
        if i >= 4 and not btn:
            title = ""
            try: title = js(sb, "return document.title") or ""
            except Exception: pass
            if not title:
                print("cdp-cuty blank page abort attempt", flush=True)
                raise SystemExit(2)
            print(f"cdp-cuty waiting challenge title={title[:40]}", flush=True)
        diag_cdp(sb, f"captcha{i}")
        if i in (0, 3):
            try:
                os.makedirs("screenshots", exist_ok=True)
                fn = getattr(sb, "save_screenshot", None)
                if fn: fn(f"screenshots/cdp_captcha{i}.png"); print(f"cdp-cuty screenshot {i}", flush=True)
            except Exception as e:
                print("cdp-cuty screenshot error", str(e)[:100], flush=True)
        if token_len_cdp(sb) > 200:
            print(f"cdp-cuty token ready len={token_len_cdp(sb)}", flush=True)
            break
        close_popups_cdp(sb)
        for name in ("solve_captcha", "gui_click_captcha"):
            fn = getattr(sb, name, None)
            if fn:
                try: fn(); print(f"cdp-cuty {name} done", flush=True)
                except Exception as e: print(f"cdp-cuty {name} error", str(e)[:140], flush=True)
        sb.sleep(8); close_popups_cdp(sb)
    # 3) I am not a robot submit
    captcha_btn = 'button#submit-button[data-ref="captcha"]'
    for i in range(8):
        if "/renew/" in cur_url(sb): break
        if visible_cdp(sb, captcha_btn):
            print(f"cdp-cuty captcha submit {i} tokenLen={token_len_cdp(sb)}", flush=True)
            click_sel(sb, captcha_btn)
            sb.sleep(3); close_popups_cdp(sb)
            if not visible_cdp(sb, captcha_btn): break
        else:
            break
    print("cdp-cuty wait 18s timer", flush=True)
    sb.sleep(18)
    # 4) final Go
    for retry in range(3):
        url = cur_url(sb)
        if "pella.app" in url and "/renew/" in url:
            destination = url; break
        print(f"cdp-cuty go retry {retry} host={host_of(url)}", flush=True)
        for i in range(8):
            if visible_cdp(sb, "button#submit-button"):
                click_sel(sb, "button#submit-button")
                sb.sleep(3); close_popups_cdp(sb)
                if not visible_cdp(sb, "button#submit-button"): break
            else:
                break
        sb.sleep(10)
        url = cur_url(sb)
        if "pella.app" in url and "/renew/" in url:
            destination = url; break
        if "pella.app" in url:
            print("cdp-cuty landed pella non-renew host=", host_of(url), flush=True)
            break
        try: js(sb, "history.back()"); sb.sleep(5)
        except Exception: pass
    final = cur_url(sb)
    if not destination and "pella.app" in final and "/renew/" in final:
        destination = final
    print("cdp-cuty final host=", host_of(final), flush=True)
except SystemExit:
    raise
except Exception as e:
    import traceback; traceback.print_exc()
    print("cdp-cuty crash", str(e)[:200], flush=True)
finally:
    if sb is not None:
        try:
            if getattr(sb, "driver", None): sb.driver.quit()
            elif getattr(sb, "quit", None): sb.quit()
        except Exception:
            pass

if destination:
    renew_id = destination.split("/renew/")[1].split("/")[0].split("?")[0].split("#")[0]
    print(f"::add-mask::{renew_id}", flush=True)
    print(f"DESTINATION_FOUND renewId len={len(renew_id)}", flush=True)
    hashcheck(renew_id, destination)
    claim_api(renew_id)
    sys.exit(0)
print("DESTINATION_NOT_FOUND cdp-cuty", flush=True)
sys.exit(2)
