# 部署「支付底座 + 充值牵豆」的后端（2026-12-09）。先决条件（少一样就停）：
#   ① 已经跑过 seclog_1_backup.sh（配置、数据库、上一版后端源码各留一份）；
#   ② 新的后端源码已传到 /opt/hongniang/houduan（多了 src/pay/、三张新表）；
#   ③ 新的 docker-compose.yml 已经用 remote.py put 传上来（api 多了 ALIPAY_ 三个环境变量、挂 ./secrets/alipay）；
#   ④ 私钥和三个证书已经在 /opt/hongniang/secrets/alipay/，.env 里有 ALIPAY_APP_ID、ALIPAY_CERT_DIR（pay_put_secrets.py）。
# 做的事：重建后端镜像和容器。容器启动时会自己同步表结构——**这一步会新建三张表 pay_order、pay_refund、pay_notify，现有的表不动**。
# 充值开关默认是关的：部署完用户还是不能充，等核对完再到后台打开。不动 nginx、不动网页。
cd /opt/hongniang
echo "=== 先决条件 ==="
ls -d backup/hongniang-*.sql.gz >/dev/null 2>&1 || { echo "没有数据库备份，停"; exit 1; }
LAST=$(ls backup/hongniang-*.sql.gz | sort | tail -n 1)
AGE=$(( $(date +%s) - $(stat -c %Y "$LAST") ))
echo "最近一份数据库备份：$LAST（$AGE 秒前）"
[ "$AGE" -lt 3600 ] || { echo "最近的备份是一小时以前的：先重新跑 seclog_1_backup.sh，停"; exit 1; }
grep -q "PayModule" houduan/src/app.module.ts && ls houduan/src/pay/pay.core.ts >/dev/null || { echo "后端源码不是新的，停"; exit 1; }
grep -q '"alipay-sdk"' houduan/package.json && grep -q 'node_modules/alipay-sdk' houduan/package-lock.json || { echo "package.json / package-lock.json 里没有 alipay-sdk，停"; exit 1; }
grep -q 'model PayOrder' houduan/prisma/schema.prisma || { echo "schema.prisma 不是新的，停"; exit 1; }
grep -q 'secrets/alipay:/run/alipay:ro' docker-compose.yml && grep -q 'ALIPAY_CERT_DIR' docker-compose.yml || { echo "docker-compose.yml 不是新的，停"; exit 1; }
grep -q '^ALIPAY_APP_ID=' .env && grep -q '^ALIPAY_CERT_DIR=/run/alipay$' .env || { echo ".env 里没有 ALIPAY_APP_ID / ALIPAY_CERT_DIR，停"; exit 1; }
for f in app-private-key.txt alipayCertPublicKey_RSA2.crt alipayRootCert.crt; do [ -s "secrets/alipay/$f" ] || { echo "secrets/alipay/$f 不在，停"; exit 1; }; done
ls secrets/alipay/appCertPublicKey_*.crt >/dev/null 2>&1 || { echo "secrets/alipay/ 里没有应用公钥证书，停"; exit 1; }
echo "secrets/alipay：$(ls secrets/alipay | wc -l) 个文件，目录权限 $(stat -c %a secrets/alipay)，文件权限 $(stat -c %a secrets/alipay/* | sort -u | tr '\n' ' ')"
docker compose config -q && echo "docker-compose.yml 格式没问题" || { echo "docker-compose.yml 有问题，停（什么都没动）"; exit 1; }

Q='SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM information_schema.tables WHERE table_schema="hongniang"; SELECT COUNT(*) FROM conversation; SELECT COUNT(*) FROM message; SELECT COUNT(*) FROM moment; SELECT COUNT(*) FROM chat_group; SELECT COUNT(*) FROM trip; SELECT COUNT(*) FROM report; SELECT COUNT(*) FROM ai_ledger; SELECT COALESCE(SUM(balance),0) FROM ai_wallet'
echo "=== 部署前：用户数 ; 表数 ; 会话数 ; 消息数 ; 动态数 ; 群数 ; 线路数 ; 举报数 ; 牵豆流水条数 ; 所有人的牵豆加起来（微元）==="
docker compose exec -T -e Q="$Q" mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null
echo "=== 重建后端（输出到文件）==="
docker compose up -d --build api > /tmp/hn_pay_up.log 2>&1 </dev/null
echo "compose exit=$?"
tail -n 4 /tmp/hn_pay_up.log
for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' https://gphnai.com/api/emojis || true)
  if [ "$code" = "200" ]; then echo "api up after ${i}x3s"; break; fi
  sleep 3
done
echo "=== containers ==="; docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== 容器里：是不是新代码；证书目录挂进来没有（只读）；镜像里有没有混进私钥 ==="
docker exec hn-api sh -c 'ls dist/src/pay/pay.core.js dist/src/pay/alipay.client.js && ls node_modules/alipay-sdk/package.json'
docker exec hn-api sh -c 'ls /run/alipay | wc -l; touch /run/alipay/x 2>&1 | tail -n 1; echo "ALIPAY_CERT_DIR=$ALIPAY_CERT_DIR ALIPAY_APP_ID=$ALIPAY_APP_ID"'
docker exec hn-api sh -c 'find / -xdev \( -name "app-private-key*" -o -name "*私钥*" \) -not -path "/run/alipay/*" 2>/dev/null | head -n 3; echo "（上面没有东西 = 镜像里没有私钥）"'
echo "=== 启动日志：表结构同步、支付宝就没就绪、报错行 ==="
docker logs hn-api 2>&1 | grep -iE 'database is|in sync|data loss' | tail -n 3
docker logs hn-api 2>&1 | grep -E '\[Pay\]' | tail -n 5
docker logs hn-api 2>&1 | grep -iE 'error|exception' | grep -v 'APNIC' | tail -n 8 || true
echo "=== 部署后：表数应该多 3，别的都不变 ==="
docker compose exec -T -e Q="$Q" mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null
echo "=== 新表（应该是三张，都是空的）；充值开关（没有这一行 = 关）==="
docker compose exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT table_name, table_rows FROM information_schema.tables WHERE table_schema=\"hongniang\" AND table_name LIKE \"pay\\_%\" ORDER BY table_name; SELECT COUNT(*) FROM pay_order; SELECT COUNT(*) FROM pay_refund; SELECT COUNT(*) FROM pay_notify; SELECT \`key\`, value FROM sys_setting WHERE \`key\`=\"pay_topup_on\"" 2>/dev/null' </dev/null
echo "=== 接口 ==="
echo "原来的接口 /api/emojis：$(curl -s -o /dev/null -m 10 -w '%{http_code}' https://gphnai.com/api/emojis)"
echo "问一个不存在的订单（应该是 404 没有这笔订单）：$(curl -s -m 10 'https://gphnai.com/api/pay/result?no=P261209000000AAAAAAAAAAAA' | head -c 120)"
echo "没登录下单（应该是 401）：$(curl -s -m 10 -X POST -H 'Content-Type: application/json' -d '{"yuan":1}' https://gphnai.com/api/pay/topup | head -c 120)"
echo "没登录看后台订单（应该是 401）：$(curl -s -m 10 https://gphnai.com/api/admin/pay/orders | head -c 120)"
echo "瞎编一条支付宝通知（应该原样回 fail 四个字母，不是 JSON）：$(curl -s -m 10 -X POST -d 'out_trade_no=P261209000000AAAAAAAAAAAA&trade_status=TRADE_SUCCESS&total_amount=1.00&app_id=2021007130641669&sign_type=RSA2&sign=AAAA' https://gphnai.com/api/pay/alipay/notify | head -c 60)"
echo "那条瞎编的通知留底了没有（验签 0 = 没过）："
docker compose exec -T mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT id, order_no, trade_status, verified, result, note, ip FROM pay_notify ORDER BY id DESC LIMIT 2" 2>/dev/null' </dev/null
echo "ws $(curl -s -o /dev/null -m 5 --http1.1 -w '%{http_code}' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://gphnai.com/ws || true)"
echo "=== done ==="
