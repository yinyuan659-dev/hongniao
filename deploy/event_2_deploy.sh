# 部署「相亲活动」后端（2026-11-29，样稿 design/15-event.html）。先决条件：已经跑过 event_1_backup.sh；新的后端源码已传到 /opt/hongniang/houduan；
# 新的 docker-compose.yml 已传上来（比原来多 GEO_PROVIDER、AMAP_KEY 两项）；.env 里已经加了 AMAP_KEY。
# 重建后端镜像和容器。容器启动时 prisma db push 会新建 event 一张表，并给 user 加 3 列（event_notify、event_km、event_kinds），只加不改；
# 之后让 nginx 重新解析一次后端容器的地址。
cd /opt/hongniang
echo "=== 上传的后端源码是不是新的；compose、.env 里有没有高德那一项（不显示值）==="
ls houduan/src/event/event.service.ts houduan/src/event/place.service.ts && grep -c "model Event \|event_notify\|event_km\|event_kinds" houduan/prisma/schema.prisma || { echo "后端源码不是新的，停"; exit 1; }
grep -c "AMAP_KEY" docker-compose.yml || { echo "docker-compose.yml 不是新的，停"; exit 1; }
grep -cE '^AMAP_KEY=[0-9a-f]{32}$' .env || { echo ".env 里没有 AMAP_KEY，停"; exit 1; }
docker compose config -q && echo "compose 配置能读" || { echo "compose 配置读不了，停"; exit 1; }
Q='SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM information_schema.tables WHERE table_schema="hongniang"; SELECT COUNT(*) FROM information_schema.columns WHERE table_schema="hongniang" AND table_name="user"; SELECT COUNT(*) FROM conversation; SELECT COUNT(*) FROM message; SELECT COUNT(*) FROM chat_group; SELECT COUNT(*) FROM trip; SELECT COUNT(*) FROM trip_order; SELECT COUNT(*) FROM user WHERE is_leader=1; SELECT COUNT(*) FROM notification'
echo "=== 部署前：用户数 ; 表数 ; user 的列数 ; 会话数 ; 消息数 ; 群数 ; 线路数 ; 约单数 ; 领队数 ; 通知数 ==="
docker compose exec -T -e Q="$Q" mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null
echo "=== 重建后端（输出到文件）==="
docker compose up -d --build api > /tmp/hn_event_up.log 2>&1 </dev/null
echo "compose exit=$?"
tail -n 6 /tmp/hn_event_up.log
echo "=== wait api ==="
for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' https://gphnai.com/api/emojis || true)
  if [ "$code" = "200" ]; then echo "api up after ${i}x3s"; break; fi
  sleep 3
done
docker exec hn-nginx nginx -s reload; sleep 2
echo "=== containers ==="; docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== 容器里是不是新代码；高德 Key 进没进容器（只看长度）==="
docker exec hn-api sh -c 'ls dist/src/event/event.service.js dist/src/event/place.service.js && grep -c "eventOff" dist/src/admin/admin.controller.js && grep -c "线路已下架" dist/src/im/group.service.js; echo "AMAP_KEY 长度: ${#AMAP_KEY}  GEO_PROVIDER: $GEO_PROVIDER"'
echo "=== 启动日志里 prisma db push 那几行、报错行 ==="
docker logs hn-api 2>&1 | grep -iE 'database is|in sync|applying|warn|data loss' | tail -n 6
docker logs hn-api 2>&1 | grep -iE 'error|exception|fail' | grep -v 'APNIC' | tail -n 8 || true
echo "=== 部署后：用户数（不变）; 表数（应该多 1）; user 的列数（应该多 3）; 会话数 ; 消息数 ; 群数 ; 线路数 ; 约单数 ; 领队数 ; 通知数（都不变）==="
docker compose exec -T -e Q="$Q" mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null
echo "=== 新表的列；user 新加的列和默认值；每个人的三项设置（应该都是 1 / 10 / 空）；现在有几个活动（应该是 0）==="
docker compose exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT GROUP_CONCAT(column_name ORDER BY ordinal_position) FROM information_schema.columns WHERE table_schema=\"hongniang\" AND table_name=\"event\"; SELECT column_name, column_type, is_nullable, IFNULL(column_default,\"NULL\") FROM information_schema.columns WHERE table_schema=\"hongniang\" AND table_name=\"user\" AND column_name IN (\"event_notify\",\"event_km\",\"event_kinds\"); SELECT event_notify, event_km, CONCAT(\"[\", event_kinds, \"]\"), COUNT(*) FROM user GROUP BY 1,2,3; SELECT COUNT(*) FROM \`event\`" 2>/dev/null' </dev/null
echo "=== 网站、接口、WebSocket；新接口没登录是不是 401 ==="
for p in / /api/emojis /api/event/list; do echo "$p $(curl -s -o /dev/null -m 10 -w '%{http_code}' https://gphnai.com$p)"; done
echo "ws $(curl -s -o /dev/null -m 5 --http1.1 -w '%{http_code}' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://gphnai.com/ws || true)"
echo "=== 从服务器上直接问一次高德（只看通不通、要多久，不显示 Key）==="
docker exec hn-api node -e 'const t=Date.now();fetch("https://restapi.amap.com/v3/place/text?key="+process.env.AMAP_KEY+"&keywords="+encodeURIComponent("天府广场地铁站A口")+"&city="+encodeURIComponent("成都")+"&citylimit=true&offset=3",{signal:AbortSignal.timeout(8000)}).then(r=>r.json()).then(b=>console.log("高德 status="+b.status+" info="+b.info+" 第一个="+((b.pois||[])[0]||{}).name+" 用时 "+(Date.now()-t)+"ms")).catch(e=>console.log("高德连不上: "+e.message))'
echo "=== done ==="
