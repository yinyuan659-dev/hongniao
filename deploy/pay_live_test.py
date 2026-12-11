# -*- coding: utf-8 -*-
"""
充值（支付底座，2026-12-09）在服务器上的实测。先设好 $env:HN_PW 和 $env:PYTHONIOENCODING='utf-8'。

  python deploy/pay_live_test.py off     充值开关关着时：谁也下不了单；后台看得到「支付宝已就绪」；网页上还是「收款还在开通」。只读。
  python deploy/pay_live_test.py on      开关打开以后：女测试号下两张 1 元的单（手机、电脑各一张），用浏览器打开支付宝给的付款地址，
                                         看到的是收银台还是报错页。**不付款**；这两张单 15 分钟后服务器会自己关掉。
  python deploy/pay_live_test.py after   on 之后过 17 分钟再跑：那两张没付的单是不是被关掉了（服务器向真的支付宝查单、关单这条路通不通）。只读。
  python deploy/pay_live_test.py look    随时：最近的订单各是什么状态、怎么确认的、每条通知怎么处理的、付款人现在有多少牵豆。只读。

只用女测试号（deploy/dev_f.json，不入库）。后台接口走 SSH 在服务器上调（group_live_test.AdminSession），管理员密码和令牌不进这台电脑。
**这台电脑上发出去的命令有时会被执行两遍**（§8.37）：三个阶段跑两遍都不会多出东西（on 阶段第二遍用的还是那两张没付的单）。
真的付款、退款要用户本人做：这里测不了。截图存到 design/live/admin-pay-*.png（.gitignore 里忽略着）和 pay-live-*.png。
"""
import io, json, os, sys
from urllib.parse import urlparse, parse_qs
from playwright.sync_api import sync_playwright

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import group_live_test as T  # noqa: E402  （AdminSession、call、enter；它的 main 不会跑）

ROOT = os.path.dirname(HERE)
SHOTS = os.path.join(ROOT, 'design', 'live')
SITE = 'https://gphnai.com'
STATE = os.path.join(HERE, 'dev_pay_orders.json')   # on 阶段下的两张单的单号，after 阶段用（deploy/dev_*.json 不入库）
STAGE = sys.argv[1] if len(sys.argv) > 1 else ''
UA_PHONE = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36'
UA_PC = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
ok = T.ok


def launch(p):
    args = ['--no-proxy-server', '--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable']
    for ch in ('msedge', 'chrome'):
        try:
            return p.chromium.launch(channel=ch, headless=True, args=args), ch
        except Exception:
            continue
    raise SystemExit('没找到 Edge 也没找到 Chrome')


def shot(page, name):
    os.makedirs(SHOTS, exist_ok=True)
    page.screenshot(path=os.path.join(SHOTS, name))


def admin_pages(b, admin, errors):
    """后台的「订单」和「开关与参数」两页：页面是线上的，接口交给服务器上那条已经登录的连接去调（只有 GET）"""
    writes = []

    def api_route(route):
        req = route.request
        u = urlparse(req.url)
        path = u.path[len('/api/admin'):] + (('?' + u.query) if u.query else '')
        if u.path == '/api/admin/login':
            return route.fulfill(status=200, content_type='application/json', body=json.dumps({'code': 0, 'msg': 'ok', 'data': {'token': 'held-on-server'}}))
        if req.method != 'GET':
            writes.append('%s %s' % (req.method, path))
            return route.fulfill(status=200, content_type='application/json', body=json.dumps({'code': 400, 'msg': '实测脚本不让改东西', 'data': None}, ensure_ascii=False))
        r = admin.call('GET', path)
        if isinstance(r, dict) and list(r.keys()) == ['error']:
            return route.fulfill(status=200, content_type='application/json', body=json.dumps({'code': 400, 'msg': str(r['error']), 'data': None}, ensure_ascii=False))
        return route.fulfill(status=200, content_type='application/json', body=json.dumps({'code': 0, 'msg': 'ok', 'data': r}, ensure_ascii=False))

    ctx = b.new_context(viewport={'width': 1440, 'height': 900}, locale='zh-CN')
    ctx.route('**/api/admin/**', api_route)
    P = ctx.new_page()
    P.on('pageerror', lambda e: errors.append('后台: ' + str(e)[:200]))
    P.goto(SITE + '/admin/')
    P.fill('input[type=password]', 'x')
    P.click('button.btn')
    P.wait_for_selector('.side nav')
    menu = P.locator('.side nav .item').all_inner_texts()
    ok(any(m.startswith('订单') for m in menu) and len(menu) >= 11, '菜单里有「订单」（第 1 步时一共 11 项，第 2 步加了「收款码审核」是 12 项）', menu)
    P.evaluate("location.hash = '#/orders'")
    P.wait_for_selector('h1:has-text("订单")')
    P.wait_for_selector('text=收到')
    P.wait_for_timeout(1200)
    body = P.inner_text('.main')
    # 第 1 步时写的是「今天收到 / 这个月收到」，第 2 步改成了「今天平台收到（充值…）/ 这个月平台收到（充值）」
    ok('今天' in body and '这个月' in body and '收到' in body and '¥' in body, '订单页：有今天 / 这个月收到多少', body[:200])
    over = P.evaluate("document.documentElement.scrollWidth > document.documentElement.clientWidth + 1")
    ok(not over, '订单页 1440 宽没有横向溢出')
    shot(P, 'admin-pay-orders.png')
    P.evaluate("location.hash = '#/settings'")
    P.wait_for_selector('text=允许用户充值')
    P.wait_for_selector('text=服务器上的支付宝')
    P.wait_for_timeout(1200)
    card = P.locator('.card', has_text='允许用户充值').first
    text = card.inner_text()
    ok('已就绪' in text and 'AppID 2021007130641669' in text and '到期' in text, '「开关与参数」里有「充值牵豆」那张卡：支付宝已就绪、AppID、证书哪天到期', text[:300])
    shot(P, 'admin-pay-settings.png')
    ok(writes == [], '后台这两页没有发出任何会改东西的请求', writes)
    sw = card.locator('.sw').first.get_attribute('class') or ''
    ctx.close()
    return ' on' in (' ' + sw), text


def stage_off():
    print('【充值开关关着】')
    admin = T.AdminSession()
    errors = []
    try:
        cfg = admin.call('GET', '/pay/config')
        ok(cfg.get('topupOn') is False, '后台：充值开关是关的', cfg)
        ok(cfg.get('alipayReady') is True and cfg.get('appId') == '2021007130641669' and str(cfg.get('sellerId', '')).startswith('2088'), '后台：服务器上支付宝已就绪（AppID 对、有收款方编号）', {k: cfg.get(k) for k in ('alipayReady', 'alipayWhy', 'appId')})
        print('    收款方编号 %s；应用证书到期 %s；支付宝证书到期 %s' % (cfg.get('sellerId'), cfg.get('appCertExpire'), cfg.get('alipayCertExpire')))
        before = admin.call('GET', '/pay/orders?size=5')
        n0 = sum(v for k, v in (before.get('counts') or {}).items() if k != 'refundProcessing')
        st = admin.call('GET', '/pay/stats')
        ok(isinstance(st.get('today'), dict) and 'paid' in st['today'], '后台：今天 / 这个月的合计取得到', st)

        tok, uid, sid, name = T.enter(os.path.join(HERE, 'dev_f.json'))
        w = T.call('/ai-wallet', tok).get('data') or {}
        ok(w.get('canTopup') is False and w.get('topupAmounts') == [1, 5, 10, 30, 50, 100], '女测试号：牵豆页说现在不能充，档位还是 1/5/10/30/50/100', {k: w.get(k) for k in ('canTopup', 'topupAmounts')})
        r = T.call('/pay/topup', tok, {'yuan': 1, 'client': 'web'})
        ok(r.get('code') == 400 and r.get('reason') == 'pay_off' and '没有开放' in str(r.get('msg')), '女测试号下单：被拒「充值暂时没有开放」', r)
        r = T.call('/pay/ticket', tok, {})
        ok(r.get('code') == 400 and r.get('reason') == 'pay_off', '女测试号要充值凭条：被拒', r)
        r = T.call('/pay/topup', None, {'yuan': 1})
        ok(r.get('code') == 401, '没登录下单：401', r)
        r = T.call('/pay/result?no=P261209000000AAAAAAAAAAAA')
        ok(r.get('code') == 404, '问一个不存在的订单：404', r)
        r = T.call('/pay/ticket?t=' + 'ab' * 24)
        ok(r.get('code') == 400 and r.get('reason') == 'ticket_expired', '拿一张瞎编的凭条：说过期了', r)
        r = T.call('/pay/ticket/topup', None, {'ticket': 'ab' * 24, 'yuan': 1})
        ok(r.get('code') == 400 and r.get('reason') == 'ticket_expired', '拿瞎编的凭条下单：被拒', r)
        r = T.call('/admin/pay/orders')
        ok(r.get('code') == 401, '没登录看后台订单：401', r)
        r = T.call('/admin/pay/orders', tok)
        ok(r.get('code') == 401, '拿普通用户的身份看后台订单：401', r)
        after = admin.call('GET', '/pay/orders?size=5')
        n1 = sum(v for k, v in (after.get('counts') or {}).items() if k != 'refundProcessing')
        ok(n0 == n1, '上面这些都没有建出订单（前后都是 %d 张）' % n0, (n0, n1))

        with sync_playwright() as p:
            b, ch = launch(p)
            print('浏览器：%s' % ch)
            try:
                dev = json.load(open(os.path.join(HERE, 'dev_f.json'), encoding='utf-8'))
                did = dev.get('deviceId') or dev.get('device_id') or next(v for v in dev.values() if isinstance(v, str) and v.startswith('web_'))
                ctx = b.new_context(viewport={'width': 360, 'height': 760}, device_scale_factor=2, is_mobile=True, locale='zh-CN', user_agent=UA_PHONE)
                ctx.add_init_script("localStorage.setItem('pw_device_id', %s)" % json.dumps(did))
                P = ctx.new_page()
                P.on('pageerror', lambda e: errors.append('网页: ' + str(e)[:200]))
                P.goto(SITE + '/')
                P.wait_for_url('**/#/plaza', timeout=20000)
                js = [s for s in P.evaluate("[...document.scripts].map(s => s.src)") if '/assets/' in s]
                ok(bool(js) and 'main-' in js[0], '女测试号进了广场，跑的是 %s' % os.path.basename(urlparse(js[0]).path) if js else '?')
                P.goto(SITE + '/#/ai-fee/topup')
                P.wait_for_selector('.hn-tiles .hn-tile')
                P.wait_for_function("document.querySelector('.hn-num') && document.querySelector('.hn-num').innerText.trim() !== '--'")
                body = P.inner_text('body')
                btn = P.locator('button.hn-btn')
                ok('收款还在开通' in body and btn.inner_text() == '支付 ¥1.00' and btn.is_disabled() and '支付宝' not in body, '充值页：还是「收款还在开通」、灰的按钮，没有「支付宝」', body[:120])
                shot(P, 'pay-live-off-topup.png')
                P.goto(SITE + '/pay-return.html?out_trade_no=P261209000000AAAAAAAAAAAA&total_amount=1.00&sign=x')
                P.wait_for_selector('text=查不到这笔订单', timeout=15000)
                ok(P.url.endswith('/#/pay/result?no=P261209000000AAAAAAAAAAAA'), '跳回页 → 结果页：查不到这笔订单', P.url)
                ctx.close()
                on, _ = admin_pages(b, admin, errors)
                ok(on is False, '后台页面上充值开关显示的是关')
            finally:
                b.close()
        ok(not errors, '页面没有脚本报错', errors)
    finally:
        admin.close()


def cashier(b, url, who, ua, mobile, name, errors):
    """打开支付宝给的付款地址，看到的是什么。不登录、不付款"""
    ctx = b.new_context(viewport={'width': 390, 'height': 800} if mobile else {'width': 1280, 'height': 800}, device_scale_factor=2 if mobile else 1, is_mobile=mobile, locale='zh-CN', user_agent=ua)
    P = ctx.new_page()
    try:
        P.goto(url, wait_until='domcontentloaded', timeout=40000)
        P.wait_for_timeout(6000)
        title, final = P.title(), P.url
        text = ''
        try:
            text = P.inner_text('body')[:1500]
        except Exception:
            pass
        shot(P, name)
        host = urlparse(final).hostname or ''
        bad = [k for k in ('invalid-signature', 'INVALID_PARAMETER', '验签出错', '错误代码', '订单信息有误', 'insufficient-isv-permissions', 'ILLEGAL_SIGN', '调试错误', '系统繁忙') if k in text or k in title or k in final]
        print('    %s：落在 %s，标题「%s」' % (who, host, title[:40]))
        print('    页面上的字（前 200 个）：%s' % ' '.join(text.split())[:200])
        ok(host.endswith('alipay.com') and not bad, '%s：是支付宝的页面，没有报错的字样' % who, bad or final[:120])
        ok(any(k in text + title for k in ('1.00', '一线牵', '充值')), '%s：页面上有金额 1.00 或者我们的标题' % who, text[:200])
    except Exception as e:
        ok(False, '%s：付款地址打不开' % who, str(e)[:200])
    finally:
        ctx.close()


def stage_on():
    print('【充值开关打开以后：下单、看支付宝的收银台（不付款）】')
    admin = T.AdminSession()
    errors = []
    try:
        cfg = admin.call('GET', '/pay/config')
        if not ok(cfg.get('topupOn') is True and cfg.get('alipayReady') is True, '后台：充值开关开着、支付宝已就绪', cfg):
            print('    开关还关着：先到后台「开关与参数」里打开「允许用户充值」，再跑这一步')
            return
        tok, uid, sid, name = T.enter(os.path.join(HERE, 'dev_f.json'))
        w = T.call('/ai-wallet', tok).get('data') or {}
        ok(w.get('canTopup') is True, '女测试号：牵豆页说现在能充了', w.get('canTopup'))
        bal0 = w.get('balance')
        r = T.call('/pay/topup', tok, {'yuan': 2, 'client': 'web'})
        ok(r.get('code') == 400 and '金额不对' in str(r.get('msg')), '充 2 元（不在档位里）：被拒', r)
        orders = {}
        with sync_playwright() as p:
            b, ch = launch(p)
            try:
                for channel, who, ua, mobile in (('alipay_wap', '手机网站支付', UA_PHONE, True), ('alipay_pc', '电脑网站支付', UA_PC, False)):
                    r = T.call('/pay/topup', tok, {'yuan': 1, 'channel': channel, 'client': 'web'})
                    d = r.get('data') or {}
                    if not ok(r.get('code') == 0 and str(d.get('orderNo', '')).startswith('P') and str(d.get('url', '')).startswith('https://openapi.alipay.com/gateway.do?'), '%s：下单成功，拿到支付宝的付款地址' % who, r if r.get('code') != 0 else ''):
                        continue
                    q = parse_qs(urlparse(d['url']).query)
                    biz = json.loads(q.get('biz_content', ['{}'])[0])
                    ok(q.get('notify_url') == [SITE + '/api/pay/alipay/notify'] and q.get('return_url') == [SITE + '/pay-return.html'] and biz.get('out_trade_no') == d['orderNo'] and biz.get('total_amount') == '1.00',
                       '%s：付款地址里的通知地址、跳回地址、订单号、金额 1.00 都对；北京时间 %s，到期 %s' % (who, q.get('timestamp', ['?'])[0], biz.get('time_expire')))
                    orders[channel] = d['orderNo']
                    again = (T.call('/pay/topup', tok, {'yuan': 1, 'channel': channel, 'client': 'web'}).get('data') or {}).get('orderNo')
                    ok(again == d['orderNo'], '%s：马上再点一次，还是同一张单' % who, again)
                    cashier(b, d['url'], who, ua, mobile, 'pay-live-cashier-%s.png' % channel.split('_')[1], errors)
                    v = T.call('/pay/result?no=' + d['orderNo']).get('data') or {}
                    ok(v.get('status') == 'pending' and v.get('amount') == '1.00' and v.get('beans') == '1', '%s：这张单现在是待付款（1.00 元 → 1 牵豆）' % who, v)
            finally:
                b.close()
        json.dump(orders, open(STATE, 'w', encoding='utf-8'))
        lst = admin.call('GET', '/pay/orders?status=pending&who=%s' % sid)
        nos = [o.get('orderNo') for o in (lst.get('list') or [])]
        ok(all(n in nos for n in orders.values()), '后台「待付款」里看得到这 %d 张单' % len(orders), nos)
        for o in (lst.get('list') or []):
            if o.get('orderNo') in orders.values():
                d = admin.call('GET', '/pay/orders/%s' % o['id'])
                ok(d.get('order', {}).get('amountYuan') == '1.00' and d.get('refunds') == [] and d.get('order', {}).get('refundableYuan') == '0.00', '后台点开 %s：1.00 元、没有退款单、现在不能退（没付）' % o['orderNo'][-6:], d.get('order'))
        w2 = T.call('/ai-wallet', tok).get('data') or {}
        ok(w2.get('balance') == bal0, '没付款，牵豆没变（%s）' % bal0, w2.get('balance'))
        print('    这两张单没付款：15 分钟后服务器会向支付宝查一下再关掉。17 分钟后跑 python deploy/pay_live_test.py after 看结果。')
    finally:
        admin.close()


def stage_after():
    print('【那两张没付的单关掉了没有】')
    if not os.path.isfile(STATE):
        raise SystemExit('没有 on 阶段留下的单号（deploy/dev_pay_orders.json）')
    orders = json.load(open(STATE, encoding='utf-8'))
    admin = T.AdminSession()
    try:
        for channel, no in orders.items():
            lst = admin.call('GET', '/pay/orders?no=%s' % no)
            o = (lst.get('list') or [None])[0]
            if not ok(bool(o), '%s 这张单在' % no[-6:], lst):
                continue
            print('    %s %s：%s，下单 %s，到期 %s，关闭 %s（%s）' % (channel, no, o.get('status'), o.get('createdAt'), o.get('expireAt'), o.get('closedAt'), o.get('closeReason')))
            ok(o.get('status') == 'closed' and o.get('closeReason') == 'timeout', '%s：已关闭（到点没付）' % channel, o.get('status'))
            v = T.call('/pay/result?no=' + no).get('data') or {}
            ok(v.get('status') == 'closed', '%s：页面来问也是已关闭' % channel, v)
        st = admin.call('GET', '/pay/stats')
        print('    今天：收 ¥%s（%s 笔），退 ¥%s' % (st['today']['paid'], st['today']['paidCount'], st['today']['refund']))
    finally:
        admin.close()


def stage_look():
    """只读：最近的订单各是什么状态、是怎么确认的、支付宝发来的通知各是怎么处理的、这个人现在有多少牵豆"""
    print('【最近的订单】')
    admin = T.AdminSession()
    try:
        cfg = admin.call('GET', '/pay/config')
        print('充值开关：%s；支付宝就绪：%s' % ('开' if cfg.get('topupOn') else '关', cfg.get('alipayReady')))
        st = admin.call('GET', '/pay/stats')
        print('今天：收 ¥%s（%s 笔），退 ¥%s（%s 笔）' % (st['today']['paid'], st['today']['paidCount'], st['today']['refund'], st['today']['refundCount']))
        lst = admin.call('GET', '/pay/orders?size=12')
        print('各状态的张数：%s' % json.dumps(lst.get('counts'), ensure_ascii=False))
        for o in (lst.get('list') or []):
            u = o.get('user') or {}
            print('— %s  %s（ID %s）  ¥%s  %s / %s  状态 %s' % (o.get('orderNo'), u.get('nickname'), u.get('shortId'), o.get('amountYuan'), o.get('channel'), o.get('client'), o.get('status')))
            print('    下单 %s，到期 %s，付款 %s，靠 %s 确认（%s），关闭 %s %s，已退 ¥%s' % (
                str(o.get('createdAt'))[:19], str(o.get('expireAt'))[11:19], str(o.get('paidAt'))[:19], o.get('confirmedBy') or '—', str(o.get('confirmedAt'))[11:19], str(o.get('closedAt'))[11:19], o.get('closeReason') or '', o.get('refundedYuan')))
            d = admin.call('GET', '/pay/orders/%s' % o['id'])
            if o.get('status') != 'pending' or d.get('notifies'):
                print('    这个人现在有 %s 牵豆；支付宝交易号 %s；买家编号 %s' % (d.get('userBeans'), o.get('tradeNo') or '—', ('…' + str(o.get('buyerId'))[-4:]) if o.get('buyerId') else '—'))
            for n in (d.get('notifies') or []):
                try:
                    b = json.loads(n.get('body') or '{}')
                except Exception:
                    b = {}
                print('    通知 %s  %s  验签%s  处理：%s %s  （通知里：金额 %s，收款方和证书上的%s，通知类型 %s，来源 %s）' % (
                    str(n.get('createdAt'))[11:19], n.get('tradeStatus'), '过' if n.get('verified') else '不过', n.get('result'), n.get('note') or '',
                    b.get('total_amount'), '一致' if b.get('seller_id') == cfg.get('sellerId') else '不一致', b.get('notify_type'), n.get('ip')))
            for r in (d.get('refunds') or []):
                print('    退款 %s  ¥%s  扣回 %s 牵豆  %s  %s  %s' % (str(r.get('createdAt'))[11:19], r.get('amountYuan'), r.get('beans'), r.get('status'), r.get('reason'), r.get('note') or ''))
    finally:
        admin.close()


if __name__ == '__main__':
    if STAGE == 'look':
        stage_look()
    elif STAGE == 'off':
        stage_off()
    elif STAGE == 'on':
        stage_on()
    elif STAGE == 'after':
        stage_after()
    else:
        raise SystemExit(__doc__)
    print('\n%s' % ('全部通过' if T.fails == 0 else '有 %d 项没过' % T.fails))
    sys.exit(1 if T.fails else 0)
