# 部署支付第 2 步「领队用自己的收款码收旅行款」之前（2026-12-09）：配置、数据库、上一版后端源码各留一份；看一眼库里现在的样子。
# 只读 + 写 backup/。**备份的名字都带时间，不覆盖以前的**（这台电脑上发出去的命令有时会被执行两遍，见 pay_3_webbackup.sh 开头）。
# 这一步要加的东西（部署后端时容器启动自己同步表结构）：
#   线路表 trip 加 3 列：pay_mode（怎么收钱，默认 none）、deposit（定金，默认 0）、balance（尾款 / 全款，默认 0）——现有的线路都是「不在这里收」；
#   订单表 pay_order 加 3 列：proof（付款截图的文件名，默认空）、log（这一笔的经过，可空）、remind_at（下一次提醒领队的时间，可空）——现有的充值订单不受影响；
#   新表 user_payee（收款方式：每个人自己的微信 / 支付宝收款码），一开始是空的。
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
echo "=== 表数 ; trip 的列数 ; pay_order 的列数 ; 有没有 user_payee（空 = 没有）==="
sql 'SELECT COUNT(*) FROM information_schema.tables WHERE table_schema="hongniang"; SELECT COUNT(*) FROM information_schema.columns WHERE table_schema="hongniang" AND table_name="trip"; SELECT COUNT(*) FROM information_schema.columns WHERE table_schema="hongniang" AND table_name="pay_order"; SELECT table_name FROM information_schema.tables WHERE table_schema="hongniang" AND table_name="user_payee"'
echo "=== 要加的 6 列现在有没有（空 = 没有，对的）==="
sql 'SELECT table_name, column_name FROM information_schema.columns WHERE table_schema="hongniang" AND ((table_name="trip" AND column_name IN ("pay_mode","deposit","balance")) OR (table_name="pay_order" AND column_name IN ("proof","log","remind_at")))'
echo "=== 用户数 ; 线路数 ; 约单记录数 ; 订单数 ; 订单金额合计（分）; 退款单数 ; 通知数 ; 牵豆流水条数 ; 所有人的牵豆加起来（微元）==="
sql 'SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM trip; SELECT COUNT(*) FROM trip_order; SELECT COUNT(*) FROM pay_order; SELECT COALESCE(SUM(amount),0) FROM pay_order; SELECT COUNT(*) FROM pay_refund; SELECT COUNT(*) FROM pay_notify; SELECT COUNT(*) FROM ai_ledger; SELECT COALESCE(SUM(balance),0) FROM ai_wallet'
echo "=== 现有的订单（单号后 6 位 买什么 收款方 状态 金额分 已退分）==="
sql 'SELECT RIGHT(order_no,6), biz, payee, status, amount, refunded FROM pay_order ORDER BY id'
echo "=== 现有的线路（编号 状态 已定 / 名额 标题前 12 个字）==="
sql 'SELECT id, status, confirmed, quota, LEFT(title,12) FROM trip ORDER BY id'
echo "=== 存图片的地方现在有哪几个桶（部署后第一次有人传收款码时会多一个 hongniang-private，不公开）==="
docker compose exec -T minio sh -c 'ls /data 2>/dev/null' </dev/null || echo "(看不了，不要紧)"
echo "=== 容器 ==="
docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== done：这次的备份都带着 $STAMP ==="
