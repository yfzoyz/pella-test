// 广告短链 headless 解析 v2: 走 srnky/cuty 链, 拦截 destination, 提取 renewId
// v1 教训: 盲目 form submit 点进了 Taboola 广告。v2: 拦广告域名请求/导航,
//         只点链内 Continue 类按钮, 每步转储页面按钮/表单结构便于诊断
let puppeteer;
try {
  if (process.env.STEALTH !== '1') throw new Error('stealth off');
  const extra = (await import('puppeteer-extra')).default;
  const stealth = (await import('puppeteer-extra-plugin-stealth')).default;
  extra.use(stealth());
  puppeteer = extra;
  console.log('stealth enabled');
} catch { puppeteer = (await import('puppeteer-core')).default; }

const link = process.env.SHORT_LINK;
if (!link) { console.error('SHORT_LINK 未设置'); process.exit(1); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const jitterSleep = (base, spread = 0.35) => sleep(Math.round(base * (1 + (Math.random() * 2 - 1) * spread)));
const AD_HOSTS = /(taboola|outbrain|doubleclick|googlesyndication|googleadservices|adsterra|propellerads|popads|popcash|exoclick|juicyads|trafficjunky|hilltopads|clickadu|admaven|adcash|mgid|revcontent|zergnet|content\.ad|amazon-adsystem)/i;


// CapSolver Turnstile 求解 (可选): 设 CAPSOLVER_KEY secret 后启用, 无 key 时行为不变
// 价格约 $1.20/1000 次, 成功才计费; token 只注入页面, 不打日志
let solverTriedFor = '';
async function solveTurnstile(pageUrl, sitekey) {
  const key = process.env.CAPSOLVER_KEY;
  if (!key || !sitekey) return null;
  const sig = pageUrl + '|' + sitekey;
  if (solverTriedFor === sig) return null;
  solverTriedFor = sig;
  console.log('capsolver: createTask sitekey=' + sitekey.slice(0, 12) + '...');
  try {
    const r = await fetch('https://api.capsolver.com/createTask', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientKey: key, task: { type: 'AntiTurnstileTaskProxyLess', websiteURL: pageUrl, websiteKey: sitekey } })
    });
    const j = await r.json();
    if (j.errorId) { console.log('capsolver createTask error:', j.errorCode || j.errorId); return null; }
    for (let i = 0; i < 40; i++) {
      await sleep(3000);
      const r2 = await fetch('https://api.capsolver.com/getTaskResult', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientKey: key, taskId: j.taskId })
      });
      const j2 = await r2.json();
      if (j2.status === 'ready' && j2.solution?.token) {
        console.log('capsolver: token ready len=' + j2.solution.token.length);
        return j2.solution.token;
      }
      if (j2.errorId) { console.log('capsolver getTaskResult error:', j2.errorCode || j2.errorId); return null; }
    }
    console.log('capsolver: timeout');
  } catch (e) { console.log('capsolver exception:', e.message.slice(0, 120)); }
  return null;
}

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
  headless: process.env.HEADED === '1' ? false : 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage',
    '--disable-blink-features=AutomationControlled', '--lang=en-US', '--dns-over-https-mode=off',
    ...(process.env.PROXY_SERVER ? [`--proxy-server=${process.env.PROXY_SERVER}`] : []),
    ...(process.env.EXTRA_ARGS ? process.env.EXTRA_ARGS.split(' ') : [])]
});
const page = await browser.newPage();
if (process.env.UA_SPOOF === '1') await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
console.log('ua:', await page.evaluate(() => navigator.userAgent).catch(() => '?'));
await page.setViewport({ width: 1280, height: 800 });

let destination = null;
let turnstileSeen = false;
const normalizeDestination = value => {
  if (!value) return '';
  try {
    const url = new URL(value, 'https://www.pella.app');
    if (!/(^|\.)pella\.app$/i.test(url.hostname)) return '';
    if (!url.pathname.startsWith('/renew/')) return '';
    return url.toString();
  } catch { return ''; }
};
const isTurnstileFrame = frame => /challenges\.cloudflare\.com/i.test(frame.url());
const hasTurnstileFrame = () => page.frames().some(isTurnstileFrame);
const findTurnstileFrame = () => page.frames().find(isTurnstileFrame);
const findTurnstileBox = () => page.evaluate(() => {
  const selectors = ['#captchaShortlink iframe', '.cf-turnstile iframe', 'iframe[src*="challenges.cloudflare"]'];
  for (const selector of selectors) {
    for (const f of document.querySelectorAll(selector)) {
      const r = f.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        return { x: r.x, y: r.y, width: r.width, height: r.height, selector };
      }
    }
  }
  return null;
}).catch(() => null);
const clickTurnstileCheckbox = async () => {
  const frame = findTurnstileFrame();
  if (frame) {
    const internal = await frame.evaluate(() => {
      const candidates = [...document.querySelectorAll('input[type="checkbox"], label, button, [role="checkbox"]')]
        .filter(el => {
          const r = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        });
      const target = candidates.find(el => /checkbox/i.test(el.getAttribute('type') || '') || /checkbox|verify|human/i.test(el.getAttribute('aria-label') || ''))
        || candidates[0];
      if (!target) return false;
      target.click();
      return true;
    }).catch(() => false);
    if (internal) {
      console.log('  clicked ts checkbox inside challenge frame');
      return true;
    }
  }
  const box = await findTurnstileBox();
  if (!box) return false;
  const clickX = box.x + Math.min(28, box.width / 2);
  const clickY = box.y + box.height / 2;
  await page.mouse.move(clickX - 12, clickY - 8, { steps: 8 }).catch(() => {});
  await page.mouse.click(clickX, clickY, { delay: 140 }).catch(() => {});
  console.log('  clicked ts checkbox via selector=' + box.selector);
  return true;
};
const getTurnstileResponse = () => page.evaluate(() => {
  const input = document.querySelector('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]');
  if (input && input.value) return { token: input.value, source: 'input' };
  const ts = window.turnstile;
  if (ts && typeof ts.getResponse === 'function') {
    try {
      const token = ts.getResponse();
      if (token) return { token, source: 'turnstile.getResponse' };
    } catch {}
  }
  return null;
}).catch(() => null);
const logDestination = value => {
  const normalized = normalizeDestination(value);
  if (normalized) destination = normalized;
};
await page.setRequestInterception(true);
page.on('request', req => {
  const u = req.url();
  if (/pella\.app\/renew\//.test(u) && process.env.CLAIM !== '1') {
    logDestination(u);
    req.abort().catch(() => {});
    return;
  }
  let host = '';
  try { host = new URL(u).hostname; } catch {}
  if (AD_HOSTS.test(host)) { req.abort().catch(() => {}); return; }
  req.continue().catch(() => {});
});
page.on('response', r => {
  const loc = r.headers()['location'];
  if (loc && /pella\.app\/renew\//.test(loc)) logDestination(loc);
});
page.on('framenavigated', f => {
  if (f === page.mainFrame()) console.log('nav ->', f.url().slice(0, 140));
});
page.on('dialog', d => d.dismiss().catch(() => {}));
page.on('console', m => { if (['error','warning'].includes(m.type())) console.log('console', m.type(), m.text().slice(0, 160)); });
page.on('pageerror', e => console.log('pageerror', String(e).slice(0, 160)));
page.on('requestfailed', r => console.log('reqfailed', r.url().slice(0, 110), r.failure()?.errorText));

console.log('proxy:', process.env.PROXY_SERVER || 'direct');
console.log(`::add-mask::${link}`);
console.log('start host:', (() => { try { return new URL(link).hostname; } catch { return '?'; } })());
try { await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 60000 }); }
catch (e) { console.log('goto:', e.message.slice(0, 120)); }

const deadline = Date.now() + 240000;
let maxStuck = 18; // 最多 4 分钟走链
let step = 0;
let lastUrl = '';
let stuckSteps = 0;
let triggerClicks = 0; let lastTriggerStep = -10;
let tsClicks = 0; let lastTsStep = -10;
while (!destination && Date.now() < deadline && stuckSteps < maxStuck) {
  step++;
  await jitterSleep(step === 1 ? 8000 : 4000); // 首屏等计时/Turnstile
  for (const p of await browser.pages()) {
    if (p !== page) { console.log('close popup:', p.url().slice(0, 80)); await p.close().catch(() => {}); }
  }
  const url = page.url();
  if (/pella\.app\/renew\//.test(url)) { logDestination(url); break; }
  const currentLocation = await page.evaluate(() => location.href).catch(() => '');
  if (/pella\.app\/renew\//.test(currentLocation)) { logDestination(currentLocation); break; }
  if (AD_HOSTS.test(url)) {
    console.log('landed on ad host, goBack:', url.slice(0, 80));
    await page.goBack({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    continue;
  }
  stuckSteps = (url === lastUrl) ? stuckSteps + 1 : 0;
  lastUrl = url;

  const info = await page.evaluate(() => {
    const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const btns = [...document.querySelectorAll('a, button, input[type=submit], input[type=button]')]
      .filter(vis).slice(0, 25)
      .map(e => ({
        t: (e.innerText || e.value || '').trim().replace(/\s+/g, ' ').slice(0, 40),
        href: (e.href || '').slice(0, 90), id: e.id || '', cls: (e.className || '').toString().slice(0, 40),
        dis: !!e.disabled
      }));
    const forms = [...document.querySelectorAll('form')].slice(0, 6)
      .map(f => ({ action: (f.action || '').slice(0, 90), method: f.method, id: f.id || '' }));
    const turnstile = !!document.querySelector('.cf-turnstile, iframe[src*="challenges.cloudflare"], #captchaShortlink, [id*="captcha" i], [class*="captcha" i]');
    const iframes = [...document.querySelectorAll('iframe')].slice(0, 10)
      .map(f => (f.src || '').slice(0, 110));
    const captchaEls = [...document.querySelectorAll('[class*="captcha" i], [id*="captcha" i], .h-captcha, .g-recaptcha')]
      .slice(0, 10).map(e => { const r=e.getBoundingClientRect(); return `${e.tagName}.${(e.className||'').toString().slice(0,50)}#${e.id||''} vis=${r.width>0&&r.height>0} text=${(e.innerText||'').trim().slice(0,60)}`; });
    const tsToken = [...document.querySelectorAll('input, textarea')]
      .filter(i => /turnstile|captcha|token/i.test(i.name || ''))
      .map(i => i.value || '').sort((a, b) => b.length - a.length)[0] || '';
    const hidden = [...document.querySelectorAll('form input[type=hidden]')].slice(0, 15)
      .map(i => `${i.name}(len=${String(i.value).length})`);
    const bodyText = document.body ? document.body.innerText.replace(/\s+/g, ' ').slice(0, 300) : '';
    const tsEl = document.querySelector('.cf-turnstile[data-sitekey], [data-sitekey]');
    let sitekey = tsEl?.getAttribute('data-sitekey') || '';
    if (!sitekey) {
      for (const f of document.querySelectorAll('iframe')) {
        const m = (f.src || '').match(/[?&](?:k|sitekey)=(0x[0-9A-Za-z_-]+)/) || (f.src || '').match(/(0x4[0-9A-Za-z_-]{10,})/);
        if (m) { sitekey = m[1]; break; }
      }
    }
    const tsEl2 = document.querySelector('.cf-turnstile, #captchaShortlink, [id*="captcha" i]');
    const tsHtmlLen = tsEl2 ? (tsEl2.innerHTML || '').length : -1;
    const tsResources = performance.getEntriesByType('resource').map(r => r.name)
      .filter(u => /challenges\.cloudflare\.com|turnstile/.test(u)).slice(0, 12);
    if (!sitekey) {
      for (const resource of tsResources) {
        const m = resource.match(/(0x4[0-9A-Za-z_-]{10,})/);
        if (m) { sitekey = m[1]; break; }
      }
    }
    return { btns, forms, turnstile, bodyText, iframes, captchaEls, hidden, tsTokenLen: tsToken.length, sitekey, iframeCount: document.querySelectorAll('iframe').length, tsHtmlLen, hasTurnstileJs: typeof window.turnstile !== 'undefined', tsResources };
  }).catch(e => ({ error: e.message.slice(0, 100) }));
  // srnky 容器不是 .cf-turnstile (#captchaShortlink), 主 DOM 判定 turnstile=false;
  // 但 frames 里有 challenges frame 即视为 Turnstile 在场, 走复选框点击逻辑
  if (!info.turnstile && hasTurnstileFrame()) info.turnstile = true;
  if (info.turnstile) turnstileSeen = true;
  // srnky 预填的普通 token 字段长 97, 不是 Turnstile token (真 token ~709); 短的按无 token 处理, 才会去点复选框
  if (info.tsTokenLen && info.tsTokenLen < 200) info.tsTokenLen = 0;

  const title = await page.title().catch(() => '');
  console.log('  frames', page.frames().map(f => f.url().slice(0, 90)).join(' | '));
  console.log(`\nstep ${step} url=${url.slice(0, 110)} title=${title.slice(0, 60)} turnstile=${info.turnstile} tsTokenLen=${info.tsTokenLen} stuck=${stuckSteps} iframes=${info.iframeCount} tsHtmlLen=${info.tsHtmlLen} sitekey=${info.sitekey ? info.sitekey.slice(0,10)+'...' : '-'} tsJs=${info.hasTurnstileJs}`);
  if (info.bodyText) console.log('  text:', info.bodyText.slice(0, 220));
  for (const b of (info.btns || [])) if (b.t) console.log(`  btn "${b.t}" id=${b.id} cls=${b.cls} dis=${b.dis} href=${b.href}`);
  for (const f of (info.forms || [])) console.log(`  form ${f.method} action=${f.action} id=${f.id}`);
  if (step <= 2 || stuckSteps === 3) {
    for (const i of (info.iframes || [])) console.log('  iframe', i);
    for (const c of (info.captchaEls || [])) console.log('  captcha-el', c);
    for (const h of (info.hidden || [])) console.log('  hidden', h);
  }

  if (step === 2 || step === 4) {
    const dump = await page.evaluate(() => {
      const el = document.querySelector('.cf-turnstile, #captchaShortlink, [id*="captcha" i]');
      const res = performance.getEntriesByType('resource').map(r => r.name).filter(u => /challenges|turnstile/.test(u)).slice(0, 6);
      return {
        outer: el ? el.outerHTML.slice(0, 300) : 'no .cf-turnstile',
        display: el ? getComputedStyle(el).display : '-',
        tsKeys: window.turnstile ? Object.keys(window.turnstile).join(',') : 'no turnstile',
        resources: res,
      };
    }).catch(e => ({ error: e.message.slice(0, 100) }));
    console.log('  ts-outer', dump.outer); console.log('  ts-display', dump.display, 'tsKeys', dump.tsKeys); console.log('  ts-resources', JSON.stringify(dump.resources));
  }
  if (false && info.turnstile && !info.tsTokenLen && stuckSteps === 3) {
    const r = await page.evaluate(() => {
      try {
        const el = document.querySelector('.cf-turnstile, #captchaShortlink, [id*="captcha" i]');
        const sitekey = el?.getAttribute('data-sitekey');
        const id = window.turnstile.render(el, { sitekey, callback: t => { window.__tsToken = t; } });
        return 'render id=' + id;
      } catch (e) { return 'render error: ' + String(e).slice(0, 160); }
    }).catch(e => 'eval error ' + e.message.slice(0, 100));
    console.log('  manual', r);
    await sleep(6000);
  }

  // Turnstile 无 token 时先求解注入, 不空提交 (空 token 提交必被拒)
  if (info.turnstile && !info.tsTokenLen && process.env.CAPSOLVER_KEY) {
    const token = await solveTurnstile(url, info.sitekey);
    if (token) {
      const injected = await page.evaluate((tok) => {
        let n = 0;
        for (const i of document.querySelectorAll('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]')) {
          i.value = tok; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); n++;
        }
        const el = document.querySelector('.cf-turnstile, #captchaShortlink, [id*="captcha" i]');
        const cb = el?.getAttribute('data-callback');
        if (cb && typeof window[cb] === 'function') { try { window[cb](tok); } catch {} }
        return n;
      }, token).catch(() => 0);
      console.log('capsolver token injected into', injected, 'field(s)');
      info.tsTokenLen = token.length;
      await sleep(1500);
    }
  }
  if (info.turnstile && !info.tsTokenLen && info.sitekey) {
    const apiResult = await page.evaluate(async (sitekey) => {
      if (!window.turnstile || typeof window.turnstile.execute !== 'function') return { ok: false, reason: 'no execute' };
      try {
        const container = document.querySelector('#captchaShortlink, .cf-turnstile, [id*="captcha" i]');
        const result = window.turnstile.execute(container, { sitekey, action: 'managed' });
        const value = result && typeof result.then === 'function' ? await result : result;
        const token = typeof value === 'string' ? value : (value?.token || '');
        return { ok: true, tokenLen: token.length, token };
      } catch (e) {
        return { ok: false, reason: String(e).slice(0, 100) };
      }
    }, info.sitekey).catch(e => ({ ok: false, reason: String(e).slice(0, 100) }));
    console.log('  turnstile execute:', JSON.stringify({ ...apiResult, token: apiResult.token ? `[len=${apiResult.token.length}]` : '' }));
    if (apiResult.token) {
      info.tsTokenLen = apiResult.token.length;
      console.log(`  turnstile execute token ready len=${apiResult.token.length}`);
    }
    await jitterSleep(1500);
    const response = await getTurnstileResponse();
    if (response?.token) {
      info.tsTokenLen = response.token.length;
      console.log(`  turnstile response ready source=${response.source} len=${response.token.length}`);
    }
  }

  // 只点链内按钮: 文案匹配 + href 不是广告域名 + 不 disabled
  const needTrigger = info.turnstile && !info.tsTokenLen && info.tsHtmlLen < 200 && info.hasTurnstileJs && stuckSteps >= 99 && triggerClicks < 2 && step - lastTriggerStep >= 4;
  if (needTrigger) { triggerClicks++; lastTriggerStep = step; console.log('  trigger-click submit (no iframe) #', triggerClicks); }
  const clicked = (info.turnstile && !info.tsTokenLen && !needTrigger) ? null : await page.evaluate((adSrc) => {
    const AD = new RegExp(adSrc, 'i');
    const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const cand = [...document.querySelectorAll('a, button, input[type=submit]')]
      .filter(e => {
        const t = (e.innerText || e.value || '').trim().toLowerCase();
        if (!vis(e) || e.disabled) return false;
        if (e.href && AD.test(e.href)) return false;
        return e.id === 'submit-button' || /^(continue|get link|verify|proceed|i'?m not a robot|i am not a robot|i am human|click here to continue|next|unlock|go to link|download|free access)/.test(t)
          || /continue|get link/.test(t);
      });
    if (cand.length) {
      cand[0].scrollIntoView();
      cand[0].click();
      return (cand[0].innerText || cand[0].value || '').trim().slice(0, 40);
    }
    return null;
  }, AD_HOSTS.source).catch(() => null);
  console.log('  clicked:', clicked || '-');
  // Turnstile 复选框: 点 iframe 中心触发 managed challenge.
  // srnky renders Turnstile explicitly into #captchaShortlink (without .cf-turnstile),
  // so info.turnstile above is the source of truth after frame detection.
  if (info.turnstile && !info.tsTokenLen && tsClicks < 4 && step - lastTsStep >= 2) {
    tsClicks++; lastTsStep = step;
    if (await clickTurnstileCheckbox()) await jitterSleep(4000);
  }
  if (info.turnstile && !info.tsTokenLen) {
    const response = await getTurnstileResponse();
    if (response?.token) {
      info.tsTokenLen = response.token.length;
      console.log(`  turnstile response ready source=${response.source} len=${response.token.length}`);
    }
  }
}
await page.screenshot({ path: 'resolve-final.png' }).catch(() => {});
await browser.close();

if (destination) {
  const id = destination.split('/renew/')[1]?.split(/[/?#]/)[0] || '';
  console.log(`::add-mask::${id}`);
  console.log(`DESTINATION_FOUND host=${new URL(destination).hostname}`);
  console.log(`renewId len=${id.length} charset=${/^[0-9a-f-]+$/i.test(id) ? 'hex/uuid' : /^[A-Za-z0-9_-]+$/.test(id) ? 'base62/urlsafe' : 'other'} head=${id.slice(0, 2)} tail=${id.slice(-2)}`);
  if (process.env.LINK_ID) {
    const { createHash } = await import('node:crypto');
    const sha = s => createHash('sha256').update(String(s)).digest('hex');
    const target = String(process.env.LINK_ID).toLowerCase();
    const sid = process.env.SERVER_ID || '';
    const code = (() => { try { return new URL(link).pathname.split('/').filter(Boolean).pop() || ''; } catch { return ''; } })();
    const cands = { renewId: id, destination: destination, renewPath: '/renew/' + id, serverId: sid, shortLink: link, shortCode: code };
    for (const sep of ['', ':', '-', '_', '/']) {
      cands['renewId' + (sep || '+') + 'serverId'] = id + sep + sid;
      cands['serverId' + (sep || '+') + 'renewId'] = sid + sep + id;
    }
    cands['shortLink+renewId'] = link + id;
    cands['renewId+shortLink'] = id + link;
    let any = false;
    for (const [name, val] of Object.entries(cands)) {
      const m = !!val && sha(val) === target;
      if (m) any = true;
      console.log('HASHCHECK ' + name + ' ' + (m ? 'MATCH' : 'no'));
    }
    console.log('HASHCHECK summary ' + (any ? 'MATCH_FOUND' : 'NO_MATCH') + ' idLen=' + target.length);
  } else {
    console.log('HASHCHECK skipped: no LINK_ID');
  }
  if (process.env.CLAIM === '1' && process.env.IS_PROXY === 'vpngate') {
    // 领取登录经 VPNGate 隧道超时 (clerk ETIMEDOUT/IPv6 ENETUNREACH); 拿到 destination 后断 VPN, 用 runner 直连领取
    try { const { execSync } = await import('node:child_process'); execSync('sudo pkill openvpn || true', { timeout: 15000 }); console.log('claim: openvpn disconnected, direct egress for claim'); } catch (e) { console.log('claim: pkill openvpn failed', String(e).slice(0, 80)); }
    await sleep(4000);
  }
  for (let claimAttempt = 1; claimAttempt <= 3 && process.env.CLAIM === '1' && process.env.PELLA_ACCOUNT; claimAttempt++) { try {
    const API = 'https://api.pella.app';
    const [email, password] = process.env.PELLA_ACCOUNT.split('\n')[0].split('-----').map(x => x.trim());
    const V = '__clerk_api_version=2025-11-10&_clerk_js_version=5.125.3';
    const base = { 'Content-Type': 'application/x-www-form-urlencoded', 'Origin': 'https://www.pella.app', 'Referer': 'https://www.pella.app/' };
    const lr = await fetch(`https://clerk.pella.app/v1/client/sign_ins?${V}`, { method: 'POST', headers: base,
      body: new URLSearchParams({ locale: 'zh-CN', identifier: email, password, strategy: 'password' }) });
    const ld = await lr.json();
    let token = ld.client?.sessions?.[0]?.last_active_token?.jwt;
    const sessionId = ld.response?.created_session_id || ld.client?.sessions?.[0]?.id;
    const cookie = (lr.headers.get('set-cookie') || '').match(/__client=([^;]+)/)?.[1];
    if (!token && sessionId) {
      const t = await fetch(`https://clerk.pella.app/v1/client/sessions/${sessionId}/tokens?${V}`,
        { method: 'POST', headers: { ...base, Cookie: cookie ? `__client=${cookie}` : '' }, body: '' });
      if (t.ok) token = (await t.json()).jwt;
    }
    console.log('claim login', token ? 'OK' : 'FAIL');
    if (token) {
      const H = { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json',
        'Origin': 'https://pella.app', 'Referer': `https://pella.app/renew/${id}` };
      const before = await (await fetch(`${API}/user/servers`, { headers: H })).json().catch(() => null);
      const srv0 = before?.servers?.[0];
      console.log('before expiry=', srv0?.expiry, 'status=', srv0?.status);
      const cr = await fetch(`${API}/server/renew?id=${id}`, { method: 'POST', headers: H, body: '{}' });
      console.log('claim POST ->', cr.status, (await cr.text()).slice(0, 300));
      const after = await (await fetch(`${API}/user/servers`, { headers: H })).json().catch(() => null);
      const srv1 = after?.servers?.[0];
      console.log('after expiry=', srv1?.expiry, 'status=', srv1?.status);
      console.log('after renew_links=', JSON.stringify((srv1?.renew_links || []).map(l => ({ reward: l.reward, claimed: l.claimed }))));
    }
    break;
  } catch (e) { console.log('claim attempt', claimAttempt, 'error:', String(e).slice(0, 160)); await sleep(5000); } }
} else {
  const finalUrl = page.url().slice(0, 140);
  const finalTitle = await page.title().catch(() => '');
  console.log(`DESTINATION_NOT_FOUND url=${finalUrl} title=${finalTitle.slice(0, 80)} turnstileSeen=${turnstileSeen} tsClicks=${tsClicks}`);
  process.exit(2);
}
