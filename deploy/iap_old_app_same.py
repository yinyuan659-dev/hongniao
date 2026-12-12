# -*- coding: utf-8 -*-
"""
老版本 iPhone App 里的充值页，换上新网页以后是不是和**现在线上的**一模一样（2026-12-11，加苹果内购时用户的硬要求）。

  python deploy/iap_old_app_same.py

做法：同一套假接口（服务器说能充、内购也开着——最容易露馅的情况）、同一个「老版本 iPhone App」的环境（有原生的桥、没声明会内购），
页面文件一次用**线上正在用的那一版**（只读地从 https://gphnai.com 取网页文件，不调线上任何接口），一次用**本机刚构建的 web/dist**；
比三样：页面上的字、充值页那一块的 HTML、截图（逐个像素比，只容许渐变底色的渲染噪点）。
不用 HN_PW，不改服务器上任何东西。部署新网页之前跑；部署以后再跑，两边就是同一版了（那时没有意义）。
"""
import io, os, sys
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import pay_web_check as W  # noqa: E402  （假接口 Fake、launch、open_ctx、topup；它的 main 不会跑）

ok = W.ok
NOISE = 3


class LiveStatic(W.Fake):
    """接口还是假的；网页文件放行到线上去取（只有 GET 静态文件）"""
    files = []

    def handle(self, route):
        req = route.request
        u = urlparse(req.url)
        if u.hostname == 'gphnai.com' and not u.path.startswith('/api/') and req.method == 'GET':
            LiveStatic.files.append(u.path)
            return route.continue_()
        return super().handle(route)


def look(browser, errors, who, fake):
    fake.iap_on = True
    c, P = W.open_ctx(browser, errors, who, fake, init=W.IOS_APP)
    body = W.topup(P)
    P.wait_for_timeout(1500)
    body = P.inner_text('body')
    html = P.evaluate("document.querySelector('.hn-page').outerHTML")
    js = P.evaluate("[...document.scripts].map(s => s.src).filter(Boolean).map(s => s.split('/').pop()).join(',')")
    shot = P.screenshot()
    posted = P.evaluate('window.__posted || []')
    c.close()
    return {'body': body, 'html': html, 'js': js, 'shot': shot, 'posted': posted, 'posts': list(fake.posts), 'iap_gets': fake.iap_gets}


def main():
    if not os.path.isfile(os.path.join(W.DIST, 'index.html')):
        raise SystemExit('先 cd web; npm run build')
    errors = []
    with sync_playwright() as p:
        b, ch = W.launch(p)
        try:
            live = look(b, errors, '线上那一版', LiveStatic(can_topup=True))
            new = look(b, errors, '本机新构建的', W.Fake(can_topup=True))
        finally:
            b.close()
    print('线上正在用的脚本：%s；本机新构建的：%s' % (live['js'], new['js']))
    ok(live['js'] != new['js'] and live['js'] != '', '比的确实是两版（文件名不一样）。一样的话说明新网页已经部署了，这个检查就没有意义了', (live['js'], new['js']))
    ok('收款还在开通' in live['body'] and '收款还在开通' in new['body'], '两版在老版本 iPhone App 里都是「收款还在开通」那个样子')
    ok(live['body'] == new['body'], '页面上的字：一字不差', [x for x in zip(live['body'].split('\n'), new['body'].split('\n')) if x[0] != x[1]][:3])
    ok(live['html'] == new['html'], '充值页那一块的 HTML：一字不差（%d 个字）' % len(new['html']), (len(live['html']), len(new['html'])))
    same, where = live['shot'] == new['shot'], ''
    if not same:
        from PIL import Image, ImageChops
        a, z = Image.open(io.BytesIO(live['shot'])).convert('RGB'), Image.open(io.BytesIO(new['shot'])).convert('RGB')
        if a.size != z.size:
            where = '大小不同 %s / %s' % (a.size, z.size)
        else:
            d = ImageChops.difference(a, z)
            worst = max(hi for _, hi in d.getextrema())
            same = worst <= NOISE
            where = '差异范围 %s，每个颜色通道最多差 %d / 255' % (d.getbbox(), worst)
            if same:
                print('    （两张图只有渲染噪点：%s）' % where)
        if not same:
            os.makedirs(W.SHOTS, exist_ok=True)
            open(os.path.join(W.SHOTS, '_diff-old-app-live.png'), 'wb').write(live['shot'])
            open(os.path.join(W.SHOTS, '_diff-old-app-new.png'), 'wb').write(new['shot'])
    ok(same, '截图：逐个像素比是一样的（只容许每个通道差 %d 以内的渲染噪点）' % NOISE, where)
    ok(new['posted'] == [] and new['posts'] == [] and new['iap_gets'] == 0, '新的那一版在老 App 里：不给原生发消息、不发会改东西的请求、不去取内购的配置', (new['posted'], new['posts'], new['iap_gets']))
    ok(not errors, '全程没有脚本报错', errors)
    print('从线上取的网页文件：%s' % ', '.join(sorted(set(LiveStatic.files))))
    print('\n%s' % ('全部通过' if W.fails == 0 else '有 %d 项没过' % W.fails))
    sys.exit(1 if W.fails else 0)


if __name__ == '__main__':
    main()
