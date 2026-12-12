# -*- coding: utf-8 -*-
"""
「我的邀请人」（/inviter，2026-12-12）在本机看一遍：注册以后补填邀请人的 6 位 ID，只绑一次、不能改。
入口三处：网页「我的」页一行、大厅「旅行」页一行小字、安卓 / iOS「我的」页原生的一行（点进来就是这张网页，这里看不了原生那一行）。

  python deploy/inviter_web_check.py

页面用本机刚构建的 web/dist（先 cd web; npm run build），**接口全部是这个脚本里编的假数据，不连服务器**。
规矩本身（不能填自己、不能填自己邀请来的人、已经绑过不能改…）是服务器管的，测它的是 houduan/scripts/invite-bind-try.ts；
这里只看：页面把服务器说的话显示对了、发出去的请求对。截图存到 design/live/inviter-*.png（上面只有编的数据）。
"""
import json, os, sys
from urllib.parse import urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import invite_web_check as W  # noqa: E402  （ok、launch、ctx_of、no_overflow、png；它的 main 不会跑）
from playwright.sync_api import sync_playwright  # noqa: E402

ok, SITE, DIST, SHOTS = W.ok, W.SITE, W.DIST, W.SHOTS
LEADER = {'id': '2002', 'shortId': '268135', 'nickname': '阿杰', 'avatar': '/res/demo/avatar.png', 'isLeader': True}
FRIEND = {'id': '2003', 'shortId': '530271', 'nickname': '小林', 'avatar': '/res/demo/a.png', 'isLeader': False}
ME = {'id': '1001', 'shortId': '711888', 'nickname': '新来的', 'avatar': '/res/demo/me.png', 'gender': 2, 'age': 28, 'cityCode': '', 'cityName': '成都',
      'signature': '', 'isGuide': False, 'isLeader': False, 'profileDone': True, 'allowVideo': False}
LOGIN = "localStorage.setItem('pw_token', 'tk-fake'); sessionStorage.setItem('hn_hall_tab', 'trip');"


class Fake:
    """inviter: who I am bound to (None = nobody). old_server: the three new endpoints do not exist yet, /trip/home has no canBindInviter."""

    def __init__(self, inviter=None, old_server=False):
        self.inviter, self.old = inviter, old_server
        self.posts, self.gets = [], []

    def handle(self, route):
        req = route.request
        u = urlparse(req.url)
        if u.hostname != 'gphnai.com':
            return route.abort()
        if u.path.startswith('/res/'):
            return route.fulfill(status=200, content_type='image/png', body=W.png())
        if not u.path.startswith('/api/'):
            f = os.path.join(DIST, u.path.lstrip('/').replace('/', os.sep))
            return route.fulfill(path=f if (u.path not in ('', '/') and os.path.isfile(f)) else os.path.join(DIST, 'index.html'))
        api = u.path[len('/api'):]
        body = None
        if req.method != 'GET':
            try:
                body = json.loads(req.post_data or 'null')
            except Exception:
                body = '<不是 JSON>'
            self.posts.append((api, body))
        else:
            self.gets.append(api)

        def send(data, code=0, msg='ok', reason=None):
            j = {'code': code, 'msg': msg, 'data': data}
            if reason:
                j['reason'] = reason
            return route.fulfill(status=200, content_type='application/json; charset=utf-8', body=json.dumps(j, ensure_ascii=False))

        if api == '/auth/enter':
            return send({'registered': True, 'token': 'tk-fake', 'did': '9', 'user': ME, 'newDevices': []})
        if api == '/user/me':
            return send(ME)
        if api == '/ai-wallet':
            return send({'balance': '12.5'})
        if api == '/kyc/status':
            return send({'required': False, 'realname': True})
        if api == '/devices':
            return send({'devices': [{}], 'max': 5, 'realname': True})
        if api == '/trip/home':
            # No inviter → the default leader (someone else) is on top
            top = self.inviter if (self.inviter and self.inviter['isLeader']) else {'id': '2009', 'nickname': '默认领队老陈', 'avatar': ''}
            d = {'leader': {'id': top['id'], 'nickname': top['nickname'], 'avatar': top['avatar'], 'intro': '川西跑了 6 年', 'rank': 1, 'orders30': 3, 'trips': 0, 'self': False},
                 'trips': [], 'top': [{'id': top['id'], 'nickname': top['nickname'], 'avatar': ''}], 'leaders': 1}
            if not self.old:
                d['canBindInviter'] = self.inviter is None
            return send(d)
        if api.startswith('/trip/leader/'):
            return send({'leader': dict(LEADER, intro='川西跑了 6 年', rank=1, orders30=3, trips=0, self=False, mine=True), 'trips': []})
        if api.startswith('/app/invite/') and self.old and api.split('/')[3] in ('inviter', 'lookup', 'bind'):
            return send(None, 404, 'Cannot GET ' + api)
        if api == '/app/invite/inviter':
            return send({'bound': self.inviter is not None, 'inviter': self.inviter})
        if api.startswith('/app/invite/lookup/') or api == '/app/invite/bind':
            code = api.rsplit('/', 1)[1] if api.startswith('/app/invite/lookup/') else str((body or {}).get('code', ''))
            if self.inviter is not None:
                return send(None, 400, '你已经有邀请人了，不能更改', 'bound')
            if code == ME['shortId']:
                return send(None, 400, '不能填自己的 ID', 'self')
            if code == '400400':
                return send(None, 400, 'TA 是通过你（或你邀请的人）注册的，不能反过来绑定', 'loop')
            who = {LEADER['shortId']: LEADER, FRIEND['shortId']: FRIEND}.get(code)
            if not who:
                return send(None, 404, '没有找到这个 ID，请核对后再填', 'not_found')
            if api == '/app/invite/bind':
                self.inviter = who
                return send({'bound': True, 'inviter': who})
            return send(who)
        return send(None)

    def binds(self):
        return [x for x in self.posts if x[0] == '/app/invite/bind']


def open_page(b, errors, who, fake, path, init=''):
    c, P = W.ctx_of(b, errors, who, fake, init=LOGIN + init)
    P.goto(SITE + '/#' + path)
    return c, P


def main():
    if not os.path.isfile(os.path.join(DIST, 'index.html')):
        raise SystemExit('先 cd web; npm run build')
    print('本机 web/dist，接口全部是假数据（不连服务器）')
    os.makedirs(SHOTS, exist_ok=True)
    errors = []
    with sync_playwright() as p:
        b = W.launch(p)
        try:
            print('【1 还没有邀请人：填领队的 ID → 先看到是谁 → 确认 → 绑上】')
            f = Fake()
            c, P = open_page(b, errors, '没绑的人', f, '/inviter')
            P.wait_for_selector('[data-f=code]', timeout=15000)
            body = P.inner_text('body')
            ok('我的邀请人' in P.inner_text('.hn-nav') and '填 TA 的 6 位 ID' in body and '没有人介绍的话，不用填' in body and '没有任何费用往来' in body, '标题「我的邀请人」；说明：填 TA 的 6 位 ID；没人介绍不用填；没有费用往来', body[:200])
            ok(P.input_value('[data-f=code]') == '' and P.locator('[data-act=lookup]').is_disabled(), '输入框是空的，「查找」点不了')
            ok(W.no_overflow(P) == [], '360 宽没有横向溢出', W.no_overflow(P))
            P.screenshot(path=os.path.join(SHOTS, 'inviter-1-empty.png'))
            P.fill('[data-f=code]', '26a8 13')
            ok(P.input_value('[data-f=code]') == '26813' and P.locator('[data-act=lookup]').is_disabled(), '只收数字；不满 6 位「查找」还是点不了', P.input_value('[data-f=code]'))
            P.fill('[data-f=code]', '2681359')
            ok(P.input_value('[data-f=code]') == '268135' and P.locator('[data-act=lookup]').is_enabled(), '最多 6 位；满 6 位「查找」能点了')
            P.fill('[data-f=code]', '')
            P.fill('[data-f=code]', '邀请码 268135')
            ok(P.input_value('[data-f=code]') == '268135', '整段粘贴「邀请码 268135」：只留下 268135', P.input_value('[data-f=code]'))
            P.locator('[data-act=lookup]').click()
            P.wait_for_selector('[data-info=inviter-found]', timeout=8000)
            card = P.inner_text('[data-info=inviter-found]')
            ok('阿杰' in card and '认证领队' in card and 'ID 268135' in card and '只能绑定一次，绑定以后不能更改' in card, '查到了：阿杰、认证领队、ID 268135；按钮下面写着「只能绑定一次，绑定以后不能更改」', card)
            ok('TA 是领队：绑定以后，打开「旅行」，最上面一直是 TA 和 TA 的线路' in card, '对方是领队：多一句「旅行」页最上面一直是 TA')
            ok(f.binds() == [] and '/app/invite/lookup/268135' in f.gets, '到这里只是查，没有发绑定的请求', f.posts)
            ok(W.no_overflow(P) == [], '360 宽没有横向溢出', W.no_overflow(P))
            P.screenshot(path=os.path.join(SHOTS, 'inviter-2-found.png'))
            # Editing the ID after a lookup hides the card: what gets bound is always what is on screen
            P.fill('[data-f=code]', '26813')
            ok(P.locator('[data-info=inviter-found]').count() == 0, '查到以后又改了 ID：那张卡收起来（绑的一定是眼前看到的这个人）')
            P.fill('[data-f=code]', '268135')
            P.press('[data-f=code]', 'Enter')
            P.wait_for_selector('[data-info=inviter-found]', timeout=8000)
            P.locator('[data-act=bind]').click()
            P.wait_for_selector('[data-info=inviter-bound]', timeout=8000)
            ok(f.binds() == [('/app/invite/bind', {'code': '268135'})], '点「确认，TA 是我的邀请人」：发了一次绑定，带的是 268135', f.binds())
            bound = P.inner_text('body')
            ok('阿杰' in bound and '邀请人只绑定一次，不能更改' in bound and P.locator('[data-f=code]').count() == 0 and P.locator('[data-act=bind]').count() == 0, '绑上以后：显示邀请人是阿杰，写着不能更改，输入框和按钮都没了', bound[:200])
            ok(W.no_overflow(P) == [], '360 宽没有横向溢出', W.no_overflow(P))
            P.screenshot(path=os.path.join(SHOTS, 'inviter-3-bound.png'))
            P.locator('[data-act=leader-page]').click()
            P.wait_for_url('**/#/trip/leader/2002', timeout=8000)
            ok(True, '邀请人是领队：有「看 TA 的领队页和线路」，点了进他的领队页')
            c.close()

            print('【2 服务器不让绑的几种：照服务器说的显示，绑不上】')
            f = Fake()
            c, P = open_page(b, errors, '填错的人', f, '/inviter')
            P.wait_for_selector('[data-f=code]', timeout=15000)
            for code, say in (('711888', '不能填自己的 ID'), ('999999', '没有找到这个 ID，请核对后再填'), ('400400', 'TA 是通过你（或你邀请的人）注册的，不能反过来绑定')):
                P.fill('[data-f=code]', code)
                P.locator('[data-act=lookup]').click()
                P.wait_for_selector('[data-info=bind-err]', timeout=8000)
                ok(P.inner_text('[data-info=bind-err]') == say and P.locator('[data-act=bind]').count() == 0, '填 %s：红字「%s」，没有确认按钮' % (code, say), P.inner_text('[data-info=bind-err]'))
            P.screenshot(path=os.path.join(SHOTS, 'inviter-4-refused.png'))
            P.fill('[data-f=code]', '530271')
            ok(P.locator('[data-info=bind-err]').count() == 0, '改了 ID，红字收掉')
            P.locator('[data-act=lookup]').click()
            P.wait_for_selector('[data-info=inviter-found]', timeout=8000)
            card = P.inner_text('[data-info=inviter-found]')
            ok('小林' in card and '认证领队' not in card and '旅行' not in card, '对方不是领队：没有「认证领队」、没有旅行那一句', card)
            # Bound elsewhere in the meantime (another device): the server refuses, the page says so
            f.inviter = LEADER
            P.locator('[data-act=bind]').click()
            P.wait_for_selector('[data-info=bind-err]', timeout=8000)
            ok(P.inner_text('[data-info=bind-err]') == '你已经有邀请人了，不能更改', '查到以后、确认以前在别处已经绑了：服务器不让，红字「你已经有邀请人了，不能更改」', P.inner_text('[data-info=bind-err]'))
            ok(f.binds() == [('/app/invite/bind', {'code': '530271'})], '全程只发了这一次绑定', f.binds())
            c.close()

            print('【3 已经有邀请人的人打开】')
            f = Fake(inviter=FRIEND)
            c, P = open_page(b, errors, '绑过的人', f, '/inviter')
            P.wait_for_selector('[data-info=inviter-bound]', timeout=15000)
            body = P.inner_text('body')
            ok('小林' in body and 'ID 530271' in body and '不能更改' in body and P.locator('[data-f=code]').count() == 0, '只显示邀请人是谁，没有输入框', body[:160])
            ok(P.locator('[data-act=leader-page]').count() == 0 and '旅行' not in body, '邀请人不是领队：没有「看 TA 的领队页」，也不提旅行')
            wrote = [x for x in f.posts if x[0] != '/auth/enter']
            ok(wrote == [] and not any(g.startswith('/app/invite/lookup') for g in f.gets), '除了进入，没有发任何会改东西的请求，也没有去查谁', wrote)
            c.close()

            print('【4 这个浏览器 7 天内点过别人的推荐链接：ID 先填好】')
            f = Fake()
            c, P = open_page(b, errors, '点过链接的人', f, '/inviter', init="localStorage.setItem('hn_inviter', JSON.stringify({ code: '268135', at: Date.now() }));")
            P.wait_for_selector('[data-f=code]', timeout=15000)
            ok(P.input_value('[data-f=code]') == '268135' and P.locator('[data-info=inviter-found]').count() == 0 and f.binds() == [], '输入框里已经是 268135；不会自己去查、更不会自己绑，要他自己点')
            c.close()

            print('【5 入口：网页「我的」页】')
            f = Fake()
            c, P = open_page(b, errors, '我的页·没绑', f, '/me')
            P.wait_for_selector('.me-cell', timeout=15000)
            row = P.locator('.me-cell', has_text='我的邀请人')
            row.wait_for(state='visible', timeout=8000)
            P.wait_for_function("[...document.querySelectorAll('.me-cell')].some(e => e.innerText.includes('我的邀请人') && e.innerText.includes('去填写'))", timeout=8000)
            ok(True, '「我的」页有一行「我的邀请人」，没绑时右边写「去填写」')
            ok(P.locator('.me-cell', has_text='推荐链接和海报').count() == 1, '「推荐链接和海报」那一行还在')
            row.scroll_into_view_if_needed()
            P.screenshot(path=os.path.join(SHOTS, 'inviter-5-me.png'))
            row.click()
            P.wait_for_url('**/#/inviter', timeout=8000)
            P.wait_for_selector('[data-f=code]', timeout=8000)
            ok(True, '点了进「我的邀请人」')
            c.close()
            f = Fake(inviter=LEADER)
            c, P = open_page(b, errors, '我的页·绑过', f, '/me')
            P.wait_for_function("[...document.querySelectorAll('.me-cell')].some(e => e.innerText.includes('我的邀请人') && e.innerText.includes('阿杰'))", timeout=15000)
            ok(True, '绑过的人：那一行右边是邀请人的昵称「阿杰」')
            c.close()

            print('【6 入口：大厅「旅行」页】')
            f = Fake()
            c, P = open_page(b, errors, '旅行页·没绑', f, '/hall')
            P.wait_for_selector('[data-act=my-leader]', timeout=15000)
            line = P.locator('[data-act=bind-inviter]')
            ok(line.count() == 1 and line.inner_text().replace('\n', '') == '是领队邀请你来的？填 TA 的 ID', '没有邀请人：领队卡下面一行小字「是领队邀请你来的？填 TA 的 ID」', line.inner_text() if line.count() else '')
            ok('默认领队老陈' in P.inner_text('[data-act=my-leader]'), '这时最上面是默认领队')
            ok(W.no_overflow(P) == [], '360 宽没有横向溢出', W.no_overflow(P))
            P.screenshot(path=os.path.join(SHOTS, 'inviter-6-travel.png'))
            line.click()
            P.wait_for_url('**/#/inviter', timeout=8000)
            P.wait_for_selector('[data-f=code]', timeout=8000)
            P.fill('[data-f=code]', '268135')
            P.locator('[data-act=lookup]').click()
            P.locator('[data-act=bind]').click()
            P.wait_for_selector('[data-info=inviter-bound]', timeout=8000)
            P.locator('.hn-nav .hn-icbtn').click()
            P.wait_for_selector('[data-act=my-leader]', timeout=8000)
            P.wait_for_function("document.querySelector('[data-act=my-leader]').innerText.includes('阿杰')", timeout=8000)
            ok(P.locator('[data-act=bind-inviter]').count() == 0, '绑完点返回：回到「旅行」，最上面换成了阿杰，那行小字没了')
            c.close()

            print('【7 网页比后端先上线（服务器还没有这三个接口）】')
            f = Fake(old_server=True)
            c, P = open_page(b, errors, '老服务器', f, '/hall')
            P.wait_for_selector('[data-act=my-leader]', timeout=15000)
            ok(P.locator('[data-act=bind-inviter]').count() == 0, '「旅行」页不出那行小字，别的照常')
            P.goto(SITE + '/#/me')
            P.locator('.me-cell', has_text='我的邀请人').wait_for(state='visible', timeout=8000)
            P.wait_for_timeout(800)
            ok('去填写' not in P.locator('.me-cell', has_text='我的邀请人').inner_text(), '「我的」页那一行右边不写字，页面照常')
            P.goto(SITE + '/#/inviter')
            P.wait_for_function("document.body.innerText.includes('Cannot GET')", timeout=8000)
            ok(P.locator('[data-f=code]').count() == 0, '打开「我的邀请人」：显示服务器回的那句错，不出输入框，页面不白屏')
            c.close()
        finally:
            b.close()
    ok(not errors, '全程没有脚本报错', errors)
    print('\n%s' % ('全部通过' if W.fails == 0 else '有 %d 项没过' % W.fails))
    sys.exit(1 if W.fails else 0)


if __name__ == '__main__':
    main()
