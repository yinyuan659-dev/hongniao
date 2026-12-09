# -*- coding: utf-8 -*-
"""
把支付宝的应用私钥和三个证书从本机放到服务器上（2026-12-09）。**放哪由用户定**，默认 /opt/hongniang/secrets/alipay：
不在 houduan/ 里（那个目录每次部署会整个删掉重传），不进镜像，容器里只读挂成 /run/alipay（见 docker-compose.yml）。

  $env:HN_PW 照 §7 的办法取；$env:PYTHONIOENCODING='utf-8'
  python deploy/pay_put_secrets.py [服务器上的目录]

做的事：
  1. 本机先核对：四个文件都在；私钥文件里是一串 Base64（不显示）；三个 .crt 是证书。
  2. 服务器上建目录（700，root），四个文件传上去（600）。私钥在服务器上改名叫 app-private-key.txt（原来的中文名在命令行里不好用）。
  3. 两边各算一遍 sha256 对一下。私钥只说「一致 / 不一致」，不显示它的任何内容，也不显示它的校验值。
  4. /opt/hongniang/.env 里没有 ALIPAY_APP_ID、ALIPAY_CERT_DIR 的话加上（先把 .env 备份到 backup/）。已经有就不动。
不重启任何东西：后端要重建容器以后才会读到（deploy/pay_2_deploy.sh）。
"""
import hashlib, io, os, re, sys, time

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import remote  # noqa: E402

APP_ID = '2021007130641669'
LOCAL = os.path.join(ROOT, 'paytools', 'zfb', '证书20261209140211')
REMOTE = sys.argv[1] if len(sys.argv) > 1 else '/opt/hongniang/secrets/alipay'
CERTS = ['appCertPublicKey_%s.crt' % APP_ID, 'alipayCertPublicKey_RSA2.crt', 'alipayRootCert.crt']


def sha(path):
    return hashlib.sha256(open(path, 'rb').read()).hexdigest()


def sh(c, cmd):
    _, out, err = c.exec_command(cmd, timeout=60)
    return out.read().decode('utf-8', 'replace').strip(), out.channel.recv_exit_status()


def main():
    if not re.fullmatch(r'/opt/hongniang/[A-Za-z0-9_./-]+', REMOTE) or '..' in REMOTE or REMOTE.startswith('/opt/hongniang/houduan') or REMOTE.startswith('/opt/hongniang/www'):
        raise SystemExit('目录要在 /opt/hongniang/ 下面，而且不能在 houduan/（每次部署会被删）和 www/（网上能访问到）里')
    keys = [n for n in os.listdir(LOCAL) if '私钥' in n]
    if len(keys) != 1:
        raise SystemExit('本机证书目录里应该正好有一个私钥文件，现在有 %d 个' % len(keys))
    body = ''.join(l for l in open(os.path.join(LOCAL, keys[0]), encoding='utf-8-sig').read().splitlines() if '-----' not in l).strip()
    if not re.fullmatch(r'[A-Za-z0-9+/=\s]{200,}', body):
        raise SystemExit('私钥文件的内容不像一串 Base64，停')
    files = [(os.path.join(LOCAL, keys[0]), 'app-private-key.txt', True)]
    for n in CERTS:
        p = os.path.join(LOCAL, n)
        if not os.path.isfile(p) or b'BEGIN CERTIFICATE' not in open(p, 'rb').read():
            raise SystemExit('本机没有 %s，或者它不是证书' % n)
        files.append((p, n, False))
    print('本机四个文件都在。放到服务器的 %s' % REMOTE)

    c = remote.connect()
    try:
        out, code = sh(c, 'set -e; mkdir -p "%s"; chown root:root "%s"; chmod 700 "%s"; D=$(dirname "%s"); [ "$D" != /opt/hongniang ] && chmod 700 "$D"; echo ok' % (REMOTE, REMOTE, REMOTE, REMOTE))
        if code != 0:
            raise SystemExit('建目录没成功：%s' % out[-200:])
        sftp = c.open_sftp()
        bad = 0
        for local, name, secret in files:
            dst = REMOTE + '/' + name
            sftp.put(local, dst)
            sftp.chmod(dst, 0o600)
            got, _ = sh(c, 'sha256sum "%s" | cut -c1-64' % dst)
            same = got == sha(local)
            bad += 0 if same else 1
            print('  %s %s：%d 字节，两边%s' % ('✓' if same else '✗', name, sftp.stat(dst).st_size, '一致' if same else '不一致') + ('' if secret else '（sha256 %s…）' % got[:12]))
        out, _ = sh(c, 'ls -la "%s" | tail -n +2 | awk \'{print $1, $3, $4, $5, $9}\'' % REMOTE)
        print('服务器上现在：\n' + '\n'.join('    ' + l for l in out.splitlines()))
        if bad:
            raise SystemExit('有 %d 个文件两边不一致，停（.env 没动）' % bad)

        have, _ = sh(c, "grep -o '^ALIPAY_[A-Z_]*' /opt/hongniang/.env | sort | tr '\\n' ' '")
        if 'ALIPAY_APP_ID' in have and 'ALIPAY_CERT_DIR' in have:
            print('.env 里已经有：%s（没动）' % have)
        else:
            stamp = time.strftime('%Y%m%d-%H%M%S')
            cmd = ('set -e; cd /opt/hongniang; mkdir -p backup; chmod 700 backup; cp -a .env backup/env-before-alipay-%s; chmod 600 backup/env-before-alipay-%s; '
                   '[ -n "$(tail -c1 .env)" ] && echo >> .env; '
                   "grep -q '^ALIPAY_APP_ID=' .env || echo 'ALIPAY_APP_ID=%s' >> .env; "
                   "grep -q '^ALIPAY_CERT_DIR=' .env || echo 'ALIPAY_CERT_DIR=/run/alipay' >> .env; "
                   "grep -o '^ALIPAY_[A-Z_]*=.*' .env") % (stamp, stamp, APP_ID)
            out, code = sh(c, cmd)
            print('.env 加了两行（原来的在 backup/env-before-alipay-%s）：\n    %s' % (stamp, out.replace('\n', '\n    ')) if code == 0 else '.env 没改成：%s' % out[-200:])
        if REMOTE != '/opt/hongniang/secrets/alipay':
            print('注意：目录不是默认的那个，docker-compose.yml 里挂进容器的那一行（./secrets/alipay:/run/alipay:ro）要跟着改')
    finally:
        c.close()


if __name__ == '__main__':
    main()
