# pella-test

Pella 广告链自动领取 (GitHub Actions)。renewId 后端生成、只能走完广告链拿 destination,
`renew_links[].id` 是哈希不能直领, CF Workers 无浏览器也走不了链, 所以用 Actions 真浏览器走链。

## 定时自动领取 (默认开启)
- schedule: `17 */6 * * *` (UTC, 每 6 小时)
- 流程: setup_vpngate 连家宽节点 -> auto.mjs 断 VPN 直连登录 -> renew/update 刷新 ->
  detailed 筛 claimed=false -> 逐条重连 VPNGate 走链 (每条最多 3 次换节点) ->
  拿到 destination 后断 VPN 直连 POST /server/renew 领取 -> 汇总 claimed x/y
- 已领的自动跳过; 没有未领链接直接结束。

## Hostrix 自动续期 (CF Worker 定时 + Actions 走链)
- CF Worker 在 `hostrix_worker/` (参考 PellaFree Worker: 面板/`/run`/`/servers`/`scheduled`/TG)。
  每小时登录 Hostrix 查剩余时间/24h 冷却, 可领才触发本 workflow 的 `mode=hostrix-auto`。
- hostrix-auto: 直连登录取新鲜 24h cuty 链接 (href 每次渲染轮换) -> VPNGate 住宅出口
  headed Chrome 走链 -> 拦截 `/servers/{id}/renew/claim?t=...` (t 长 204) ->
  断 VPN 直连登录领取 -> 核验 `Next redemption` 冷却出现才算成功; 失败重试 3 次换节点+新链接。
- 冷却中直接结束不走链。只领 24h, 不动 32h。部署见 `hostrix_worker/README.md`。

## Secrets (Settings -> Secrets and variables -> Actions)
- `PELLA_ACCOUNT`: `email-----password` (多账号多行, 同 worker 的 ACCOUNT 格式)
- `HOSTRIX_ACCOUNT`: `email-----password` (多账号多行)
- `VPNGATE_SUB_URL`: VPNGate Mihomo 订阅地址 (openvpn/tcp 家宽节点)
- `NODE_LINK` (可选): sing-box 节点链接, egress=node 时用
- `CAPSOLVER_KEY` (可选): 不设则不用第三方代解

## 手动模式 (Run workflow)
- mode=auto: 立即跑一轮定时流程
- mode=resolve: 填 short_link 走单条广告链并领取 (egress 默认 vpngate, vpngate_offset 换节点)
- mode=probe: 转储 detailed / renew/update 原始结构
- mode=claim/bypass: 旧测试, 一般不用 (claim 模式带 REDEPLOY, 慎用)

## 关键实现点
- Turnstile iframe 在 shadow DOM: 用 page.frames() 找 challenges frame, boundingBox 坐标点复选框。
- brunhild.challenges.cloudflare.com 只有 AAAA: setup_vpngate.py 用 DoH 查 challenges IPv4
  并把 brunhild+challenges 钉 /etc/hosts, 否则 widget 不渲染。
- 领取登录经 VPNGate 隧道超时: 拿到 destination 后断 OpenVPN, runner 直连领取。
- srnky 容器 #captchaShortlink, 预填 token 字段长 97 不是真 token (<200 按无 token)。

## 注意
- 本仓库公开 => Actions 日志任何人可见。脚本打码: 邮箱、短链、renewId (add-mask, 只露长度/首尾)、
  hidden 字段只打名/长度。不要在日志里打印 secret。
- GitHub 公开仓库 schedule 在仓库 60 天无活动后会被自动停用, 偶尔推一次或手动跑一次即可。
