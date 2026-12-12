# -*- coding: utf-8 -*-
"""
推荐链接在**真服务器**上走一遍（2026-12-12，部署以后才有意义）：
用一个全新的浏览器打开男测试号（领队，711405）的推荐链接 → 真的注册一个新用户 → 核对服务器把他记到了男测试号名下。

  python deploy/invite_live_test.py

⚠ **每跑一次，服务器上就多一个真的测试用户**（昵称「自测·邀请 时分」，女，28 岁，头像是一张纯色图），没有接口删，留在那里。
   用户 2026-12-12 同意过跑一次；以后不要随手跑。
不用 HN_PW（不连 SSH、不调后台）。男测试号只读：看他的「通过我注册」「30 天内被打开」前后各是多少，不改他任何东西
（他的领队身份、收款码、线路都不碰）。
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


def png():
    b = io.BytesIO()
    Image.new('RGB', (300, 300), (236, 168, 140)).save(b, 'PNG')
    return b.getvalue()


def main():
    tok_m, id_m, short_m, nick_m = T.enter(os.path.join(HERE, 'dev_m.json'))
    print('推荐人：男测试号 %s（%s）' % (nick_m, short_m))
    m0 = call('/app/invite/mine', tok_m)['data']
    t0 = call('/trip/mine', tok_m)['data']
    print('    开始前：通过他注册 %d 人，30 天内被打开 %d 次；链接 %s' % (m0['invited'], m0['clicks30d'], m0['link']))
    ok(m0['link'] == '%s/t/?u=%s' % (SITE, short_m), '他的推荐链接是 %s/t/?u=%s' % (SITE, short_m), m0['link'])

    name = '自测·邀请 ' + time.strftime('%H%M')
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
        P = c.new_page()
        P.on('pageerror', lambda e: errors.append(str(e)[:160]))
        print('【1 全新的浏览器打开他的链接】')
        P.goto(m0['link'])
        P.wait_for_url('**/#/register', timeout=30000)
        P.wait_for_selector('[data-info=inviter]', timeout=15000)
        ban = P.inner_text('[data-info=inviter]')
        ok(nick_m in ban and '邀请你来一线牵' in ban, '到了注册页，顶上写着「%s 邀请你来一线牵」' % nick_m, ban)
        P.screenshot(path=os.path.join(os.path.dirname(HERE), 'design', 'live', 'invite-live-1-register.png'))
        m1 = call('/app/invite/mine', tok_m)['data']
        ok(m1['clicks30d'] == m0['clicks30d'] + 1 and m1['invited'] == m0['invited'], '他那边「30 天内被打开」多了 1（%d → %d），「通过我注册」还没变' % (m0['clicks30d'], m1['clicks30d']), m1)

        print('【2 真的注册一个新用户：%s】' % name)
        P.set_input_files('input[type=file]', {'name': 'a.png', 'mimeType': 'image/png', 'buffer': png()})
        P.wait_for_selector('.avatar img', timeout=15000)
        P.fill('input.input', name)
        P.locator('.input.row').click()
        P.locator('.sheet .accent').click()
        P.locator('span', has_text='女').first.click()
        P.locator('button.btn').click()
        P.wait_for_url('**/#/interview', timeout=40000)
        ok(P.url.endswith('/#/interview'), '注册成功，去了 AI 红娘的资料收集（没有跳去推荐人的主页）', P.url)
        tok_n = P.evaluate("localStorage.getItem('pw_token')")
        ok(P.evaluate("localStorage.getItem('hn_inviter')") is None, '浏览器里记着的推荐人 ID 清掉了')
        c.close()
        b.close()

    me = call('/user/me', tok_n)['data']
    print('    新用户：%s，6 位 ID %s，用户 id %s' % (me['nickname'], me.get('shortId'), me['id']))
    print('【3 服务器上绑上没有】')
    m2 = call('/app/invite/mine', tok_m)['data']
    ok(m2['invited'] == m0['invited'] + 1, '男测试号「通过我注册」多了 1（%d → %d）' % (m0['invited'], m2['invited']), m2)
    ok(bool(m2['recent']) and str(m2['recent'][0]['id']) == str(me['id']) and m2['recent'][0]['nickname'] == name, '「通过我注册的人」里最上面就是这个新用户', m2['recent'][:1])
    t2 = call('/trip/mine', tok_m)['data']
    ok(t2['invited'] == t0['invited'] + 1, '领队后台那一格「通过我注册」也多了 1（%d → %d）' % (t0['invited'], t2['invited']), t2.get('invited'))
    ok(t2['rank'] == t0['rank'] and t2['orders30'] == t0['orders30'] and len(t2['trips']) == len(t0['trips']), '他别的东西没变（名次、约单数、线路数）')
    h = call('/trip/home', tok_n)['data']
    # /trip/home 的 leader 里只有 self（是不是我自己），没有 mine 这一项（页面上「我的领队」那个标签：不是自己就显示）。
    # 2026-12-12 第一次跑时这里多核对了一个不存在的 mine，报了一条不过；领队本身是对的。
    ok(h.get('leader') and str(h['leader']['id']) == str(id_m) and h['leader'].get('self') is False, '新用户打开「旅行」：最上面的领队是 %s' % nick_m, h.get('leader'))
    print('    （男测试号同时是默认领队，所以「旅行页最上面是他」这一条本身说明不了绑没绑上；绑没绑上看的是上面三条。）')
    ok(not errors, '页面没有脚本报错', errors)
    print('\n%s' % ('全部通过' if T.fails == 0 else '有 %d 项没过' % T.fails))
    print('服务器上留下了测试用户：%s（6 位 ID %s）' % (me['nickname'], me.get('shortId')))
    sys.exit(1 if T.fails else 0)


if __name__ == '__main__':
    main()
