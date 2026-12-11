# 只读：从苹果官网下「Apple Root CA - G3」这张根证书，算 SHA-256 指纹，和代码里写死的那个对一下（houduan/src/pay/iap.rules.ts 的 APPLE_ROOT_G3_SHA256）。
# 文件下到 /tmp，看完就删，不留在服务器上。这台开发电脑连不上 apple.com，所以放到服务器上查。
# 2026-12-09 第一次查时下回来 2560 字节、指纹对不上——证书本身只有五六百字节，所以这里把「下到的到底是什么」也打出来（跟着跳转、看类型、看开头几个字节）。
WANT=63343ABFB89A6A03EBB57E9B3F5FA7BE7C4F5C756F3017B3A8C488C3653E9179
F=/tmp/AppleRootCA-G3.cer
for U in https://www.apple.com/certificateauthority/AppleRootCA-G3.cer https://www.apple.com/appleca/AppleRootCA-G3.cer; do
  echo "=== $U ==="
  curl -sL -m 40 -o "$F" -w 'HTTP %{http_code}，类型 %{content_type}，大小 %{size_download} 字节，跳了 %{num_redirects} 次，最后的地址 %{url_effective}\n' "$U"
  echo "开头 16 个字节：$(head -c 16 "$F" | od -An -tx1 | tr -d '\n')"
  python3 - "$F" "$WANT" <<'PY'
import hashlib, sys
d = open(sys.argv[1], 'rb').read()
want = sys.argv[2]
if d[:1] == b'0' and b'Apple Root CA - G3' in d:
    # DER 证书：开头是 0x30，里面有证书的名字
    fp = hashlib.sha256(d).hexdigest().upper()
    print('是一张 DER 证书，里面写着 Apple Root CA - G3；Apple Inc. 字样：%s' % (b'Apple Inc.' in d))
    print('SHA-256：%s' % fp)
    print('代码里：%s' % want)
    print('✓ 一样' if fp == want else '✗ 不一样')
elif b'-----BEGIN CERTIFICATE-----' in d:
    import base64, re
    b = base64.b64decode(re.sub(rb'-----[^-]+-----|\s', b'', d))
    fp = hashlib.sha256(b).hexdigest().upper()
    print('是一张 PEM 证书；SHA-256：%s；%s' % (fp, '✓ 一样' if fp == want else '✗ 不一样'))
else:
    print('下到的不是证书。前 200 个字符：%r' % d[:200])
PY
done
rm -f "$F"
