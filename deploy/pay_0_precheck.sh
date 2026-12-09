# 部署「支付底座 + 充值牵豆」之前先看一眼（2026-12-09）。只读，不改任何东西。
# 看三样：① 服务器往外走的 IP 是不是支付宝白名单里的 120.55.59.158（后端在容器里调支付宝的查单、关单、退款，白名单不对会被支付宝拒）；
#        ② 放支付宝私钥和证书的目录、.env 里的配置现在有没有；③ 库里现在的样子（表数、有没有 pay_ 开头的表）。
cd /opt/hongniang
WANT=120.55.59.158
echo "=== 宿主机的出口 IP（问三个地方，都应该是 $WANT）==="
for u in https://ip.3322.net https://myip.ipip.net https://api.ipify.org; do echo "$u → $(curl -s -m 8 $u | tr -d '\r\n' | head -c 120)"; done
echo "=== 后端容器里出去的 IP（真正调支付宝的是它）==="
IN=$(docker exec hn-api node -e 'fetch("https://ip.3322.net").then(r=>r.text()).then(t=>console.log(t.trim())).catch(e=>console.log("ERR "+e.message))' 2>&1 | tail -n 1)
echo "容器里 → $IN"
[ "$IN" = "$WANT" ] && echo "✓ 和白名单一致" || echo "✗ 和白名单里的 $WANT 不一样：先别部署，回去改支付宝的白名单（或者查出网是不是走了 NAT）"
echo "=== 连不连得上支付宝的网关（只看连得上，不带我们的身份、不调接口）==="
curl -s -o /dev/null -m 10 -w 'openapi.alipay.com → HTTP %{http_code}，对方地址 %{remote_ip}\n' https://openapi.alipay.com/gateway.do || echo "连不上"
echo "=== 放私钥和证书的目录（只列名字和权限）==="
ls -la secrets secrets/alipay 2>/dev/null || echo "(还没有 /opt/hongniang/secrets)"
echo "=== .env 里有没有支付宝那几项（只看名字，不看值）==="
grep -o '^ALIPAY_[A-Z_]*' .env || echo "(没有)"
echo "=== docker-compose.yml 里 api 现在有没有挂目录 ==="
grep -n 'secrets/alipay\|ALIPAY_' docker-compose.yml || echo "(没有：服务器上还是旧的 compose)"
echo "=== 表数 ; pay_ 开头的表（应该没有）; 充值开关（没有这一行 = 关）==="
docker compose exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" hongniang -N -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=\"hongniang\"; SELECT table_name FROM information_schema.tables WHERE table_schema=\"hongniang\" AND table_name LIKE \"pay\\_%\"; SELECT \`key\`, value FROM sys_setting WHERE \`key\`=\"pay_topup_on\"" 2>/dev/null' </dev/null
echo "(pay_ 表和开关那两项为空 = 没有)"
echo "=== 服务器时间（支付宝的请求要带北京时间，代码里自己换算，不靠服务器时区；这里只是看钟准不准）==="
date -u '+UTC %Y-%m-%d %H:%M:%S'; date '+本机时区 %Z %Y-%m-%d %H:%M:%S'
echo "=== 容器 ==="
docker ps --format '{{.Names}}\t{{.Status}}' | sort
echo "=== done ==="
