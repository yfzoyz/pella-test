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
for (const acc of accounts) {
  const token = await login(acc.email, acc.password);
  console.log('login OK');
  const sr = await raw(token, 'GET', '/user/servers');
  const sid = sr.json?.servers?.[0]?.id || '';
  console.log('servers status', sr.status, 'count', sr.json?.servers?.length);
  const gets = ['/admin/audit','/admin/experiments','/admin/findings','/v1/servers',`/v1/servers/${sid}`,
    `/v1/servers/${sid}/files`,'/user/keys','/user/init','/user/info','/stats/nodes','/games/status'];
  for (const p of gets) {
    try {
      const r = await raw(token, 'GET', p);
      const keys = r.json && typeof r.json === 'object' ? Object.keys(r.json).slice(0,12).join(',') : '';
      const err = r.json?.detail?.code || r.json?.error || '';
      console.log(`ROUTE GET ${p.replace(sid,'<sid>')} -> ${r.status} keys=[${keys}] err=${err} len=${JSON.stringify(r.json||r.text||'').length}`);
    } catch (e) { console.log(`ROUTE GET ${p} -> fetchfail ${String(e).slice(0,80)}`); }
  }
  for (const [name,payload] of [
    ['initialize',{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'probe',version:'0'}}}],
    ['tools/list',{jsonrpc:'2.0',id:2,method:'tools/list',params:{}}],
  ]) {
    try {
      const r = await fetch(`${API}/mcp`, { method:'POST',
        headers:{...H(token),'Accept':'application/json, text/event-stream'}, body: JSON.stringify(payload) });
      const t = await r.text();
      const tools = [...t.matchAll(/"name":"([a-z_]+)"/g)].map(m=>m[1]).slice(0,40);
      console.log(`ROUTE MCP ${name} -> ${r.status} len=${t.length} names=[${[...new Set(tools)].join(',')}] head=${t.slice(0,160).replace(/\s+/g,' ')}`);
    } catch (e) { console.log(`ROUTE MCP ${name} -> fetchfail ${String(e).slice(0,80)}`); }
  }
}
