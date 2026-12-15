# Server panel, step 2 on the server (2026-12-15): rebuild the backend with the panel in it (houduan/src/ops/).
# Stops without touching anything unless:
#   1. iap_1_backup.sh ran within the last hour (configuration, database, previous backend source);
#   2. the new backend source is uploaded:        python deploy/remote.py putdir houduan /opt/hongniang/houduan
#   3. the new docker-compose.yml is uploaded:    python deploy/remote.py put deploy/docker-compose.yml /opt/hongniang/docker-compose.yml
#      (one new line: ./status mounted read-only into the api container, for the host probe's file — ops_1_host.sh).
# Database: ONE new column, srs_node.max_mbps INT NOT NULL DEFAULT 50 (a call node's bandwidth cap; added by the container's
#   start-up schema sync; existing nodes get 50). No other table or column changes — checked below. Nothing is written to
#   sys_setting (the alarm thresholds have defaults in the code; a row appears only when an administrator changes one).
#   Samples and alarms are kept in Redis (keys ops:samples, ops:alerts:open, ops:alerts:log), not in the database.
# The API only gains endpoints (/api/admin/ops/*; srs-nodes accept and return maxMbps): the old back-office web app keeps
# working. The new one (menu 系统 → 服务器面板 / 通话节点) is swapped in afterwards with pay_3_webbackup.sh + marry_2_web.sh.
# Running it twice is harmless: the second run only rebuilds the container again.
cd /opt/hongniang
echo "=== prerequisites ==="
ls -d backup/hongniang-*.sql.gz >/dev/null 2>&1 || { echo "no database backup. stop"; exit 1; }
LAST=$(ls backup/hongniang-*.sql.gz | sort | tail -n 1)
AGE=$(( $(date +%s) - $(stat -c %Y "$LAST") ))
echo "latest database backup: $LAST ($AGE s ago)"
[ "$AGE" -lt 3600 ] || { echo "the latest backup is older than an hour: run iap_1_backup.sh again. stop"; exit 1; }
ls houduan/src/ops/ops.rules.ts houduan/src/ops/ops.service.ts houduan/src/ops/ops.controller.ts houduan/src/ops/ops.module.ts >/dev/null && grep -q 'OpsModule' houduan/src/app.module.ts && grep -q 'max_mbps' houduan/prisma/schema.prisma && grep -q 'maxMbps' houduan/src/srs/srs.service.ts || { echo "backend source does not have the server panel. stop"; exit 1; }
# the source must not be older than what is running (the 11-digit account number, closing an account, the 8-yuan test tier)
ls houduan/src/auth/account-login.rules.ts houduan/src/account/account.rules.ts >/dev/null && grep -q 'account_no' houduan/prisma/schema.prisma && grep -q 'THANKS_IAP_TEST_YUAN' houduan/src/marry/marry.rules.ts && grep -q 'model RewardWithdraw' houduan/prisma/schema.prisma && grep -q 'model PushDevice' houduan/prisma/schema.prisma || { echo "the source is older than what is running: wrong folder uploaded? stop"; exit 1; }
grep -q './status:/run/hoststat:ro' docker-compose.yml || { echo "docker-compose.yml is not the new one (no ./status mount). stop"; exit 1; }
grep -q './secrets/apns:/run/apns:ro' docker-compose.yml && grep -q './secrets/alipay:/run/alipay:ro' docker-compose.yml && grep -q 'APNS_KEY_FILE' docker-compose.yml || { echo "docker-compose.yml is older than what is running (push / Alipay lines missing). stop"; exit 1; }
docker compose config -q || { echo "docker-compose.yml does not parse. stop"; exit 1; }
# the folder the mount points at: made here so it belongs to root and is not world-writable (docker would create it anyway)
mkdir -p status && chmod 755 status
[ -f status/host.json ] && echo "host probe file: present ($(( $(date +%s) - $(stat -c %Y status/host.json) )) s old)" || echo "host probe file: not there (ops_1_host.sh not run): the panel will say 'cannot see' for the host items"

sql() { docker compose exec -T -e Q="$1" mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null; }
gsql() { sql "SET SESSION group_concat_max_len = 1000000; $1"; }
Q='SELECT COUNT(*) FROM information_schema.tables WHERE table_schema="hongniang"; SELECT COUNT(*) FROM information_schema.columns WHERE table_schema="hongniang" AND NOT (table_name="srs_node" AND column_name="max_mbps"); SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM conversation; SELECT COUNT(*) FROM message; SELECT COUNT(*) FROM pay_order; SELECT COALESCE(SUM(amount),0) FROM pay_order; SELECT COUNT(*) FROM pay_notify; SELECT COUNT(*) FROM ai_ledger; SELECT COALESCE(SUM(balance),0) FROM ai_wallet; SELECT COUNT(*) FROM notification; SELECT COUNT(*) FROM match_action; SELECT COUNT(*) FROM marriage; SELECT COUNT(*) FROM referral_reward; SELECT COUNT(*) FROM reward_withdraw; SELECT COUNT(*) FROM push_device; SELECT COUNT(*) FROM user_payee; SELECT COUNT(*) FROM user_device; SELECT COUNT(*) FROM srs_node; SELECT COUNT(*) FROM sys_setting'
C="SELECT MD5(GROUP_CONCAT(CONCAT(table_name,'.',column_name,':',column_type,':',is_nullable,':',IFNULL(column_default,'')) ORDER BY table_name, ordinal_position SEPARATOR '|')) FROM information_schema.columns WHERE table_schema='hongniang' AND NOT (table_name='srs_node' AND column_name='max_mbps')"
S='SELECT MD5(GROUP_CONCAT(CONCAT(`key`,"=",value) ORDER BY `key` SEPARATOR "|")) FROM sys_setting'
O='SELECT MD5(GROUP_CONCAT(CONCAT(id,":",order_no,":",status,":",amount,":",refunded,":",payee,":",biz,":",channel) ORDER BY id)) FROM pay_order'
N='SELECT MD5(GROUP_CONCAT(CONCAT(id,":",ip,":",api_port,":",priority,":",max_connections,":",enabled,":",is_default,":",name) ORDER BY id)) FROM srs_node'
echo "=== before: tables ; columns (without the new one) ; users ; conversations ; messages ; orders ; order total ; receipts kept ; bean ledger rows ; beans total ; notices ; likes ; marriages ; rewards ; withdrawals ; push tokens ; payees ; login devices ; call nodes ; settings ==="
BEFORE=$(sql "$Q" | tr '\n' ' '); echo "$BEFORE"
CB=$(gsql "$C"); SB=$(gsql "$S"); OB=$(gsql "$O"); NB=$(gsql "$N")
echo "call nodes now (id ip:port priority max enabled default name):"
sql 'SELECT id, CONCAT(ip,":",api_port), priority, max_connections, enabled, is_default, name FROM srs_node ORDER BY priority, id'
echo "=== rebuild the backend (output goes to a file) ==="
docker compose up -d --build api > /tmp/hn_ops_up.log 2>&1 </dev/null
echo "compose exit=$?"
tail -n 4 /tmp/hn_ops_up.log
UP=""
for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' https://gphnai.com/api/emojis || true)
  if [ "$code" = "200" ]; then UP=1; echo "api up after ${i}x3s"; break; fi
  sleep 3
done
[ -n "$UP" ] || echo "✗ the api did not come up within 3 minutes: look at 'docker logs hn-api'; the previous source is in backup/houduan-*"
echo "=== containers ==="; docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== the new column ==="
sql "SELECT CONCAT(column_name, ' ', column_type, IF(is_nullable='YES',' null',' not null'), ' default ', IFNULL(column_default,'-')) FROM information_schema.columns WHERE table_schema='hongniang' AND table_name='srs_node' AND column_name='max_mbps'"
echo "call nodes after (id ip max_connections max_mbps):"
sql 'SELECT id, ip, max_connections, max_mbps FROM srs_node ORDER BY priority, id'
echo "=== the container runs the new code ; what it sees ==="
docker exec hn-api sh -c 'ls dist/src/ops/ops.service.js dist/src/ops/ops.rules.js && (test -r /run/hoststat/host.json && echo "host probe file readable in the container" || echo "host probe file: not there (run ops_1_host.sh for the host items)")'
# the disk as the container sees it next to the machine's own: the panel's "GB left" comes from the first, they must agree
docker exec hn-api node -e 'require("fs").statfs("/", (e, s) => console.log(e ? "statfs failed: " + e.message : "container sees: total " + (s.blocks * s.bsize / 1073741824).toFixed(1) + " G, free " + (s.bavail * s.bsize / 1073741824).toFixed(1) + " G"))'
df -B1 / | awk 'NR==2 { printf "the machine says: total %.1f G, free %.1f G\n", $2/1073741824, $4/1073741824 }'
docker exec hn-api sh -c 'grep -E "^(MemTotal|MemAvailable):" /proc/meminfo | tr "\n" " "; echo; nproc'
echo "=== start-up log: schema sync, routes, the panel's own lines, error lines ==="
docker logs hn-api 2>&1 | grep -iE 'database is|in sync|data loss|warn.*column|drop' | tail -n 4
echo "panel routes mapped: $(docker logs hn-api 2>&1 | grep -cE 'Mapped \{/api/admin/ops/')  (5 expected)"
echo "marry / iap / account routes still mapped: $(docker logs hn-api 2>&1 | grep -cE 'Mapped \{/api/(marry|admin/marry|pay/iap|account|auth/account)')"
docker logs hn-api 2>&1 | grep -E '\[Push\]|\[Pay\]' | sed 's/\x1b\[[0-9;]*m//g' | cut -c1-200 | tail -n 3
echo "waiting 75 s for the panel's first two checks…"
sleep 75
docker logs --since 3m hn-api 2>&1 | grep -E '\[Ops\]' | sed 's/\x1b\[[0-9;]*m//g' | cut -c1-220 | tail -n 12
echo "(lines above = alarms the panel opened, or a check that failed; none = nothing to report yet)"
docker logs --since 5m hn-api 2>&1 | grep -iE 'error|exception' | grep -v 'APNIC' | tail -n 8 || true
echo "=== the panel's keys in Redis ==="
docker exec hn-redis redis-cli --raw eval 'return {redis.call("llen","ops:samples"), redis.call("exists","ops:alerts:open"), redis.call("llen","ops:alerts:log")}' 0 | tr '\n' ' '; echo "(samples ; open-alarms key exists ; alarm log entries)"
echo "=== after: every number should be the same as before ==="
AFTER=$(sql "$Q" | tr '\n' ' '); echo "$AFTER"
[ "$BEFORE" = "$AFTER" ] && echo "✓ tables, columns and every row count: unchanged" || echo "✗ a number changed (or someone used the App during these seconds): before $BEFORE / after $AFTER"
[ -n "$CB" ] && [ "$CB" = "$(gsql "$C")" ] && echo "✓ every other table and column (name, type, nullable, default) is unchanged" || echo "✗ a table changed (or the query failed)"
[ -n "$SB" ] && [ "$SB" = "$(gsql "$S")" ] && echo "✓ every setting (all switches among them) is exactly as before" || echo "✗ a setting changed (or the query failed)"
[ -n "$OB" ] && [ "$OB" = "$(gsql "$O")" ] && echo "✓ every existing order is exactly as before" || echo "✗ an order changed (or the query failed)"
[ "$NB" = "$(gsql "$N")" ] && echo "✓ every call node (address, port, priority, limit, enabled, default) is exactly as before" || echo "✗ a call node changed (or the query failed)"
echo "=== switches (no row = off) ==="
sql 'SELECT `key`, value FROM sys_setting WHERE `key` IN ("marry_on","pay_iap_on","pay_iap_sandbox_all","pay_topup_on","kyc_required","ops_config") ORDER BY `key`'
echo "=== endpoints ==="
g() { curl -s -m 10 "$@" | head -c 110; echo; }
echo -n "/api/emojis: "; curl -s -o /dev/null -m 10 -w '%{http_code}\n' https://gphnai.com/api/emojis
echo -n "panel without login (401): "; g https://gphnai.com/api/admin/ops/overview
echo -n "panel badge without login (401): "; g https://gphnai.com/api/admin/ops/badge
echo -n "change thresholds without login (401, nothing happens): "; g -X PUT -H 'Content-Type: application/json' -d '{"hostMbps":1}' https://gphnai.com/api/admin/ops/config
echo -n "panel with a user's kind of token (401): "; g -H 'Authorization: Bearer not.a.token' https://gphnai.com/api/admin/ops/overview
echo -n "call nodes without login (401): "; g https://gphnai.com/api/admin/srs-nodes
echo -n "kyc status without login (401): "; g https://gphnai.com/api/kyc/status
echo -n "app version (public): "; g 'https://gphnai.com/api/app/version?platform=android&version=1.0.1'
echo "ws $(curl -s -o /dev/null -m 5 --http1.1 -w '%{http_code}' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://gphnai.com/ws || true)"
echo "=== done ==="
