# pella-test

Pella renewId / 广告链测试 (GitHub Actions)

## 准备
1. 仓库 Settings -> Secrets and variables -> Actions -> New repository secret
   - Name: `PELLA_ACCOUNT`
   - Value: `email-----password` (多账号多行, 同 worker 的 ACCOUNT 格式)
2. Actions 页 -> pella-test -> Run workflow
   - mode=probe: 转储 detailed / renew/update / user/detailed 原始结构, 查 renewId 字段泄漏
   - mode=resolve: 填 short_link, headless 走广告链拦截 destination 提取 renewId (不领取)
   - mode=both: 两者都跑

## 注意
- 本仓库公开 => Actions 日志任何人可见。脚本已打码: 邮箱、短链、renewId 只露长度/字符集/首尾。
  完整 renewId 被 add-mask 遮蔽, 日志里拿不到 —— 要完整值请把仓库转私有后重跑, 或本地跑 resolve.mjs。
- probe 的 do_update=true 会真的 POST renew/update 刷新链接 (和打开服务器页行为相同), 不领取。
- resolve 走链可能卡 Turnstile / 计时 / 博客跳转, 失败日志会显示卡在哪一步。
