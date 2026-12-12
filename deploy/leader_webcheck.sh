# 部署「介绍页加领队入驻 + 说明视频」之后在服务器上核对（2026-12-12）。只读。
# 这一次只动网页（/opt/hongniang/www/web）：welcome.html 多了 #leader 一段，多了 media/leader.mp4、media/leader-poster.jpg；
# App 的脚本和样式应该和部署前是同一个文件名。部署之前先跑 pay_3_webbackup.sh（把现在的网页、后台各留一份，名字带时间）。
cd /opt/hongniang/www
echo "=== 介绍页 ==="
for s in 'id="leader"' '领队入驻' '你带来的人，一直是你的' '平台给你带新客人' '平台不经手、不代收，现在也不抽成' '这部分还在开发，现在还没有开始发放' '/media/leader.mp4' '/media/leader-poster.jpg' 'preload="none"'; do
  grep -q -- "$s" web/welcome.html && echo "  有「$s」" || echo "  ✗ 没有「$s」"
done
echo "原来的还在："
for s in 'AI 红娘，好在哪' '人人都是红娘' '蜀ICP备2024113063号-4' '川公网安备51012202002889号' 'mathlove2' '即将上线'; do
  grep -q -- "$s" web/welcome.html && echo "  有「$s」" || echo "  ✗ 没有「$s」"
done
echo "=== 视频和封面 ==="
ls -l web/media/ | sed 's/^/  /'
echo "  leader.mp4 sha256=$(sha256sum web/media/leader.mp4 | cut -c1-16)…（本机的是 9e04b6a0e1354ae4…）"
echo "=== App 的脚本和样式（应该还是 main-Lzo5X15N.js / main-BstzxPWW.css）==="
grep -o 'assets/[A-Za-z0-9_-]*\.\(js\|css\)' web/index.html | sed 's/^/  /'
JS=$(grep -o 'assets/[A-Za-z0-9_-]*\.js' web/index.html | head -1)
for s in '/pay/iap/config' '通过 App Store 购买' '/pay/topup' '支付宝支付' '充值后不退款，请按需充值' '我付了' '收款方式'; do grep -q -- "$s" "web/$JS" && echo "  有「$s」" || echo "  ✗ 没有「$s」"; done
ls web/pay-return.html web/kyc-return.html web/welcome.html web/terms.html web/privacy.html web/support.html web/gongan.png web/favicon.png >/dev/null && echo "  pay-return、kyc-return、welcome、terms、privacy、support、两个图标都在" || echo "  ✗ 少了文件"
echo "  网页目录一共 $(find web -type f | wc -l) 个文件，$(du -sh web | cut -f1)"
echo "=== 从外面访问 ==="
for p in / /index.html /welcome.html /pay-return.html /kyc-return.html /support.html /privacy.html /terms.html /gongan.png /media/leader-poster.jpg /api/emojis /admin/; do
  echo "$p $(curl -s -o /dev/null -m 10 -w '%{http_code} %{content_type} %{size_download}' "https://gphnai.com$p")"
done
for f in $(grep -o 'assets/[A-Za-z0-9_-]*\.\(js\|css\)' web/index.html); do echo "/$f $(curl -s -o /dev/null -m 10 -w '%{http_code} %{size_download}' https://gphnai.com/$f)"; done
echo -n "视频只取开头 1024 字节（应该是 206、video/mp4、Content-Range 里总长 10577706）："
curl -s -o /dev/null -m 15 -D - -H 'Range: bytes=0-1023' https://gphnai.com/media/leader.mp4 | tr -d '\r' | grep -iE '^HTTP|^content-type|^content-range|^accept-ranges' | tr '\n' ' '; echo
echo -n "视频从中间取一段（拖进度条时浏览器这样取，应该是 206）："
curl -s -o /dev/null -m 15 -w '%{http_code} %{size_download}\n' -H 'Range: bytes=5000000-5099999' https://gphnai.com/media/leader.mp4
echo -n "整个视频从外面下一遍要多久（看服务器带宽够不够边下边播；片长 183 秒）："
curl -s -o /dev/null -m 120 -w '%{http_code} %{size_download} 字节，%{time_total} 秒，平均 %{speed_download} 字节/秒\n' https://gphnai.com/media/leader.mp4
echo "=== 后台没动 ==="
grep -o 'assets/[A-Za-z0-9_-]*\.js' admin/index.html | head -1 | sed 's/^/  /'
echo "=== 安卓测试包没动 ==="
echo "  sha256=$(sha256sum /opt/hongniang/www/app/hongniang-test.apk 2>/dev/null | cut -c1-16)…"
echo "=== 留着的备份（网页）==="
ls -d /opt/hongniang/backup/web-2* 2>/dev/null | tail -n 4
echo "=== 磁盘 ==="
df -h /opt/hongniang | tail -n 1
echo "=== done ==="
