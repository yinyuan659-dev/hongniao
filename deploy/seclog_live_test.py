# -*- coding: utf-8 -*-
"""
安全评估补的三样，在服务器上实测（2026-12-02）：操作日志、违法有害词过滤、「必须先认证」开关（发消息、语音也算）。

  python deploy/seclog_live_test.py

先设好 $env:HN_PW 和 $env:PYTHONIOENCODING='utf-8'（要用后台接口：开开关、查日志、改追加词）。
会做的事：
  - 把后台「必须先认证」开关打开，**测完不关**（用户 2026-12-02 定的：打开）。
  - 女测试号给男测试号发 1 条「【自测】…」的正常消息（留在两个测试号的单聊里）；其余要发的都是该被拦下的，发不出去。
  - 用一个专门的「没认证」的号测门槛：第一次跑会注册一个昵称「自测门槛号」的号（设备号存在 deploy/dev_gate.json，不入库），
    注册完马上在后台设成「不显示在广场」；以后再跑用同一个号，不再新注册。
  - 后台追加一个词「自测暗号词」，测完改回原来的。
"""
import asyncio, calendar, io, json, os, sys, time, uuid
from urllib.parse import urlencode

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import group_live_test as T  # noqa: E402  （enter、call、Conn、AdminSession；它的 main 不会跑）

BAD_MSG = '内容里有不能发的词，请改一下再发'
GATE = os.path.join(HERE, 'dev_gate.json')
fails = 0


def ok(cond, label, detail=''):
    global fails
    if not cond:
        fails += 1
    print(('  ✓ ' if cond else '  ✗ ') + label + (('  ← ' + str(detail)[:400]) if (detail != '' and not cond) else ''))
    return cond


def fresh(row, sec=120):
    """这条日志是不是刚写的"""
    try:
        t = calendar.timegm(time.strptime(row['createdAt'][:19], '%Y-%m-%dT%H:%M:%S'))  # 接口给的是 UTC 时间
        return abs(time.time() - t) < sec
    except Exception:
        return False


def net_ok(row):
    return bool(row.get('ip')) and int(row.get('port') or 0) > 0 and bool(row.get('dst')) and bool(row.get('ua'))


async def main():
    admin = T.AdminSession()

    def logs(**q):
        r = admin.call('GET', '/op-logs?' + urlencode(q))
        return (r or {}).get('list') or []

    try:
        print('【1 「必须先认证」开关】')
        before = admin.call('GET', '/kyc/config')
        print('  开关原来是：%s' % ('开' if before.get('required') else '关'))
        r = admin.call('PUT', '/kyc/config', {'required': True})
        ok(r.get('required') is True and admin.call('GET', '/kyc/config').get('required') is True, '打开了')

        ftok, fid, fsid, fname = T.enter(os.path.join(HERE, 'dev_f.json'))
        mtok, mid, msid, mname = T.enter(os.path.join(HERE, 'dev_m.json'))
        fme = T.call('/user/me', ftok)['data']
        mme = T.call('/user/me', mtok)['data']
        print('  女 %s（%s）认证=%s / 男 %s（%s）认证=%s' % (fsid, fname, fme.get('realname'), msid, mname, mme.get('realname')))
        ok(fme.get('realname') is True and mme.get('realname') is True, '两个测试号都做过真人认证')

        print('【2 进入（登录）有日志：账号、设备、时间、来源地址和端口、服务器地址、客户端】')
        await asyncio.sleep(1)
        rows = logs(user=fsid, action='POST /api/auth/enter', size=5)
        row = rows[0] if rows else {}
        ok(bool(rows) and str(row.get('userId')) == fid and row.get('status') == 200 and fresh(row), '女测试号刚才那次进入记了一条', row)
        ok(net_ok(row), '来源地址、来源端口、服务器地址、客户端四样都有', {k: row.get(k) for k in ('ip', 'port', 'dst', 'ua')})
        ok(int(row.get('deviceRow') or 0) > 0 and 'dev=web_' in (row.get('detail') or ''), '记下了是哪台登录设备', row.get('detail'))
        my_ip = row.get('ip') or ''
        print('  这一条：端口 %s，服务器地址 %s，客户端 %s' % (row.get('port'), row.get('dst'), (row.get('ua') or '')[:40]))

        print('【3 聊天连接有日志】')
        F, M = T.Conn(ftok), T.Conn(mtok)
        await F.open(); await M.open()
        await asyncio.sleep(1)
        rows = logs(user=fsid, action='ws.connect', size=3)
        ok(bool(rows) and fresh(rows[0]) and net_ok(rows[0]), '女测试号连上聊天记了一条 ws.connect，四样都有', rows[:1])

        print('【4 正常消息：能发，日志里只有「发给谁、什么类型」，没有内容】')
        r = await F.send(1, mid, '【自测】安全评估：正常消息能发')
        ok(r.get('op') == 'ack', '发出去了', r)
        got = await M.wait(lambda x: x.get('op') == 'msg' and '安全评估：正常消息' in str((x.get('data') or {}).get('content')), 5)
        ok(got is not None, '男测试号收到了')
        await asyncio.sleep(0.8)
        rows = logs(user=fsid, action='ws.send', size=3)
        d = (rows[0].get('detail') if rows else '') or ''
        ok(bool(rows) and fresh(rows[0]) and rows[0].get('status') == 0 and ('to=%s' % mid) in d and 'type=text' in d and ('msg=%s' % r.get('msgId')) in d, '记了一条 ws.send：会话、发给谁、类型、消息号', d)
        ok('自测' not in d and '安全评估' not in d, '日志里没有消息内容')

        print('【5 文字消息里有违法有害词：发不出去，对方收不到，日志里记了命中的词】')
        M.mark()
        r = await F.send(1, mid, '【自测】出售冰 毒')
        ok(r.get('op') == 'error' and r.get('msg') == BAD_MSG, '被拒，提示「%s」' % BAD_MSG, r)
        ok('冰' not in str(r.get('msg')), '提示里不带命中的词')
        ok(await M.wait(lambda x: x.get('op') == 'msg' and '冰' in str((x.get('data') or {}).get('content')), 2) is None, '男测试号没收到')
        await asyncio.sleep(0.8)
        rows = logs(user=fsid, action='block.message', size=3)
        ok(bool(rows) and fresh(rows[0]) and '冰毒' in (rows[0].get('detail') or '') and rows[0].get('status') == 400 and net_ok(rows[0]), '记了一条 block.message，带类别和命中的词', rows[:1])

        print('【6 昵称、签名、动态里有违法有害词：存不进去】')
        r = T.call('/user/me', ftok, {'nickname': '一线牵官方客服'}, 'PUT')
        ok(r.get('code') == 400 and r.get('msg') == BAD_MSG, '昵称改成「一线牵官方客服」被拒（不能冒充平台）', r)
        r = T.call('/user/me', ftok, {'signature': '同城约 炮加我'}, 'PUT')
        ok(r.get('code') == 400 and r.get('msg') == BAD_MSG, '签名里有招嫖的词被拒', r)
        now = T.call('/user/me', ftok)['data']
        ok(now.get('nickname') == fme.get('nickname') and now.get('signature') == fme.get('signature'), '昵称、签名都没变')
        r = T.call('/moments', ftok, {'type': 1, 'content': '【自测】代 孕包成功'})
        ok(r.get('code') == 400 and r.get('msg') == BAD_MSG, '动态里有黑产的词被拒', r)
        r = T.call('/user/me', ftok, {'signature': fme.get('signature') or ''}, 'PUT')
        ok(r.get('code') == 0, '正常的签名照样能存（存的是原来那一句）', r)
        await asyncio.sleep(0.8)
        for act, word in (('block.nickname', '冒充平台'), ('block.signature', '约炮'), ('block.moment', '代孕')):
            rows = logs(user=fsid, action=act, size=2)
            ok(bool(rows) and fresh(rows[0]) and word in (rows[0].get('detail') or ''), '日志里有 %s（%s）' % (act, word), rows[:1])
        rows = logs(user=fsid, action='PUT /api/user/me', size=2)
        ok(bool(rows) and fresh(rows[0]) and rows[0].get('status') == 200, '正常改资料也记了一条（PUT /api/user/me，200）', rows[:1])

        print('【7 后台追加的词】')
        orig = admin.call('GET', '/badwords')
        extra0 = list(orig.get('extra') or [])
        ok(isinstance(orig.get('builtinGroups'), int) and orig.get('builtinGroups') > 0, '后台能看到内置词表有几类、追加了哪些（现在 %d 个）' % len(extra0), orig)
        r = admin.call('PUT', '/badwords', {'extra': extra0 + ['自测暗号词']})
        ok('自测暗号词' in (r.get('extra') or []), '追加了「自测暗号词」', r)
        r = await F.send(1, mid, '来一个自 测 暗号词')
        ok(r.get('op') == 'error' and r.get('msg') == BAD_MSG, '带这个词的消息当场发不出去（不用等）', r)
        r = admin.call('PUT', '/badwords', {'extra': extra0})
        ok((r.get('extra') or []) == extra0, '追加的词改回原来的了', r)

        print('【8 没做真人认证的号：发消息、发动态、打语音都被拦】')
        if os.path.isfile(GATE):
            gdev = json.load(open(GATE, encoding='utf-8'))['deviceId']
            g = T.call('/auth/enter', body={'deviceId': gdev}).get('data') or {}
        else:
            gdev = 'web_' + uuid.uuid4().hex
            g = T.call('/auth/register', body={'deviceId': gdev, 'nickname': '自测门槛号', 'age': 30, 'gender': 1}).get('data') or {}
            if g.get('token'):
                json.dump({'deviceId': gdev}, open(GATE, 'w', encoding='utf-8'))
                print('  新注册了一个没认证的号：%s（设备号存在 deploy/dev_gate.json）' % (g.get('user') or {}).get('shortId'))
        gtok, guser = g.get('token'), g.get('user') or {}
        if ok(bool(gtok) and guser.get('realname') is False, '门槛号能进，而且没做过真人认证', g):
            gid = str(guser['id'])
            r = admin.call('POST', '/users/%s/hidden' % gid, {'hidden': True})
            ok(r.get('hidden') is True, '门槛号设成了「不显示在广场」', r)
            G = T.Conn(gtok)
            await G.open()
            F.mark()
            r = await G.send(1, fid, '【自测】没认证不该发得出去')
            ok(r.get('op') == 'error' and r.get('code') == 'need_kyc', '发消息被拒，带 need_kyc（客户端按它弹「去认证」）', r)
            ok(await F.wait(lambda x: x.get('op') == 'msg' and '没认证不该' in str((x.get('data') or {}).get('content')), 2) is None, '女测试号没收到')
            r = T.call('/moments', gtok, {'type': 1, 'content': '【自测】没认证不该发得出去'})
            ok(r.get('code') == 403 and r.get('reason') == 'need_kyc', '发动态被拒，带 need_kyc', r)
            r = T.call('/call/invite', gtok, {'calleeId': fid, 'type': 1})
            ok(r.get('code') == 403 and r.get('reason') == 'need_kyc', '打语音被拒，带 need_kyc', r)
            await asyncio.sleep(0.8)
            rows = logs(user=gid, action='ws.send', size=2)
            ok(bool(rows) and fresh(rows[0]) and rows[0].get('status') == 403 and '被拒' in (rows[0].get('detail') or ''), '被拒的那次发消息也记了一条（403）', rows[:1])
            rows = logs(user=gid, action='POST /api/call/invite', size=2)
            ok(bool(rows) and fresh(rows[0]) and rows[0].get('status') == 403, '被拒的那次打语音也记了一条（403）', rows[:1])
            await G.close()

        print('【9 查日志】')
        rows = logs(ip=my_ip, size=5)
        ok(bool(my_ip) and bool(rows) and all(x.get('ip') == my_ip for x in rows), '按来源地址能查')
        rows = logs(action='block.', size=20)
        ok(bool(rows) and all((x.get('action') or '').startswith('block.') for x in rows), '按操作类型的开头能查（block. = 被词过滤拦下的）')
        r = T.call('/admin/op-logs')
        ok(r.get('code') == 401, '没登录后台查不了（401）', r)
        r = T.call('/admin/op-logs', ftok)
        ok(r.get('code') == 401, '用普通用户的登录身份也查不了（401）', r)
        rows = logs(user=fsid, action='ws.close', size=1)
        await F.close(); await M.close()
        await asyncio.sleep(1.2)
        rows2 = logs(user=fsid, action='ws.close', size=1)
        ok(bool(rows2) and fresh(rows2[0]) and (not rows or rows2[0].get('id') != rows[0].get('id')), '断开聊天连接记了一条 ws.close')

        print('【收尾】')
        ok(admin.call('GET', '/kyc/config').get('required') is True, '「必须先认证」开关现在是开着的（不关）')
        ok((admin.call('GET', '/badwords').get('extra') or []) == extra0, '追加的词和测试前一样')
    finally:
        admin.close()
    print('\n%s' % ('全部通过' if fails == 0 else '有 %d 项没过' % fails))
    sys.exit(1 if fails else 0)


if __name__ == '__main__':
    asyncio.run(main())
