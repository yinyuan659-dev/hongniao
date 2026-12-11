# -*- coding: utf-8 -*-
"""
支付第 2 步在后台多出来的两块，在本机看一遍：「收款码审核」和旅行款订单的「平台处理」。

  python deploy/trippay_admin_check.py

页面用本机刚构建的 admin/dist（先 cd admin; npm run build），**接口全部是这个脚本里编的假数据，不连服务器、不用管理员密码**。
只能说明页面显示得对、点了以后发出去的请求对；真的审核、认定要部署以后在服务器上测。
截图存到 design/live/trippay-admin-*.png（design/live/admin-*.png 不进仓库；这里的名字不一样，上面只有编的数据）。
"""
import io, json, os, re, sys
from urllib.parse import urlparse, parse_qs
from PIL import Image
from playwright.sync_api import sync_playwright

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DIST = os.path.join(ROOT, 'admin', 'dist')
SHOTS = os.path.join(ROOT, 'design', 'live')
SITE = 'https://gphnai.com'
fails = 0
LOGIN = "sessionStorage.setItem('hn_admin_token', 'fake-admin-token-for-local-check');"


def png(color):
    b = io.BytesIO()
    Image.new('RGB', (240, 240), color).save(b, 'PNG')
    return b.getvalue()


def ok(cond, label, detail=''):
    global fails
    if not cond:
        fails += 1
    print(('  ✓ ' if cond else '  ✗ ') + label + (('  ← ' + str(detail)[:400]) if (detail != '' and not cond) else ''))
    return cond


# status：0 = 正常（不是 0 的后台会标「已封禁」）
LIN = {'id': '1001', 'shortId': '100001', 'nickname': '小林', 'avatar': '', 'gender': 2, 'status': 0}
MAO = {'id': '2002', 'shortId': '711405', 'nickname': '老猫', 'avatar': '', 'gender': 1, 'status': 0}


def trip_order(status, log_more=()):
    return {'id': '31', 'orderNo': 'P261210203100ABCDEFGH2345', 'userId': '1001', 'biz': 'trip_deposit', 'payee': 'leader_qr', 'confirmMode': 'manual', 'channel': 'qr_wx', 'status': status,
            'amountYuan': '500.00', 'refundedYuan': '0.00', 'refundableYuan': '0.00', 'beans': '0', 'tradeNo': '', 'buyerId': '',
            'paidAt': '2026-12-11T02:00:00.000Z' if status == 'paid' else None, 'confirmedBy': 'admin:1' if status == 'paid' else '', 'confirmedAt': None,
            'expireAt': '2036-12-08T12:31:00.000Z', 'closeReason': 'admin' if status == 'closed' else '', 'closedAt': None, 'title': '川西环线 7 天 · 定金', 'ip': '1.2.3.4', 'client': 'web', 'ua': 'Mozilla/5.0',
            'createdAt': '2026-12-10T12:31:00.000Z', 'user': LIN, 'payeeUser': MAO, 'proofs': 2,
            'log': [{'at': '2026-12-10T12:31:00.000Z', 'by': 'user', 'act': 'claim', 'note': '带了 1 张截图'}, {'at': '2026-12-11T01:12:00.000Z', 'by': 'leader', 'act': 'deny'},
                    {'at': '2026-12-11T01:30:00.000Z', 'by': 'user', 'act': 'proof'}, {'at': '2026-12-11T01:40:00.000Z', 'by': 'user', 'act': 'appeal', 'note': '12 月 10 日晚上 8 点半用微信付了 500'}] + list(log_more)}


TOPUP = {'id': '30', 'orderNo': 'P261209000000AAAAAAAAAAAA', 'userId': '1001', 'biz': 'topup', 'payee': 'platform', 'confirmMode': 'auto', 'channel': 'alipay_wap', 'status': 'part_refund',
         'amountYuan': '5.00', 'refundedYuan': '1.00', 'refundableYuan': '4.00', 'beans': '5', 'tradeNo': '2026120922001400000000000000', 'buyerId': '2088000000000000',
         'paidAt': '2026-12-09T11:25:40.000Z', 'confirmedBy': 'notify', 'confirmedAt': '2026-12-09T11:25:41.000Z', 'expireAt': '2026-12-09T11:40:08.000Z', 'closeReason': '', 'closedAt': None,
         'title': '充值 5 牵豆', 'ip': '1.2.3.4', 'client': 'web', 'ua': 'Mozilla/5.0', 'createdAt': '2026-12-09T11:25:08.000Z', 'user': LIN}


class Fake:
    def __init__(self):
        self.posts = []
        self.gets = []
        self.order = trip_order('dispute')
        self.payee = {'userId': '2002', 'user': dict(MAO, isLeader=True), 'name': '周 *（老猫）',
                      'wx': {'state': 'ok', 'hasCode': True, 'hasPending': True, 'reject': ''}, 'ali': {'state': 'review', 'hasCode': False, 'hasPending': True, 'reject': ''},
                      'pendingAt': '2026-12-10T10:00:00.000Z', 'updatedAt': '2026-12-10T10:00:00.000Z'}

    def counts(self):
        c = {'paid': 0, 'part_refund': 1, 'closed': 2, 'refundProcessing': 0}
        c[self.order['status']] = c.get(self.order['status'], 0) + 1
        return c

    def review_n(self):
        return sum(1 for k in ('wx', 'ali') if self.payee[k]['hasPending'])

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
        if req.method == 'GET':
            self.gets.append((api, q))
        else:
            try:
                body = json.loads(req.post_data or 'null')
            except Exception:
                body = req.post_data
            self.posts.append((api, body))

        def send(data, code=0, msg='ok'):
            return route.fulfill(status=200, content_type='application/json; charset=utf-8', body=json.dumps({'code': code, 'msg': msg, 'data': data}, ensure_ascii=False))

        if 'authorization' not in {k.lower() for k in req.headers}:
            return send(None, 401, '没登录')
        if re.fullmatch(r'/pay/payees/\d+/img/(wx|ali)', api):
            return route.fulfill(status=200, content_type='image/png', body=png((250, 170, 60) if q.get('v') == 'pending' else (40, 170, 100)))
        if re.fullmatch(r'/pay/orders/\d+/proof/\d+', api):
            return route.fulfill(status=200, content_type='image/png', body=png((225, 225, 235)))
        if api == '/pay/stats':
            s = {'paid': '5.00', 'paidCount': 1, 'refund': '1.00', 'refundCount': 1}
            return send({'today': s, 'month': s})
        if api == '/pay/orders':
            st = q.get('status', '')
            rows = [self.order, TOPUP]
            if st == 'dispute':
                rows = [o for o in rows if o['status'] == 'dispute']
            elif st == 'manual':
                rows = [o for o in rows if o['status'] in ('claimed', 'denied')]
            return send({'list': rows, 'nextBeforeId': None, 'counts': self.counts()})
        if api == '/pay/orders/31':
            return send({'order': self.order, 'userBeans': '4.00', 'refunds': [], 'notifies': []})
        if api == '/pay/orders/30':
            # 那笔历史上退过 1 元的充值单：退款功能去掉以后，点开只剩一条只读的记录
            return send({'order': TOPUP, 'userBeans': '4.00', 'notifies': [],
                         'refunds': [{'id': '1', 'refundNo': 'R261209193400ABCDEFGH2345', 'amountYuan': '1.00', 'beans': '1', 'reason': '测试', 'status': 'success', 'note': '', 'adminId': 1,
                                      'doneAt': '2026-12-09T11:34:10.000Z', 'createdAt': '2026-12-09T11:34:00.000Z'}]})
        if api == '/pay/orders/31/judge':
            r = body.get('result')
            self.order = trip_order({'paid': 'paid', 'closed': 'closed', 'back': 'denied'}[r], [{'at': '2026-12-11T02:00:00.000Z', 'by': 'admin', 'act': 'judge_' + r, 'note': body.get('note', '')}])
            return send({'ok': True})
        if api == '/pay/payees':
            rows = [self.payee] if (q.get('cat') != 'review' or self.review_n() > 0) else []
            return send({'review': self.review_n(), 'list': rows})
        if api == '/pay/payees/2002/review':
            k = body['kind']
            self.payee[k] = {'state': 'ok', 'hasCode': True, 'hasPending': False, 'reject': ''} if body['pass'] else \
                {'state': 'ok' if self.payee[k]['hasCode'] else 'rejected', 'hasCode': self.payee[k]['hasCode'], 'hasPending': False, 'reject': body.get('reason', '')}
            return send({'ok': True})
        if api == '/pay/payees/2002/void':
            self.payee[body['kind']] = {'state': 'rejected', 'hasCode': False, 'hasPending': False, 'reject': body.get('reason', '')}
            return send({'ok': True})
        if api == '/trips':
            base = {'videoUrl': '/res/x/v.mp4', 'coverUrl': '', 'startDate': '2026-12-20', 'days': 7, 'gatherPlace': '成都', 'price': 3980, 'itinerary': '第 1 天 成都 → 康定', 'feeNote': '含车辆和住宿',
                    'quota': 14, 'confirmed': 0, 'rejectReason': '', 'pendingAt': None, 'submittedAt': '2026-12-10T10:00:00.000Z', 'reviewedAt': None, 'leader': MAO, 'orders': 0}
            rows = [
                dict(base, id='7', title='川西环线 7 天', status=0, pending=None, phase=None, payMode='split', deposit=500, balance=3480),
                dict(base, id='8', title='阿拉善穿沙 5 天', status=1, phase='open', payMode='deposit', deposit=300, balance=0, pendingAt='2026-12-10T11:00:00.000Z',
                     pending={'title': '阿拉善穿沙 5 天', 'payMode': 'full', 'deposit': 0, 'balance': 2980}),
                dict(base, id='9', title='老线路（没设收钱）', status=0, pending=None, phase=None, payMode='none', deposit=0, balance=0),
            ]
            return send({'list': rows, 'total': 3, 'page': 1, 'size': 20, 'counts': {'review': 3}, 'intros': []})
        if api == '/trips/8/review':
            return send({'ok': True, 'pass': True, 'payKept': True})
        if api == '/reports':
            return send([])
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
    page.screenshot(path=os.path.join(SHOTS, name))


def menu_badge(P, name):
    it = P.locator('.side .item', has_text=name)
    return it.locator('i').inner_text() if it.locator('i').count() else ''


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

            print('【1 菜单】')
            P.goto(SITE + '/admin/#/orders')
            P.wait_for_selector('.side .item')
            items = [x.split('\n')[0] for x in P.locator('.side .item').all_inner_texts()]
            grps = P.locator('.side .grp').all_inner_texts()
            ok('支付' in grps and '订单' in items and '收款码审核' in items, '「支付」下面有「订单」「收款码审核」（一共 %d 组 %d 项）' % (len(grps), len(items)), (grps, items))
            P.wait_for_function("document.querySelectorAll('.side .item i').length >= 2", timeout=8000)
            ok(menu_badge(P, '订单') == '1' and menu_badge(P, '收款码审核') == '2', '红色数字：订单 1（1 笔要平台处理）、收款码审核 2', (menu_badge(P, '订单'), menu_badge(P, '收款码审核')))

            print('【2 订单：旅行款、要平台处理】')
            P.wait_for_selector('table tbody tr')
            body = P.inner_text('.main')
            ok('有 1 笔旅行款用户申请了平台介入' in body, '顶上有一条红色提示：1 笔旅行款申请了平台介入')
            row = P.locator('table tbody tr', has_text='旅行定金').inner_text()
            ok('¥500.00' in row and '领队收款码 · 微信' in row and '付给 老猫（711405）' in row and '要平台处理' in row, '旅行款那一行：旅行定金、¥500、领队收款码 · 微信、付给老猫、要平台处理', row)
            row2 = P.locator('table tbody tr', has_text='充值牵豆').inner_text()
            ok('支付宝 · 手机' in row2 and '已退 ¥1.00' in row2 and '部分退款' in row2, '充值那一行照旧：支付宝 · 手机、已退 ¥1.00、部分退款', row2)
            ok('今天平台收到（充值' in body and '¥5.00' in body, '顶上的「平台收到」只算充值（旅行款不经过平台，不算进去）')
            shot(P, 'trippay-admin-1-orders.png')

            # 充了就不退（2026-12-09 23:35 定）：后台没有退款了。那笔历史上退过 1 元的充值单点开，只有一条只读的记录
            ok('有退款' not in P.inner_text('.tabs') and '其中以前退过 ¥1.00（1 笔' in body and '没有退款' in body, '订单页：没有「有退款」这个分类了；顶上写着以前退过 ¥1.00（1 笔）；说明里写着充了就不退', P.inner_text('.tabs'))
            P.locator('table tbody tr', has_text='充值牵豆').locator('.btn', has_text='看').click()
            P.wait_for_selector('.drawer [data-info=old-refunds]')
            d0 = P.inner_text('.drawer')
            ok(P.locator('.drawer .btn', has_text='退款').count() == 0 and P.locator('.drawer .btn', has_text='查结果').count() == 0 and '以前的退款记录' in d0 and '退成了' in d0 and '已退 ¥1.00' in d0,
               '点开那笔充值单：没有「退款」「查结果」按钮；以前退的那 1 元只是一条留底的记录', d0[:300])
            shot(P, 'trippay-admin-5-topup.png')
            P.locator('.drawer-hd .btn').click()
            P.wait_for_timeout(300)
            P.locator('.tabs span', has_text='要平台处理').click()
            P.wait_for_function("document.querySelectorAll('table tbody tr').length === 1", timeout=8000)
            ok(any(g[0] == '/pay/orders' and g[1].get('status') == 'dispute' for g in f.gets), '点「要平台处理」：按这个条件去查，只剩那一笔')

            P.locator('table tbody tr .btn', has_text='看').click()
            P.wait_for_selector('.drawer dl.kv')
            P.wait_for_function("document.querySelectorAll('.drawer img').length >= 2", timeout=8000)
            d = P.inner_text('.drawer')
            ok('收款的领队' in d and '老猫（711405）' in d and '不经过平台，平台退不了' in d and '这种单不会到期' in d, '点开：收款的领队、「不经过平台，平台退不了」、不会到期', d[:300])
            ok('支付宝交易号' not in d and '退款单' not in d and '支付宝发来的通知' not in d and P.locator('.drawer .btn', has_text='退款').count() == 0 and P.locator('.drawer .btn', has_text='向支付宝查单').count() == 0,
               '旅行款的单上没有支付宝交易号、退款单、通知，也没有「退款」「向支付宝查单」按钮')
            ok('付款人说付了' in d and '领队说还没收到' in d and '付款人加了截图' in d and '付款人申请平台介入' in d and '晚上 8 点半用微信付了 500' in d, '「这一笔的经过」四条都在，带着付款人写的话')
            ok('付款截图（2 张）' in d and P.locator('.drawer img').count() == 2, '付款截图 2 张都显示出来了')
            ok(P.locator('.drawer .btn', has_text='认定已付').count() == 1 and P.locator('.drawer .btn', has_text='认定没付，关闭这一笔').count() == 1 and P.locator('.drawer .btn', has_text='退回给双方自己协商').count() == 1, '三个结论按钮：认定已付 / 认定没付，关闭 / 退回协商')
            shot(P, 'trippay-admin-2-dispute.png')

            P.locator('.drawer .btn', has_text='认定已付').click()
            P.wait_for_selector('.dialog textarea')
            ok('已定人数' in P.inner_text('.dialog') and '平台没有经手这笔钱' in P.inner_text('.dialog'), '点「认定已付」先弹框：说明等于替领队点了「收到了」、已定人数加 1')
            P.locator('.dialog .dialog-btns .btn').last.click()
            P.wait_for_timeout(500)
            ok([x for x in f.posts if x[0].endswith('/judge')] == [] and '写一句处理意见' in P.inner_text('.toasts'), '不写处理意见点确定：不发请求，提示「写一句处理意见」')
            P.locator('.drawer .btn', has_text='认定已付').click()
            P.fill('.dialog textarea', '核对了微信转账记录，认定已付')
            P.locator('.dialog .dialog-btns .btn').last.click()
            P.wait_for_function("!document.querySelector('.drawer').innerText.includes('认定没付，关闭这一笔')", timeout=8000)
            j = [x for x in f.posts if x[0].endswith('/judge')]
            ok(j == [('/pay/orders/31/judge', {'result': 'paid', 'note': '核对了微信转账记录，认定已付'})], '写了意见再确定：只发了一次，结论和意见都对', j)
            d = P.inner_text('.drawer')
            ok('领队已确认' in d and '平台认定已付' in d and '核对了微信转账记录' in d, '处理完：状态「领队已确认」、确认那一行写「平台认定已付」、经过里多了一条', d[:300])
            P.locator('.drawer-hd .btn').click()
            P.wait_for_timeout(600)
            ok(menu_badge(P, '订单') == '', '菜单上「订单」的红色数字没了')

            print('【3 收款码审核】')
            P.locator('.side .item', has_text='收款码审核').click()
            P.wait_for_selector('table tbody tr')
            P.wait_for_function("document.querySelectorAll('.main table img').length >= 3", timeout=8000)
            row = P.inner_text('table tbody tr')
            ok('老猫' in row and '领队' in row and '周 *（老猫）' in row and row.count('等审核') == 2 and '现在在用的（旧的）' in row, '老猫那一行：微信有一张等审核的 + 一张现在在用的旧码，支付宝有一张等审核的', row)
            ok(P.locator('.main table img').count() == 3 and P.locator('table .btn', has_text='通过').count() >= 2, '三张图都出来了，等审核的各有「通过」「不通过」')
            shot(P, 'trippay-admin-3-payees.png')
            wx, ali = P.locator('table tbody tr td').nth(2), P.locator('table tbody tr td').nth(3)
            ali.locator('.btn', has_text='不通过').click()
            P.wait_for_selector('.dialog .quick')
            P.locator('.dialog .quick span', has_text='这是付款码').click()
            P.locator('.dialog .dialog-btns .btn').last.click()
            P.wait_for_function("document.querySelector('.main').innerText.includes('没通过 / 已作废')", timeout=8000)
            wx = P.locator('table tbody tr td').nth(2)
            wx.locator('.btn', has_text='通过').first.click()
            P.wait_for_selector('.dialog')
            ok('约了他线路的人付钱时看到的就是这一张' in P.inner_text('.dialog'), '点「通过」先问一句')
            P.locator('.dialog .dialog-btns .btn').last.click()
            P.wait_for_timeout(900)
            rv = [x for x in f.posts if x[0].endswith('/review')]
            ok(rv == [('/pay/payees/2002/review', {'kind': 'ali', 'pass': False, 'reason': '这是付款码，要传收款码'}), ('/pay/payees/2002/review', {'kind': 'wx', 'pass': True, 'reason': ''})], '不通过带原因、通过不带：各发了一次', rv)
            ok(P.locator('table tbody tr').count() == 0 and menu_badge(P, '收款码审核') == '', '都审完：「等审核」里空了，菜单上的红色数字没了', (P.locator('table tbody tr').count(), menu_badge(P, '收款码审核')))
            P.locator('.tabs span', has_text='所有设过的').click()
            P.wait_for_selector('table tbody tr')
            row = P.inner_text('table tbody tr')
            ok('在用' in row and '没通过 / 已作废' in row and '这是付款码，要传收款码' in row and P.locator('table .btn', has_text='作废').count() == 1, '「所有设过的」：微信在用（能作废），支付宝没通过并写着原因', row)
            P.locator('table .btn', has_text='作废').click()
            P.wait_for_selector('.dialog')
            P.locator('.dialog .dialog-btns .btn').last.click()
            P.wait_for_timeout(400)
            ok([x for x in f.posts if x[0].endswith('/void')] == [] and '作废要写原因' in P.inner_text('.toasts'), '作废不写原因：不发请求')
            P.locator('.dialog .dialog-btns .btn').first.click() if P.locator('.dialog').count() else None

            print('【4 线路审核：看得到这条线路打算怎么收钱】')
            P.locator('.side .item', has_text='线路审核').click()
            P.wait_for_selector('table tbody tr')

            def open_trip(title):
                P.locator('table tbody tr', has_text=title).locator('.btn').click()
                P.wait_for_selector('.drawer [data-info=pay]')
                return P.inner_text('.drawer [data-info=pay]')

            pay = open_trip('川西环线')
            ok('定金 ¥500 + 尾款 ¥3,480' in pay and '钱不经过平台' in pay and '收款码审核' in pay, '新发布的线路：定金 ¥500 + 尾款 ¥3,480，写着钱不经过平台', pay)
            shot(P, 'trippay-admin-4-trip.png')
            P.locator('.drawer-hd .btn').click()
            pay = open_trip('老线路')
            ok(pay.strip() == '不在平台上收（钱怎么付，领队在群里跟大家说）', '没设收钱的线路：写「不在平台上收」，没有多余的说明', pay)
            P.locator('.drawer-hd .btn').click()
            pay = open_trip('阿拉善')
            dd = P.locator('.drawer [data-info=pay]')
            ok('一次付全款 ¥2,980' in pay and dd.locator('s').inner_text() == '只收定金 ¥300' and 'changed' in (dd.get_attribute('class') or ''), '上架后改了收法的：新的「一次付全款 ¥2,980」，划掉的是原来的「只收定金 ¥300」', pay)
            P.locator('.drawer .btn', has_text='通过这次修改').click()
            P.wait_for_selector('.dialog')
            P.locator('.dialog .dialog-btns .btn').last.click()
            P.wait_for_function("document.querySelector('.toasts').innerText.includes('保持原来的没有换')", timeout=8000)
            ok(('/trips/8/review', {'pass': True}) in f.posts, '通过时服务器说「已经有人付过钱，收法没换」：页面上把这句话告诉审核的人')
            ctx.close()
        finally:
            b.close()
    ok(not errors, '全程没有脚本报错', errors)
    print('\n%s' % ('全部通过' if fails == 0 else '有 %d 项没过' % fails))
    sys.exit(1 if fails else 0)


if __name__ == '__main__':
    main()
