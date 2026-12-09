# -*- coding: utf-8 -*-
"""
后台开着「必须先认证」时，没做真人认证的人在网页上发消息 / 发动态 / 评论，看到的是不是「先完成真人认证」的弹框（2026-12-02）。

  python deploy/kyc_web_check.py            测本机刚构建的 web/dist（页面文件用本机的，接口连服务器）
  python deploy/kyc_web_check.py live       测已经部署到服务器上的网页

不用 HN_PW。用的是那个专门的「没认证」的号（878277「自测门槛号」，设备号在 deploy/dev_gate.json，由 seclog_live_test.py 第一次跑时注册）。
要发的东西都会被服务器拒掉，不会留下消息、动态、评论；会在门槛号和女测试号之间留一个空的单聊（没有消息）。
前提：后台「必须先认证」开关是开着的（关着的话这里的东西都发得出去——脚本开头会查，关着就直接停）。
本机模式要先 cd web; npm run build。截图存到 design/live/kyc-web-*.png。
"""
import json, os, sys
from urllib.parse import unquote, urlparse
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import landing_check as L  # noqa: E402  （launch、serve_local、shot；它的 main 不会跑。输出改成 UTF-8 也是它在导入时做的，这里不要再包一层）
import group_live_test as T  # noqa: E402  （只用 call、enter：调几个普通用户的接口）

SITE = 'https://gphnai.com'
LIVE = L.LIVE
fails = 0


def ok(cond, label, detail=''):
    global fails
    if not cond:
        fails += 1
    print(('  ✓ ' if cond else '  ✗ ') + label + (('  ← ' + str(detail)[:300]) if (detail != '' and not cond) else ''))
    return cond


def go(page, hash_path, wait=900):
    page.evaluate('h => { location.hash = h }', hash_path)
    page.wait_for_timeout(wait)


def dialog_of(page, timeout=6000):
    """「先完成真人认证」那个弹框里的字；没弹出来返回空字符串"""
    try:
        page.locator('.mask .dialog h3', has_text='先完成真人认证').wait_for(state='visible', timeout=timeout)
        return page.locator('.mask .dialog').inner_text()
    except Exception:
        return ''


def main():
    gate = os.path.join(HERE, 'dev_gate.json')
    if not os.path.isfile(gate):
        raise SystemExit('没有 deploy/dev_gate.json：先跑一次 python deploy/seclog_live_test.py（它会注册那个没认证的号）')
    gdev = json.load(open(gate, encoding='utf-8'))['deviceId']
    g = T.call('/auth/enter', body={'deviceId': gdev}).get('data') or {}
    gtok = g.get('token')
    if not gtok or (g.get('user') or {}).get('realname') is not False:
        raise SystemExit('门槛号进不去，或者它已经认证过了：%s' % str(g)[:200])
    gid = str(g['user']['id'])
    # 探一下开关：发一条空的动态。开关开着 → 被 need_kyc 拒；关着 → 被「请填写内容」拒。两种都不会真的发出去
    r = T.call('/moments', gtok, {'type': 1, 'content': ''})
    if r.get('reason') != 'need_kyc':
        raise SystemExit('后台「必须先认证」开关是关着的（%s）：这时候没认证的号发得出去东西，这个脚本不能跑。' % str(r.get('msg'))[:80])
    ftok, fid, fsid, fname = T.enter(os.path.join(HERE, 'dev_f.json'))
    # 试评论要有一条门槛号看得到的动态：女测试号现发一条【自测】的，测完删掉
    made = T.call('/moments', ftok, {'type': 1, 'content': '【自测】认证门槛：试评论用，测完就删'})
    mid = str((made.get('data') or {}).get('id') or '') or None
    print('%s：门槛号 %s（没认证）；女测试号 %s；拿来试评论的动态 %s' % ('服务器上的网页' if LIVE else '本机 web/dist', g['user'].get('shortId'), fsid, mid))

    errors, alerts = [], []
    with sync_playwright() as p:
        b, ch = L.launch(p)
        try:
            ctx = b.new_context(viewport={'width': 360, 'height': 700}, device_scale_factor=2, is_mobile=True, has_touch=False, locale='zh-CN')
            ctx.add_init_script("localStorage.setItem('pw_device_id', %s)" % json.dumps(gdev))
            if not LIVE:
                ctx.route('**/*', L.serve_local)
            P = ctx.new_page()
            P.on('pageerror', lambda e: errors.append(str(e)[:200]))
            P.on('dialog', lambda d: (alerts.append(d.message), d.dismiss()))
            P.goto(SITE + '/')
            P.wait_for_url('**/#/plaza', timeout=20000)
            if not LIVE:
                js = [s for s in P.evaluate("[...document.scripts].map(s => s.src)") if '/assets/' in s]
                local = [f for f in os.listdir(os.path.join(L.DIST, 'assets')) if f.endswith('.js')]
                ok(js and os.path.basename(urlparse(js[0]).path) in local, '页面跑的是本机刚构建的那一份', (js, local))

            print('【1 「我的」页】')
            go(P, '#/me', 500)
            try:
                P.get_by_text('未完成', exact=True).first.wait_for(state='visible', timeout=15000)
            except Exception:
                pass
            body = P.inner_text('body')
            ok('真人认证' in body and '未完成' in body, '有「真人认证 · 未完成」那一行')
            ok('做过真人认证才能发消息、发动态、评论' in body, '下面那句说明提到了发消息', body[-300:])
            L.shot(P, 'kyc-web-1-me.png')

            print('【2 聊天页发消息】')
            # 从女测试号的相亲画像点「发消息」进聊天页（和真实用户走的是同一条路）
            go(P, '#/u/%s' % fid, 500)
            conv = ''
            try:
                P.locator('button', has_text='发消息').first.click(timeout=15000)
                P.wait_for_url('**/#/chatroom/*', timeout=15000)
                conv = urlparse(P.url).fragment.split('/chatroom/')[1].split('?')[0]
            except Exception as e:
                errors.append('进聊天页：' + str(e)[:120])
            if ok(bool(conv), '在女测试号的相亲画像上点「发消息」进了聊天页', P.url):
                P.get_by_text(fname, exact=False).first.wait_for(state='visible', timeout=8000)
                box = P.locator('input.input').last
                box.fill('【自测】没认证不该发得出去')
                box.press('Enter')
                txt = dialog_of(P)
                ok('先完成真人认证' in txt and '发消息要先做真人认证' in txt and '1 牵豆' in txt and '去认证' in txt and '以后再说' in txt, '弹出「先完成真人认证」：说了是发消息、认证一次 1 牵豆，有「去认证」「以后再说」', txt)
                ok('实人认证' not in txt, '弹框里统一叫「真人认证」')
                L.shot(P, 'kyc-web-2-chat.png')
                P.wait_for_timeout(600)
                ok(P.locator('.bubble-row.mine').count() == 0, '那条消息没有留在聊天页上（乐观显示的那一条撤回了）', P.locator('.bubble-row.mine').count())
                P.locator('.mask .dialog .btn', has_text='去认证').click()
                P.wait_for_timeout(1200)
                h = unquote(urlparse(P.url).fragment)
                ok(h.startswith('/kyc') and ('next=/chatroom/%s' % conv) in h, '点「去认证」到了认证页，认证完会回这个聊天', P.url)
                L.shot(P, 'kyc-web-3-kyc.png')

            print('【3 发动态】')
            go(P, '#/publish', 1200)
            P.locator('textarea').fill('【自测】没认证不该发得出去')
            P.locator('button.btn').last.click()
            txt = dialog_of(P)
            ok('先完成真人认证' in txt and '发动态要先做真人认证' in txt, '弹出「先完成真人认证」：说了是发动态', txt)
            ok(not alerts, '没有再弹浏览器自带的那种提示框', alerts)
            L.shot(P, 'kyc-web-4-publish.png')
            P.locator('.mask .dialog .muted', has_text='以后再说').click()
            P.wait_for_timeout(400)
            ok(P.locator('.mask .dialog').count() == 0 and P.locator('textarea').input_value() == '【自测】没认证不该发得出去' and unquote(urlparse(P.url).fragment) == '/publish', '点「以后再说」：弹框关了，还在发布页，写的字还在')

            print('【4 评论】')
            if mid:
                go(P, '#/moment/%s' % mid, 500)
                P.get_by_text('试评论用', exact=False).first.wait_for(state='visible', timeout=15000)
                box = P.locator('input.input').last
                box.fill('【自测】没认证不该发得出去')
                box.press('Enter')
                txt = dialog_of(P)
                ok('先完成真人认证' in txt and '评论要先做真人认证' in txt, '弹出「先完成真人认证」：说了是评论', txt)
                L.shot(P, 'kyc-web-5-comment.png')
                P.locator('.mask .dialog .btn', has_text='去认证').click()
                P.wait_for_timeout(1000)
                h = unquote(urlparse(P.url).fragment)
                ok(h.startswith('/kyc') and ('next=/moment/%s' % mid) in h, '点「去认证」到了认证页，认证完会回这条动态', P.url)
                cs = T.call('/moments/%s/comments' % mid, ftok).get('data') or []
                ok(len(cs) == 0, '那条动态下面没有评论（被拒了）', cs)
            else:
                print('  （女测试号那条自测动态没发出去，评论这一段跳过：%s）' % str(made.get('msg'))[:60])
            ctx.close()
        finally:
            b.close()
            if mid:
                d = T.call('/moments/%s' % mid, ftok, None, 'DELETE')
                ok(d.get('code') == 0, '女测试号那条自测动态删掉了', d)
    ok(not errors, '全程没有脚本报错', errors)
    left = T.call('/moments/mine', gtok).get('data') or []
    left = left if isinstance(left, list) else (left.get('list') or left.get('items') or [])
    ok(len(left) == 0, '门槛号名下没有动态（都被拒了）', len(left))
    print('\n%s' % ('全部通过' if fails == 0 else '有 %d 项没过' % fails))
    sys.exit(1 if fails else 0)


if __name__ == '__main__':
    main()
