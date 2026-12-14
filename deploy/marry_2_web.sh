# Marriage / thank-you, step 2 on the server (2026-12-12): put the new user web app and back-office web app in place.
# Before this: pay_3_webbackup.sh within the last hour (keeps a dated copy of both), and the freshly built folders uploaded
# NEXT TO the live ones (not over them):
#   python deploy/remote.py putdir web/dist   /opt/hongniang/www/_new_web
#   python deploy/remote.py putdir admin/dist /opt/hongniang/www/_new_admin
# Why not straight over the live folder: putdir empties its target first, and the live user web app has a file that is not in
# the repo (media/leader.mp4 — see .gitignore). This script carries such files over, refuses to go on if anything the live
# site has would disappear, and only then swaps the folders. Running it again with nothing uploaded does nothing.
set -e
cd /opt/hongniang
LASTW=$(ls -d backup/web-2* 2>/dev/null | sort | tail -n 1)
[ -n "$LASTW" ] || { echo "no web backup: run pay_3_webbackup.sh first. stop"; exit 1; }
# cp -a keeps the live folder's modification time on the copy, so look at the change time (= when the copy was made)
AGE=$(( $(date +%s) - $(stat -c %Z "$LASTW") ))
echo "latest web backup: $LASTW ($AGE s ago)"
[ "$AGE" -lt 3600 ] || { echo "the latest web backup is older than an hour: run pay_3_webbackup.sh again. stop"; exit 1; }
cd www
swap() {
  app=$1
  [ -d "_new_$app" ] || { echo "-- $app: nothing uploaded (_new_$app is not there), left as it is"; return 0; }
  [ -f "_new_$app/index.html" ] || { echo "-- $app: _new_$app has no index.html. stop"; exit 1; }
  JS=$(grep -o 'assets/[A-Za-z0-9_-]*\.js' "_new_$app/index.html" | head -1)
  [ -n "$JS" ] && [ -f "_new_$app/$JS" ] || { echo "-- $app: index.html points at a script that was not uploaded. stop"; exit 1; }
  # files the live site has outside assets/ that the new build does not bring: carry them over (the video), then make sure nothing is lost
  (cd "$app" && find . -type f -not -path './assets/*' | sort) | while read -r f; do
    if [ ! -f "_new_$app/$f" ]; then
      mkdir -p "_new_$app/$(dirname "$f")"
      cp -a "$app/$f" "_new_$app/$f"
      echo "-- $app: carried over $f ($(stat -c %s "$app/$f") bytes) — it is not in the new build"
    fi
  done
  MISSING=$( (cd "$app" && find . -type f -not -path './assets/*' | sort) | while read -r f; do [ -f "_new_$app/$f" ] || echo "$f"; done )
  [ -z "$MISSING" ] || { echo "-- $app: these files of the live site would disappear: $MISSING. stop"; exit 1; }
  chmod -R go-w "_new_$app"
  rm -rf "_old_$app"
  mv "$app" "_old_$app" && mv "_new_$app" "$app"
  rm -rf "_old_$app"
  echo "-- $app: now serving $JS ($(find "$app" -type f | wc -l) files)"
}
swap web
swap admin
echo "=== what the new pages contain ==="
WJS=$(grep -o 'assets/[A-Za-z0-9_-]*\.js' web/index.html | head -1)
for s in '/marry/with/' '/pay/thanks' '/marry/rewards' '我们结婚了' '谢媒完全自愿' '付了不退'; do grep -q -- "$s" "web/$WJS" && echo "  web has「$s」" || echo "  ✗ web lacks「$s」"; done
for s in '/pay/topup' '/pay/iap/config' '__hnIap' '支付宝支付' '充值后不退款'; do grep -q -- "$s" "web/$WJS" && echo "  web still has「$s」" || echo "  ✗ web lost「$s」"; done
AJS=$(grep -o 'assets/[A-Za-z0-9_-]*\.js' admin/index.html | head -1)
for s in '/marry/rewards' '结婚与谢媒' '已打款' '/pay/iap' '收款码审核'; do grep -q -- "$s" "admin/$AJS" && echo "  admin has「$s」" || echo "  ✗ admin lacks「$s」"; done
ls -la web/media/ | tail -n 3
echo "=== from outside ==="
for p in / /welcome.html /pay-return.html /kyc-return.html /terms.html /privacy.html /support.html /media/leader.mp4 /media/leader-poster.jpg /admin/ /api/emojis; do
  echo "$p $(curl -s -o /dev/null -m 15 -w '%{http_code} %{content_type} %{size_download}' -r 0-0 "https://gphnai.com$p")"
done
for f in $(grep -o 'assets/[A-Za-z0-9_-]*\.\(js\|css\)' web/index.html); do echo "/$f $(curl -s -o /dev/null -m 15 -w '%{http_code} %{size_download}' https://gphnai.com/$f)"; done
for f in $(grep -o 'assets/[A-Za-z0-9_-]*\.\(js\|css\)' admin/index.html); do echo "/admin/$f $(curl -s -o /dev/null -m 15 -w '%{http_code} %{size_download}' https://gphnai.com/admin/$f)"; done
echo "=== done ==="
