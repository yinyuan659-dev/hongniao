# nginx 配置用 remote.py put 覆盖以后（文件没换、内容换了）：容器里验一遍、重新加载、看日志里的服务器地址是不是公网地址。
cd /opt/hongniang
echo "=== 容器里看到的是不是新内容（应该是 6）==="
docker exec hn-nginx grep -c 'X-Server-Addr 120.55.59.158' /etc/nginx/conf.d/default.conf
docker exec hn-nginx nginx -t 2>&1 | tail -n 2
docker exec hn-nginx nginx -t >/dev/null 2>&1 || { echo "nginx 配置验不过，没有重新加载"; exit 1; }
docker exec hn-nginx nginx -s reload; sleep 2
for p in / /welcome.html /api/emojis; do echo "$p $(curl -s -o /dev/null -m 10 -w '%{http_code}' https://gphnai.com$p)"; done
echo "ws $(curl -s -o /dev/null -m 5 --http1.1 -w '%{http_code}' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://gphnai.com/ws || true)"
curl -s -o /dev/null -m 10 -H 'Content-Type: application/json' -A 'seclog-deploy-check/3.0' -d '{"deviceId":"web_seclogdeploycheck0003"}' https://gphnai.com/api/auth/enter; sleep 1
docker compose exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT id, action, status, ip, port, CONCAT(\"[\", dst, \"]\"), ua FROM op_log ORDER BY id DESC LIMIT 1" 2>/dev/null' </dev/null
echo "=== done ==="
