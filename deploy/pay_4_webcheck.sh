# 部署充值的网页和后台之后在服务器上核对（2026-12-09）：新文件在不在、新页面打进包里没有、从外面访问的状态码。只读。
cd /opt/hongniang/www
echo "=== 用户网页 ==="
ls -la web/index.html web/pay-return.html web/kyc-return.html web/welcome.html
JS=$(grep -o 'assets/[A-Za-z0-9_-]*\.js' web/index.html | head -1)
echo "index.html 引用的脚本：$JS（$(stat -c %s web/$JS) 字节）"
for s in '/pay/go' '/pay/result' '/pay/topup' '/pay/ticket' '去浏览器充值' '支付宝支付' '收款还在开通' 'hn_pay_last'; do grep -q -- "$s" "web/$JS" && echo "  有「$s」" || echo "  ✗ 没有「$s」"; done
grep -q 'out_trade_no' web/pay-return.html && grep -q '/#/pay/result' web/pay-return.html && echo "pay-return.html：取订单号、转进结果页" || echo "✗ pay-return.html 不对"
grep -q '川公网安备51012202002889号' web/welcome.html && grep -rlq '蜀ICP备2024113063号-4' web/assets/ && echo "备案号都还在" || echo "✗ 备案号不见了"
echo "=== 后台网页 ==="
AJS=$(grep -o 'assets/[A-Za-z0-9_-]*\.js' admin/index.html | head -1)
echo "index.html 引用的脚本：$AJS（$(stat -c %s admin/$AJS) 字节）"
for s in '/pay/orders' '/pay/config' '/pay/stats' '向支付宝查单' '允许用户充值'; do grep -q -- "$s" "admin/$AJS" && echo "  有「$s」" || echo "  ✗ 没有「$s」"; done
echo "=== 从外面访问 ==="
for p in / /index.html /welcome.html /pay-return.html '/pay-return.html?out_trade_no=P261209000000AAAAAAAAAAAA' /kyc-return.html /support.html /privacy.html /gongan.png /api/emojis /admin/ /admin/index.html; do
  echo "$p $(curl -s -o /dev/null -m 10 -w '%{http_code} %{content_type} %{size_download}' "https://gphnai.com$p")"
done
for f in $(grep -o 'assets/[A-Za-z0-9_-]*\.\(js\|css\)' web/index.html); do echo "/$f $(curl -s -o /dev/null -m 10 -w '%{http_code} %{size_download}' https://gphnai.com/$f)"; done
for f in $(grep -o 'assets/[A-Za-z0-9_-]*\.\(js\|css\)' admin/index.html); do echo "/admin/$f $(curl -s -o /dev/null -m 10 -w '%{http_code} %{size_download}' https://gphnai.com/admin/$f)"; done
echo "pay-return.html 的缓存头：$(curl -s -o /dev/null -m 10 -D - https://gphnai.com/pay-return.html | grep -iE '^cache-control|^expires' | tr -d '\r' | tr '\n' ' ')"
echo "=== 安卓测试包没动 ==="
echo "sha256=$(sha256sum /opt/hongniang/www/app/hongniang-test.apk 2>/dev/null | cut -c1-16)…"
echo "=== 备份 ==="
ls -d /opt/hongniang/backup/web-prev /opt/hongniang/backup/admin-prev
echo "=== done ==="
