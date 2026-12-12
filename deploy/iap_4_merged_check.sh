# After deploying "a purchase bought under an account that was later merged" (2026-12-12): checks on the server. Read-only.
# Order of that deployment: iap_1_backup.sh -> upload houduan/src/pay/iap.core.ts and iap.service.ts -> iap_2_deploy.sh -> this script.
# No table or column was added: the fix only reads user.merged_into and ai_ledger.
cd /opt/hongniang
echo "=== source on the server has the fix (both counts > 0) ==="
grep -c 'mergedFrom' houduan/src/pay/iap.core.ts houduan/src/pay/iap.service.ts
echo "=== the running container was built from it (both counts > 0) ==="
docker exec hn-api sh -c 'grep -c "mergedFrom" dist/src/pay/iap.core.js dist/src/pay/iap.service.js'
echo "=== the two lookups the fix adds, run against the real database (read-only) ==="
docker exec hn-api node -e '
const { PrismaClient } = require("@prisma/client");
(async () => {
  const p = new PrismaClient();
  const merged = await p.user.findMany({ where: { mergedInto: { not: null } }, select: { id: true, mergedInto: true } });
  console.log("accounts that were merged into another one:", merged.length);
  for (const m of merged) {
    const from = await p.user.findMany({ where: { mergedInto: m.mergedInto }, select: { id: true }, orderBy: { id: "desc" }, take: 50 });
    const has = await p.aiLedger.findUnique({ where: { userId_type_refKey: { userId: m.id, type: "topup", refKey: "iap:0" } }, select: { id: true } });
    console.log("  merged into the same account:", from.length, "| ledger lookup for a purchase that does not exist:", has === null ? "null (ok)" : "UNEXPECTED");
  }
  await p.$disconnect();
})().catch((e) => { console.error(String(e && e.message || e)); process.exit(1); });
' </dev/null
echo "=== api: start-up errors (should be none), endpoints ==="
docker logs --since 30m hn-api 2>&1 | grep -iE 'error|exception' | grep -v 'APNIC' | tail -n 5 || true
g() { curl -s -m 10 "$@" | head -c 110; echo; }
echo -n "/api/emojis: "; curl -s -o /dev/null -m 10 -w '%{http_code}\n' https://gphnai.com/api/emojis
echo -n "iap config without login (401): "; g https://gphnai.com/api/pay/iap/config
echo -n "iap finish without login (401): "; g -X POST -H 'Content-Type: application/json' -d '{"jws":"a.b.c"}' https://gphnai.com/api/pay/iap/finish
echo "=== iap switch and sandbox list (not touched by this deployment) ==="
docker compose exec -T mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT \`key\`, value FROM sys_setting WHERE \`key\` LIKE \"pay_iap%\"; SELECT COUNT(*) FROM pay_order WHERE channel=\"apple_iap\"" 2>/dev/null' </dev/null
echo "=== done ==="
