// 第三方 bypass API 测试: bypass.vip (宣称支持 cuty.io)
// 环境变量: SHORT_LINK (必填, 逗号分隔多条)
const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
if (proxyUrl) {
  const { ProxyAgent, setGlobalDispatcher } = await import('undici');
  setGlobalDispatcher(new ProxyAgent(proxyUrl));
  console.log('proxy enabled');
}
const links = (process.env.SHORT_LINK || '').split(',').map(s => s.trim()).filter(Boolean);
if (!links.length) { console.error('SHORT_LINK 未设置'); process.exit(1); }

function maskDest(u) {
  try {
    const url = new URL(u);
    const parts = url.pathname.split('/').filter(Boolean)
      .map(p => p.length > 6 ? `${p.slice(0, 3)}***${p.slice(-3)}(len=${p.length})` : p);
    return `${url.origin}/${parts.join('/')}`;
  } catch { return String(u).slice(0, 60); }
}

for (const link of links) {
  console.log('\nlink host:', (() => { try { return new URL(link).hostname; } catch { return '?'; } })());
  const endpoints = [
    `https://api.bypass.vip/bypass?url=${encodeURIComponent(link)}`,
    `https://api.bypass.vip/bypass?url=${link}`,
  ];
  for (const ep of endpoints) {
    try {
      const r = await fetch(ep, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch {}
      const dest = json?.result || json?.destination || json?.data?.destination || null;
      console.log(`GET api.bypass.vip/bypass -> ${r.status}`,
        dest ? `DESTINATION ${maskDest(dest)}` : text.slice(0, 300));
      if (dest) {
        const id = dest.split('/renew/')[1]?.split(/[/?#]/)[0];
        if (id) console.log(`renewId len=${id.length} head=${id.slice(0, 3)} tail=${id.slice(-3)}`);
        break;
      }
    } catch (e) { console.log('bypass error:', e.message); }
  }
}
