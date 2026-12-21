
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
from seleniumbase import SB
from selenium.webdriver.common.action_chains import ActionChains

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

def diag(sb, tag):
    try:
        info = sb.driver.execute_script('''
          const inputs=[...document.querySelectorAll("input")].map(i=>[i.name||i.id||i.type,(i.value||"").length]);
          const frames=[...document.querySelectorAll("iframe")].map(f=>{try{return new URL(f.src).host}catch(e){return "?"}});
          const btn=document.querySelector("#submit-button");
          return {inputs, frames, btnRef: btn?btn.getAttribute("data-ref"):null,
                  btnDisabled: btn?btn.hasAttribute("disabled"):null,
                  turnstile: !!document.querySelector(".cf-turnstile,[data-sitekey]"),
                  tsDiv: (()=>{const d=document.querySelector(".cf-turnstile,[data-sitekey]");return d?{htmlLen:d.innerHTML.length,rect:[d.getBoundingClientRect().x,d.getBoundingClientRect().y,d.getBoundingClientRect().width,d.getBoundingClientRect().height]}:null})(),
                  tsGlobal: typeof window.turnstile,
                  tsText: (()=>{const d=document.querySelector(".cf-turnstile,[data-sitekey]");return d?d.innerText.slice(0,120):null})(),
                  tsShadow: (()=>{const d=document.querySelector(".cf-turnstile,[data-sitekey]");const c=d&&d.firstElementChild;return c?!!c.shadowRoot:null})(),
                  scripts: [...document.querySelectorAll("script[src]")].map(s=>{try{return new URL(s.src).host}catch(e){return "?"}}),
                  webdriver: navigator.webdriver, ua: navigator.userAgent.slice(0,80),
                  title: document.title.slice(0,60)};
        ''')
        print(f"sbase-cuty diag {tag} {info}", flush=True)
    except Exception as e:
        print(f"sbase-cuty diag {tag} error", str(e)[:120], flush=True)

def close_popups(sb):
    try:
        handles = sb.driver.window_handles
        if len(handles) > 1:
            curr = sb.driver.current_window_handle
            for h in handles:
                if h != curr:
                    sb.driver.switch_to.window(h)
                    sb.driver.close()
            sb.driver.switch_to.window(sb.driver.window_handles[0])
    except Exception:
        pass

def human_click(sb, selector):
    try:
        el = sb.wait_for_element(selector, timeout=3)
        sb.driver.execute_script("arguments[0].scrollIntoView({block:'center'});", el)
        sb.sleep(0.3)
        w, h = el.size["width"], el.size["height"]
        actions = ActionChains(sb.driver)
        actions.move_to_element_with_offset(
            el, random.randint(int(w * 0.2), int(w * 0.8)) - w // 2,
            random.randint(int(h * 0.2), int(h * 0.8)) - h // 2)
        actions.pause(random.uniform(0.2, 0.6)).click().perform()
        return True
    except Exception as e:
        print("human_click error", str(e)[:120], flush=True)
        return False

def token_len(sb):
    try:
        return sb.execute_script(
            "const i=document.querySelector('input[name=\"cf-turnstile-response\"],textarea[name=\"cf-turnstile-response\"]');"
            "return i && i.value ? i.value.length : 0;") or 0
    except Exception:
        return 0

def visible(sb, selector):
    try:
        return bool(sb.is_element_visible(selector))
    except Exception:
        return False

destination = None
try:
    args = ("--disable-blink-features=AutomationControlled,"
            "--no-sandbox,--disable-dev-shm-usage,--disable-gpu,--window-size=1920,1080,"
            "--disable-web-security,--allow-running-insecure-content")
    with SB(uc=True, test=True, locale="en", xvfb=True, headed=True,
            proxy=PROXY, chromium_arg=args) as sb:
        try:
            sb.driver.set_window_rect(0, 0, 1920, 1080)
            print("sbase-cuty window 1920x1080", flush=True)
        except Exception as e:
            print("sbase-cuty window rect error", str(e)[:100], flush=True)
        sb.uc_open_with_reconnect(LINK, 10)
        sb.sleep(5)
        print("sbase-cuty opened host=", host_of(sb.get_current_url() or ""), flush=True)
        # 1) first Continue
        for i in range(5):
            if "/renew/" in (sb.get_current_url() or ""):
                break
            if visible(sb, 'button#submit-button[data-ref="first"]'):
                print(f"sbase-cuty first click {i}", flush=True)
                try: sb.js_click('button#submit-button[data-ref="first"]')
                except Exception: pass
                sb.sleep(3); close_popups(sb)
                if not visible(sb, 'button#submit-button[data-ref="first"]'):
                    break
            else:
                break
        # 2) captcha: reference handle_cloudflare_challenge loop:
        # success judged by #submit-button losing disabled, up to 10 rounds
        for i in range(10):
            if "/renew/" in (sb.get_current_url() or ""):
                break
            sb.sleep(1); close_popups(sb)
            disabled = None; btn_found = False
            try:
                btn = sb.find_element("#submit-button")
                btn_found = True
                disabled = btn.get_attribute("disabled")
            except Exception:
                pass
            print(f"sbase-cuty captcha round {i} btn={btn_found} disabled={disabled!r} tokenLen={token_len(sb)}", flush=True)
            if i >= 2 and not btn_found:
                print("sbase-cuty blank page abort attempt", flush=True)
                raise SystemExit(2)
            diag(sb, f"captcha{i}")
            if i == 0:
                try:
                    r = sb.driver.execute_script('''
                      const d=document.querySelector(".cf-turnstile,[data-sitekey]");
                      const out={sitekeyLen:(d&&d.getAttribute("data-sitekey")||"").length,
                                 divAttrs:d?[...d.attributes].map(a=>a.name):[],
                                 divHtml:(d?d.innerHTML.slice(0,200):"")};
                      try{
                        if(d && window.turnstile && !d.querySelector("iframe")){
                          out.widgetId=String(window.turnstile.render(d,{
                            sitekey:d.getAttribute("data-sitekey"),
                            callback:t=>{const inp=document.querySelector("[name=cf-turnstile-response]"); if(inp) inp.value=t;},
                            "error-callback":c=>{window.__tsErr=String(c);},
                            "expired-callback":()=>{window.__tsErr="expired";}
                          }));
                        }
                      }catch(e){ out.renderErr=String(e).slice(0,160); }
                      return out;
                    ''')
                    print("sbase-cuty manual render", r, flush=True)
                    try:
                        ex = sb.driver.execute_script('''
                          const d=document.querySelector(".cf-turnstile,[data-sitekey]");
                          const out={};
                          try{ window.turnstile.execute(d); out.execute="div ok"; }
                          catch(e){ out.executeErr=String(e).slice(0,120);
                            try{ window.turnstile.execute(); out.execute2="noarg ok"; }
                            catch(e2){ out.execute2Err=String(e2).slice(0,120); } }
                          return out;
                        ''')
                        print("sbase-cuty turnstile execute", ex, flush=True)
                    except Exception as e:
                        print("sbase-cuty execute error", str(e)[:140], flush=True)
                    sb.sleep(5)
                    err = sb.driver.execute_script("return window.__tsErr||null")
                    print("sbase-cuty tsErr", err, "tokenLen", token_len(sb), flush=True)
                    diag(sb, "after-render")
                except Exception as e:
                    print("sbase-cuty manual render error", str(e)[:160], flush=True)
                try:
                    logs = sb.driver.get_log("browser")[-15:]
                    for lg in logs:
                        print("sbase-cuty console", lg.get("level"), str(lg.get("message"))[:200], flush=True)
                except Exception as e:
                    print("sbase-cuty console error", str(e)[:100], flush=True)
            if i in (0, 3):
                try:
                    import os as _os; _os.makedirs("screenshots", exist_ok=True)
                    sb.save_screenshot(f"screenshots/cuty_captcha{i}.png")
                    print(f"sbase-cuty screenshot captcha{i}", flush=True)
                except Exception as e:
                    print("sbase-cuty screenshot error", str(e)[:100], flush=True)
            if token_len(sb) > 200:
                print(f"sbase-cuty token ready len={token_len(sb)}", flush=True)
                break
            try:
                from selenium.webdriver.common.action_chains import ActionChains
                div = sb.find_element(".cf-turnstile,[data-sitekey]")
                sb.driver.execute_script("arguments[0].scrollIntoView({block:'center'})", div)
                sb.sleep(1)
                ActionChains(sb.driver).move_to_element_with_offset(div, -135, 0).pause(0.6).click().perform()
                print("sbase-cuty div checkbox click done", flush=True)
            except Exception as e:
                print("sbase-cuty div click error", str(e)[:140], flush=True)
                try:
                    sb.uc_gui_click_captcha()
                    print("sbase-cuty uc_gui_click_captcha done", flush=True)
                except Exception as e2:
                    print("sbase-cuty captcha click error", str(e2)[:140], flush=True)
            sb.sleep(10); close_popups(sb)
        # 3) I am not a robot submit
        captcha_btn = 'button#submit-button[data-ref="captcha"]'
        for i in range(8):
            if "/renew/" in (sb.get_current_url() or ""):
                break
            if visible(sb, captcha_btn):
                print(f"sbase-cuty captcha submit {i} tokenLen={token_len(sb)}", flush=True)
                try: sb.js_click(captcha_btn)
                except Exception: pass
                sb.sleep(3); close_popups(sb)
                if not visible(sb, captcha_btn):
                    break
            else:
                break
        print("sbase-cuty wait 18s timer", flush=True)
        sb.sleep(18)
        # 4) final Go with ad-redirect retry
        for retry in range(3):
            url = sb.get_current_url() or ""
            if "pella.app" in url and "/renew/" in url:
                destination = url; break
            print(f"sbase-cuty go retry {retry} host={host_of(url)}", flush=True)
            for i in range(8):
                if visible(sb, "button#submit-button"):
                    human_click(sb, "button#submit-button")
                    sb.sleep(3); close_popups(sb)
                    if not visible(sb, "button#submit-button"):
                        break
                else:
                    break
            sb.sleep(10); close_popups(sb)
            url = sb.get_current_url() or ""
            if "pella.app" in url and "/renew/" in url:
                destination = url; break
            if "pella.app" in url:
                print("sbase-cuty landed pella non-renew host=", host_of(url), flush=True)
                break
            try:
                sb.driver.back(); sb.sleep(5)
            except Exception:
                pass
        final = sb.get_current_url() or ""
        if not destination and "pella.app" in final and "/renew/" in final:
            destination = final
        print("sbase-cuty final host=", host_of(final), flush=True)
except Exception as e:
    import traceback; traceback.print_exc()
    print("sbase-cuty crash", str(e)[:160], flush=True)

if destination:
    renew_id = destination.split("/renew/")[1].split("/")[0].split("?")[0].split("#")[0]
    print(f"::add-mask::{renew_id}", flush=True)
    print(f"DESTINATION_FOUND renewId len={len(renew_id)}", flush=True)
    hashcheck(renew_id, destination)
    claim_api(renew_id)
    sys.exit(0)
print("DESTINATION_NOT_FOUND sbase-cuty", flush=True)
sys.exit(2)
