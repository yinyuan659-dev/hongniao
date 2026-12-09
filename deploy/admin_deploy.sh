# 部署平台后台（2026-12-02）。先决条件：已经跑过 seclog_1_backup.sh（备份）；
# 新的后端源码已传到 /opt/hongniang/houduan（多了后台的动态列表、用户列表带牵豆和「需要注意」等）；
# 新的 nginx 配置已经用 remote.py put 覆盖到 /opt/hongniang/nginx/hongniang.conf（多了 /admin/ 这一段）；
# 后台的网页已传到 /opt/hongniang/www/admin/。
# 做的事：① 用临时容器验 nginx 新配置（不通过就把配置换回备份里的那一份、停）② 重建后端镜像和容器（不动表）③ nginx 重新加载 ④ 核对。
cd /opt/hongniang
echo "=== 上传的东西是不是新的 ==="
grep -c "listMoments" houduan/src/admin/admin.service.ts || { echo "后端源码不是新的，停"; exit 1; }
grep -c "location ^~ /admin/" nginx/hongniang.conf || { echo "nginx 配置不是新的，停"; exit 1; }
ls www/admin/index.html www/admin/assets/ || { echo "后台网页没传上来，停"; exit 1; }
echo "=== 新 nginx 配置检查（临时容器）==="
NET=$(docker inspect hn-nginx --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}')
docker run --rm --network "$NET" -v /opt/hongniang/nginx/hongniang.conf:/etc/nginx/conf.d/default.conf:ro \
  -v /etc/letsencrypt:/etc/letsencrypt:ro nginx:1.27-alpine nginx -t > /tmp/hn_nginx_admin.log 2>&1; T=$?
tail -n 2 /tmp/hn_nginx_admin.log
if [ "$T" != "0" ]; then
  LAST=$(ls -d backup/conf-* | sort | tail -n 1)
  cat "$LAST/nginx/hongniang.conf" > nginx/hongniang.conf   # 用 cat 覆盖内容，不换文件（容器挂的是这一个文件）
  echo "新 nginx 配置不通过：已经换回 $LAST 里的那一份，后端没动，停"; exit 1
fi
Q='SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM information_schema.tables WHERE table_schema="hongniang"; SELECT COUNT(*) FROM conversation; SELECT COUNT(*) FROM message; SELECT COUNT(*) FROM moment; SELECT COUNT(*) FROM chat_group; SELECT COUNT(*) FROM trip; SELECT COUNT(*) FROM report; SELECT COUNT(*) FROM op_log'
echo "=== 部署前：用户数 ; 表数 ; 会话数 ; 消息数 ; 动态数 ; 群数 ; 线路数 ; 举报数 ; 日志数 ==="
docker compose exec -T -e Q="$Q" mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null
echo "=== 重建后端（输出到文件）==="
docker compose up -d --build api > /tmp/hn_admin_up.log 2>&1 </dev/null
echo "compose exit=$?"
tail -n 4 /tmp/hn_admin_up.log
for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' https://gphnai.com/api/emojis || true)
  if [ "$code" = "200" ]; then echo "api up after ${i}x3s"; break; fi
  sleep 3
done
echo "=== nginx：容器里看到的是不是新配置，重新加载 ==="
docker exec hn-nginx grep -c 'location ^~ /admin/' /etc/nginx/conf.d/default.conf
docker exec hn-nginx nginx -t 2>&1 | tail -n 1 && docker exec hn-nginx nginx -s reload; sleep 2
echo "=== containers ==="; docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== 容器里是不是新代码；启动日志里的报错行 ==="
docker exec hn-api sh -c 'grep -c "listMoments" dist/src/admin/admin.service.js && grep -c "moments" dist/src/admin/admin.controller.js'
docker logs hn-api 2>&1 | grep -iE 'database is|in sync|data loss' | tail -n 3
docker logs hn-api 2>&1 | grep -iE 'error|exception|fail' | grep -v 'APNIC' | tail -n 8 || true
echo "=== 部署后（表数不变，别的也都不变；日志数会多几条）==="
docker compose exec -T -e Q="$Q" mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null
echo "=== 后台网页、用户网页、接口、WebSocket ==="
for p in /admin/ /admin /admin/index.html /admin/users /admin/assets/nothing.js / /welcome.html /api/emojis; do echo "$p $(curl -s -o /dev/null -m 10 -w '%{http_code} %{content_type} %{size_download} %{redirect_url}' https://gphnai.com$p)"; done
for f in $(grep -o 'assets/[A-Za-z0-9_-]*\.\(js\|css\)' www/admin/index.html); do echo "/admin/$f $(curl -s -o /dev/null -m 10 -w '%{http_code} %{content_type} %{size_download}' https://gphnai.com/admin/$f)"; done
echo "后台页面的响应头："; curl -s -o /dev/null -m 10 -D - https://gphnai.com/admin/ | grep -iE 'cache-control|x-robots-tag|x-frame-options|x-content-type' | tr -d '\r'
echo "没登录调后台接口：$(curl -s -m 10 https://gphnai.com/api/admin/moments | head -c 60)"
echo "ws $(curl -s -o /dev/null -m 5 --http1.1 -w '%{http_code}' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://gphnai.com/ws || true)"
echo "=== done ==="
