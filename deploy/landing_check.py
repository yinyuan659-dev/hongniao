# -*- coding: utf-8 -*-
"""
网站介绍页（web/public/welcome.html，样稿 design/16-landing.html）和「谁会被带到介绍页」的实测（2026-12-02）。

  python deploy/landing_check.py            测本机刚构建的 web/dist（页面文件用本机的，接口连服务器）
  python deploy/landing_check.py live       测已经部署到服务器上的网页

不用 HN_PW（不连 SSH、不调后台）。只读：新访客那几段用的是浏览器现生成的设备号，没注册过，服务器上不留东西；
「已经登录过的设备」那一段用女测试号（deploy/dev_f.json）进一次广场，不点任何东西。
本机模式要先 cd web; npm run build。截图存到 design/live/landing-*.png。
"""
import io, json, os, sys
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DIST = os.path.join(ROOT, 'web', 'dist')
SHOTS = os.path.join(ROOT, 'design', 'live')
SITE = 'https://gphnai.com'
LIVE = len(sys.argv) > 1 and sys.argv[1] == 'live'
ICP = '蜀ICP备2024113063号-4'
GA = '川公网安备51012202002889号'
GA_URL = 'https://beian.mps.gov.cn/#/query/webSearch?code=51012202002889'
fails = 0


def ok(cond, label, detail=''):
    global fails
    if not cond:
        fails += 1
    print(('  ✓ ' if cond else '  ✗ ') + label + (('  ← ' + str(detail)[:300]) if (detail != '' and not cond) else ''))
    return cond


def serve_local(route):
    """页面文件用本机 web/dist 里的，其余（接口、上传的文件、WebSocket）照常走服务器"""
    u = urlparse(route.request.url)
    if u.hostname != 'gphnai.com' or u.path.startswith(('/api/', '/res/', '/ws', '/app/', '/rtc/')):
        return route.continue_()
    f = os.path.join(DIST, 'index.html' if u.path in ('/', '/index.html') else u.path.lstrip('/').replace('/', os.sep))
    if os.path.isfile(f):
        return route.fulfill(path=f)
    return route.continue_()


def launch(p):
    """原来的实测脚本用的是 Edge；这台电脑上没有 Edge 就用 Chrome"""
    args = ['--no-proxy-server', '--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable']
    for ch in ('msedge', 'chrome'):
        try:
            return p.chromium.launch(channel=ch, headless=True, args=args), ch
        except Exception:
            continue
    raise SystemExit('没找到 Edge 也没找到 Chrome')


def ctx_of(browser, errors, who, width=360, height=700, init=None, mobile=True):
    ctx = browser.new_context(viewport={'width': width, 'height': height}, device_scale_factor=2 if mobile else 1, is_mobile=mobile, has_touch=False, locale='zh-CN')
    if init:
        ctx.add_init_script(init)
    if not LIVE:
        ctx.route('**/*', serve_local)
    seen = []
    ctx.on('request', lambda r: seen.append(urlparse(r.url).path))
    page = ctx.new_page()
    page.on('pageerror', lambda e: errors.append('%s: %s' % (who, str(e)[:200])))
    return ctx, page, seen


def no_overflow(page):
    return page.evaluate("""() => { const w = document.documentElement.clientWidth;
      return [...document.querySelectorAll('body *')].filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.right > w + 0.5 || r.left < -0.5); }).map(e => e.className || e.tagName).slice(0, 5); }""")


def shot(page, name, full=False):
    os.makedirs(SHOTS, exist_ok=True)
    page.screenshot(path=os.path.join(SHOTS, name), full_page=full)


def main():
    print('服务器上的网页' if LIVE else '本机 web/dist（接口连服务器）')
    errors = []
    with sync_playwright() as p:
        b, ch = launch(p)
        print('浏览器：%s' % ch)
        try:
            print('【1 第一次来的访客（手机 360 宽）】')
            c1, P, seen = ctx_of(b, errors, '新访客')
            P.goto(SITE + '/')
            P.wait_for_url('**/welcome.html', timeout=15000)
            ok(urlparse(P.url).path == '/welcome.html', '打开首页被带到介绍页', P.url)
            # App 的脚本和样式浏览器会顺手开始下载（预加载），但不等它、也不执行：看的是没有调接口、没有写设备号
            ok(not any(s.startswith('/api/') for s in seen), '没有调任何接口（App 的脚本没有跑起来）', [s for s in seen if s.startswith('/api/')])
            ok(P.evaluate("localStorage.getItem('pw_device_id')") is None, '没有往这个浏览器里写设备号')
            body = P.inner_text('body')
            ok(P.title().startswith('一线牵') and '成都一玩科技有限公司' in P.title(), '标题里有「一线牵」和公司名', P.title())
            for s in ('成都一玩科技有限公司', 'AI 红娘，好在哪', '和传统婚介所比一比', '收费模式', '人人都是红娘', '领队带队旅行', '2802469196@qq.com', '189 8209 1175', 'mathlove2'):
                ok(s in body, '页面上有「%s」' % s)
            ok('Telegram' not in body and '××' not in body, '没有 Telegram、没有占位的字')
            ga = P.locator('footer a', has_text=GA)
            ok(ga.count() == 1 and ga.get_attribute('href') == GA_URL and ga.get_attribute('target') == '_blank', '页脚有公安联网备案号，链接到公安备案平台的查询页、新窗口打开')
            ok(ga.locator('img').evaluate("e => e.complete && e.naturalWidth > 0 && e.getAttribute('src') === '/gongan.png'"), '公安备案号前面的图标加载出来了')
            gb, ib = ga.bounding_box(), P.locator('footer a', has_text=ICP).bounding_box()
            ok(gb['x'] >= 0 and gb['x'] + gb['width'] <= 360 and gb['height'] < 40, '360 宽时公安备案号一行放得下、没有折行', gb)
            icp = P.locator('footer a', has_text=ICP)
            ok(icp.count() == 1 and icp.get_attribute('href') == 'https://beian.miit.gov.cn' and icp.get_attribute('target') == '_blank', '页脚有 ICP 备案号，链接到工信部、新窗口打开')
            # 2026-12-15：安卓版可以下载了（正式签名的包，文件名固定 /app/yixianqian.apk）；iPhone 还是「即将上线」
            apk = P.locator('a[href$=".apk"]')
            ok(apk.count() == 1 and apk.get_attribute('href') == '/app/yixianqian.apk' and '下载安卓版' in apk.inner_text(), '安卓版有一个下载按钮，链到 /app/yixianqian.apk')
            ok(P.locator('.soon').count() == 1 and P.locator('.soon a').count() == 0 and 'iPhone' in P.locator('.get', has=P.locator('.soon')).inner_text(), 'iPhone 还是「即将上线」，不能点')
            head = P.evaluate("async () => { const r = await fetch('/app/yixianqian.apk', { method: 'HEAD' }); return [r.status, r.headers.get('content-type'), Number(r.headers.get('content-length'))]; }")
            ok(head[0] == 200 and head[1] == 'application/vnd.android.package-archive' and head[2] > 10_000_000, '安装包在服务器上取得到，类型是安卓安装包（%s 字节）' % head[2], head)
            enters = P.locator('a', has_text='进入网页版')
            ok(enters.count() == 3 and all(enters.nth(i).get_attribute('href') == '/#/start' for i in range(3)), '三个「进入网页版」都去 /#/start')
            ok(no_overflow(P) == [], '360 宽没有横向溢出', no_overflow(P))
            ok(P.locator('.bar nav').evaluate("e => getComputedStyle(e).display") == 'none', '手机上顶栏不显示那一排链接')
            ok(P.locator('.brand img').evaluate("e => e.complete && e.naturalWidth > 0"), '图标加载出来了')
            ok(round(P.locator('.bb.ai').first.bounding_box()['height']) < 80, '首屏手机里的聊天气泡没有被撑高', P.locator('.bb.ai').first.bounding_box())
            shot(P, 'landing-360-top.png')
            shot(P, 'landing-360-full.png', full=True)

            print('【2 从介绍页进网页版】')
            enters.first.click()
            P.wait_for_url('**/#/register', timeout=20000)
            ok(P.url.endswith('/#/register'), '点「进入网页版」到了注册页', P.url)
            ok(P.locator('.icp-foot a', has_text=ICP).count() == 1, '注册页最底下的备案号还在')
            rg = P.locator('.icp-foot a', has_text=GA)
            ok(rg.count() == 1 and rg.get_attribute('href') == GA_URL and rg.locator('img').evaluate("e => e.complete && e.naturalWidth > 0"), '注册页最底下也有公安联网备案号和图标')
            ok(no_overflow(P) == [], '注册页 360 宽没有横向溢出', no_overflow(P))
            shot(P, 'landing-register-360.png')
            dev = P.evaluate("localStorage.getItem('pw_device_id')")
            ok(bool(dev) and dev.startswith('web_'), '这时候才有了设备号')
            P.goto(SITE + '/welcome.html')
            P.goto(SITE + '/')
            P.wait_for_url('**/welcome.html', timeout=20000)
            ok(urlparse(P.url).path == '/welcome.html', '有设备号但没注册的浏览器，再打开首页还是介绍页', P.url)
            P.goto(SITE + '/#/enter')
            P.locator('button.btn').first.click()
            P.wait_for_url('**/#/register', timeout=20000)
            ok(P.url.endswith('/#/register'), '「重新进入」页点按钮：认不出设备时去注册页，不去介绍页', P.url)
            c1.close()

            print('【3 带着 #/xxx 进来的不动】')
            c2, P, seen = ctx_of(b, errors, '带路由的访客')
            P.goto(SITE + '/#/agreement/user')
            P.wait_for_timeout(2500)
            ok(P.url.endswith('/#/agreement/user'), '第一次来但打开的是 /#/agreement/user：留在这一页', P.url)
            ok(not any(s == '/welcome.html' for s in seen), '没有碰介绍页')
            c2.close()

            print('【4 电脑上（1280 宽）】')
            c3, P, seen = ctx_of(b, errors, '电脑访客', width=1280, height=800, mobile=False)
            P.goto(SITE + '/')
            P.wait_for_url('**/welcome.html', timeout=15000)
            ok(no_overflow(P) == [], '1280 宽没有横向溢出', no_overflow(P))
            links = P.locator('.bar nav a').all_inner_texts()
            ok(links == ['AI 红娘', '对比婚介所', '收费模式', '人人都是红娘', '领队入驻', '下载', '联系我们'], '顶栏七个链接（2026-12-12 多了「领队入驻」）', links)
            ok(round(P.locator('.bar nav').bounding_box()['height']) < 30, '顶栏那一排没有折行')
            P.locator('.bar nav a', has_text='收费模式').click()
            P.wait_for_timeout(900)
            top = P.locator('#price h2').bounding_box()['y']
            ok(60 <= top <= 260, '点「收费模式」滚到那一段，标题没被顶栏挡住', top)
            ok(P.url.endswith('/welcome.html#price'), '还在介绍页上', P.url)

            # 领队入驻那一块（2026-12-12）：发给领队的链接是 /welcome.html#leader
            P.goto(SITE + '/welcome.html#leader')
            P.wait_for_timeout(900)
            top = P.locator('#leader h2').bounding_box()['y']
            ok(60 <= top <= 300, '打开 /welcome.html#leader 直接到「领队入驻」那一段，标题没被顶栏挡住', top)
            lt = P.inner_text('#leader')
            for s in ('你带来的人，一直是你的', '平台给你带新客人', '平台不经手、不代收，现在也不抽成', '入驻一共四步', '不承诺保证脱单', 'mathlove2'):
                ok(s in lt, '领队入驻里有「%s」' % s)
            ok('这部分还在开发，现在还没有开始发放' in lt and '以上线时 App 内公布的为准' in lt, '推荐奖励写明了还在开发、还没有开始发放')
            ok(not any(w in lt for w in ('躺赚', '下线', '保证脱单成功', '稳赚', '日入')), '没有「躺赚、下线」这类词')
            v = P.locator('#leader video')
            ok(v.count() == 1 and v.get_attribute('preload') == 'none' and v.get_attribute('controls') is not None and v.get_attribute('playsinline') is not None, '有一段视频：不自动下载（点了才加载）、有播放控件、在页面里播')
            ok(not any(s.endswith('.mp4') for s in seen), '不点播放不会去下视频文件', [s for s in seen if s.endswith('.mp4')])
            poster = P.evaluate("async () => { const r = await fetch(document.querySelector('#leader video').poster, { method: 'HEAD' }); return [r.status, r.headers.get('content-type')]; }")
            ok(poster[0] == 200 and 'image/' in (poster[1] or ''), '视频的封面图在', poster)
            mp4 = P.evaluate("async () => { const r = await fetch(document.querySelector('#leader source').src, { headers: { Range: 'bytes=0-1023' } }); const b = await r.arrayBuffer(); return [r.status, r.headers.get('content-type'), b.byteLength, r.headers.get('content-range')]; }")
            ok(mp4[0] in (200, 206) and 'video/mp4' in (mp4[1] or ''), '视频文件取得到，类型是 video/mp4（%s）' % (mp4[3] or '整个文件 %d 字节' % mp4[2]), mp4)
            P.locator('#leader').scroll_into_view_if_needed()
            shot(P, 'landing-pc-leader.png')
            ok(P.locator('.cmp .r').count() == 7 and P.locator('.cmp .hd').is_visible(), '对比表有表头 + 六行')
            P.evaluate('window.scrollTo(0, 0)')
            P.wait_for_timeout(300)
            shot(P, 'landing-pc-top.png')
            shot(P, 'landing-pc-full.png', full=True)
            for path, title in (('/terms.html?lang=zh', '用户协议'), ('/privacy.html?lang=zh', '隐私政策')):
                r = P.goto(SITE + path)
                h1 = P.locator('h1').inner_text()
                ok(r.status == 200 and title in h1 and 'User' not in h1 and 'Privacy' not in h1, '%s 打得开，显示的是中文（浏览器标签上的标题还是英文，那是协议页原来就这样）' % path, h1)
            P.goto(SITE + '/support.html?lang=zh')
            sb = P.inner_text('body')
            ok(all(s in sb for s in ('2802469196@qq.com', '189 8209 1175', 'mathlove2', '成都一玩科技有限公司', ICP, GA)) and 'Telegram' not in sb, '技术支持页：邮箱、电话、微信、公司名、两个备案号都在，没有 Telegram', sb[:200])
            shot(P, 'landing-support-zh.png')
            P.goto(SITE + '/support.html?lang=en')
            sb = P.inner_text('body')
            ok('Email' in sb and '2802469196@qq.com' in sb and 'Telegram' not in sb and '邮箱' not in sb, '技术支持页英文版也换了', sb[:200])
            c3.close()

            print('【5 App 里（有原生桥）不去介绍页】')
            c4, P, seen = ctx_of(b, errors, 'App 内', init='window.PeiwanNative = { postMessage() {} };')
            P.goto(SITE + '/')
            P.wait_for_url('**/#/register', timeout=20000)
            ok(P.url.endswith('/#/register') and not any(s == '/welcome.html' for s in seen), '有原生桥时打开首页：去注册页，没有碰介绍页', P.url)
            c4.close()

            print('【6 已经登录过的设备（女测试号）】')
            dev_f = os.path.join(HERE, 'dev_f.json')
            if os.path.isfile(dev_f):
                d = json.load(open(dev_f, encoding='utf-8'))
                did = d.get('deviceId') or d.get('device_id') or next(v for v in d.values() if isinstance(v, str) and v.startswith('web_'))
                c5, P, seen = ctx_of(b, errors, '女测试号', init="localStorage.setItem('pw_device_id', %s)" % json.dumps(did))
                P.goto(SITE + '/')
                P.wait_for_url('**/#/plaza', timeout=20000)
                ok(P.url.endswith('/#/plaza') and not any(s == '/welcome.html' for s in seen), '打开首页直接进广场，没有经过介绍页', P.url)
                if not LIVE:
                    js = [s for s in P.evaluate("[...document.scripts].map(s => s.src)") if '/assets/' in s]
                    local = [f for f in os.listdir(os.path.join(DIST, 'assets')) if f.endswith('.js')]
                    ok(js and os.path.basename(urlparse(js[0]).path) in local, '页面跑的是本机刚构建的那一份', (js, local))
                P.goto(SITE + '/welcome.html')
                P.locator('a', has_text='进入网页版').first.click()
                P.wait_for_url('**/#/plaza', timeout=20000)
                ok(P.url.endswith('/#/plaza'), '自己打开介绍页再点「进入网页版」：进广场', P.url)
                shot(P, 'landing-plaza-360.png')
                c5.close()
            else:
                print('  （没有 deploy/dev_f.json，这一段跳过）')
        finally:
            b.close()
    ok(not errors, '全程没有脚本报错', errors)
    print('\n%s' % ('全部通过' if fails == 0 else '有 %d 项没过' % fails))
    sys.exit(1 if fails else 0)


if __name__ == '__main__':
    main()
