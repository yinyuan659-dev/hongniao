# -*- coding: utf-8 -*-
"""
「注册时不再按 IP 猜邀请人」在**真服务器**上走一遍（2026-12-12，后端部署以后才有意义）。不用 HN_PW。

  python deploy/noip_live_test.py

做的事（就是 17:58 撞出问题的那个场景）：
  1. 一个全新的浏览器打开男测试号（领队 711405）的推荐链接——服务器记下一条「被打开」（来源就是这台电脑的出口 IP），然后关掉，不注册；
  2. 另一个全新的浏览器（同一个 IP）**不带邀请**注册一个新用户「自测·不猜 时分」；
  3. 核对：她**没有**邀请人，男测试号「通过我注册」没变；她的「旅行」页有「填 TA 的 ID」那一行。
改之前的服务器在第 2 步会把她记到男测试号名下。

⚠ **每跑一次，服务器上多一个真的测试用户**（女，28 岁，纯色头像，没有邀请人），男测试号「30 天内被打开」多 1。跑之前要用户同意；不要随手跑。
   新用户的设备号记在 deploy/dev_noip_last.json（deploy/dev_*.json 不入库）。两个测试号只读。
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
LAST = os.path.join(HERE, 'dev_noip_last.json')


def png():
    b = io.BytesIO()
    Image.new('RGB', (300, 300), (160, 170, 210)).save(b, 'PNG')
    return b.getvalue()


def fresh(b, errors):
    c = b.new_context(viewport={'width': 360, 'height': 780}, device_scale_factor=2, is_mobile=True, locale='zh-CN')
    c.set_default_timeout(40000)
    P = c.new_page()
    P.on('pageerror', lambda e: errors.append(str(e)[:160]))
    return c, P


def main():
    tok_m, id_m, short_m, nick_m = T.enter(os.path.join(HERE, 'dev_m.json'))
    m0 = call('/app/invite/mine', tok_m)['data']
    print('男测试号 %s（%s）开始前：通过他注册 %d 人，30 天内被打开 %d 次' % (nick_m, short_m, m0['invited'], m0['clicks30d']))
    name = '自测·不猜 ' + time.strftime('%H%M')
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
        print('【1 一个全新的浏览器打开他的推荐链接，然后关掉（不注册）】')
        c, P = fresh(b, errors)
        P.goto(m0['link'])
        P.wait_for_url('**/#/register')
        P.wait_for_selector('[data-info=inviter]')
        P.wait_for_timeout(1500)
        c.close()
        m1 = call('/app/invite/mine', tok_m)['data']
        ok(m1['clicks30d'] == m0['clicks30d'] + 1 and m1['invited'] == m0['invited'], '服务器记下了一条「被打开」（%d → %d），「通过我注册」没变' % (m0['clicks30d'], m1['clicks30d']), m1)

        print('【2 另一个全新的浏览器（同一个 IP）不带邀请注册：%s】' % name)
        c, P = fresh(b, errors)
        P.goto(SITE + '/#/start')
        P.wait_for_url('**/#/register')
        P.wait_for_timeout(800)
        ok(P.locator('[data-info=inviter]').count() == 0 and P.evaluate("localStorage.getItem('hn_inviter')") is None, '这个浏览器里没有记着任何邀请，注册页上没有「××邀请你来」')
        P.set_input_files('input[type=file]', {'name': 'a.png', 'mimeType': 'image/png', 'buffer': png()})
        P.wait_for_selector('.avatar img')
        P.fill('input.input', name)
        P.locator('.input.row').click()
        P.locator('.sheet .accent').click()
        P.locator('span', has_text='女').first.click()
        P.locator('button.btn').click()
        P.wait_for_url('**/#/interview')
        tok_n = P.evaluate("localStorage.getItem('pw_token')")
        me = call('/user/me', tok_n)['data']
        json.dump({'deviceId': P.evaluate("localStorage.getItem('pw_device_id')"), 'id': str(me['id']), 'shortId': me.get('shortId'), 'nickname': me['nickname'], 'at': time.strftime('%Y-%m-%d %H:%M:%S')},
                  open(LAST, 'w', encoding='utf-8'), ensure_ascii=False)
        print('    新用户：%s，6 位 ID %s，用户 id %s' % (me['nickname'], me.get('shortId'), me['id']))

        print('【3 她有没有被记到男测试号名下】')
        inv = call('/app/invite/inviter', tok_n)['data']
        ok(inv == {'bound': False, 'inviter': None}, '她没有邀请人（改之前，这里会是男测试号）', inv)
        m2 = call('/app/invite/mine', tok_m)['data']
        ok(m2['invited'] == m0['invited'] and not any(str(u['id']) == str(me['id']) for u in m2['recent']), '男测试号「通过我注册」没变（%d），名单里没有她' % m2['invited'], m2['recent'][:2])
        P.evaluate("sessionStorage.setItem('hn_hall_tab', 'trip')")
        P.goto(SITE + '/#/hall')
        P.wait_for_selector('[data-act=bind-inviter]')
        ok('填 TA 的 ID' in P.inner_text('[data-act=bind-inviter]'), '她的「旅行」页有「是领队邀请你来的？填 TA 的 ID」——要绑得自己填')
        c.close()
        b.close()
    ok(not errors, '页面没有脚本报错', errors)
    print('\n%s' % ('全部通过' if T.fails == 0 else '有 %d 项没过' % T.fails))
    print('服务器上留下了测试用户：%s（6 位 ID %s），没有邀请人' % (me['nickname'], me.get('shortId')))
    sys.exit(1 if T.fails else 0)


if __name__ == '__main__':
    main()
