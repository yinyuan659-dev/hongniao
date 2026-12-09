# -*- coding: utf-8 -*-
"""
换平台后台（https://gphnai.com/admin/）管理员 admin 的密码（2026-12-02）。

  python deploy/admin_passwd.py

先设好 $env:HN_PW 和 $env:PYTHONIOENCODING='utf-8'。
做的事：
  1. 在本机现生成一个 16 位的新密码（字母 + 数字），**不打印出来**；
  2. 服务器上：把库里 admin 的密码换掉（admin_user.password_hash，写法和后端 admin.service.ts 的 login 对得上：盐:scrypt）；
     用新密码真的登录一次后台，登得上才把 /opt/hongniang/.env 的 ADMIN_INIT_PASSWORD 也改成新的
     （各个实测脚本是读这一行去登录后台的）；登不上就把库里的改回去。改之前 .env 留一份在 backup/ 下；
  3. 把新密码写进本机的 `服务器凭据-勿提交.md`「平台后台网页」一节（这个文件不入库）。
不用重启任何东西。要再换一次，再跑一遍。
"""
import hashlib, io, json, os, re, secrets, string, sys, time

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import remote  # noqa: E402

CRED = os.path.join(os.path.dirname(HERE), '服务器凭据-勿提交.md')
HEAD = '## 平台后台网页'

REMOTE = r'''
import json, os, re, shutil, subprocess, sys, time, urllib.request, urllib.error
d = json.loads(sys.stdin.readline())
ROOT = '/opt/hongniang'
def sql(q):
    r = subprocess.run(['docker', 'compose', 'exec', '-T', '-e', 'Q=' + q, 'mysql', 'sh', '-c', 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null'],
                       cwd=ROOT, capture_output=True, text=True, stdin=subprocess.DEVNULL)
    return r.stdout.strip()
def login(pw):
    req = urllib.request.Request('https://gphnai.com/api/admin/login', data=json.dumps({'username': 'admin', 'password': pw}).encode(), headers={'Content-Type': 'application/json'})
    try:
        res = json.loads(urllib.request.urlopen(req, timeout=20).read().decode())
    except urllib.error.HTTPError as e:
        res = {'code': e.code}
    return res.get('code') == 0 and bool((res.get('data') or {}).get('token'))
p = ROOT + '/.env'
env = open(p, encoding='utf-8').read()
if not re.search(r'(?m)^ADMIN_INIT_PASSWORD=', env):
    print('FAIL .env 里没有 ADMIN_INIT_PASSWORD 这一行，什么都没改'); sys.exit(1)
old = sql("SELECT password_hash FROM admin_user WHERE username='admin'")
if not re.fullmatch(r'[0-9a-f]+:[0-9a-f]+', old):
    print('FAIL 库里没找到 admin 这个管理员，什么都没改'); sys.exit(1)
sql("UPDATE admin_user SET password_hash='%s' WHERE username='admin'" % d['hash'])
if not login(d['pw']):
    sql("UPDATE admin_user SET password_hash='%s' WHERE username='admin'" % old)
    print('FAIL 用新密码登不上后台：库里的已经改回原来的，.env 没动'); sys.exit(1)
bak = ROOT + '/backup/env-before-adminpw-' + time.strftime('%Y%m%d-%H%M%S')
shutil.copy2(p, bak); os.chmod(bak, 0o600)
open(p, 'w', encoding='utf-8').write(re.sub(r'(?m)^ADMIN_INIT_PASSWORD=.*$', lambda m: 'ADMIN_INIT_PASSWORD=' + d['pw'], env))
again = re.search(r'(?m)^ADMIN_INIT_PASSWORD=(.*)$', open(p, encoding='utf-8').read()).group(1).strip()
print('OK 库里的密码换了，用新密码登录后台成功；.env 那一行也换了（%s）；.env 权限 %s；原来的 .env 留在 %s' % ('和新密码一致' if again == d['pw'] else '对不上！', oct(os.stat(p).st_mode & 0o777), bak))
'''


def main():
    alphabet = ''.join(c for c in string.ascii_letters + string.digits if c not in 'Il1O0o')
    while True:
        pw = ''.join(secrets.choice(alphabet) for _ in range(16))
        if any(c.isdigit() for c in pw) and any(c.islower() for c in pw) and any(c.isupper() for c in pw):
            break
    salt = secrets.token_hex(16)
    # 和后端一样：crypto.scryptSync(密码, 盐, 32)，Node 默认 N=16384 r=8 p=1；盐就是那串十六进制字符本身
    digest = hashlib.scrypt(pw.encode('utf-8'), salt=salt.encode('utf-8'), n=16384, r=8, p=1, dklen=32).hex()

    c = remote.connect()
    try:
        stdin, stdout, stderr = c.exec_command("python3 -u /dev/fd/3 3<<'HNPYEOF'\n" + REMOTE + "\nHNPYEOF\n", timeout=120)
        stdin.write(json.dumps({'pw': pw, 'hash': salt + ':' + digest}) + '\n')
        stdin.flush()
        stdin.channel.shutdown_write()
        out = stdout.read().decode('utf-8', 'replace').strip()
        err = stderr.read().decode('utf-8', 'replace').strip()
    finally:
        c.close()
    print(out or ('服务器上的脚本没有输出：' + err[-300:]))
    if not out.startswith('OK'):
        sys.exit(1)

    # 写进本机的凭据文件（不入库）。已经有这一节就整节换掉，没有就加在「DeepSeek 测试 Key」那一节前面（找不到就加在最后）
    block = '\n'.join([
        HEAD + '（2026-12-02 上线）', '',
        '- 地址：https://gphnai.com/admin/',
        '- 账号：`admin`',
        '- 密码：`%s`' % pw,
        '- 这个密码是 %s 用 `deploy/admin_passwd.py` 重新设的（原来那个是部署时随机生成的，已经不能用了）。服务器 `/opt/hongniang/.env` 的 `ADMIN_INIT_PASSWORD` 也是它。' % time.strftime('%Y-%m-%d %H:%M'),
        '- 要再换：再跑一次 `python deploy/admin_passwd.py`，这里会跟着更新。正式上线前换一次，并且别在聊天里发。', '', ''])
    text = open(CRED, encoding='utf-8', newline='').read()
    nl = '\r\n' if '\r\n' in text else '\n'
    block = block.replace('\n', nl)
    m = re.search(r'(?ms)^' + re.escape(HEAD) + r'.*?(?=^## |\Z)', text)
    if m:
        text = text[:m.start()] + block + text[m.end():]
    else:
        i = text.find('## DeepSeek')
        text = (text[:i] + block + text[i:]) if i >= 0 else (text.rstrip() + nl + nl + block)
    open(CRED, 'w', encoding='utf-8', newline='').write(text)
    back = open(CRED, encoding='utf-8').read()
    print('新密码（%d 位）已经写进 服务器凭据-勿提交.md 的「平台后台网页」一节：%s' % (len(pw), '写进去了' if ('`%s`' % pw) in back else '没写进去！'))


if __name__ == '__main__':
    main()
