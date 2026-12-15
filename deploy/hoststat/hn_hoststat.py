#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
主机探针（2026-12-15，给后台的「服务器面板」用）：把后端容器里看不到的东西写成一个文件。

  后端跑在 Docker 容器里：整机的磁盘、内存、负载它自己读得到；但整机网卡的流量、SSH 怎么登录、对外开了哪些端口、
  系统更新、数据库备份、别的容器是不是在跑，容器里看不到。这个脚本在主机上每分钟跑一次（/etc/cron.d/hn-hoststat，
  安装见 deploy/ops_1_host.sh），把这些写到 /opt/hongniang/status/host.json；那个目录只读挂进后端容器（/run/hoststat）。

  只读：只看、只写自己那一个文件，不改任何设置，不联网，不装东西。文件里没有密码、密钥。
  只用 Python 自带的库（3.6 以上）。哪一项读不到就写 null，后台那一项显示「没读到」，不会编一个数。

用法：
  python3 hn_hoststat.py                 写到 /opt/hongniang/status/host.json
  python3 hn_hoststat.py --out 路径       写到别处
  python3 hn_hoststat.py --print         只打印，不写文件
  python3 hn_hoststat.py --selftest      不碰系统，只拿样例文字检查解析对不对（开发机上也能跑）

文件的样子（后端 houduan/src/ops/ops.rules.ts 的 HostProbe）：
  { v, at, host, os,
    net: { iface, rxBytes, txBytes },                      网卡累计字节数；后端拿前后两次相减算 Mbps
    containers: [{ name, state, status }],
    ssh: { passwordAuth, rootLogin, port, failed24h },
    fail2ban, firewall,
    listen: [{ proto, port, proc }],                       对外（不是 127.0.0.1）监听的端口
    updates: { security, all, rebootRequired },
    backup: { latest, ageHours } | null,                   null = 备份目录里一份都没有
    cert: { notAfter } }
"""
import glob
import json
import os
import re
import socket
import subprocess
import sys
import time

VERSION = 1
BASE = '/opt/hongniang'
OUT = BASE + '/status/host.json'
# 慢的、不用每分钟看的（系统更新、一天里 SSH 登录失败多少次）：半小时看一次，中间用上一次的
SLOW_EVERY = 1800


def run(cmd, timeout=15):
    """跑一条命令，返回它打印的字；命令不存在、超时、出错都返回 None"""
    try:
        p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True, timeout=timeout)
        return p.stdout
    except Exception:
        return None


def run_code(cmd, timeout=15):
    """同上，但返回 (退出码, 打印的字)；跑不了返回 (None, None)"""
    try:
        p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True, timeout=timeout)
        return p.returncode, p.stdout
    except Exception:
        return None, None


def read(path):
    try:
        with open(path, 'r', encoding='utf-8', errors='replace') as f:
            return f.read()
    except Exception:
        return None


# ---------- 解析（纯函数，--selftest 查的就是这些） ----------

def parse_net_dev(text):
    """/proc/net/dev → { 网卡名: (收到的字节, 发出的字节) }"""
    out = {}
    for line in (text or '').splitlines():
        if ':' not in line:
            continue
        name, rest = line.split(':', 1)
        cols = rest.split()
        if len(cols) >= 9 and cols[0].isdigit() and cols[8].isdigit():
            out[name.strip()] = (int(cols[0]), int(cols[8]))
    return out


def default_iface(route_text):
    """`ip -o route show default` → 出公网的那块网卡的名字"""
    m = re.search(r'\bdev\s+(\S+)', route_text or '')
    return m.group(1) if m else None


def pick_iface(devs, route_text):
    """出公网的网卡；问不到默认路由时，取不是回环、不是 Docker 的网卡里流量最大的"""
    name = default_iface(route_text)
    if name in devs:
        return name
    real = [(v[0] + v[1], k) for k, v in devs.items() if k != 'lo' and not re.match(r'^(docker|veth|br-|virbr|tun|tap)', k)]
    return max(real)[1] if real else None


def parse_sshd(text):
    """`sshd -T`（生效的设置，一行一项，都是小写）→ 能不能用密码登录、root 能不能登录、端口"""
    kv = {}
    for line in (text or '').splitlines():
        parts = line.strip().split(None, 1)
        if len(parts) == 2 and parts[0].lower() not in kv:
            kv[parts[0].lower()] = parts[1].strip()
    if not kv:
        return {'passwordAuth': None, 'rootLogin': None, 'port': None}
    pw = kv.get('passwordauthentication')
    kbd = kv.get('kbdinteractiveauthentication', kv.get('challengeresponseauthentication'))
    port = kv.get('port', '')
    return {
        # 键盘交互式认证开着时，实际上也是在输密码
        'passwordAuth': None if pw is None else (pw.lower() == 'yes' or (kbd or '').lower() == 'yes'),
        'rootLogin': kv.get('permitrootlogin'),
        'port': int(port) if port.isdigit() else None,
    }


def parse_sshd_files(main, includes):
    """
    `sshd -T` 跑不了时退一步：直接读 sshd_config（includes 是 Include 进来的那些文件的内容，按文件名排好的）。
    sshd 的规矩是同一项以先出现的为准；Match 块里的不算（那是给个别用户、个别地址的）。没写的按 OpenSSH 的默认。
    """
    lines = []
    for line in (main or '').splitlines():
        if re.match(r'^\s*include\s', line, re.I):
            for inc in includes:
                lines.extend(inc.splitlines())
        else:
            lines.append(line)
    kept = []
    for line in lines:
        s = line.strip()
        if not s or s.startswith('#'):
            continue
        if re.match(r'^match\s', s, re.I):
            break
        kept.append(s)
    if not kept:
        return {'passwordAuth': None, 'rootLogin': None, 'port': None}
    r = parse_sshd('\n'.join(kept))
    if r['passwordAuth'] is None:
        r['passwordAuth'] = True
    if r['rootLogin'] is None:
        r['rootLogin'] = 'prohibit-password'
    if r['port'] is None:
        r['port'] = 22
    return r


def parse_ss(text, proto):
    """`ss -H -tlnp` / `ss -H -ulnp` → 对外监听的端口（只在 127.0.0.1 / ::1 上听的不算）"""
    out = []
    seen = set()
    for line in (text or '').splitlines():
        cols = line.split()
        if len(cols) < 5:
            continue
        local = cols[3]
        if ':' not in local:
            continue
        addr, port = local.rsplit(':', 1)
        if not port.isdigit():
            continue
        addr = addr.split('%')[0].strip('[]')
        if addr.startswith('127.') or addr == '::1':
            continue
        port = int(port)
        # 68/udp 是这台机器向内网要地址用的（DHCP 客户端），不是对外提供的服务
        if proto == 'udp' and port == 68:
            continue
        if port in seen:
            continue
        seen.add(port)
        m = re.search(r'users:\(\("([^"]+)"', line)
        out.append({'proto': proto, 'port': port, 'proc': m.group(1) if m else ''})
    return sorted(out, key=lambda x: x['port'])


def parse_docker_ps(text):
    """`docker ps -a --format '{{.Names}}\\t{{.State}}\\t{{.Status}}'` → [{ name, state, status }]"""
    out = []
    for line in (text or '').splitlines():
        cols = line.split('\t')
        if len(cols) >= 2 and cols[0].strip():
            out.append({'name': cols[0].strip(), 'state': cols[1].strip(), 'status': cols[2].strip() if len(cols) > 2 else ''})
    return out


FAILED_SSH = re.compile(r'Failed password|Invalid user|authentication failure|Connection closed by authenticating user|maximum authentication attempts', re.I)


def count_failed_ssh(text):
    """sshd 的日志里，没登录成功的有多少行"""
    return sum(1 for line in (text or '').splitlines() if FAILED_SSH.search(line))


def parse_os_release(text):
    m = re.search(r'^PRETTY_NAME="?([^"\n]+)"?', text or '', re.M)
    return m.group(1).strip() if m else ''


def parse_cert_enddate(text):
    """`openssl x509 -enddate -noout` 打印的「notAfter=Mar 10 12:00:00 2027 GMT」→ 到期那一刻（秒）"""
    m = re.search(r'notAfter=(.+)', text or '')
    if not m:
        return None
    try:
        import calendar
        return calendar.timegm(time.strptime(m.group(1).strip(), '%b %d %H:%M:%S %Y %Z'))
    except Exception:
        return None


def count_apt(text):
    """`apt-get -s upgrade` → (一共能更新几个, 其中安全更新几个)"""
    inst = [l for l in (text or '').splitlines() if l.startswith('Inst ')]
    return len(inst), sum(1 for l in inst if re.search(r'-security|/security', l, re.I))


# ---------- 在主机上收集 ----------

def collect_net():
    devs = parse_net_dev(read('/proc/net/dev'))
    name = pick_iface(devs, run(['ip', '-o', 'route', 'show', 'default']))
    if not name:
        return None
    return {'iface': name, 'rxBytes': devs[name][0], 'txBytes': devs[name][1]}


def collect_containers():
    text = run(['docker', 'ps', '-a', '--format', '{{.Names}}\t{{.State}}\t{{.Status}}'])
    return None if text is None else parse_docker_ps(text)


def collect_ssh():
    text = run(['sshd', '-T']) or run(['/usr/sbin/sshd', '-T'])
    r = parse_sshd(text)
    if r['passwordAuth'] is None:
        incs = [read(p) or '' for p in sorted(glob.glob('/etc/ssh/sshd_config.d/*.conf'))]
        r = parse_sshd_files(read('/etc/ssh/sshd_config'), incs)
    return r


def collect_listen():
    tcp = run(['ss', '-H', '-tlnp'])
    udp = run(['ss', '-H', '-ulnp'])
    if tcp is None and udp is None:
        return None
    return parse_ss(tcp, 'tcp') + parse_ss(udp, 'udp')


def collect_firewall():
    t = run(['ufw', 'status'])
    if t and 'Status: active' in t:
        return 'ufw'
    code, _ = run_code(['firewall-cmd', '--state'])
    if code == 0:
        return 'firewalld'
    return 'none'


def collect_backup():
    """/opt/hongniang/backup/hongniang-*.sql.gz 里最新的一份；一份都没有返回 None"""
    files = glob.glob(BASE + '/backup/hongniang-*.sql.gz')
    if not files:
        return None
    newest = max(files, key=lambda p: os.path.getmtime(p))
    return {'latest': os.path.basename(newest), 'ageHours': round((time.time() - os.path.getmtime(newest)) / 3600.0, 1)}


def collect_cert():
    """certbot 管的证书里最早到期的那一张"""
    ends = []
    for pem in glob.glob('/etc/letsencrypt/live/*/cert.pem'):
        end = parse_cert_enddate(run(['openssl', 'x509', '-enddate', '-noout', '-in', pem]))
        if end:
            ends.append(end)
    return {'notAfter': min(ends)} if ends else None


def collect_slow():
    """系统更新、要不要重启、一天里 SSH 登录失败多少次：慢，半小时看一次"""
    upd = {'security': None, 'all': None, 'rebootRequired': None}
    if os.path.exists('/usr/bin/apt-get'):
        # -s：只是算一遍「要是更新会装哪些」，什么都不装；不刷新软件源（那要联网），用的是系统自己平时刷新的那份
        text = run(['apt-get', '-s', '-o', 'Debug::NoLocking=true', 'upgrade'], timeout=90)
        if text is not None:
            upd['all'], upd['security'] = count_apt(text)
        upd['rebootRequired'] = os.path.exists('/var/run/reboot-required')
    else:
        tool = 'dnf' if os.path.exists('/usr/bin/dnf') else 'yum' if os.path.exists('/usr/bin/yum') else None
        if tool:
            # -C：只用本机缓存的软件源信息，不联网
            text = run([tool, '-C', '-q', 'updateinfo', 'list', 'security'], timeout=90)
            if text is not None:
                upd['security'] = sum(1 for l in text.splitlines() if l.strip() and not l.startswith('Last metadata'))
            code, _ = run_code(['needs-restarting', '-r'], timeout=60)
            if code in (0, 1):
                upd['rebootRequired'] = code == 1
    failed = None
    text = run(['journalctl', '-u', 'ssh', '-u', 'sshd', '--since', '24 hours ago', '--no-pager', '-q', '-o', 'cat'], timeout=60)
    if text is not None:
        failed = count_failed_ssh(text)
    return {'at': int(time.time()), 'updates': upd, 'sshFailed24h': failed}


def slow_part(cache_path):
    old = None
    try:
        with open(cache_path, 'r', encoding='utf-8') as f:
            old = json.load(f)
    except Exception:
        old = None
    if old and isinstance(old, dict) and time.time() - old.get('at', 0) < SLOW_EVERY:
        return old
    new = collect_slow()
    try:
        tmp = cache_path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(new, f)
        os.replace(tmp, cache_path)
    except Exception:
        pass
    return new


def collect(cache_path):
    slow = slow_part(cache_path)
    ssh = collect_ssh()
    ssh['failed24h'] = slow.get('sshFailed24h')
    code, _ = run_code(['systemctl', 'is-active', '--quiet', 'fail2ban'])
    return {
        'v': VERSION,
        'at': int(time.time()),
        'host': socket.gethostname(),
        'os': parse_os_release(read('/etc/os-release')),
        'net': collect_net(),
        'containers': collect_containers(),
        'ssh': ssh,
        'fail2ban': None if code is None else code == 0,
        'firewall': collect_firewall(),
        'listen': collect_listen(),
        'updates': slow.get('updates'),
        'backup': collect_backup(),
        'cert': collect_cert(),
    }


# ---------- 自查：拿样例文字查解析 ----------

def selftest():
    fails = []

    def ok(cond, label):
        print('  %s %s' % ('✓' if cond else '✗', label))
        if not cond:
            fails.append(label)

    net = """Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0
  eth0: 123456789 1000 0 0 0 0 0 0 987654321 2000 0 0 0 0 0 0
docker0: 5 1 0 0 0 0 0 0 7 1 0 0 0 0 0 0
veth1a2b: 999999999999 1 0 0 0 0 0 0 999999999999 1 0 0 0 0 0 0
"""
    devs = parse_net_dev(net)
    ok(devs.get('eth0') == (123456789, 987654321) and devs.get('lo') == (1000, 1000) and len(devs) == 4, '/proc/net/dev：每块网卡收、发的字节数')
    ok(default_iface('default via 172.16.0.253 dev eth0 proto dhcp src 172.16.0.10 metric 100') == 'eth0' and default_iface('') is None, '默认路由走的是哪块网卡')
    ok(pick_iface(devs, 'default via 1.1.1.1 dev eth0') == 'eth0' and pick_iface(devs, '') == 'eth0' and pick_iface(devs, 'default dev ens9') == 'eth0', '问不到默认路由（或者它说的网卡不在）：取不是回环、不是 Docker 的网卡里流量最大的')
    ok(pick_iface({'lo': (1, 1)}, '') is None and parse_net_dev('') == {} and parse_net_dev(None) == {}, '只有回环、或者读不到：没有')

    sshd = "port 22\naddressfamily any\npermitrootlogin yes\npasswordauthentication yes\nkbdinteractiveauthentication no\n"
    ok(parse_sshd(sshd) == {'passwordAuth': True, 'rootLogin': 'yes', 'port': 22}, 'sshd -T：能用密码、root 能登、22 端口')
    ok(parse_sshd(sshd.replace('passwordauthentication yes', 'passwordauthentication no').replace('permitrootlogin yes', 'permitrootlogin prohibit-password')) == {'passwordAuth': False, 'rootLogin': 'prohibit-password', 'port': 22}, 'sshd -T：只能用密钥')
    ok(parse_sshd("passwordauthentication no\nkbdinteractiveauthentication yes\n")['passwordAuth'] is True, '密码登录关了但键盘交互式认证开着：还是算能用密码')
    ok(parse_sshd('') == {'passwordAuth': None, 'rootLogin': None, 'port': None} and parse_sshd(None)['passwordAuth'] is None, 'sshd -T 没有输出：都是「没读到」')
    main = "# comment\nInclude /etc/ssh/sshd_config.d/*.conf\nPort 2222\nPasswordAuthentication yes\nMatch User git\n  PasswordAuthentication yes\n"
    ok(parse_sshd_files(main, ["PasswordAuthentication no\n"]) == {'passwordAuth': False, 'rootLogin': 'prohibit-password', 'port': 2222}, '直接读配置文件：Include 进来的先出现、以先出现的为准；Match 块里的不算')
    ok(parse_sshd_files("#PasswordAuthentication yes\nUsePAM yes\n", []) == {'passwordAuth': True, 'rootLogin': 'prohibit-password', 'port': 22}, '没写的按 OpenSSH 的默认（能用密码、root 只能用密钥、22 端口）')
    ok(parse_sshd_files(None, [])['passwordAuth'] is None, '配置文件读不到：没读到')

    tcp = """LISTEN 0      4096         0.0.0.0:443        0.0.0.0:*    users:(("docker-proxy",pid=1201,fd=4))
LISTEN 0      4096         0.0.0.0:80         0.0.0.0:*    users:(("docker-proxy",pid=1180,fd=4))
LISTEN 0      128          0.0.0.0:22         0.0.0.0:*    users:(("sshd",pid=900,fd=3))
LISTEN 0      4096   127.0.0.53%lo:53         0.0.0.0:*    users:(("systemd-resolve",pid=600,fd=14))
LISTEN 0      128             [::]:22            [::]:*    users:(("sshd",pid=900,fd=4))
LISTEN 0      4096            [::]:443           [::]:*    users:(("docker-proxy",pid=1210,fd=4))
LISTEN 0      511            [::1]:6379          [::]:*    users:(("redis-server",pid=77,fd=7))
LISTEN 0      4096               *:9100             *:*    users:(("node_exporter",pid=5,fd=3))
"""
    t = parse_ss(tcp, 'tcp')
    ok([x['port'] for x in t] == [22, 80, 443, 9100] and t[0]['proc'] == 'sshd' and t[3]['proc'] == 'node_exporter' and all(x['proto'] == 'tcp' for x in t), 'ss -tlnp：对外的 22、80、443、9100；只在本机听的 53、6379 不算；IPv4 / IPv6 各听一次的只记一次')
    udp = """UNCONN 0      0            0.0.0.0:8000       0.0.0.0:*    users:(("docker-proxy",pid=1300,fd=4))
UNCONN 0      0      172.16.0.10%eth0:68      0.0.0.0:*    users:(("systemd-network",pid=500,fd=18))
UNCONN 0      0          127.0.0.1:323        0.0.0.0:*    users:(("chronyd",pid=700,fd=5))
"""
    u = parse_ss(udp, 'udp')
    ok(u == [{'proto': 'udp', 'port': 8000, 'proc': 'docker-proxy'}], 'ss -ulnp：只有通话用的 8000；要内网地址用的 68、本机的 323 不算')
    ok(parse_ss('', 'tcp') == [] and parse_ss(None, 'tcp') == [] and parse_ss('garbage line\n', 'tcp') == [], '没有输出、看不懂的行：空的')

    ps = "hn-nginx\trunning\tUp 3 days\nhn-api\trunning\tUp 2 hours\nhn-srs\texited\tExited (1) 5 minutes ago\n"
    ok(parse_docker_ps(ps) == [{'name': 'hn-nginx', 'state': 'running', 'status': 'Up 3 days'}, {'name': 'hn-api', 'state': 'running', 'status': 'Up 2 hours'}, {'name': 'hn-srs', 'state': 'exited', 'status': 'Exited (1) 5 minutes ago'}], 'docker ps：名字、状态')
    ok(parse_docker_ps('') == [], '一个容器都没有：空的')

    log = """Failed password for root from 1.2.3.4 port 5555 ssh2
Invalid user admin from 5.6.7.8 port 1234
Accepted password for root from 9.9.9.9 port 22 ssh2
Connection closed by authenticating user root 1.2.3.4 port 40000 [preauth]
pam_unix(sshd:auth): authentication failure; logname= uid=0 euid=0 tty=ssh ruser= rhost=1.2.3.4  user=root
Server listening on 0.0.0.0 port 22.
"""
    ok(count_failed_ssh(log) == 4 and count_failed_ssh('') == 0, 'SSH 日志：4 行没登录成功，登录成功的、别的行不算')
    ok(parse_os_release('NAME="Ubuntu"\nPRETTY_NAME="Ubuntu 22.04.4 LTS"\n') == 'Ubuntu 22.04.4 LTS' and parse_os_release('') == '', '系统名字')
    ok(parse_cert_enddate('notAfter=Mar 10 12:00:00 2027 GMT\n') == 1804680000 and parse_cert_enddate('') is None and parse_cert_enddate('notAfter=nonsense') is None, '证书到期时间')
    apt = "Reading package lists...\nInst libssl3 [3.0.2-0ubuntu1.15] (3.0.2-0ubuntu1.18 Ubuntu:22.04/jammy-security [amd64])\nInst vim [2:8.2] (2:8.2.1 Ubuntu:22.04/jammy-updates [amd64])\nConf libssl3 (3.0.2)\n"
    ok(count_apt(apt) == (2, 1) and count_apt('') == (0, 0), 'apt：一共 2 个更新，其中 1 个安全更新')

    # 在这台机器上真的跑一遍：不是 Linux 时大多数是「没读到」，但不能出错，样子要对
    try:
        import tempfile
        d = tempfile.mkdtemp()
        data = collect(os.path.join(d, 'slow.json'))
        keys = {'v', 'at', 'host', 'os', 'net', 'containers', 'ssh', 'fail2ban', 'firewall', 'listen', 'updates', 'backup', 'cert'}
        ok(set(data.keys()) == keys and data['v'] == 1 and abs(data['at'] - time.time()) < 5 and set(data['ssh'].keys()) == {'passwordAuth', 'rootLogin', 'port', 'failed24h'} and set(data['updates'].keys()) == {'security', 'all', 'rebootRequired'}, '在这台机器上跑一遍：不出错，每一项都在（读不到的是 null）')
        json.dumps(data)
        ok(os.path.exists(os.path.join(d, 'slow.json')), '慢的那部分存了一份，半小时内不重复查')
    except Exception as e:
        ok(False, '在这台机器上跑一遍出错了：%r' % (e,))

    print('\n全部通过' if not fails else '\n有 %d 条不对' % len(fails))
    return 1 if fails else 0


def main():
    args = sys.argv[1:]
    if '--selftest' in args:
        sys.exit(selftest())
    out = OUT
    if '--out' in args:
        out = args[args.index('--out') + 1]
    folder = os.path.dirname(out) or '.'
    # 先有目录：慢的那部分（半小时查一次的）也存在这个目录里
    os.makedirs(folder, exist_ok=True)
    data = collect(os.path.join(folder, '.hoststat-slow.json'))
    text = json.dumps(data, ensure_ascii=False)
    if '--print' in args:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return
    tmp = out + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        f.write(text)
    # 后端容器里的进程要读得到；里面没有密码、密钥
    os.chmod(tmp, 0o644)
    # 先写到旁边再改名：后端读到的要么是整份旧的，要么是整份新的
    os.replace(tmp, out)


if __name__ == '__main__':
    main()
