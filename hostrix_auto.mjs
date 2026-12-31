// Hostrix 自动续期执行器 (GitHub Actions 侧)
// workflow schedule 每小时触发; 走 cuty 广告链必须用真浏览器 +
// VPNGate 住宅出口过 Turnstile。
//
// 流程: 直连登录 Hostrix -> 找服务器 -> 读剩余时间/冷却 -> 24h 与 32h
//       两条链接哪条可领就领哪条 (都可领则依次领) -> 连 VPNGate ->
//       hostrix.mjs 走链拦截 /renew/claim?t=... -> 断 VPN 直连登录领取并核验。
// 公开仓库: 账号/短链/服务器 ID 全部 add-mask, 日志只打状态和剩余时间。
import { spawn, execSync } from 'node:child_process';

const puppeteer = (await import('puppeteer-core')).default;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const REWARD_HOURS = String(process.env.HOSTRIX_REWARD_HOURS || '24,32')
  .split(',').map(s => s.trim()).filter(s => /^\d+$/.test(s));
const MAX_ATTEMPTS = 3;

function mask(v) { if (v) console.log(`::add-mask::${v}`); }
function sh(cmd, timeout = 20000) {
  try { execSync(cmd, { timeout, stdio: 'pipe' }); return true; }
  catch { return false; }
}
function runChild(cmd, args, env, timeoutMs) {
  return new Promise(resolve => {
    const child = spawn(cmd, args, { env, stdio: 'inherit' });
    const timer = setTimeout(() => {
      console.log(`hostrix-auto: child timeout ${timeoutMs}ms, kill`);
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); resolve(1); });
    child.on('close', code => { clearTimeout(timer); resolve(code ?? 1); });
  });
}
function parseAccounts() {
  return (process.env.HOSTRIX_ACCOUNT || '')
    .split('\n').map(s => s.trim()).filter(Boolean)
    .map(line => {
      const [email, password] = line.split('-----').map(x => (x || '').trim());
      return { line, email, password };
    })
    .filter(a => a.email && a.password);
}

async function launchBrowser() {
  return puppeteer.launch({
    executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    headless: process.env.HEADED === '1' ? false : 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled', '--lang=en-US',
      '--dns-over-https-mode=off'],
  });
}

async function login(page, account) {
  await page.goto('https://hostrix.website/login?next=/dashboard',
    { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(3000);
  const filled = await page.evaluate((em, pw) => {
    const set = (el, v) => {
      if (!el) return false;
      el.focus(); el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    };
    const emailEl = document.querySelector(
      'input[type=email], input[name=email], input[name=username], input[autocomplete=username]');
    const pwEl = document.querySelector('input[type=password]');
    return { email: set(emailEl, em), password: set(pwEl, pw) };
  }, account.email, account.password);
  if (!filled.email || !filled.password) throw new Error('login form fields not found');
  const submitted = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button, input[type=submit]')]
      .find(e => /log ?in|sign ?in|continue/i.test(e.innerText || e.value || ''));
    if (btn) { btn.click(); return true; }
    const form = document.querySelector('form');
    if (form) { form.submit(); return true; }
    return false;
  });
  if (!submitted) throw new Error('login submit button not found');
  await page.waitForFunction(
    () => location.pathname.includes('/dashboard') || location.pathname.includes('/servers/'),
    { timeout: 30000 }).catch(() => {});
  await sleep(3000);
  if (/\/login/.test(page.url())) throw new Error('login failed (still on login page)');
}

async function readServerState(page, serverUrl) {
  await page.goto(serverUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(4000);
  return page.evaluate((rewards) => {
    const text = document.body ? document.body.innerText.replace(/\s+/g, ' ') : '';
    const anchors = [...document.querySelectorAll('a')]
      .map(a => ({ t: (a.innerText || '').trim().replace(/\s+/g, ' '), href: a.href || '' }));
    const rewardLinks = {};
    for (const reward of rewards) {
      const wanted = new RegExp(`add\\s+${reward}\\s+hours`, 'i');
      const link = anchors.find(a => wanted.test(a.t) && /^https?:\/\//.test(a.href));
      rewardLinks[reward] = link ? link.href : null;
    }
    const expiring = text.match(/expiring in ([^.]+)/i)?.[1]?.trim() || null;
    const left = text.match(/(\d+h left)/i)?.[1] || null;
    const cooldowns = [...text.matchAll(/next redemption:\s*\(([^)]+)\)/gi)]
      .map(m => m[1].trim());
    return {
      text: text.slice(0, 600),
      rewardLinks,
      expiring,
      left,
      cooldowns,
      paused: /free server is paused/i.test(text),
    };
  }, REWARD_HOURS);
}

// 浏览器兜底收集。onlyLine/onlyServerUrl/onlyReward 用于重试时只刷新
// 同一台服务器同一档的新链接 (cuty href 每次渲染都轮换)。
async function collectTasksBrowser(onlyLine = null, onlyServerUrl = null, onlyReward = null) {
  sh('sudo pkill -x openvpn || true', 15000);
  await sleep(2000);
  const accounts = parseAccounts().filter(a => !onlyLine || a.line === onlyLine);
  if (!accounts.length) throw new Error('HOSTRIX_ACCOUNT 未设置或格式不对 (email-----password)');
  const browser = await launchBrowser();
  const tasks = [];
  try {
    for (const [idx, account] of accounts.entries()) {
      mask(account.email); mask(account.password);
      const context = browser.createBrowserContext
        ? await browser.createBrowserContext() : null;
      const page = context ? await context.newPage() : await browser.newPage();
      await page.setViewport({ width: 1280, height: 800 });
      page.on('dialog', d => d.dismiss().catch(() => {}));
      try {
        await login(page, account);
        let serverUrls;
        if (onlyServerUrl) {
          serverUrls = [onlyServerUrl];
        } else {
          await page.goto('https://hostrix.website/dashboard',
            { waitUntil: 'domcontentloaded', timeout: 60000 });
          await sleep(4000);
          serverUrls = await page.evaluate(() => {
            const urls = new Set();
            for (const a of document.querySelectorAll('a[href*="/servers/"]')) {
              try {
                const u = new URL(a.href);
                const m = u.pathname.match(/^\/servers\/([A-Za-z0-9_-]{8,})\/?$/);
                if (m && !/^(new|create)$/i.test(m[1])) urls.add(`${u.origin}/servers/${m[1]}`);
              } catch {}
            }
            return [...urls];
          });
          if (!serverUrls.length && process.env.HOSTRIX_SERVER_ID) {
            serverUrls = [`https://hostrix.website/servers/${process.env.HOSTRIX_SERVER_ID}`];
          }
        }
        console.log(`hostrix-auto: account #${idx + 1} servers=${serverUrls.length}`);
        for (const serverUrl of serverUrls) {
          const serverId = serverUrl.split('/').pop();
          mask(serverId);
          const state = await readServerState(page, serverUrl);
          for (const link of Object.values(state.rewardLinks)) if (link) mask(link);
          console.log(
            `hostrix-auto: server=${serverId.slice(0, 2)}…${serverId.slice(-2)} ` +
            `paused=${state.paused} left=${state.left || '-'} ` +
            `expiring=${state.expiring || '-'} cooldowns=${state.cooldowns.join(',') || '-'} ` +
            REWARD_HOURS.map(r => `${r}h_link=${state.rewardLinks[r] ? 'yes' : 'no'}`).join(' '));
          for (const reward of REWARD_HOURS) {
            if (onlyReward && reward !== onlyReward) continue;
            const link = state.rewardLinks[reward];
            if (link) tasks.push({ account, serverUrl, reward, link });
          }
        }
      } catch (e) {
        console.log(`hostrix-auto: account #${idx + 1} collect FAIL: ${String(e.message || e).slice(0, 160)}`);
        if (onlyLine) throw e;
      } finally {
        await page.close().catch(() => {});
        if (context) await context.close().catch(() => {});
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }
  return tasks;
}

// ---- HTTP 检查 (默认路径, 不启动浏览器) ----
// 每小时定时检查只是登录读状态/取链接, 用 fetch + cookie 就够;
// 只有真正走 cuty 链领取时才启动 Chrome。HTTP 检查失败才兜底浏览器收集。
const HOSTRIX = 'https://hostrix.website';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

function decodeHtml(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ');
}
function htmlToText(html) {
  return decodeHtml(String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ').trim();
}
function parseAnchors(html) {
  const out = [];
  for (const m of String(html || '').matchAll(/<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    out.push({ href: decodeHtml(m[1]), text: htmlToText(m[2]) });
  }
  return out;
}
function cookieJarFrom(headers, jar = new Map()) {
  const raw = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [headers.get('set-cookie')].filter(Boolean);
  for (const line of raw) {
    for (const part of String(line).split(/,(?=\s*[A-Za-z0-9_-]+=)/)) {
      const m = part.trim().match(/^([A-Za-z0-9_-]+)=([^;]*)/);
      if (m) jar.set(m[1], m[2]);
    }
  }
  return jar;
}
const cookieHeader = jar => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

async function httpLogin(account) {
  const jar = new Map();
  const loginPage = await fetch(`${HOSTRIX}/login?next=/dashboard`, {
    headers: { 'User-Agent': UA }, redirect: 'manual',
    signal: AbortSignal.timeout(30000),
  });
  cookieJarFrom(loginPage.headers, jar);
  const html = await loginPage.text();
  const formMatch = html.match(/<form\b[^>]*>[\s\S]*?<\/form>/gi)
    ?.find(f => /type=["']password["']/i.test(f)) || '';
  const action = formMatch.match(/<form\b[^>]*\baction=["']([^"']*)["']/i)?.[1] || '/login';
  const body = new URLSearchParams();
  for (const input of formMatch.matchAll(/<input\b[^>]*>/gi)) {
    const tag = input[0];
    const name = tag.match(/\bname=["']([^"']+)["']/i)?.[1];
    const type = (tag.match(/\btype=["']([^"']+)["']/i)?.[1] || 'text').toLowerCase();
    const value = tag.match(/\bvalue=["']([^"']*)["']/i)?.[1] || '';
    if (!name) continue;
    if (type === 'hidden') body.set(name, decodeHtml(value));
    else if (type === 'password') body.set(name, account.password);
    else if (/user|email/i.test(name)) body.set(name, account.email);
  }
  if (![...body.keys()].some(k => /user|email/i.test(k))) body.set('username', account.email);
  if (!body.has('password')) body.set('password', account.password);
  const resp = await fetch(new URL(action, `${HOSTRIX}/login`).toString(), {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Origin': HOSTRIX,
      'Referer': `${HOSTRIX}/login?next=/dashboard`,
      'Cookie': cookieHeader(jar),
    },
    body: body.toString(),
    redirect: 'manual',
    signal: AbortSignal.timeout(30000),
  });
  cookieJarFrom(resp.headers, jar);
  const location = resp.headers.get('location') || '';
  if (resp.status >= 300 && resp.status < 400 && /\/login/.test(location)) {
    throw new Error('http login failed (back to login page)');
  }
  if (resp.status === 401 || resp.status === 403) {
    throw new Error(`http login failed HTTP ${resp.status}`);
  }
  return jar;
}

async function httpGet(jar, path) {
  const resp = await fetch(`${HOSTRIX}${path}`, {
    headers: { 'User-Agent': UA, 'Cookie': cookieHeader(jar), 'Referer': `${HOSTRIX}/dashboard` },
    redirect: 'manual',
    signal: AbortSignal.timeout(30000),
  });
  cookieJarFrom(resp.headers, jar);
  if (resp.status >= 300 && resp.status < 400 && /\/login/.test(resp.headers.get('location') || '')) {
    throw new Error('http session invalid (redirect login)');
  }
  if (!resp.ok) throw new Error(`http GET ${path} HTTP ${resp.status}`);
  return resp.text();
}

function parseStateHtml(html) {
  const text = htmlToText(html);
  const anchors = parseAnchors(html);
  const rewardLinks = {};
  for (const reward of REWARD_HOURS) {
    const wanted = new RegExp(`add\\s+${reward}\\s+hours`, 'i');
    const link = anchors.find(a => wanted.test(a.text));
    rewardLinks[reward] = link ? new URL(link.href, HOSTRIX).toString() : null;
  }
  return {
    rewardLinks,
    expiring: text.match(/expiring in ([^.]+)/i)?.[1]?.trim() || null,
    left: text.match(/(\d+h left)/i)?.[1] || null,
    cooldowns: [...text.matchAll(/next redemption:\s*\(([^)]+)\)/gi)].map(m => m[1].trim()),
    paused: /free server is paused/i.test(text),
  };
}

async function collectTasksHttp(onlyLine, onlyServerUrl, onlyReward) {
  const accounts = parseAccounts().filter(a => !onlyLine || a.line === onlyLine);
  if (!accounts.length) throw new Error('HOSTRIX_ACCOUNT 未设置或格式不对 (email-----password)');
  const tasks = [];
  for (const [idx, account] of accounts.entries()) {
    mask(account.email); mask(account.password);
    const jar = await httpLogin(account);
    let serverUrls;
    if (onlyServerUrl) {
      serverUrls = [onlyServerUrl];
    } else {
      const dashboard = await httpGet(jar, '/dashboard');
      const ids = new Set();
      for (const a of parseAnchors(dashboard)) {
        const m = a.href.match(/\/servers\/([A-Za-z0-9_-]{8,})(?:[/?#]|$)/);
        if (m && !/^(new|create)$/i.test(m[1])) ids.add(m[1]);
      }
      if (!ids.size && process.env.HOSTRIX_SERVER_ID) ids.add(process.env.HOSTRIX_SERVER_ID);
      serverUrls = [...ids].map(id => `${HOSTRIX}/servers/${id}`);
    }
    if (!serverUrls.length) throw new Error('http check found no servers');
    console.log(`hostrix-auto: account #${idx + 1} servers=${serverUrls.length} check=http`);
    for (const serverUrl of serverUrls) {
      const serverId = serverUrl.split('/').pop();
      mask(serverId);
      const state = parseStateHtml(await httpGet(jar, new URL(serverUrl).pathname));
      for (const link of Object.values(state.rewardLinks)) if (link) mask(link);
      console.log(
        `hostrix-auto: server=${serverId.slice(0, 2)}…${serverId.slice(-2)} ` +
        `paused=${state.paused} left=${state.left || '-'} ` +
        `expiring=${state.expiring || '-'} cooldowns=${state.cooldowns.join(',') || '-'} ` +
        REWARD_HOURS.map(r => `${r}h_link=${state.rewardLinks[r] ? 'yes' : 'no'}`).join(' '));
      for (const reward of REWARD_HOURS) {
        if (onlyReward && reward !== onlyReward) continue;
        const link = state.rewardLinks[reward];
        if (link) tasks.push({ account, serverUrl, reward, link });
      }
    }
  }
  return tasks;
}

async function collectTasks(onlyLine = null, onlyServerUrl = null, onlyReward = null) {
  sh('sudo pkill -x openvpn || true', 15000);
  await sleep(2000);
  try {
    return await collectTasksHttp(onlyLine, onlyServerUrl, onlyReward);
  } catch (e) {
    console.log(`hostrix-auto: http check FAIL (${String(e.message || e).slice(0, 140)}), fallback to browser`);
    return collectTasksBrowser(onlyLine, onlyServerUrl, onlyReward);
  }
}

function ensureVpnDeps() {
  if (!sh('command -v openvpn', 10000)) {
    console.log('hostrix-auto: installing openvpn');
    execSync('sudo apt-get update -qq && sudo apt-get install -y -qq openvpn',
      { timeout: 300000, stdio: 'inherit' });
  }
  if (!sh('python3 -c "import yaml"', 10000)) {
    execSync('pip install -q pyyaml', { timeout: 180000, stdio: 'inherit' });
  }
}

const tasks = await collectTasks();
console.log(`hostrix-auto: claimable links (${REWARD_HOURS.map(r => r + 'h').join('+')}) = ${tasks.length}`);
if (!tasks.length) {
  console.log('hostrix-auto: nothing to claim (cooldown or no link), done');
  process.exit(0);
}
if (!process.env.VPNGATE_SUB_URL) {
  console.error('hostrix-auto: VPNGATE_SUB_URL 未设置, 无法走住宅出口');
  process.exit(1);
}
ensureVpnDeps();

let claimed = 0;
for (const task of tasks) {
  let done = false;
  let link = task.link;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && !done; attempt++) {
    if (attempt > 1) {
      // 上一轮失败后链接可能已消耗/轮换, 直连重新取一条新鲜的
      try {
        const fresh = await collectTasks(task.account.line, task.serverUrl, task.reward);
        if (!fresh.length) {
          console.log(`hostrix-auto: no fresh ${task.reward}h link on retry (maybe already claimed), stop`);
          done = true; claimed++;
          break;
        }
        link = fresh[0].link;
      } catch (e) {
        console.log(`hostrix-auto: refresh link FAIL: ${String(e.message || e).slice(0, 120)}`);
        continue;
      }
    }
    mask(link);
    console.log(`hostrix-auto: claim ${task.reward}h attempt ${attempt}/${MAX_ATTEMPTS} setup vpngate`);
    const vpnCode = await runChild('python3', ['setup_vpngate.py'], {
      ...process.env,
      VPNGATE_OFFSET: String((Number(process.env.VPNGATE_OFFSET || 0) + attempt - 1) || 0),
    }, 300000);
    if (vpnCode !== 0) { console.log(`hostrix-auto: setup_vpngate exit=${vpnCode}`); continue; }
    const code = await runChild('xvfb-run',
      ['-a', '-s', '-screen 0 1280x800x24', 'node', 'hostrix.mjs'], {
        ...process.env,
        SHORT_LINK: link,
        HOSTRIX_ACCOUNT: task.account.line,
        EXPECT_REWARD_HOURS: task.reward,
        CLAIM: '1',
        CHROME_PATH: process.env.CHROME_PATH || '/usr/bin/google-chrome',
        HEADED: '1',
      }, 420000);
    console.log(`hostrix-auto: hostrix.mjs exit=${code}`);
    if (code === 0) { done = true; claimed++; }
  }
  if (!done) console.log(`hostrix-auto: ${task.reward}h FAILED after retries`);
}
console.log(`hostrix-auto: summary claimed ${claimed}/${tasks.length}`);
process.exit(claimed === tasks.length ? 0 : 2);
