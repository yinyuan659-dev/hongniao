# 部署「注册时不再按 IP 猜邀请人」（2026-12-12，用户定的：全关掉，App 里注册的人自己到「我的邀请人」里填）。
# 先决条件（少一样就停，什么都不动）：
#   ① 一小时内跑过 bind_1_backup.sh（配置、数据库、上一版后端源码各留一份）；
#   ② 新的后端源码已经传到 /opt/hongniang/houduan（auth.service.ts 里不再有 inviteClick；「我的邀请人」那三个接口还在）。
# 做的事：重建后端镜像和容器。**不加表、不加列、不改数据**（invite_click 表和里面的记录都留着，只是注册时不再读它）。
# 这条脚本跑两遍也没事：第二遍只是再重建一次容器。
cd /opt/hongniang
echo "=== 先决条件 ==="
ls -d backup/hongniang-*.sql.gz >/dev/null 2>&1 || { echo "没有数据库备份，停"; exit 1; }
LAST=$(ls backup/hongniang-*.sql.gz | sort | tail -n 1)
AGE=$(( $(date +%s) - $(stat -c %Y "$LAST") ))
echo "最近一份数据库备份：$LAST（$AGE 秒前）"
[ "$AGE" -lt 3600 ] || { echo "最近的备份是一小时以前的：先重新跑 bind_1_backup.sh，停"; exit 1; }
if grep -q 'inviteClick\|claimedBy' houduan/src/auth/auth.service.ts; then echo "auth.service.ts 里还有按 IP 猜的那一段，后端源码不是新的，停"; exit 1; fi
grep -q 'bindLookup' houduan/src/invite/invite.service.ts && grep -q "lookup/:code" houduan/src/invite/invite.controller.ts && grep -q 'canBindInviter' houduan/src/trip/trip.service.ts || { echo "「我的邀请人」那批不在（传错了？），停"; exit 1; }
ls houduan/src/pay/iap.core.ts houduan/src/pay/iap.controller.ts >/dev/null && grep -q 'model UserPayee' houduan/prisma/schema.prisma && grep -q '"alipay-sdk"' houduan/package.json || { echo "内购那批 / schema.prisma / package.json 不对（传错目录了？），停"; exit 1; }

sql() { docker compose exec -T -e Q="$1" mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null; }
Q='SELECT COUNT(*) FROM information_schema.tables WHERE table_schema="hongniang"; SELECT COUNT(*) FROM information_schema.columns WHERE table_schema="hongniang"; SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM trip; SELECT COUNT(*) FROM trip_order; SELECT COUNT(*) FROM conversation; SELECT COUNT(*) FROM message; SELECT COUNT(*) FROM chat_group; SELECT COUNT(*) FROM pay_order; SELECT COALESCE(SUM(amount),0) FROM pay_order; SELECT COUNT(*) FROM pay_notify; SELECT COUNT(*) FROM ai_ledger; SELECT COALESCE(SUM(balance),0) FROM ai_wallet; SELECT COUNT(*) FROM user_payee; SELECT COUNT(*) FROM sys_setting; SELECT COUNT(*) FROM follow; SELECT COUNT(*) FROM invite_click'
echo "=== 部署前：表数 ; 所有表的列数 ; 用户 ; 线路 ; 约单 ; 会话 ; 消息 ; 群 ; 订单数 ; 订单金额合计 ; 通知 ; 牵豆流水 ; 牵豆合计 ; 收款方式 ; 设置项 ; 关注 ; 推荐链接被打开的记录 ==="
BEFORE=$(sql "$Q" | tr '\n' ' ')
echo "$BEFORE"
echo "=== 推荐链接被打开的记录（编号 ; 推荐人 ; 平台 ; 被谁认领 ; 时间）：17:30 那条应该是被 10 号认领的 ==="
sql 'SELECT id, inviter_id, platform, IFNULL(claimed_by,"-"), created_at FROM invite_click ORDER BY id'
echo "=== 操作日志里补绑的留底（18:08 实测真绑过一次：应该有 1 行，11 号绑 4 号）==="
sql 'SELECT id, user_id, action, detail, status, created_at FROM op_log WHERE action="invite.bind" ORDER BY id'
C='SELECT MD5(GROUP_CONCAT(CONCAT(table_name,".",column_name,":",column_type,":",is_nullable,":",IFNULL(column_default,"")) ORDER BY table_name, ordinal_position SEPARATOR "|")) FROM information_schema.columns WHERE table_schema="hongniang"'
I='SELECT GROUP_CONCAT(CONCAT(id,":",IFNULL(inviter_id,"-")) ORDER BY id) FROM user'
K='SELECT GROUP_CONCAT(CONCAT(id,":",inviter_id,":",IFNULL(claimed_by,"-")) ORDER BY id) FROM invite_click'
T='SELECT GROUP_CONCAT(CONCAT(id,":",status,":",confirmed,":",quota,":",price,":",pay_mode,":",deposit,":",balance) ORDER BY id) FROM trip'
P='SELECT GROUP_CONCAT(CONCAT(user_id,":",name,":",wx_code,":",ali_code) ORDER BY user_id) FROM user_payee'
L='SELECT GROUP_CONCAT(CONCAT(id,":",is_leader) ORDER BY id) FROM user'
S='SELECT GROUP_CONCAT(CONCAT(`key`,"=",value) ORDER BY `key` SEPARATOR "|") FROM sys_setting'
gsql() { sql "SET SESSION group_concat_max_len = 1000000; $1"; }
CB=$(gsql "$C"); IB=$(gsql "$I"); KB=$(gsql "$K"); TB=$(gsql "$T"); PB=$(gsql "$P"); LB=$(gsql "$L"); SB=$(gsql "$S")
echo "=== 重建后端（输出到文件）==="
docker compose up -d --build api > /tmp/hn_noip_up.log 2>&1 </dev/null
echo "compose exit=$?"
tail -n 4 /tmp/hn_noip_up.log
for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' https://gphnai.com/api/emojis || true)
  if [ "$code" = "200" ]; then echo "api up after ${i}x3s"; break; fi
  sleep 3
done
echo "=== containers ==="; docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== 容器里是不是新代码（第一个数应该是 0：注册那里不再碰 inviteClick；后两个不是 0：「我的邀请人」还在）==="
docker exec hn-api sh -c 'grep -c "inviteClick" dist/src/auth/auth.service.js; grep -c "bindLookup" dist/src/invite/invite.service.js; grep -c "canBindInviter" dist/src/trip/trip.service.js'
echo "=== 启动日志：表结构同步、支付宝还就绪不、注册和邀请的接口、报错行 ==="
docker logs hn-api 2>&1 | grep -iE 'database is|in sync|data loss|warn.*column|drop' | tail -n 5
docker logs hn-api 2>&1 | grep -E '\[Pay\]' | tail -n 3
docker logs hn-api 2>&1 | grep -E 'auth/register|auth/enter|app/invite' | sed 's/\x1b\[[0-9;]*m//g' | cut -c1-140 | tail -n 10
docker logs hn-api 2>&1 | grep -iE 'error|exception' | grep -v 'APNIC' | tail -n 8 || true
echo "=== 部署后：每一项都应该和部署前一样 ==="
AFTER=$(sql "$Q" | tr '\n' ' ')
echo "$AFTER"
[ "$BEFORE" = "$AFTER" ] && echo "✓ 表数、列数、用户、线路、约单、会话、消息、群、订单、金额、通知、牵豆、收款方式、设置项、关注、打开记录：前后都一样" || echo "✗ 有数变了（也可能是这几十秒里正好有人在用）：前 $BEFORE ／ 后 $AFTER"
[ -n "$CB" ] && [ "$CB" = "$(gsql "$C")" ] && echo "✓ 每一张表的每一列（名字、类型、能不能空、默认值）都没变" || echo "✗ 表结构有变化（或者没查出来）"
[ -n "$IB" ] && [ "$IB" = "$(gsql "$I")" ] && echo "✓ 每个账号的邀请人都没变（用户 id:邀请人 id，- = 没有）：$IB" || echo "✗ 邀请人有变化（或者没查出来）"
[ -n "$KB" ] && [ "$KB" = "$(gsql "$K")" ] && echo "✓ 打开记录一条没动（编号:推荐人:被谁认领）：$KB" || echo "✗ 打开记录有变化（或者没查出来）"
[ -n "$TB" ] && [ "$TB" = "$(gsql "$T")" ] && echo "✓ 现有的每一条线路（含 16、20）都没变：$TB" || echo "✗ 线路有变化（或者没查出来）"
[ -n "$PB" ] && [ "$PB" = "$(gsql "$P")" ] && echo "✓ 收款方式（男测试号的两张假码）没变" || echo "✗ 收款方式有变化（或者没查出来）"
[ -n "$LB" ] && [ "$LB" = "$(gsql "$L")" ] && echo "✓ 每个账号是不是领队：没变（$LB）" || echo "✗ 领队身份有变化（或者没查出来）"
[ -n "$SB" ] && [ "$SB" = "$(gsql "$S")" ] && echo "✓ 所有设置项（充值开关、内购开关…）一个没变" || echo "✗ 设置项有变化（或者没查出来）"
echo "=== 接口 ==="
g() { curl -s -m 10 "$@" | head -c 110; echo; }
echo -n "原来的接口 /api/emojis：";                         curl -s -o /dev/null -m 10 -w '%{http_code}\n' https://gphnai.com/api/emojis
echo -n "没登录问我的邀请人（401）：";                       g https://gphnai.com/api/app/invite/inviter
echo -n "没登录绑定（401）：";                               g -X POST -H 'Content-Type: application/json' -d '{"code":"711405"}' https://gphnai.com/api/app/invite/bind
echo -n "名片接口问一个不存在的 ID（404）：";                g https://gphnai.com/api/app/invite/card/000000
echo -n "没登录取内购的配置（401，内购那批还在）：";         g https://gphnai.com/api/pay/iap/config
echo -n "退款的接口还是没有（Cannot POST）：";               g -X POST https://gphnai.com/api/admin/pay/orders/0/refund
echo "ws $(curl -s -o /dev/null -m 5 --http1.1 -w '%{http_code}' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://gphnai.com/ws || true)"
echo "=== done ==="
