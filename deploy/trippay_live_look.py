# -*- coding: utf-8 -*-
"""
支付第 2 步部署以后：用两个测试号在**真服务器**上把新页面打开看一遍。**只读**——除了登录，所有会改东西的请求一律拦下不发。
（本机的 trippay_web_check.py 用的是假数据；接口的实测是 trippay_live_test.py。这个脚本补的是「部署上去的页面配真接口能不能正常显示」。）

  python deploy/trippay_live_look.py        不需要 $env:HN_PW（不连 SSH、不碰后台）

看的是服务器上现成的东西：男测试号是领队（给用户留着的测试数据），有一条在架的线路（没设收钱）；所以看不到「有人付了钱」的样子，
只看：领队的收款方式页、领队后台多的那一行、改线路表单里的「怎么收钱」、没设收钱的线路详情和以前一样。
截图存到 design/live/trippay-live-*.png。
"""
import io, json, os, sys
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace', line_buffering=True)
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SHOTS = os.path.join(ROOT, 'design', 'live')
SITE = 'https://gphnai.com'
SLOW = 90_000   # 这台电脑到服务器有时很慢，等的时间放宽
fails = 0


def ok(cond, label, detail=''):
    global fails
    if not cond:
        fails += 1
    print(('  ✓ ' if cond else '  ✗ ') + label + (('  ← ' + str(detail)[:300]) if (detail != '' and not cond) else ''))
    return cond


def launch(p):
    for ch in ('msedge', 'chrome'):
        try:
            return p.chromium.launch(channel=ch, headless=True, args=['--no-proxy-server'])
        except Exception:
            continue
    raise SystemExit('没找到 Edge 也没找到 Chrome')


def login(b, dev_file, errors, writes, who):
    dev = json.load(open(os.path.join(HERE, dev_file), encoding='utf-8'))
    did = dev.get('deviceId') or dev.get('device_id') or next(v for v in dev.values() if isinstance(v, str) and v.startswith('web_'))
    ctx = b.new_context(viewport={'width': 360, 'height': 780}, device_scale_factor=2, is_mobile=True, locale='zh-CN')
    ctx.set_default_timeout(SLOW)
    ctx.add_init_script("localStorage.setItem('pw_device_id', %s)" % json.dumps(did))

    def guard(route):
        req = route.request
        path = urlparse(req.url).path
        if req.method == 'GET' or path == '/api/auth/enter':
            return route.continue_()
        writes.append('%s %s %s' % (who, req.method, path))
        return route.fulfill(status=200, content_type='application/json', body=json.dumps({'code': 400, 'msg': '只读检查，不让改东西', 'data': None}, ensure_ascii=False))

    ctx.route('**/api/**', guard)
    P = ctx.new_page()
    P.on('pageerror', lambda e: errors.append('%s: %s' % (who, str(e)[:200])))
    P.goto(SITE + '/', timeout=SLOW)
    P.wait_for_url('**/#/plaza', timeout=SLOW)
    return ctx, P


def no_overflow(page):
    return page.evaluate("""() => { const w = document.documentElement.clientWidth;
      return [...document.querySelectorAll('body *')].filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.right > w + 0.5 || r.left < -0.5); }).map(e => (e.className || e.tagName) + ':' + (e.innerText || '').slice(0, 12)).slice(0, 5); }""")


def shot(page, name):
    os.makedirs(SHOTS, exist_ok=True)
    page.screenshot(path=os.path.join(SHOTS, name))


def main():
    errors, writes = [], []
    with sync_playwright() as p:
        b = launch(p)
        try:
            print('【领队（男测试号）】')
            c, P = login(b, 'dev_m.json', errors, writes, '男')
            js = [s for s in P.evaluate("[...document.scripts].map(s => s.src)") if '/assets/' in s]
            print('    线上跑的是 %s' % (os.path.basename(urlparse(js[0]).path) if js else '?'))
            P.goto(SITE + '/#/payee')
            P.wait_for_selector('[data-code=wx]')
            P.wait_for_timeout(1500)
            body = P.inner_text('body')
            # 他现在两张码各是什么状态以服务器说的为准（没传 / 可以用…：跑过 trippay_stage.py up 以后是两张假码「可以用」）
            mine = P.evaluate("fetch('/api/payee', { headers: { Authorization: 'Bearer ' + localStorage.getItem('pw_token') } }).then(r => r.json()).then(j => j.data)")
            word = {'none': '没传', 'ok': '可以用', 'review': '审核中', 'rejected': '没通过'}
            has_code = any((mine.get(k) or {}).get('hasCode') for k in ('wx', 'ali'))
            print('    服务器说：微信 %s、支付宝 %s、显示名「%s」' % (mine['wx']['state'], mine['ali']['state'], mine.get('name')))
            ok('平台不经手、不代收' in body and word[mine['wx']['state']] in P.inner_text('[data-code=wx]') and word[mine['ali']['state']] in P.inner_text('[data-code=ali]') and '收旅行款' in body and '收推荐奖励' in body
               and (not mine.get('name') or mine['name'] in body),
               '收款方式页（真接口）：微信「%s」、支付宝「%s」、显示名，下面有「收旅行款」「收推荐奖励」' % (word[mine['wx']['state']], word[mine['ali']['state']]), body[:260])
            ok('真人认证' not in body, '他做过真人认证：没有「先做真人认证」那一条', body[:200])
            ok(no_overflow(P) == [], '360 宽没有横向溢出', no_overflow(P))
            shot(P, 'trippay-live-1-payee.png')
            P.locator('[data-code=wx]').click()
            P.wait_for_selector('[data-act=pick-btn]')
            P.wait_for_timeout(2500)
            if mine['wx']['hasCode']:
                ok(P.locator('[data-act=pick-btn]').inner_text() == '换一张' and P.locator('img').count() >= 1 and P.locator('[data-act=remove]').count() == 1, '点「微信收款码」：看得到正在用的那张图（从私有存储取的），按钮是「换一张」，下面能撤掉')
            else:
                ok(P.locator('[data-act=pick]').count() == 1, '点「微信收款码」：进了传码那一屏')
            shot(P, 'trippay-live-2-code.png')

            P.goto(SITE + '/#/leader')
            P.wait_for_selector('[data-act=payee]')
            P.wait_for_timeout(1500)
            body = P.inner_text('body')
            ok('收款方式' in P.inner_text('[data-act=payee]') and P.locator('[data-info=todo]').count() == 0, '领队后台：多了「收款方式」一行；没有等确认的钱，所以线路上没有红色的「N 笔等确认」', body[:200])
            ok(no_overflow(P) == [], '360 宽没有横向溢出', no_overflow(P))
            shot(P, 'trippay-live-3-leader.png')
            trips = P.evaluate("fetch('/api/trip/mine', { headers: { Authorization: 'Bearer ' + localStorage.getItem('pw_token') } }).then(r => r.json()).then(j => (j.data.trips || []).map(t => ({ id: String(t.id), state: t.state, pay: t.pay })))")
            print('    他的线路：%s' % json.dumps(trips, ensure_ascii=False))
            # 在架的线路：招募中（open）或者已经出发（departed，2026-12-09 那条留着的线路 16 就是）都算
            live = next((t for t in trips if t['state'] in ('open', 'departed') and (t.get('pay') or {}).get('mode') == 'none'), None)
            if ok(live is not None, '他有一条在架的、没设收钱的老线路可以看'):
                tid = live['id']
                ok(live['pay'] == {'mode': 'none', 'deposit': 0, 'balance': 0, 'text': ''}, '老线路的收法：不在这里收（部署时新加的列用的默认值）', live['pay'])
                P.goto(SITE + '/#/leader/trip/' + tid)
                P.wait_for_selector('[data-act=orders]')
                P.wait_for_timeout(1200)
                ok(P.locator('[data-info=pay-block]').count() == 0, '管这条线路：没设收钱，所以没有「收款」那一块，和以前一样')
                ok(no_overflow(P) == [], '360 宽没有横向溢出', no_overflow(P))
                shot(P, 'trippay-live-4-leader-trip.png')
            # 「怎么收钱」从新发布的表单里看（已经出发的线路不能改内容）。只看不提交
            P.goto(SITE + '/#/leader/publish')
            P.wait_for_selector('[data-act=to-form], [data-info=pay-modes]')
            if P.locator('[data-info=pay-modes]').count() == 0:
                P.locator('[data-act=to-form]').click()
            P.wait_for_selector('[data-info=pay-modes]')
            P.wait_for_timeout(1500)
            P.locator('[data-info=pay-modes]').scroll_into_view_if_needed()
            modes = P.inner_text('[data-info=pay-modes]')
            ok('不在这里收' in modes and '只收定金' in modes and '定金 + 尾款' in modes and '一次付全款' in modes, '发布线路的表单：有「怎么收钱」四种', modes[:160])
            ok(P.locator('[data-f=deposit]').count() == 0 and P.locator('[data-f=balance]').count() == 0, '默认选的是「不在这里收」：没有金额格')
            if has_code:
                P.locator('[data-mode=split]').click()
                P.wait_for_timeout(400)
                ok(P.locator('[data-act=go-payee]').count() == 0 and P.locator('[data-f=deposit]').count() == 1 and P.locator('[data-f=balance]').count() == 1, '他有审过的收款码：能选「定金 + 尾款」，出来两个金额格（只看不提交）')
            else:
                ok('去设置收款方式' in P.inner_text('[data-act=go-payee]'), '他现在没有审过的收款码：下面有一条「去设置收款方式」')
            ok(no_overflow(P) == [], '360 宽没有横向溢出', no_overflow(P))
            shot(P, 'trippay-live-5-publish.png')
            # 提醒留底（2026-12-09 晚）：他的收款码审核过，「提醒」页里应该有收款码的提醒（打开这一页会把它们记成看过，别的不改）
            P.goto(SITE + '/#/event/notices')
            P.wait_for_selector('.ev-nt, .tp-empty')
            P.wait_for_timeout(1200)
            n_payee = P.locator('[data-notice=payee]').count()
            print('    他的提醒页：收款码的提醒 %d 条，旅行款的 %d 条' % (n_payee, P.locator('[data-notice=pay]').count()))
            if n_payee:
                first = P.locator('[data-notice=payee]').first.inner_text()
                ok(P.inner_text('.hn-nav').strip().startswith('提醒') and '收款码' in first, '提醒页（真接口）：标题是「提醒」，里面有收款码审核的提醒', first[:120])
                ok(no_overflow(P) == [], '360 宽没有横向溢出', no_overflow(P))
                shot(P, 'trippay-live-8-notices.png')
            c.close()

            print('【用户（女测试号）】')
            c, P = login(b, 'dev_f.json', errors, writes, '女')
            if live is not None:
                P.goto(SITE + '/#/trip/' + live['id'])
                P.wait_for_selector('[data-act=trip-btn]')
                P.wait_for_timeout(1500)
                ok(P.locator('[data-info=pay-box]').count() == 0 and P.locator('[data-act=pay-btn]').count() == 0, '没设收钱的线路详情：没有「怎么付」、没有付款按钮，和以前一样')
                ok(no_overflow(P) == [], '360 宽没有横向溢出', no_overflow(P))
                shot(P, 'trippay-live-6-trip.png')
                P.goto(SITE + '/#/trip/%s/pay/trip_deposit' % live['id'])
                P.wait_for_timeout(4000)
                body = P.inner_text('body')
                ok(P.locator('[data-info=qr]').count() == 0 and P.locator('[data-act=claim]').count() == 0, '硬打开这条线路的付款页：没有收款码、没有「我付了」', body[:160])
                shot(P, 'trippay-live-7-nopay.png')
            # 有一条要收钱、还在招募的线路时（比如 trippay_stage.py 备的那条体验线路）：没约单的人看详情
            paid_trip = next((t for t in trips if t['state'] == 'open' and (t.get('pay') or {}).get('mode') not in (None, 'none')), None)
            if paid_trip is not None:
                P.goto(SITE + '/#/trip/' + paid_trip['id'])
                P.wait_for_selector('[data-info=pay-box]')
                P.wait_for_timeout(1500)
                box = P.inner_text('[data-info=pay-box]')
                ok(paid_trip['pay']['text'] in box and '平台不经手' in box and P.locator('[data-act=pay-btn]').count() == 0, '要收钱的线路详情（真接口，她还没约单）：有「怎么付」那一块、写着 %s，还没有付款按钮' % paid_trip['pay']['text'], box[:200])
                ok(no_overflow(P) == [], '360 宽没有横向溢出', no_overflow(P))
                P.locator('[data-info=pay-box]').scroll_into_view_if_needed()
                shot(P, 'trippay-live-9-paytrip.png')
            P.goto(SITE + '/#/payee')
            P.wait_for_selector('[data-code=wx]')
            ok('没传' in P.inner_text('[data-code=wx]'), '不是领队的人直接打开收款方式页：也能看（她做过真人认证），两张码没传')
            P.goto(SITE + '/#/me')
            P.wait_for_timeout(3000)
            ok('收款方式' not in P.inner_text('body'), '她的「我的」页上没有「收款方式」入口（现在只给领队出）')
            c.close()
        finally:
            b.close()
    ok(writes == [], '全程没有发出任何会改东西的请求', writes)
    ok(not errors, '页面没有脚本报错', errors)
    print('\n%s' % ('全部通过' if fails == 0 else '有 %d 项没过' % fails))
    sys.exit(1 if fails else 0)


if __name__ == '__main__':
    main()
