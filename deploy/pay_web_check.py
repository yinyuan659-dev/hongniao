# -*- coding: utf-8 -*-
"""
充值相关的网页在本机看一遍（2026-12-09，第 1 步「支付底座 + 充值牵豆」）：
充值页在四种地方打开各是什么样（普通浏览器 / 微信里 / 安卓 App / iPhone App）、换到浏览器里付款的那一页、付完跳回来的结果页。

  python deploy/pay_web_check.py

页面文件用本机刚构建的 web/dist（先 cd web; npm run build），**接口全部是这个脚本里编的假数据，不连服务器、不调支付宝**：
所以它只能说明「页面在各种情况下显示得对、点了以后发出去的请求对」，不能说明真的能付款（那要部署以后在服务器上测）。
不用 HN_PW。截图存到 design/live/pay-*.png。
"""
import io, json, os, sys
from urllib.parse import urlparse, parse_qs
from playwright.sync_api import sync_playwright

# 「逐个像素比」之前等页面画稳的时间（毫秒）。查问题时可以设 $env:HN_SETTLE_MS='0' 看不等会怎样
SETTLE_MS = int(os.environ.get('HN_SETTLE_MS', '400'))

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DIST = os.path.join(ROOT, 'web', 'dist')
SHOTS = os.path.join(ROOT, 'design', 'live')
SITE = 'https://gphnai.com'
ORDER = 'P261209190000ABCDEFGH2345'
TICKET = 'ab' * 24
fails = 0

UA_PHONE = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36'
UA_WECHAT = UA_PHONE + ' MicroMessenger/8.0.50.2701(0x28003253) NetType/WIFI Language/zh_CN'
LOGIN = "localStorage.setItem('pw_token', 'fake-token-for-local-check'); sessionStorage.setItem('hn_embed', '1');"
IOS_APP = LOGIN + "window.__hnBridge = true; window.webkit = { messageHandlers: { peiwan: { postMessage(m) { (window.__posted = window.__posted || []).push(m); } } } };"
# 新版 iPhone App：声明自己会内购（约定见 ios/对接约定-内购与推送.md）。原生回给网页的事件由脚本冒充原生来发
IOS_APP_IAP = IOS_APP + "window.__hnIap = 1;"
IAP_IDS = ['com.wh.hongniang.beans.%d' % y for y in (1, 5, 10, 30, 50, 100)]
ANDROID_NEW = LOGIN + "window.__opened = []; window.PeiwanNative = { hn() {}, openBrowser(u) { window.__opened.push(u); } };"
ANDROID_OLD = LOGIN + "window.PeiwanNative = { hn() {} };"


def ok(cond, label, detail=''):
    global fails
    if not cond:
        fails += 1
    print(('  ✓ ' if cond else '  ✗ ') + label + (('  ← ' + str(detail)[:300]) if (detail != '' and not cond) else ''))
    return cond


class Fake:
    """假的服务器：按路径回编好的数据，并记下页面发来的每一个会改东西的请求"""

    # 页面想发往 gphnai.com 以外的请求（一律掐掉，记下来）。所有场景共用一份
    outside = []

    def __init__(self, can_topup=True, balance='3.20', results=None, ticket_ok=True):
        self.can_topup = can_topup
        self.balance = balance
        self.results = list(results or [])
        self.ticket_ok = ticket_ok
        self.posts = []
        # 下单以后给页面的付款地址；None = 假的支付宝收银台
        self.pay_url = None
        # 服务器上内购的开关；页面来取了几次内购的配置
        self.iap_on = False
        self.iap_gets = 0

    def wallet(self):
        return {'balance': self.balance, 'balanceMicro': int(round(float(self.balance) * 1000000)), 'payMode': 'platform', 'key': None, 'autoFallback': False,
                'feePercent': 10, 'canTopup': self.can_topup, 'topupAmounts': [1, 5, 10, 30, 50, 100], 'videoPerMin': '0.02', 'model': 'deepseek-flash'}

    def order(self, status, beans='5', amount='5.00'):
        return {'orderNo': ORDER, 'biz': 'topup', 'status': status, 'amount': amount, 'beans': beans, 'refunded': '0.00', 'expireAt': '2026-12-09T11:15:00.000Z', 'paidAt': None}

    def handle(self, route):
        req = route.request
        u = urlparse(req.url)
        if u.hostname != 'gphnai.com':
            Fake.outside.append(req.url[:80])
            return route.abort()
        path = u.path
        if path == '/__alipay':
            return route.fulfill(status=200, content_type='text/html; charset=utf-8', body='<html><body>假的支付宝收银台</body></html>')
        if not path.startswith('/api/'):
            f = os.path.join(DIST, 'index.html' if path in ('/', '/index.html') else path.lstrip('/').replace('/', os.sep))
            if os.path.isfile(f):
                return route.fulfill(path=f)
            return route.fulfill(status=404, body='not found')
        api = path[len('/api'):]
        body = None
        if req.method != 'GET':
            try:
                body = json.loads(req.post_data or 'null')
            except Exception:
                body = req.post_data
            self.posts.append((req.method, api, body))

        def send(data, code=0, msg='ok', reason=None):
            j = {'code': code, 'msg': msg, 'data': data}
            if reason:
                j['reason'] = reason
            return route.fulfill(status=200, content_type='application/json; charset=utf-8', body=json.dumps(j, ensure_ascii=False))

        start = {'orderNo': ORDER, 'url': self.pay_url or (SITE + '/__alipay?no=' + ORDER), 'amount': '1.00', 'expireAt': '2026-12-09T11:15:00.000Z'}
        if api == '/ai-wallet':
            return send(self.wallet())
        if api == '/pay/iap/config':
            self.iap_gets += 1
            return send({'on': self.iap_on, 'bundleId': 'com.wh.hongniang', 'accountToken': 'b2360db8-41f3-417a-a4c2-9eeb91c3c5f4', 'sandbox': False,
                         'products': [{'id': i, 'yuan': int(i.rsplit('.', 1)[1]), 'beans': i.rsplit('.', 1)[1]} for i in IAP_IDS]})
        if api == '/user/me':
            return send({'id': '1001', 'shortId': '997353', 'nickname': '测试号', 'avatar': '', 'gender': 2, 'age': 28, 'cityCode': '', 'cityName': '成都', 'signature': '', 'isGuide': False})
        if api == '/pay/topup' or api == '/pay/ticket/topup':
            if api == '/pay/ticket/topup' and not self.ticket_ok:
                return send(None, 400, '这个充值链接过期了，请回到 App 里重新点一次「充值」', 'ticket_expired')
            return send(start)
        if api == '/pay/ticket' and req.method == 'POST':
            return send({'ticket': TICKET, 'url': SITE + '/#/pay/go?t=' + TICKET, 'expiresIn': 600})
        if api == '/pay/ticket':
            if not self.ticket_ok or parse_qs(u.query).get('t', [''])[0] != TICKET:
                return send(None, 400, '这个充值链接过期了，请回到 App 里重新点一次「充值」', 'ticket_expired')
            return send({'nickname': '一个很长很长很长很长很长很长的昵称测试号', 'shortId': '997353', 'amounts': [1, 5, 10, 30, 50, 100], 'canTopup': self.can_topup})
        if api == '/pay/result':
            no = parse_qs(u.query).get('no', [''])[0]
            if no != ORDER:
                return send(None, 404, '没有这笔订单')
            st = self.results.pop(0) if len(self.results) > 1 else (self.results[0] if self.results else 'pending')
            return send(self.order(st))
        return send(None)


def launch(p):
    args = ['--no-proxy-server', '--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable']
    for ch in ('msedge', 'chrome'):
        try:
            return p.chromium.launch(channel=ch, headless=True, args=args), ch
        except Exception:
            continue
    raise SystemExit('没找到 Edge 也没找到 Chrome')


def open_ctx(browser, errors, who, fake, init=None, ua=UA_PHONE, width=360, height=760, mobile=True):
    ctx = browser.new_context(viewport={'width': width, 'height': height}, device_scale_factor=2 if mobile else 1, is_mobile=mobile, has_touch=False, locale='zh-CN', user_agent=ua)
    if init:
        ctx.add_init_script(init)
    ctx.route('**/*', fake.handle)
    page = ctx.new_page()
    page.on('pageerror', lambda e: errors.append('%s: %s' % (who, str(e)[:200])))
    return ctx, page


def no_overflow(page):
    return page.evaluate("""() => { const w = document.documentElement.clientWidth;
      return [...document.querySelectorAll('body *')].filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.right > w + 0.5 || r.left < -0.5); }).map(e => e.className || e.tagName).slice(0, 5); }""")


def shot(page, name):
    os.makedirs(SHOTS, exist_ok=True)
    page.screenshot(path=os.path.join(SHOTS, name))


def topup(page):
    page.goto(SITE + '/#/ai-fee/topup')
    page.wait_for_selector('.hn-tiles .hn-tile')
    page.wait_for_function("document.querySelector('.hn-num') && document.querySelector('.hn-num').innerText.trim() !== '--'")
    return page.inner_text('body')


def main():
    if not os.path.isfile(os.path.join(DIST, 'index.html')):
        raise SystemExit('先 cd web; npm run build')
    print('本机 web/dist，接口全部是假数据（不连服务器、不调支付宝）')
    errors = []
    with sync_playwright() as p:
        b, ch = launch(p)
        print('浏览器：%s' % ch)
        try:
            print('【1 充值没打开时（现在线上就是这样），手机浏览器】')
            f = Fake(can_topup=False)
            c, P = open_ctx(b, errors, '没开', f, init=LOGIN)
            body = topup(P)
            btn = P.locator('button.hn-btn')
            ok('收款还在开通' in body and btn.inner_text() == '支付 ¥1.00' and btn.is_disabled(), '有「收款还在开通」的提示，按钮是灰的「支付 ¥1.00」', body[:120])
            ok('支付宝' not in body and '浏览器' not in body and '不退款' not in body, '页面上没有「支付宝」「浏览器」「不退款」这些字（充不了的时候不说退不退）')
            P.wait_for_timeout(SETTLE_MS)
            before = P.screenshot()
            c.close()

            print('【2 iPhone 的 App 里：服务器说能充了，这一页也必须和没开时一模一样】')
            f = Fake(can_topup=True)
            c, P = open_ctx(b, errors, 'iOS App', f, init=IOS_APP)
            body = topup(P)
            btn = P.locator('button.hn-btn')
            ok('收款还在开通' in body and btn.inner_text() == '支付 ¥1.00' and btn.is_disabled(), '还是「收款还在开通」，按钮还是灰的「支付 ¥1.00」', body[:120])
            ok('支付宝' not in body and '浏览器' not in body and '不退款' not in body, '页面上没有「支付宝」「浏览器」「不退款」这些字')
            P.wait_for_timeout(SETTLE_MS)
            after = P.screenshot()
            # 两张截图要一样。**容许渲染噪点**：这一页的底色是渐变，浏览器每次画出来会有极小的差别——整页散着、每个颜色通道最多差 1～2（满分 255）。
            # 2026-12-09 量过三次都是这样（两张图肉眼完全一样）；加等待只是少碰到，没有根治。真有一个字、一个按钮不一样，那一块会差几十上百。
            # 所以：每个通道最多差 NOISE 以内算一样；超过就不过，并把两张图留下、说出差在哪。
            NOISE = 3
            where, same = '', after == before
            if not same:
                from PIL import Image, ImageChops
                a, z = Image.open(io.BytesIO(before)).convert('RGB'), Image.open(io.BytesIO(after)).convert('RGB')
                if a.size != z.size:
                    where = '大小不同 %s / %s' % (a.size, z.size)
                else:
                    d = ImageChops.difference(a, z)
                    worst = max(hi for _, hi in d.getextrema())
                    same = worst <= NOISE
                    where = '差异范围（左,上,右,下，2 倍像素）%s，每个颜色通道最多差 %d / 255' % (d.getbbox(), worst)
                    if same:
                        print('    （两张图只有渲染噪点：%s）' % where)
                if not same:
                    os.makedirs(SHOTS, exist_ok=True)
                    open(os.path.join(SHOTS, '_diff-1-off.png'), 'wb').write(before)
                    open(os.path.join(SHOTS, '_diff-2-ios.png'), 'wb').write(after)
            ok(same, '截图和第 1 种一样（逐个像素比，只容许每个通道差 %d 以内的渲染噪点）' % NOISE, where)
            btn.click(force=True)
            P.locator('.hn-tile', has_text='30').click()
            P.wait_for_timeout(600)
            ok(f.posts == [] and '支付宝' not in P.inner_text('body'), '点按钮、换档位：没有发出任何请求，也没有冒出付款的东西', f.posts)
            ok(f.iap_gets == 0 and (P.evaluate('window.__posted || []') == []), '老版本 App（没声明会内购）：不去取内购的配置，也不给原生发任何消息', [f.iap_gets, P.evaluate('window.__posted || []')])
            shot(P, 'pay-1-ios-app.png')
            c.close()

            def same_as_before(P, label):
                """这一页的截图和第 1 种（充值没开）是不是一样（容许渲染噪点）"""
                P.wait_for_timeout(SETTLE_MS)
                now = P.screenshot()
                same, where = now == before, ''
                if not same:
                    from PIL import Image, ImageChops
                    a, z = Image.open(io.BytesIO(before)).convert('RGB'), Image.open(io.BytesIO(now)).convert('RGB')
                    if a.size != z.size:
                        where = '大小不同 %s / %s' % (a.size, z.size)
                    else:
                        d = ImageChops.difference(a, z)
                        worst = max(hi for _, hi in d.getextrema())
                        same = worst <= NOISE
                        where = '差异范围 %s，每个颜色通道最多差 %d / 255' % (d.getbbox(), worst)
                return ok(same, label, where)

            native = lambda P: [m for m in P.evaluate('window.__posted || []') if isinstance(m, dict) and m.get('type') == 'iap']
            emit = lambda P, e: P.evaluate('e => window.__hnIapEvent && window.__hnIapEvent(e)', e)

            print('【2b iPhone 新版 App（声明自己会内购），服务器上内购的开关关着】')
            f = Fake(can_topup=True)
            c, P = open_ctx(b, errors, 'iOS 内购·没开', f, init=IOS_APP_IAP)
            body = topup(P)
            P.wait_for_timeout(800)
            body = P.inner_text('body')
            btn = P.locator('button.hn-btn')
            ok(f.iap_gets == 1 and native(P) == [], '取了一次内购的配置（服务器说没开）；没有去问原生要商品', [f.iap_gets, native(P)])
            ok('收款还在开通' in body and btn.inner_text() == '支付 ¥1.00' and btn.is_disabled() and 'App Store' not in body and '不退款' not in body, '这一页还是老样子：「收款还在开通」、灰的「支付 ¥1.00」，没有「App Store」', body[:120])
            same_as_before(P, '截图和第 1 种一样')
            c.close()

            print('【2c iPhone 新版 App，服务器开着，但苹果那边一个商品都没问到（商品还没建好 / 还没过审）】')
            f = Fake(can_topup=True)
            f.iap_on = True
            c, P = open_ctx(b, errors, 'iOS 内购·没商品', f, init=IOS_APP_IAP)
            topup(P)
            P.wait_for_function("(window.__posted || []).some(m => m && m.type === 'iap')", timeout=8000)
            ok(native(P) == [{'type': 'iap', 'action': 'products', 'ids': IAP_IDS}], '问了原生一次：这六个商品在苹果那边的标价', native(P))
            body = P.inner_text('body')
            ok('收款还在开通' in body and 'App Store' not in body, '原生还没回话时：这一页是老样子')
            emit(P, {'kind': 'products', 'products': []})
            P.wait_for_timeout(500)
            body = P.inner_text('body')
            ok('收款还在开通' in body and 'App Store' not in body and P.locator('button.hn-btn').is_disabled(), '原生说一个都没问到：还是老样子，按钮还是灰的')
            same_as_before(P, '截图和第 1 种一样')
            c.close()

            print('【2d iPhone 新版 App，服务器开着，苹果那边问到了五样（100 元那一档没有）】')
            f = Fake(can_topup=True)
            f.iap_on = True
            c, P = open_ctx(b, errors, 'iOS 内购', f, init=IOS_APP_IAP)
            topup(P)
            P.wait_for_function("(window.__posted || []).some(m => m && m.type === 'iap')", timeout=8000)
            # 故意乱序、带一个服务器不认的商品、一个没有价格的：页面只出「服务器认、苹果也有、有价格」的，顺序按服务器的
            emit(P, {'kind': 'products', 'products': [
                {'id': 'com.wh.hongniang.beans.30', 'displayPrice': '¥30.00'}, {'id': 'com.wh.hongniang.beans.1', 'displayPrice': '¥1.00'},
                {'id': 'com.wh.hongniang.vip.month', 'displayPrice': '¥68.00'}, {'id': 'com.wh.hongniang.beans.100', 'displayPrice': ''},
                {'id': 'com.wh.hongniang.beans.50', 'displayPrice': '¥50.00'}, {'id': 'com.wh.hongniang.beans.5', 'displayPrice': '¥5.00'},
                {'id': 'com.wh.hongniang.beans.10', 'displayPrice': '¥10.00'}]})
            P.wait_for_selector('[data-iap=buy]', timeout=8000)
            body = P.inner_text('body')
            btn = P.locator('button.hn-btn')
            tiles = [t.replace('\n', ' ') for t in P.locator('.hn-tile').all_inner_texts()]
            ok(tiles == ['1 ¥1.00', '5 ¥5.00', '10 ¥10.00', '30 ¥30.00', '50 ¥50.00'], '出了五档，从小到大，价格是苹果给的；没问到的 100、服务器不认的那个都没有', tiles)
            ok(btn.inner_text() == '充值 ¥1.00' and btn.is_enabled() and P.inner_text('[data-iap=note]') == '通过 App Store 购买', '按钮是「充值 ¥1.00」、能点，下面一行「通过 App Store 购买」', btn.inner_text())
            ok('收款还在开通' not in body and '支付宝' not in body and '浏览器' not in body and '苹果支付' not in body and 'Apple Pay' not in body, '没有「收款还在开通」，也没有「支付宝」「浏览器」「苹果支付」「Apple Pay」这些字')
            ok('充值后不退款，请按需充值' in P.inner_text('[data-info=topup-note]') and '不能提现、不能转给别人，不会过期' in body, '最底下有「充值后不退款，请按需充值」和「不能提现…」')
            ok(no_overflow(P) == [], '360 宽没有横向溢出', no_overflow(P))
            P.locator('.hn-tile', has_text='30').click()
            ok(btn.inner_text() == '充值 ¥30.00', '选 30：按钮变成「充值 ¥30.00」', btn.inner_text())
            shot(P, 'pay-11-ios-iap.png')
            btn.click()
            P.wait_for_function("document.querySelector('button.hn-btn').innerText.includes('请稍等')", timeout=8000)
            buys = [m for m in native(P) if m.get('action') == 'buy']
            ok(buys == [{'type': 'iap', 'action': 'buy', 'productId': 'com.wh.hongniang.beans.30'}] and btn.is_disabled(), '点了：只告诉原生「买 30 的那个」，按钮变灰「请稍等…」', buys)
            ok(f.posts == [], '网页自己不向服务器发任何会改东西的请求（凭证由原生交）', f.posts)
            # 买的过程中系统的付款面板盖在上面，页面会收到「又显示出来了」的事件：按钮不能因此恢复（不然能点第二次）
            P.evaluate("window.dispatchEvent(new Event('pageshow'))")
            P.wait_for_timeout(400)
            ok(btn.is_disabled() and len([m for m in native(P) if m.get('action') == 'buy']) == 1, '等结果的时候页面收到「又显示出来了」：按钮还是灰的，没有发第二次购买')
            f.balance = '33.20'
            emit(P, {'kind': 'buy', 'productId': 'com.wh.hongniang.beans.30', 'state': 'credited', 'beans': '30', 'balance': '33.20'})
            P.wait_for_selector('text=到账 30 牵豆，现在有 33.20 牵豆', timeout=8000)
            P.wait_for_function("!document.querySelector('button.hn-btn').disabled", timeout=8000)
            ok(P.locator('.hn-num', has_text='33.20').count() >= 1 and btn.inner_text() == '充值 ¥30.00', '原生报「到账了」：提示到账 30 牵豆，余额刷新成 33.20，按钮恢复')
            shot(P, 'pay-12-ios-iap-done.png')

            btn.click()
            P.wait_for_function("document.querySelector('button.hn-btn').disabled", timeout=8000)
            emit(P, {'kind': 'buy', 'productId': 'com.wh.hongniang.beans.30', 'state': 'cancelled'})
            P.wait_for_function("!document.querySelector('button.hn-btn').disabled", timeout=8000)
            ok(True, '用户在苹果的付款面板上点了取消：按钮恢复，不弹提示')
            btn.click()
            P.wait_for_function("document.querySelector('button.hn-btn').disabled", timeout=8000)
            emit(P, {'kind': 'buy', 'productId': 'com.wh.hongniang.beans.30', 'state': 'rejected', 'message': '这是测试环境里的购买，不能入账'})
            P.wait_for_selector('text=这是测试环境里的购买，不能入账', timeout=8000)
            ok(btn.is_enabled(), '服务器不给入账：把原因说出来，按钮恢复')
            btn.click()
            P.wait_for_function("document.querySelector('button.hn-btn').disabled", timeout=8000)
            emit(P, {'kind': 'buy', 'productId': 'com.wh.hongniang.beans.30', 'state': 'pending'})
            P.wait_for_selector('text=还在等批准', timeout=8000)
            ok(btn.is_enabled(), '要等批准的（比如家长批准）：告诉他批准以后自动到账')
            f.balance = '63.20'
            emit(P, {'kind': 'credited', 'beans': '30', 'balance': '63.20'})
            P.wait_for_selector('text=牵豆到账了，现在有 63.20 牵豆', timeout=8000)
            ok(P.locator('.hn-num', has_text='63.20').count() >= 1, '不是这一页发起的入账（上次没交付完的、后来批准了的）：原生说一声，页面提示并刷新余额')
            ok(f.posts == [] and f.iap_gets == 1, '从头到尾网页只取了一次内购的配置，没有发别的', [f.posts, f.iap_gets])
            c.close()

            print('【3 手机浏览器，能充】')
            f = Fake(can_topup=True)
            c, P = open_ctx(b, errors, '手机浏览器', f, init=LOGIN)
            body = topup(P)
            btn = P.locator('button.hn-btn')
            ok('收款还在开通' not in body and '付款方式' in body and btn.inner_text() == '支付宝支付 ¥1.00' and btn.is_enabled(), '没有提示条了，有「付款方式 支付宝」，按钮是「支付宝支付 ¥1.00」', body[:160])
            ok('牵豆只能在一线牵里使用，不能提现、不能转给别人，不会过期' in body, '最底下那句「不能提现…」还在')
            ok('充值后不退款，请按需充值' in P.inner_text('[data-info=topup-note]'), '能充的时候，最底下多一句「充值后不退款，请按需充值」（2026-12-09 用户让写的）')
            ok(no_overflow(P) == [], '360 宽没有横向溢出', no_overflow(P))
            P.locator('.hn-tile', has_text='30').click()
            ok(btn.inner_text() == '支付宝支付 ¥30.00', '选 30：按钮变成「支付宝支付 ¥30.00」', btn.inner_text())
            shot(P, 'pay-2-browser.png')
            btn.click()
            P.wait_for_url('**/__alipay?**', timeout=10000)
            ok(f.posts == [('POST', '/pay/topup', {'yuan': 30, 'client': 'web'})], '点了以后只发了一个请求：下单，30 元', f.posts)
            ok('/__alipay?no=' + ORDER in P.url, '整页跳到了服务器给的付款地址', P.url)
            last = json.loads(P.evaluate("localStorage.getItem('hn_pay_last')") or 'null')
            ok(bool(last) and last.get('no') == ORDER and last.get('via') == 'web', '跳走之前在这个浏览器里记下了订单号', last)

            print('【3b 点了支付、从支付宝按返回键回到充值页（浏览器把页面原样恢复）】')
            # 2026-12-09 用户真付第一笔时碰到的：回来以后按钮一直是灰的「请稍等…」。
            # 这里让假服务器给一个不会真的跳走的付款地址，页面就停在「请稍等…」上，和浏览器原样恢复回来时是同一个样子；再发一个「页面又显示出来了」的事件
            f2 = Fake(can_topup=True)
            f2.pay_url = 'javascript:void(0)'
            c2, P2 = open_ctx(b, errors, '返回', f2, init=LOGIN)
            topup(P2)
            P2.locator('.hn-tile', has_text='5').first.click()
            btn2 = P2.locator('button.hn-btn')
            btn2.click()
            P2.wait_for_function("document.querySelector('button.hn-btn').innerText.includes('请稍等')", timeout=8000)
            ok(btn2.is_disabled(), '点了支付以后按钮是灰的「请稍等…」')
            f2.balance = '8.20'
            P2.evaluate("window.dispatchEvent(new Event('pageshow'))")
            P2.wait_for_function("!document.querySelector('button.hn-btn').disabled", timeout=8000)
            ok(btn2.inner_text() == '支付宝支付 ¥5.00' and btn2.is_enabled(), '回到这一页：按钮恢复成「支付宝支付 ¥5.00」，能点', btn2.inner_text())
            P2.wait_for_selector('text=到账了，现在有 8.20 牵豆', timeout=12000)
            ok(P2.locator('.hn-num', has_text='8.20').count() >= 1, '余额自己刷新成 8.20，提示「到账了」')
            c2.close()

            print('【4 付完从支付宝跳回来】')
            f.results = ['pending', 'pending', 'paid']
            P.goto(SITE + '/pay-return.html?charset=utf-8&out_trade_no=' + ORDER + '&method=alipay.trade.wap.pay.return&total_amount=5.00&sign=xxxx&trade_no=2026120922001')
            P.wait_for_url('**/#/pay/result?no=' + ORDER, timeout=10000)
            ok(P.url.endswith('/#/pay/result?no=' + ORDER), '落到结果页，网址上只留订单号（支付宝带的金额、签名都不要）', P.url)
            P.wait_for_selector('text=正在确认付款结果', timeout=5000)
            ok(True, '先显示「正在确认付款结果…」')
            P.wait_for_selector('text=充值成功', timeout=12000)
            body = P.inner_text('body')
            ok('到账 5 牵豆（付款 ¥5.00）' in body and ORDER in body, '服务器说付了以后：充值成功，到账 5 牵豆', body[:160])
            ok(P.locator('button', has_text='看看我的牵豆').count() == 1 and P.locator('button', has_text='再查一次').count() == 0, '有「看看我的牵豆」，没有「再查一次」')
            ok(no_overflow(P) == [], '360 宽没有横向溢出', no_overflow(P))
            shot(P, 'pay-3-result-paid.png')
            P.locator('button', has_text='看看我的牵豆').click()
            P.wait_for_url('**/#/ai-fee', timeout=8000)
            ok(P.url.endswith('/#/ai-fee'), '点了去「我的牵豆」', P.url)

            f.results = ['closed']
            P.goto(SITE + '/pay-return.html')
            P.wait_for_selector('text=订单已关闭', timeout=10000)
            ok(P.url.endswith('/#/pay/result'), '中途点返回回来的（网址上没有订单号）：用的是跳走前记下的那一单', P.url)
            body = P.inner_text('body')
            ok('超过 15 分钟没有付款' in body and P.locator('button', has_text='再查一次').count() == 1 and P.locator('a', has_text='联系客服').get_attribute('href') == '/support.html?lang=zh', '订单已关闭：有说明、「再查一次」、「联系客服」', body[:200])
            shot(P, 'pay-4-result-closed.png')
            f.results = ['paid']
            P.locator('button', has_text='再查一次').click()
            P.wait_for_selector('text=充值成功', timeout=8000)
            ok(True, '点「再查一次」，服务器说付了 → 充值成功（关了以后才到账的那种）')
            P.goto(SITE + '/#/pay/result?no=P261209190000ZZZZZZZZZZZZ')
            P.wait_for_selector('text=查不到这笔订单', timeout=8000)
            ok('没有这笔订单' in P.inner_text('body'), '乱填一个订单号：查不到这笔订单')
            c.close()

            print('【5 电脑浏览器（1280 宽），能充】')
            f = Fake(can_topup=True)
            c, P = open_ctx(b, errors, '电脑', f, init=LOGIN, ua='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', width=1280, height=800, mobile=False)
            body = topup(P)
            ok(P.locator('button.hn-btn').inner_text() == '支付宝支付 ¥1.00' and no_overflow(P) == [], '按钮是「支付宝支付 ¥1.00」，没有横向溢出', no_overflow(P))
            shot(P, 'pay-5-pc.png')
            c.close()

            print('【6 安卓 App（新版本，有「用系统浏览器打开」这个动作）】')
            f = Fake(can_topup=True)
            c, P = open_ctx(b, errors, '安卓 App 新', f, init=ANDROID_NEW)
            body = topup(P)
            btn = P.locator('button.hn-btn')
            ok(btn.inner_text() == '去浏览器充值 ¥1.00' and '会打开手机浏览器，用支付宝付款' in body and '付款方式' not in body, '按钮是「去浏览器充值 ¥1.00」，下面有一句说明', body[-200:])
            P.locator('.hn-tile', has_text='10').first.click()
            btn.click()
            P.wait_for_function('window.__opened.length > 0', timeout=8000)
            opened = P.evaluate('window.__opened')
            ok(f.posts == [('POST', '/pay/ticket', None)] or f.posts == [('POST', '/pay/ticket', {})], '只发了一个请求：要一张充值凭条', f.posts)
            ok(opened == [SITE + '/#/pay/go?t=' + TICKET + '&y=10'], '让 App 用系统浏览器打开的是带凭条的充值页（选的 10 元也带上了）', opened)
            ok('token' not in opened[0], '交给浏览器的网址里没有登录身份')
            ok(P.url.endswith('/#/ai-fee/topup') and P.locator('.dialog').count() == 0, 'App 里的这一页留在原地，没有弹框')
            f.balance = '13.20'
            P.wait_for_selector('text=到账了，现在有 13.20 牵豆', timeout=12000)
            ok(P.locator('.hn-num', has_text='13.20').count() >= 1, '回来以后自己刷新：余额变成 13.20，提示「到账了」')
            shot(P, 'pay-6-android.png')
            c.close()

            print('【7 安卓 App（老版本，没有那个动作）】')
            f = Fake(can_topup=True)
            c, P = open_ctx(b, errors, '安卓 App 老', f, init=ANDROID_OLD)
            topup(P)
            P.locator('button.hn-btn').click()
            P.wait_for_selector('.dialog', timeout=8000)
            d = P.inner_text('.dialog')
            ok('到手机浏览器里付款' in d and '复制链接' in d and '10 分钟内有效' in d, '弹框：到手机浏览器里付款 + 复制链接', d[:120])
            ok(no_overflow(P) == [], '360 宽没有横向溢出', no_overflow(P))
            shot(P, 'pay-7-android-old.png')
            c.close()

            print('【8 微信里】')
            f = Fake(can_topup=True)
            c, P = open_ctx(b, errors, '微信', f, init=LOGIN, ua=UA_WECHAT)
            body = topup(P)
            btn = P.locator('button.hn-btn')
            ok(btn.inner_text() == '去浏览器充值 ¥1.00' and '微信里打不开支付宝' in body, '按钮是「去浏览器充值 ¥1.00」，下面说明微信里打不开支付宝', body[-200:])
            P.locator('.hn-tile', has_text='50').click()
            btn.click()
            P.wait_for_url('**/#/pay/go?t=' + TICKET + '&y=50', timeout=8000)
            P.wait_for_selector('text=请换到手机浏览器里付款', timeout=8000)
            body = P.inner_text('body')
            ok('点右上角的「···」，选「在浏览器打开」' in body and 'ID 997353' in body and P.locator('button', has_text='复制链接').count() == 1, '到了「换到浏览器里付款」那一页：教他点右上角「···」，有「复制链接」，写着充给谁', body[:200])
            ok(P.locator('button', has_text='支付宝支付').count() == 0 and P.locator('.hn-tile').count() == 0, '这一页在微信里不出付款按钮')
            ok(no_overflow(P) == [], '360 宽没有横向溢出（昵称很长）', no_overflow(P))
            shot(P, 'pay-8-wechat-go.png')
            c.close()

            print('【9 在手机浏览器里打开带凭条的充值页（没登录）】')
            f = Fake(can_topup=True)
            c, P = open_ctx(b, errors, '凭条页', f)
            P.goto(SITE + '/#/pay/go?t=' + TICKET + '&y=50')
            P.wait_for_selector('.hn-tile.on', timeout=8000)
            body = P.inner_text('body')
            ok('充到这个账号' in body and 'ID 997353' in body and P.locator('.hn-tile.on').inner_text().startswith('50'), '写着充给谁，带过来的 50 元已经选中', body[:160])
            ok('充值后不退款，请按需充值' in body, '这一页（在浏览器里付款）底下也写着「充值后不退款，请按需充值」')
            ok(P.evaluate("localStorage.getItem('pw_token')") is None and P.url.endswith('/#/pay/go?t=' + TICKET + '&y=50'), '这个浏览器没有登录，也没有被带去介绍页 / 注册页', P.url)
            ok(no_overflow(P) == [], '360 宽没有横向溢出（昵称很长）', no_overflow(P))
            shot(P, 'pay-9-go.png')
            P.locator('.hn-tile', has_text='5').first.click()
            P.locator('button.hn-btn').click()
            P.wait_for_url('**/__alipay?**', timeout=10000)
            ok(f.posts == [('POST', '/pay/ticket/topup', {'ticket': TICKET, 'yuan': 5})], '点「支付宝支付 ¥5.00」：只发了一个请求，凭条 + 5 元', f.posts)
            f.results = ['paid']
            P.goto(SITE + '/pay-return.html?out_trade_no=' + ORDER)
            P.wait_for_selector('text=充值成功', timeout=10000)
            body = P.inner_text('body')
            ok('现在可以回到 App' in body and P.locator('button', has_text='看看我的牵豆').count() == 0, '付完回来：充值成功，请他回 App（这个浏览器没登录，没有「看看我的牵豆」）', body[:200])
            shot(P, 'pay-10-go-result.png')
            c.close()

            f = Fake(can_topup=True, ticket_ok=False)
            c, P = open_ctx(b, errors, '凭条过期', f)
            P.goto(SITE + '/#/pay/go?t=' + TICKET)
            P.wait_for_selector('text=打不开这个充值链接', timeout=8000)
            ok('过期了' in P.inner_text('body') and P.locator('button').count() == 0, '凭条过期：说明过期了、请回 App 重新点，没有任何按钮')
            c.close()

            f = Fake(can_topup=False)
            c, P = open_ctx(b, errors, '凭条页没开', f)
            P.goto(SITE + '/#/pay/go?t=' + TICKET)
            P.wait_for_selector('text=充值暂时没有开放', timeout=8000)
            ok(P.locator('button').count() == 0, '凭条还有效但后台把充值关了：充值暂时没有开放，没有按钮')
            c.close()

            f = Fake(can_topup=True)
            c, P = open_ctx(b, errors, 'iOS App 误入凭条页', f, init=IOS_APP)
            P.goto(SITE + '/#/pay/go?t=' + TICKET)
            P.wait_for_selector('text=这里不能充值', timeout=8000)
            body = P.inner_text('body')
            ok('支付宝' not in body and '浏览器' not in body and P.locator('button').count() == 0, 'iPhone 的 App 里万一打开了这一页：只有「这里不能充值」，没有按钮、没有「支付宝」「浏览器」', body)
            c.close()

            ok(Fake.outside == [], '全程没有向 gphnai.com 以外的地方发请求', Fake.outside)
        finally:
            b.close()
    ok(not errors, '全程没有脚本报错', errors)
    print('\n%s' % ('全部通过' if fails == 0 else '有 %d 项没过' % fails))
    sys.exit(1 if fails else 0)


if __name__ == '__main__':
    main()
