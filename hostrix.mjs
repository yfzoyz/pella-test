// Hostrix cuty 链解析: 住宅出口(VPNGate) + headed Chrome 走链,
// 拦截回跳 hostrix.website 的 destination 并打码报告结构, 不落地领取。
// 领取由登录态浏览器打开 destination 完成, 本脚本不需要账号密码。
const puppeteer = (await import('puppeteer-core')).default;

const link = process.env.SHORT_LINK;
if (!link) { console.error('SHORT_LINK 未设置'); process.exit(1); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const AD_HOSTS = /(taboola|outbrain|doubleclick|googlesyndication|googleadservices|adsterra|propellerads|popads|popcash|exoclick|juicyads|trafficjunky|hilltopads|clickadu|admaven|adcash|mgid|revcontent|zergnet|content\.ad|amazon-adsystem)/i;

function maskUrl(u) {
  try {
    const x = new URL(u);
    const segs = x.pathname.split('/').map(s =>
      s.length > 12 ? `${s.slice(0, 2)}…${s.slice(-2)}(len=${s.length})` : s);
    const qs = [...x.searchParams.entries()].map(([k, v]) =>
      `${k}=${v.slice(0, 2)}…${v.slice(-2)}(len=${v.length})`).join('&');
    return `${x.protocol}//${x.hostname}${segs.join('/')}${qs ? '?' + qs : ''}`;
  } catch { return String(u).slice(0, 80); }
}
function charset(v) {
  if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(v)) return 'uuid';
  if (/^[0-9a-f]+$/i.test(v)) return 'hex';
  if (/^[0-9]+$/.test(v)) return 'digits';
  if (/^[A-Za-z0-9_-]+$/.test(v)) return 'base62/urlsafe';
  return 'other';
}

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
  headless: process.env.HEADED === '1' ? false : 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage',
    '--disable-blink-features=AutomationControlled', '--lang=en-US',
    '--dns-over-https-mode=off']
});
const page = await browser.newPage();
console.log('ua:', await page.evaluate(() => navigator.userAgent).catch(() => '?'));
await page.setViewport({ width: 1280, height: 800 });

let destination = null;
await page.setRequestInterception(true);
page.on('request', req => {
  const u = req.url();
  let host = '';
  try { host = new URL(u).hostname; } catch {}
  if (host === 'hostrix.website' || host.endsWith('.hostrix.website')) {
    if (!destination) destination = u;
    req.abort().catch(() => {});
    return;
  }
  if (AD_HOSTS.test(host)) { req.abort().catch(() => {}); return; }
  req.continue().catch(() => {});
});
page.on('response', r => {
  const loc = r.headers()['location'];
  if (loc && /hostrix\.website/.test(loc) && !destination) destination = loc;
});
page.on('framenavigated', f => {
  if (f === page.mainFrame()) console.log('nav ->', maskUrl(f.url()));
});
page.on('dialog', d => d.dismiss().catch(() => {}));
page.on('pageerror', e => console.log('pageerror', String(e).slice(0, 160)));
page.on('requestfailed', r => console.log('reqfailed', maskUrl(r.url()), r.failure()?.errorText));

console.log(`::add-mask::${link}`);
console.log('start:', maskUrl(link));
try { await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 60000 }); }
catch (e) { console.log('goto:', e.message.slice(0, 120)); }

const deadline = Date.now() + 300000;
let step = 0, lastUrl = '', stuckSteps = 0;
let tsClicks = 0, lastTsStep = -10;
while (!destination && Date.now() < deadline && stuckSteps < 20) {
  step++;
  await sleep(step === 1 ? 8000 : 4000);
  for (const p of await browser.pages()) {
    if (p !== page) { console.log('close popup:', maskUrl(p.url())); await p.close().catch(() => {}); }
  }
  const url = page.url();
  if (/hostrix\.website/.test(url)) { destination = url; break; }
  if (AD_HOSTS.test(url)) {
    console.log('landed on ad host, goBack:', maskUrl(url));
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
        href: e.href || '', id: e.id || '', dis: !!e.disabled
      }));
    const turnstile = !!document.querySelector('.cf-turnstile, iframe[src*="challenges.cloudflare"]');
    const tsToken = [...document.querySelectorAll('input, textarea')]
      .filter(i => /turnstile|captcha|token/i.test(i.name || ''))
      .map(i => i.value || '').sort((a, b) => b.length - a.length)[0] || '';
    const bodyText = document.body ? document.body.innerText.replace(/\s+/g, ' ').slice(0, 400) : '';
    return { btns, turnstile, tsTokenLen: tsToken.length, bodyText,
             iframeCount: document.querySelectorAll('iframe').length };
  }).catch(e => ({ error: e.message.slice(0, 100), btns: [] }));
  if (!info.turnstile && page.frames().some(f => /challenges\.cloudflare\.com/.test(f.url()))) info.turnstile = true;
  if (info.tsTokenLen && info.tsTokenLen < 200) info.tsTokenLen = 0;

  // Get Link 按钮 href 若已指向 hostrix, 直接记为 destination, 不必点击
  for (const b of (info.btns || [])) {
    if (b.href && /hostrix\.website/.test(b.href)) { destination = b.href; break; }
  }
  if (destination) break;

  const title = await page.title().catch(() => '');
  console.log(`\nstep ${step} url=${maskUrl(url)} title=${title.slice(0, 60)} turnstile=${info.turnstile} tsTokenLen=${info.tsTokenLen} stuck=${stuckSteps} iframes=${info.iframeCount}`);
  if (info.bodyText) console.log('  text:', info.bodyText.slice(0, 260));
  for (const b of (info.btns || [])) if (b.t) console.log(`  btn "${b.t}" id=${b.id} dis=${b.dis} href=${b.href ? maskUrl(b.href) : ''}`);

  const clicked = (info.turnstile && !info.tsTokenLen) ? null : await page.evaluate((adSrc) => {
    const AD = new RegExp(adSrc, 'i');
    const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const cand = [...document.querySelectorAll('a, button, input[type=submit]')]
      .filter(e => {
        const t = (e.innerText || e.value || '').trim().toLowerCase();
        if (!vis(e) || e.disabled) return false;
        if (e.href && AD.test(e.href)) return false;
        return e.id === 'submit-button' || /^(continue|get link|verify|proceed|i'?m not a robot|i am not a robot|i am human|click here to continue|next|unlock|go to link|go)$/.test(t)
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

  if (info.turnstile && !info.tsTokenLen && tsClicks < 5 && step - lastTsStep >= 3) {
    tsClicks++; lastTsStep = step;
    const tsFrame = page.frames().find(f => /challenges\.cloudflare\.com/.test(f.url()));
    if (tsFrame) {
      const el = await tsFrame.frameElement().catch(() => null);
      const bb = el ? await el.boundingBox().catch(() => null) : null;
      console.log('  ts frame box', JSON.stringify(bb));
      if (bb && bb.width > 0) {
        await page.mouse.move(bb.x + 10, bb.y + 10, { steps: 8 }).catch(() => {});
        await page.mouse.click(bb.x + 28, bb.y + bb.height / 2, { delay: 120 }).catch(() => {});
        console.log('  clicked ts checkbox via frame #', tsClicks);
        await sleep(8000);
      }
    }
  }
}
await page.screenshot({ path: 'hostrix-final.png' }).catch(() => {});

let claimOk = false;
if (destination && process.env.CLAIM === '1' && process.env.HOSTRIX_ACCOUNT) {
  // 领取: 断 VPN 用 runner 直连, 浏览器登录 Hostrix 后打开 destination 落地记账
  try {
    const { execSync } = await import('node:child_process');
    execSync('sudo pkill openvpn || true', { timeout: 15000 });
    console.log('claim: openvpn disconnected, direct egress');
  } catch (e) { console.log('claim: pkill openvpn failed', String(e).slice(0, 80)); }
  await sleep(4000);
  await page.setRequestInterception(false).catch(() => {});
  const [email, password] = process.env.HOSTRIX_ACCOUNT.split('\n')[0].split('-----').map(x => x.trim());
  console.log(`::add-mask::${password}`);
  try {
    await page.goto('https://hostrix.website/login?next=/dashboard', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(3000);
    const filled = await page.evaluate((em, pw) => {
      const set = (el, v) => {
        if (!el) return false;
        el.focus(); el.value = v;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      };
      const emailEl = document.querySelector('input[type=email], input[name=email], input[name=username], input[autocomplete=username]');
      const pwEl = document.querySelector('input[type=password]');
      return { email: set(emailEl, em), password: set(pwEl, pw),
               inputs: [...document.querySelectorAll('input')].map(i => `${i.type}/${i.name || i.id}`) };
    }, email, password);
    console.log('claim login form filled:', JSON.stringify(filled));
    const submitted = await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button, input[type=submit]')]
        .find(e => /log ?in|sign ?in|continue/i.test(e.innerText || e.value || ''));
      if (btn) { btn.click(); return (btn.innerText || btn.value || '').trim().slice(0, 40); }
      const form = document.querySelector('form');
      if (form) { form.submit(); return 'form.submit'; }
      return null;
    });
    console.log('claim login submitted:', submitted);
    await sleep(8000);
    console.log('claim after login url:', maskUrl(page.url()));
    console.log('claim after login text:', (await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 300)).catch(() => '')));
    if (/\/login/.test(page.url())) throw new Error('claim login failed (still on login page)');
    await page.goto(destination, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => console.log('claim goto destination:', e.message.slice(0, 120)));
    await sleep(6000);
    console.log('claim destination landed url:', maskUrl(page.url()));
    console.log('claim destination text:', (await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 400)).catch(() => '')));
    // 核验到账: 回服务器页看剩余时间 + 24h 冷却是否出现, 不能只看跳转成功
    const dest = new URL(destination);
    const serverPath = dest.pathname.split('/').slice(0, 3).join('/');
    await page.goto(`${dest.origin}${serverPath}`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await sleep(4000);
    const expectReward = process.env.EXPECT_REWARD_HOURS || '';
    const verify = await page.evaluate((reward) => {
      const text = document.body ? document.body.innerText.replace(/\s+/g, ' ') : '';
      const anchors = [...document.querySelectorAll('a')]
        .map(a => (a.innerText || '').trim().replace(/\s+/g, ' '));
      return {
        expiring: text.match(/expiring in ([^.]+)/i)?.[1]?.trim() || null,
        left: text.match(/(\d+h left)/i)?.[1] || null,
        cooldowns: [...text.matchAll(/next redemption:\s*\(([^)]+)\)/gi)].map(m => m[1].trim()),
        paused: /free server is paused/i.test(text),
        rewardLinkPresent: reward
          ? anchors.some(t => new RegExp(`add\\s+${reward}\\s+hours`, 'i').test(t))
          : null,
      };
    }, expectReward).catch(() => ({}));
    console.log('claim verify:', JSON.stringify(verify));
    const hasTime = !!verify.expiring && !/^0 Hours 0 Minutes/i.test(verify.expiring);
    // 指定了奖励档位时以该档链接消失为准 (另一档的冷却不能冒充本档到账)
    claimOk = expectReward
      ? (verify.rewardLinkPresent === false && hasTime)
      : ((verify.cooldowns || []).length > 0 || hasTime);
    console.log(claimOk ? 'CLAIM_VERIFIED' : 'CLAIM_NOT_VERIFIED');
  } catch (e) {
    console.log('claim error:', String(e).slice(0, 200));
  }
}
await browser.close();

if (destination) {
  console.log(`::add-mask::${destination}`);
  const x = new URL(destination);
  for (const s of x.pathname.split('/')) if (s.length > 8) console.log(`::add-mask::${s}`);
  for (const [, v] of x.searchParams) if (v.length > 8) console.log(`::add-mask::${v}`);
  console.log('DESTINATION_FOUND');
  console.log('destination masked:', maskUrl(destination));
  console.log('host:', x.hostname);
  console.log('path segments:', x.pathname.split('/').filter(Boolean)
    .map(s => s.length > 12 ? `<${charset(s)} len=${s.length} ${s.slice(0, 2)}…${s.slice(-2)}>` : s).join(' / '));
  for (const [k, v] of x.searchParams) {
    console.log(`param ${k}: len=${v.length} charset=${charset(v)} head=${v.slice(0, 2)} tail=${v.slice(-2)}`);
  }
  if (process.env.CLAIM === '1' && process.env.HOSTRIX_ACCOUNT && !claimOk) {
    console.log('DESTINATION_FOUND_BUT_CLAIM_NOT_VERIFIED');
    process.exit(3);
  }
} else {
  console.log('DESTINATION_NOT_FOUND');
  process.exit(2);
}
