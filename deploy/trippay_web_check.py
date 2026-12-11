# -*- coding: utf-8 -*-
"""
支付第 2 步「领队用自己的收款码收旅行款」的网页在本机看一遍（样稿 design/17-trip-pay.html）。

  python deploy/trippay_web_check.py

页面用本机刚构建的 web/dist（先 cd web; npm run build），**接口全部是这个脚本里编的假数据，不连服务器**（连聊天用的长连接也换成了假的）：
只能说明「页面在各种状态下显示得对、点了以后发出去的请求对」，真的收款码审核、我付了、领队确认要部署以后在服务器上用测试号测。
截图存到 design/live/trippay-*.png（上面只有编的数据，收款码是一张色块图）。
"""
import io, json, os, re, sys
from urllib.parse import urlparse
from PIL import Image
from playwright.sync_api import sync_playwright

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DIST = os.path.join(ROOT, 'web', 'dist')
SHOTS = os.path.join(ROOT, 'design', 'live')
SITE = 'https://gphnai.com'
NO = 'P261210203100ABCDEFGH2345'
fails = 0

LOGIN = """localStorage.setItem('pw_token', 'fake-token-for-local-check'); sessionStorage.setItem('hn_embed', '1');
window.WebSocket = class { constructor() { this.readyState = 0; } send() {} close() {} addEventListener() {} };"""
IOS_APP = LOGIN + "window.__hnBridge = true; window.webkit = { messageHandlers: { peiwan: { postMessage() {} } } };"


def png(color):
    b = io.BytesIO()
    Image.new('RGB', (240, 240), color).save(b, 'PNG')
    return b.getvalue()


def ok(cond, label, detail=''):
    global fails
    if not cond:
        fails += 1
    print(('  ✓ ' if cond else '  ✗ ') + label + (('  ← ' + str(detail)[:300]) if (detail != '' and not cond) else ''))
    return cond


def order(status, proofs=1, log=None, can_appeal=False):
    return {'orderNo': NO, 'biz': 'trip_deposit', 'label': '定金', 'amount': '500.00', 'status': status, 'via': 'wx', 'proofs': proofs,
            'log': log or [{'at': '2026-12-10T12:31:00.000Z', 'by': 'user', 'act': 'claim', 'note': '带了 1 张截图'}],
            'createdAt': '2026-12-10T12:31:00.000Z', 'canAppeal': can_appeal, 'appealAt': '2026-12-11T12:31:00.000Z' if status == 'claimed' else None}


class Fake:
    """假的服务器。me：这个浏览器里登录的是谁（user 付款的人 / leader 领队）"""

    def __init__(self, me='user'):
        self.me = me
        self.posts = []
        self.deposit = 'none'          # 定金这一笔现在的状态
        self.dep_order = None
        self.has_code = True
        self.payee = {'canSet': True, 'isLeader': True, 'name': '周 *（老猫）',
                      'wx': {'state': 'ok', 'hasCode': True, 'hasPending': False, 'reject': ''},
                      'ali': {'state': 'none', 'hasCode': False, 'hasPending': False, 'reject': ''}}
        self.leader_state = 'claimed'  # 领队那边看到的小林这一笔

    def detail(self):
        return {'id': '7', 'leaderId': '2002', 'title': '川西环线 7 天：稻城亚丁、新都桥、塔公草原', 'videoUrl': '/res/x/v.mp4', 'coverUrl': '', 'startDate': '2026-12-20', 'days': 7,
                'gatherPlace': '成都', 'price': 3980, 'quota': 14, 'left': 9, 'orders': 9, 'phase': 'open', 'pay': {'mode': 'split', 'deposit': 500, 'balance': 3480, 'text': '定金 ¥500 + 尾款 ¥3,480'},
                'itinerary': '第 1 天 成都 → 康定', 'feeNote': '含车辆和住宿；不含餐费、门票', 'status': 1,
                'leader': {'id': '2002', 'nickname': '老猫', 'avatar': '', 'intro': '坦克 300 车队', 'rank': 1, 'orders30': 9, 'trips': 1},
                'faces': [], 'btn': 'owner' if self.me == 'leader' else 'joined', 'group': {'id': '5', 'conversationId': '55', 'name': '川西环线 12-20 团'}}

    def plan(self):
        dep = self.deposit
        return {'tripId': '7', 'title': '川西环线 7 天：稻城亚丁、新都桥、塔公草原', 'mode': 'split', 'text': '定金 ¥500 + 尾款 ¥3,480',
                'leader': {'id': '2002', 'nickname': '老猫', 'avatar': ''}, 'payee': {'name': '周 *（老猫）', 'kinds': ['wx', 'ali']}, 'member': True,
                'items': [
                    {'biz': 'trip_deposit', 'label': '定金', 'amount': '500.00', 'state': dep, 'canPay': dep in ('none', 'denied'), 'why': '', 'order': self.dep_order},
                    {'biz': 'trip_balance', 'label': '尾款', 'amount': '3480.00', 'state': 'none' if dep == 'paid' else 'locked', 'canPay': dep == 'paid', 'why': '' if dep == 'paid' else '定金被领队确认以后才能付', 'order': None},
                ]}

    def leader_pay(self):
        st = self.leader_state
        lin = {'biz': 'trip_deposit', 'label': '定金', 'amount': '500.00', 'state': st, 'order': order(st)}
        return {'tripId': '7', 'title': '川西环线 7 天', 'mode': 'split', 'text': '定金 ¥500 + 尾款 ¥3,480', 'todo': 1 if st == 'claimed' else 0,
                'paid': [{'biz': 'trip_deposit', 'label': '定金', 'count': 2 if st == 'paid' else 1, 'amount': '1000.00' if st == 'paid' else '500.00'}],
                'rows': [
                    {'user': {'id': '1001', 'nickname': '小林', 'avatar': '', 'gender': 2}, 'bookedAt': '2026-12-08T02:00:00.000Z', 'inGroup': True,
                     'items': [lin, {'biz': 'trip_balance', 'label': '尾款', 'amount': '3480.00', 'state': 'none', 'order': None}]},
                    {'user': {'id': '1003', 'nickname': '大刘', 'avatar': '', 'gender': 1}, 'bookedAt': '2026-12-07T02:00:00.000Z', 'inGroup': True,
                     'items': [{'biz': 'trip_deposit', 'label': '定金', 'amount': '500.00', 'state': 'paid', 'order': dict(order('paid', 0), orderNo='P261209100000ABCDEFGH9999')},
                               {'biz': 'trip_balance', 'label': '尾款', 'amount': '3480.00', 'state': 'none', 'order': None}]},
                    {'user': {'id': '1004', 'nickname': '阿峰', 'avatar': '', 'gender': 1}, 'bookedAt': '2026-12-08T03:00:00.000Z', 'inGroup': True,
                     'items': [{'biz': 'trip_deposit', 'label': '定金', 'amount': '500.00', 'state': 'none', 'order': None}, {'biz': 'trip_balance', 'label': '尾款', 'amount': '3480.00', 'state': 'none', 'order': None}]},
                ]}

    def handle(self, route):
        req = route.request
        u = urlparse(req.url)
        if u.hostname != 'gphnai.com':
            return route.abort()
        if not u.path.startswith('/api/'):
            f = os.path.join(DIST, 'index.html' if u.path in ('/', '/index.html') else u.path.lstrip('/').replace('/', os.sep))
            return route.fulfill(path=f) if os.path.isfile(f) else route.fulfill(status=404, body='not found')
        api = u.path[len('/api'):]
        body = None
        if req.method != 'GET':
            if api.startswith('/upload/'):
                body = 'multipart'
            else:
                try:
                    body = json.loads(req.post_data or 'null')
                except Exception:
                    body = req.post_data
            self.posts.append((req.method, api, body))

        def send(data, code=0, msg='ok'):
            return route.fulfill(status=200, content_type='application/json; charset=utf-8', body=json.dumps({'code': code, 'msg': msg, 'data': data}, ensure_ascii=False))

        if api == '/user/me':
            return send({'id': '2002' if self.me == 'leader' else '1001', 'shortId': '711405', 'nickname': '老猫' if self.me == 'leader' else '小林', 'avatar': '', 'gender': 1, 'age': 30,
                         'cityCode': '', 'cityName': '成都', 'signature': '', 'isGuide': False, 'isLeader': self.me == 'leader'})
        if api.startswith('/payee/img/'):
            return route.fulfill(status=200, content_type='image/png', body=png((40, 170, 100) if '/wx' in api else (40, 110, 230)))
        if re.fullmatch(r'/pay/trip/order/\w+/proof/\d+', api) and req.method == 'GET':
            return route.fulfill(status=200, content_type='image/png', body=png((230, 230, 230)))
        if api == '/payee':
            return send(self.payee)
        if api.startswith('/upload/private/'):
            return send({'key': 'proof/2026-12-10/11111111-2222-3333-4444-555555555555.jpeg' if api.endswith('/proof') else 'payee/2026-12-10/11111111-2222-3333-4444-555555555555.jpeg'})
        if api == '/payee/code/ali':
            self.payee['ali'] = {'state': 'review', 'hasCode': False, 'hasPending': True, 'reject': ''}
            return send(self.payee)
        if api == '/trip/detail/7':
            return send(self.detail())
        if api == '/pay/trip/7':
            return send(self.plan())
        if api == '/pay/trip/7/claim':
            self.deposit = 'claimed'
            self.dep_order = order('claimed', len((body or {}).get('proof') or []))
            return send(self.plan())
        if api == '/pay/trip/order/%s/appeal' % NO:
            self.deposit = 'dispute'
            self.dep_order = order('dispute', 1, self.dep_order['log'] + [{'at': '2026-12-11T01:40:00.000Z', 'by': 'user', 'act': 'appeal', 'note': (body or {}).get('note', '')}])
            return send(self.plan())
        if api == '/pay/trip/order/%s/cancel' % NO:
            self.deposit, self.dep_order = 'none', None
            return send(self.plan())
        if api == '/pay/trip-todo':
            return send({'total': 1, 'byTrip': {'7': 1}})
        if api == '/pay/trip/7/leader':
            return send(self.leader_pay())
        if api == '/pay/trip/order/%s/confirm' % NO:
            self.leader_state = 'paid'
            return send(self.leader_pay())
        if api == '/trip/mine/7/orders':
            return send([{'id': '1004', 'nickname': '阿峰', 'avatar': '', 'gender': 1, 'at': '2026-12-08T03:00:00.000Z', 'inGroup': True},
                         {'id': '1001', 'nickname': '小林', 'avatar': '', 'gender': 2, 'at': '2026-12-08T02:00:00.000Z', 'inGroup': True},
                         {'id': '1003', 'nickname': '大刘', 'avatar': '', 'gender': 1, 'at': '2026-12-07T02:00:00.000Z', 'inGroup': True}])
        if api == '/trip/mine':
            t = dict(self.detail(), confirmed=5, state='open', rejectReason='', hasPending=False)
            return send({'rank': 1, 'orders30': 9, 'invited': 3, 'rate': 70, 'intro': '坦克 300 车队', 'introPending': None, 'trips': [t]})
        if api == '/trip/mine/7/update':
            return send({'id': '7', 'status': 1, 'pending': True})
        if api == '/event/notices':
            # 消息页「提醒」点进来的列表：旅行款、收款码的提醒和相亲活动的并在一起（2026-12-09）
            return send([
                {'id': '4', 'kind': 'pay', 'sub': 'pay', 'title': '领队确认收到了', 'body': '领队确认收到了你的定金 ¥500', 'at': '2026-12-11T02:00:00.000Z', 'unread': True, 'event': None, 'link': '/trip/7/pay/trip_deposit'},
                {'id': '3', 'kind': 'payee', 'sub': 'payee', 'title': '收款码没通过', 'body': '你的支付宝收款码没通过：这是付款码，要传收款码', 'at': '2026-12-10T10:00:00.000Z', 'unread': False, 'event': None, 'link': '/payee'},
                {'id': '2', 'kind': 'pay', 'sub': 'pay', 'title': '等你确认', 'body': '小林 说付了定金 ¥500.00，等你确认', 'at': '2026-12-10T09:00:00.000Z', 'unread': False, 'event': None, 'link': None},
                {'id': '1', 'kind': 'event', 'sub': 'cancel', 'title': '取消了', 'body': '发起人取消了这个活动', 'at': '2026-12-09T09:00:00.000Z', 'unread': False, 'event': None, 'link': None},
            ])
        return send(None)


def launch(p):
    for ch in ('msedge', 'chrome'):
        try:
            return p.chromium.launch(channel=ch, headless=True, args=['--no-proxy-server'])
        except Exception:
            continue
    raise SystemExit('没找到 Edge 也没找到 Chrome')


def open_ctx(b, errors, who, fake, init=LOGIN):
    ctx = b.new_context(viewport={'width': 360, 'height': 780}, device_scale_factor=2, is_mobile=True, locale='zh-CN')
    ctx.add_init_script(init)
    ctx.route('**/*', fake.handle)
    P = ctx.new_page()
    P.on('pageerror', lambda e: errors.append('%s: %s' % (who, str(e)[:200])))
    return ctx, P


def no_overflow(page):
    return page.evaluate("""() => { const w = document.documentElement.clientWidth;
      return [...document.querySelectorAll('body *')].filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.right > w + 0.5 || r.left < -0.5); }).map(e => (e.className || e.tagName) + ':' + (e.innerText || '').slice(0, 12)).slice(0, 5); }""")


def shot(page, name):
    os.makedirs(SHOTS, exist_ok=True)
    page.screenshot(path=os.path.join(SHOTS, name))


def main():
    if not os.path.isfile(os.path.join(DIST, 'index.html')):
        raise SystemExit('先 cd web; npm run build')
    print('本机 web/dist，接口全部是假数据（不连服务器）')
    tmp_png = os.path.join(SHOTS, '_tmp_pick.png')
    os.makedirs(SHOTS, exist_ok=True)
    open(tmp_png, 'wb').write(png((250, 250, 250)))
    errors = []
    with sync_playwright() as p:
        b = launch(p)
        try:
            print('【1 用户：线路详情 → 付定金 → 等领队确认 → 申请平台介入】')
            f = Fake('user')
            c, P = open_ctx(b, errors, '用户', f)
            P.goto(SITE + '/#/trip/7')
            P.wait_for_selector('[data-info=pay-box] [data-pay=trip_deposit]')
            box = P.inner_text('[data-info=pay-box]')
            ok('定金 ¥500' in box and '尾款 ¥3,480' in box and '平台不经手、不代收、也退不了' in box and '还没付' in box and '之后' in box, '线路详情多了「怎么付」：定金还没付、尾款之后、平台不经手', box[:200])
            ok(P.locator('[data-act=pay-btn]').inner_text() == '付定金 ¥500' and P.locator('[data-act=trip-btn]').inner_text() == '进入群聊', '底下两个按钮：进入群聊、付定金 ¥500')
            ok(no_overflow(P) == [], '360 宽没有横向溢出', no_overflow(P))
            shot(P, 'trippay-1-detail.png')
            P.locator('[data-act=pay-btn]').click()
            P.wait_for_selector('[data-info=qr]')
            body = P.inner_text('body')
            ok('¥500' in P.inner_text('[data-info=amount]') and '付给领队 老猫' in body and '收款人：周 *（老猫）' in body and '金额自己输 500' in body.replace('\n', ' ') and '平台不经手这笔钱' in body, '付款页：金额、付给谁、收款人显示名、三步说明、平台不经手', body[:240])
            ok(P.locator('[data-kind]').count() == 2 and P.locator('[data-act=claim]').inner_text() == '我付了', '两种收款码可以切换，按钮是「我付了」')
            P.locator('[data-kind=ali]').click()
            P.wait_for_timeout(600)
            ok('支付宝「扫一扫」' in P.inner_text('body'), '切到支付宝：说明里跟着变成支付宝')
            P.locator('[data-kind=wx]').click()
            ok(no_overflow(P) == [], '付款页 360 宽没有横向溢出', no_overflow(P))
            shot(P, 'trippay-2-pay.png')
            P.set_input_files('input[type=file]', tmp_png)
            P.wait_for_selector('[data-info=picked-proof]')
            ok('已选 1 张付款截图' in P.inner_text('[data-info=picked-proof]'), '加了一张截图：先留着，跟「我付了」一起交')
            P.locator('[data-act=claim]').click()
            P.wait_for_selector('text=等领队确认')
            claim = [x for x in f.posts if x[1] == '/pay/trip/7/claim']
            ok(len(claim) == 1 and claim[0][2].get('biz') == 'trip_deposit' and claim[0][2].get('via') == 'wx' and len(claim[0][2].get('proof') or []) == 1, '点「我付了」：只发了一次，带着哪一笔、用微信、1 张截图', claim)
            body = P.inner_text('body')
            ok('你说付了' in body and '已经提醒老猫了' in body and '我传的截图（1 张）' in body and P.locator('[data-info=qr]').count() == 0, '变成「等领队确认」：经过、截图，收款码收起来了', body[:240])
            ok(P.locator('[data-act=appeal]').is_disabled() and '「申请平台介入」就能点了' in body, '「申请平台介入」现在是灰的，写着等满 24 小时才能点')
            ok(no_overflow(P) == [], '等确认页 360 宽没有横向溢出', no_overflow(P))
            shot(P, 'trippay-3-claimed.png')

            # 领队说没收到
            f.deposit = 'denied'
            f.dep_order = order('denied', 1, [{'at': '2026-12-10T12:31:00.000Z', 'by': 'user', 'act': 'claim', 'note': '带了 1 张截图'}, {'at': '2026-12-11T01:12:00.000Z', 'by': 'leader', 'act': 'deny'}], True)
            P.reload()
            P.wait_for_selector('text=领队说没收到')
            body = P.inner_text('body')
            ok('老猫说还没收到' in body and P.locator('[data-act=again]').count() == 1 and P.locator('[data-act=appeal]').is_enabled() and '我其实没付，取消这一笔' in body and '钱要不回来时请报警' in body, '领队说没收到：补截图再提交、申请平台介入（能点）、取消这一笔、底下写明平台只能核对', body[:260])
            shot(P, 'trippay-4-denied.png')
            P.locator('[data-act=again]').click()
            P.wait_for_selector('[data-info=qr]')
            ok(P.locator('[data-act=claim]').inner_text() == '再提交一次', '点「补截图，再提交一次」：回到收款码那一屏，按钮是「再提交一次」')
            P.locator('.hn-nav .hn-icbtn').click()
            P.wait_for_selector('[data-act=appeal]')
            P.locator('[data-act=appeal]').click()
            P.fill('.hn-dialog textarea', '12 月 10 日晚上 8 点半用微信付了 500')
            P.locator('[data-act=appeal-submit]').click()
            P.wait_for_selector('text=平台处理中')
            ap = [x for x in f.posts if x[1].endswith('/appeal')]
            ok(len(ap) == 1 and '付了 500' in ap[0][2].get('note', ''), '申请平台介入：发了一次，带着写的那句话', ap)
            ok('你申请了平台介入' in P.inner_text('body') and P.locator('[data-act=appeal]').count() == 0 and P.locator('[data-act=cancel]').count() == 0, '变成「平台处理中」：不能再申请、不能取消')
            c.close()

            print('【2 iPhone 的 App 里：不出收款码、不出「我付了」】')
            f = Fake('user')
            c, P = open_ctx(b, errors, 'iOS App', f, init=IOS_APP)
            P.goto(SITE + '/#/trip/7')
            P.wait_for_selector('[data-info=pay-box]')
            ok(P.locator('[data-act=pay-btn]').count() == 0 and P.locator('[data-act=trip-btn]').inner_text() == '进入群聊', '线路详情：有「怎么付」的文字，底下只有「进入群聊」，没有「付定金」按钮')
            P.goto(SITE + '/#/trip/7/pay/trip_deposit')
            P.wait_for_selector('[data-info=amount]')
            body = P.inner_text('body')
            ok(P.locator('[data-info=qr]').count() == 0 and P.locator('[data-act=claim]').count() == 0 and P.locator('img').count() == 0 and '我付了' not in body, '直接打开付款页：没有收款码、没有「我付了」', body[:160])
            shot(P, 'trippay-5-ios.png')
            c.close()

            print('【3 领队：收款方式、传一张收款码】')
            f = Fake('leader')
            c, P = open_ctx(b, errors, '领队', f)
            P.goto(SITE + '/#/payee')
            P.wait_for_selector('[data-code=wx]')
            body = P.inner_text('body')
            ok('平台不经手、不代收' in body and '可以用' in P.inner_text('[data-code=wx]') and '没传' in P.inner_text('[data-code=ali]') and '周 *（老猫）' in body and '收推荐奖励' in body and '还没开放' in body, '收款方式页：微信「可以用」、支付宝「没传」、显示名、收推荐奖励「还没开放」', body[:260])
            ok(no_overflow(P) == [], '360 宽没有横向溢出', no_overflow(P))
            shot(P, 'trippay-6-payee.png')
            P.locator('[data-code=ali]').click()
            P.wait_for_selector('[data-act=pick]')
            P.set_input_files('input[type=file]', tmp_png)
            P.wait_for_selector('[data-info=picked]')
            P.locator('[data-act=submit]').click()
            P.wait_for_selector('text=审核中')
            up = [x[1] for x in f.posts]
            ok(up == ['/upload/private/payee', '/payee/code/ali'] and f.posts[1][2] == {'key': 'payee/2026-12-10/11111111-2222-3333-4444-555555555555.jpeg'}, '选图 → 提交：先传到私有存储，再把文件名交上去审', f.posts)
            ok('平台正在审，通过了才能用' in P.inner_text('body'), '页面变成「审核中」')
            shot(P, 'trippay-7-code.png')

            print('【4 领队：改线路时选「怎么收钱」】')
            P.goto(SITE + '/#/leader/publish?id=7')
            P.wait_for_selector('[data-info=pay-modes]')
            ok(P.input_value('[data-f=deposit]') == '500' and P.input_value('[data-f=balance]') == '3480', '改已有的线路：原来的「定金 500 + 尾款 3480」带出来了')
            P.locator('[data-mode=full]').click()
            ok(P.locator('[data-f=deposit]').count() == 0 and P.locator('[data-f=balance]').count() == 1, '选「一次付全款」：只剩一个金额格')
            P.fill('[data-f=balance]', '3980')
            ok(no_overflow(P) == [], '表单 360 宽没有横向溢出', no_overflow(P))
            P.locator('[data-info=pay-modes]').scroll_into_view_if_needed()
            shot(P, 'trippay-8-publish.png')
            n0 = len(f.posts)
            P.locator('[data-act=submit]').click()
            P.wait_for_timeout(1200)
            sub = [x for x in f.posts[n0:] if x[1] == '/trip/mine/7/update']
            ok(len(sub) == 1 and sub[0][2].get('payMode') == 'full' and sub[0][2].get('balance') == 3980, '提交：带着「一次付全款、3980」', sub and {k: sub[0][2].get(k) for k in ('payMode', 'deposit', 'balance')})
            c.close()

            f = Fake('leader')
            f.payee['wx'] = {'state': 'none', 'hasCode': False, 'hasPending': False, 'reject': ''}
            c, P = open_ctx(b, errors, '没有收款码的领队', f)
            P.goto(SITE + '/#/leader/publish?id=7')
            P.wait_for_selector('[data-act=go-payee]')
            P.locator('[data-mode=deposit]').click()
            P.wait_for_timeout(400)
            ok('去设置收款方式' in P.inner_text('[data-act=go-payee]') and '先设置收款方式' in P.inner_text('body'), '没有审过的收款码：后三种点不动，下面有一条「去设置收款方式」')
            c.close()

            print('【5 领队：约单的人 → 确认收到】')
            f = Fake('leader')
            c, P = open_ctx(b, errors, '领队确认', f)
            P.goto(SITE + '/#/leader')
            P.wait_for_selector('[data-info=todo]')
            ok(P.inner_text('[data-info=todo]') == '1 笔等确认' and P.locator('[data-act=payee]').count() == 1, '领队后台：线路上有「1 笔等确认」，有「收款方式」那一行')
            P.goto(SITE + '/#/leader/trip/7')
            P.wait_for_selector('[data-info=pay-block]')
            blk = P.inner_text('[data-info=pay-block]')
            ok('1 笔等你确认' in blk and '定金 1 人 ¥500' in blk, '管一条线路：多了「收款」，1 笔等你确认、已确认收到定金 1 人 ¥500', blk)
            shot(P, 'trippay-9-leader-trip.png')
            P.locator('[data-act=pay-todo]').click()
            P.wait_for_selector('[data-order="1001"]')
            first = P.locator('[data-order]').first
            ok(first.get_attribute('data-order') == '1001' and '等你确认' in first.inner_text() and '说付了定金 ¥500' in first.inner_text(), '约单的人：等确认的小林排在最前', first.inner_text())
            ok('定金' in P.inner_text('[data-order="1003"] [data-info=pay-state]') and P.inner_text('[data-order="1004"] [data-info=pay-state]') == '没付', '大刘「定金」、阿峰「没付」')
            ok(no_overflow(P) == [], '360 宽没有横向溢出', no_overflow(P))
            first.click()
            P.wait_for_selector('[data-info=pay-sheet] [data-act=confirm]')
            sh = P.inner_text('[data-info=pay-sheet]')
            ok('以你自己微信 / 支付宝里的到账记录为准' in sh and '¥500' in sh and P.locator('[data-info=pay-sheet] [data-act=deny]').count() == 1, '点开小林：金额、截图、「以到账记录为准」、收到了 / 还没收到', sh[:200])
            P.wait_for_timeout(500)
            shot(P, 'trippay-10-confirm.png')
            P.locator('[data-info=pay-sheet] [data-act=confirm]').click()
            P.wait_for_selector('.hn-dialog')
            ok('不能撤回' in P.inner_text('.hn-dialog'), '点「收到了」先问一句：不能撤回')
            P.locator('.hn-dialog .hn-btn:not(.flat)').click()
            P.wait_for_function("!document.querySelector('[data-info=pay-sheet]')", timeout=8000)
            cf = [x for x in f.posts if x[1].endswith('/confirm')]
            ok(len(cf) == 1 and cf[0][1] == '/pay/trip/order/%s/confirm' % NO, '确认以后只发了一次「收到了」', cf)
            ok('定金' in P.inner_text('[data-order="1001"] [data-info=pay-state]'), '小林那一行变成「定金」')
            c.close()

            print('【6 提醒留底：消息页「提醒」点进来的那一页】')
            f = Fake('user')
            c, P = open_ctx(b, errors, '提醒', f)
            P.goto(SITE + '/#/event/notices')
            P.wait_for_selector('[data-notice=pay]')
            ok('提醒' == P.inner_text('.hn-nav').split('\n')[0].strip() or P.inner_text('.hn-nav').strip().startswith('提醒'), '这一页的标题是「提醒」（原来叫「活动提醒」）', P.inner_text('.hn-nav'))
            rows = P.locator('.ev-nt')
            ok(rows.count() == 4 and P.locator('[data-notice=pay]').count() == 2 and P.locator('[data-notice=payee]').count() == 1 and P.locator('[data-notice=cancel]').count() == 1, '四条：两条旅行款、一条收款码、一条相亲活动的，混在一起按时间排')
            first = rows.nth(0)
            ok('unread' in (first.get_attribute('class') or '') and '领队确认收到了' in first.inner_text() and '旅行款' in first.inner_text() and '你的定金 ¥500' in first.inner_text(), '最新一条（没看过的带红条）：小标题、「旅行款」、整句话', first.inner_text())
            ok('收款码' in rows.nth(1).inner_text() and '这是付款码，要传收款码' in rows.nth(1).inner_text(), '收款码没通过那一条：带着原因', rows.nth(1).inner_text())
            ok('这一笔已经不在了' in rows.nth(2).inner_text() and '这个活动已经不在了' in rows.nth(3).inner_text(), '那一笔已经删掉的：写着「这一笔已经不在了」；相亲活动的那条还是原来的样子')
            ok(no_overflow(P) == [], '360 宽没有横向溢出', no_overflow(P))
            shot(P, 'trippay-11-notices.png')
            rows.nth(2).click()
            P.wait_for_timeout(400)
            ok(P.url.endswith('/#/event/notices'), '点没地方可去的那一条：不动')
            rows.nth(1).click()
            P.wait_for_url('**/#/payee', timeout=8000)
            ok(P.url.endswith('/#/payee'), '点收款码那一条：去了收款方式页')
            P.go_back()
            P.wait_for_selector('[data-notice=pay]')
            P.locator('.ev-nt').nth(0).click()
            P.wait_for_url('**/#/trip/7/pay/trip_deposit', timeout=8000)
            ok(P.url.endswith('/#/trip/7/pay/trip_deposit'), '点「领队确认收到了」那一条：去了那一笔的付款页')
            c.close()
        finally:
            b.close()
            try:
                os.remove(tmp_png)
            except OSError:
                pass
    ok(not errors, '全程没有脚本报错', errors)
    print('\n%s' % ('全部通过' if fails == 0 else '有 %d 项没过' % fails))
    sys.exit(1 if fails else 0)


if __name__ == '__main__':
    main()
