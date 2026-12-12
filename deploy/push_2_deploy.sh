# Phone push, step 2 on the server (2026-12-12): rebuild the backend with push in it. Stops without touching anything unless:
#   1. iap_1_backup.sh ran within the last hour (configuration, database, previous backend source);
#   2. push_1_prepare.sh ran (key file in secrets/apns, APNS_ lines in .env);
#   3. the new docker-compose.yml (APNS_ variables, ./secrets/apns mounted) and backend source (src/push/, schema with push_device) are uploaded.
# What changes: ONE new table, push_device (approved by the owner 2026-12-12). No existing table or column changes — checked below.
# Also new in this build: the WebSocket dead-connection check (im.gateway.ts) and the phone-push calls next to the existing in-app frames.
# Running it twice is harmless: the second run only rebuilds the container again.
cd /opt/hongniang
echo "=== prerequisites ==="
ls -d backup/hongniang-*.sql.gz >/dev/null 2>&1 || { echo "no database backup. stop"; exit 1; }
LAST=$(ls backup/hongniang-*.sql.gz | sort | tail -n 1)
AGE=$(( $(date +%s) - $(stat -c %Y "$LAST") ))
echo "latest database backup: $LAST ($AGE s ago)"
[ "$AGE" -lt 3600 ] || { echo "the latest backup is older than an hour: run iap_1_backup.sh again. stop"; exit 1; }
ls houduan/src/push/push.rules.ts houduan/src/push/apns.client.ts houduan/src/push/push.service.ts houduan/src/push/push.controller.ts >/dev/null || { echo "backend source is not the new one. stop"; exit 1; }
grep -q 'model PushDevice' houduan/prisma/schema.prisma && grep -q 'PushService' houduan/src/im/im.module.ts && grep -q 'pushOffline' houduan/src/im/connection.registry.ts || { echo "schema.prisma / im.module.ts / connection.registry.ts are not the new ones. stop"; exit 1; }
grep -q 'mergedFrom' houduan/src/pay/iap.core.ts || { echo "iap.core.ts is older than the merged-account fix (wrong folder uploaded?). stop"; exit 1; }
grep -q 'APNS_KEY_FILE' docker-compose.yml && grep -q './secrets/apns:/run/apns:ro' docker-compose.yml || { echo "docker-compose.yml is not the new one. stop"; exit 1; }
grep -q '^APNS_KEY_ID=' .env && grep -q '^APNS_TEAM_ID=' .env && grep -q '^APNS_KEY_FILE=' .env || { echo ".env has no APNS_ lines: run push_1_prepare.sh. stop"; exit 1; }
KEYF="secrets/apns/$(basename "$(grep '^APNS_KEY_FILE=' .env | cut -d= -f2-)")"
[ -f "$KEYF" ] || { echo "key file $KEYF is missing. stop"; exit 1; }
docker compose config -q || { echo "docker-compose.yml does not parse. stop"; exit 1; }

sql() { docker compose exec -T -e Q="$1" mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null; }
gsql() { sql "SET SESSION group_concat_max_len = 1000000; $1"; }
Q='SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM conversation; SELECT COUNT(*) FROM message; SELECT COUNT(*) FROM chat_group; SELECT COUNT(*) FROM pay_order; SELECT COALESCE(SUM(amount),0) FROM pay_order; SELECT COUNT(*) FROM pay_notify; SELECT COUNT(*) FROM ai_ledger; SELECT COALESCE(SUM(balance),0) FROM ai_wallet; SELECT COUNT(*) FROM notification; SELECT COUNT(*) FROM user_device; SELECT COUNT(*) FROM sys_setting'
# every column of every table that exists today (push_device is left out: it is the one thing that is supposed to appear)
C='SELECT MD5(GROUP_CONCAT(CONCAT(table_name,".",column_name,":",column_type,":",is_nullable,":",IFNULL(column_default,"")) ORDER BY table_name, ordinal_position SEPARATOR "|")) FROM information_schema.columns WHERE table_schema="hongniang" AND table_name<>"push_device"'
N='SELECT COUNT(*) FROM information_schema.tables WHERE table_schema="hongniang" AND table_name<>"push_device"'
echo "=== before: users ; conversations ; messages ; groups ; orders ; order total ; receipts ; bean ledger rows ; beans total ; notices ; login devices ; settings ==="
BEFORE=$(sql "$Q" | tr '\n' ' '); echo "$BEFORE"
CB=$(gsql "$C"); NB=$(sql "$N")
echo "tables (without push_device): $NB"
echo "=== rebuild the backend (output goes to a file) ==="
docker compose up -d --build api > /tmp/hn_push_up.log 2>&1 </dev/null
echo "compose exit=$?"
tail -n 4 /tmp/hn_push_up.log
UP=""
for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' https://gphnai.com/api/emojis || true)
  if [ "$code" = "200" ]; then UP=1; echo "api up after ${i}x3s"; break; fi
  sleep 3
done
[ -n "$UP" ] || echo "✗ the api did not come up within 3 minutes: look at 'docker logs hn-api'; the previous source is in backup/houduan-*"
echo "=== containers ==="; docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== the container runs the new code ; the key is readable inside it (content not shown) ==="
docker exec hn-api sh -c 'ls dist/src/push/push.service.js dist/src/push/apns.client.js && test -r "$APNS_KEY_FILE" && echo "key readable: $APNS_KEY_FILE ($(wc -c < "$APNS_KEY_FILE") bytes)"'
echo "=== start-up log: schema sync, push ready, routes, error lines ==="
docker logs hn-api 2>&1 | grep -iE 'database is|in sync|data loss|warn.*column|drop' | tail -n 5
docker logs hn-api 2>&1 | grep -E '\[Push\]|\[Pay\]' | sed 's/\x1b\[[0-9;]*m//g' | cut -c1-200 | tail -n 4
docker logs hn-api 2>&1 | grep -E 'PushController|/api/push/' | sed 's/\x1b\[[0-9;]*m//g' | cut -c1-140 | tail -n 4
docker logs --since 5m hn-api 2>&1 | grep -iE 'error|exception' | grep -v 'APNIC' | tail -n 8 || true
echo "=== after: every number should be the same as before ==="
AFTER=$(sql "$Q" | tr '\n' ' '); echo "$AFTER"
[ "$BEFORE" = "$AFTER" ] && echo "✓ users, conversations, messages, groups, orders, receipts, beans, notices, login devices, settings: unchanged" || echo "✗ a number changed (or someone used the App during these seconds): before $BEFORE / after $AFTER"
[ -n "$CB" ] && [ "$CB" = "$(gsql "$C")" ] && [ "$NB" = "$(sql "$N")" ] && echo "✓ every existing table and column (name, type, nullable, default) is unchanged" || echo "✗ an existing table changed (or the query failed)"
echo "=== the new table ==="
sql 'SELECT CONCAT(column_name, " ", column_type, IF(is_nullable="YES"," null","")) FROM information_schema.columns WHERE table_schema="hongniang" AND table_name="push_device" ORDER BY ordinal_position'
sql 'SELECT CONCAT("rows in push_device: ", COUNT(*)) FROM push_device'
echo "=== endpoints ==="
g() { curl -s -m 10 "$@" | head -c 110; echo; }
echo -n "/api/emojis: "; curl -s -o /dev/null -m 10 -w '%{http_code}\n' https://gphnai.com/api/emojis
echo -n "register a token without login (401): "; g -X POST -H 'Content-Type: application/json' -d '{"platform":"ios","token":"00","env":"sandbox"}' https://gphnai.com/api/push/token
echo -n "remove a token without login (401): "; g -X POST -H 'Content-Type: application/json' -d '{"token":"00"}' https://gphnai.com/api/push/token/remove
echo -n "iap config without login (401): "; g https://gphnai.com/api/pay/iap/config
echo "ws $(curl -s -o /dev/null -m 5 --http1.1 -w '%{http_code}' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://gphnai.com/ws || true)"
echo "=== done ==="
