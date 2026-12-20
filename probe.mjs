// Pella renewId 泄漏探针 (GitHub Actions 版)
// 环境变量: PELLA_ACCOUNT = "email-----password" (多行多个账号, 同 worker 的 ACCOUNT 格式)
//           DO_UPDATE=1 时额外 POST renew/update 并转储响应体
// 注意: 公开仓库的 Actions 日志任何人可见 -> renewId 只输出长度/字符集/首尾2位, 短链打码
const API = 'https://api.pella.app';
// 代理: setup_proxy.sh 写入 HTTPS_PROXY=http://127.0.0.1:1081 (sing-box http 入站)
const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
if (proxyUrl) {
  const { ProxyAgent, setGlobalDispatcher } = await import('undici');
  setGlobalDispatcher(new ProxyAgent(proxyUrl));
  console.log('proxy enabled:', proxyUrl.replace(/\/\/.*@/, '//***@'));
} else {
  console.log('proxy: direct');
}
const H = token => ({
  'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json',
  'Origin': 'https://www.pella.app', 'Referer': 'https://www.pella.app/',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
});

function maskUrl(u) {
  try {
    const url = new URL(u);
    const parts = url.pathname.split('/').filter(Boolean)
      .map(p => p.length > 4 ? `${p.slice(0, 2)}***${p.slice(-2)}(len=${p.length})` : p);
    return `${url.origin}/${parts.join('/')}`;
  } catch { return String(u).slice(0, 40); }
}
function describeId(id) {
  const s = String(id);
  const charset = /^[0-9a-f-]+$/i.test(s) ? 'hex/uuid-like'
    : /^[0-9]+$/.test(s) ? 'numeric'
    : /^[A-Za-z0-9_-]+$/.test(s) ? 'base62/urlsafe' : 'other';
  return `len=${s.length} charset=${charset} head=${s.slice(0, 2)} tail=${s.slice(-2)}`;
}
// 递归扫描: 全部键名 + 含 renew 的键值 + 含 /renew/ 的字符串
function scan(obj, acc = { keys: new Set(), hits: [] }, path = '$') {
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      acc.keys.add(k);
      if (/renew/i.test(k) && typeof v !== 'object') acc.hits.push(`${path}.${k} = ${v}`);
      scan(v, acc, `${path}.${k}`);
    }
  } else if (typeof obj === 'string' && obj.includes('/renew/')) {
    const id = obj.split('/renew/')[1]?.split(/[/?#]/)[0];
    acc.hits.push(`${path} = ${maskUrl(obj)}  renewId[${describeId(id)}]`);
  }
  return acc;
}

async function login(email, password) {
  const V = '__clerk_api_version=2025-11-10&_clerk_js_version=5.125.3';
  const base = { 'Content-Type': 'application/x-www-form-urlencoded',
    'Origin': 'https://www.pella.app', 'Referer': 'https://www.pella.app/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' };
  const r = await fetch(`https://clerk.pella.app/v1/client/sign_ins?${V}`, {
    method: 'POST', headers: base,
    body: new URLSearchParams({ locale: 'zh-CN', identifier: email, password, strategy: 'password' })
  });
  if (!r.ok) throw new Error(`login HTTP ${r.status}`);
  const data = await r.json();
  let sessionId = data.response?.created_session_id;
  let token = data.client?.sessions?.[0]?.last_active_token?.jwt;
  sessionId = sessionId || data.client?.sessions?.[0]?.id;
  const cookie = (r.headers.get('set-cookie') || '').match(/__client=([^;]+)/)?.[1];
  if (!token && sessionId) {
    const t = await fetch(`https://clerk.pella.app/v1/client/sessions/${sessionId}/tokens?${V}`, {
      method: 'POST', headers: { ...base, Cookie: cookie ? `__client=${cookie}` : '' }, body: ''
    });
    if (t.ok) token = (await t.json()).jwt;
  }
  if (!token) throw new Error('login ok but no token');
  return token;
}

async function raw(token, method, path, body) {
  const r = await fetch(`${API}${path}`, {
    method, headers: H(token), body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text: json ? undefined : text.slice(0, 1000) };
}

const accounts = (process.env.PELLA_ACCOUNT || '').split('\n').map(s => s.trim())
  .filter(s => s.includes('-----'))
  .map(s => { const [email, password] = s.split('-----').map(x => x.trim()); return { email, password }; });
if (!accounts.length) { console.error('PELLA_ACCOUNT secret 未设置或格式不对 (email-----password)'); process.exit(1); }

for (const acc of accounts) {
  console.log(`\n=== 账号 ${acc.email.replace(/(.).+(@.+)/, '$1***$2')} ===`);
  const token = await login(acc.email, acc.password);
  console.log('login OK');

  const ud = await raw(token, 'GET', '/user/detailed');
  console.log(`\n[user/detailed] status=${ud.status}`);
  if (ud.json) {
    const s = scan(ud.json);
    console.log('keys:', [...s.keys].join(', '));
    console.log('renew hits:', s.hits.length ? '\n  ' + s.hits.join('\n  ') : '(none)');
    if (ud.json.credits_links) console.log('credits_links:', JSON.stringify(
      ud.json.credits_links.map(l => ({ ...l, link: maskUrl(l.link || ''), id: l.id ? `${String(l.id).slice(0,4)}***${String(l.id).slice(-4)}(len=${String(l.id).length})` : l.id })), null, 1));
  }

  const serversResp = await raw(token, 'GET', '/user/servers');
  console.log(`\n[user/servers] status=${serversResp.status}`);
  if (serversResp.json) {
    const s = scan(serversResp.json);
    console.log('renew hits:', s.hits.length ? '\n  ' + s.hits.join('\n  ') : '(none)');
  }

  for (const server of (serversResp.json?.servers || [])) {
    console.log(`\n--- server ${String(server.id).slice(0, 8)}... type=${server.type} status=${server.status} expiry=${server.expiry}`);
    console.log('renew_links in /user/servers:', JSON.stringify(
      (server.renew_links || []).map(l => ({ ...l, link: maskUrl(l.link || ''), id: l.id ? `${String(l.id).slice(0,4)}***${String(l.id).slice(-4)}(len=${String(l.id).length})` : l.id }))));
    if (process.env.DO_UPDATE === '1') {
      const up = await raw(token, 'POST', `/server/renew/update?id=${server.id}`, {});
      console.log(`[renew/update] status=${up.status} body=`, up.json ? JSON.stringify(up.json).slice(0, 2000) : up.text);
      if (up.json) { const s = scan(up.json); console.log('update renew hits:', s.hits.length ? '\n  ' + s.hits.join('\n  ') : '(none)'); }
    }
    const det = await raw(token, 'GET', `/server/detailed?id=${server.id}`);
    console.log(`[server/detailed] status=${det.status}`);
    if (det.json) {
      const s = scan(det.json);
      console.log('keys:', [...s.keys].join(', '));
      console.log('renew hits:', s.hits.length ? '\n  ' + s.hits.join('\n  ') : '(none)');
      console.log('renew_links raw (link 打码, 其余字段原样):');
      console.log(JSON.stringify((det.json.renew_links || [])
        .map(l => ({ ...l, link: maskUrl(l.link || ''), id: l.id ? `${String(l.id).slice(0,4)}***${String(l.id).slice(-4)}(len=${String(l.id).length})` : l.id })), null, 1));
      const extraKeys = new Set();
      for (const l of (det.json.renew_links || []))
        for (const k of Object.keys(l)) if (!['link', 'claimed', 'reward'].includes(k)) extraKeys.add(k);
      console.log(extraKeys.size
        ? `>>> 发现前端未用字段: ${[...extraKeys].join(', ')}  <-- 重点看上面原样输出`
        : '>>> renew_links 只有 link/claimed/reward, 无字段泄漏');
    }
  }
}
console.log('\n探针完成');
