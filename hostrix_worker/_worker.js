// _worker.js - Hostrix 自动续期脚本 (参考 PellaFree Worker 结构)
//
// 架构: CF Worker 负责面板 + 定时 + 登录 Hostrix 查剩余时间/冷却;
//       cuty 广告链要真浏览器 + 住宅出口过 Turnstile, Worker 内走不了,
//       所以发现 24h 可领时由 Worker 触发 GitHub Actions (mode=hostrix-auto)
//       去走链拦截 /renew/claim?t=... 并登录领取核验。
//
// 环境变量 (Settings -> Variables and Secrets):
//   PASSWORD        面板访问密码 (必填, 无默认值)
//   ACCOUNT         Hostrix 账号, 格式 email-----password, 多账号多行
//                   (也认 HOSTRIX_ACCOUNT, 与 GitHub Secret 同名)
//   GH_TOKEN        GitHub Token, 需对 GH_REPO 有 Actions 读写权限
//   GH_REPO         默认 yfzoyz/pella-test
//   GH_WORKFLOW     默认 pella-test.yml
//   GH_REF          默认 main
//   TG_BOT_TOKEN / TG_CHAT_ID  可选, Telegram 通知
// Cron: wrangler.toml 里每小时第 7 分钟触发一次 scheduled。

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const password = url.searchParams.get('pwd') || url.searchParams.get('password')
      || request.headers.get('x-password');

    if (url.pathname === '/' && !password) {
      return new Response(generateHTML(), {
        headers: { 'Content-Type': 'text/html; charset=utf-8' }
      });
    }
    if (url.pathname === '/health') {
      return jsonResponse({ success: true, message: 'ok' });
    }

    if (!env.PASSWORD) {
      return jsonResponse({ success: false, message: '未配置 PASSWORD 环境变量' }, 500);
    }
    if (password !== env.PASSWORD) {
      return jsonResponse({ success: false, message: '访问密码错误' }, 401);
    }

    if (url.pathname === '/' || url.pathname === '/run') {
      ctx.waitUntil(safeRun(() => main(env, 'manual')));
      return jsonResponse({ success: true, message: 'Hostrix 续期任务已触发，请查看 Telegram 通知或 /status' });
    }

    if (url.pathname === '/servers') {
      const data = await listServers(env);
      return jsonResponse({ success: true, accounts: data });
    }

    if (url.pathname === '/status') {
      const runs = await listRuns(env).catch(e => ({ error: e.message }));
      return jsonResponse({ success: !runs.error, runs });
    }

    return jsonResponse({ success: false, message: '未知路由' }, 404);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(safeRun(() => main(env, 'scheduled')));
  }
};

async function safeRun(fn) {
  try {
    await fn();
  } catch (error) {
    console.error('顶层执行异常:', error);
  }
}

// ==================== 主入口 ====================
async function main(env, trigger = 'scheduled') {
  console.log(`开始执行 Hostrix 自动续期 (${trigger})...`);
  const accounts = parseAccounts(env.ACCOUNT || env.HOSTRIX_ACCOUNT);
  if (accounts.length === 0) {
    await notify(env, '⚠️ Hostrix 自动续期\n\n未找到有效账号，请检查 ACCOUNT 变量\n\nHostrix Auto Renewal');
    return;
  }

  let states = [];
  let checkError = null;
  try {
    states = await listServers(env);
  } catch (e) {
    checkError = e.message;
    console.error('查服务器状态失败:', e);
  }

  const servers = states.flatMap(a => (a.servers || []).map(s => ({ email: a.email, ...s })));
  const claimable = servers.filter(s => s.reward24Available);
  const lines = ['📋 Hostrix 续期报告', ''];
  for (const s of servers) {
    lines.push(`[${s.name || 'server'}] ${s.paused ? 'Paused' : '有时间'} | 剩余: ${s.left || s.expiring || '未知'}` +
      (s.cooldown ? ` | 24h 冷却: ${s.cooldown}` : '') +
      (s.reward24Available ? ' | 24h 可领' : ''));
  }
  for (const a of states) if (a.error) lines.push(`❌ ${a.email}: ${a.error}`);
  if (checkError) lines.push(`❌ 状态检查失败: ${checkError}`);

  // 状态查不到时也触发 Actions 兜底检查; 查到且都在冷却则不触发, 省 Actions 次数
  const needDispatch = claimable.length > 0 || !!checkError || servers.length === 0;
  if (!needDispatch) {
    lines.push('', '续期: 24h 冷却中, 本轮不触发走链');
    console.log('24h 冷却中, 不触发 Actions');
    // 定时冷却轮次不发 TG, 避免每小时刷屏; 手动触发才回报
    if (trigger === 'manual') await notify(env, lines.join('\n') + '\n\nHostrix Auto Renewal');
    return;
  }

  try {
    const run = await dispatchWorkflow(env);
    lines.push('', run.skipped
      ? `续期: 已有 Actions 在跑, 跳过触发${run.url ? `\n${run.url}` : ''}`
      : `续期: ✅ 已触发 GitHub Actions 走链领取${run.url ? `\n${run.url}` : ''}`);
  } catch (e) {
    lines.push('', `续期: ❌ 触发 Actions 失败: ${e.message}`);
  }
  await notify(env, lines.join('\n') + '\n\nHostrix Auto Renewal');
}

// ==================== Hostrix 登录与状态 ====================
const HOSTRIX = 'https://hostrix.website';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

function cookieJarFrom(headers, jar = new Map()) {
  const raw = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [headers.get('set-cookie')].filter(Boolean);
  for (const line of raw) {
    // 一条 set-cookie 可能拼了多个 cookie; 只取每段开头的 name=value
    for (const part of String(line).split(/,(?=\s*[A-Za-z0-9_-]+=)/)) {
      const m = part.trim().match(/^([A-Za-z0-9_-]+)=([^;]*)/);
      if (m) jar.set(m[1], m[2]);
    }
  }
  return jar;
}
function cookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function hostrixLogin(account) {
  const jar = new Map();
  const loginPage = await fetch(`${HOSTRIX}/login?next=/dashboard`, {
    headers: { 'User-Agent': UA }, redirect: 'manual'
  });
  cookieJarFrom(loginPage.headers, jar);
  const html = await loginPage.text();

  // 通用表单解析: 取含 password 输入框的 form 的 action/method/hidden 字段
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

  const postUrl = new URL(action, `${HOSTRIX}/login`).toString();
  const resp = await fetch(postUrl, {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Origin': HOSTRIX,
      'Referer': `${HOSTRIX}/login?next=/dashboard`,
      'Cookie': cookieHeader(jar)
    },
    body: body.toString(),
    redirect: 'manual'
  });
  cookieJarFrom(resp.headers, jar);
  const location = resp.headers.get('location') || '';
  if (resp.status >= 300 && resp.status < 400 && /\/login/.test(location)) {
    throw new Error('登录失败 (被打回登录页)');
  }
  if (resp.status === 401 || resp.status === 403) {
    throw new Error(`登录失败: HTTP ${resp.status}`);
  }
  return jar;
}

async function hostrixGet(jar, path) {
  const resp = await fetch(`${HOSTRIX}${path}`, {
    headers: { 'User-Agent': UA, 'Cookie': cookieHeader(jar), 'Referer': `${HOSTRIX}/dashboard` },
    redirect: 'manual'
  });
  cookieJarFrom(resp.headers, jar);
  if (resp.status >= 300 && resp.status < 400 && /\/login/.test(resp.headers.get('location') || '')) {
    throw new Error('登录态失效 (跳转登录页)');
  }
  if (!resp.ok) throw new Error(`GET ${path} HTTP ${resp.status}`);
  return resp.text();
}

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

async function listServers(env) {
  const accounts = parseAccounts(env.ACCOUNT || env.HOSTRIX_ACCOUNT);
  const out = [];
  for (const account of accounts) {
    try {
      const jar = await hostrixLogin(account);
      const dashboard = await hostrixGet(jar, '/dashboard');
      const ids = new Set();
      for (const a of parseAnchors(dashboard)) {
        const m = a.href.match(/\/servers\/([A-Za-z0-9_-]{8,})(?:[/?#]|$)/);
        if (m && !/^(new|create)$/i.test(m[1])) ids.add(m[1]);
      }
      if (!ids.size && env.HOSTRIX_SERVER_ID) ids.add(env.HOSTRIX_SERVER_ID);
      const servers = [];
      for (const id of ids) {
        const page = await hostrixGet(jar, `/servers/${id}`);
        const text = htmlToText(page);
        const anchors = parseAnchors(page);
        const link24 = anchors.find(a => /add\s+24\s+hours/i.test(a.text));
        const link32 = anchors.find(a => /add\s+32\s+hours/i.test(a.text));
        servers.push({
          id,
          name: text.match(/^(.{0,40}?)\s+(?:Node\.js|Python|Java|Offline|Online)/)?.[1]?.trim() || null,
          paused: /free server is paused/i.test(text),
          left: text.match(/(\d+h left)/i)?.[1] || null,
          expiring: text.match(/expiring in ([^.]+)/i)?.[1]?.trim() || null,
          cooldown: text.match(/next redemption:\s*\(([^)]+)\)/i)?.[1]?.trim() || null,
          reward24Available: !!link24,
          reward32Available: !!link32
          // 不回传 cuty 链接原文: 链接每次渲染轮换, 且走链领取由 Actions 自己取新鲜链接
        });
      }
      out.push({ email: account.email, servers });
    } catch (e) {
      out.push({ email: account.email, error: e.message, servers: [] });
    }
  }
  return out;
}

// ==================== GitHub Actions 触发 ====================
function ghConfig(env) {
  return {
    repo: env.GH_REPO || 'yfzoyz/pella-test',
    workflow: env.GH_WORKFLOW || 'pella-test.yml',
    ref: env.GH_REF || 'main'
  };
}
function ghHeaders(env) {
  if (!env.GH_TOKEN) throw new Error('未配置 GH_TOKEN 环境变量');
  return {
    'Authorization': `Bearer ${env.GH_TOKEN}`,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'hostrix-renew-worker'
  };
}

async function listRuns(env) {
  const { repo, workflow } = ghConfig(env);
  const resp = await fetch(
    `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/runs?per_page=5`,
    { headers: ghHeaders(env) });
  if (!resp.ok) throw new Error(`GitHub runs HTTP ${resp.status}`);
  const data = await resp.json();
  return (data.workflow_runs || []).map(r => ({
    id: r.id, status: r.status, conclusion: r.conclusion,
    created_at: r.created_at, url: r.html_url
  }));
}

async function dispatchWorkflow(env) {
  const { repo, workflow, ref } = ghConfig(env);
  // 已有 run 在排队/运行就不重复触发
  const runs = await listRuns(env).catch(() => []);
  const active = runs.find(r => r.status === 'queued' || r.status === 'in_progress');
  if (active) return { skipped: true, url: active.url };

  const resp = await fetch(
    `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
      method: 'POST',
      headers: { ...ghHeaders(env), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ref,
        inputs: {
          mode: 'hostrix-auto',
          short_link: '',
          do_update: false,
          use_proxy: true,
          egress: 'vpngate',
          vpngate_offset: '0'
        }
      })
    });
  if (resp.status !== 204) {
    const detail = (await resp.text().catch(() => '')).slice(0, 200);
    throw new Error(`GitHub dispatch HTTP ${resp.status} ${detail}`);
  }
  await delay(3000);
  const after = await listRuns(env).catch(() => []);
  return { skipped: false, url: after[0]?.url || null };
}

// ==================== Telegram ====================
async function notify(env, text) {
  console.log(text);
  if (env.TG_BOT_TOKEN && env.TG_CHAT_ID) await sendTG(env, text);
}
async function sendTG(env, text) {
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TG_CHAT_ID, text })
    });
    const data = await response.json();
    if (!data.ok) console.error('Telegram API 错误:', JSON.stringify(data));
  } catch (error) {
    console.error('Telegram 发送异常:', error);
  }
}

// ==================== 公共函数 ====================
function parseAccounts(accountStr) {
  if (!accountStr) return [];
  return accountStr
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && line.includes('-----'))
    .map(line => {
      const [email, password] = line.split('-----').map(s => s.trim());
      return { email, password };
    })
    .filter(acc => acc.email && acc.password);
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
}

// ==================== 前端 HTML ====================
function generateHTML() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Hostrix 管理面板</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:linear-gradient(135deg,#0f0c29,#302b63,#24243e);min-height:100vh;display:flex;justify-content:center;align-items:center;color:#fff}
.container{background:rgba(255,255,255,0.05);backdrop-filter:blur(20px);border:1px solid rgba(255,255,255,0.1);border-radius:20px;padding:40px;width:420px;max-width:90vw;box-shadow:0 25px 50px rgba(0,0,0,0.3)}
.logo{text-align:center;margin-bottom:30px}
.logo h1{font-size:28px;background:linear-gradient(90deg,#667eea,#764ba2);-webkit-background-clip:text;-webkit-text-fill-color:transparent;margin-bottom:5px}
.logo p{color:rgba(255,255,255,0.5);font-size:14px}
.input-group{margin-bottom:20px}
.input-group label{display:block;margin-bottom:8px;font-size:14px;color:rgba(255,255,255,0.7)}
.input-group input{width:100%;padding:12px 16px;border:1px solid rgba(255,255,255,0.15);border-radius:12px;background:rgba(255,255,255,0.08);color:#fff;font-size:15px;outline:none;transition:border-color 0.3s}
.input-group input:focus{border-color:#667eea}
.input-group input::placeholder{color:rgba(255,255,255,0.3)}
.btn-group{display:flex;gap:12px;margin-top:25px}
.btn{flex:1;padding:14px;border:none;border-radius:12px;font-size:15px;font-weight:600;cursor:pointer;transition:all 0.3s;display:flex;align-items:center;justify-content:center;gap:8px}
.btn-renew{background:linear-gradient(135deg,#667eea,#764ba2);color:#fff}
.btn-renew:hover{transform:translateY(-2px);box-shadow:0 8px 25px rgba(102,126,234,0.4)}
.btn:disabled{opacity:0.5;cursor:not-allowed;transform:none!important}
.result{margin-top:20px;padding:14px;border-radius:12px;font-size:14px;display:none;word-break:break-all}
.result.success{background:rgba(72,199,142,0.15);border:1px solid rgba(72,199,142,0.3);color:#48c78e}
.result.error{background:rgba(245,87,108,0.15);border:1px solid rgba(245,87,108,0.3);color:#f5576c}
.divider{height:1px;background:rgba(255,255,255,0.1);margin:25px 0}
.section-title{font-size:13px;color:rgba(255,255,255,0.4);text-transform:uppercase;letter-spacing:1px;margin-bottom:15px}
</style>
</head>
<body>
<div class="container">
  <div class="logo">
    <h1>🚀 Hostrix</h1>
    <p>自动续期管理面板</p>
  </div>
  <div class="input-group">
    <label>🔑 访问密码</label>
    <input type="password" id="pwd" placeholder="请输入密码" autocomplete="off">
  </div>
  <div class="divider"></div>
  <div class="section-title">续期操作</div>
  <div class="btn-group">
    <button class="btn btn-renew" onclick="doRun()">📋 执行续期</button>
  </div>
  <div class="divider"></div>
  <div class="section-title">服务器列表</div>
  <div class="btn-group">
    <button class="btn btn-renew" onclick="loadServers()">🖥 查询服务器</button>
  </div>
  <div id="servers" style="margin-top:16px;font-size:13px;line-height:1.7;word-break:break-all"></div>
  <div class="divider"></div>
  <div class="section-title">Actions 运行记录</div>
  <div class="btn-group">
    <button class="btn btn-renew" onclick="loadRuns()">⚙️ 查询 Runs</button>
  </div>
  <div id="runs" style="margin-top:16px;font-size:13px;line-height:1.7;word-break:break-all"></div>
  <div class="result" id="result"></div>
</div>
<script>
function pwd(){return document.getElementById('pwd').value.trim()}
async function doRun(){
  if(!pwd()){showResult('请输入访问密码',false);return}
  try{
    const res=await fetch('/run?pwd='+encodeURIComponent(pwd()));
    const data=await res.json();
    showResult(data.message,data.success);
  }catch(e){showResult('请求失败: '+e.message,false)}
}
async function loadServers(){
  if(!pwd()){showResult('请输入访问密码',false);return}
  const box=document.getElementById('servers'); box.textContent='查询中...';
  try{
    const res=await fetch('/servers?pwd='+encodeURIComponent(pwd()));
    const data=await res.json();
    if(!data.success){box.textContent=data.message||'查询失败';return}
    let html='';
    for(const acc of data.accounts){
      html+='<div style="opacity:.6">'+acc.email+'</div>';
      if(acc.error) html+='<div>❌ '+acc.error+'</div>';
      for(const sv of acc.servers){
        html+='<div><b>'+(sv.name||sv.id)+'</b> | '+(sv.paused?'Paused':'有时间')+' | 剩余: '+(sv.left||sv.expiring||'未知');
        if(sv.cooldown) html+='<br>24h 冷却: '+sv.cooldown;
        html+='<br>24h: '+(sv.reward24Available?'✅可领':'冷却中')+' | 32h: '+(sv.reward32Available?'✅可领':'冷却中')+'</div>';
      }
      if(!acc.servers.length && !acc.error) html+='<div>暂无服务器</div>';
    }
    box.innerHTML=html||'暂无数据';
  }catch(e){box.textContent='请求失败: '+e.message}
}
async function loadRuns(){
  if(!pwd()){showResult('请输入访问密码',false);return}
  const box=document.getElementById('runs'); box.textContent='查询中...';
  try{
    const res=await fetch('/status?pwd='+encodeURIComponent(pwd()));
    const data=await res.json();
    if(!data.success){box.textContent='查询失败';return}
    box.innerHTML=data.runs.map(r=>'<div>#'+r.id+' '+r.status+(r.conclusion?' / '+r.conclusion:'')+'<br><a href="'+r.url+'" target="_blank" style="color:#8ab4ff">'+r.created_at+'</a></div>').join('')||'暂无记录';
  }catch(e){box.textContent='请求失败: '+e.message}
}
function showResult(msg,success){
  const el=document.getElementById('result');
  el.textContent=msg;
  el.className='result '+(success?'success':'error');
  el.style.display='block';
}
document.getElementById('pwd').addEventListener('keydown',function(e){
  if(e.key==='Enter')doRun();
});
</script>
</body>
</html>`;
}
