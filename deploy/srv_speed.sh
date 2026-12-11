# 只读：服务器自己快不快（分清「服务器慢」还是「我这台电脑到服务器的网络慢」）。什么都不改。
echo "=== 负载、内存 ==="
uptime
free -m | sed -n '1,2p'
echo "=== 在服务器上访问自己的域名（走公网地址、走 nginx）：建连接 / TLS 握手完 / 总共 用了几秒 ==="
for i in 1 2 3 4; do curl -s -o /dev/null -m 20 -w 'GET /api/emojis  connect %{time_connect}s  tls %{time_appconnect}s  total %{time_total}s  HTTP %{http_code}\n' https://gphnai.com/api/emojis; done
curl -s -o /dev/null -m 20 -w 'GET /            connect %{time_connect}s  tls %{time_appconnect}s  total %{time_total}s  HTTP %{http_code}\n' https://gphnai.com/
echo "=== 不走 nginx，直接问后端容器 ==="
docker exec hn-nginx sh -c 'for i in 1 2 3; do S=$(date +%s%N); wget -q -O /dev/null http://hn-api:20800/api/emojis; E=$(date +%s%N); echo "hn-api 直连 $(( (E-S)/1000000 )) ms"; done' 2>&1
echo "=== 各容器占用 ==="
docker stats --no-stream --format '{{.Name}}\t CPU {{.CPUPerc}}\t 内存 {{.MemUsage}}' | sort
echo "=== 现在有多少条连接连着 nginx 的 443 ==="
ss -Htn state established '( sport = :443 )' | wc -l
echo "=== 后端最近 5 分钟的报错 ==="
docker logs --since 5m hn-api 2>&1 | sed 's/\x1b\[[0-9;]*m//g' | grep -iE 'error|exception|timeout' | grep -v APNIC | cut -c1-200 | tail -n 8 || true
echo "(上面没有东西 = 没有报错)"
echo "=== nginx 最近的错误日志 ==="
docker logs --since 10m hn-nginx 2>&1 | grep -iE 'error|timed out|upstream' | cut -c1-220 | tail -n 6 || true
echo "(上面没有东西 = 没有)"
