# Marriage confirmation / thank-you payments / referral rewards, step 1 on the server (2026-12-12): rebuild the backend.
# Stops without touching anything unless: iap_1_backup.sh ran within the last hour, and the new backend source is uploaded.
# What changes: TWO new tables, marriage and referral_reward (fields approved by the owner 2026-12-12). No existing table or column changes.
# The feature is OFF after this (sys_setting has no marry_on row): nothing shows up anywhere until it is switched on in the back office.
# Running it twice is harmless.
cd /opt/hongniang
echo "=== prerequisites ==="
ls -d backup/hongniang-*.sql.gz >/dev/null 2>&1 || { echo "no database backup. stop"; exit 1; }
LAST=$(ls backup/hongniang-*.sql.gz | sort | tail -n 1)
AGE=$(( $(date +%s) - $(stat -c %Y "$LAST") ))
echo "latest database backup: $LAST ($AGE s ago)"
[ "$AGE" -lt 3600 ] || { echo "the latest backup is older than an hour: run iap_1_backup.sh again. stop"; exit 1; }
ls houduan/src/marry/marry.rules.ts houduan/src/marry/marry.core.ts houduan/src/marry/marry.service.ts houduan/src/marry/marry.controller.ts houduan/src/common/marry-gate.ts >/dev/null || { echo "backend source is not the new one. stop"; exit 1; }
grep -q 'model Marriage' houduan/prisma/schema.prisma && grep -q 'model ReferralReward' houduan/prisma/schema.prisma && grep -q 'MarryService' houduan/src/pay/pay.module.ts && grep -q 'createThanks' houduan/src/pay/pay.core.ts || { echo "schema / pay.module / pay.core are not the new ones. stop"; exit 1; }
grep -q 'model PushDevice' houduan/prisma/schema.prisma && grep -q 'mergedFrom' houduan/src/pay/iap.core.ts || { echo "the source is older than what is running (push / merged-account fix missing): wrong folder uploaded? stop"; exit 1; }

sql() { docker compose exec -T -e Q="$1" mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null; }
gsql() { sql "SET SESSION group_concat_max_len = 1000000; $1"; }
NEW='"marriage","referral_reward"'
Q='SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM conversation; SELECT COUNT(*) FROM message; SELECT COUNT(*) FROM pay_order; SELECT COALESCE(SUM(amount),0) FROM pay_order; SELECT COUNT(*) FROM ai_ledger; SELECT COALESCE(SUM(balance),0) FROM ai_wallet; SELECT COUNT(*) FROM notification; SELECT COUNT(*) FROM match_action; SELECT COUNT(*) FROM push_device; SELECT COUNT(*) FROM sys_setting'
C="SELECT MD5(GROUP_CONCAT(CONCAT(table_name,'.',column_name,':',column_type,':',is_nullable,':',IFNULL(column_default,'')) ORDER BY table_name, ordinal_position SEPARATOR '|')) FROM information_schema.columns WHERE table_schema='hongniang' AND table_name NOT IN ($NEW)"
N="SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='hongniang' AND table_name NOT IN ($NEW)"
echo "=== before: users ; conversations ; messages ; orders ; order total ; bean ledger rows ; beans total ; notices ; likes ; push tokens ; settings ==="
BEFORE=$(sql "$Q" | tr '\n' ' '); echo "$BEFORE"
CB=$(gsql "$C"); NB=$(sql "$N")
echo "tables (without the two new ones): $NB"
echo "=== rebuild the backend (output goes to a file) ==="
docker compose up -d --build api > /tmp/hn_marry_up.log 2>&1 </dev/null
echo "compose exit=$?"
tail -n 4 /tmp/hn_marry_up.log
UP=""
for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' https://gphnai.com/api/emojis || true)
  if [ "$code" = "200" ]; then UP=1; echo "api up after ${i}x3s"; break; fi
  sleep 3
done
[ -n "$UP" ] || echo "✗ the api did not come up within 3 minutes: look at 'docker logs hn-api'; the previous source is in backup/houduan-*"
echo "=== containers ==="; docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== the container runs the new code ==="
docker exec hn-api sh -c 'ls dist/src/marry/marry.core.js dist/src/marry/marry.service.js dist/src/common/marry-gate.js'
echo "=== start-up log: schema sync, push and Alipay still ready, routes, error lines ==="
docker logs hn-api 2>&1 | grep -iE 'database is|in sync|data loss|warn.*column|drop' | tail -n 5
docker logs hn-api 2>&1 | grep -E '\[Push\]|\[Pay\]' | sed 's/\x1b\[[0-9;]*m//g' | cut -c1-160 | tail -n 3
docker logs hn-api 2>&1 | grep -E 'MarryController|MarryAdminController|/api/marry/|/api/pay/thanks|/api/pay/ticket/thanks' | sed 's/\x1b\[[0-9;]*m//g' | cut -c1-140 | tail -n 14
docker logs --since 5m hn-api 2>&1 | grep -iE 'error|exception' | grep -v 'APNIC' | tail -n 8 || true
echo "=== after: every number should be the same as before ==="
AFTER=$(sql "$Q" | tr '\n' ' '); echo "$AFTER"
[ "$BEFORE" = "$AFTER" ] && echo "✓ users, conversations, messages, orders, beans, notices, likes, push tokens, settings: unchanged" || echo "✗ a number changed (or someone used the App during these seconds): before $BEFORE / after $AFTER"
[ -n "$CB" ] && [ "$CB" = "$(gsql "$C")" ] && [ "$NB" = "$(sql "$N")" ] && echo "✓ every existing table and column (name, type, nullable, default) is unchanged" || echo "✗ an existing table changed (or the query failed)"
echo "=== the two new tables ==="
for t in marriage referral_reward; do
  echo "-- $t"
  sql "SELECT CONCAT(column_name, ' ', column_type, IF(is_nullable='YES',' null','')) FROM information_schema.columns WHERE table_schema='hongniang' AND table_name='$t' ORDER BY ordinal_position"
  sql "SELECT CONCAT('rows: ', COUNT(*)) FROM $t"
done
echo "=== the switch (no row = off) and the fee settings ==="
sql 'SELECT `key`, value FROM sys_setting WHERE `key` IN ("marry_on","thanks_fee_bp_alipay","thanks_fee_bp_wechat","referral_default_rate","kyc_required","pay_iap_on","pay_topup_on")'
echo "=== the queries the new code runs, against the real database (read-only) ==="
docker exec hn-api node -e '
const { PrismaClient } = require("@prisma/client");
const { PrismaMarryStore } = require("/app/dist/src/marry/marry.service.js");
const { marriedAmong } = require("/app/dist/src/common/marry-gate.js");
(async () => {
  const p = new PrismaClient();
  const s = new PrismaMarryStore(p);
  const u = await p.user.findFirst({ orderBy: { id: "asc" }, select: { id: true } });
  const v = await p.user.findFirst({ orderBy: { id: "desc" }, select: { id: true } });
  const out = {
    user: !!(await s.user(u.id)), mutualLike: await s.mutualLike(u.id, v.id), byPair: await s.byPair("0_0"), confirmedOf: await s.confirmedOf(u.id),
    pendingStartedBy: (await s.pendingStartedBy(u.id)).length, thanksPaid: (await s.thanksPaid(u.id)).length, rewardsOf: (await s.rewardsOf(u.id, 5)).length,
    payeeReady: await s.payeeReady(u.id), expirePending: await s.expirePending(new Date(0), new Date()), autoDone: await s.autoDone(new Date(0), new Date()),
    marriedAmong: (await marriedAmong(p, [u.id, v.id])).size,
  };
  console.log(JSON.stringify(out));
  await p.$disconnect();
})().catch((e) => { console.error("FAILED", String(e && e.message || e).slice(0, 300)); process.exit(1); });
' </dev/null
echo "=== endpoints ==="
g() { curl -s -m 10 "$@" | head -c 110; echo; }
echo -n "/api/emojis: "; curl -s -o /dev/null -m 10 -w '%{http_code}\n' https://gphnai.com/api/emojis
echo -n "my marriage without login (401): "; g https://gphnai.com/api/marry/mine
echo -n "claim without login (401): "; g -X POST -H 'Content-Type: application/json' -d '{"peerId":"1"}' https://gphnai.com/api/marry/claim
echo -n "thank-you order without login (401): "; g -X POST -H 'Content-Type: application/json' -d '{"yuan":66}' https://gphnai.com/api/pay/thanks
echo -n "thank-you by a made-up ticket (400, expired): "; g -X POST -H 'Content-Type: application/json' -d '{"ticket":"000000000000000000000000000000000000000000000000","yuan":66}' https://gphnai.com/api/pay/ticket/thanks
echo -n "admin config without login (401): "; g https://gphnai.com/api/admin/marry/config
echo -n "admin rewards without login (401): "; g https://gphnai.com/api/admin/marry/rewards
echo -n "top-up order without login (401, unchanged): "; g -X POST -H 'Content-Type: application/json' -d '{"yuan":1}' https://gphnai.com/api/pay/topup
echo "ws $(curl -s -o /dev/null -m 5 --http1.1 -w '%{http_code}' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://gphnai.com/ws || true)"
echo "=== done ==="
