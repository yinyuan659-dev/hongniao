# 部署「我的邀请人（注册以后补绑）」的网页之后在服务器上核对（2026-12-12）。只读。
# 这一次网页只换了 App 的脚本（多了 /inviter 那一页、「我的」页一行、「旅行」页一行小字），样式没变；介绍页、视频不变。
# 部署之前先跑 pay_3_webbackup.sh（把现在的网页、后台各留一份，名字带时间）。后端要先部署（bind_2_deploy.sh）。
cd /opt/hongniang/www
JS=$(grep -o 'assets/[A-Za-z0-9_-]*\.js' web/index.html | head -1)
echo "=== App 的脚本：$JS（$(stat -c %s web/$JS) 字节）==="
echo "新加的："
for s in '/app/invite/inviter' '/app/invite/lookup/' '/app/invite/bind' '我的邀请人' '是领队邀请你来的？' '确认，TA 是我的邀请人' '只能绑定一次，绑定以后不能更改' '没有人介绍的话，不用填' 'canBindInviter'; do
  grep -q -- "$s" "web/$JS" && echo "  有「$s」" || echo "  ✗ 没有「$s」"
done
echo "上一批的（推荐链接、海报页）还在："
for s in 'hn_inviter' '/app/invite/click' 'inviteCode' '推荐链接和海报' '邀请你来' '只绑定一次，以后不变' '还在开发，现在还没有开始发放'; do
  grep -q -- "$s" "web/$JS" && echo "  有「$s」" || echo "  ✗ 没有「$s」"
done
echo "老项目的话（应该都没有）："
for s in '每一分钟都算钱' '价格和评分' '第一条消息就是你的收入' '收入方式' 'api.yyheart.com' '我的邀请名片' '专属名片'; do
  grep -q -- "$s" "web/$JS" && echo "  ✗ 还有「$s」" || echo "  没有「$s」"
done
echo "原来的还在："
for s in '/pay/iap/config' '通过 App Store 购买' '/pay/topup' '支付宝支付' '充值后不退款，请按需充值' '我付了' '收款方式' '/auth/register' '刷脸找回' '领队排行榜'; do
  grep -q -- "$s" "web/$JS" && echo "  有「$s」" || echo "  ✗ 没有「$s」"
done
echo "=== 介绍页、视频还在 ==="
grep -q 'id="leader"' web/welcome.html && echo "  welcome.html 里有「领队入驻」那一段" || echo "  ✗ welcome.html 里没有 #leader"
echo "  leader.mp4 sha256=$(sha256sum web/media/leader.mp4 | cut -c1-16)…（应该是 9e04b6a0e1354ae4…）"
ls web/pay-return.html web/kyc-return.html web/welcome.html web/terms.html web/privacy.html web/support.html web/gongan.png web/favicon.png web/media/leader-poster.jpg >/dev/null && echo "  pay-return、kyc-return、welcome、terms、privacy、support、两个图标、视频封面都在" || echo "  ✗ 少了文件"
echo "  网页目录一共 $(find web -type f | wc -l) 个文件"
echo "=== 从外面访问 ==="
for p in / /index.html /welcome.html /pay-return.html /kyc-return.html /support.html /privacy.html /terms.html /media/leader-poster.jpg /api/emojis /admin/; do
  echo "$p $(curl -s -o /dev/null -m 10 -w '%{http_code} %{content_type} %{size_download}' "https://gphnai.com$p")"
done
for f in $(grep -o 'assets/[A-Za-z0-9_-]*\.\(js\|css\)' web/index.html); do echo "/$f $(curl -s -o /dev/null -m 10 -w '%{http_code} %{size_download}' https://gphnai.com/$f)"; done
echo -n "没登录问我的邀请人（401 = 后端是新的；Cannot GET = 后端还没部署）："
curl -s -m 10 https://gphnai.com/api/app/invite/inviter | head -c 100; echo
echo -n "视频按段取（206）："
curl -s -o /dev/null -m 15 -w '%{http_code} %{size_download}\n' -H 'Range: bytes=0-1023' https://gphnai.com/media/leader.mp4
echo "=== 后台没动 ==="
grep -o 'assets/[A-Za-z0-9_-]*\.js' admin/index.html | head -1 | sed 's/^/  /'
echo "=== 安卓测试包没动 ==="
echo "  sha256=$(sha256sum /opt/hongniang/www/app/hongniang-test.apk 2>/dev/null | cut -c1-16)…"
echo "=== 留着的备份（网页）==="
ls -d /opt/hongniang/backup/web-2* 2>/dev/null | tail -n 4
echo "=== done ==="
