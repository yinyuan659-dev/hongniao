# 服务器面板，第 1 步（2026-12-15）：在服务器上装主机探针。可以重复跑；不重启任何东西，不动数据库，不动后端。
#
# 探针是什么：deploy/hoststat/hn_hoststat.py，一个只读的脚本，每分钟把「后端在容器里看不到的东西」写成一个文件
# （/opt/hongniang/status/host.json）：整机网卡的流量、SSH 怎么登录、对外开了哪些端口、系统更新、数据库备份的时间、
# 各个容器是不是在跑。它不改任何设置、不联网、不装东西；文件里没有密码、密钥。
# 不装也行：面板别的项照常能看，这几项写「看不到」。
#
# 先在本机把探针传上去（HN_PW 是服务器密码）：
#   python deploy/remote.py putdir deploy/hoststat /opt/hongniang/hoststat
#   python deploy/remote.py run deploy/ops_1_host.sh
# 这一步在服务器上新加的东西：/opt/hongniang/hoststat/（脚本）、/opt/hongniang/status/（它写的文件）、
# /etc/cron.d/hn-hoststat（每分钟跑一次）。要撤掉：rm -f /etc/cron.d/hn-hoststat; rm -rf /opt/hongniang/hoststat /opt/hongniang/status
set -e
cd /opt/hongniang
PY=$(command -v python3 || true)
[ -n "$PY" ] || { echo "服务器上没有 python3：探针装不了（面板别的项不受影响）。stop"; exit 1; }
[ -f hoststat/hn_hoststat.py ] || { echo "没有 hoststat/hn_hoststat.py：先把 deploy/hoststat 传上来。stop"; exit 1; }
echo "=== 探针自查（只拿样例文字查解析，再在这台机器上空跑一遍）==="
"$PY" hoststat/hn_hoststat.py --selftest | tail -n 4
"$PY" hoststat/hn_hoststat.py --selftest >/dev/null || { echo "自查没过：不装。stop"; exit 1; }
mkdir -p status
chmod 755 status
echo "=== 跑一次，看它写了什么 ==="
"$PY" hoststat/hn_hoststat.py
ls -la status/host.json
"$PY" - <<'EOF'
import json, time
d = json.load(open('/opt/hongniang/status/host.json'))
def say(k, v): print('  %-22s %s' % (k, v))
say('主机', '%s  %s' % (d.get('host'), d.get('os')))
n = d.get('net')
say('出公网的网卡', '%s（累计收 %.1f G，发 %.1f G）' % (n['iface'], n['rxBytes'] / 1e9, n['txBytes'] / 1e9) if n else '没读到')
c = d.get('containers')
say('容器', '没读到' if c is None else '、'.join('%s=%s' % (x['name'], x['state']) for x in c))
s = d.get('ssh') or {}
say('SSH', '密码登录=%s  root=%s  端口=%s  24 小时内没登录成功 %s 次' % ({True: '能', False: '不能', None: '没读到'}[s.get('passwordAuth')], s.get('rootLogin'), s.get('port'), s.get('failed24h')))
say('fail2ban / 防火墙', '%s / %s' % ({True: '在跑', False: '没有', None: '没读到'}[d.get('fail2ban')], d.get('firewall')))
l = d.get('listen')
say('对外监听的端口', '没读到' if l is None else '、'.join('%s/%s(%s)' % (x['port'], x['proto'], x['proc']) for x in l))
u = d.get('updates') or {}
say('系统更新', '安全更新 %s 个，一共 %s 个，要重启=%s' % (u.get('security'), u.get('all'), u.get('rebootRequired')))
b = d.get('backup')
say('数据库备份', '一份都没找到' if b is None else '%s（%s 小时前）' % (b['latest'], b['ageHours']))
ce = d.get('cert')
say('证书', '没读到' if not ce else '还有 %d 天到期' % ((ce['notAfter'] - time.time()) // 86400))
EOF
echo "=== 每分钟跑一次 ==="
cat > /etc/cron.d/hn-hoststat <<EOF
# 服务器面板的主机探针（deploy/ops_1_host.sh 装的）：每分钟把主机的状态写到 /opt/hongniang/status/host.json，只读，不改任何东西
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
* * * * * root $PY /opt/hongniang/hoststat/hn_hoststat.py >/dev/null 2>&1
EOF
chmod 644 /etc/cron.d/hn-hoststat
cat /etc/cron.d/hn-hoststat | tail -n 1
A=$(stat -c %Y status/host.json)
echo "等 70 秒，看 cron 有没有自己跑起来…"
sleep 70
B=$(stat -c %Y status/host.json)
[ "$B" -gt "$A" ] && echo "✓ cron 自己跑了一次（文件更新了）" || echo "✗ 70 秒里文件没有更新：看 cron 在不在跑（systemctl status cron 或 crond）"
echo "=== 后端容器里看不看得到（部署新后端以前看不到是正常的）==="
docker exec hn-api sh -c 'test -r /run/hoststat/host.json && echo "✓ 容器里读得到 /run/hoststat/host.json" || echo "还读不到：docker-compose.yml 里那一行挂载要等 ops_2_deploy.sh 重建后端以后才生效"' 2>/dev/null || true
echo "=== done ==="
