// One-shot diagnostic: pick the first unclaimed srnky link, run resolve once, stop.
import { spawn } from 'node:child_process';

const API = 'https://api.pella.app';
const V = '__clerk_api_version=2025-11-10&_clerk_js_version=5.125.3';
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function login(email, password) {
  const base = { 'Content-Type': 'application/x-www-form-urlencoded', 'Origin': 'https://www.pella.app', 'Referer': 'https://www.pella.app/' };
  const lr = await fetch(`https://clerk.pella.app/v1/client/sign_ins?${V}`, { method: 'POST', headers: base,
    body: new URLSearchParams({ locale: 'zh-CN', identifier: email, password, strategy: 'password' }) });
  const ld = await lr.json();
  let token = ld.client?.sessions?.[0]?.last_active_token?.jwt;
  const sid = ld.response?.created_session_id || ld.client?.sessions?.[0]?.id;
  const cookie = (lr.headers.get('set-cookie') || '').match(/__client=([^;]+)/)?.[1];
  if (!token && sid) {
    const t = await fetch(`https://clerk.pella.app/v1/client/sessions/${sid}/tokens?${V}`, {
      method: 'POST', headers: { ...base, Cookie: cookie ? `__client=${cookie}` : '' }, body: '' });
    if (t.ok) token = (await t.json()).jwt;
  }
  return token || null;
}

const line = (process.env.PELLA_ACCOUNT || '').split('\n').map(s => s.trim()).filter(Boolean)[0] || '';
const [email, password] = line.split('-----').map(x => x.trim());
if (!email || !password) { console.error('PELLA_ACCOUNT missing'); process.exit(1); }
const token = await login(email, password);
if (!token) { console.error('login failed'); process.exit(1); }
const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Origin: 'https://pella.app', Referer: 'https://pella.app/' };
const data = await (await fetch(`${API}/user/servers`, { headers: H })).json();
const server = data?.servers?.[0];
const det = server ? await (await fetch(`${API}/server/detailed?id=${server.id}`, { headers: H })).json() : null;
const links = det?.renew_links || server?.renew_links || [];
const link = links.find(l => !l.claimed && /srnky\.com/i.test(l.link || ''))?.link;
if (!link) { console.log('no unclaimed srnky link'); process.exit(1); }
console.log('probe_one: srnky link selected');
const code = await new Promise(resolve => {
  const child = spawn(process.execPath, ['resolve.mjs'], { env: { ...process.env, SHORT_LINK: link }, stdio: 'inherit' });
  child.on('close', c => resolve(c ?? 1));
});
console.log(`probe_one: resolve exit=${code}`);
process.exit(code);
