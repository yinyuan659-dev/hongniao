# 部署「操作日志 + 违法有害词过滤 + 聊天也要真人认证」之前（2026-12-02，为公安的安全评估补的）：
# 配置、数据库、上一版后端源码各留一份；看一眼库里现在的样子。只读 + 写 backup/。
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
echo "=== 用户数 ; 表数 ; 会话数 ; 消息数 ; 动态数 ; 群数 ; 线路数 ; 活动数 ; 举报数 ==="
docker compose exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=\"hongniang\"; SELECT COUNT(*) FROM conversation; SELECT COUNT(*) FROM message; SELECT COUNT(*) FROM moment; SELECT COUNT(*) FROM chat_group; SELECT COUNT(*) FROM trip; SELECT COUNT(*) FROM \`event\`; SELECT COUNT(*) FROM report" 2>/dev/null' </dev/null
echo "=== 库里现在有没有 op_log 表（应该没有）；「必须先认证」开关和追加词现在的值（没有这一行 = 关 / 没有）==="
docker compose exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT table_name FROM information_schema.tables WHERE table_schema=\"hongniang\" AND table_name=\"op_log\"; SELECT \`key\`, LEFT(value, 40) FROM sys_setting WHERE \`key\` IN (\"kyc_required\",\"badwords_extra\")" 2>/dev/null' </dev/null
echo "(以上为空 = 没有)"
echo "=== 每个账号做没做过真人认证（短号 昵称 认证 状态）：开关打开以后没认证的发不了言 ==="
docker compose exec -T mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT short_id, nickname, real_status, status FROM user ORDER BY id" 2>/dev/null' </dev/null
echo "=== 服务器上的 nginx 配置：去掉回车符以后的 sha256（和仓库里上一版对一下）、有没有已经带 X-Real-Port ==="
tr -d '\r' < nginx/hongniang.conf | sha256sum | cut -c1-64
grep -c 'X-Real-Port' nginx/hongniang.conf || true
echo "=== 后端容器从什么时候开始跑的 ==="
docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== done ==="
