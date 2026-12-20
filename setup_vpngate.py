#!/usr/bin/env python3
"""
VPNGate 家宽出口：拉 Mihomo 订阅（已过滤只要家宽），逐个节点用 OpenVPN
连接，验证出口 IP 非机房且 cuttty 可达后保持连接，后续浏览器直连走 VPN。
订阅地址从环境变量 VPNGATE_SUB_URL 读（仓库 Secret），不打印地址和出口 IP。
<VPNGATE_SUB_URL secret>
"""
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import yaml

WORK = Path("/tmp/vpngate")
WORK.mkdir(parents=True, exist_ok=True)
MAX_TRIES = 10


def run(cmd, timeout=30):
    return subprocess.run(cmd, shell=True, capture_output=True,
                          text=True, timeout=timeout)


def fetch_nodes(url):
    req = urllib.request.Request(url, headers={"User-Agent": "mihomo"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = yaml.safe_load(resp.read().decode())
    nodes = [p for p in (data or {}).get("proxies", [])
             if p.get("type") == "openvpn" and p.get("proto") == "tcp"]
    # 日韩优先，其余按订阅顺序（已按 VPNGate 分数排）
    nodes.sort(key=lambda p: 0 if p["name"].split("-")[0] in ("JP", "KR") else 1)
    return nodes


def write_config(node):
    auth = WORK / "auth.txt"
    auth.write_text("vpn\nvpn\n")
    cfg = WORK / "client.ovpn"
    cfg.write_text(f"""client
dev tun
proto tcp
remote {node['server']} {node['port']}
resolv-retry 1
nobind
persist-key
persist-tun
cipher {node.get('cipher', 'AES-128-CBC')}
data-ciphers {node.get('cipher', 'AES-128-CBC')}
auth {node.get('auth', 'SHA1')}
auth-user-pass {auth}
redirect-gateway def1
connect-timeout 15
connect-retry 1
verb 3
<ca>
{node['ca'].strip()}
</ca>
<cert>
{node['cert'].strip()}
</cert>
<key>
{node['key'].strip()}
</key>
""")
    return cfg


def kill_openvpn():
    run("sudo pkill -x openvpn || true", timeout=15)
    time.sleep(2)


def try_node(node):
    kill_openvpn()
    cfg = write_config(node)
    log = WORK / "openvpn.log"
    log.write_text("")
    r = run(f"sudo openvpn --config {cfg} --daemon --log {log} "
            f"--writepid {WORK}/openvpn.pid", timeout=20)
    if r.returncode != 0:
        print(f"[WARN] {node['name']} openvpn 启动失败")
        return False
    deadline = time.time() + 45
    while time.time() < deadline:
        if "Initialization Sequence Completed" in log.read_text(errors="replace"):
            break
        if "AUTH_FAILED" in log.read_text(errors="replace"):
            print(f"[WARN] {node['name']} 认证失败")
            return False
        time.sleep(2)
    else:
        print(f"[WARN] {node['name']} 连接超时")
        return False

    # 验证出口：非机房 + cuttty 可达
    r = run("curl -s --max-time 15 'http://ip-api.com/json/?fields=status,countryCode,hosting,mobile'",
            timeout=20)
    import json
    try:
        info = json.loads(r.stdout)
    except Exception:
        info = {}
    if info.get("status") != "success" or info.get("hosting"):
        print(f"[WARN] {node['name']} 出口判定不合格 "
              f"(country={info.get('countryCode')}, hosting={info.get('hosting')})")
        return False
    # cuttty 可达性：状态码 + 内容都要对（403 是 Cloudflare 对 curl 的
    # bot 拦截，页面里仍有 cuty 字样，说明链路通，浏览器能过）。
    # 只看状态码会放过链路半通的节点，浏览器打开是错误页。
    ok = False
    for _ in range(2):
        r = run("curl -s -w '\n%{http_code}' --max-time 20 "
                "-A 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                "(KHTML, like Gecko) Chrome/131.0 Safari/537.36' "
                "https://cuttty.com/IGrAhf2kc", timeout=25)
        body, _, code = r.stdout.rpartition("\n")
        if code.strip() in ("200", "302", "307", "308", "403") \
                and "cuty" in body.lower():
            ok = True
            break
        time.sleep(3)
    if not ok:
        print(f"[WARN] {node['name']} cuttty 不可达 (HTTP {code.strip()})")
        return False
    # DNS 修复: 节点推送的 DNS 解析不了 *.challenges.cloudflare.com
    # (ERR_NAME_NOT_RESOLVED -> Turnstile captcha-unavailable), 换公共 DNS
    run("sudo rm -f /etc/resolv.conf && printf 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n' | sudo tee /etc/resolv.conf > /dev/null", timeout=15)
    r = run("getent hosts challenges.cloudflare.com | head -1", timeout=15)
    print(f"[INFO] DNS 已换 1.1.1.1, challenges.cloudflare.com -> {r.stdout.strip()[:60] or '解析失败'}")
    for host in ("brunhild.challenges.cloudflare.com", "cuttty.com"):
        r = run(f"python3 -c \"import socket;print(socket.gethostbyname('{host}'))\"", timeout=15)
        print(f"[INFO] resolve {host} -> {r.stdout.strip()[:40] or 'FAIL'}")
    # UDP DNS 被节点过滤 *.challenges.cloudflare.com: 用 DoH 查 IP 写 /etc/hosts
    import json as _json
    # brunhild 只有 AAAA 无 A, IPv4 隧道下必死; 钉到 challenges 的 IPv4 (同 anycast, SNI 路由)
    doh_ips = {}
    for host in ("challenges.cloudflare.com", "brunhild.challenges.cloudflare.com"):
        r = run(f"curl -s --max-time 15 -H 'accept: application/dns-json' 'https://cloudflare-dns.com/dns-query?name={host}&type=A'", timeout=20)
        try:
            ans = [a["data"] for a in _json.loads(r.stdout).get("Answer", []) if a.get("type") == 1]
        except Exception:
            ans = []
        doh_ips[host] = ans
        print(f"[INFO] DoH {host} -> {ans[:2]}")
    fallback = doh_ips.get("challenges.cloudflare.com", [])
    for host, ans in doh_ips.items():
        ip = ans[0] if ans else (fallback[0] if fallback else None)
        if ip:
            run(f"echo '{ip} {host}' | sudo tee -a /etc/hosts > /dev/null", timeout=10)
            print(f"[INFO] hosts {host} -> {ip}")
    r = run("python3 -c \"import socket;print(socket.gethostbyname('brunhild.challenges.cloudflare.com'))\"", timeout=15)
    print(f"[INFO] hosts 后 resolve brunhild -> {r.stdout.strip()[:40] or 'FAIL'}")
    print(f"[INFO] ✅ VPNGate 家宽出口已连接: {node['name']} "
          f"({info.get('countryCode')})")
    return True


def main():
    url = os.environ.get("VPNGATE_SUB_URL", "").strip()
    if not url:
        print("[ERROR] 未配置 VPNGATE_SUB_URL")
        return 1
    nodes = fetch_nodes(url)
    offset = int(os.environ.get("VPNGATE_OFFSET", "0") or 0)
    if offset and nodes:
        offset %= len(nodes)
        nodes = nodes[offset:] + nodes[:offset]
        print(f"[INFO] 节点偏移 {offset}")
    # 同一 job 内第二轮换节点：跳过前面试过的
    tried_file = WORK / "tried.txt"
    tried = set(tried_file.read_text().split()) if tried_file.exists() else set()
    if tried:
        nodes = [n for n in nodes if n["name"] not in tried]
        print(f"[INFO] 跳过已试节点 {len(tried)} 个")
    print(f"[INFO] 订阅共 {len(nodes)} 个 TCP 家宽节点")
    if not nodes:
        print("[ERROR] 订阅里没有可用节点")
        return 1
    for idx, node in enumerate(nodes[:MAX_TRIES], 1):
        print(f"[INFO] 尝试节点 {idx}/{min(MAX_TRIES, len(nodes))}: {node['name']}")
        with open(tried_file, "a") as f:
            f.write(node["name"] + "\n")
        try:
            if try_node(node):
                env_file = os.environ.get("GITHUB_ENV")
                if env_file:
                    with open(env_file, "a") as f:
                        f.write("IS_PROXY=vpngate\n")
                return 0
        except Exception as e:
            print(f"[WARN] {node['name']} 异常: {e}")
    kill_openvpn()
    print("[ERROR] ❌ VPNGate 节点全部连接失败")
    return 1


if __name__ == "__main__":
    sys.exit(main())
