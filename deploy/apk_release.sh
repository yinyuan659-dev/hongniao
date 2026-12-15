# 把刚传上来的安卓正式包换到官网下载的位置（2026-12-15 起官网介绍页的「下载安卓版」链到这里）。
#
# 在本机（先编正式签名的包，见 android/app/build.gradle.kts 开头的说明；HN_PW 是服务器密码）：
#   python deploy/remote.py put android/app/build/outputs/apk/release/app-release.apk /tmp/hn_yixianqian.apk
#   python deploy/remote.py run deploy/apk_release.sh
# 然后核对：这里打印的 sha256 和本机那个包的一样；python deploy/landing_check.py live。
#
# 文件名固定是 www/app/yixianqian.apk（https://gphnai.com/app/yixianqian.apk），介绍页不用跟着改。
# 换之前把现在那个留一份到 backup/yixianqian-prev.apk；要退回去：cp -p backup/yixianqian-prev.apk www/app/yixianqian.apk
# 以前那个 debug 签名的测试包 www/app/hongniang-test.apk 不动（官网上没有链到它）。
set -e
cd /opt/hongniang
NEW=/tmp/hn_yixianqian.apk
[ -f "$NEW" ] || { echo "没有 $NEW：先把安装包传上来"; exit 1; }
size=$(stat -c %s "$NEW")
# 安装包是 zip（开头两个字节是 PK），现在有 50 多 MB：太小、或者不是 zip，多半是传错了文件 / 没传完
[ "$(head -c 2 "$NEW")" = "PK" ] || { echo "$NEW 不是安装包（不是 zip）"; exit 1; }
[ "$size" -gt 10000000 ] || { echo "$NEW 只有 $size 字节，不像安装包"; exit 1; }
mkdir -p backup www/app
if [ -f www/app/yixianqian.apk ]; then
  cp -p www/app/yixianqian.apk backup/yixianqian-prev.apk
  echo "prev kept: backup/yixianqian-prev.apk $(stat -c %s backup/yixianqian-prev.apk) bytes sha256=$(sha256sum backup/yixianqian-prev.apk | cut -d' ' -f1)"
else
  echo "no yixianqian.apk on the server yet"
fi
# 先放到同一个目录里再改名：正在下载的人拿到的要么是整个旧包，要么是整个新包
install -m 644 -o root -g root "$NEW" www/app/.yixianqian.apk.new
mv -f www/app/.yixianqian.apk.new www/app/yixianqian.apk
rm -f "$NEW"
echo "now: www/app/yixianqian.apk $(stat -c %s www/app/yixianqian.apk) bytes sha256=$(sha256sum www/app/yixianqian.apk | cut -d' ' -f1)"
ls -la www/app
echo "/app/yixianqian.apk $(curl -s -o /dev/null -m 120 -w '%{http_code} %{content_type} %{size_download}' https://gphnai.com/app/yixianqian.apk)"
