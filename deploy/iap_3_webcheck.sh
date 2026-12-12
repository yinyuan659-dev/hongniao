# 部署 iPhone 内购的网页和后台之后在服务器上核对（2026-12-11）：新东西打进包里没有、原来的东西还在不在、从外面访问的状态码。只读。
# 部署网页之前先跑 pay_3_webbackup.sh（把现在的网页、后台各留一份，名字带时间）。
cd /opt/hongniang/www
echo "=== 用户网页 ==="
JS=$(grep -o 'assets/[A-Za-z0-9_-]*\.js' web/index.html | head -1)
echo "index.html 引用的脚本：$JS（$(stat -c %s web/$JS) 字节）"
for s in '/pay/iap/config' '__hnIap' '__hnIapEvent' '通过 App Store 购买'; do grep -q -- "$s" "web/$JS" && echo "  有「$s」" || echo "  ✗ 没有「$s」"; done
echo "不该有的叫法（应该都没有）："
for s in '苹果支付' 'Apple Pay' '/pay/iap/finish'; do grep -q -- "$s" "web/$JS" && echo "  ✗ 有「$s」" || echo "  没有「$s」"; done
echo "原来的还在："
for s in '/pay/topup' '/pay/result' '支付宝支付' '收款还在开通' '充值后不退款，请按需充值' '/payee' '我付了' '收款方式'; do grep -q -- "$s" "web/$JS" && echo "  有「$s」" || echo "  ✗ 没有「$s」"; done
ls web/pay-return.html web/kyc-return.html web/welcome.html web/terms.html >/dev/null && echo "pay-return.html、kyc-return.html、welcome.html、terms.html 都在" || echo "✗ 少了文件"
grep -q '川公网安备51012202002889号' web/welcome.html && grep -rlq '蜀ICP备2024113063号-4' web/assets/ && echo "备案号都还在" || echo "✗ 备案号不见了"
echo "=== 后台网页 ==="
AJS=$(grep -o 'assets/[A-Za-z0-9_-]*\.js' admin/index.html | head -1)
echo "index.html 引用的脚本：$AJS（$(stat -c %s admin/$AJS) 字节）"
for s in '/pay/iap' 'iPhone 内购' '能用沙盒入账的账号' '苹果内购' '苹果交易号' 'sandboxAdd'; do grep -q -- "$s" "admin/$AJS" && echo "  有「$s」" || echo "  ✗ 没有「$s」"; done
echo "原来的还在："
for s in '/pay/orders' '/pay/config' '向支付宝查单' '允许用户充值' '/pay/payees' '收款码审核' '认定已付'; do grep -q -- "$s" "admin/$AJS" && echo "  有「$s」" || echo "  ✗ 没有「$s」"; done
echo "退款的东西还是没有（应该都没有）："
for s in '确定退款' '查结果' '/refund'; do grep -q -- "$s" "admin/$AJS" && echo "  ✗ 有「$s」" || echo "  没有「$s」"; done
echo "=== 从外面访问 ==="
for p in / /index.html /welcome.html /pay-return.html /kyc-return.html /support.html /privacy.html /terms.html /gongan.png /api/emojis /admin/ /admin/index.html; do
  echo "$p $(curl -s -o /dev/null -m 10 -w '%{http_code} %{content_type} %{size_download}' "https://gphnai.com$p")"
done
for f in $(grep -o 'assets/[A-Za-z0-9_-]*\.\(js\|css\)' web/index.html); do echo "/$f $(curl -s -o /dev/null -m 10 -w '%{http_code} %{size_download}' https://gphnai.com/$f)"; done
for f in $(grep -o 'assets/[A-Za-z0-9_-]*\.\(js\|css\)' admin/index.html); do echo "/admin/$f $(curl -s -o /dev/null -m 10 -w '%{http_code} %{size_download}' https://gphnai.com/admin/$f)"; done
echo "=== 安卓测试包没动 ==="
echo "sha256=$(sha256sum /opt/hongniang/www/app/hongniang-test.apk 2>/dev/null | cut -c1-16)…"
echo "=== 留着的备份（网页、后台）==="
ls -d /opt/hongniang/backup/web-2* /opt/hongniang/backup/admin-2* 2>/dev/null | tail -n 6
echo "=== done ==="
