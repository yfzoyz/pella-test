# Hostrix 自动续期 (CF Worker + GitHub Actions)

参考 PellaFree Worker 的结构: 面板 + `/run` + `/servers` + `scheduled` 定时 + Telegram 通知。

## 为什么不是纯 Worker

Hostrix 续期要走 cuty 广告链, 链上有 Cloudflare Turnstile。Worker 里没有浏览器,
出口也是机房 IP, 过不了验证。所以分工是:

- **CF Worker**: 每小时定时登录 Hostrix 查剩余时间/24h 冷却; 可领时触发
  GitHub Actions; 面板手动触发/查服务器/查 runs; Telegram 通知。
- **GitHub Actions** (`mode=hostrix-auto`): 直连登录取新鲜 24h cuty 链接 ->
  VPNGate 住宅出口 + headed Chrome 走链 -> 拦截
  `/servers/{id}/renew/claim?t=...` -> 断 VPN 直连登录领取 -> 核验
  `Next redemption` 冷却出现才算成功。失败最多重试 3 次 (换节点 + 取新链接)。

只领 24h, 不动 32h。

## 部署 Worker

```bash
cd hostrix_worker
npx wrangler deploy
npx wrangler secret put PASSWORD      # 面板访问密码
npx wrangler secret put ACCOUNT       # email-----password, 多账号多行
npx wrangler secret put GH_TOKEN      # 对 yfzoyz/pella-test 有 Actions 读写
npx wrangler secret put TG_BOT_TOKEN  # 可选
npx wrangler secret put TG_CHAT_ID    # 可选
```

也可以在 Cloudflare 面板新建 Worker, 把 `_worker.js` 全文粘进去,
在 Settings 里加 Cron Trigger `7 * * * *` 和上面的变量。

GH_TOKEN 权限: fine-grained token 给仓库 `yfzoyz/pella-test` 的
Actions Read and write (+ Metadata Read); classic token 需要 `workflow` scope。

## GitHub 仓库 Secrets (Actions 侧, 已有)

- `HOSTRIX_ACCOUNT`: `email-----password`
- `VPNGATE_SUB_URL`: VPNGate 订阅地址

## 路由

- `GET /` 面板
- `GET /run?pwd=xxx` 手动触发一轮
- `GET /servers?pwd=xxx` 查服务器剩余时间/冷却 (不回传 cuty 链接原文)
- `GET /status?pwd=xxx` 最近 5 次 Actions runs
- `GET /health` 健康检查
