# Reward freeze / withdrawal + thank-you by in-app purchase (2026-12-14), step 0: READ-ONLY look at the server.
# Run it before the deployment and again after it; nothing is written.
# What matters before deploying: referral_reward must have 0 rows (the container's schema sync drops five of its columns).
cd /opt/hongniang
sql() { docker compose exec -T -e Q="$1" mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null; }
echo "=== containers ==="; docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== rows: referral_reward ; marriage ; thank-you orders ; apple orders ; reward_withdraw (error = the table is not there yet) ==="
sql 'SELECT COUNT(*) FROM referral_reward; SELECT COUNT(*) FROM marriage; SELECT COUNT(*) FROM pay_order WHERE biz="thanks"; SELECT COUNT(*) FROM pay_order WHERE channel="apple_iap"'
sql 'SELECT COUNT(*) FROM reward_withdraw' || echo "(no reward_withdraw table)"
echo "=== referral_reward columns ==="
sql "SELECT GROUP_CONCAT(CONCAT(column_name,' ',column_type) ORDER BY ordinal_position SEPARATOR ' | ') FROM information_schema.columns WHERE table_schema='hongniang' AND table_name='referral_reward'"
echo "=== reward_withdraw columns ==="
sql "SELECT GROUP_CONCAT(CONCAT(column_name,' ',column_type) ORDER BY ordinal_position SEPARATOR ' | ') FROM information_schema.columns WHERE table_schema='hongniang' AND table_name='reward_withdraw'"
echo "=== tables ; columns in all tables ==="
sql 'SELECT COUNT(*) FROM information_schema.tables WHERE table_schema="hongniang"; SELECT COUNT(*) FROM information_schema.columns WHERE table_schema="hongniang"'
echo "=== users ; conversations ; messages ; orders ; order total (fen) ; bean ledger rows ; beans total ; notices ; likes ; push tokens ; payees ; settings ==="
sql 'SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM conversation; SELECT COUNT(*) FROM message; SELECT COUNT(*) FROM pay_order; SELECT COALESCE(SUM(amount),0) FROM pay_order; SELECT COUNT(*) FROM ai_ledger; SELECT COALESCE(SUM(balance),0) FROM ai_wallet; SELECT COUNT(*) FROM notification; SELECT COUNT(*) FROM match_action; SELECT COUNT(*) FROM push_device; SELECT COUNT(*) FROM user_payee; SELECT COUNT(*) FROM sys_setting' | tr '\n' ' '; echo
echo "=== switches and settings (no row = default: switches off, fees 0.6% / 30%, freeze 7 / 60 days, smallest withdrawal 100) ==="
sql 'SELECT `key`, value FROM sys_setting WHERE `key` IN ("marry_on","pay_iap_on","pay_iap_sandbox_all","pay_iap_sandbox_users","pay_topup_on","kyc_required","thanks_fee_bp_alipay","thanks_fee_bp_wechat","thanks_fee_bp_apple","reward_freeze_days_alipay","reward_freeze_days_apple","reward_withdraw_min_yuan","referral_default_rate") ORDER BY `key`'
echo "=== the two test accounts: id ; 6-digit id ; status ; inviter ; real-person status ==="
sql 'SELECT id, short_id, status, IFNULL(inviter_id,"-"), real_status FROM user WHERE id IN (6,13)'
echo "=== do they like each other (2 rows = mutual) ; payee codes of the two and of their inviters ==="
sql 'SELECT user_id, target_id, kind FROM match_action WHERE kind="like" AND ((user_id=6 AND target_id=13) OR (user_id=13 AND target_id=6))'
sql 'SELECT user_id, IF(wx_code<>"","wx",""), IF(ali_code<>"","ali","") FROM user_payee WHERE user_id IN (6,13) OR user_id IN (SELECT inviter_id FROM user WHERE id IN (6,13))'
echo "=== what the running container was built from ==="
docker exec hn-api sh -c 'ls dist/src/marry/ | tr "\n" " "; echo; grep -c "reward_withdraw\|rewardWithdraw" dist/src/marry/marry.service.js; grep -c "serverNotify" dist/src/pay/iap.core.js; grep -c "thanksProducts" dist/src/pay/iap.core.js'
echo "=== live web / admin bundles ==="
grep -o 'assets/[A-Za-z0-9_-]*\.js' www/web/index.html | head -1; grep -o 'assets/[A-Za-z0-9_-]*\.js' www/admin/index.html | head -1
ls -la www/web/media/ 2>/dev/null | tail -n 3
echo "=== endpoints from outside: the body the server answers with (401 = there and wants a login ; 404 = not there). Nothing is written ==="
g() { curl -s -m 10 "$@" | head -c 110; echo; }
echo -n "GET /api/marry/rewards: "; g https://gphnai.com/api/marry/rewards
echo -n "POST /api/marry/withdraw: "; g -X POST https://gphnai.com/api/marry/withdraw
echo -n "GET /api/admin/marry/withdraws: "; g https://gphnai.com/api/admin/marry/withdraws
echo -n "POST /api/admin/marry/rewards/1/sent (the old route): "; g -X POST -H 'Content-Type: application/json' -d '{}' https://gphnai.com/api/admin/marry/rewards/1/sent
echo -n "GET /api/pay/iap/config: "; g https://gphnai.com/api/pay/iap/config
echo -n "GET /api/pay/iap/notify (only POST exists: 404 either way): "; g https://gphnai.com/api/pay/iap/notify
echo "disk: $(df -h /opt | tail -1 | awk '{print $4 " free of " $2}')"
echo "=== done ==="
