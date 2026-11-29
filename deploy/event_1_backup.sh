# 部署「相亲活动」后端之前（2026-11-29）：配置、数据库、上一版后端源码各留一份；看一眼库里现在的样子。只读 + 写 backup/。
# 上一版后端源码放在带时间的目录里（backup/houduan-时间），不覆盖以前留的那份。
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
echo "=== 用户数 ; 表数 ; user 的列数 ; 会话数 ; 消息数 ; 群数 ; 线路数 ; 通知数 ==="
docker compose exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=\"hongniang\"; SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=\"hongniang\" AND table_name=\"user\"; SELECT COUNT(*) FROM conversation; SELECT COUNT(*) FROM message; SELECT COUNT(*) FROM chat_group; SELECT COUNT(*) FROM trip; SELECT COUNT(*) FROM notification" 2>/dev/null' </dev/null
echo "=== 库里现在有没有活动的表、user 表有没有活动提醒那三列（应该都没有）==="
docker compose exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT table_name FROM information_schema.tables WHERE table_schema=\"hongniang\" AND table_name=\"event\"; SELECT column_name FROM information_schema.columns WHERE table_schema=\"hongniang\" AND table_name=\"user\" AND column_name IN (\"event_notify\",\"event_km\",\"event_kinds\")" 2>/dev/null' </dev/null
echo "(以上为空 = 没有)"
echo "=== 用户留着的测试数据还在不在：领队几位、上架的线路（id 标题 状态）、线路的约单数 ==="
docker compose exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT COUNT(*) FROM user WHERE is_leader=1; SELECT id, title, status FROM trip; SELECT trip_id, COUNT(*) FROM trip_order GROUP BY trip_id" 2>/dev/null' </dev/null
echo "=== 服务器上的 docker-compose.yml：sha256、行数、有没有回车符；.env 里有没有高德那两项（只看有没有，不显示值）==="
sha256sum docker-compose.yml | cut -c1-64; wc -l < docker-compose.yml; grep -c $'\r' docker-compose.yml || true
grep -cE '^(AMAP_KEY|GEO_PROVIDER)=' .env || true
echo "=== 后端容器从什么时候开始跑的 ==="
docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== done ==="
