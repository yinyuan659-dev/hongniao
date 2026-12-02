# 部署网页后在服务器上核对（2026-11-27 起用，替代 wuyu_check.sh）：
# 新文件在不在、「相亲物语」那一页和它的脚本是不是没有了、备案号在不在、从本机访问的状态码
cd /opt/hongniang/www/web
echo "=== files ==="
ls -la index.html
ls assets
echo "=== bundles referenced ==="
grep -o 'assets/[A-Za-z0-9_-]*\.\(js\|css\)' index.html
echo "=== wuyu should be gone ==="
ls wuyu.html wuyu-cover.jpg assets/wuyu-* 2>/dev/null && echo "STILL THERE" || echo "no wuyu files"
grep -rl '相亲物语' assets/ >/dev/null && echo "STILL HAS 相亲物语" || echo "no 相亲物语 in assets"
echo "=== icp ==="
grep -rl '蜀ICP备2024113063号-4' assets/ >/dev/null && echo "FOUND 备案号" || echo "MISSING 备案号"
grep -rl 'beian.miit.gov.cn' assets/ >/dev/null && echo "FOUND 工信部链接" || echo "MISSING 工信部链接"
echo "=== 介绍页 welcome.html（2026-12-02 起）==="
ls -la welcome.html support.html
grep -c 'welcome.html' index.html | sed 's/^/index.html 里提到 welcome.html 的行数: /'
grep -q '蜀ICP备2024113063号-4' welcome.html && echo "welcome: FOUND 备案号" || echo "welcome: MISSING 备案号"
grep -q '成都一玩科技有限公司' welcome.html && echo "welcome: FOUND 公司名" || echo "welcome: MISSING 公司名"
grep -q '/#/start' welcome.html && echo "welcome: FOUND 进入网页版的链接" || echo "welcome: MISSING 进入网页版的链接"
grep -rl '"/start"' assets/ >/dev/null && echo "assets: FOUND /start 路由" || echo "assets: MISSING /start 路由"
grep -q 't.me/' support.html && echo "support: STILL HAS Telegram" || echo "support: no Telegram"
echo "=== 公安联网备案号（2026-12-02 起）：介绍页、技术支持页、打包的脚本里都要有；图标要在 ==="
for f in welcome.html support.html; do grep -q '川公网安备51012202002889号' $f && echo "$f: FOUND 公安备案号" || echo "$f: MISSING 公安备案号"; done
grep -rl '川公网安备51012202002889号' assets/ >/dev/null && echo "assets: FOUND 公安备案号" || echo "assets: MISSING 公安备案号"
ls -la gongan.png
echo "/gongan.png $(curl -s -o /dev/null -m 10 -w '%{http_code} %{content_type} %{size_download}' https://gphnai.com/gongan.png)"
echo "/welcome.html $(curl -s -o /dev/null -m 10 -w '%{http_code} %{content_type} %{size_download}' https://gphnai.com/welcome.html)"
echo "/support.html $(curl -s -o /dev/null -m 10 -w '%{http_code} %{content_type} %{size_download}' https://gphnai.com/support.html)"
echo "=== https://gphnai.com ==="
# 2026-11-27 起 80 端口只会跳到 https://gphnai.com，所以直接访问域名（服务器上域名解析到自己）
# /wuyu.html 文件没有了以后会回落到 index.html（网页会进首页），所以看的是它返回的是不是首页那一份
for p in / /index.html /wuyu.html /kyc-return.html /privacy.html /api/emojis; do
  echo "$p $(curl -s -o /dev/null -m 10 -w '%{http_code} %{content_type} %{size_download}' https://gphnai.com$p)"
done
for f in $(grep -o 'assets/[A-Za-z0-9_-]*\.\(js\|css\)' index.html); do
  echo "/$f $(curl -s -o /dev/null -m 10 -w '%{http_code} %{size_download}' https://gphnai.com/$f)"
done
echo "=== 安卓测试包 ==="
ls -la /opt/hongniang/www/app/ 2>/dev/null
echo "sha256=$(sha256sum /opt/hongniang/www/app/hongniang-test.apk 2>/dev/null | cut -c1-16)…"
echo "/app/hongniang-test.apk $(curl -s -o /dev/null -m 60 -w '%{http_code} %{content_type} %{size_download}' https://gphnai.com/app/hongniang-test.apk)"
echo "=== backup ==="
ls -d /opt/hongniang/backup/web-prev && grep -o 'assets/[A-Za-z0-9_-]*\.js' /opt/hongniang/backup/web-prev/index.html | head -3
