# Phone push: send ONE test notification to every iPhone registered for one account, straight through Apple (2026-12-12).
# Use it to see whether the key, the bundle id and the device tokens work end to end. It does not go through the "is the
# device connected" rule: the notification is sent even if the App is open. Nothing is written to the database
# except marking a token that Apple says is dead.
# Before running: put the account's 6-digit ID in SHORT_ID below.
SHORT_ID=000000
cd /opt/hongniang
docker exec -e SHORT_ID="$SHORT_ID" hn-api node -e '
const { PrismaClient } = require("@prisma/client");
const { ApnsClient } = require("/app/dist/src/push/apns.client.js");
const { buildApns, tokenIsDead } = require("/app/dist/src/push/push.rules.js");
const keep = setInterval(() => undefined, 1000);
(async () => {
  const p = new PrismaClient();
  const u = await p.user.findUnique({ where: { shortId: process.env.SHORT_ID }, select: { id: true } });
  if (!u) { console.log("no account with this 6-digit ID"); process.exit(1); }
  const rows = await p.pushDevice.findMany({ where: { userId: u.id, platform: "ios" }, orderBy: { id: "asc" } });
  console.log("tokens registered for this account:", rows.length);
  const c = new ApnsClient({ teamId: process.env.APNS_TEAM_ID, keyId: process.env.APNS_KEY_ID, keyPem: require("fs").readFileSync(process.env.APNS_KEY_FILE, "utf8") });
  for (const r of rows) {
    if (r.invalidAt) { console.log(" ", r.env, "…" + r.token.slice(-6), "marked dead earlier, skipped"); continue; }
    const res = await c.send(r.env === "sandbox" ? "sandbox" : "production", r.token,
      buildApns({ title: "一线牵", body: "推送测试：收到这一条，说明推送通了", hn: { kind: "notice", link: "" } }, { topic: process.env.APNS_TOPIC || "com.wh.hongniang", badge: 1 }));
    console.log(" ", r.env, "…" + r.token.slice(-6), "app " + r.appVersion, "->", res.status, res.reason || "ok");
    if (tokenIsDead(res.status, res.reason)) await p.pushDevice.update({ where: { id: r.id }, data: { invalidAt: new Date() } });
  }
  c.close(); await p.$disconnect(); clearInterval(keep); process.exit(0);
})().catch((e) => { console.error(String(e && e.message || e)); process.exit(1); });
' </dev/null
echo "=== rows in push_device (id | user | env | app | device row | dead since | last seen) ==="
docker compose exec -T mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT id, user_id, env, app_version, device_row_id, invalid_at, last_seen_at FROM push_device ORDER BY id" 2>/dev/null' </dev/null
