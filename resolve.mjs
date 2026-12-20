// 广告短链 headless 解析: 走 srnky/cuty 链, 拦截 destination, 提取 renewId
// 环境变量: SHORT_LINK (必填), CHROME_PATH (默认 google-chrome),
//           CLAIM=1 时不拦截, 让 /renew/<id> 页面自动领取 (需先登录态, 本脚本无登录态,
//           故 CLAIM 仅用于观察跳转; 真领取走 probe 的 token + POST /server/renew?id=)
// 注意: 公开仓库日志可见 -> renewId 打码输出 (长度/字符集/首尾), 完整值只写 ::add-mask:: 后
//       以 GitHub secret 形式遮蔽, 日志里显示 ***; 需要完整值时改私有仓库或本地跑
import puppeteer from 'puppeteer-core';

const link = process.env.SHORT_LINK;
if (!link) { console.error('SHORT_LINK 未设置'); process.exit(1); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const startHost = new URL(link).hostname.replace(/^www\./, '');

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage',
    '--disable-blink-features=AutomationControlled', '--lang=en-US',
    ...(process.env.PROXY_SERVER ? [`--proxy-server=${process.env.PROXY_SERVER}`] : [])]
});
const page = await browser.newPage();
await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
await page.setViewport({ width: 1280, height: 800 });

let destination = null;
await page.setRequestInterception(true);
page.on('request', req => {
  const u = req.url();
  // 拦截 pella renew 页: 记录 destination 后 abort, 避免自动领取
  if (/pella\.app\/renew\//.test(u) && process.env.CLAIM !== '1') {
    destination = u;
    req.abort().catch(() => {});
    return;
  }
  req.continue().catch(() => {});
});
page.on('response', r => {
  const loc = r.headers()['location'];
  if (loc && /pella\.app\/renew\//.test(loc)) destination = loc;
});
page.on('framenavigated', f => {
  if (f === page.mainFrame()) console.log('nav ->', f.url().slice(0, 120));
});

console.log('proxy:', process.env.PROXY_SERVER || 'direct');
console.log('start:', link);
try { await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 60000 }); }
catch (e) { console.log('goto:', e.message.slice(0, 120)); }

const deadline = Date.now() + 180000; // 最多 3 分钟走链
let step = 0;
while (!destination && Date.now() < deadline) {
  step++;
  await sleep(3000);
  const url = page.url();
  if (/pella\.app\/renew\//.test(url)) { destination = url; break; }
  // 关弹窗页
  for (const p of await browser.pages()) {
    if (p !== page) { console.log('close popup:', p.url().slice(0, 80)); await p.close().catch(() => {}); }
  }
  // 点 Continue / Get Link / Verify 等按钮 (可见且可点)
  const clicked = await page.evaluate(() => {
    const els = [...document.querySelectorAll('a, button, input[type=submit]')];
    const cand = els.filter(e => {
      const t = (e.innerText || e.value || '').trim().toLowerCase();
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && !e.disabled &&
        /continue|get link|verify|proceed|i am human|click here|next|unlock|go to/.test(t);
    });
    if (cand.length) { cand[0].click(); return (cand[0].innerText || cand[0].value || '').trim().slice(0, 40); }
    // ShrinkEarn 经典表单兜底
    const f = document.querySelector('#link-view form, form[action*="links"]');
    if (f) { HTMLFormElement.prototype.submit.call(f); return '(form submit)'; }
    return null;
  }).catch(() => null);
  const title = await page.title().catch(() => '');
  console.log(`step ${step} url=${url.slice(0, 100)} title=${title.slice(0, 60)} clicked=${clicked || '-'}`);
}

await browser.close();
if (destination) {
  const id = destination.split('/renew/')[1]?.split(/[/?#]/)[0] || '';
  console.log(`::add-mask::${id}`);
  console.log(`DESTINATION_FOUND host=${new URL(destination).hostname}`);
  console.log(`renewId len=${id.length} charset=${/^[0-9a-f-]+$/i.test(id) ? 'hex/uuid' : /^[A-Za-z0-9_-]+$/.test(id) ? 'base62/urlsafe' : 'other'} head=${id.slice(0, 2)} tail=${id.slice(-2)}`);
  console.log('完整 renewId 已 add-mask, 日志中不可见; 领取需 token 调 POST /server/renew?id=<renewId>');
} else {
  console.log('DESTINATION_NOT_FOUND (链未走完: 可能卡 Turnstile/计时/博客跳转)');
  process.exit(2);
}
