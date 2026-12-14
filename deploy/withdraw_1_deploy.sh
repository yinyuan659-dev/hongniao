# Reward freeze / withdrawal + thank-you by in-app purchase, step 1 on the server (2026-12-14): rebuild the backend.
# Stops without touching anything unless: iap_1_backup.sh ran within the last hour, the new backend source is uploaded,
# and referral_reward has NO rows.
# What changes in the database (fields approved by the owner 2026-12-14):
#   - ONE new table: reward_withdraw.
#   - referral_reward: five columns go (sent_at, sent_note, done_at, done_by, dispute_note — they moved to reward_withdraw),
#     two come (available_at, withdraw_id), one new index. The container's start-up schema sync (prisma db push
#     --accept-data-loss) would silently drop data in those five columns: that is why the table must be empty.
#   No other table or column changes; no setting is written (the new settings have defaults in the code).
# The API contract changes (GET /marry/rewards, the admin lists): the web app and the back-office web app must be swapped
# right after this (marry_2_web.sh, with _new_web / _new_admin uploaded beforehand).
# Running it twice is harmless: the second run only rebuilds the container again.
cd /opt/hongniang
echo "=== prerequisites ==="
ls -d backup/hongniang-*.sql.gz >/dev/null 2>&1 || { echo "no database backup. stop"; exit 1; }
LAST=$(ls backup/hongniang-*.sql.gz | sort | tail -n 1)
AGE=$(( $(date +%s) - $(stat -c %Y "$LAST") ))
echo "latest database backup: $LAST ($AGE s ago)"
[ "$AGE" -lt 3600 ] || { echo "the latest backup is older than an hour: run iap_1_backup.sh again. stop"; exit 1; }
grep -q 'model RewardWithdraw' houduan/prisma/schema.prisma && grep -q 'openWithdraw' houduan/src/marry/marry.core.ts && grep -q 'IapNotifyController' houduan/src/pay/pay.module.ts \
  && grep -q 'IAP_THANKS_PRODUCTS' houduan/src/pay/iap.rules.ts && grep -q 'serverNotify' houduan/src/pay/iap.core.ts || { echo "backend source is not the new one. stop"; exit 1; }
ls houduan/src/common/marry-gate.ts houduan/src/push/push.service.ts >/dev/null && grep -q 'model PushDevice' houduan/prisma/schema.prisma && grep -q 'mergedFrom' houduan/src/pay/iap.core.ts \
  && grep -q 'createThanks' houduan/src/pay/pay.core.ts && grep -q 'model Marriage' houduan/prisma/schema.prisma || { echo "the source is older than what is running (push / marriage / merged-account fix missing): wrong folder uploaded? stop"; exit 1; }

sql() { docker compose exec -T -e Q="$1" mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null; }
gsql() { sql "SET SESSION group_concat_max_len = 1000000; $1"; }
RR=$(sql 'SELECT COUNT(*) FROM referral_reward')
echo "referral_reward rows: $RR"
[ "$RR" = "0" ] || { echo "referral_reward is not empty (or could not be counted): its columns must not be dropped by the schema sync. stop"; exit 1; }

# The two tables whose shape changes on purpose; everything else is compared column by column
NEW='"referral_reward","reward_withdraw"'
Q='SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM conversation; SELECT COUNT(*) FROM message; SELECT COUNT(*) FROM pay_order; SELECT COALESCE(SUM(amount),0) FROM pay_order; SELECT COUNT(*) FROM pay_notify; SELECT COUNT(*) FROM ai_ledger; SELECT COALESCE(SUM(balance),0) FROM ai_wallet; SELECT COUNT(*) FROM notification; SELECT COUNT(*) FROM match_action; SELECT COUNT(*) FROM marriage; SELECT COUNT(*) FROM push_device; SELECT COUNT(*) FROM user_payee; SELECT COUNT(*) FROM trip; SELECT COUNT(*) FROM trip_order; SELECT COUNT(*) FROM sys_setting'
C="SELECT MD5(GROUP_CONCAT(CONCAT(table_name,'.',column_name,':',column_type,':',is_nullable,':',IFNULL(column_default,'')) ORDER BY table_name, ordinal_position SEPARATOR '|')) FROM information_schema.columns WHERE table_schema='hongniang' AND table_name NOT IN ($NEW)"
N="SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='hongniang' AND table_name NOT IN ($NEW)"
# Every setting (the switches among them), every order, every payee row: must be byte for byte the same afterwards
S='SELECT MD5(GROUP_CONCAT(CONCAT(`key`,"=",value) ORDER BY `key` SEPARATOR "|")) FROM sys_setting'
O='SELECT MD5(GROUP_CONCAT(CONCAT(id,":",order_no,":",status,":",amount,":",refunded,":",payee,":",biz,":",channel) ORDER BY id)) FROM pay_order'
P='SELECT MD5(GROUP_CONCAT(CONCAT(user_id,":",name,":",wx_code,":",ali_code,":",wx_pending,":",ali_pending) ORDER BY user_id)) FROM user_payee'
U='SELECT MD5(GROUP_CONCAT(CONCAT(id,":",status,":",IFNULL(inviter_id,""),":",IFNULL(merged_into,""),":",IFNULL(referral_rate,""),":",is_leader,":",real_status) ORDER BY id)) FROM user'
echo "=== before: users ; conversations ; messages ; orders ; order total ; receipts kept ; bean ledger rows ; beans total ; notices ; likes ; marriages ; push tokens ; payees ; trips ; trip orders ; settings ==="
BEFORE=$(sql "$Q" | tr '\n' ' '); echo "$BEFORE"
CB=$(gsql "$C"); NB=$(sql "$N"); SB=$(gsql "$S"); OB=$(gsql "$O"); PB=$(gsql "$P"); UB=$(gsql "$U")
echo "tables (without referral_reward and reward_withdraw): $NB"
echo "=== rebuild the backend (output goes to a file) ==="
docker compose up -d --build api > /tmp/hn_withdraw_up.log 2>&1 </dev/null
echo "compose exit=$?"
tail -n 4 /tmp/hn_withdraw_up.log
UP=""
for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' https://gphnai.com/api/emojis || true)
  if [ "$code" = "200" ]; then UP=1; echo "api up after ${i}x3s"; break; fi
  sleep 3
done
[ -n "$UP" ] || echo "✗ the api did not come up within 3 minutes: look at 'docker logs hn-api'; the previous source is in backup/houduan-*"
echo "=== containers ==="; docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== the container runs the new code (each number must be 1 or more) ==="
docker exec hn-api sh -c 'grep -c "rewardWithdraw" dist/src/marry/marry.service.js; grep -c "openWithdraw" dist/src/marry/marry.core.js; grep -c "serverNotify" dist/src/pay/iap.core.js; grep -c "thanksProducts" dist/src/pay/iap.core.js'
echo "=== start-up log: schema sync, push and Alipay still ready, the new routes, error lines ==="
docker logs hn-api 2>&1 | grep -iE 'database is|in sync|data loss|warn.*column|drop' | tail -n 6
docker logs hn-api 2>&1 | grep -E '\[Push\]|\[Pay\]' | sed 's/\x1b\[[0-9;]*m//g' | cut -c1-160 | tail -n 3
docker logs hn-api 2>&1 | grep -E 'Mapped \{/api/(marry|admin/marry|pay/iap)' | sed 's/\x1b\[[0-9;]*m//g' | sed 's/.*Mapped /Mapped /' | cut -c1-90 | tail -n 30
docker logs --since 5m hn-api 2>&1 | grep -iE 'error|exception' | grep -v 'APNIC' | tail -n 8 || true
echo "=== after: every number should be the same as before ==="
AFTER=$(sql "$Q" | tr '\n' ' '); echo "$AFTER"
[ "$BEFORE" = "$AFTER" ] && echo "✓ users, conversations, messages, orders, receipts, beans, notices, likes, marriages, push tokens, payees, trips, settings: unchanged" || echo "✗ a number changed (or someone used the App during these seconds): before $BEFORE / after $AFTER"
[ -n "$CB" ] && [ "$CB" = "$(gsql "$C")" ] && [ "$NB" = "$(sql "$N")" ] && echo "✓ every other table and column (name, type, nullable, default) is unchanged" || echo "✗ another table changed (or the query failed)"
[ -n "$SB" ] && [ "$SB" = "$(gsql "$S")" ] && echo "✓ every setting (all switches among them) is exactly as before" || echo "✗ a setting changed (or the query failed)"
[ -n "$OB" ] && [ "$OB" = "$(gsql "$O")" ] && echo "✓ every existing order is exactly as before" || echo "✗ an order changed (or the query failed)"
[ -n "$PB" ] && [ "$PB" = "$(gsql "$P")" ] && echo "✓ payee codes are exactly as before" || echo "✗ a payee row changed (or the query failed)"
[ -n "$UB" ] && [ "$UB" = "$(gsql "$U")" ] && echo "✓ every account: status, inviter, merged-into, referral rate, leader, real-person status unchanged" || echo "✗ an account changed (or someone registered / was verified during these seconds)"
echo "=== the two tables that changed on purpose ==="
for t in referral_reward reward_withdraw; do
  echo "-- $t"
  sql "SELECT CONCAT(column_name, ' ', column_type, IF(is_nullable='YES',' null','')) FROM information_schema.columns WHERE table_schema='hongniang' AND table_name='$t' ORDER BY ordinal_position"
  sql "SELECT CONCAT('indexes: ', GROUP_CONCAT(DISTINCT index_name ORDER BY index_name SEPARATOR ', ')) FROM information_schema.statistics WHERE table_schema='hongniang' AND table_name='$t'"
  sql "SELECT CONCAT('rows: ', COUNT(*)) FROM $t"
done
GONE=$(sql "SELECT COUNT(*) FROM information_schema.columns WHERE table_schema='hongniang' AND table_name='referral_reward' AND column_name IN ('sent_at','sent_note','done_at','done_by','dispute_note')")
CAME=$(sql "SELECT COUNT(*) FROM information_schema.columns WHERE table_schema='hongniang' AND table_name='referral_reward' AND column_name IN ('available_at','withdraw_id')")
[ "$GONE" = "0" ] && [ "$CAME" = "2" ] && echo "✓ referral_reward: the five old columns are gone, the two new ones are there" || echo "✗ referral_reward is not in the new shape (old columns left: $GONE, new columns: $CAME)"
echo "=== switches and settings (no row = default) ==="
sql 'SELECT `key`, value FROM sys_setting WHERE `key` IN ("marry_on","pay_iap_on","pay_iap_sandbox_all","pay_iap_sandbox_users","pay_topup_on","kyc_required","thanks_fee_bp_alipay","thanks_fee_bp_wechat","thanks_fee_bp_apple","reward_freeze_days_alipay","reward_freeze_days_apple","reward_withdraw_min_yuan","referral_default_rate") ORDER BY `key`'
echo "=== the queries the new code runs, against the real database (read-only) ==="
docker exec hn-api node -e '
const { PrismaClient } = require("@prisma/client");
const { PrismaMarryStore } = require("/app/dist/src/marry/marry.service.js");
(async () => {
  const p = new PrismaClient();
  const s = new PrismaMarryStore(p);
  const u = await p.user.findFirst({ orderBy: { id: "asc" }, select: { id: true } });
  const out = {
    user: !!(await s.user(u.id)), confirmedOf: await s.confirmedOf(u.id), thanksPaid: (await s.thanksPaid(u.id)).length,
    rewardsOf: (await s.rewardsOf(u.id, 5)).length, rewardById: await s.rewardById(0n), rewardByOrder: await s.rewardByOrder(0n),
    withdrawsOf: (await s.withdrawsOf(u.id, 5)).length, withdrawById: await s.withdrawById(0n),
    // Conditional updates that match nothing: they prove the statements are valid against the real tables
    moveReward: await s.moveReward(0n, ["todo"], { status: "hold" }), moveWithdraw: await s.moveWithdraw(0n, ["pending"], { status: "sent" }),
    releaseRewards: await s.releaseRewards(0n), autoDone: await s.autoDone(new Date(0), new Date()), payeeReady: await s.payeeReady(u.id),
    adminRewardGroups: (await p.referralReward.groupBy({ by: ["status"], _count: { _all: true }, _sum: { rewardFen: true } })).length,
    adminWithdrawGroups: (await p.rewardWithdraw.groupBy({ by: ["status"], _count: { _all: true }, _sum: { amountFen: true } })).length,
  };
  console.log(JSON.stringify(out));
  await p.$disconnect();
})().catch((e) => { console.error("FAILED", String(e && e.message || e).slice(0, 300)); process.exit(1); });
' </dev/null
echo "=== endpoints (the body the server answers with) ==="
g() { curl -s -m 10 "$@" | head -c 120; echo; }
echo -n "/api/emojis: "; curl -s -o /dev/null -m 10 -w '%{http_code}\n' https://gphnai.com/api/emojis
echo -n "my rewards without login (401): "; g https://gphnai.com/api/marry/rewards
echo -n "withdraw without login (401): "; g -X POST https://gphnai.com/api/marry/withdraw
echo -n "received without login (401): "; g -X POST https://gphnai.com/api/marry/withdraw/1/received
echo -n "dispute without login (401): "; g -X POST -H 'Content-Type: application/json' -d '{}' https://gphnai.com/api/marry/withdraw/1/dispute
echo -n "the old per-reward route is gone (404): "; g -X POST https://gphnai.com/api/marry/rewards/1/received
echo -n "admin withdrawals without login (401): "; g https://gphnai.com/api/admin/marry/withdraws
echo -n "admin mark-as-paid without login (401): "; g -X POST -H 'Content-Type: application/json' -d '{}' https://gphnai.com/api/admin/marry/withdraws/1/sent
echo -n "admin hold without login (401): "; g -X POST -H 'Content-Type: application/json' -d '{"hold":true}' https://gphnai.com/api/admin/marry/rewards/1/hold
echo -n "the old admin route is gone (404): "; g -X POST -H 'Content-Type: application/json' -d '{}' https://gphnai.com/api/admin/marry/rewards/1/sent
echo -n "iap config without login (401): "; g https://gphnai.com/api/pay/iap/config
# This one probe leaves ONE row in pay_notify (channel apple_iap, result rejected), like any unsigned call from outside would
echo -n "Apple notification, empty (HTTP 400, ok false): "; curl -s -m 10 -w ' [http %{http_code}]' -X POST -H 'Content-Type: application/json' -d '{}' https://gphnai.com/api/pay/iap/notify | head -c 120; echo
echo -n "thank-you order without login (401, unchanged): "; g -X POST -H 'Content-Type: application/json' -d '{"yuan":520}' https://gphnai.com/api/pay/thanks
echo -n "top-up order without login (401, unchanged): "; g -X POST -H 'Content-Type: application/json' -d '{"yuan":1}' https://gphnai.com/api/pay/topup
echo "ws $(curl -s -o /dev/null -m 5 --http1.1 -w '%{http_code}' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://gphnai.com/ws || true)"
echo "=== the rejected notification above was kept (channel apple_iap, result rejected) ==="
sql 'SELECT id, verified, result, LEFT(note,60) FROM pay_notify WHERE channel="apple_iap" ORDER BY id DESC LIMIT 1'
echo "=== done ==="
