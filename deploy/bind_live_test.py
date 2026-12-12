# -*- coding: utf-8 -*-
"""
「我的邀请人（注册以后补绑）」在**真服务器**上的实测（2026-12-12，后端和网页都部署以后才能跑）。不用 HN_PW（不连 SSH、不调后台）。

  python deploy/bind_live_test.py        只做不改数据的核对（随便跑）：
                                         没登录进不去；两个测试号各自的邀请人是谁；查找认得出领队、认得出「自己」「没有这个 ID」「不是 6 位」；
                                         男测试号去绑他自己邀请来的人 → 不让；该拒的绑定请求一条都没绑上；前后每个数都一样。
  python deploy/bind_live_test.py new    上面那些 + **真的走一遍**：全新的浏览器**不带邀请**注册一个新用户（和在 App 里注册一样，没有邀请人），
                                         打开「旅行」→ 点「填 TA 的 ID」→ 填男测试号（领队 711405）的 ID → 确认 → 核对绑上了、再绑绑不了。

  python deploy/bind_live_test.py look   上面那些 + 看上一次 new 留下的那个用户（只查，不改）。

⚠ **new 之前先想一下这台电脑的出口 IP 48 小时内有没有打开过谁的推荐链接**（invite_live_test.py 会打开男测试号的）：
   有的话，服务器在注册那一下就会把新用户记到那个人名下（见 real() 里的说明），补绑这条路走不了，白留一个用户。2026-12-12 17:58 就是这样。
⚠ `new` **每跑一次，服务器上就多一个真的测试用户**（昵称「自测·补绑 时分」，女，28 岁，头像是一张纯色图），而且她和男测试号的绑定改不回来
   （没有解绑的接口）。跑之前要用户同意；不要随手跑。新用户的设备号记在 deploy/dev_bind_last.json（deploy/dev_*.json 不入库），以后还能用它看。
两个测试号（男 711405 领队、女 997353）：**只查不绑**，他们的邀请人、领队身份、收款码、线路都不碰。
"""
import io, json, os, sys, time
from PIL import Image
from playwright.sync_api import sync_playwright

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace', line_buffering=True)
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import group_live_test as T  # noqa: E402  （call、enter、ok；它的 main 不会跑）

ok, call = T.ok, T.call
SITE = 'https://gphnai.com'
LAST = os.path.join(HERE, 'dev_bind_last.json')


def why(r):
    """How a call was refused: (code, reason)"""
    return r.get('code'), r.get('reason')


def snapshot(tok_m, tok_f):
    """Everything that must not move in the read-only part"""
    return json.dumps([call('/app/invite/inviter', tok_m).get('data'), call('/app/invite/inviter', tok_f).get('data'),
                       call('/app/invite/mine', tok_m)['data']['invited'], call('/app/invite/mine', tok_f)['data']['invited'],
                       call('/trip/mine', tok_m)['data'].get('invited')], ensure_ascii=False, sort_keys=True)


def readonly(tok_m, id_m, short_m, nick_m, tok_f, id_f, short_f, nick_f):
    print('【1 没登录】')
    for label, r in (('问我的邀请人', call('/app/invite/inviter')), ('查一个 ID', call('/app/invite/lookup/' + short_m)), ('绑定', call('/app/invite/bind', body={'code': short_m}))):
        ok(r.get('code') == 401, '没登录%s：401' % label, r)

    print('【2 两个测试号现在的样子（只看）】')
    before = snapshot(tok_m, tok_f)
    im, i_f = call('/app/invite/inviter', tok_m)['data'], call('/app/invite/inviter', tok_f)['data']
    say = lambda d: ('邀请人是 %s（%s）' % (d['inviter']['nickname'], d['inviter']['shortId']) if d.get('inviter') else '有邀请人，但那个账号不在了') if d['bound'] else '没有邀请人'
    print('    男测试号 %s（%s）：%s；女测试号 %s（%s）：%s' % (nick_m, short_m, say(im), nick_f, short_f, say(i_f)))
    ok(isinstance(im.get('bound'), bool) and isinstance(i_f.get('bound'), bool), '「我的邀请人」接口回得出来：bound 是真 / 假')
    hm, hf = call('/trip/home', tok_m)['data'], call('/trip/home', tok_f)['data']
    ok(hm.get('canBindInviter') is False, '男测试号是领队：「旅行」页不出「填 TA 的 ID」那一行', hm.get('canBindInviter'))
    ok(hf.get('canBindInviter') is (not i_f['bound']), '女测试号：%s，「旅行」页%s那一行' % ('没有邀请人' if not i_f['bound'] else '有邀请人', '出' if not i_f['bound'] else '不出'), hf.get('canBindInviter'))

    print('【3 查找（不改任何东西）】')
    if i_f['bound']:
        r = call('/app/invite/lookup/' + short_m, tok_f)
        ok(why(r) == (400, 'bound'), '女测试号已经有邀请人：连查都不让（bound）', r)
    else:
        r = call('/app/invite/lookup/' + short_m, tok_f)
        d = r.get('data') or {}
        ok(r.get('code') == 0 and str(d.get('id')) == id_m and d.get('nickname') == nick_m and d.get('isLeader') is True and d.get('shortId') == short_m, '女测试号查 %s：是 %s，标着领队' % (short_m, nick_m), r)
        ok(sorted(d.keys()) == ['avatar', 'id', 'isLeader', 'nickname', 'shortId'], '只回五样：ID、6 位 ID、昵称、头像、是不是领队', sorted(d.keys()))
        ok(why(call('/app/invite/lookup/' + short_f, tok_f)) == (400, 'self'), '查自己的 ID：不让（self）')
        ok(why(call('/app/invite/lookup/000000', tok_f)) == (404, 'not_found'), '查 000000：没有这个 ID（not_found）')
        for bad in ('12345', '1234567', 'abcdef'):
            ok(why(call('/app/invite/lookup/' + bad, tok_f)) == (400, 'bad_code'), '查 %s：不是 6 位数字（bad_code）' % bad)

    print('【4 该拒的绑定，一条都绑不上】')
    if not i_f['bound']:
        for body, want, label in (({'code': short_f}, (400, 'self'), '绑自己'), ({'code': '000000'}, (404, 'not_found'), '绑一个不存在的 ID'), ({'code': '12'}, (400, 'bad_code'), '绑「12」'), ({}, (400, 'bad_code'), '什么都不带')):
            r = call('/app/invite/bind', tok_f, body=body)
            ok(why(r) == want, '女测试号%s：不让（%s）' % (label, want[1]), r)
    if not im['bound']:
        # People the male test account invited (the 2026-12-12 link test left at least one): binding one of them back must be refused
        # 「自测·邀请 1730」(597135) registered through his link on 2026-12-12; plus whoever the last `new` run left behind
        rec = {str(u['id']) for u in call('/app/invite/mine', tok_m)['data']['recent']}
        known = ['597135'] + ([json.load(open(LAST, encoding='utf-8')).get('shortId')] if os.path.exists(LAST) else [])
        kid_short = next((s for s in known if s and str((call('/app/invite/card/' + s).get('data') or {}).get('id')) in rec), None)
        if kid_short:
            ok(why(call('/app/invite/lookup/' + kid_short, tok_m)) == (400, 'loop'), '男测试号查他自己邀请来的人（%s）：不让（loop）' % kid_short)
            ok(why(call('/app/invite/bind', tok_m, body={'code': kid_short})) == (400, 'loop'), '男测试号去绑她：不让（loop）')
        else:
            print('    （男测试号名下没有人，或者取不到她的 6 位 ID：反过来绑这一条没测）')
    ok(snapshot(tok_m, tok_f) == before, '上面这些做完：两个测试号的邀请人、「通过我注册」的人数，和开始前一模一样')


def png():
    b = io.BytesIO()
    Image.new('RGB', (300, 300), (150, 190, 160)).save(b, 'PNG')
    return b.getvalue()


def real(tok_m, id_m, short_m, nick_m, f_short):
    name = '自测·补绑 ' + time.strftime('%H%M')
    print('【5 真的走一遍：不带邀请注册「%s」→ 在「旅行」页补填 %s】' % (name, short_m))
    m0 = call('/app/invite/mine', tok_m)['data']
    t0 = call('/trip/mine', tok_m)['data']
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
        c = b.new_context(viewport={'width': 360, 'height': 780}, device_scale_factor=2, is_mobile=True, locale='zh-CN')
        c.set_default_timeout(40000)
        P = c.new_page()
        P.on('pageerror', lambda e: errors.append(str(e)[:160]))
        P.goto(SITE + '/#/start')
        P.wait_for_url('**/#/register')
        P.wait_for_timeout(800)
        ok(P.locator('[data-info=inviter]').count() == 0, '注册页上没有「××邀请你来」那一行（没带邀请）')
        P.set_input_files('input[type=file]', {'name': 'a.png', 'mimeType': 'image/png', 'buffer': png()})
        P.wait_for_selector('.avatar img')
        P.fill('input.input', name)
        P.locator('.input.row').click()
        P.locator('.sheet .accent').click()
        P.locator('span', has_text='女').first.click()
        P.locator('button.btn').click()
        P.wait_for_url('**/#/interview')
        tok_n = P.evaluate("localStorage.getItem('pw_token')")
        dev_n = P.evaluate("localStorage.getItem('pw_device_id')")
        me = call('/user/me', tok_n)['data']
        json.dump({'deviceId': dev_n, 'id': str(me['id']), 'shortId': me.get('shortId'), 'nickname': me['nickname'], 'at': time.strftime('%Y-%m-%d %H:%M:%S')}, open(LAST, 'w', encoding='utf-8'), ensure_ascii=False)
        print('    新用户：%s，6 位 ID %s，用户 id %s' % (me['nickname'], me.get('shortId'), me['id']))
        i0 = call('/app/invite/inviter', tok_n)['data']
        if i0.get('bound'):
            # 2026-12-12 17:58 第一次跑就遇到了：没带邀请码，服务器在注册那一下自己把她记到了男测试号名下——
            # auth.service.ts 的 attributeInvite 第二条路：48 小时内、同一个出口 IP、同一种平台，有人打开过推荐链接而那条记录还没被认领。
            # （17:30 那次用链接注册是按邀请码认的，那条「打开」记录没被认领，留给了同一个 IP 上下一个注册的人。）
            ok(False, '刚注册完应该没有邀请人，但服务器已经按「48 小时内同一个 IP 打开过推荐链接」把她记到了 %s 名下——补绑这条路这次走不了'
               % ((i0.get('inviter') or {}).get('nickname')), i0)
            c.close()
            b.close()
            bound_checks(tok_n, me, tok_m, str((i0.get('inviter') or {}).get('id')), short_m, f_short)
            print('服务器上留下了测试用户：%s（6 位 ID %s），邀请人是 %s（注册时服务器自己认的），改不回来' % (me['nickname'], me.get('shortId'), (i0.get('inviter') or {}).get('nickname')))
            return
        ok(i0 == {'bound': False, 'inviter': None}, '刚注册完：没有邀请人', i0)
        ok(call('/app/invite/mine', tok_m)['data']['invited'] == m0['invited'], '男测试号「通过我注册」还没变（%d）' % m0['invited'])

        P.evaluate("sessionStorage.setItem('hn_hall_tab', 'trip')")
        P.goto(SITE + '/#/hall')
        P.wait_for_selector('[data-act=bind-inviter]')
        ok('填 TA 的 ID' in P.inner_text('[data-act=bind-inviter]'), '打开「旅行」：领队卡下面有一行「是领队邀请你来的？填 TA 的 ID」')
        P.screenshot(path=os.path.join(os.path.dirname(HERE), 'design', 'live', 'inviter-live-1-travel.png'))
        P.locator('[data-act=bind-inviter]').click()
        P.wait_for_selector('[data-f=code]')
        P.fill('[data-f=code]', short_m)
        P.locator('[data-act=lookup]').click()
        P.wait_for_selector('[data-info=inviter-found]')
        card = P.inner_text('[data-info=inviter-found]')
        ok(nick_m in card and '认证领队' in card and ('ID ' + short_m) in card, '填 %s 点「查找」：出来的是 %s、认证领队' % (short_m, nick_m), card)
        ok(call('/app/invite/inviter', tok_n)['data']['bound'] is False, '只是查到，还没绑')
        P.screenshot(path=os.path.join(os.path.dirname(HERE), 'design', 'live', 'inviter-live-2-found.png'))
        P.locator('[data-act=bind]').click()
        P.wait_for_selector('[data-info=inviter-bound]')
        ok(nick_m in P.inner_text('[data-info=inviter-bound]') and P.locator('[data-f=code]').count() == 0, '点确认：页面变成「邀请人是 %s」，输入框没了' % nick_m)
        P.screenshot(path=os.path.join(os.path.dirname(HERE), 'design', 'live', 'inviter-live-3-bound.png'))
        P.locator('.hn-nav .hn-icbtn').click()
        P.wait_for_selector('[data-act=my-leader]')
        P.wait_for_timeout(1500)
        ok(P.locator('[data-act=bind-inviter]').count() == 0 and nick_m in P.inner_text('[data-act=my-leader]'), '点返回回到「旅行」：最上面是 %s，那行小字没了' % nick_m)
        P.goto(SITE + '/#/me')
        P.wait_for_function("[...document.querySelectorAll('.me-cell')].some(e => e.innerText.includes('我的邀请人') && e.innerText.includes(%s))" % json.dumps(nick_m))
        ok(True, '「我的」页「我的邀请人」那一行右边写着 %s' % nick_m)
        c.close()
        b.close()

    print('【6 服务器上绑上没有】')
    i1 = call('/app/invite/inviter', tok_n)['data']
    ok(i1['bound'] is True and str(i1['inviter']['id']) == id_m and i1['inviter']['isLeader'] is True, '新用户的邀请人是男测试号', i1)
    m2 = call('/app/invite/mine', tok_m)['data']
    ok(m2['invited'] == m0['invited'] + 1 and str(m2['recent'][0]['id']) == str(me['id']), '男测试号「通过我注册」多了 1（%d → %d），名单最上面就是她' % (m0['invited'], m2['invited']), m2['recent'][:1])
    ok(m2['clicks30d'] == m0['clicks30d'], '「30 天内被打开」没变（她没点过链接）')
    t2 = call('/trip/mine', tok_m)['data']
    ok(t2['invited'] == t0['invited'] + 1 and t2['rank'] == t0['rank'] and t2['orders30'] == t0['orders30'] and len(t2['trips']) == len(t0['trips']), '领队后台那一格也多了 1；他的名次、约单数、线路数没变')
    bound_checks(tok_n, me, tok_m, id_m, short_m, f_short)
    ok(not errors, '页面没有脚本报错', errors)
    print('服务器上留下了测试用户：%s（6 位 ID %s），邀请人是男测试号，改不回来' % (me['nickname'], me.get('shortId')))


def bound_checks(tok_n, me, tok_m, inviter_id, short_m, f_short):
    """A user who already has an inviter: nothing can change it. Every call here is refused by the server, so nothing is written."""
    print('【7 有了邀请人以后改不了（%s）】' % me['nickname'])
    ok(call('/trip/home', tok_n)['data'].get('canBindInviter') is False, '她的「旅行」页不出「填 TA 的 ID」')
    ok(why(call('/app/invite/bind', tok_n, body={'code': f_short})) == (400, 'bound'), '再去绑别人（女测试号）：不让（bound）')
    ok(why(call('/app/invite/bind', tok_n, body={'code': short_m})) == (400, 'bound'), '再绑一次同一个人：也不让')
    ok(why(call('/app/invite/lookup/' + f_short, tok_n)) == (400, 'bound'), '连查都不让查了')
    now = call('/app/invite/inviter', tok_n)['data']
    ok(now['bound'] is True and str(now['inviter']['id']) == inviter_id, '邀请人还是原来那个（%s）' % now['inviter']['nickname'], now)
    if not call('/app/invite/inviter', tok_m)['data']['bound']:
        ok(why(call('/app/invite/bind', tok_m, body={'code': me['shortId']})) == (400, 'loop'), '男测试号反过来绑她：不让（loop）')
        ok(call('/app/invite/inviter', tok_m)['data'] == {'bound': False, 'inviter': None}, '男测试号自己还是没有邀请人')


def look_last(tok_m, short_m, f_short):
    """`look`: the user the last `new` run left behind, API only, nothing is written"""
    if not os.path.exists(LAST):
        raise SystemExit('没有 deploy/dev_bind_last.json（还没跑过 new）')
    tok_n, id_n, short_n, nick_n = T.enter(LAST)
    now = call('/app/invite/inviter', tok_n)['data']
    print('【上一次留下的测试用户：%s（%s）】%s' % (nick_n, short_n, '邀请人是 %s（%s）' % (now['inviter']['nickname'], now['inviter']['shortId']) if now.get('inviter') else '没有邀请人'))
    if now.get('bound'):
        bound_checks(tok_n, {'nickname': nick_n, 'shortId': short_n}, tok_m, str(now['inviter']['id']), short_m, f_short)


def main():
    tok_m, id_m, short_m, nick_m = T.enter(os.path.join(HERE, 'dev_m.json'))
    tok_f, id_f, short_f, nick_f = T.enter(os.path.join(HERE, 'dev_f.json'))
    im0 = call('/app/invite/inviter', tok_m).get('data')
    readonly(tok_m, id_m, short_m, nick_m, tok_f, id_f, short_f, nick_f)
    if len(sys.argv) > 1 and sys.argv[1] == 'new':
        real(tok_m, id_m, short_m, nick_m, short_f)
        ok(call('/app/invite/inviter', tok_m).get('data') == im0, '男测试号自己的邀请人和开始前一样')
    if len(sys.argv) > 1 and sys.argv[1] == 'look':
        look_last(tok_m, short_m, short_f)
    print('\n%s' % ('全部通过' if T.fails == 0 else '有 %d 项没过' % T.fails))
    sys.exit(1 if T.fails else 0)


if __name__ == '__main__':
    main()
