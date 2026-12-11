# 只读：支付第 2 步现在库里的样子（线路的收法、旅行款订单、收款方式），和后端最近的日志。随时能跑，什么都不改。
cd /opt/hongniang
sql() { docker compose exec -T -e Q="$1" mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "$Q" 2>/dev/null' </dev/null; }
echo "=== 线路（编号 状态 已定/名额 收法 定金 尾款 群 标题）==="
sql 'SELECT id, status, CONCAT(confirmed,"/",quota), pay_mode, deposit, balance, IFNULL(group_id,"-"), LEFT(title,24) FROM trip ORDER BY id'
echo "=== 订单（编号 单号后6位 买什么 收款方 渠道 状态 金额分 已退分 截图 经过几条 下次提醒 建单时间）==="
sql 'SELECT id, RIGHT(order_no,6), biz, payee, channel, status, amount, refunded, IF(proof="" OR proof="[]","-",proof), IFNULL(JSON_LENGTH(log),0), IFNULL(remind_at,"-"), created_at FROM pay_order ORDER BY id'
echo "=== 收款方式（用户 显示名 微信在用 微信待审 微信原因 支付宝在用 支付宝待审 支付宝原因 待审时间）==="
sql 'SELECT user_id, name, IF(wx_code="","-","有"), IF(wx_pending="","-","有"), wx_reject, IF(ali_code="","-","有"), IF(ali_pending="","-","有"), ali_reject, IFNULL(pending_at,"-") FROM user_payee'
echo "=== 领队（编号 短号 昵称 是不是领队）；默认领队 ==="
sql 'SELECT id, short_id, nickname, is_leader FROM user WHERE is_leader=1; SELECT `key`, value FROM sys_setting WHERE `key` LIKE "trip%"'
echo "=== 约单记录数 ; 群数 ; 订单数 ; 牵豆合计 ==="
sql 'SELECT COUNT(*) FROM trip_order; SELECT COUNT(*) FROM chat_group; SELECT COUNT(*) FROM pay_order; SELECT COALESCE(SUM(balance),0) FROM ai_wallet'
echo "=== 存图片的桶 ==="
docker compose exec -T minio sh -c 'ls /data; echo "私有桶里的文件数：$(find /data/hongniang-private -type f 2>/dev/null | grep -c xl.meta)"' </dev/null
echo "=== 后端最近的日志（旅行款、收款码、报错）==="
docker logs --since 20m hn-api 2>&1 | sed 's/\x1b\[[0-9;]*m//g' | grep -E 'TripPay|Payee|线路审核|ERROR|Exception|error' | grep -v APNIC | cut -c1-220 | tail -n 30
echo "=== 服务器上那段后台脚本还在不在跑 ==="
ps -eo pid,etimes,cmd | grep -E 'python3 -u /dev/fd/3' | grep -v grep || echo "(没有)"
echo "=== 容器 ==="; docker ps --format '{{.Names}}\t{{.Status}}' | sort
