# 部署网页和后台之前：把服务器上现在的用户网页、后台网页各留一份，出问题能直接换回去。
#
# **每次都存到带时间的新目录里，不覆盖以前的**。2026-12-09 吃过亏：这台电脑上发出去的一条命令被执行了两遍
# （备份 → 上传 → 核对，整条又来一遍），第二遍的备份把第一遍留的「上一版」盖成了新版本。§8.34 那次也是这样。
# 所以：备份不能用固定的名字；一条命令里也不要既备份又上传。
#
# 换回去（把 <时间> 换成下面打印出来的那个）：
#   rm -rf www/web   && cp -a backup/web-<时间>   www/web
#   rm -rf www/admin && cp -a backup/admin-<时间> www/admin
set -e
cd /opt/hongniang
mkdir -p backup
STAMP=$(date +%Y%m%d-%H%M%S)
cp -a www/web "backup/web-$STAMP"
cp -a www/admin "backup/admin-$STAMP"
echo "backup/web-$STAMP: $(find backup/web-$STAMP -type f | wc -l) files, $(grep -o 'assets/[A-Za-z0-9_-]*\.js' backup/web-$STAMP/index.html | head -1)"
echo "backup/admin-$STAMP: $(find backup/admin-$STAMP -type f | wc -l) files, $(grep -o 'assets/[A-Za-z0-9_-]*\.js' backup/admin-$STAMP/index.html | head -1)"
echo "=== 以前留的 ==="
ls -d backup/web-* backup/admin-* 2>/dev/null
