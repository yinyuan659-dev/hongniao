# Closing one's own account ("注销账号", 2026-12-14): rebuilds the backend with src/account/ (GET / POST /api/account/close).
# NO table or column changes and no setting is written: user.status only gets a third value (2 = closed by the user).
# Stops without touching anything unless iap_1_backup.sh ran within the last hour and the uploaded source is the new one.
# Nothing is written to the database by this script. Running it twice is harmless.
cd /opt/hongniang
echo "=== prerequisites ==="
ls -d backup/hongniang-*.sql.gz >/dev/null 2>&1 || { echo "no database backup. stop"; exit 1; }
LAST=$(ls backup/hongniang-*.sql.gz | sort | tail -n 1)
AGE=$(( $(date +%s) - $(stat -c %Y "$LAST") ))
echo "latest database backup: $LAST ($AGE s ago)"
[ "$AGE" -lt 3600 ] || { echo "the latest backup is older than an hour: run iap_1_backup.sh again. stop"; exit 1; }
grep -q 'getKycFeeMicro' houduan/src/common/kyc-gate.ts && grep -q 'getKycFeeMicro' houduan/src/kyc/kyc.service.ts && grep -q 'getKycFeeMicro' houduan/src/kyc/recover.service.ts && grep -q 'kycFeeMicroOf' houduan/src/admin/admin.controller.ts || { echo "backend source does not have the fee setting. stop"; exit 1; }
ls houduan/src/account/account.rules.ts houduan/src/account/account.service.ts houduan/src/account/account.controller.ts houduan/src/account/account.module.ts >/dev/null && grep -q 'AccountModule' houduan/src/app.module.ts && grep -q 'revokeAll' houduan/src/auth/device.service.ts || { echo "backend source does not have the account module. stop"; exit 1; }
grep -q 'THANKS_IAP_TEST_YUAN' houduan/src/marry/marry.rules.ts || { echo "the source is older than what is running (8-yuan test tier missing): wrong folder uploaded? stop"; exit 1; }
grep -q 'model RewardWithdraw' houduan/prisma/schema.prisma && grep -q 'IapNotifyController' houduan/src/pay/pay.module.ts && grep -q 'model PushDevice' houduan/prisma/schema.prisma || { echo "the source is older than what is running: wrong folder uploaded? stop"; exit 1; }

sql() { docker compose exec -T -e Q="$1" mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null; }
gsql() { sql "SET SESSION group_concat_max_len = 1000000; $1"; }
Q='SELECT COUNT(*) FROM information_schema.tables WHERE table_schema="hongniang"; SELECT COUNT(*) FROM information_schema.columns WHERE table_schema="hongniang"; SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM conversation; SELECT COUNT(*) FROM message; SELECT COUNT(*) FROM pay_order; SELECT COALESCE(SUM(amount),0) FROM pay_order; SELECT COUNT(*) FROM pay_notify; SELECT COUNT(*) FROM ai_ledger; SELECT COALESCE(SUM(balance),0) FROM ai_wallet; SELECT COUNT(*) FROM notification; SELECT COUNT(*) FROM match_action; SELECT COUNT(*) FROM marriage; SELECT COUNT(*) FROM referral_reward; SELECT COUNT(*) FROM reward_withdraw; SELECT COUNT(*) FROM push_device; SELECT COUNT(*) FROM user_payee; SELECT COUNT(*) FROM sys_setting'
C="SELECT MD5(GROUP_CONCAT(CONCAT(table_name,'.',column_name,':',column_type,':',is_nullable,':',IFNULL(column_default,'')) ORDER BY table_name, ordinal_position SEPARATOR '|')) FROM information_schema.columns WHERE table_schema='hongniang'"
S='SELECT MD5(GROUP_CONCAT(CONCAT(`key`,"=",value) ORDER BY `key` SEPARATOR "|")) FROM sys_setting'
O='SELECT MD5(GROUP_CONCAT(CONCAT(id,":",order_no,":",status,":",amount,":",refunded,":",payee,":",biz,":",channel) ORDER BY id)) FROM pay_order'
echo "=== before: tables ; columns ; users ; conversations ; messages ; orders ; order total ; receipts kept ; bean ledger rows ; beans total ; notices ; likes ; marriages ; rewards ; withdrawals ; push tokens ; payees ; settings ==="
BEFORE=$(sql "$Q" | tr '\n' ' '); echo "$BEFORE"
CB=$(gsql "$C"); SB=$(gsql "$S"); OB=$(gsql "$O")
echo "=== rebuild the backend (output goes to a file) ==="
docker compose up -d --build api > /tmp/hn_account_up.log 2>&1 </dev/null
echo "compose exit=$?"
tail -n 4 /tmp/hn_account_up.log
UP=""
for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' https://gphnai.com/api/emojis || true)
  if [ "$code" = "200" ]; then UP=1; echo "api up after ${i}x3s"; break; fi
  sleep 3
done
[ -n "$UP" ] || echo "✗ the api did not come up within 3 minutes: look at 'docker logs hn-api'; the previous source is in backup/houduan-*"
echo "=== containers ==="; docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== the fee as the running container sees it ==="
docker exec hn-api node -e '
const { PrismaClient } = require("@prisma/client");
const g = require("/app/dist/src/common/kyc-gate.js");
(async () => {
  const p = new PrismaClient();
  const row = await p.sysSetting.findUnique({ where: { key: "kyc_fee_micro" } });
  const fee = await g.getKycFeeMicro(p, true);
  console.log("setting row kyc_fee_micro: " + (row ? row.value : "(none: the default applies)"));
  console.log("fee now: " + g.kycFeeBeans(fee) + " beans (" + fee + " micro) ; default " + g.kycFeeBeans(g.KYC_FEE_DEFAULT_MICRO) + " ; KYC_FEE_MICRO constant gone: " + (g.KYC_FEE_MICRO === undefined));
  console.log("verification required: " + (await g.getKycRequired(p, true)));
  const r = require("/app/dist/src/pay/iap.rules.js");
  console.log("iPhone thank-you products (unchanged): " + r.IAP_THANKS_PRODUCTS.map((x) => x.id.split(".").pop()).join(" "));
  await p.$disconnect();
})().catch((e) => { console.error("FAILED", String(e && e.message || e).slice(0, 300)); process.exit(1); });
' </dev/null
echo "accounts by status (0 normal ; 1 banned / merged ; 2 closed by the user): $(sql 'SELECT GROUP_CONCAT(CONCAT(status,"=",n) ORDER BY status SEPARATOR " ; ") FROM (SELECT status, COUNT(*) n FROM user GROUP BY status) t')"
docker logs hn-api 2>&1 | grep -E 'Mapped \{/api/account' | sed 's/\x1b\[[0-9;]*m//g' | sed 's/.*Mapped /Mapped /' | cut -c1-80
echo "=== start-up log: schema sync, push and Alipay still ready, error lines ==="
docker logs hn-api 2>&1 | grep -iE 'database is|in sync|data loss|warn.*column|drop' | tail -n 4
docker logs hn-api 2>&1 | grep -E '\[Push\]|\[Pay\]' | sed 's/\x1b\[[0-9;]*m//g' | cut -c1-120 | tail -n 2
echo "marry / iap routes mapped: $(docker logs hn-api 2>&1 | grep -cE 'Mapped \{/api/(marry|admin/marry|pay/iap)')"
docker logs --since 5m hn-api 2>&1 | grep -iE 'error|exception' | grep -v 'APNIC' | tail -n 8 || true
echo "=== after: every number should be the same as before ==="
AFTER=$(sql "$Q" | tr '\n' ' '); echo "$AFTER"
[ "$BEFORE" = "$AFTER" ] && echo "✓ tables, columns and every row count: unchanged" || echo "✗ a number changed (or someone used the App during these seconds): before $BEFORE / after $AFTER"
[ -n "$CB" ] && [ "$CB" = "$(gsql "$C")" ] && echo "✓ every table and column (name, type, nullable, default) is unchanged" || echo "✗ a table changed (or the query failed)"
[ -n "$SB" ] && [ "$SB" = "$(gsql "$S")" ] && echo "✓ every setting (all switches among them) is exactly as before" || echo "✗ a setting changed (or the query failed)"
[ -n "$OB" ] && [ "$OB" = "$(gsql "$O")" ] && echo "✓ every existing order is exactly as before" || echo "✗ an order changed (or the query failed)"
echo "=== switches (no row = off) ==="
sql 'SELECT `key`, value FROM sys_setting WHERE `key` IN ("marry_on","pay_iap_on","pay_iap_sandbox_all","pay_iap_sandbox_users","pay_topup_on","kyc_required") ORDER BY `key`'
echo "=== endpoints ==="
g() { curl -s -m 10 "$@" | head -c 110; echo; }
echo -n "/api/emojis: "; curl -s -o /dev/null -m 10 -w '%{http_code}\n' https://gphnai.com/api/emojis
echo -n "iap config without login (401): "; g https://gphnai.com/api/pay/iap/config
echo -n "may I close my account, without login (401): "; g https://gphnai.com/api/account/close
echo -n "close my account without login (401, nothing happens): "; g -X POST -H 'Content-Type: application/json' -d '{"word":"x"}' https://gphnai.com/api/account/close
echo -n "admin portrait without login (401): "; g https://gphnai.com/api/admin/users/1/card
echo -n "kyc status without login (401): "; g https://gphnai.com/api/kyc/status
echo -n "admin kyc config without login (401): "; g https://gphnai.com/api/admin/kyc/config
echo -n "my rewards without login (401): "; g https://gphnai.com/api/marry/rewards
echo -n "thank-you order without login (401): "; g -X POST -H 'Content-Type: application/json' -d '{"yuan":520}' https://gphnai.com/api/pay/thanks
echo "ws $(curl -s -o /dev/null -m 5 --http1.1 -w '%{http_code}' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://gphnai.com/ws || true)"
echo "=== done ==="
