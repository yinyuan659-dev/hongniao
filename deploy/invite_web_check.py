# -*- coding: utf-8 -*-
"""
推荐链接这条路在本机看一遍（2026-12-12）：从 /t/?u=6 位 ID 进来 → 注册页顶上写着是谁邀请的 → 注册时把这个 ID 交给服务器；
「推荐链接和海报」页（领队后台的「分享链接和海报」也是它）的新文案。

  python deploy/invite_web_check.py

页面用本机刚构建的 web/dist（先 cd web; npm run build），**接口全部是这个脚本里编的假数据，不连服务器**：
只能说明页面显示得对、发出去的请求对；服务器真的把新用户记到推荐人名下（user.inviter_id）要部署以后在服务器上测。
截图存到 design/live/invite-*.png（上面只有编的数据）。
"""
import io, json, os, sys
from urllib.parse import urlparse
from PIL import Image
from playwright.sync_api import sync_playwright

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DIST = os.path.join(ROOT, 'web', 'dist')
SHOTS = os.path.join(ROOT, 'design', 'live')
SITE = 'https://gphnai.com'
CODE = '268135'
LINK = SITE + '/t/?u=' + CODE
OLD = ('收入', '算钱', '价格', '评分', '成为好友', '专属名片', '邀请名片', 'yyheart')
fails = 0


def ok(cond, label, detail=''):
    global fails
    if not cond:
        fails += 1
    print(('  ✓ ' if cond else '  ✗ ') + label + (('  ← ' + str(detail)[:300]) if (detail != '' and not cond) else ''))
    return cond


def png(color=(230, 120, 60)):
    b = io.BytesIO()
    Image.new('RGB', (200, 200), color).save(b, 'PNG')
    return b.getvalue()


class Fake:
    def __init__(self, registered=False, leader=False):
        self.registered, self.leader = registered, leader
        self.posts, self.gets = [], []

    def me(self):
        return {'id': '2002' if self.leader else '1001', 'shortId': CODE if self.leader else '530271', 'nickname': '阿杰' if self.leader else '小林',
                'avatar': '/res/demo/avatar.png', 'gender': 1 if self.leader else 2, 'age': 30, 'cityCode': '', 'cityName': '成都', 'signature': '', 'isGuide': False, 'isLeader': self.leader}

    def handle(self, route):
        req = route.request
        u = urlparse(req.url)
        if u.hostname != 'gphnai.com':
            return route.abort()
        if u.path.startswith('/res/'):
            return route.fulfill(status=200, content_type='image/png', body=png())
        if not u.path.startswith('/api/'):
            # 和线上的 nginx 一样：找不到文件就回 index.html（/t/ 就是这样落到网页上的）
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

        def send(data, code=0, msg='ok'):
            return route.fulfill(status=200, content_type='application/json; charset=utf-8', body=json.dumps({'code': code, 'msg': msg, 'data': data}, ensure_ascii=False))

        if api == '/auth/enter':
            return send({'registered': True, 'token': 'tk-fake', 'did': '9', 'user': self.me(), 'newDevices': []} if self.registered else {'registered': False})
        if api == '/user/me':
            return send(self.me())
        if api == '/app/invite/card/' + CODE:
            return send({'id': '2002', 'shortId': CODE, 'nickname': '阿杰', 'avatar': '/res/demo/avatar.png', 'gender': 1})
        if api.startswith('/app/invite/card/'):
            return send(None, 404, '用户不存在')
        if api == '/app/invite/click':
            return send({'ok': True})
        if api == '/upload/avatar':
            return send({'url': '/res/hongniang/avatar/new.jpg'})
        if api == '/auth/register':
            self.registered = True
            # 故意带上 inviter：老页面会因此跳去邀请人的主页（/u/2002），新页面不该跳
            return send({'registered': True, 'token': 'tk-new', 'did': '10', 'user': dict(self.me(), id='3003', nickname=body.get('nickname')), 'inviter': {'id': '2002', 'nickname': '阿杰', 'avatar': '', 'gender': 1}})
        if api == '/app/invite/mine':
            return send({'code': CODE, 'link': LINK, 'clicks30d': 132, 'invited': 86, 'recent': [{'id': '1001', 'nickname': '小林', 'avatar': '/res/demo/a.png', 'gender': 2, 'createdAt': '2026-12-10T02:00:00.000Z'}]})
        return send(None)


def launch(p):
    for ch in ('msedge', 'chrome'):
        try:
            return p.chromium.launch(channel=ch, headless=True, args=['--no-proxy-server'])
        except Exception:
            continue
    raise SystemExit('没找到 Edge 也没找到 Chrome')


def ctx_of(b, errors, who, fake, init=None):
    c = b.new_context(viewport={'width': 360, 'height': 780}, device_scale_factor=2, is_mobile=True, locale='zh-CN')
    c.add_init_script("window.WebSocket = class { constructor() { this.readyState = 0; } send() {} close() {} addEventListener() {} };" + (init or ''))
    c.route('**/*', fake.handle)
    P = c.new_page()
    P.on('pageerror', lambda e: errors.append('%s: %s' % (who, str(e)[:160])))
    return c, P


def no_overflow(P):
    return P.evaluate("""() => { const w = document.documentElement.clientWidth;
      return [...document.querySelectorAll('body *')].filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.right > w + 0.5 || r.left < -0.5); }).map(e => e.className || e.tagName).slice(0, 5); }""")


def fill_and_submit(P):
    P.set_input_files('input[type=file]', {'name': 'a.png', 'mimeType': 'image/png', 'buffer': png((90, 150, 220))})
    P.wait_for_selector('.avatar img')
    P.fill('input.input', '新来的')
    P.locator('.input.row').click()
    P.locator('.sheet .accent').click()
    P.locator('span', has_text='男').first.click()
    P.locator('button.btn').click()


def main():
    if not os.path.isfile(os.path.join(DIST, 'index.html')):
        raise SystemExit('先 cd web; npm run build')
    print('本机 web/dist，接口全部是假数据（不连服务器）')
    os.makedirs(SHOTS, exist_ok=True)
    errors = []
    with sync_playwright() as p:
        b = launch(p)
        try:
            print('【1 没注册过的人打开领队发的链接 /t/?u=%s】' % CODE)
            f = Fake()
            c, P = ctx_of(b, errors, '新客人', f)
            P.goto(LINK)
            P.wait_for_url('**/#/register', timeout=15000)
            ok(P.url == SITE + '/#/register', '直接到了注册页，网址上不再带 /t/?u=', P.url)
            P.wait_for_selector('[data-info=inviter]', timeout=8000)
            ban = P.inner_text('[data-info=inviter]')
            ok('阿杰 邀请你来一线牵' in ban and '只绑定一次' in ban, '注册页顶上写着「阿杰 邀请你来一线牵」「TA 就是你的推荐人（只绑定一次）」', ban)
            ok(P.locator('[data-info=inviter] img').evaluate("e => e.complete && e.naturalWidth > 0 && new URL(e.src).hostname === 'gphnai.com'"), '邀请人的头像显示出来了，地址是自己的域名')
            ok(P.locator('[data-info=inviter] a').get_attribute('href') == '/welcome.html', '旁边有一个「先看看介绍」，去介绍页')
            clicks = [x for x in f.posts if x[0] == '/app/invite/click']
            ok(clicks == [('/app/invite/click', {'code': CODE})], '给邀请人记了一次「被打开」，只记了一次', clicks)
            ok(json.loads(P.evaluate("localStorage.getItem('hn_inviter')") or '{}').get('code') == CODE, '邀请人的 ID 记在了这个浏览器里')
            ok(no_overflow(P) == [], '360 宽没有横向溢出', no_overflow(P))
            P.screenshot(path=os.path.join(SHOTS, 'invite-1-register.png'))

            # 先去介绍页看看，再点「进入网页版」回来：邀请还在
            P.locator('[data-info=inviter] a').click()
            P.wait_for_url('**/welcome.html', timeout=10000)
            P.locator('a', has_text='进入网页版').first.click()
            P.wait_for_url('**/#/register', timeout=15000)
            P.wait_for_selector('[data-info=inviter]', timeout=8000)
            ok('阿杰' in P.inner_text('[data-info=inviter]'), '去介绍页转一圈、点「进入网页版」回来：还写着是阿杰邀请的')

            fill_and_submit(P)
            P.wait_for_url('**/#/interview', timeout=15000)
            reg = [x[1] for x in f.posts if x[0] == '/auth/register']
            ok(len(reg) == 1 and reg[0].get('inviteCode') == CODE and reg[0].get('nickname') == '新来的' and reg[0].get('gender') == 1 and reg[0].get('age'), '注册时交给服务器的东西里带着 inviteCode = %s' % CODE, reg)
            ok(P.url.endswith('/#/interview') and '/u/' not in P.url, '注册完去 AI 红娘的资料收集，不再跳去邀请人的主页', P.url)
            ok(P.evaluate("localStorage.getItem('hn_inviter')") is None, '注册完，浏览器里记着的那个 ID 清掉了')
            c.close()

            print('【2 没有邀请，自己来注册】')
            f = Fake()
            c, P = ctx_of(b, errors, '自己来的', f)
            P.goto(SITE + '/#/start')
            P.wait_for_url('**/#/register', timeout=15000)
            P.wait_for_timeout(600)
            ok(P.locator('[data-info=inviter]').count() == 0 and not any(g.startswith('/app/invite/') for g in f.gets) and not any(x[0].startswith('/app/invite/') for x in f.posts), '注册页上没有邀请那一行，也不去问邀请的接口（和以前一样）')
            P.screenshot(path=os.path.join(SHOTS, 'invite-2-register-plain.png'))
            fill_and_submit(P)
            P.wait_for_url('**/#/interview', timeout=15000)
            reg = [x[1] for x in f.posts if x[0] == '/auth/register']
            ok(len(reg) == 1 and 'inviteCode' not in reg[0], '注册时交给服务器的东西里没有 inviteCode', reg)
            c.close()

            print('【3 链接不对 / 邀请人不存在 / 已经注册过的人】')
            f = Fake()
            c, P = ctx_of(b, errors, 'ID 不对', f)
            P.goto(SITE + '/t/?u=abc123')
            P.wait_for_url('**/welcome.html', timeout=15000)
            inv = [x for x in f.posts if x[0].startswith('/app/invite/')] + [g for g in f.gets if g.startswith('/app/invite/')]
            ok(P.evaluate("localStorage.getItem('hn_inviter')") is None and inv == [], '?u= 后面不是 6 位数字：不记、不发邀请的请求，和打开首页一样去介绍页', inv)
            c.close()
            f = Fake()
            c, P = ctx_of(b, errors, '人不存在', f)
            P.goto(SITE + '/t/?u=999999')
            P.wait_for_url('**/#/register', timeout=15000)
            P.wait_for_timeout(800)
            ok(P.locator('[data-info=inviter]').count() == 0 and P.locator('button.btn').is_enabled(), '6 位数字但查不到这个人：注册页不显示邀请那一行，照常能注册')
            c.close()
            f = Fake(registered=True)
            c, P = ctx_of(b, errors, '老用户', f)
            P.goto(LINK)
            P.wait_for_url('**/#/plaza', timeout=15000)
            ok(not any(x[0] == '/auth/register' for x in f.posts), '已经注册过的设备打开别人的链接：直接进广场，不会重新注册、不会改绑', P.url)
            c.close()

            print('【4 「推荐链接和海报」页：领队看到的】')
            f = Fake(registered=True, leader=True)
            c, P = ctx_of(b, errors, '领队', f, init="localStorage.setItem('pw_token', 'tk-fake'); window.__shared = []; navigator.share = (d) => { window.__shared.push(d.text); return Promise.resolve(); };")
            P.goto(SITE + '/#/invite-card')
            P.wait_for_selector('[data-info=invite-desc]', timeout=15000)
            P.wait_for_function("!!document.querySelector('.card img[src^=\"data:image\"]')", timeout=8000)
            body = P.inner_text('body')
            ok('推荐链接和海报' in P.inner_text('.navbar') and '一线牵 · 推荐名片' in body and '邀请码 %s' % CODE in body, '标题「推荐链接和海报」，名片上写着「一线牵 · 推荐名片」和邀请码', body[:120])
            d = P.inner_text('[data-info=invite-desc]')
            ok('发给身边单身的朋友' in d and '只绑定一次，以后不变' in d and '和你没有任何费用往来' in d, '说明：发给身边单身的朋友；从这里注册就算你推荐的，只绑定一次；和你没有费用往来', d)
            ok('你是领队：从这里注册的人，打开「旅行」，最上面一直是你和你的新线路' in d, '领队多一句：从这里注册的人，「旅行」最上面一直是你和你的新线路', d)
            ok('还在开发，现在还没有开始发放' in P.inner_text('[data-info=invite-reward]'), '写明推荐奖励还在开发、还没有开始发放')
            hint = P.inner_text('[data-info=invite-app-hint]')
            ok('直接装 App 注册' in hint and '「大厅 → 旅行」' in hint and '填 TA 的 ID' in hint and ('邀请码 %s' % CODE) in hint, '按钮下面一句：朋友直接装 App 注册的，让 TA 到「大厅 → 旅行」点「填 TA 的 ID」填你的邀请码 %s' % CODE, hint)
            ok('通过我注册' in body and '30 天内被打开' in body and '132' in body and '86' in body and '通过我注册的人' in body and '小林' in body, '两个数：30 天内被打开 132、通过我注册 86；下面列着通过我注册的人')
            ok(not [w for w in OLD if w in body], '页面上没有老项目的字（收入、算钱、价格、评分、成为好友、专属名片…）', [w for w in OLD if w in body])
            ok(P.locator('.card .avatar img').first.evaluate("e => e.complete && e.naturalWidth > 0 && new URL(e.src).hostname === 'gphnai.com'"), '自己的头像显示出来了（原来指着老域名，是裂的）')
            ok(LINK.replace('https://', '') in body, '链接是 gphnai.com/t/?u=%s' % CODE)
            ok(no_overflow(P) == [], '360 宽没有横向溢出', no_overflow(P))
            P.screenshot(path=os.path.join(SHOTS, 'invite-3-card-leader.png'), full_page=True)
            P.locator('button', has_text='分享链接').click()
            P.wait_for_function('window.__shared.length > 0', timeout=5000)
            sh = P.evaluate('window.__shared')[0]
            ok(sh == '我在一线牵上带队旅行，这里也能相亲。从这个链接注册，就能看到我的线路：' + LINK, '点「分享链接」带出去的话（领队版）', sh)
            c.close()

            print('【5 「推荐链接和海报」页：普通用户看到的】')
            f = Fake(registered=True, leader=False)
            c, P = ctx_of(b, errors, '普通用户', f, init="localStorage.setItem('pw_token', 'tk-fake'); window.__shared = []; navigator.share = (d) => { window.__shared.push(d.text); return Promise.resolve(); };")
            P.goto(SITE + '/#/invite-card')
            P.wait_for_selector('[data-info=invite-desc]', timeout=15000)
            d = P.inner_text('[data-info=invite-desc]')
            ok('发给身边单身的朋友' in d and '领队' not in d, '说明里没有领队那一句', d)
            P.locator('button', has_text='分享链接').click()
            P.wait_for_function('window.__shared.length > 0', timeout=5000)
            sh = P.evaluate('window.__shared')[0]
            ok(sh.startswith('我在用一线牵相亲：AI 红娘帮忙整理相亲画像，条件对上了才推荐，相亲本身不收钱。从这个链接注册：') and sh.endswith(LINK), '点「分享链接」带出去的话（普通版）', sh)
            ok(not [w for w in OLD if w in P.inner_text('body') + sh], '没有老项目的字')
            P.screenshot(path=os.path.join(SHOTS, 'invite-4-card-user.png'), full_page=True)
            c.close()
        finally:
            b.close()
    ok(not errors, '全程没有脚本报错', errors)
    print('\n%s' % ('全部通过' if fails == 0 else '有 %d 项没过' % fails))
    sys.exit(1 if fails else 0)


if __name__ == '__main__':
    main()
