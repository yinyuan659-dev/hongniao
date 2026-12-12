# 部署 iPhone 内购的服务器这一半（2026-12-11）。先决条件（少一样就停，什么都不动）：
#   ① 一小时内跑过 iap_1_backup.sh（配置、数据库、上一版后端源码各留一份）；
#   ② 新的后端源码已经传到 /opt/hongniang/houduan（多了 src/pay/iap.core.ts、iap.service.ts、iap.controller.ts）。
# 做的事：重建后端镜像和容器。**这一次不加表、不加列**：容器启动时同步表结构应该什么都不改（下面会核对每张表的列数前后一样）。
# 不动 docker-compose.yml、.env、证书、nginx、网页；充值开关不动；内购的开关默认是关的（sys_setting 里没有那一行 = 关）。
# 这条脚本跑两遍也没事：第二遍只是再重建一次容器。
cd /opt/hongniang
echo "=== 先决条件 ==="
ls -d backup/hongniang-*.sql.gz >/dev/null 2>&1 || { echo "没有数据库备份，停"; exit 1; }
LAST=$(ls backup/hongniang-*.sql.gz | sort | tail -n 1)
AGE=$(( $(date +%s) - $(stat -c %Y "$LAST") ))
echo "最近一份数据库备份：$LAST（$AGE 秒前）"
[ "$AGE" -lt 3600 ] || { echo "最近的备份是一小时以前的：先重新跑 iap_1_backup.sh，停"; exit 1; }
ls houduan/src/pay/iap.rules.ts houduan/src/pay/iap.core.ts houduan/src/pay/iap.service.ts houduan/src/pay/iap.controller.ts >/dev/null || { echo "后端源码不是新的，停"; exit 1; }
grep -q 'IapController' houduan/src/pay/pay.module.ts && grep -q 'iapOrderNo' houduan/src/pay/iap.rules.ts || { echo "pay.module.ts / iap.rules.ts 不是新的，停"; exit 1; }
grep -q 'model UserPayee' houduan/prisma/schema.prisma && grep -q '"alipay-sdk"' houduan/package.json || { echo "schema.prisma / package.json 不对（传错目录了？），停"; exit 1; }

sql() { docker compose exec -T -e Q="$1" mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null; }
Q='SELECT COUNT(*) FROM information_schema.tables WHERE table_schema="hongniang"; SELECT COUNT(*) FROM information_schema.columns WHERE table_schema="hongniang"; SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM trip; SELECT COUNT(*) FROM trip_order; SELECT COUNT(*) FROM conversation; SELECT COUNT(*) FROM message; SELECT COUNT(*) FROM chat_group; SELECT COUNT(*) FROM pay_order; SELECT COALESCE(SUM(amount),0) FROM pay_order; SELECT COALESCE(SUM(refunded),0) FROM pay_order; SELECT COUNT(*) FROM pay_refund; SELECT COUNT(*) FROM pay_notify; SELECT COUNT(*) FROM ai_ledger; SELECT COALESCE(SUM(balance),0) FROM ai_wallet; SELECT COUNT(*) FROM user_payee; SELECT COUNT(*) FROM sys_setting'
echo "=== 部署前：表数 ; 所有表的列数 ; 用户 ; 线路 ; 约单 ; 会话 ; 消息 ; 群 ; 订单数 ; 订单金额合计 ; 已退合计 ; 退款单 ; 通知 ; 牵豆流水 ; 牵豆合计 ; 收款方式 ; 设置项 ==="
BEFORE=$(sql "$Q" | tr '\n' ' ')
echo "$BEFORE"
# 每张表各有几列、每一列的类型（前后要一字不差）
C='SELECT MD5(GROUP_CONCAT(CONCAT(table_name,".",column_name,":",column_type,":",is_nullable,":",IFNULL(column_default,"")) ORDER BY table_name, ordinal_position SEPARATOR "|")) FROM information_schema.columns WHERE table_schema="hongniang"'
O='SELECT GROUP_CONCAT(CONCAT(id,":",status,":",amount,":",refunded,":",payee,":",biz,":",channel) ORDER BY id) FROM pay_order'
T='SELECT GROUP_CONCAT(CONCAT(id,":",status,":",confirmed,":",quota,":",price,":",pay_mode,":",deposit,":",balance) ORDER BY id) FROM trip'
P='SELECT GROUP_CONCAT(CONCAT(user_id,":",name,":",wx_code,":",ali_code) ORDER BY user_id) FROM user_payee'
L='SELECT GROUP_CONCAT(CONCAT(id,":",is_leader) ORDER BY id) FROM user'
# 拼起来的那一长串默认最多 1024 个字，放宽（要和查询写在同一次里才管用）
gsql() { sql "SET SESSION group_concat_max_len = 1000000; $1"; }
CB=$(gsql "$C"); OB=$(gsql "$O"); TB=$(gsql "$T"); PB=$(gsql "$P"); LB=$(gsql "$L")
echo "=== 重建后端（输出到文件）==="
docker compose up -d --build api > /tmp/hn_iap_up.log 2>&1 </dev/null
echo "compose exit=$?"
tail -n 4 /tmp/hn_iap_up.log
for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' https://gphnai.com/api/emojis || true)
  if [ "$code" = "200" ]; then echo "api up after ${i}x3s"; break; fi
  sleep 3
done
echo "=== containers ==="; docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== 容器里是不是新代码 ==="
docker exec hn-api sh -c 'ls dist/src/pay/iap.rules.js dist/src/pay/iap.core.js dist/src/pay/iap.service.js dist/src/pay/iap.controller.js'
echo "=== 启动日志：表结构同步、支付宝还就绪不、内购的接口、报错行 ==="
docker logs hn-api 2>&1 | grep -iE 'database is|in sync|data loss|warn.*column|drop' | tail -n 5
docker logs hn-api 2>&1 | grep -E '\[Pay\]' | tail -n 3
docker logs hn-api 2>&1 | grep -E 'IapController|IapAdminController|pay/iap' | sed 's/\x1b\[[0-9;]*m//g' | cut -c1-140 | tail -n 8
docker logs hn-api 2>&1 | grep -iE 'error|exception' | grep -v 'APNIC' | tail -n 8 || true
echo "=== 部署后：每一项都应该和部署前一样（这次不加表、不加列）==="
AFTER=$(sql "$Q" | tr '\n' ' ')
echo "$AFTER"
[ "$BEFORE" = "$AFTER" ] && echo "✓ 表数、列数、用户、线路、约单、会话、消息、群、订单、金额、退款、通知、牵豆、收款方式、设置项：前后都一样" || echo "✗ 有数变了（也可能是这几十秒里正好有人在用）：前 $BEFORE ／ 后 $AFTER"
[ -n "$CB" ] && [ "$CB" = "$(gsql "$C")" ] && echo "✓ 每一张表的每一列（名字、类型、能不能空、默认值）都没变" || echo "✗ 表结构有变化（或者没查出来）"
[ -n "$OB" ] && [ "$OB" = "$(gsql "$O")" ] && echo "✓ 现有的每一张订单：状态、金额、已退、收款方、业务、通道都没变" || echo "✗ 订单有变化（或者没查出来）"
[ -n "$TB" ] && [ "$TB" = "$(gsql "$T")" ] && echo "✓ 现有的每一条线路（含 16、20）：状态、已定人数、名额、起价、收法都没变：$TB" || echo "✗ 线路有变化（或者没查出来）"
[ -n "$PB" ] && [ "$PB" = "$(gsql "$P")" ] && echo "✓ 收款方式（男测试号的两张假码）没变" || echo "✗ 收款方式有变化（或者没查出来）"
[ -n "$LB" ] && [ "$LB" = "$(gsql "$L")" ] && echo "✓ 每个账号是不是领队：没变（$LB）" || echo "✗ 领队身份有变化（或者没查出来）"
echo "=== 内购的设置（应该一行都没有 = 开关是关的）、苹果的单（0）==="
sql 'SELECT `key`, value FROM sys_setting WHERE `key` LIKE "pay_iap%"; SELECT COUNT(*) FROM pay_order WHERE channel="apple_iap"'
echo "=== 接口 ==="
g() { curl -s -m 10 "$@" | head -c 110; echo; }
echo -n "原来的接口 /api/emojis：";                              curl -s -o /dev/null -m 10 -w '%{http_code}\n' https://gphnai.com/api/emojis
echo -n "没登录取内购的配置（401）：";                            g https://gphnai.com/api/pay/iap/config
echo -n "没登录交凭证（401）：";                                  g -X POST -H 'Content-Type: application/json' -d '{"jws":"a.b.c"}' https://gphnai.com/api/pay/iap/finish
echo -n "没登录看后台的内购设置（401）：";                        g https://gphnai.com/api/admin/pay/iap
echo -n "没登录改后台的内购设置（401）：";                        g -X PUT -H 'Content-Type: application/json' -d '{"on":true}' https://gphnai.com/api/admin/pay/iap
echo -n "没登录看最近的凭证（401）：";                            g https://gphnai.com/api/admin/pay/iap/log
echo -n "不登录查苹果的订单号（404，查不到）：";                  g 'https://gphnai.com/api/pay/result?no=AP2000000812345678'
echo -n "充值的查结果接口还在（问一个不存在的单：404）：";        g 'https://gphnai.com/api/pay/result?no=P261209000000AAAAAAAAAAAA'
echo -n "退款的接口还是没有（Cannot POST）：";                    g -X POST https://gphnai.com/api/admin/pay/orders/0/refund
echo "ws $(curl -s -o /dev/null -m 5 --http1.1 -w '%{http_code}' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://gphnai.com/ws || true)"
echo "=== done ==="
