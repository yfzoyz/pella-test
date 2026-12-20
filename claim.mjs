// 直领测试: renew_links 每条带前端未用字段 id (64位hex), 猜测即 renewId
// 直接 POST /server/renew?id=<link.id> 跳过广告链领取, 对比领取前后 expiry/claimed
const API = 'https://api.pella.app';
const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
if (proxyUrl) {
  const { ProxyAgent, setGlobalDispatcher } = await import('undici');
  setGlobalDispatcher(new ProxyAgent(proxyUrl));
  console.log('proxy enabled');
}
const H = token => ({
  'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json',
  'Origin': 'https://www.pella.app', 'Referer': 'https://www.pella.app/',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
});
const maskId = id => id ? `${id.slice(0, 4)}***${id.slice(-4)}(len=${id.length})` : id;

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
  let sessionId = data.response?.created_session_id || data.client?.sessions?.[0]?.id;
  let token = data.client?.sessions?.[0]?.last_active_token?.jwt;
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
async function api(token, method, path, body, extraHeaders) {
  const r = await fetch(`${API}${path}`, {
    method, headers: { ...H(token), ...(extraHeaders || {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text: json ? undefined : text.slice(0, 500) };
}

const accounts = (process.env.PELLA_ACCOUNT || '').split('\n').map(s => s.trim())
  .filter(s => s.includes('-----'))
  .map(s => { const [email, password] = s.split('-----').map(x => x.trim()); return { email, password }; });
if (!accounts.length) { console.error('PELLA_ACCOUNT 未设置'); process.exit(1); }

for (const acc of accounts) {
  console.log(`\n=== ${acc.email.replace(/(.).+(@.+)/, '$1***$2')} ===`);
  const token = await login(acc.email, acc.password);
  console.log('login OK');
  const servers = (await api(token, 'GET', '/user/servers')).json?.servers || [];
  for (const server of servers) {
    console.log(`\nserver ${String(server.id).slice(0, 8)}... type=${server.type} status=${server.status} expiry=${server.expiry}`);
    if (process.env.REDEPLOY === '1') {
      const r = await fetch(`${API}/server/redeploy`, {
        method: 'POST',
        headers: { ...H(token), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ id: server.id }).toString()
      });
      console.log('redeploy ->', r.status, (await r.text()).slice(0, 200));
      await new Promise(r2 => setTimeout(r2, 15000));
      const det = (await api(token, 'GET', `/server/detailed?id=${server.id}`)).json;
      console.log(`after redeploy: status=${det?.status} expiry=${det?.expiry}`);
    }
    const links = server.renew_links || [];
    for (const l of links) {
      console.log(`link reward=${l.reward}h claimed=${l.claimed} id=${maskId(l.id)} host=${(() => { try { return new URL(l.link).hostname; } catch { return '?'; } })()}`);
      if (l.claimed || !l.id) { console.log('  skip'); continue; }
      const variants = [
        ['POST id + Referer /renew/<id>', () => api(token, 'POST', `/server/renew?id=${l.id}`, {},
          { Referer: `https://pella.app/renew/${l.id}`, Origin: 'https://pella.app' })],
        ['GET id', () => api(token, 'GET', `/server/renew?id=${l.id}`)],
        ['POST body {id}', () => api(token, 'POST', `/server/renew`, { id: l.id })],
        ['POST id=<serverId>', () => api(token, 'POST', `/server/renew?id=${server.id}`, {})],
        ['POST invalid id (diagnostic)', () => api(token, 'POST', `/server/renew?id=${'0'.repeat(64)}`, {})],
      ];
      for (const [name, fn] of variants) {
        const res = await fn();
        console.log(`  ${name} -> ${res.status}`, JSON.stringify(res.json ?? res.text).slice(0, 300));
        if (res.json?.success) { console.log('  >>> CLAIM SUCCESS via', name); break; }
        await new Promise(r => setTimeout(r, 800));
      }
    }
    const after = (await api(token, 'GET', `/server/detailed?id=${server.id}`)).json;
    console.log(`after: status=${after?.status} expiry=${after?.expiry}`);
    console.log('after renew_links:', JSON.stringify((after?.renew_links || [])
      .map(l => ({ reward: l.reward, claimed: l.claimed, id: maskId(l.id) }))));
  }
}
console.log('\nclaim 测试完成');
