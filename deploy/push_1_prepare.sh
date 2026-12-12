# Phone push, step 1 on the server (2026-12-12): put the configuration in place. Changes nothing that is running.
# Before this: iap_1_backup.sh (configuration, database and backend source each get a dated copy), and the APNs key uploaded:
#   python deploy/remote.py put ios/signing/AuthKey_73B7AD7YAB.p8 /opt/hongniang/secrets/apns/AuthKey_73B7AD7YAB.p8
#   (the folder has to exist first: run this script once, it creates the folder and then stops because the key is not there yet)
# What it does: creates /opt/hongniang/secrets/apns (owner-only), tightens the key file's permissions, adds the three APNS_ lines to .env
# if they are not there. Key id and team id are not secrets; the .p8 is, and it is never printed.
# Running it twice is harmless.
set -e
cd /opt/hongniang
KEY_ID=73B7AD7YAB
TEAM_ID=AV662P693M
mkdir -p secrets/apns
chmod 700 secrets secrets/apns
F="secrets/apns/AuthKey_$KEY_ID.p8"
[ -f "$F" ] || { echo "the key is not on the server yet: upload it to /opt/hongniang/$F, then run this again. stop"; exit 1; }
chmod 600 "$F"
head -n 1 "$F" | grep -q 'PRIVATE KEY-----$' || { echo "$F does not look like a .p8 key. stop"; exit 1; }
echo "key file: $F ($(stat -c %s "$F") bytes, mode $(stat -c %a "$F"))"
ls backup/conf-* >/dev/null 2>&1 || { echo "no configuration backup: run iap_1_backup.sh first. stop"; exit 1; }
add() { grep -q "^$1=" .env || { printf '%s=%s\n' "$1" "$2" >> .env; echo "added to .env: $1"; }; }
# make sure the file ends with a newline before appending
[ -z "$(tail -c 1 .env)" ] || echo >> .env
add APNS_KEY_ID "$KEY_ID"
add APNS_TEAM_ID "$TEAM_ID"
add APNS_KEY_FILE "/run/apns/AuthKey_$KEY_ID.p8"
chmod 600 .env
echo "=== .env now has (values of these three are not secrets) ==="
grep -E '^APNS_' .env
echo "=== done ==="
