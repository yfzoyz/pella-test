
// Hidden-interface probe: (1) scan ALL frontend chunks for api paths/renew,
// (2) authenticated GET/OPTIONS candidate routes on api.pella.app.
// Read-only: no renew/update, no claim with real id.
const API = 'https://api.pella.app';
const V = '__clerk_api_version=2025-11-10&_clerk_js_version=5.125.3';

// ---- 1) chunk scan ----
const manifest = await (await fetch('https://www.pella.app/asset-manifest.json')).json();
const jsFiles = Object.values(manifest.files || {}).filter(p => p.endsWith('.js'));
console.log('CHUNKSCAN files=' + jsFiles.length);
const pathRe = /["'`](\/(?:server|user|billing|stats|admin|renew|claim|credits|auth|api)[A-Za-z0-9_\-.\/:${}]*)/g;
const allPaths = new Map();
let renewHits = 0;
for (const p of jsFiles) {
  let text = '';
  try { text = await (await fetch('https://www.pella.app' + p)).text(); } catch { continue; }
  for (const m of text.matchAll(pathRe)) {
    const path = m[1].replace(/\$\{[^}]*\}/g, ':param');
    if (!allPaths.has(path)) allPaths.set(path, p.split('/').pop());
  }
  const hits = [...text.matchAll(/renew/gi)].length;
  if (hits) { renewHits += hits; console.log('CHUNKSCAN renewHits file=' + p.split('/').pop() + ' count=' + hits); }
}
console.log('CHUNKSCAN totalRenewHits=' + renewHits);
for (const [path, file] of [...allPaths.entries()].sort()) {
  console.log('APIPATH ' + path + '  (' + file + ')');
}

// ---- 2) authenticated candidate routes ----
const line = (process.env.PELLA_ACCOUNT || '').split('\n')[0].trim();
const [email, password] = line.split('-----').map(x => x.trim());
let token = null, serverId = '';
if (email && password) {
  const base = { 'Content-Type': 'application/x-www-form-urlencoded', 'Origin': 'https://www.pella.app', 'Referer': 'https://www.pella.app/' };
  const lr = await fetch(`https://clerk.pella.app/v1/client/sign_ins?${V}`, {
    method: 'POST', headers: base,
    body: new URLSearchParams({ locale: 'zh-CN', identifier: email, password, strategy: 'password' }) });
  const ld = await lr.json().catch(() => ({}));
  token = ld.client?.sessions?.[0]?.last_active_token?.jwt;
  const sessionId = ld.response?.created_session_id || ld.client?.sessions?.[0]?.id;
  const cookie = (lr.headers.get('set-cookie') || '').match(/__client=([^;]+)/)?.[1];
  if (!token && sessionId) {
    const t = await fetch(`https://clerk.pella.app/v1/client/sessions/${sessionId}/tokens?${V}`, {
      method: 'POST', headers: { ...base, Cookie: cookie ? `__client=${cookie}` : '' }, body: '' });
    if (t.ok) token = (await t.json()).jwt;
  }
}
console.log('APIPROBE login=' + (token ? 'OK' : 'FAIL'));
const H = token ? { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json',
  'Origin': 'https://pella.app', 'Referer': 'https://pella.app/' } : {};
if (token) {
  const data = await (await fetch(`${API}/user/servers`, { headers: H })).json().catch(() => null);
  serverId = data?.servers?.[0]?.id || '';
  console.log('APIPROBE serverFound=' + !!serverId);
}
const candidates = [
  '/', '/health', '/openapi.json', '/swagger.json', '/docs', '/redoc',
  '/.well-known/openapi.json', '/server/renew', '/server/renew/update',
  `/server/renew/generate?id=${serverId}`, `/server/renew/create?id=${serverId}`,
  `/server/renew/link?id=${serverId}`, `/server/renew/links?id=${serverId}`,
  `/server/renew/status?id=${serverId}`, '/server/renew/claim?id=invalid',
  '/user/renew', '/user/renew/links', '/user/claim', '/admin/servers',
  '/server/renew/history', `/server/renew/info?id=${serverId}`,
];
for (const path of candidates) {
  try {
    const r = await fetch(API + path, { headers: H, redirect: 'manual' });
    const text = (await r.text()).replace(/\s+/g, ' ').slice(0, 160);
    console.log(`APIPROBE GET ${path.split('?')[0]} -> ${r.status} ${text}`);
  } catch (e) {
    console.log(`APIPROBE GET ${path.split('?')[0]} -> ERR ${String(e).slice(0, 80)}`);
  }
}
for (const path of ['/server/renew', '/server/renew/update', '/user/servers']) {
  try {
    const r = await fetch(API + path, { method: 'OPTIONS', headers: {
      ...H, 'Access-Control-Request-Method': 'POST', 'Origin': 'https://pella.app' } });
    console.log(`APIPROBE OPTIONS ${path} -> ${r.status} allow=${r.headers.get('allow') || '-'} acam=${r.headers.get('access-control-allow-methods') || '-'}`);
  } catch (e) {
    console.log(`APIPROBE OPTIONS ${path} -> ERR ${String(e).slice(0, 80)}`);
  }
}
// error-shape diagnostic with invalid id only
if (token) {
  const r = await fetch(`${API}/server/renew?id=${'0'.repeat(64)}`, { method: 'POST', headers: H, body: '{}' });
  console.log(`APIPROBE POST /server/renew?id=<invalid64> -> ${r.status} ${(await r.text()).replace(/\s+/g, ' ').slice(0, 200)}`);
}
console.log('HIDDEN_PROBE_DONE');
