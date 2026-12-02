# 让 nginx 容器用上新的配置文件（2026-12-02）。
# 为什么要这一步：nginx 容器挂的是「单个文件」（./nginx/hongniang.conf → /etc/nginx/conf.d/default.conf）。
# 用 remote.py putdir 传 nginx 目录会先删掉整个目录再新建，文件换了一个，容器里看到的还是原来那个（已经删掉的）文件，
# 所以 nginx -t、nginx -s reload 读的都是旧配置。要么以后只用 remote.py put 覆盖这一个文件（文件不换、内容换），
# 要么像这里一样重启一次 nginx 容器（重启时会重新挂载现在的文件）。重启前先用临时容器验新配置，验不过就不动。
cd /opt/hongniang
echo "=== 容器里现在看到的配置有没有 X-Real-Port（0 = 还是旧的）；宿主机上的文件有没有 ==="
docker exec hn-nginx grep -c 'X-Real-Port' /etc/nginx/conf.d/default.conf || true
grep -c 'X-Real-Port' nginx/hongniang.conf
echo "=== 新 nginx 配置检查（临时容器）==="
NET=$(docker inspect hn-nginx --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}')
docker run --rm --network "$NET" -v /opt/hongniang/nginx/hongniang.conf:/etc/nginx/conf.d/default.conf:ro \
  -v /etc/letsencrypt:/etc/letsencrypt:ro nginx:1.27-alpine nginx -t > /tmp/hn_nginx_seclog.log 2>&1; T=$?
tail -n 2 /tmp/hn_nginx_seclog.log
[ "$T" = "0" ] || { echo "新 nginx 配置不通过，停（什么都没动）"; exit 1; }
echo "=== 重启 nginx 容器 ==="
docker restart hn-nginx >/dev/null && echo restarted
for i in $(seq 1 20); do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' https://gphnai.com/api/emojis || true)
  if [ "$code" = "200" ]; then echo "site up after ${i}x1s"; break; fi
  sleep 1
done
docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== 容器里现在看到的配置（应该是 6）==="
docker exec hn-nginx grep -c 'proxy_set_header X-Real-Port' /etc/nginx/conf.d/default.conf
echo "=== 网站、接口、WebSocket、http 跳转 ==="
for p in / /welcome.html /api/emojis /kyc-return.html; do echo "$p $(curl -s -o /dev/null -m 10 -w '%{http_code}' https://gphnai.com$p)"; done
echo "http→https $(curl -s -o /dev/null -m 10 -w '%{http_code} %{redirect_url}' http://gphnai.com/)"
echo "www $(curl -s -o /dev/null -m 10 -w '%{http_code} %{redirect_url}' https://www.gphnai.com/)"
echo "ws $(curl -s -o /dev/null -m 5 --http1.1 -w '%{http_code}' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://gphnai.com/ws || true)"
echo "=== 再调一次「进入」，看日志：这次服务器地址那一格要有值 ==="
curl -s -o /dev/null -m 10 -H 'Content-Type: application/json' -A 'seclog-deploy-check/2.0' -d '{"deviceId":"web_seclogdeploycheck0002"}' https://gphnai.com/api/auth/enter; sleep 1
docker compose exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT id, IFNULL(user_id,\"NULL\"), action, detail, status, ip, port, CONCAT(\"[\", dst, \"]\"), ua, created_at FROM op_log ORDER BY id DESC LIMIT 2" 2>/dev/null' </dev/null
echo "=== done ==="
