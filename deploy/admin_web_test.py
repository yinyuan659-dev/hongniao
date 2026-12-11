# -*- coding: utf-8 -*-
"""
平台后台网页（仓库里的 admin/，线上 https://gphnai.com/admin/）的实测（2026-12-02）：电脑宽屏，真的点一遍各页。

  python deploy/admin_web_test.py            测本机刚构建的 admin/dist（页面文件用本机的，接口连服务器）
  python deploy/admin_web_test.py live       测已经部署到服务器上的后台网页

先设好 $env:HN_PW 和 $env:PYTHONIOENCODING='utf-8'；本机模式要先 cd admin; npm run build。截图存到 design/live/admin-*.png。

管理员密码和登录令牌不进这台电脑：浏览器里发出去的后台接口请求在这里被截住，交给一条 SSH 连接上的小脚本
（group_live_test.AdminSession，它在服务器上登录后台、拿着令牌）去调，再把结果还给页面。
所以页面上的「登录」这一步是假的（填什么密码都算过）；真的登录只试一次「不存在的账号」，看页面显示服务器给的那句话。

会改的东西（都改回去）：自测门槛号（878277）的「显示在广场」开一下再关；追加一个违法有害词「自测后台词」再删掉。
别的只看不改：不封号、不审线路、不下架、不关群、不处理举报、不改设置。
"""
import io, json, os, sys
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import group_live_test as T  # noqa: E402  （AdminSession、call；它的 main 不会跑）

ROOT = os.path.dirname(HERE)
DIST = os.path.join(ROOT, 'admin', 'dist')
SHOTS = os.path.join(ROOT, 'design', 'live')
SITE = 'https://gphnai.com'
LIVE = len(sys.argv) > 1 and sys.argv[1] == 'live'
GATE_NAME, GATE_SID = '自测门槛号', '878277'
WORD = '自测后台词'
fails = 0


def ok(cond, label, detail=''):
    global fails
    if not cond:
        fails += 1
    print(('  ✓ ' if cond else '  ✗ ') + label + (('  ← ' + str(detail)[:300]) if (detail != '' and not cond) else ''))
    return cond


def launch(p):
    args = ['--no-proxy-server', '--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable']
    for ch in ('msedge', 'chrome'):
        try:
            return p.chromium.launch(channel=ch, headless=True, args=args), ch
        except Exception:
            continue
    raise SystemExit('没找到 Edge 也没找到 Chrome')


def main():
    admin = T.AdminSession()
    calls = []

    def api_route(route):
        """后台接口：交给服务器上那条已经登录的连接去调"""
        req = route.request
        u = urlparse(req.url)
        path = u.path[len('/api/admin'):] + (('?' + u.query) if u.query else '')
        body = None
        if req.post_data:
            try:
                body = json.loads(req.post_data)
            except Exception:
                body = None
        if u.path == '/api/admin/login':
            if (body or {}).get('username') != 'admin':
                return route.continue_()          # 不存在的账号：真的发给服务器，看页面怎么显示报错
            return route.fulfill(status=200, content_type='application/json', body=json.dumps({'code': 0, 'msg': 'ok', 'data': {'token': 'held-on-server'}}))
        r = admin.call(req.method, path, body)
        calls.append('%s %s' % (req.method, path.split('?')[0]))
        if isinstance(r, dict) and list(r.keys()) == ['error']:
            return route.fulfill(status=200, content_type='application/json', body=json.dumps({'code': 400, 'msg': str(r['error']), 'data': None}, ensure_ascii=False))
        return route.fulfill(status=200, content_type='application/json', body=json.dumps({'code': 0, 'msg': 'ok', 'data': r}, ensure_ascii=False))

    def local_route(route):
        u = urlparse(route.request.url)
        rel = u.path[len('/admin/'):]
        f = os.path.join(DIST, rel.replace('/', os.sep)) if rel and '.' in rel.split('/')[-1] else os.path.join(DIST, 'index.html')
        return route.fulfill(path=f) if os.path.isfile(f) else route.fulfill(status=404, body='not found')

    def gate_hidden():
        rows = (admin.call('GET', '/users?cat=all&keyword=' + GATE_SID) or {}).get('list') or []
        return rows[0].get('hidden') if rows else None

    errors = []
    try:
        print('服务器上的后台网页' if LIVE else '本机 admin/dist（接口连服务器）')
        r = T.call('/admin/moments')
        ok(r.get('code') == 401, '没登录调后台接口是 401', r)
        hidden0 = gate_hidden()
        extra0 = list((admin.call('GET', '/badwords') or {}).get('extra') or [])
        kyc0 = (admin.call('GET', '/kyc/config') or {}).get('required')
        with sync_playwright() as p:
            b, ch = launch(p)
            print('浏览器：%s' % ch)
            try:
                ctx = b.new_context(viewport={'width': 1440, 'height': 900}, locale='zh-CN')
                ctx.route('**/api/admin/**', api_route)
                if not LIVE:
                    ctx.route(SITE + '/admin/**', local_route)
                P = ctx.new_page()
                P.on('pageerror', lambda e: errors.append(str(e)[:200]))

                def go(page, wait_text=None):
                    P.evaluate('h => { location.hash = h }', '#/' + page)
                    if wait_text:
                        P.get_by_text(wait_text, exact=False).first.wait_for(state='visible', timeout=20000)
                    P.wait_for_timeout(500)

                def rows():
                    return P.locator('.page > .card table tbody tr').count()

                def wait_rows(n=1, timeout=20000):
                    try:
                        P.wait_for_function('n => document.querySelectorAll(".page > .card table tbody tr").length >= n', arg=n, timeout=timeout)
                        return True
                    except Exception:
                        return False

                def overflow():
                    return P.evaluate("() => document.documentElement.scrollWidth - document.documentElement.clientWidth")

                print('【1 登录】')
                resp = P.goto(SITE + '/admin/')
                ok(resp.status == 200 and '管理后台' in P.title(), '打得开，标题是「一线牵 · 管理后台」', (resp.status, P.title()))
                if LIVE:
                    h = resp.headers
                    ok('noindex' in h.get('x-robots-tag', '') and h.get('x-frame-options', '').upper() == 'DENY', '响应头：不让搜索引擎收录、不让别的网站嵌进去', {k: h.get(k) for k in ('x-robots-tag', 'x-frame-options')})
                else:
                    js = [s for s in P.evaluate("[...document.scripts].map(s => s.src)") if '/assets/' in s]
                    ok(js and os.path.basename(urlparse(js[0]).path) in os.listdir(os.path.join(DIST, 'assets')), '页面跑的是本机刚构建的那一份', js)
                ok(P.locator('.login-box').count() == 1 and P.locator('.shell').count() == 0, '没登录时只有登录框')
                P.locator('.login-box input').nth(0).fill('nobody-selftest')
                P.locator('.login-box input').nth(1).fill('wrong-password')
                P.locator('.login-box .btn').click()
                P.locator('.login-box .err', has_text='账号或密码错误').wait_for(state='visible', timeout=15000)
                ok(True, '账号不对：页面显示服务器给的「账号或密码错误」（这一次是真的发给了服务器）')
                P.screenshot(path=os.path.join(SHOTS, 'admin-0-login.png'))
                P.locator('.login-box input').nth(0).fill('admin')
                P.locator('.login-box input').nth(1).fill('x')
                P.locator('.login-box .btn').click()
                P.locator('.shell .side').wait_for(state='visible', timeout=15000)
                menu = P.locator('.side .item').all_inner_texts()
                ok([m.split('\n')[0] for m in menu] == ['用户列表', '举报处理', '动态', '线路审核', '相亲活动', '群聊', '订单', '收款码审核', '操作日志', '违法有害词', '开关与参数', 'App 版本'], '登录后左边是分级菜单（6 组 12 项）', menu)
                ok(P.evaluate("sessionStorage.getItem('hn_admin_token')") == 'held-on-server' and P.evaluate("localStorage.length") == 0, '登录状态只放在这个标签页里（不写进浏览器的长期存储）')

                print('【2 用户列表】')
                ok(wait_rows(5), '默认「正常」这一类有用户', rows())
                body = P.inner_text('.page')
                ok(GATE_NAME in body and '测试·小林' in body and '真人认证' in body and '没认证' in body, '看得到测试号和门槛号，有「真人认证 / 没认证」小标')
                tabs = P.locator('.tabs span').all_inner_texts()
                ok(len(tabs) == 7 and all(any(c.isdigit() for c in t) for t in tabs), '七个分类都带数量', tabs)
                ok(overflow() <= 0, '1440 宽没有横向溢出', overflow())
                P.screenshot(path=os.path.join(SHOTS, 'admin-1-users.png'))
                row = P.locator('.page > .card table tbody tr', has_text=GATE_NAME).first
                ok('不在广场' in row.inner_text() and '0.00' in row.inner_text(), '门槛号那一行：不在广场、牵豆 0.00', row.inner_text())
                row.locator('button', has_text='操作').click()
                P.locator('.drawer h2', has_text=GATE_NAME).wait_for(state='visible', timeout=8000)
                sw = P.locator('.drawer .row', has_text='显示在广场').locator('.sw')
                ok('on' not in (sw.get_attribute('class') or '').split(), '「操作」里「显示在广场」是关着的')
                P.screenshot(path=os.path.join(SHOTS, 'admin-2-user-ops.png'))
                sw.click()
                P.locator('.toast', has_text='已显示在广场').wait_for(state='visible', timeout=10000)
                P.wait_for_timeout(1500)
                ok(gate_hidden() is False, '点一下开关：服务器上马上变成显示在广场')
                sw = P.locator('.drawer .row', has_text='显示在广场').locator('.sw')
                ok('on' in (sw.get_attribute('class') or '').split(), '开关跟着变成开的（列表重新取过了）')
                sw.click()
                P.locator('.toast', has_text='已从广场拿掉').wait_for(state='visible', timeout=10000)
                P.wait_for_timeout(1500)
                ok(gate_hidden() is True, '再点一下：改回不在广场')
                for label in ('封禁', '设为领队', '返佣比例', '加牵豆'):
                    ok(P.locator('.drawer .row', has_text=label).count() >= 1, '「操作」里有「%s」' % label)
                P.locator('.drawer .row', has_text='封禁').locator('.sw').click()
                P.locator('.dialog h3', has_text='封禁').wait_for(state='visible', timeout=5000)
                ok('登录不了' in P.inner_text('.dialog'), '点封禁先问一句')
                P.locator('.dialog .btn.ghost', has_text='取消').click()
                P.wait_for_timeout(300)
                ok(P.locator('.dialog').count() == 0, '点取消：什么都没发生')
                P.locator('.drawer-hd .btn', has_text='关闭').click()
                box = P.locator('.bar input.inp')
                box.fill('997353')
                box.press('Enter')
                P.wait_for_function('() => { const r = document.querySelectorAll(".page > .card table tbody tr"); return r.length === 1 && r[0].innerText.includes("测试·小林"); }', timeout=20000)
                ok('真人认证' in P.inner_text('.page > .card table tbody'), '搜 6 位 ID：只剩女测试号一行，带「真人认证」')

                print('【3 线路审核】')
                go('trips', '线路审核')
                P.locator('.tabs span', has_text='全部').click()
                if wait_rows(1, 12000):
                    P.locator('.page > .card table tbody tr').first.locator('button').click()
                    P.locator('.drawer .kv').wait_for(state='visible', timeout=8000)
                    t = P.inner_text('.drawer')
                    ok(all(k in t for k in ('标题', '出发日期', '行程', '费用说明', '看带队视频')), '点开一条线路：各项都摆出来了，视频能点开')
                    P.screenshot(path=os.path.join(SHOTS, 'admin-3-trip.png'))
                    P.locator('.drawer-hd .btn', has_text='关闭').click()
                else:
                    ok('这里现在没有内容' in P.inner_text('.page'), '现在一条线路都没有（显示空的提示）')

                print('【4 相亲活动】')
                go('events', '相亲活动')
                P.locator('.tabs span', has_text='全部').click()
                P.wait_for_timeout(2500)
                ok(P.locator('.state.bad').count() == 0 and (rows() > 0 or '这里现在没有内容' in P.inner_text('.page')), '列表取得到（有活动或者是空的提示）', P.inner_text('.page')[-200:])

                print('【5 群聊】')
                go('groups', '群聊')
                P.locator('.tabs span', has_text='全部').click()
                if wait_rows(1, 12000):
                    P.locator('.page > .card table tbody tr').first.locator('button', has_text='看').click()
                    P.locator('.drawer .card-hd', has_text='聊天记录').wait_for(state='visible', timeout=10000)
                    P.wait_for_function('() => document.querySelectorAll(".drawer table tbody tr").length >= 1', timeout=15000)
                    ok('群主' in P.inner_text('.drawer'), '点开一个群：有成员（标了群主）、有聊天记录那一块')
                    P.wait_for_timeout(1500)
                    P.screenshot(path=os.path.join(SHOTS, 'admin-4-group.png'))
                    P.locator('.drawer-hd .btn', has_text='关闭').click()
                else:
                    ok('这里现在没有内容' in P.inner_text('.page'), '现在一个群都没有（显示空的提示）')

                print('【6 举报处理】')
                go('reports', '举报处理')
                P.locator('.tabs span', has_text='全部').click()
                P.wait_for_timeout(2500)
                ok(P.locator('.state.bad').count() == 0 and (rows() > 0 or '这里现在没有内容' in P.inner_text('.page')), '列表取得到', P.inner_text('.page')[-200:])
                if rows() > 0:
                    ok(any(k in P.inner_text('.page > .card table tbody') for k in ('一条消息', '一个群', '一条动态', '一个人', '一个相亲活动')), '每条写着举报的是什么')
                P.screenshot(path=os.path.join(SHOTS, 'admin-5-reports.png'))

                print('【7 动态】')
                go('moments', '动态')
                ok(wait_rows(1), '有动态', rows())
                ok('已隐藏' in P.inner_text('.page') or '正常' in P.inner_text('.page'), '每条有状态（正常 / 已隐藏）')
                P.screenshot(path=os.path.join(SHOTS, 'admin-6-moments.png'))

                print('【8 操作日志】')
                go('logs', '操作日志')
                ok(wait_rows(20), '有日志（至少 20 条）', rows())
                t = P.inner_text('.page > .card table tbody tr:first-child')
                ok('120.55.59.158:443' in t, '第一条：服务器地址有值', t)
                P.locator('.bar select').select_option('block.')
                P.wait_for_function('() => { const r = [...document.querySelectorAll(".page > .card table tbody tr")]; return r.length > 0 && r.every(x => x.innerText.includes("block.")); }', timeout=20000)
                ok('已拦下' in P.inner_text('.page > .card table tbody'), '只看「被拦下的违规内容」：每条都是 block.，写着「已拦下」和命中的词')
                P.screenshot(path=os.path.join(SHOTS, 'admin-7-logs.png'))
                go('logs?user=997353', '操作日志')
                ok(wait_rows(1) and P.locator('.bar input').first.input_value() == '997353', '带着账号进来（从用户的「操作」里点「看他的操作日志」就是这样）：条件已经填好')
                P.wait_for_timeout(1500)
                ok(all('997353' in x for x in P.locator('.page > .card table tbody tr').all_inner_texts()), '每一条都是这个账号的')

                print('【9 违法有害词】')
                go('badwords', '平台追加的词')
                P.wait_for_timeout(1500)
                ta = P.locator('textarea')
                ok(ta.input_value().split('\n') == extra0 or (ta.input_value() == '' and not extra0), '左边是现在追加的词（%d 个）' % len(extra0), ta.input_value()[:80])
                ok(P.locator('.card-bd .btn', has_text='保存').is_disabled(), '没改的时候「保存」点不了')
                ta.fill('\n'.join(extra0 + [WORD]))
                P.locator('.card-bd .btn', has_text='保存').click()
                P.locator('.toast', has_text='存好了').wait_for(state='visible', timeout=10000)
                ok(WORD in ((admin.call('GET', '/badwords') or {}).get('extra') or []), '加一个词、点保存：服务器上有了')
                ta.fill('\n'.join(extra0))
                P.locator('.card-bd .btn', has_text='保存').click()
                P.wait_for_timeout(2500)
                ok(((admin.call('GET', '/badwords') or {}).get('extra') or []) == extra0, '删掉、点保存：和原来一样了')
                P.screenshot(path=os.path.join(SHOTS, 'admin-8-badwords.png'))

                print('【10 开关与参数、App 版本】')
                go('settings', '必须先做真人认证才能发言')
                P.wait_for_function('() => document.querySelectorAll(".page .sw").length >= 2', timeout=20000)
                sw = P.locator('.row', has_text='必须先做真人认证才能发言').locator('.sw')
                ok(('on' in (sw.get_attribute('class') or '').split()) == bool(kyc0), '「必须先认证」开关和服务器上的一致（现在是%s）' % ('开' if kyc0 else '关'))
                t = P.inner_text('.page')
                ok(all(k in t for k in ('每天推荐几位', '视频见面每分钟多少牵豆', '默认返佣比例', '通话画质')), '各项都在')
                if kyc0:
                    sw.click()
                    P.locator('.dialog h3', has_text='关掉「必须先认证」').wait_for(state='visible', timeout=5000)
                    ok('安全评估' in P.inner_text('.dialog'), '要关「必须先认证」时先问一句，提醒和安全评估报告对不上')
                    P.locator('.dialog .btn.ghost', has_text='取消').click()
                    P.wait_for_timeout(400)
                    ok((admin.call('GET', '/kyc/config') or {}).get('required') is True, '点了取消：开关没动')
                ok(overflow() <= 0, '这一页 1440 宽没有横向溢出', overflow())
                P.screenshot(path=os.path.join(SHOTS, 'admin-9-settings.png'))
                go('versions', 'App 版本')
                P.wait_for_function('() => document.querySelectorAll(".page .card").length >= 2', timeout=20000)
                ok('安卓' in P.inner_text('.page') and 'iPhone' in P.inner_text('.page'), '安卓、iPhone 各一张卡')

                print('【11 窄一点的电脑屏幕（1280 宽）】')
                P.set_viewport_size({'width': 1280, 'height': 800})
                go('users', '用户列表')
                wait_rows(3)
                ok(overflow() <= 0, '用户列表 1280 宽没有横向溢出', overflow())
                go('logs', '操作日志')
                wait_rows(5)
                ok(overflow() <= 0, '操作日志 1280 宽没有横向溢出', overflow())
                ctx.close()
            finally:
                b.close()
        ok(not errors, '全程没有脚本报错', errors)
        bad = [c for c in calls if c.startswith(('POST', 'PUT')) and not any(k in c for k in ('/hidden', '/badwords'))]
        ok(not bad, '全程发出去的「会改东西」的请求只有：门槛号的显示在广场、追加词', bad)

        print('【收尾】')
        ok(gate_hidden() == hidden0, '门槛号的「显示在广场」和测试前一样')
        ok(((admin.call('GET', '/badwords') or {}).get('extra') or []) == extra0, '追加的词和测试前一样')
        ok((admin.call('GET', '/kyc/config') or {}).get('required') == kyc0, '「必须先认证」开关和测试前一样')
    finally:
        admin.close()
    print('\n%s' % ('全部通过' if fails == 0 else '有 %d 项没过' % fails))
    sys.exit(1 if fails else 0)


if __name__ == '__main__':
    main()
