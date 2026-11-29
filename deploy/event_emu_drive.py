# -*- coding: utf-8 -*-
"""
在安卓模拟器里看「相亲活动」时，替另一个测试号和平台（后台还没做）配戏（2026-11-29）。
男测试号 711405、女测试号 997353。一次可以写几个动作，按顺序做，后台只登录一次：

  python deploy/event_emu_drive.py prep            开始前：确认拉萨没有别人 → 记下两个测试号原来的样子 → 临时改到拉萨、位置放到拉萨
  python deploy/event_emu_drive.py create          男发起一个【自测】活动（徒步、AA、地图上选「布达拉宫广场」、3 小时后、男 2 女 2）
  python deploy/event_emu_drive.py create:f        女发起一个【自测】活动（聚餐、给男生 50 元、不在地图上选、5 小时后、男 3 女 1）
  python deploy/event_emu_drive.py join            女参与男最新的那个活动（进群）；join:m = 男参与女最新的
  python deploy/event_emu_drive.py time            男把最新活动的时间往后挪 1 小时（群里出一行灰字，报了名的人收到提醒）；time:f = 女的
  python deploy/event_emu_drive.py place           男把最新活动的地点改成「布达拉宫东门」；place:f = 女的
  python deploy/event_emu_drive.py end             （自测用的后台接口）男最新的活动 8 秒后开始 = 到点结束；end:f = 女的
  python deploy/event_emu_drive.py off             后台下架男最新的活动（原因「自测：下架」）；off:f = 女的
  python deploy/event_emu_drive.py cancel          男取消最新的活动；cancel:f = 女的
  python deploy/event_emu_drive.py show            现在什么样
  python deploy/event_emu_drive.py clean           全部还原（同 event_live_test.py clean）：删掉自测活动，两个测试号改回原来的城市、位置、提醒设置

先设好 $env:HN_PW 和 $env:PYTHONIOENCODING='utf-8'。【不打扰真实用户】的做法和 event_live_test.py 一样：活动都在拉萨、标题以【自测】开头。
一定先 prep 再 create；看完一定 clean。
"""
import asyncio, os, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import group_live_test as T  # noqa: E402
import event_live_test as E  # noqa: E402
import event_web_test as WT  # noqa: E402  （只用 prepare；它的 main 不会跑）

call = T.call


def latest(token, live_only=True):
    """这个号发起的、最新的那个【自测】活动（live_only：只要还没开始、没取消的）"""
    rows = (call('/event/list?tab=mine', token).get('data') or {}).get('list') or []
    rows = [e for e in rows if str(e.get('title', '')).startswith('【自测】') and (not live_only or e.get('state') in ('open', 'full'))]
    return max(rows, key=lambda e: int(e['id'])) if rows else None


def main():
    acts = sys.argv[1:]
    if not acts:
        raise SystemExit(__doc__)
    admin = T.AdminSession()
    T.ADMIN = admin
    ft, fid, fsid, fname = T.enter(os.path.join(HERE, 'dev_f.json'))
    mt, mid, msid, mname = T.enter(os.path.join(HERE, 'dev_m.json'))
    stamp = time.strftime('%H%M')
    try:
        for a in acts:
            act, _, who = a.partition(':')
            tok, other, name = (ft, mt, '女') if who == 'f' else (mt, ft, '男')
            if act == 'prep':
                if WT.prepare(ft, mt, fid, mid) is None:
                    raise SystemExit('prep 没过，停')
                for t, loc in ((ft, E.F_LOC), (mt, E.M_LOC)):
                    call('/user/location', t, {'latitude': loc[0], 'longitude': loc[1]})
                print('prep → 两个测试号临时在拉萨了（城市、位置）')
            elif act == 'create':
                if (call('/user/me', tok).get('data') or {}).get('cityName') != E.CITY:
                    raise SystemExit('这个测试号现在不在拉萨：先 prep（不然会给同城的真实用户发提醒）')
                if who == 'f':
                    body = {'kind': 'meal', 'title': '【自测】八廓街喝甜茶 ' + stamp, 'startAt': E.start_in(5), 'place': '八廓街老光明甜茶馆', 'maleQuota': 3, 'femaleQuota': 1,
                            'feeType': 2, 'feeAmount': 50, 'feeTo': 1, 'note': '自测用的活动'}
                else:
                    picks = (call('/event/place?q=%s&city=%s' % (E.urllib_quote('布达拉宫广场'), E.urllib_quote(E.CITY)), tok).get('data') or {}).get('list') or []
                    body = {'kind': 'hike', 'title': '【自测】布达拉宫广场散步 ' + stamp, 'startAt': E.start_in(3), 'place': '布达拉宫广场', 'maleQuota': 2, 'femaleQuota': 2,
                            'feeType': 1, 'note': '慢慢走，不赶路'}
                    if picks:
                        body['pick'] = picks[0]
                r = call('/event/create', tok, body)
                print('create → %s发起了活动 %s，推给了 %s 个人' % (name, (r.get('data') or {}).get('id'), (r.get('data') or {}).get('notified')), '' if r.get('code') == 0 else r)
                E.only_test_users(fid, mid, '  发布以后')
            elif act == 'join':
                # join = 女参与男的；join:m = 男参与女的
                host_tok, me_tok, me_name = (ft, mt, '男') if who == 'm' else (mt, ft, '女')
                e = latest(host_tok)
                r = call('/event/detail/%s/join' % e['id'], me_tok, {}) if e else {}
                print('join → %s参与了活动 %s，群 %s' % (me_name, e and e['id'], (r.get('data') or {}).get('groupId')), '' if r.get('code') == 0 else r)
            elif act in ('time', 'place', 'cancel'):
                e = latest(tok)
                if not e:
                    print('%s → %s没有还没开始的自测活动' % (a, name))
                    continue
                if act == 'time':
                    r = call('/event/mine/%s/update' % e['id'], tok, {'startAt': E.start_in(4 if who != 'f' else 6)})
                elif act == 'place':
                    r = call('/event/mine/%s/update' % e['id'], tok, {'place': '布达拉宫东门'})
                else:
                    r = call('/event/mine/%s/cancel' % e['id'], tok, {})
                print('%s → 活动 %s：%s' % (a, e['id'], r.get('data') if r.get('code') == 0 else r))
            elif act in ('end', 'off'):
                e = latest(tok)
                if not e:
                    print('%s → %s没有还没开始的自测活动' % (a, name))
                    continue
                r = admin.call('POST', '/events/%s/test-start' % e['id'], {'inSec': 8}) if act == 'end' else admin.call('POST', '/events/%s/off' % e['id'], {'reason': '自测：下架'})
                print('%s → 活动 %s：%s' % (a, e['id'], r))
            elif act == 'show':
                for nm, t in (('女', ft), ('男', mt)):
                    me = call('/user/me', t).get('data') or {}
                    s = call('/event/notices/summary', t).get('data') or {}
                    mine = [(e['id'], e['title'], e['state'], '男 %d/%d 女 %d/%d' % (e['male']['n'], e['male']['quota'], e['female']['n'], e['female']['quota'])) for e in (call('/event/list?tab=mine', t).get('data') or {}).get('list') or []]
                    joined = [(e['id'], e['title'], e['state']) for e in (call('/event/list?tab=joined', t).get('data') or {}).get('list') or []]
                    gs = [r['group']['name'] + '（' + r['group']['state'] + '）' for r in (call('/im/conversations', t).get('data') or []) if r.get('type') == 2]
                    print('%s测试号：城市 %s；提醒未读 %s，最新「%s」；发起的 %s；参加的 %s；消息列表里的群 %s' % (nm, me.get('cityName'), s.get('unread'), (s.get('last') or {}).get('body'), mine, joined, gs))
            elif act == 'clean':
                T.fails = 0
                asyncio.run(E.cleanup(ft, mt, fid, mid))
                print('clean → %s' % ('都还原了' if T.fails == 0 else '有 %d 项没对上，看上面' % T.fails))
            else:
                print('不认识的动作：' + a)
    finally:
        admin.close()


if __name__ == '__main__':
    main()
