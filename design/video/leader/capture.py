# -*- coding: utf-8 -*-
"""
给领队招募视频拍画面用的截图：**页面是真的**（本机构建的 web/dist），**数据是这里编的演示数据**，不连服务器。

  python design/video/leader/capture.py        截图存到 design/video/leader/shots/*.png（1080×2340）

演示数据：领队「阿杰」、两条线路（川西小环线 3 天 / 色达墨石公园 4 天）、付钱的人「小林」。都是编的。
收款码那张图是画出来的假图，中间写着「演示用，不是真的收款码」。
领队的头像、线路封面、线路视频用的是用户 2026-12-12 给的素材（assets/，从 E:\\hongniao\\biaoge 处理来的）；assets/ 里没有时退回画出来的示意图。
"""
import io, json, os, re, sys
from urllib.parse import urlparse
from PIL import Image, ImageDraw, ImageFont
from playwright.sync_api import sync_playwright

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
DIST = os.path.join(ROOT, 'web', 'dist')
OUT = os.path.join(HERE, 'shots')
SITE = 'https://gphnai.com'
NO = 'P261220203100ABCDEFGH2345'

LOGIN = """localStorage.setItem('pw_token', 'fake-token-for-local-check'); sessionStorage.setItem('hn_embed', '1');
window.WebSocket = class { constructor() { this.readyState = 0; } send() {} close() {} addEventListener() {} };"""


def cover_svg(kind):
    """线路封面：画出来的山景示意图（不是照片）"""
    sky, far, mid, near, sun = {
        1: ('#ffd9c2,#ffb199', '#c98fa8', '#8f6a94', '#4c4468', '#fff3d6'),
        2: ('#bfe3ff,#e8f4ff', '#9bbbd6', '#6f93b3', '#3f5f7d', '#ffffff'),
    }[kind]
    a, b = sky.split(',')
    return ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 720 400" preserveAspectRatio="xMidYMid slice">'
            '<defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="%s"/><stop offset="1" stop-color="%s"/></linearGradient></defs>'
            '<rect width="720" height="400" fill="url(#s)"/><circle cx="540" cy="120" r="46" fill="%s" opacity="0.9"/>'
            '<path d="M0 290 L90 200 L170 250 L260 150 L330 215 L410 130 L500 230 L590 170 L720 260 L720 400 L0 400Z" fill="%s"/>'
            '<path d="M260 150 L290 180 L270 178 L255 196 L240 172Z M410 130 L446 172 L420 166 L404 190 L384 160Z" fill="#fff" opacity="0.85"/>'
            '<path d="M0 330 L120 250 L220 310 L340 240 L460 320 L560 262 L720 330 L720 400 L0 400Z" fill="%s"/>'
            '<path d="M0 372 L160 318 L300 366 L470 310 L620 360 L720 338 L720 400 L0 400Z" fill="%s"/>'
            '</svg>') % (a, b, sun, far, mid, near)


def font(size):
    for f in ('msyhbd.ttc', 'msyh.ttc', 'simhei.ttf'):
        try:
            return ImageFont.truetype(os.path.join(os.environ.get('WINDIR', 'C:\\Windows'), 'Fonts', f), size)
        except Exception:
            continue
    return ImageFont.load_default()


def demo_qr(color):
    """一张看着像收款码、但扫不出东西的示意图，中间写明是演示用的"""
    im = Image.new('RGB', (480, 480), '#ffffff')
    d = ImageDraw.Draw(im)
    import random
    rnd = random.Random(7 if color[0] < 100 else 9)
    n, c = 29, 14
    for y in range(n):
        for x in range(n):
            if rnd.random() < 0.46:
                d.rectangle([36 + x * c, 36 + y * c, 36 + x * c + c - 2, 36 + y * c + c - 2], fill=color)
    for (x, y) in ((36, 36), (36 + 22 * c, 36), (36, 36 + 22 * c)):
        d.rectangle([x, y, x + 7 * c, y + 7 * c], fill='#ffffff')
        d.rectangle([x, y, x + 7 * c - 2, y + 7 * c - 2], outline=color, width=c)
        d.rectangle([x + 2 * c, y + 2 * c, x + 5 * c - 2, y + 5 * c - 2], fill=color)
    d.rounded_rectangle([70, 190, 410, 290], radius=16, fill='#ffffff', outline=color, width=4)
    f1, f2 = font(34), font(22)
    d.text((240, 222), '演示用', font=f1, fill=color, anchor='mm')
    d.text((240, 262), '不是真的收款码', font=f2, fill='#555555', anchor='mm')
    b = io.BytesIO()
    im.save(b, 'PNG')
    return b.getvalue()


def demo_proof():
    """付款截图的示意图（一张写着「付款截图 · 演示」的浅色图）"""
    im = Image.new('RGB', (360, 580), '#f3f6f4')
    d = ImageDraw.Draw(im)
    d.rounded_rectangle([40, 150, 320, 330], radius=18, fill='#ffffff', outline='#cfe6d8', width=3)
    d.text((180, 215), '付款截图', font=font(40), fill='#2a9d5c', anchor='mm')
    d.text((180, 275), '演示', font=font(30), fill='#7a8a80', anchor='mm')
    b = io.BytesIO()
    im.save(b, 'PNG')
    return b.getvalue()


def demo_video():
    """线路视频的替身：1 秒钟的纯色小视频，只是为了页面上不转圈（画面用的是封面）"""
    f = os.path.join(OUT, '_demo.mp4')
    if not os.path.isfile(f):
        import subprocess
        os.makedirs(OUT, exist_ok=True)
        subprocess.check_call(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x8f6a94:s=720x400:d=1:r=10',
                               '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', f])
    return open(f, 'rb').read()


# 2026-12-12：用户给了素材（E:\hongniao\biaoge\header.jpg 头像、biaoge.mp4 实拍），处理好的在 assets/ 里：
# 领队的头像用 avatar.jpg，两条线路的封面是从实拍里裁的 cover1.jpg / cover2.jpg，线路详情里的视频是实拍转成 H.264 的 trip.mp4。
ASSETS = os.path.join(HERE, 'assets')
AVATAR = '/res/demo/avatar.jpg'
L = {'id': '2002', 'nickname': '阿杰', 'avatar': AVATAR, 'intro': '川西自驾 8 年 · 小团慢走', 'rank': 1, 'orders30': 23, 'trips': 2}
T7 = {'id': '7', 'leaderId': '2002', 'title': '川西小环线 3 天：四姑娘山、丹巴藏寨', 'videoUrl': '/res/demo/v.mp4', 'coverUrl': '/res/demo/cover1.jpg', 'startDate': '2026-12-26', 'days': 3,
      'gatherPlace': '成都', 'price': 1280, 'quota': 12, 'left': 5, 'orders': 9, 'phase': 'open', 'pay': {'mode': 'split', 'deposit': 300, 'balance': 980, 'text': '定金 ¥300 + 尾款 ¥980'}}
T8 = {'id': '8', 'leaderId': '2002', 'title': '色达 · 墨石公园 4 天', 'videoUrl': '', 'coverUrl': '/res/demo/cover2.jpg', 'startDate': '2026-12-31', 'days': 4,
      'gatherPlace': '成都', 'price': 1980, 'quota': 10, 'left': 7, 'orders': 4, 'phase': 'open', 'pay': {'mode': 'deposit', 'deposit': 500, 'balance': 0, 'text': '定金 ¥500'}}
BOARD = [('2002', '阿杰', '川西自驾 8 年 · 小团慢走', 2, 23), ('2003', '老猫', '坦克 300 车队', 1, 18), ('2004', '青禾', '周末徒步 · 新手友好', 3, 15),
         ('2005', '大鹏', '318 国道老司机', 1, 11), ('2006', '小北', '摄影小团', 2, 7), ('2007', '阿宽', '露营和围炉', 1, 4)]


class Fake:
    def __init__(self, me='user'):
        self.me = me
        self.booked = False

    def detail(self, t=T7):
        btn = 'owner' if self.me == 'leader' else ('joined' if self.booked else 'order')
        return dict(t, itinerary='第 1 天　成都 → 汶川 → 四姑娘山镇\n第 2 天　双桥沟 → 小金 → 丹巴甲居藏寨\n第 3 天　丹巴 → 泸定 → 成都', feeNote='含车辆、两晚住宿、领队；不含餐费和景区门票',
                    status=1, leader=dict(L, mine=self.me != 'leader', self=self.me == 'leader'), faces=[], btn=btn,
                    group={'id': '5', 'conversationId': '55', 'name': '川西小环线 12-26 团'} if btn != 'order' else None)

    def plan(self):
        return {'tripId': '7', 'title': T7['title'], 'mode': 'split', 'text': '定金 ¥300 + 尾款 ¥980', 'leader': {'id': '2002', 'nickname': '阿杰', 'avatar': AVATAR},
                'payee': {'name': '周 *（阿杰）', 'kinds': ['wx', 'ali']}, 'member': True,
                'items': [{'biz': 'trip_deposit', 'label': '定金', 'amount': '300.00', 'state': 'none', 'canPay': True, 'why': '', 'order': None},
                          {'biz': 'trip_balance', 'label': '尾款', 'amount': '980.00', 'state': 'locked', 'canPay': False, 'why': '定金被领队确认以后才能付', 'order': None}]}

    def leader_pay(self):
        def it(state, no=None):
            o = None if state == 'none' else {'orderNo': no or NO, 'biz': 'trip_deposit', 'label': '定金', 'amount': '300.00', 'status': state, 'via': 'wx', 'proofs': 1,
                                              'log': [{'at': '2026-12-20T12:31:00.000Z', 'by': 'user', 'act': 'claim', 'note': '带了 1 张截图'}], 'createdAt': '2026-12-20T12:31:00.000Z', 'canAppeal': False, 'appealAt': None}
            return [{'biz': 'trip_deposit', 'label': '定金', 'amount': '300.00', 'state': state, 'order': o}, {'biz': 'trip_balance', 'label': '尾款', 'amount': '980.00', 'state': 'none', 'order': None}]
        rows = [('1001', '小林', 2, 'claimed'), ('1003', '大刘', 1, 'paid'), ('1005', '晓雯', 2, 'paid'), ('1004', '阿峰', 1, 'none')]
        return {'tripId': '7', 'title': '川西小环线 3 天', 'mode': 'split', 'text': '定金 ¥300 + 尾款 ¥980', 'todo': 1,
                'paid': [{'biz': 'trip_deposit', 'label': '定金', 'count': 2, 'amount': '600.00'}],
                'rows': [{'user': {'id': i, 'nickname': n, 'avatar': '', 'gender': g}, 'bookedAt': '2026-12-18T02:00:00.000Z', 'inGroup': True, 'items': it(s, 'P2612201000%sABCDEFGH' % i)} for i, n, g, s in rows]}

    def handle(self, route):
        req = route.request
        u = urlparse(req.url)
        if u.hostname != 'gphnai.com':
            return route.abort()
        if u.path.startswith('/res/demo/'):
            # 用户给的素材（assets/）；没有的话退回画出来的示意图 / 纯色小视频
            name = {'v.mp4': 'trip.mp4'}.get(u.path.rsplit('/', 1)[1], u.path.rsplit('/', 1)[1])
            f = os.path.join(ASSETS, name)
            if os.path.isfile(f):
                return route.fulfill(status=200, content_type='video/mp4' if name.endswith('.mp4') else 'image/jpeg', body=open(f, 'rb').read())
            if name.endswith('.mp4'):
                return route.fulfill(status=200, content_type='video/mp4', body=demo_video())
            if name.startswith('cover'):
                return route.fulfill(status=200, content_type='image/svg+xml', body=cover_svg(2 if 'cover2' in name else 1))
            return route.fulfill(status=404, body='not found')
        if not u.path.startswith('/api/'):
            f = os.path.join(DIST, 'index.html' if u.path in ('/', '/index.html') else u.path.lstrip('/').replace('/', os.sep))
            return route.fulfill(path=f) if os.path.isfile(f) else route.fulfill(status=404, body='not found')
        api = u.path[len('/api'):]

        def send(data, code=0, msg='ok'):
            return route.fulfill(status=200, content_type='application/json; charset=utf-8', body=json.dumps({'code': code, 'msg': msg, 'data': data}, ensure_ascii=False))

        leader = self.me == 'leader'
        if api == '/user/me':
            return send({'id': '2002' if leader else '1001', 'shortId': '268135' if leader else '530271', 'nickname': '阿杰' if leader else '小林', 'avatar': AVATAR if leader else '', 'gender': 1 if leader else 2, 'age': 32,
                         'cityCode': '', 'cityName': '成都', 'signature': '', 'isGuide': False, 'isLeader': leader})
        if api.startswith('/payee/img/'):
            return route.fulfill(status=200, content_type='image/png', body=demo_qr((30, 160, 90) if '/wx' in api else (30, 110, 230)))
        if re.fullmatch(r'/pay/trip/order/\w+/proof/\d+', api):
            return route.fulfill(status=200, content_type='image/png', body=demo_proof())
        if api == '/payee':
            ok = {'state': 'ok', 'hasCode': True, 'hasPending': False, 'reject': ''}
            return send({'canSet': True, 'isLeader': True, 'name': '周 *（阿杰）', 'wx': ok, 'ali': dict(ok, state='review', hasCode=False, hasPending=True)})
        if api == '/trip/home':
            return send({'leader': dict(L, mine=True), 'trips': [T7, T8], 'top': [{'id': i, 'nickname': n, 'avatar': AVATAR if i == '2002' else ''} for i, n, _, _, _ in BOARD[:3]], 'leaders': len(BOARD)})
        if api == '/trip/leaders':
            return send([{'rank': k + 1, 'id': i, 'nickname': n, 'avatar': AVATAR if i == '2002' else '', 'intro': intro, 'trips': t, 'orders30': o, 'mine': i == '2002' and not leader} for k, (i, n, intro, t, o) in enumerate(BOARD)])
        if api == '/trip/leader/2002':
            return send({'leader': dict(L, mine=not leader, self=leader), 'trips': [T7, T8]})
        if api == '/trip/detail/7':
            return send(self.detail())
        if api == '/trip/detail/7/order':
            self.booked = True
            return send({'groupId': '5', 'conversationId': '55', 'name': '川西小环线 12-26 团'})
        if api == '/pay/trip/7':
            return send(self.plan())
        if api == '/pay/trip-todo':
            return send({'total': 1, 'byTrip': {'7': 1}})
        if api == '/pay/trip/7/leader':
            return send(self.leader_pay())
        if api == '/trip/mine/7/orders':
            return send([{'id': i, 'nickname': n, 'avatar': '', 'gender': g, 'at': '2026-12-18T02:00:00.000Z', 'inGroup': True} for i, n, g in (('1001', '小林', 2), ('1003', '大刘', 1), ('1005', '晓雯', 2), ('1004', '阿峰', 1))])
        if api == '/trip/mine':
            return send({'rank': 1, 'orders30': 23, 'invited': 86, 'rate': 70, 'intro': L['intro'], 'introPending': None,
                         'trips': [dict(self.detail(T7), confirmed=7, state='open', rejectReason='', hasPending=False), dict(self.detail(T8), confirmed=3, state='open', rejectReason='', hasPending=False)]})
        if api == '/ai-wallet':
            return send({'balance': '12.50', 'balanceMicro': 12500000, 'payMode': 'platform', 'key': None, 'autoFallback': False, 'feePercent': 10, 'canTopup': True,
                         'topupAmounts': [1, 5, 10, 30, 50, 100], 'videoPerMin': '0.02', 'model': 'deepseek-flash'})
        if api == '/app/invite/mine':
            return send({'code': 'AJ2026', 'link': 'https://gphnai.com/i/AJ2026', 'clicks30d': 132, 'invited': 86, 'recent': []})
        return send(None)


def main():
    if not os.path.isfile(os.path.join(DIST, 'index.html')):
        raise SystemExit('先 cd web; npm run build')
    os.makedirs(OUT, exist_ok=True)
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

        def ctx(me):
            f = Fake(me)
            c = b.new_context(viewport={'width': 360, 'height': 780}, device_scale_factor=3, is_mobile=True, locale='zh-CN')
            c.add_init_script(LOGIN)
            c.route('**/*', f.handle)
            P = c.new_page()
            P.on('pageerror', lambda e: errors.append('%s: %s' % (me, str(e)[:160])))
            return c, P

        meta = {}

        def shot(P, name, wait=700, boxes=None):
            """拍一张；boxes = { 记号: 选择器 }，把这些东西在页面上的位置（360 宽的坐标）记进 meta.json，视频里画高亮框用"""
            P.wait_for_timeout(wait)
            P.screenshot(path=os.path.join(OUT, name + '.png'))
            meta[name] = {}
            for k, sel in (boxes or {}).items():
                try:
                    loc = sel(P) if callable(sel) else P.locator(sel).first
                    bb = loc.bounding_box(timeout=3000)
                    if bb:
                        meta[name][k] = [round(bb['x'], 1), round(bb['y'], 1), round(bb['width'], 1), round(bb['height'], 1)]
                except Exception as e:
                    print('    （%s 的 %s 没量到：%s）' % (name, k, str(e)[:80]))
            print('  拍了', name, list(meta[name].keys()) or '')

        def go(P, path, sel, name, wait=700, boxes=None):
            try:
                # 每一页都整页重开：上一页万一报错卡住了，不连累下一页
                P.goto('about:blank')
                P.goto(SITE + '/#' + path)
                P.wait_for_selector(sel, timeout=9000)
                shot(P, name, wait, boxes)
                return True
            except Exception as e:
                print('  ✗ %s 没拍成：%s' % (name, str(e)[:160]))
                return False

        def tile(text):
            # 领队后台那四个数里，写着 text 的那一格
            return lambda P: P.locator('div', has=P.locator(':scope > span', has_text=text)).last

        print('【用户「小林」看到的】')
        c, P = ctx('user')
        go(P, '/hall-embed', '[data-act=my-leader]', 'u1-hall', boxes={'leader': '[data-act=my-leader]', 'board': '[data-act=leaderboard]', 'trip': '[data-trip]'})
        go(P, '/trip/leaders', '.tp-rk', 'u2-board', boxes={'head': '.tp-rkhead', 'first': '.tp-rk', 'num': '.tp-rk .num'})
        go(P, '/trip/leader/2002', '.tp-lcard', 'u3-leader', boxes={'card': '.tp-lcard', 'trip': '[data-trip]'})
        if go(P, '/trip/7', '[data-act=trip-btn]', 'u4-detail', boxes={'btn': '[data-act=trip-btn]', 'pay': '[data-info=pay-box]'}):
            try:
                P.locator('[data-act=trip-btn]').click()
                P.wait_for_selector('[data-act=order-confirm]', timeout=6000)
                shot(P, 'u5-order-sheet', 600, {'confirm': '[data-act=order-confirm]', 'sheet': '.hn-sheet'})
            except Exception as e:
                print('  ✗ 约单弹层没拍成：', str(e)[:160])
        go(P, '/trip/7/pay/trip_deposit', '[data-info=qr]', 'u6-pay', 900, {'qr': '[data-info=qr]', 'claim': '[data-act=claim]', 'amount': '[data-info=amount]'})
        c.close()

        print('【领队「阿杰」看到的】')
        c, P = ctx('leader')
        go(P, '/leader', '[data-act=publish]', 'l1-home', boxes={
            'share': lambda P: P.locator('.tp-li', has_text='分享链接和海报').first, 'invited': tile('通过我注册'), 'rate': tile('推荐奖励比例'),
            'note': lambda P: P.get_by_text('推荐奖励的钱等').first, 'payee': '[data-act=payee]'})
        if go(P, '/leader/publish', '[data-info=pay-modes], [data-act=to-form]', 'l3-publish-ai'):
            try:
                if P.locator('[data-act=to-form]').count():
                    P.locator('[data-act=to-form]').click()
                    P.wait_for_selector('[data-info=pay-modes]', timeout=6000)
                shot(P, 'l3-publish-form', 500, {'video': '[data-act=pick-video]'})
                P.locator('[data-info=pay-modes]').scroll_into_view_if_needed()
                shot(P, 'l4-publish-pay', 500, {'modes': '[data-info=pay-modes]'})
            except Exception as e:
                print('  ✗ 发布表单没拍全：', str(e)[:160])
        if go(P, '/leader/trip/7/orders', '[data-info=pay-state]', 'l5-orders', boxes={'first': '[data-info=pay-state]'}):
            try:
                P.locator('[data-info=pay-state]').first.click()
                P.wait_for_selector('[data-act=confirm]', timeout=6000)
                shot(P, 'l6-confirm', 600, {'confirm': '[data-act=confirm]', 'sheet': '[data-info=pay-sheet]'})
            except Exception as e:
                print('  ✗ 确认弹层没拍成：', str(e)[:160])
        go(P, '/payee', '[data-act=name]', 'l7-payee', boxes={'name': '[data-act=name]'})
        c.close()
        b.close()
    json.dump(meta, open(os.path.join(OUT, 'meta.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    errors = [e for e in errors if 'localStorage' not in e]      # about:blank 上读不了 localStorage，不算
    print('页面报错：', errors or '没有')


if __name__ == '__main__':
    main()
