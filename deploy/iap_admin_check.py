# -*- coding: utf-8 -*-
"""
iPhone 内购在后台多出来的东西，在本机看一遍（2026-12-11）：
「开关与参数」里的「iPhone 内购」那张卡（开关、能用沙盒入账的账号、送审时用的「沙盒给所有账号入账」、最近交上来的凭证），
「订单」页认得苹果的单（苹果内购、正式 / 沙盒、苹果交易号、没有「向支付宝查单」、顶上合计里苹果的另写一行）。

  python deploy/iap_admin_check.py

页面用本机刚构建的 admin/dist（先 cd admin; npm run build），**接口全部是这个脚本里编的假数据，不连服务器、不用管理员密码**。
只能说明页面显示得对、点了以后发出去的请求对；真的开关、真的入账要部署以后在服务器上测。
截图存到 design/live/iap-admin-*.png（上面只有编的数据）。
"""
import io, json, os, sys
from urllib.parse import urlparse, parse_qs
from playwright.sync_api import sync_playwright

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DIST = os.path.join(ROOT, 'admin', 'dist')
SHOTS = os.path.join(ROOT, 'design', 'live')
SITE = 'https://gphnai.com'
fails = 0
LOGIN = "sessionStorage.setItem('hn_admin_token', 'fake-admin-token-for-local-check');"
IDS = ['com.wh.hongniang.beans.%d' % y for y in (1, 5, 10, 30, 50, 100)]


def ok(cond, label, detail=''):
    global fails
    if not cond:
        fails += 1
    print(('  ✓ ' if cond else '  ✗ ') + label + (('  ← ' + str(detail)[:400]) if (detail != '' and not cond) else ''))
    return cond


LIN = {'id': '1001', 'shortId': '100001', 'nickname': '测试·小林', 'avatar': '', 'gender': 2, 'status': 0}
ZHOU = {'id': '2002', 'shortId': '100002', 'nickname': '测试·小周', 'avatar': '', 'gender': 1, 'status': 0}


def order(oid, no, env, yuan, user, client='ios_app', channel='apple_iap', trade='2000000812345678'):
    return {'id': oid, 'orderNo': no, 'userId': user['id'], 'biz': 'topup', 'payee': 'platform', 'confirmMode': 'auto', 'channel': channel, 'status': 'paid',
            'amountYuan': '%d.00' % yuan, 'refundedYuan': '0.00', 'beans': str(yuan), 'tradeNo': trade, 'buyerId': '' if channel == 'apple_iap' else '2088000000000000',
            'paidAt': '2026-12-11T08:30:05.000Z', 'confirmedBy': 'apple' if channel == 'apple_iap' else 'notify', 'confirmedAt': '2026-12-11T08:30:09.000Z',
            'expireAt': '2026-12-11T08:30:05.000Z', 'closeReason': '', 'closedAt': None, 'title': '一线牵 充值 %d 牵豆' % yuan, 'ip': '1.2.3.4', 'client': client,
            'ua': 'Mozilla/5.0 (iPhone)', 'createdAt': '2026-12-11T08:30:09.000Z', 'user': user, 'payeeUser': None, 'proofs': 0, 'log': None, 'iapEnv': env}


APPLE = order('41', 'AP2000000812345678', 'Production', 30, LIN)
SANDBOX = order('42', 'AS2000000899990001', 'Sandbox', 5, ZHOU, trade='2000000899990001')
ALI = order('40', 'P261211162500ABCDEFGH2345', None, 10, LIN, client='web', channel='alipay_wap', trade='2026121122001400000000000000')


class Fake:
    def __init__(self):
        self.puts = []
        self.gets = []
        self.cfg = {'on': False, 'sandboxAll': False, 'sandboxUsers': [], 'maxSandboxUsers': 50, 'bundleId': 'com.wh.hongniang',
                    'products': [{'id': i, 'yuan': int(i.rsplit('.', 1)[1]), 'beans': i.rsplit('.', 1)[1]} for i in IDS]}

    def handle(self, route):
        req = route.request
        u = urlparse(req.url)
        if u.hostname != 'gphnai.com':
            return route.abort()
        if not u.path.startswith('/api/'):
            p = u.path
            if p in ('/admin/', '/admin', '/admin/index.html'):
                return route.fulfill(path=os.path.join(DIST, 'index.html'))
            f = os.path.join(DIST, p[len('/admin/'):].replace('/', os.sep)) if p.startswith('/admin/') else ''
            return route.fulfill(path=f) if f and os.path.isfile(f) else route.fulfill(status=404, body='not found')
        api = u.path[len('/api/admin'):]
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        body = None
        if req.method == 'GET':
            self.gets.append((api, q))
        else:
            try:
                body = json.loads(req.post_data or 'null')
            except Exception:
                body = req.post_data

        def send(data, code=0, msg='ok'):
            return route.fulfill(status=200, content_type='application/json; charset=utf-8', body=json.dumps({'code': code, 'msg': msg, 'data': data}, ensure_ascii=False))

        if 'authorization' not in {k.lower() for k in req.headers}:
            return send(None, 401, '没登录')
        if api == '/pay/iap' and req.method == 'GET':
            return send(self.cfg)
        if api == '/pay/iap' and req.method == 'PUT':
            self.puts.append(body)
            if 'on' in body:
                self.cfg['on'] = body['on']
            if 'sandboxAll' in body:
                self.cfg['sandboxAll'] = body['sandboxAll']
            if 'sandboxAdd' in body:
                if body['sandboxAdd'] != '100002':
                    return send(None, 400, '找不到 ID 是 %s 的账号' % body['sandboxAdd'])
                self.cfg['sandboxUsers'] = self.cfg['sandboxUsers'] + [{'id': '2002', 'shortId': '100002', 'nickname': '测试·小周'}]
            if 'sandboxRemove' in body:
                self.cfg['sandboxUsers'] = [x for x in self.cfg['sandboxUsers'] if x['id'] != body['sandboxRemove']]
            return send(self.cfg)
        if api == '/pay/iap/log':
            return send([
                {'id': '9', 'createdAt': '2026-12-11T08:30:09.000Z', 'environment': 'Production', 'verified': True, 'result': 'credited', 'note': '', 'orderNo': 'AP2000000812345678',
                 'ip': '1.2.3.4', 'userId': '1001', 'transactionId': '2000000812345678', 'productId': IDS[3], 'user': LIN},
                {'id': '8', 'createdAt': '2026-12-11T08:20:00.000Z', 'environment': 'Sandbox', 'verified': True, 'result': 'rejected', 'note': '这是测试环境里的购买，不能入账', 'orderNo': '',
                 'ip': '1.2.3.4', 'userId': '2002', 'transactionId': '2000000899990001', 'productId': IDS[1], 'user': ZHOU},
                {'id': '7', 'createdAt': '2026-12-11T08:10:00.000Z', 'environment': '', 'verified': False, 'result': 'rejected', 'note': '根证书不是苹果的', 'orderNo': '',
                 'ip': '1.2.3.4', 'userId': '2002', 'transactionId': '', 'productId': '', 'user': ZHOU},
            ])
        if api == '/pay/config':
            return send({'topupOn': True, 'alipayReady': True, 'alipayWhy': '', 'appId': '2021000000000000', 'sellerId': '2088000000000001',
                         'appCertExpire': '2031-12-09T00:00:00.000Z', 'alipayCertExpire': '2031-12-09T00:00:00.000Z', 'amounts': [1, 5, 10, 30, 50, 100]})
        if api == '/pay/stats':
            s = {'paid': '10.00', 'paidCount': 1, 'refund': '0.00', 'refundCount': 0, 'apple': '30.00', 'appleCount': 1, 'appleSandboxCount': 1}
            return send({'today': s, 'month': s})
        if api == '/pay/orders':
            return send({'list': [SANDBOX, APPLE, ALI], 'nextBeforeId': None, 'counts': {'paid': 3}})
        if api == '/pay/orders/41':
            return send({'order': APPLE, 'userBeans': '33.20', 'refunds': [], 'notifies': [
                {'id': '10', 'tradeStatus': 'Production', 'verified': True, 'result': 'dup', 'note': '', 'body': json.dumps({'userId': '1001', 'payload': {'transactionId': '2000000812345678'}}), 'ip': '1.2.3.4', 'createdAt': '2026-12-11T08:31:00.000Z'},
                {'id': '9', 'tradeStatus': 'Production', 'verified': True, 'result': 'credited', 'note': '', 'body': json.dumps({'userId': '1001', 'payload': {'transactionId': '2000000812345678', 'productId': IDS[3], 'price': 30000, 'currency': 'CNY'}}), 'ip': '1.2.3.4', 'createdAt': '2026-12-11T08:30:09.000Z'}]})
        if api == '/pay/orders/42':
            return send({'order': SANDBOX, 'userBeans': '5.00', 'refunds': [], 'notifies': []})
        if api == '/pay/orders/40':
            return send({'order': ALI, 'userBeans': '33.20', 'refunds': [], 'notifies': []})
        if api == '/pay/payees':
            return send({'review': 0, 'list': []})
        if api in ('/reports', '/trips'):
            return send([] if api == '/reports' else {'list': [], 'total': 0, 'page': 1, 'size': 20, 'counts': {}, 'intros': []})
        return send(None)


def launch(p):
    for ch in ('msedge', 'chrome'):
        try:
            return p.chromium.launch(channel=ch, headless=True, args=['--no-proxy-server'])
        except Exception:
            continue
    raise SystemExit('没找到 Edge 也没找到 Chrome')


def shot(page, name):
    os.makedirs(SHOTS, exist_ok=True)
    page.screenshot(path=os.path.join(SHOTS, name), full_page=True)


def main():
    if not os.path.isfile(os.path.join(DIST, 'index.html')):
        raise SystemExit('先 cd admin; npm run build')
    print('本机 admin/dist，接口全部是假数据（不连服务器）')
    errors = []
    with sync_playwright() as p:
        b = launch(p)
        try:
            f = Fake()
            ctx = b.new_context(viewport={'width': 1440, 'height': 900}, locale='zh-CN')
            ctx.add_init_script(LOGIN)
            ctx.route('**/*', f.handle)
            P = ctx.new_page()
            P.on('pageerror', lambda e: errors.append(str(e)[:200]))

            print('【1 开关与参数：iPhone 内购那张卡】')
            P.goto(SITE + '/admin/#/settings')
            P.wait_for_selector('[data-info=iap] .sw')
            card = P.locator('[data-info=iap]')
            t = card.inner_text()
            sw = card.locator('.sw')
            ok('iPhone 内购' in t and '允许在 iPhone App 里充值' in t and '1、5、10、30、50、100 元' in t and '1 元 = 1 牵豆' in t and '充了就不退' in t, '有这张卡：允许在 iPhone App 里充值、六档、1 元 = 1 牵豆、充了就不退', t[:200])
            ok(sw.nth(0).get_attribute('aria-checked') == 'false' and sw.nth(1).get_attribute('aria-checked') == 'false' and '现在一个都没有' in t, '开关默认是关的；「沙盒给所有账号入账」是关的；名单是空的')
            ok(all(i in t for i in IDS) and '消耗型' in t, '写着苹果后台要建的六个商品编号（消耗型）')
            ok('苹果支付' not in t and 'Apple Pay' not in t, '卡上没有「苹果支付」「Apple Pay」这种叫法')

            sw.nth(0).click()
            P.wait_for_selector('.dialog')
            ok('付费 App 协议' in P.inner_text('.dialog') and '六个商品' in P.inner_text('.dialog'), '打开之前先问一句：协议签了没、商品建了没')
            P.locator('.dialog .dialog-btns .btn').first.click()
            P.wait_for_timeout(300)
            ok(f.puts == [] and sw.nth(0).get_attribute('aria-checked') == 'false', '点取消：什么都不发，开关不动')
            sw.nth(0).click()
            P.locator('.dialog .dialog-btns .btn').last.click()
            P.wait_for_function("document.querySelector('[data-info=iap] .sw').getAttribute('aria-checked') === 'true'", timeout=8000)
            ok(f.puts == [{'on': True}], '点打开：只发了 { on: true }', f.puts)

            card.locator('.btn', has_text='加一个').click()
            P.wait_for_selector('.dialog input')
            P.fill('.dialog input', '12345')
            P.locator('.dialog .dialog-btns .btn').last.click()
            P.wait_for_timeout(400)
            ok(len(f.puts) == 1 and '填 6 位 ID' in P.inner_text('.toasts'), '加账号时填的不是 6 位：不发请求')
            if P.locator('.dialog').count():
                P.locator('.dialog .dialog-btns .btn').first.click()
            card.locator('.btn', has_text='加一个').click()
            P.fill('.dialog input', '999999')
            P.locator('.dialog .dialog-btns .btn').last.click()
            P.wait_for_function("document.querySelector('.toasts').innerText.includes('找不到 ID 是 999999 的账号')", timeout=8000)
            ok(card.locator('[data-sandbox]').count() == 0, '填了一个不存在的 ID：把服务器的话说出来，名单没变')
            card.locator('.btn', has_text='加一个').click()
            P.fill('.dialog input', '100002')
            P.locator('.dialog .dialog-btns .btn').last.click()
            P.wait_for_selector('[data-sandbox="100002"]', timeout=8000)
            ok(f.puts[-1] == {'sandboxAdd': '100002'} and '测试·小周（100002）' in card.inner_text(), '加 100002：发 { sandboxAdd }，名单里出现「测试·小周（100002）」', f.puts[-1])

            sw.nth(1).click()
            P.wait_for_selector('.dialog')
            d = P.inner_text('.dialog')
            ok('审核' in d and 'TestFlight' in d and '过审以后记得关掉' in d, '打开「沙盒给所有账号入账」先问：只在送审那几天开、开着时测试版用户能白拿牵豆、过审以后关掉', d[:200])
            P.locator('.dialog .dialog-btns .btn').last.click()
            P.wait_for_function("document.querySelectorAll('[data-info=iap] .sw')[1].getAttribute('aria-checked') === 'true'", timeout=8000)
            ok(f.puts[-1] == {'sandboxAll': True}, '确定以后发 { sandboxAll: true }', f.puts[-1])

            card.locator('.btn', has_text='看').click()
            P.wait_for_selector('[data-info=iap-log] tr')
            lg = P.inner_text('[data-info=iap-log]')
            ok('入了账' in lg and '测试·小林（100001）' in lg and '30 元档' in lg and '交易 2000000812345678' in lg, '最近的凭证：入了账的那条写着谁、哪一档、交易号', lg[:300])
            ok('没给入账' in lg and '这是测试环境里的购买，不能入账' in lg and '沙盒' in lg and '签名没验过' in lg and '根证书不是苹果的' in lg, '没给入账的两条：写着为什么（沙盒没开、根证书不是苹果的），签名没验过的标出来了', lg[:400])
            shot(P, 'iap-admin-1-settings.png')

            card.locator('[data-sandbox="100002"]').click()
            P.wait_for_selector('.dialog')
            P.locator('.dialog .dialog-btns .btn').last.click()
            P.wait_for_function("document.querySelectorAll('[data-sandbox]').length === 0", timeout=8000)
            ok(f.puts[-1] == {'sandboxRemove': '2002'}, '点名单里的人、确定：发 { sandboxRemove: 用户 id }，名单里没有了', f.puts[-1])

            print('【2 订单页认得苹果的单】')
            P.locator('.side .item', has_text='订单').click()
            # 等订单页自己的那张表出来（上一页「最近的凭证」也是一张表，光等「有表格」会等到上一页的）
            P.wait_for_function("document.querySelector('[data-info=iap]') === null && document.querySelectorAll('table tbody tr').length === 3 && !!document.querySelector('[data-info=apple-stat]')", timeout=8000)
            body = P.inner_text('.main')
            rows = P.locator('table tbody tr')
            r_sb, r_ap, r_ali = rows.nth(0).inner_text(), rows.nth(1).inner_text(), rows.nth(2).inner_text()
            ok('苹果内购' in r_ap and 'iPhone App' in r_ap and '¥30.00' in r_ap and '30 牵豆' in r_ap and '已付款' in r_ap and 'AP2000000812345678' in r_ap and '沙盒' not in r_ap, '正式的那一行：苹果内购、iPhone App、¥30、30 牵豆、已付款', r_ap)
            ok('苹果内购' in r_sb and '沙盒' in r_sb and 'AS2000000899990001' in r_sb, '沙盒的那一行多一个「沙盒」的标', r_sb)
            ok('支付宝 · 手机' in r_ali and '苹果' not in r_ali, '支付宝的那一行照旧', r_ali)
            st = P.locator('[data-info=apple-stat]').first.inner_text()
            ok('今天平台收到（充值' in body and '¥10.00' in body and '另有苹果内购 ¥30.00（1 笔' in st and '苹果抽成以后才结给公司' in st and '沙盒测试 1 笔，没花真钱' in st, '顶上：平台的支付宝收到 ¥10；另一行写苹果内购 ¥30（1 笔）和沙盒 1 笔不算钱', st)
            ok('走苹果内购' in body, '说明里有一句：iPhone App 里充值走苹果内购')

            rows.nth(1).locator('.btn', has_text='看').click()
            P.wait_for_selector('.drawer dl.kv')
            d = P.inner_text('.drawer')
            ok('苹果内购 · 从iPhone App下的单' in d and '苹果交易号' in d and '2000000812345678' in d and '支付宝交易号' not in d and '买家编号' not in d, '点开：苹果内购、苹果交易号；没有「支付宝交易号」「买家编号」', d[:400])
            ok('正式 · 钱是苹果收的' in d and '靠苹果签名的交易凭证确认的' in d and '到期' not in d, '环境写「正式」；付款那一行写「靠苹果签名的交易凭证确认的」；没有「到期」')
            ok(P.locator('.drawer .btn', has_text='向支付宝查单').count() == 0 and P.locator('.drawer .btn', has_text='退款').count() == 0 and '用户要退款只能自己找苹果申请' in d, '没有「向支付宝查单」「退款」按钮；写着退款只能找苹果')
            ok('App 交上来的凭证' in d and '入了账' in d and '早就入过了' in d and '支付宝发来的通知' not in d, '下面那一块叫「App 交上来的凭证」：一条入了账、一条早就入过了')
            shot(P, 'iap-admin-2-order.png')
            P.locator('.drawer-hd .btn').click()
            P.wait_for_timeout(300)
            rows.nth(0).locator('.btn', has_text='看').click()
            P.wait_for_selector('.drawer dl.kv')
            d = P.inner_text('.drawer')
            ok('沙盒' in d and '不花真钱的测试购买' in d and '不算进收款合计' in d, '点开沙盒的那一笔：写着是不花真钱的测试购买、不算进收款合计', d[:300])
            P.locator('.drawer-hd .btn').click()
            P.wait_for_timeout(300)
            rows.nth(2).locator('.btn', has_text='看').click()
            P.wait_for_selector('.drawer dl.kv')
            d = P.inner_text('.drawer')
            ok('支付宝交易号' in d and '买家编号' in d and '苹果' not in d and '支付宝发来的通知' in d, '点开支付宝的那一笔：和以前一样（支付宝交易号、买家编号、支付宝发来的通知），没有苹果的字', d[:300])
            ctx.close()
        finally:
            b.close()
    ok(not errors, '全程没有脚本报错', errors)
    print('\n%s' % ('全部通过' if fails == 0 else '有 %d 项没过' % fails))
    sys.exit(1 if fails else 0)


if __name__ == '__main__':
    main()
