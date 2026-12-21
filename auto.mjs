// 定时自动领取: 登录拿未领短链 -> 逐条 VPNGate 走链 -> 断 VPN 直连领取
// 前置: workflow 已跑 setup_vpngate.py 连上一个节点 (config 在 /tmp/vpngate/client.ovpn)
// 公开仓库: 短链/renewId 全部 add-mask, 日志只打 host/reward/claimed/expiry
import { spawn, execSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const API = 'https://api.pella.app';
const V = '__clerk_api_version=2025-11-10&_clerk_js_version=5.125.3';
const MAX_ATTEMPTS = Number(process.env.ATTEMPTS || 3);
const EGRESS = process.env.EGRESS || 'vpngate';

function sh(cmd, timeout = 20000) {
  try { execSync(cmd, { timeout, stdio: 'pipe' }); return true; }
  catch { return false; }
}

async function login(email, password) {
  const base = { 'Content-Type': 'application/x-www-form-urlencoded', 'Origin': 'https://www.pella.app', 'Referer': 'https://www.pella.app/' };
  const lr = await fetch(`https://clerk.pella.app/v1/client/sign_ins?${V}`, { method: 'POST', headers: base,
    body: new URLSearchParams({ locale: 'zh-CN', identifier: email, password, strategy: 'password' }) });
  const ld = await lr.json().catch(() => ({}));
  let token = ld.client?.sessions?.[0]?.last_active_token?.jwt;
  const sessionId = ld.response?.created_session_id || ld.client?.sessions?.[0]?.id;
  const cookie = (lr.headers.get('set-cookie') || '').match(/__client=([^;]+)/)?.[1];
  if (!token && sessionId) {
    const t = await fetch(`https://clerk.pella.app/v1/client/sessions/${sessionId}/tokens?${V}`,
      { method: 'POST', headers: { ...base, Cookie: cookie ? `__client=${cookie}` : '' }, body: '' });
    if (t.ok) token = (await t.json()).jwt;
  }
  return token || null;
}

async function collectLinks() {
  // 领取/登录经 VPNGate 隧道会超时, 先断 VPN 直连拿链接
  if (EGRESS === 'vpngate') sh('sudo pkill -x openvpn || true', 15000);
  await sleep(3000);
  const lines = (process.env.PELLA_ACCOUNT || '').split('\n').map(s => s.trim()).filter(Boolean);
  const tasks = [];
  for (const line of lines) {
    const [email, password] = line.split('-----').map(x => x.trim());
    if (!email || !password) { console.log('auto: account line format bad, skip'); continue; }
    let token = null;
    for (let i = 1; i <= 3 && !token; i++) {
      token = await login(email, password).catch(() => null);
      if (!token) await sleep(5000);
    }
    if (!token) { console.log('auto: login FAIL for one account'); continue; }
    const H = { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json', 'Origin': 'https://pella.app', 'Referer': 'https://pella.app/' };
    const data = await (await fetch(`${API}/user/servers`, { headers: H })).json().catch(() => null);
    for (const srv of (data?.servers || [])) {
      // 24h 内重复 update 返回 not allowed, 无害; 到点则刷新出新链接
      const up = await fetch(`${API}/server/renew/update?id=${srv.id}`, { method: 'POST', headers: H, body: '{}' }).catch(() => null);
      console.log(`auto: server status=${srv.status} expiry=${srv.expiry} renew/update=${up ? up.status : 'ERR'}`);
      const det = await (await fetch(`${API}/server/detailed?id=${srv.id}`, { headers: H })).json().catch(() => null);
      const links = det?.renew_links || det?.server?.renew_links || srv.renew_links || [];
      for (const l of links) {
        console.log(`auto: link host=${safeHost(l.link)} reward=${l.reward} claimed=${l.claimed}`);
        if ((!l.claimed || process.env.INCLUDE_CLAIMED === '1') && l.link) tasks.push({ link: l.link, reward: l.reward, accountLine: line, id: l.id || '', serverId: srv.id });
      }
    }
  }
  return tasks;
}

function safeHost(u) { try { return new URL(u).hostname; } catch { return '?'; } }

async function ensureVpn(attempt) {
  if (EGRESS !== 'vpngate') { console.log('auto: egress=' + EGRESS + ' proxy=' + (process.env.PROXY_SERVER || 'direct')); return true; }
  // attempt 1 用 workflow 已连节点对应的 config 重连; 后续 attempt 重跑 setup 换节点
  if (attempt > 1 && process.env.VPNGATE_SUB_URL) {
    console.log(`auto: re-run setup_vpngate for a fresh node (attempt ${attempt})`);
    const ok = await runChild('python3', ['setup_vpngate.py'], process.env, 240000);
    if (ok === 0) return true;
    console.log('auto: setup_vpngate re-run failed, fall back to saved config');
  }
  if (!existsSync('/tmp/vpngate/client.ovpn')) { console.log('auto: no vpngate config saved'); return false; }
  sh('sudo pkill -x openvpn || true', 15000);
  await sleep(2000);
  sh('sudo truncate -s 0 /tmp/vpngate/openvpn.log || true');
  const started = sh('sudo openvpn --config /tmp/vpngate/client.ovpn --daemon --log /tmp/vpngate/openvpn.log --writepid /tmp/vpngate/openvpn.pid', 20000);
  if (!started) return false;
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const log = existsSync('/tmp/vpngate/openvpn.log') ? readFileSync('/tmp/vpngate/openvpn.log', 'utf8') : '';
    if (log.includes('Initialization Sequence Completed')) { console.log('auto: vpngate reconnected'); return true; }
    if (log.includes('AUTH_FAILED')) return false;
    await sleep(2000);
  }
  console.log('auto: vpngate reconnect timeout');
  return false;
}

function runChild(cmd, args, env, timeoutMs) {
  return new Promise(resolve => {
    const child = spawn(cmd, args, { env, stdio: 'inherit', detached: true });
    const timer = setTimeout(() => { console.log(`auto: child timeout ${timeoutMs}ms, kill`); try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); resolve(1); });
    child.on('close', code => { clearTimeout(timer); resolve(code ?? 1); });
  });
}

const tasks = await collectLinks();
console.log(`auto: unclaimed links = ${tasks.length}`);
if (!tasks.length) { console.log('auto: nothing to claim, done'); process.exit(0); }

let claimed = 0;
for (const task of tasks) {
  console.log(`::add-mask::${task.link}`);
  if (task.id) console.log(`::add-mask::${task.id}`);
  let done = false;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && !done; attempt++) {
    console.log(`auto: claim host=${safeHost(task.link)} reward=${task.reward} attempt ${attempt}/${MAX_ATTEMPTS}`);
    if (!(await ensureVpn(attempt))) { console.log('auto: vpn not ready'); continue; }
    const code = await runChild('xvfb-run', ['-a', '-s', '-screen 0 1280x800x24', 'node', 'resolve.mjs'], {
      ...process.env,
      SHORT_LINK: task.link,
      LINK_ID: task.id || '',
      SERVER_ID: task.serverId || '',
      CLAIM: process.env.CLAIM ?? '1',
      IS_PROXY: EGRESS,
      PELLA_ACCOUNT: task.accountLine,
      CHROME_PATH: process.env.CHROME_PATH || '/usr/bin/google-chrome',
      HEADED: '1',
      STEALTH: '1',
      UA_SPOOF: '1',
    }, 360000);
    console.log(`auto: resolve exit=${code}`);
    if (code === 0) { done = true; claimed++; }
  }
  if (!done) console.log(`auto: FAILED host=${safeHost(task.link)} reward=${task.reward} after ${MAX_ATTEMPTS} attempts`);
}
console.log(`auto: summary claimed ${claimed}/${tasks.length}`);
process.exit(claimed === tasks.length ? 0 : 2);
