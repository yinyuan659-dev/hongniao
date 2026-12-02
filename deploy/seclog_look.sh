# 只读：看一眼「操作日志 + 违法有害词过滤 + 必须先认证」这一批在服务器上现在的样子（2026-12-02）。什么都不改。
cd /opt/hongniang
echo "=== nginx：宿主机文件 / 容器里看到的，各有几处带公网地址的 X-Server-Addr（都应该是 6）==="
grep -c 'X-Server-Addr 120.55.59.158' nginx/hongniang.conf || true
docker exec hn-nginx grep -c 'X-Server-Addr 120.55.59.158' /etc/nginx/conf.d/default.conf || true
echo "=== 容器 ==="
docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== 「必须先认证」开关、追加的词（方括号里是原样）==="
docker compose exec -T mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT \`key\`, CONCAT(\"[\", REPLACE(value, \"\n\", \" | \"), \"]\") FROM sys_setting WHERE \`key\` IN (\"kyc_required\",\"badwords_extra\")" 2>/dev/null' </dev/null
echo "=== 操作日志：一共几条；按操作类型数 ==="
docker compose exec -T mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT COUNT(*) FROM op_log; SELECT action, status, COUNT(*) FROM op_log GROUP BY action, status ORDER BY MIN(id)" 2>/dev/null' </dev/null
echo "=== 最新 6 条（号 账号 操作 对象 结果 来源地址 端口 [服务器地址] 时间）==="
docker compose exec -T mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT id, IFNULL(user_id,\"NULL\"), action, detail, status, ip, port, CONCAT(\"[\", dst, \"]\"), created_at FROM op_log ORDER BY id DESC LIMIT 6" 2>/dev/null' </dev/null
echo "=== 账号（短号 昵称 认证 封禁 不在广场）; 用户数 ; 消息数 ; 动态数 ==="
docker compose exec -T mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT short_id, nickname, real_status, status, hidden FROM user ORDER BY id; SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM message; SELECT COUNT(*) FROM moment" 2>/dev/null' </dev/null
echo "=== 后端启动以来的报错行 ==="
docker logs hn-api 2>&1 | grep -iE 'error|exception|写操作日志失败' | grep -v 'APNIC' | tail -n 8 || true
echo "=== done ==="
