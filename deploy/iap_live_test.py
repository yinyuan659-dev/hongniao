# -*- coding: utf-8 -*-
"""
iPhone 内购的服务器这一半在服务器上的实测（部署以后才能跑）。先设好 $env:HN_PW 和 $env:PYTHONIOENCODING='utf-8'。

  python deploy/iap_live_test.py          跑一遍
  python deploy/iap_live_test.py clean    只做收尾（上一次没跑完时用）

只用女测试号（997353）。后台接口走 SSH 在服务器上调（group_live_test.AdminSession），管理员密码和令牌不进这台电脑。

**线上只认苹果的根证书，所以这里一笔账都入不了、也不该入**——真的苹果凭证要 App 里真买一次才有（等 Mac 那边在沙盒里测）。
这个脚本能测的是「别的一切」：
  接口都在、不登录进不去；开关默认关；后台开关、沙盒名单、「沙盒给所有账号入账」改了马上生效；账号编号是 UUID、每次一样；
  拿本机造的假凭证（假证书链签的，本机测试里能入账的那几张）交上去：**不管开关开没开、沙盒开没开，一张都不入账**，牵豆一颗不动、订单一张不多；
  乱七八糟的东西交上去不出错；交上来的每一张都在后台「最近交上来的凭证」里留了底、写着为什么不认；
  苹果的订单号不登录查不到；原来充值的那些数（今天收了多少、订单数）不变。
测不了的：真的入账、真的数据库里两个请求同时入同一笔（本机用假库测过：houduan/scripts/iap-try.ts）。

**收尾只动它自己改的东西**：开始时记下后台内购的三样设置（开关、沙盒全开、名单），结束时原样改回去（记在 deploy/dev_iap_state.json 里，
上一次没跑完也能还原；这台电脑上的命令有时会被执行两遍，所以一上来先做一遍收尾）。不建线路、不动收款码、不动领队身份、不动别的测试数据。
会留下的：pay_notify 里十几条「没给入账」的留底（通道 apple_iap，女测试号交的；没有接口删，后台「最近交上来的凭证」里看得到）。
"""
import io, json, os, re, sys, threading

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace', line_buffering=True)
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import group_live_test as T  # noqa: E402  （AdminSession、call、enter；它的 main 不会跑）

ok, call = T.ok, T.call
STATE = os.path.join(HERE, 'dev_iap_state.json')          # deploy/dev_*.json 不入库
FIXTURE = os.path.join(os.path.dirname(HERE), 'houduan', 'scripts', 'iap-fixture.json')
UUID = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
IDS = ['com.wh.hongniang.beans.%d' % y for y in (1, 5, 10, 30, 50, 100)]


def adm(method, path, body=None):
    return T.ADMIN.call(method, '/pay/iap' + path, body)


def restore(orig):
    """把后台内购的三样设置改回 orig 的样子"""
    now = adm('GET', '')
    if 'error' in now:
        return ok(False, '收尾：读不到后台的内购设置', now)
    if now['on'] != orig['on']:
        adm('PUT', '', {'on': orig['on']})
    if now['sandboxAll'] != orig['sandboxAll']:
        adm('PUT', '', {'sandboxAll': orig['sandboxAll']})
    want = set(orig['sandboxIds'])
    for u in now['sandboxUsers']:
        if u['id'] not in want:
            adm('PUT', '', {'sandboxRemove': u['id']})
    end = adm('GET', '')
    same = end['on'] == orig['on'] and end['sandboxAll'] == orig['sandboxAll'] and {u['id'] for u in end['sandboxUsers']} == want
    ok(same, '收尾：后台内购的设置改回开始前的样子（开关 %s、沙盒全开 %s、名单 %d 个）' % ('开' if orig['on'] else '关', '开' if orig['sandboxAll'] else '关', len(want)), end)
    if same and os.path.exists(STATE):
        os.remove(STATE)


def main():
    T.ADMIN = T.AdminSession()
    try:
        if os.path.exists(STATE):
            print('【上一次没跑完：先按记下来的样子还原】')
            restore(json.load(open(STATE, encoding='utf-8')))
        if len(sys.argv) > 1 and sys.argv[1] == 'clean':
            return
        run()
    finally:
        T.ADMIN.close()
    print('\n%s' % ('全部通过' if T.fails == 0 else '有 %d 项没过' % T.fails))
    sys.exit(1 if T.fails else 0)


def run():
    F = json.load(open(FIXTURE, encoding='utf-8'))
    C = F['cases']
    tok, uid, short, nick = T.enter(os.path.join(HERE, 'dev_f.json'))
    print('女测试号：%s（%s）' % (nick, short))

    print('【1 开始前的样子】')
    g0 = adm('GET', '')
    ok('error' not in g0 and isinstance(g0.get('on'), bool) and isinstance(g0.get('sandboxUsers'), list) and [p['id'] for p in g0.get('products', [])] == IDS and g0.get('bundleId') == 'com.wh.hongniang',
       '后台读得到内购的设置：开关、名单、六个商品、包名', g0)
    orig = {'on': g0['on'], 'sandboxAll': g0['sandboxAll'], 'sandboxIds': [u['id'] for u in g0['sandboxUsers']]}
    json.dump(orig, open(STATE, 'w', encoding='utf-8'))
    print('    现在：开关 %s，沙盒全开 %s，名单 %d 个' % ('开' if orig['on'] else '关', '开' if orig['sandboxAll'] else '关', len(orig['sandboxIds'])))
    w0 = call('/ai-wallet', tok)['data']
    s0 = T.ADMIN.call('GET', '/pay/stats')
    o0 = T.ADMIN.call('GET', '/pay/orders?size=100')
    n_apple0 = len([o for o in o0['list'] if o['channel'] == 'apple_iap'])
    log0 = adm('GET', '/log?size=50')
    ok(isinstance(log0, list), '后台读得到「最近交上来的凭证」（现在 %d 条）' % (len(log0) if isinstance(log0, list) else -1), log0)
    ok('apple' in s0['today'] and 'appleCount' in s0['month'] and 'appleSandboxCount' in s0['today'], '后台的合计里多了苹果的那几项', s0)

    try:
        print('【2 不登录进不去】')
        ok(call('/pay/iap/config').get('code') == 401 and call('/pay/iap/finish', body={'jws': C['good']}).get('code') == 401, '不登录：取配置、交凭证都是 401')
        r = call('/pay/result?no=AP2000000812345678')
        ok(r.get('code') == 404, '不登录凭苹果的订单号查不到东西（404）', r)

        print('【3 开关关着】')
        if g0['on']:
            adm('PUT', '', {'on': False})
        c1 = call('/pay/iap/config', tok)['data']
        ok(c1['on'] is False and UUID.match(c1['accountToken'] or '') and [p['id'] for p in c1['products']] == IDS and [p['beans'] for p in c1['products']] == ['1', '5', '10', '30', '50', '100'] and c1['bundleId'] == 'com.wh.hongniang',
           '取配置：on = false；账号编号是 UUID 的样子；六个商品，1 元到 1 牵豆', c1)
        ok(call('/pay/iap/config', tok)['data']['accountToken'] == c1['accountToken'] and c1['accountToken'] != F['token'], '账号编号每次取都一样；和本机测试里那个假账号的不一样')
        r = call('/pay/iap/finish', tok, {'jws': C['good']})
        d = r.get('data') or {}
        ok(r.get('code') == 0 and d.get('state') == 'rejected' and d.get('reason') == 'iap_bad' and d.get('finish') is False and '根证书不是苹果的' in d.get('message', '') and d.get('beans') == '0' and d.get('balance') is None,
           '交一张假凭证（本机测试里能入账的那张）：服务器回 rejected / iap_bad「根证书不是苹果的」，finish = false', r)

        print('【4 后台打开开关】')
        p = adm('PUT', '', {'on': True})
        ok(p.get('on') is True and call('/pay/iap/config', tok)['data']['on'] is True, '后台打开：马上生效，取配置 on = true', p)
        bad = 0
        for name in ('good', 'good10', 'qty3', 'sandbox', 'sandboxSameId', 'tampered', 'algNone', 'otherRoot', 'refunded', 'otherAccount'):
            d = (call('/pay/iap/finish', tok, {'jws': C[name]}).get('data') or {})
            if not (d.get('state') == 'rejected' and d.get('reason') == 'iap_bad' and d.get('finish') is False):
                bad += 1
                print('    ✗ %s → %s' % (name, d))
        ok(bad == 0, '开关开着，交 10 张各式各样的假凭证：一张都不认（全是 iap_bad，finish = false）')
        junk = [{'jws': ''}, {'jws': 'a.b.c'}, {'jws': 123}, {}, {'jws': 'x' * 30000}, {'jws': ['a']}]
        res = [call('/pay/iap/finish', tok, b) for b in junk]
        ok(all(x.get('code') == 0 and (x.get('data') or {}).get('reason') == 'iap_bad' for x in res), '空的、不是字符串的、特别长的：都回 iap_bad，不出错', [x.get('code') for x in res])

        print('【5 沙盒名单】')
        p = adm('PUT', '', {'sandboxAdd': short})
        ok(any(u['id'] == uid and u['shortId'] == short for u in p.get('sandboxUsers', [])) and call('/pay/iap/config', tok)['data']['sandbox'] is True, '把女测试号加进名单：后台名单里有她，她取配置 sandbox = true', p)
        d = (call('/pay/iap/finish', tok, {'jws': C['sandbox']}).get('data') or {})
        ok(d.get('reason') == 'iap_bad' and d.get('finish') is False, '在名单里了，交假的沙盒凭证：照样不认', d)
        e = adm('PUT', '', {'sandboxAdd': '000000'})
        ok('error' in e and '找不到' in str(e['error']), '加一个不存在的 6 位 ID：后台说找不到', e)
        e = adm('PUT', '', {'sandboxAdd': 'abc'})
        ok('error' in e and '6 位' in str(e['error']), '填的不是 6 位数字：后台说请填 6 位 ID', e)
        if uid not in orig['sandboxIds']:
            p = adm('PUT', '', {'sandboxRemove': uid})
            ok(all(u['id'] != uid for u in p.get('sandboxUsers', [])) and call('/pay/iap/config', tok)['data']['sandbox'] is False, '拿出名单：sandbox 变回 false', p)
        if not orig['sandboxAll']:
            p = adm('PUT', '', {'sandboxAll': True})
            ok(p.get('sandboxAll') is True and call('/pay/iap/config', tok)['data']['sandbox'] is True, '打开「沙盒给所有账号入账」：不在名单里的人 sandbox 也是 true', p)
            d = (call('/pay/iap/finish', tok, {'jws': C['sandboxSameId']}).get('data') or {})
            ok(d.get('reason') == 'iap_bad', '沙盒全开着，交假的沙盒凭证：照样不认', d)
            p = adm('PUT', '', {'sandboxAll': False})
            ok(p.get('sandboxAll') is False, '关回去')

        print('【6 好几个请求同时交】')
        out = []
        ts = [threading.Thread(target=lambda: out.append(call('/pay/iap/finish', tok, {'jws': C['good']}))) for _ in range(6)]
        [t.start() for t in ts]
        [t.join(90) for t in ts]
        ok(len(out) == 6 and all(x.get('code') == 0 and (x.get('data') or {}).get('reason') == 'iap_bad' for x in out), '6 个请求同时交同一张假凭证：都回 iap_bad，没有一个出错', [x.get('code') for x in out])

        print('【7 留底】')
        log = adm('GET', '/log?size=50')
        mine = [l for l in log if l.get('userId') == uid][:25]
        ok(len(log) > 0 and log[0].get('userId') == uid and log[0].get('result') == 'rejected' and log[0].get('verified') is False and log[0].get('note') == '根证书不是苹果的' and (log[0].get('user') or {}).get('shortId') == short,
           '后台「最近交上来的凭证」最上面一条：女测试号交的、没给入账、签名没验过、「根证书不是苹果的」', log[:1])
        notes = {l.get('note') for l in mine}
        ok({'根证书不是苹果的', '凭证不对'} <= notes and all(l.get('result') == 'rejected' and l.get('verified') is False and l.get('orderNo') == '' for l in mine), '这一遍交的都留了底，都标着没给入账、没验过签，各写着为什么（%s）' % '、'.join(sorted(n for n in notes if n)), notes)

        print('【8 钱和牵豆一点没动】')
        w1 = call('/ai-wallet', tok)['data']
        ok(w1['balanceMicro'] == w0['balanceMicro'], '女测试号的牵豆前后一样（%s）' % w1['balance'], (w0['balance'], w1['balance']))
        o1 = T.ADMIN.call('GET', '/pay/orders?size=100')
        ok(len(o1['list']) == len(o0['list']) and len([o for o in o1['list'] if o['channel'] == 'apple_iap']) == n_apple0 and o1['counts'] == o0['counts'], '订单一张没多（苹果的单 %d 张），各状态的笔数没变' % n_apple0, (o0['counts'], o1['counts']))
        s1 = T.ADMIN.call('GET', '/pay/stats')
        ok(s1 == s0, '后台的合计前后一样（今天支付宝收到 ¥%s，苹果 ¥%s / %d 笔，沙盒 %d 笔）' % (s1['today']['paid'], s1['today']['apple'], s1['today']['appleCount'], s1['today']['appleSandboxCount']), (s0, s1))
        led = call('/ai-wallet/ledger?kind=topup', tok)['data']
        ok(not any('App Store' in (i.get('note') or '') for i in led.get('items', [])), '她的牵豆明细里没有「App Store」的进账')
    finally:
        print('【收尾】')
        restore(orig)


if __name__ == '__main__':
    main()
