# -*- coding: utf-8 -*-
"""
注册页选头像（2026-12-09 改的：服务器不收的格式、太大的图先在浏览器里转成 JPG 再传，web/src/image.ts）在本机看一遍。

  python deploy/register_avatar_check.py

页面用本机刚构建的 web/dist（先 cd web; npm run build），**接口是这个脚本里编的假的，不连服务器、不会真的注册出账号**。
看四种图：小的 PNG（原样传）、BMP（服务器不收 → 转成 JPG）、很大的 PNG（缩小成 JPG）、浏览器打不开的「HEIC」（提示换一张，不上传）。
"""
import io, json, os, random, re, sys, tempfile
from urllib.parse import urlparse
from PIL import Image
from playwright.sync_api import sync_playwright

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
HERE = os.path.dirname(os.path.abspath(__file__))
DIST = os.path.join(os.path.dirname(HERE), 'web', 'dist')
SITE = 'https://gphnai.com'
BAD = '这张图片用不了。请换一张 JPG 或 PNG 的图当头像'
fails = 0
uploads = []


def ok(cond, label, detail=''):
    global fails
    if not cond:
        fails += 1
    print(('  ✓ ' if cond else '  ✗ ') + label + (('  ← ' + str(detail)[:300]) if (detail != '' and not cond) else ''))
    return cond


def handle(route):
    req = route.request
    u = urlparse(req.url)
    if u.hostname != 'gphnai.com':
        return route.abort()
    if not u.path.startswith('/api/'):
        f = os.path.join(DIST, 'index.html' if u.path in ('/', '/index.html') else u.path.lstrip('/').replace('/', os.sep))
        return route.fulfill(path=f) if os.path.isfile(f) else route.fulfill(status=404, body='not found')

    def send(data, code=0, msg='ok'):
        return route.fulfill(status=200, content_type='application/json; charset=utf-8', body=json.dumps({'code': code, 'msg': msg, 'data': data}, ensure_ascii=False))

    if u.path == '/api/upload/avatar':
        raw = req.post_data_buffer or b''
        head, _, rest = raw.partition(b'\r\n\r\n')
        ctype = re.search(rb'Content-Type: ([^\r\n]+)', head)
        name = re.search(rb'filename="([^"]*)"', head)
        body = rest.rsplit(b'\r\n--', 1)[0]
        size = (0, 0)
        try:
            size = Image.open(io.BytesIO(body)).size
        except Exception:
            pass
        uploads.append({'type': ctype.group(1).decode() if ctype else '', 'name': name.group(1).decode('utf-8', 'replace') if name else '', 'bytes': len(body), 'size': size})
        return send({'url': '/res/hongniang/image/fake.jpg'})
    if u.path == '/api/auth/register':
        return send(None, 400, '（实测到这里为止，没有真的注册）')
    return send(None)


def main():
    if not os.path.isfile(os.path.join(DIST, 'index.html')):
        raise SystemExit('先 cd web; npm run build')
    tmp = tempfile.mkdtemp(prefix='hn_avatar_')
    small = os.path.join(tmp, 'small.png')
    Image.new('RGB', (64, 64), (255, 120, 140)).save(small)
    bmp = os.path.join(tmp, 'photo.bmp')
    Image.new('RGB', (2000, 1000), (90, 160, 220)).save(bmp)
    big = os.path.join(tmp, 'big.png')
    random.seed(7)
    Image.frombytes('RGB', (1600, 2400), bytes(random.getrandbits(8) for _ in range(1600 * 2400 * 3))).save(big)
    heic = os.path.join(tmp, 'IMG_0001.heic')
    open(heic, 'wb').write(b'\x00\x00\x00\x18ftypheic' + bytes(random.getrandbits(8) for _ in range(5000)))
    print('本机 web/dist，接口是假的（不连服务器，不会真的注册）')
    print('准备的图：small.png %d 字节、photo.bmp %d 字节、big.png %d 字节、IMG_0001.heic（一段乱码，浏览器打不开）' % (os.path.getsize(small), os.path.getsize(bmp), os.path.getsize(big)))
    errors = []
    with sync_playwright() as p:
        b = None
        for ch in ('msedge', 'chrome'):
            try:
                b = p.chromium.launch(channel=ch, headless=True, args=['--no-proxy-server'])
                break
            except Exception:
                continue
        if not b:
            raise SystemExit('没找到 Edge 也没找到 Chrome')
        try:
            ctx = b.new_context(viewport={'width': 360, 'height': 760}, device_scale_factor=2, is_mobile=True, locale='zh-CN')
            ctx.route('**/*', handle)
            P = ctx.new_page()
            P.on('pageerror', lambda e: errors.append(str(e)[:200]))
            P.goto(SITE + '/#/register')
            P.wait_for_selector('input[type=file]', state='attached')
            P.fill('input.input', '自测头像')
            P.locator('.input.row').click()
            P.locator('.sheet .accent').click()
            P.locator('span', has_text='男').first.click()

            def pick(path):
                P.set_input_files('input[type=file]', path)
                P.wait_for_timeout(1500)

            def submit():
                n = len(uploads)
                P.locator('button.btn').click()
                for _ in range(50):
                    if len(uploads) > n:
                        break
                    P.wait_for_timeout(200)
                P.wait_for_selector('text=实测到这里为止', timeout=10000)
                return uploads[n] if len(uploads) > n else None

            print('【1 浏览器打不开的图（HEIC）】')
            pick(heic)
            body = P.inner_text('body')
            ok(BAD in body and P.locator('.avatar img').count() == 0, '当场提示「这张图片用不了。请换一张 JPG 或 PNG…」，头像框还是空的', body[-200:])
            P.locator('button.btn').click()
            P.wait_for_timeout(800)
            ok(len(uploads) == 0 and '请选择头像' in P.inner_text('body'), '这时点「进入」：提示请选择头像，没有上传任何东西', uploads)

            print('【2 小的 PNG】')
            pick(small)
            ok(BAD not in P.inner_text('body') and P.locator('.avatar img').count() == 1, '提示没了，头像框里有预览')
            u = submit()
            # 原样传的是磁盘上的那个文件：测试用的浏览器接口读不到这种文件的内容（字节数是 0），只能看类型和文件名
            ok(bool(u) and u['type'] == 'image/png' and u['name'] == 'small.png', '原样传上去（还是 image/png、small.png，没有被转成 JPG）', u)

            print('【3 BMP（服务器不收的格式）】')
            pick(bmp)
            ok(P.locator('.avatar img').evaluate("e => e.complete && e.naturalWidth > 0"), '头像框里的预览显示出来了')
            u = submit()
            ok(bool(u) and u['type'] == 'image/jpeg' and u['name'] == 'photo.jpg' and u['size'] == (1280, 640), '传上去的是 JPG：photo.jpg，1280×640（原图 2000×1000 缩小了）', u)

            print('【4 很大的 PNG】')
            pick(big)
            u = submit()
            ok(bool(u) and u['type'] == 'image/jpeg' and u['size'] == (853, 1280) and u['bytes'] < os.path.getsize(big) / 3, '传上去的是 JPG：853×1280，比原图小得多（原图 %d 字节 → %s 字节）' % (os.path.getsize(big), u and u['bytes']), u)
            ok(len(uploads) == 3, '一共只上传了 3 次（打不开的那张没传）', len(uploads))
            ctx.close()
        finally:
            b.close()
    ok(not errors, '全程没有脚本报错', errors)
    print('\n%s' % ('全部通过' if fails == 0 else '有 %d 项没过' % fails))
    sys.exit(1 if fails else 0)


if __name__ == '__main__':
    main()
