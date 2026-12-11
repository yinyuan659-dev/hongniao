# 部署支付第 2 步「领队用自己的收款码收旅行款」的后端（2026-12-09）。先决条件（少一样就停，什么都不动）：
#   ① 一小时内跑过 trippay_1_backup.sh（配置、数据库、上一版后端源码各留一份）；
#   ② 新的后端源码已经传到 /opt/hongniang/houduan（多了 src/pay/trip-pay.service.ts、payee.service.ts，schema 里有 UserPayee）。
# 做的事：重建后端镜像和容器。容器启动时自己同步表结构——**线路表加 3 列、订单表加 3 列、新建一张 user_payee，现有的数据不动**
# （新加的列都有默认值或者可以是空的）。不动 docker-compose.yml、.env、证书、nginx、网页；充值开关不动。
# 这条脚本跑两遍也没事：第二遍只是再重建一次容器，表结构已经是新的。
cd /opt/hongniang
echo "=== 先决条件 ==="
ls -d backup/hongniang-*.sql.gz >/dev/null 2>&1 || { echo "没有数据库备份，停"; exit 1; }
LAST=$(ls backup/hongniang-*.sql.gz | sort | tail -n 1)
AGE=$(( $(date +%s) - $(stat -c %Y "$LAST") ))
echo "最近一份数据库备份：$LAST（$AGE 秒前）"
[ "$AGE" -lt 3600 ] || { echo "最近的备份是一小时以前的：先重新跑 trippay_1_backup.sh，停"; exit 1; }
ls houduan/src/pay/trip-pay.service.ts houduan/src/pay/payee.service.ts houduan/src/pay/trippay.rules.ts >/dev/null || { echo "后端源码不是新的，停"; exit 1; }
grep -q 'model UserPayee' houduan/prisma/schema.prisma && grep -q 'pay_mode' houduan/prisma/schema.prisma && grep -q 'remind_at' houduan/prisma/schema.prisma || { echo "schema.prisma 不是新的，停"; exit 1; }
grep -q 'TripPayController' houduan/src/pay/pay.module.ts && grep -q "private/:dir" houduan/src/upload/upload.controller.ts || { echo "pay.module.ts / upload.controller.ts 不是新的，停"; exit 1; }
grep -q '"alipay-sdk"' houduan/package.json || { echo "package.json 里没有 alipay-sdk（传错目录了？），停"; exit 1; }

sql() { docker compose exec -T -e Q="$1" mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null; }
Q='SELECT COUNT(*) FROM information_schema.tables WHERE table_schema="hongniang"; SELECT COUNT(*) FROM information_schema.columns WHERE table_schema="hongniang" AND table_name="trip"; SELECT COUNT(*) FROM information_schema.columns WHERE table_schema="hongniang" AND table_name="pay_order"; SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM trip; SELECT COUNT(*) FROM trip_order; SELECT COUNT(*) FROM conversation; SELECT COUNT(*) FROM message; SELECT COUNT(*) FROM chat_group; SELECT COUNT(*) FROM pay_order; SELECT COALESCE(SUM(amount),0) FROM pay_order; SELECT COALESCE(SUM(refunded),0) FROM pay_order; SELECT COUNT(*) FROM pay_refund; SELECT COUNT(*) FROM pay_notify; SELECT COUNT(*) FROM ai_ledger; SELECT COALESCE(SUM(balance),0) FROM ai_wallet'
echo "=== 部署前：表数 ; trip 列数 ; pay_order 列数 ; 用户 ; 线路 ; 约单 ; 会话 ; 消息 ; 群 ; 订单数 ; 订单金额合计 ; 已退合计 ; 退款单 ; 通知 ; 牵豆流水 ; 牵豆合计 ==="
BEFORE=$(sql "$Q" | tr '\n' ' ')
echo "$BEFORE"
O='SELECT GROUP_CONCAT(CONCAT(id,":",status,":",amount,":",refunded,":",payee,":",biz) ORDER BY id) FROM pay_order'
T='SELECT GROUP_CONCAT(CONCAT(id,":",status,":",confirmed,":",quota,":",price) ORDER BY id) FROM trip'
OB=$(sql "$O"); TB=$(sql "$T")
echo "=== 重建后端（输出到文件）==="
docker compose up -d --build api > /tmp/hn_trippay_up.log 2>&1 </dev/null
echo "compose exit=$?"
tail -n 4 /tmp/hn_trippay_up.log
for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' https://gphnai.com/api/emojis || true)
  if [ "$code" = "200" ]; then echo "api up after ${i}x3s"; break; fi
  sleep 3
done
echo "=== containers ==="; docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== 容器里是不是新代码 ==="
docker exec hn-api sh -c 'ls dist/src/pay/trip-pay.service.js dist/src/pay/payee.service.js dist/src/pay/trippay.rules.js'
echo "=== 启动日志：表结构同步、支付宝还就绪不、报错行 ==="
docker logs hn-api 2>&1 | grep -iE 'database is|in sync|data loss|warn.*column|drop' | tail -n 5
docker logs hn-api 2>&1 | grep -E '\[Pay\]' | tail -n 3
docker logs hn-api 2>&1 | grep -E 'TripPayController|payee|upload/private' | sed 's/\x1b\[[0-9;]*m//g' | cut -c1-140 | tail -n 6
docker logs hn-api 2>&1 | grep -iE 'error|exception' | grep -v 'APNIC' | tail -n 8 || true
echo "=== 部署后：表数应该多 1，trip 多 3 列，pay_order 多 3 列，后面的都不变 ==="
AFTER=$(sql "$Q" | tr '\n' ' ')
echo "$AFTER"
set -- $BEFORE; b1=$1; b2=$2; b3=$3; shift 3; BREST="$*"
set -- $AFTER;  a1=$1; a2=$2; a3=$3; shift 3; AREST="$*"
if [ "$a1" = "$((b1+1))" ] && [ "$a2" = "$((b2+3))" ] && [ "$a3" = "$((b3+3))" ]; then echo "✓ 第一次部署：表 +1、trip +3 列、pay_order +3 列"
elif [ "$a1" = "$b1" ] && [ "$a2" = "$b2" ] && [ "$a3" = "$b3" ]; then echo "（表和列数前后一样：这条脚本以前跑过，表结构早就是新的了）"
else echo "✗ 表 / 列的数目变化不对：$b1→$a1 $b2→$a2 $b3→$a3"; fi
[ "$BREST" = "$AREST" ] && echo "✓ 用户、线路、约单、会话、消息、群、订单、金额、退款、通知、牵豆：前后都一样" || echo "✗ 有数变了（也可能是这几十秒里正好有人在用）：前 $BREST ／ 后 $AREST"
[ "$OB" = "$(sql "$O")" ] && echo "✓ 现有的每一张订单：状态、金额、已退、收款方、业务都没变" || echo "✗ 订单有变化"
[ "$TB" = "$(sql "$T")" ] && echo "✓ 现有的每一条线路：状态、已定人数、名额、起价都没变" || echo "✗ 线路有变化"
echo "=== 新加的 6 列（表 列 类型 能不能空 默认值）==="
sql 'SELECT table_name, column_name, column_type, is_nullable, IFNULL(column_default,"(无)") FROM information_schema.columns WHERE table_schema="hongniang" AND ((table_name="trip" AND column_name IN ("pay_mode","deposit","balance")) OR (table_name="pay_order" AND column_name IN ("proof","log","remind_at"))) ORDER BY table_name, ordinal_position'
echo "=== 现有线路的收法（应该全是 none 0 0）；现有订单新列的样子（proof 空、log 空、remind_at 空）；新表 user_payee 的行数（0）==="
sql 'SELECT pay_mode, deposit, balance, COUNT(*) FROM trip GROUP BY pay_mode, deposit, balance; SELECT IF(proof="","proof空","proof有"), IF(log IS NULL,"log空","log有"), IF(remind_at IS NULL,"remind空","remind有"), COUNT(*) FROM pay_order GROUP BY 1,2,3; SELECT COUNT(*) FROM user_payee'
echo "=== 接口 ==="
g() { curl -s -m 10 "$@" | head -c 110; echo; }
echo -n "原来的接口 /api/emojis：";                         curl -s -o /dev/null -m 10 -w '%{http_code}\n' https://gphnai.com/api/emojis
echo -n "没登录看收款方式（401）：";                         g https://gphnai.com/api/payee
echo -n "没登录看一条线路怎么付（401）：";                   g https://gphnai.com/api/pay/trip/1
echo -n "没登录点「我付了」（401）：";                       g -X POST -H 'Content-Type: application/json' -d '{"biz":"trip_deposit","via":"wx"}' https://gphnai.com/api/pay/trip/1/claim
echo -n "没登录取别人的收款码（401）：";                     g https://gphnai.com/api/payee/img/1/wx
echo -n "没登录传私有图片（401）：";                         g -X POST -F 'file=@/etc/hostname;type=image/png' https://gphnai.com/api/upload/private/payee
echo -n "没登录看后台的收款码审核（401）：";                 g https://gphnai.com/api/admin/pay/payees
echo -n "没登录给旅行款下结论（401）：";                     g -X POST -H 'Content-Type: application/json' -d '{"result":"paid","note":"x"}' https://gphnai.com/api/admin/pay/orders/1/judge
echo -n "充值的查结果接口还在（问一个不存在的单：404）：";   g 'https://gphnai.com/api/pay/result?no=P261209000000AAAAAAAAAAAA'
echo -n "外面直接开私有桶（403 / 404，不能是 200）：";       curl -s -o /dev/null -m 10 -w '%{http_code}\n' https://gphnai.com/res/hongniang-private/payee/2026-12-09/00000000-0000-0000-0000-000000000000.png
echo "ws $(curl -s -o /dev/null -m 5 --http1.1 -w '%{http_code}' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://gphnai.com/ws || true)"
echo "=== done ==="
