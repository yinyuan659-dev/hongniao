# -*- coding: utf-8 -*-
"""
推荐链接 + 海报页部署以后：用两个测试号在**真服务器**上把页面打开看一遍。**只读**——除了登录，会改东西的请求一律拦下不发。
（真注册、真绑定的实测是 invite_live_test.py，那个每跑一次会留一个真用户；这个随便跑。）

  python deploy/invite_live_look.py        不需要 $env:HN_PW

看的是：领队（男测试号）和普通用户（女测试号）的「推荐链接和海报」页上的字、链接、数字；
已经注册过的设备打开别人的推荐链接 → 照常进广场、不改绑、不记点击。
截图存到 design/live/invite-live-*.png。
"""
import os, sys
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import trippay_live_look as L  # noqa: E402  （launch、login、ok、no_overflow、shot；它的 main 不会跑）
from playwright.sync_api import sync_playwright  # noqa: E402

ok, SITE = L.ok, L.SITE
OLD = ('每一分钟都算钱', '价格和评分', '第一条消息就是你的收入', '收入方式', '专属名片')


def card(P, who, leader):
    P.goto(SITE + '/#/invite-card')
    P.wait_for_selector('[data-info=invite-desc]')
    P.wait_for_timeout(2500)
    body = P.inner_text('body')
    mine = P.evaluate("fetch('/api/app/invite/mine', { headers: { Authorization: 'Bearer ' + localStorage.getItem('pw_token') } }).then(r => r.json()).then(j => j.data)")
    print('    服务器说：链接 %s，通过我注册 %s 人，30 天内被打开 %s 次' % (mine['link'], mine['invited'], mine['clicks30d']))
    desc = P.inner_text('[data-info=invite-desc]')
    ok('只绑定一次' in desc and (('你是领队' in desc) == leader), '%s的海报页：说明写着「只绑定一次，以后不变」，%s' % (who, '多一句「你是领队：从这里注册的人…」' if leader else '没有领队那一句'), desc)
    ok('还在开发' in P.inner_text('[data-info=invite-reward]'), '推荐奖励那一条写着还在开发、现在还没开始发', P.inner_text('[data-info=invite-reward]'))
    ok(not [w for w in OLD if w in body], '老项目的话一句都没有', [w for w in OLD if w in body])
    ok(P.locator('canvas, svg, img').count() >= 1 and 'api.yyheart.com' not in P.content(), '二维码和头像都出来了，页面里没有老项目的地址')
    ok(L.no_overflow(P) == [], '360 宽没有横向溢出', L.no_overflow(P))
    L.shot(P, 'invite-live-%s.png' % ('2-card-leader' if leader else '3-card-user'))
    return mine


def main():
    errors, writes = [], []
    with sync_playwright() as p:
        b = L.launch(p)
        try:
            print('【领队（男测试号）】')
            c, P = L.login(b, 'dev_m.json', errors, writes, '男')
            js = [s for s in P.evaluate("[...document.scripts].map(s => s.src)") if '/assets/' in s]
            print('    线上跑的是 %s' % (os.path.basename(js[0]) if js else '?'))
            P.goto(SITE + '/#/me')
            P.wait_for_timeout(3000)
            ok('推荐链接和海报' in P.inner_text('body'), '「我的」页上那一行叫「推荐链接和海报」')
            m = card(P, '领队', True)
            c.close()

            print('【用户（女测试号）】')
            c, P = L.login(b, 'dev_f.json', errors, writes, '女')
            card(P, '普通用户', False)
            # An already-registered device opens someone else's link: goes to the plaza as usual, nothing is rebound.
            n0 = len(writes)
            P.goto(m['link'])
            P.wait_for_url('**/#/plaza', timeout=L.SLOW)
            P.wait_for_timeout(1500)
            click = [w for w in writes[n0:] if '/app/invite/click' in w]
            other = [w for w in writes[n0:] if '/app/invite/click' not in w]
            ok(P.url.endswith('/#/plaza') and '?u=' not in P.url, '注册过的设备打开男测试号的推荐链接：照常进广场，地址栏里的 ?u= 收掉了', P.url)
            ok(len(click) == 1 and other == [], '只发了一次「记一次打开」（这里拦下了没真发），没有任何改绑的请求', writes[n0:])
            del writes[n0:]
            c.close()
        finally:
            b.close()
    ok(writes == [], '全程没有发出别的会改东西的请求', writes)
    ok(not errors, '页面没有脚本报错', errors)
    print('\n%s' % ('全部通过' if L.fails == 0 else '有 %d 项没过' % L.fails))
    sys.exit(1 if L.fails else 0)


if __name__ == '__main__':
    main()
