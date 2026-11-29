# -*- coding: utf-8 -*-
"""
给安卓 / iOS 的解析检查取样本（2026-11-30）：用两个测试号在测试服务器上真走一小段「相亲活动」，
把原生那四处要读的东西——活动详情、消息页「活动提醒」那一行、活动提醒的推送、群里「发起人把时间改成了…」那行灰字——
服务器的原样返回存成 android/app/src/test/resources/event_fixture.json。
里面有两个测试号的用户 id、昵称、头像地址；没有令牌、设备号。

  python deploy/event_app_fixture.py

先设好 $env:HN_PW 和 $env:PYTHONIOENCODING='utf-8'。做法和 event_live_test.py 一样不打扰真实用户：活动放在拉萨、标题以【自测】开头，
两个测试号临时改到拉萨，取完全部还原。取完以后跑安卓的单元测试（EventNativeTest）和 python deploy/ios_decode_check.py。
"""
import asyncio, io, json, os, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import group_live_test as T  # noqa: E402
import event_live_test as E  # noqa: E402
import event_web_test as WT  # noqa: E402  （只用 prepare）

OUT = os.path.join(os.path.dirname(HERE), 'android', 'app', 'src', 'test', 'resources', 'event_fixture.json')
call = T.call


async def take(ft, mt, fid, mid):
    out = {'note': '相亲活动：服务器的原样返回（deploy/event_app_fixture.py 取的，%s）。女测试号是报名的人，男测试号是发起人。' % time.strftime('%Y-%m-%d %H:%M')}
    out['summaryNone'] = call('/event/notices/summary', ft)['data']
    F = T.Conn(ft)
    await F.open()
    try:
        picks = (call('/event/place?q=%s&city=%s' % (E.urllib_quote('布达拉宫广场'), E.urllib_quote(E.CITY)), mt).get('data') or {}).get('list') or []
        body = {'kind': 'hike', 'title': '【自测】布达拉宫广场散步 ' + time.strftime('%H%M'), 'startAt': E.start_in(3), 'place': '布达拉宫广场', 'maleQuota': 2, 'femaleQuota': 2,
                'feeType': 2, 'feeAmount': 50, 'feeTo': 2, 'note': '慢慢走，不赶路'}
        if picks:
            body['pick'] = picks[0]
        F.mark()
        r = call('/event/create', mt, body)
        T.ok(r.get('code') == 0, '男发起一个自测活动（发起人给女生 50 元）', r)
        eid = str(r['data']['id'])
        gid = str(r['data']['group']['id'])
        E.only_test_users(fid, mid, '发布以后')
        out['noticeFrame'] = await F.wait(E.note('新活动', eid))
        T.ok(out['noticeFrame'] is not None, '女收到「新活动」的推送')
        out['summary'] = call('/event/notices/summary', ft)['data']
        T.ok(call('/event/detail/%s/join' % eid, ft, {}).get('code') == 0, '女参与（进群）')
        out['detailJoined'] = call('/event/detail/' + eid, ft)['data']
        out['detailOwner'] = call('/event/detail/' + eid, mt)['data']
        F.mark()
        T.ok(call('/event/mine/%s/update' % eid, mt, {'startAt': E.start_in(4)}).get('code') == 0, '男改时间')
        out['sysTime'] = await F.wait(T.sys_msg(gid, 'event_time'))
        T.ok(out['sysTime'] is not None, '女在群里收到那行灰字「发起人把时间改成了…」')
        out['sysJoin'] = next((f for f in F.frames if T.sys_msg(gid, 'join')(f)), None)
    finally:
        await F.close()
        await E.cleanup(ft, mt, fid, mid)
    return out


def main():
    T.ADMIN = T.AdminSession()
    try:
        ft, fid, _, _ = T.enter(os.path.join(HERE, 'dev_f.json'))
        mt, mid, _, _ = T.enter(os.path.join(HERE, 'dev_m.json'))
        if WT.prepare(ft, mt, fid, mid) is None:
            raise SystemExit('开始前的检查没过，停')
        for t, loc in ((ft, E.F_LOC), (mt, E.M_LOC)):
            call('/user/location', t, {'latitude': loc[0], 'longitude': loc[1]})
        out = asyncio.run(take(ft, mt, fid, mid))
    finally:
        T.ADMIN.close()
    text = json.dumps(out, ensure_ascii=False, indent=1)
    # 样本会进仓库：不能带登录令牌、设备号
    if 'eyJ' in text or 'web_hntest' in text or '"token"' in text:
        raise SystemExit('样本里有像令牌 / 设备号的东西，没有保存')
    io.open(OUT, 'w', encoding='utf-8', newline='\n').write(text + '\n')
    print('存到 %s（%d 字节）' % (OUT, len(text.encode('utf-8'))))
    sys.exit(1 if T.fails else 0)


if __name__ == '__main__':
    main()
