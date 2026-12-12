# 部署 iPhone 内购的服务器这一半之前（2026-12-11）：配置、数据库、上一版后端源码各留一份；看一眼库里现在的样子。
# 只读 + 写 backup/。**备份的名字都带时间，不覆盖以前的**（这台电脑上发出去的命令有时会被执行两遍）。
# 这一次**不加表、不加列**：苹果的单记在 pay_order 里（channel = apple_iap），凭证留底在 pay_notify 里，开关和沙盒名单在 sys_setting 里。
set -e
cd /opt/hongniang
STAMP=$(date +%Y%m%d-%H%M%S)
D="backup/conf-$STAMP"
mkdir -p "$D"; chmod 700 backup "$D"
cp -a docker-compose.yml "$D/"; cp -a nginx "$D/nginx"; cp -a .env "$D/.env"; chmod 600 "$D/.env"
echo "conf backup: $D"
cp -a houduan "backup/houduan-$STAMP"
echo "backend source backup: backup/houduan-$STAMP ($(find backup/houduan-$STAMP -type f | wc -l) files)"
docker compose exec -T mysql sh -c 'exec mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang 2>/dev/null' </dev/null | gzip > "backup/hongniang-$STAMP.sql.gz"
chmod 600 "backup/hongniang-$STAMP.sql.gz"
echo "db backup: backup/hongniang-$STAMP.sql.gz size=$(du -h backup/hongniang-$STAMP.sql.gz | cut -f1)"
gzip -t "backup/hongniang-$STAMP.sql.gz" && echo "db backup gzip ok, CREATE TABLE 条数: $(zcat backup/hongniang-$STAMP.sql.gz | grep -c '^CREATE TABLE')"
sql() { docker compose exec -T -e Q="$1" mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null; }
echo "=== 表数 ; 所有表的列数加起来 ; pay_order 的列数 ; pay_notify 的列数 ; sys_setting 的列数 ==="
sql 'SELECT COUNT(*) FROM information_schema.tables WHERE table_schema="hongniang"; SELECT COUNT(*) FROM information_schema.columns WHERE table_schema="hongniang"; SELECT COUNT(*) FROM information_schema.columns WHERE table_schema="hongniang" AND table_name="pay_order"; SELECT COUNT(*) FROM information_schema.columns WHERE table_schema="hongniang" AND table_name="pay_notify"; SELECT COUNT(*) FROM information_schema.columns WHERE table_schema="hongniang" AND table_name="sys_setting"'
echo "=== 用户数 ; 线路数 ; 约单记录数 ; 订单数 ; 订单金额合计（分）; 退款单数 ; 通知数 ; 牵豆流水条数 ; 所有人的牵豆加起来（微元）==="
sql 'SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM trip; SELECT COUNT(*) FROM trip_order; SELECT COUNT(*) FROM pay_order; SELECT COALESCE(SUM(amount),0) FROM pay_order; SELECT COUNT(*) FROM pay_refund; SELECT COUNT(*) FROM pay_notify; SELECT COUNT(*) FROM ai_ledger; SELECT COALESCE(SUM(balance),0) FROM ai_wallet'
echo "=== 现有的订单（单号后 6 位 买什么 通道 收款方 状态 金额分）==="
sql 'SELECT RIGHT(order_no,6), biz, channel, payee, status, amount FROM pay_order ORDER BY id'
echo "=== 现有的线路（编号 状态 已定 / 名额 标题前 14 个字）：16 和 20 是留给用户测试的，不动 ==="
sql 'SELECT id, status, confirmed, quota, LEFT(title,14) FROM trip ORDER BY id'
echo "=== 有没有苹果的单、内购的设置（应该都没有）==="
sql 'SELECT COUNT(*) FROM pay_order WHERE channel="apple_iap"; SELECT COUNT(*) FROM pay_notify WHERE channel="apple_iap"; SELECT `key`, value FROM sys_setting WHERE `key` LIKE "pay_%"'
echo "=== 容器 ==="
docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== done：这次的备份都带着 $STAMP ==="
