# 部署「操作日志 + 违法有害词过滤 + 聊天也要真人认证」（2026-12-02）。先决条件：已经跑过 seclog_1_backup.sh；
# 新的后端源码已传到 /opt/hongniang/houduan；新的 nginx 配置已传到 /opt/hongniang/nginx。
# 重建后端镜像和容器：容器启动时 prisma db push 会新建 op_log 一张表，别的表不动。
# nginx 配置多带三个请求头给后端（来源地址、来源端口、服务器地址），先 nginx -t 验过再重新加载。
# 这一步不动「必须先认证」的开关（开关由 deploy/seclog_live_test.py 打开）。
cd /opt/hongniang
echo "=== 上传的后端源码、nginx 配置是不是新的 ==="
ls houduan/src/common/op-log.ts houduan/src/common/badwords.ts && grep -c "model OpLog" houduan/prisma/schema.prisma || { echo "后端源码不是新的，停"; exit 1; }
grep -c 'X-Real-Port' nginx/hongniang.conf || { echo "nginx 配置不是新的，停"; exit 1; }
docker exec hn-nginx nginx -t 2>&1 | tail -n 2
docker exec hn-nginx nginx -t >/dev/null 2>&1 || { echo "nginx 配置验不过，停（后端还没动）"; exit 1; }
Q='SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM information_schema.tables WHERE table_schema="hongniang"; SELECT COUNT(*) FROM conversation; SELECT COUNT(*) FROM message; SELECT COUNT(*) FROM moment; SELECT COUNT(*) FROM chat_group; SELECT COUNT(*) FROM trip; SELECT COUNT(*) FROM `event`; SELECT COUNT(*) FROM report'
echo "=== 部署前：用户数 ; 表数 ; 会话数 ; 消息数 ; 动态数 ; 群数 ; 线路数 ; 活动数 ; 举报数 ==="
docker compose exec -T -e Q="$Q" mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null
echo "=== 重建后端（输出到文件）==="
docker compose up -d --build api > /tmp/hn_seclog_up.log 2>&1 </dev/null
echo "compose exit=$?"
tail -n 6 /tmp/hn_seclog_up.log
echo "=== wait api ==="
for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' https://gphnai.com/api/emojis || true)
  if [ "$code" = "200" ]; then echo "api up after ${i}x3s"; break; fi
  sleep 3
done
docker exec hn-nginx nginx -s reload; sleep 2
echo "=== containers ==="; docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== 容器里是不是新代码 ==="
docker exec hn-api sh -c 'ls dist/src/common/op-log.js dist/src/common/badwords.js && grep -c "ws.connect" dist/src/im/im.gateway.js && grep -c "op-logs" dist/src/admin/admin.controller.js && grep -c "assertKyc" dist/src/im/im.service.js'
echo "=== 启动日志里 prisma db push 那几行、报错行 ==="
docker logs hn-api 2>&1 | grep -iE 'database is|in sync|applying|warn|data loss' | tail -n 6
docker logs hn-api 2>&1 | grep -iE 'error|exception|fail' | grep -v 'APNIC' | tail -n 8 || true
echo "=== 部署后：用户数（不变）; 表数（应该多 1）; 会话数 ; 消息数 ; 动态数 ; 群数 ; 线路数 ; 活动数 ; 举报数（都不变）==="
docker compose exec -T -e Q="$Q" mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null
echo "=== 新表的列；现在有几条日志 ==="
docker compose exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT GROUP_CONCAT(column_name ORDER BY ordinal_position) FROM information_schema.columns WHERE table_schema=\"hongniang\" AND table_name=\"op_log\"; SELECT COUNT(*) FROM op_log" 2>/dev/null' </dev/null
echo "=== 网站、接口、WebSocket；新接口没登录是不是 401 ==="
for p in / /welcome.html /api/emojis /api/admin/op-logs /api/admin/badwords; do echo "$p $(curl -s -m 10 https://gphnai.com$p | head -c 60 | tr '\n' ' ')"; done
echo "ws $(curl -s -o /dev/null -m 5 --http1.1 -w '%{http_code}' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://gphnai.com/ws || true)"
echo "=== 从服务器上调一次「进入」（一个不存在的设备号），看日志里记下了什么：来源地址、端口、服务器地址、客户端都要有 ==="
curl -s -o /dev/null -m 10 -H 'Content-Type: application/json' -A 'seclog-deploy-check/1.0' -d '{"deviceId":"web_seclogdeploycheck0001"}' https://gphnai.com/api/auth/enter; sleep 1
docker compose exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT id, IFNULL(user_id,\"NULL\"), action, detail, status, ip, port, dst, ua, created_at FROM op_log ORDER BY id DESC LIMIT 3" 2>/dev/null' </dev/null
echo "=== done ==="
