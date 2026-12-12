# -*- coding: utf-8 -*-
"""
「我的邀请人」部署以后：在**真服务器**上把页面打开看一遍。**只读**——除了登录，会改东西的请求一律拦下不发（所以这里不会真的绑定）。
（真绑定的实测是 bind_live_test.py new，那个会留一个真用户；这个随便跑。）

  python deploy/inviter_live_look.py        不需要 $env:HN_PW

看的是：女测试号（没有邀请人）的「旅行」页那行小字 → 点进「我的邀请人」→ 填男测试号的 ID →「查找」出来的是他（到此为止，不点确认）；
她的「我的」页那一行写「去填写」；有邀请人的那个测试用户（deploy/dev_bind_last.json，没有就跳过）打开是「邀请人是谁」、没有输入框。
截图存到 design/live/inviter-live-*.png。
"""
import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import trippay_live_look as L  # noqa: E402  （launch、login、ok、no_overflow、shot；它的 main 不会跑）
from playwright.sync_api import sync_playwright  # noqa: E402

ok, SITE = L.ok, L.SITE
ME_ROW = "[...document.querySelectorAll('.me-cell')].some(e => e.innerText.includes('我的邀请人') && e.innerText.includes(%s))"


def main():
    errors, writes = [], []
    m_short = '711405'
    with sync_playwright() as p:
        b = L.launch(p)
        try:
            print('【女测试号（没有邀请人）】')
            c, P = L.login(b, 'dev_f.json', errors, writes, '女')
            js = [s for s in P.evaluate("[...document.scripts].map(s => s.src)") if '/assets/' in s]
            print('    线上跑的是 %s' % (os.path.basename(js[0]) if js else '?'))
            mine = P.evaluate("fetch('/api/app/invite/inviter', { headers: { Authorization: 'Bearer ' + localStorage.getItem('pw_token') } }).then(r => r.json()).then(j => j.data)")
            if mine.get('bound'):
                print('    她现在有邀请人了（%s），没绑时的样子看不了' % (mine.get('inviter') or {}).get('nickname'))
            else:
                P.evaluate("sessionStorage.setItem('hn_hall_tab', 'trip')")
                P.goto(SITE + '/#/hall')
                P.wait_for_selector('[data-act=my-leader]')
                P.wait_for_selector('[data-act=bind-inviter]')
                ok(P.inner_text('[data-act=bind-inviter]').replace('\n', '') == '是领队邀请你来的？填 TA 的 ID', '「旅行」页领队卡下面有一行「是领队邀请你来的？填 TA 的 ID」', P.inner_text('[data-act=bind-inviter]'))
                ok(L.no_overflow(P) == [], '360 宽没有横向溢出', L.no_overflow(P))
                L.shot(P, 'inviter-live-1-travel.png')
                P.locator('[data-act=bind-inviter]').click()
                P.wait_for_selector('[data-f=code]')
                ok('我的邀请人' in P.inner_text('.hn-nav') and P.locator('[data-act=lookup]').is_disabled(), '点了进「我的邀请人」：输入框是空的，「查找」点不了')
                P.fill('[data-f=code]', m_short)
                P.locator('[data-act=lookup]').click()
                P.wait_for_selector('[data-info=inviter-found]')
                P.wait_for_timeout(1200)
                card = P.inner_text('[data-info=inviter-found]')
                ok('测试·小周' in card and '认证领队' in card and ('ID ' + m_short) in card and '只能绑定一次' in card, '填 %s 点「查找」（真接口）：出来的是 测试·小周、认证领队，下面写着只能绑定一次' % m_short, card)
                ok(P.locator('[data-info=inviter-found] .tp-av').evaluate("e => getComputedStyle(e).backgroundImage.includes('/res/')"), '他的头像显示出来了')
                ok(L.no_overflow(P) == [], '360 宽没有横向溢出', L.no_overflow(P))
                L.shot(P, 'inviter-live-2-found.png')
                P.fill('[data-f=code]', '000000')
                P.locator('[data-act=lookup]').click()
                P.wait_for_selector('[data-info=bind-err]')
                ok(P.inner_text('[data-info=bind-err]') == '没有找到这个 ID，请核对后再填', '填 000000：红字「没有找到这个 ID，请核对后再填」', P.inner_text('[data-info=bind-err]'))
                P.goto(SITE + '/#/me')
                P.wait_for_function(ME_ROW % json.dumps('去填写'))
                ok(True, '「我的」页有一行「我的邀请人」，右边写「去填写」')
            c.close()

            last = os.path.join(HERE, 'dev_bind_last.json')
            if os.path.exists(last):
                who = json.load(open(last, encoding='utf-8'))
                print('【有邀请人的测试用户：%s（%s）】' % (who.get('nickname'), who.get('shortId')))
                c, P = L.login(b, 'dev_bind_last.json', errors, writes, '新')
                P.goto(SITE + '/#/inviter')
                P.wait_for_selector('[data-info=inviter-bound]')
                body = P.inner_text('body')
                ok('测试·小周' in body and '不能更改' in body and P.locator('[data-f=code]').count() == 0 and P.locator('[data-act=bind]').count() == 0, '打开「我的邀请人」：邀请人是 测试·小周，写着不能更改，没有输入框', body[:200])
                ok(P.locator('[data-act=leader-page]').count() == 1, '他是领队：有「看 TA 的领队页和线路」')
                ok(L.no_overflow(P) == [], '360 宽没有横向溢出', L.no_overflow(P))
                L.shot(P, 'inviter-live-3-bound.png')
                P.evaluate("sessionStorage.setItem('hn_hall_tab', 'trip')")
                P.goto(SITE + '/#/hall')
                P.wait_for_selector('[data-act=my-leader]')
                P.wait_for_timeout(1500)
                ok(P.locator('[data-act=bind-inviter]').count() == 0 and '测试·小周' in P.inner_text('[data-act=my-leader]'), '她的「旅行」页：最上面是 测试·小周，没有那行小字')
                P.goto(SITE + '/#/me')
                P.wait_for_function(ME_ROW % json.dumps('测试·小周'))
                ok(True, '她的「我的」页那一行右边写着 测试·小周')
                c.close()
        finally:
            b.close()
    ok(writes == [], '全程没有发出任何会改东西的请求', writes)
    ok(not errors, '页面没有脚本报错', errors)
    print('\n%s' % ('全部通过' if L.fails == 0 else '有 %d 项没过' % L.fails))
    sys.exit(1 if L.fails else 0)


if __name__ == '__main__':
    main()
