# -*- coding: utf-8 -*-
"""
在服务器上用两个测试号（女 997353、男 711405）实测「相亲活动」后端（2026-11-29，样稿 design/15-event.html）。
后台接口通过 SSH 在服务器上调（只登录一次）。先设好 $env:HN_PW 和 $env:PYTHONIOENCODING='utf-8'。

  python deploy/event_live_test.py          跑一遍
  python deploy/event_live_test.py clean    只做收尾（上一次没跑完时用）

【不打扰真实用户】发布活动会给同城的异性发提醒。所以测试活动都放在拉萨（先查过：除了两个测试号，没有人的城市是拉萨、也没有人的位置在拉萨附近，
有的话直接停），并临时把两个测试号的城市改成拉萨、位置改到拉萨。每一段测完都查一遍：活动提醒只发给了这两个测试号。

测完还原：自测的活动（标题以【自测】开头）和它们的群、提醒、举报彻底删掉；两个测试号的城市、位置、提醒设置改回原来的。
位置原来是空的时候接口改不回空，是在服务器上用一句只认这两个测试号 id 的 UPDATE 改回去的。
不碰线路、领队这些（用户留着的测试数据）。和 AI 聊那一段会花女测试号一点牵豆。
"""
import asyncio, json, math, os, sys, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import group_live_test as T  # noqa: E402
import beans  # noqa: E402

call, admin = T.call, T.admin
CHECKS = [0]


def ok(cond, label, detail=''):
    """和 group_live_test 的 ok 一样，多数一下一共核对了几项"""
    CHECKS[0] += 1
    return T.ok(cond, label, detail)


CITY = '拉萨'
# 拉萨市中心一带（手机定位那一套坐标）。F 在布达拉宫附近，M 离她两三公里
F_LOC = (29.6540, 91.1180)
M_LOC = (29.6480, 91.1420)
# 离拉萨市中心二十多公里的地方（曲水方向），测「超出他设的公里数就不推」
FAR_LOC = (29.5000, 90.9500)


def km(a, b):
    r = math.radians
    h = math.sin(r(b[0] - a[0]) / 2) ** 2 + math.cos(r(a[0])) * math.cos(r(b[0])) * math.sin(r(b[1] - a[1]) / 2) ** 2
    return 6371.0088 * 2 * math.asin(min(1, math.sqrt(h)))


def start_in(hours):
    """北京时间，现在往后几小时，「YYYY-MM-DD HH:mm」"""
    return time.strftime('%Y-%m-%d %H:%M', time.gmtime(time.time() + 8 * 3600 + hours * 3600))


def sql(query):
    """在服务器的库里跑一句（只在这个脚本里用：查，或者把两个测试号的位置改回原来的）。返回每行按制表符分开的格子"""
    q = query.strip().rstrip(';')
    # 一定要带 --default-character-set=utf8mb4：不带的话中文进出都会变成「??」（第一次跑就是这样把两个测试号的城市改坏的）
    script = "cd /opt/hongniang\ndocker compose exec -T mysql sh -c 'exec mysql --default-character-set=utf8mb4 -uroot -p\"$MYSQL_ROOT_PASSWORD\" hongniang -N 2>/dev/null' <<'HNSQLEOF'\n" + q + ";\nHNSQLEOF\n"
    c = beans.remote.connect()
    try:
        stdin, stdout, _ = c.exec_command('bash -s', timeout=60)
        stdin.write(script)
        stdin.channel.shutdown_write()
        text = stdout.read().decode('utf-8', 'replace')
    finally:
        c.close()
    return [line.split('\t') for line in text.splitlines() if line.strip()]


def ev(event, eid=None):
    def pred(f):
        d = f.get('data') or {}
        return f.get('op') == 'event' and d.get('event') == event and (eid is None or str(d.get('eventId')) == str(eid))
    return pred


def note(title, eid=None):
    def pred(f):
        d = f.get('data') or {}
        return f.get('op') == 'notify' and f.get('event') == 'event' and d.get('title') == title and (eid is None or str(d.get('refId')) == str(eid))
    return pred


def card_of(token, tab, eid, city=None):
    r = call('/event/list?tab=%s%s' % (tab, ('&city=' + urllib_quote(city)) if city else ''), token).get('data') or {}
    return next((c for c in (r.get('list') or []) if str(c.get('id')) == str(eid)), None)


def urllib_quote(s):
    import urllib.parse
    return urllib.parse.quote(s)


async def fresh_minute():
    """发起活动的接口每个 IP 一分钟只让调 10 次（含被拒的）。测试里调得密，每一大段开始前等到下一分钟，免得撞上"""
    wait = 60 - time.time() % 60 + 1
    print('  （等 %.0f 秒，到下一分钟再接着测：发起活动的接口一分钟只让调 10 次）' % wait)
    await asyncio.sleep(wait)


def only_test_users(fid, mid, label):
    rows = sql("SELECT COUNT(*) FROM notification WHERE kind='event' AND user_id NOT IN (%s, %s)" % (fid, mid))
    ok(rows and rows[0][0] == '0', label + '：活动提醒只发给了两个测试号（别人 0 条）', rows)


async def delete_tests():
    n = 0
    for cat in ('all',):
        lst = await admin('GET', '/events?cat=%s&size=100' % cat)
        for e in lst.get('list') or []:
            if str(e.get('title', '')).startswith('【自测】'):
                r = await admin('POST', '/events/%s/delete-test' % e['id'])
                ok(not r.get('error'), '删掉自测活动 %s %s' % (e['id'], e['title']), r)
                n += 1
            else:
                print('  ！不是自测的活动，没动：%s %s' % (e['id'], e.get('title')))
    return n


def load_state():
    p = os.path.join(os.environ.get('TEMP', '.'), 'hn_event_test_state.json')
    return p, (json.load(open(p, encoding='utf-8')) if os.path.exists(p) else None)


async def restore(ft, mt, fid, mid):
    """把两个测试号的城市、位置、提醒设置改回原来的（原来的样子开始前记在一个临时文件里；没有这个文件就不动）"""
    p, st = load_state()
    for tok in (ft, mt):
        call('/event/settings', tok, {'notify': True, 'km': 10, 'kinds': []})
    if not st:
        print('  （没有找到开始前记下的样子，城市和位置没动）')
        return
    for name, tok, uid in (('女', ft, fid), ('男', mt, mid)):
        o = st[uid]
        call('/user/me', tok, {'cityName': o['city'], 'cityCode': o['code']}, method='PUT')
        if o['lat'] is None:
            sql('UPDATE user SET latitude = NULL, longitude = NULL WHERE id = %d AND id IN (%d, %d)' % (int(uid), int(fid), int(mid)))
        else:
            call('/user/location', tok, {'latitude': float(o['lat']), 'longitude': float(o['lng'])})
        # 城市用接口核对（接口进出的中文不会走样），位置和设置用库里的值核对
        me = call('/user/me', tok).get('data') or {}
        row = sql('SELECT IFNULL(latitude, "NULL"), IFNULL(longitude, "NULL"), event_notify, event_km, CONCAT("[", event_kinds, "]") FROM user WHERE id = %d' % int(uid))[0]
        want = ['NULL' if o['lat'] is None else o['lat'], 'NULL' if o['lng'] is None else o['lng'], '1', '10', '[]']
        ok(me.get('cityName') == o['city'] and me.get('cityCode') == o['code'] and '?' not in str(me.get('cityName')) and row == want,
           '%s测试号改回原来的：城市「%s」、位置%s、提醒设置是默认的' % (name, o['city'] or '（空）', '是空的' if o['lat'] is None else '有'), (me.get('cityName'), me.get('cityCode'), row, want))
    os.remove(p)


async def cleanup(ft, mt, fid, mid):
    await delete_tests()
    await restore(ft, mt, fid, mid)
    left = await admin('GET', '/events?cat=all')
    ok(not [e for e in (left.get('list') or []) if str(e.get('title', '')).startswith('【自测】')], '没有自测活动了（现在一共 %s 个活动）' % left.get('total'), left.get('total'))
    rows = sql("SELECT (SELECT COUNT(*) FROM notification WHERE kind='event'), (SELECT COUNT(*) FROM chat_group WHERE kind='event'), (SELECT COUNT(*) FROM report WHERE target_type='event'), (SELECT COUNT(*) FROM trip WHERE status=1), (SELECT COUNT(*) FROM user WHERE is_leader=1)")
    ok(rows and rows[0][:3] == ['0', '0', '0'], '库里没有活动提醒、活动群、活动举报了', rows)
    print('  （用户留着的测试数据：上架的线路 %s 条、领队 %s 位——这个脚本没动它们）' % (rows[0][3], rows[0][4]))
    for name, tok in (('女', ft), ('男', mt)):
        ok(not [r for r in (call('/im/conversations', tok).get('data') or []) if r.get('type') == 2 and (r.get('group') or {}).get('kind') == 'event'], '%s测试号的消息列表里没有活动群' % name)


async def main():
    T.ADMIN = T.AdminSession()
    ft, fid, fsid, fname = T.enter(r'D:\hongniao\deploy\dev_f.json')
    mt, mid, msid, mname = T.enter(r'D:\hongniao\deploy\dev_m.json')
    print('女 %s（%s）/ 男 %s（%s）' % (fsid, fname, msid, mname))
    if len(sys.argv) > 1 and sys.argv[1] == 'clean':
        await cleanup(ft, mt, fid, mid)
        T.ADMIN.close()
        sys.exit(1 if T.fails else 0)

    stamp = time.strftime('%H%M%S')
    print('【0 开始前：不能打扰到真实用户】')
    others = sql("SELECT COUNT(*) FROM user WHERE id NOT IN (%s, %s) AND (city_name = '%s' OR (latitude BETWEEN 28.6 AND 30.7 AND longitude BETWEEN 89.9 AND 92.4))" % (fid, mid, CITY))
    if not ok(others and others[0][0] == '0', '除了两个测试号，没有人的城市是拉萨、也没有人的位置在拉萨周围 100 公里里', others):
        T.ADMIN.close()
        sys.exit(1)
    p, st = load_state()
    if st is None:
        rows = {r[0]: r for r in sql('SELECT id, IFNULL(latitude, "NULL"), IFNULL(longitude, "NULL"), gender FROM user WHERE id IN (%s, %s)' % (fid, mid))}
        st = {}
        for uid, tok in ((fid, ft), (mid, mt)):
            me = call('/user/me', tok).get('data') or {}
            r = rows[uid]
            # 城市从接口取（中文不会走样）；位置接口不给，从库里取
            st[uid] = {'city': me.get('cityName') or '', 'code': me.get('cityCode') or '', 'lat': None if r[1] == 'NULL' else r[1], 'lng': None if r[2] == 'NULL' else r[2], 'gender': r[3]}
        if any('?' in v['city'] or '?' in v['code'] for v in st.values()):
            print('  ✗ 测试号现在的城市里有问号，像是上一次改坏了，先停下来看')
            T.ADMIN.close()
            sys.exit(1)
        json.dump(st, open(p, 'w', encoding='utf-8'), ensure_ascii=False)
    print('  两个测试号原来的样子记下了：女 城市「%s」位置%s；男 城市「%s」位置%s' % (st[fid]['city'], '有' if st[fid]['lat'] else '空', st[mid]['city'], '有' if st[mid]['lat'] else '空'))
    ok(st[fid]['gender'] == '2' and st[mid]['gender'] == '1', '女测试号是女、男测试号是男')
    if await delete_tests():
        print('  （上一次留下的自测活动先删了）')
    base = sql("SELECT (SELECT COUNT(*) FROM `event`), (SELECT COUNT(*) FROM notification WHERE kind='event'), (SELECT COUNT(*) FROM chat_group)")[0]
    print('  开始前库里：活动 %s 个、活动提醒 %s 条、群 %s 个' % tuple(base))

    for tok, loc in ((ft, F_LOC), (mt, M_LOC)):
        call('/user/me', tok, {'cityName': CITY, 'cityCode': ''}, method='PUT')
        call('/user/location', tok, {'latitude': loc[0], 'longitude': loc[1]})
        call('/event/settings', tok, {'notify': True, 'km': 10, 'kinds': []})
    ok((call('/user/me', ft).get('data') or {}).get('cityName') == CITY and (call('/user/me', mt).get('data') or {}).get('cityName') == CITY, '两个测试号的城市临时改成拉萨、位置改到拉萨')

    F, M = T.Conn(ft), T.Conn(mt)
    await F.open(); await M.open()
    try:
        print('【1 提醒设置】')
        s = call('/event/settings', ft).get('data') or {}
        ok(s.get('notify') is True and s.get('km') == 10 and s.get('kinds') == [] and s.get('kmChoices') == [5, 10, 30, 0] and len(s.get('allKinds') or []) == 7 and s.get('hasLoc') is True, '默认：开着、10 公里、类型都要；能选 5 / 10 / 30 / 全城、7 种类型', s)
        ok(call('/event/settings', ft, {'km': 7}).get('code') == 400, '公里数填 7：被拒')
        s = call('/event/settings', ft, {'km': 30, 'kinds': ['hike', 'camp', 'nothing']}).get('data') or {}
        ok(s.get('km') == 30 and s.get('kinds') == ['hike', 'camp'], '改成 30 公里、只要徒步和露营（不认识的类型丢掉）', s)
        s = call('/event/settings', ft, {'kinds': ['hike', 'camp', 'ride', 'frisbee', 'board', 'meal', 'other'], 'km': 10}).get('data') or {}
        ok(s.get('kinds') == [] and s.get('km') == 10, '七种全选 = 都要（存成空的）', s)
        for tok in (ft, mt):
            n = call('/event/notices/summary', tok).get('data') or {}
            ok(n.get('unread') == 0 and n.get('last') is None, '还没收到过活动提醒：未读 0、没有最新一条（消息页那一行不显示）', n)
        for tab in ('near', 'joined', 'mine'):
            r = call('/event/list?tab=' + tab, ft).get('data') or {}
            ok(r.get('list') == [] and r.get('hasLoc') is True and r.get('city') == CITY, '「%s」是空的' % tab, r)

        print('【2 查集合地点（真的去问高德）】')
        r = call('/event/place?q=%s&city=%s' % (urllib_quote('布达拉宫'), urllib_quote(CITY)), ft).get('data') or {}
        picks = r.get('list') or []
        ok(r.get('ok') is True and 1 <= len(picks) <= 3 and '布达拉宫' in picks[0]['name'] and picks[0]['city'] == CITY and len(picks[0]['sig']) == 32 and r.get('hasLoc') is True,
           '查「布达拉宫」：%s' % '、'.join('%s（%s）' % (x['name'], x['district']) for x in picks), r)
        pick = picks[0]
        d_pick = km((pick['lat'], pick['lng']), F_LOC)
        ok(d_pick < 5, '查到的点离女测试号的位置 %.1f 公里（都在布达拉宫一带，坐标是换算过的）' % d_pick)
        ok((call('/event/place?q=%s' % urllib_quote('宫'), ft).get('data') or {}).get('list') == [], '只说一个字：不查，返回空的')

        print('【3 发起：填的东西要对】')
        A = {'kind': 'hike', 'title': '【自测】布达拉宫广场散步 ' + stamp, 'startAt': start_in(2), 'place': '布达拉宫广场', 'pick': pick,
             'maleQuota': 2, 'femaleQuota': 2, 'feeType': 1, 'note': '慢慢走，不赶路'}
        for k, v, why in (('feeType', 3, '费用类型不认识'), ('startAt', start_in(0.5), '半小时以后就开始'), ('note', '加我微信 abc123456', '说明里留微信号'), ('maleQuota', 0, '男生 0 人'),
                          ('pick', {**pick, 'lat': pick['lat'] + 0.01}, '地点的坐标被改过')):
            r = call('/event/create', ft, {**A, k: v})
            ok(r.get('code') == 400, '%s：被拒（%s）' % (why, r.get('msg')), r)

        print('【4 发起活动 A（女发起，AA，地点是地图上选的）】')
        await M.ws.send(json.dumps({'op': 'watch', 'topic': 'event', 'on': True}))
        await asyncio.sleep(0.5)
        F.mark(); M.mark()
        r = call('/event/create', ft, A)
        ok(r.get('code') == 0 and r['data'].get('notified') == 1 and (r['data'].get('group') or {}).get('conversationId'), '发布成功，推给了 1 个人，返回了活动群', r)
        aid = str(r['data']['id']); agid = str(r['data']['group']['id']); acid = str(r['data']['group']['conversationId'])
        g = await F.wait(lambda f: f.get('op') == 'group' and (f.get('data') or {}).get('event') == 'create')
        ok(g is not None and g['data']['group']['kind'] == 'event' and str(g['data']['group']['ownerId']) == fid and g['data']['group']['memberLimit'] == 4 and str(g['data']['group']['refId']) == aid,
           '自动建好了活动群：发起人是群主、类型是活动、上限 4 人（男 2 + 女 2）', g and g['data'].get('group'))
        ok(await M.wait(ev('new', aid)) is not None, '正停在相亲活动页面上的男实时收到：有新活动')
        nf = await M.wait(note('新活动', aid))
        ok(nf is not None and fname in nf['data']['body'] and '徒步' in nf['data']['body'], '男（异性、同城、10 公里内）实时收到提醒「新活动」：%s' % (nf and nf['data']['body']), nf)
        ok(await F.wait(note('新活动'), timeout=1.5) is None, '发起人自己不收「新活动」')
        only_test_users(fid, mid, '发布 A 以后')
        n = call('/event/notices/summary', mt).get('data') or {}
        ok(n.get('unread') == 1 and (n.get('last') or {}).get('title') == '新活动', '男的消息页那一行：未读 1，最新一条是「新活动」', n)
        lst = call('/event/notices', mt).get('data') or []
        x = lst[0] if lst else {}
        want_km = round(km((pick['lat'], pick['lng']), M_LOC) * 10) / 10
        ok(len(lst) == 1 and x.get('sub') == 'new' and x.get('unread') is True and str((x.get('event') or {}).get('id')) == aid and abs(x['event']['km'] - want_km) <= 0.1 and x['event']['btn'] == 'join',
           '提醒列表：1 条新活动，带着活动现在的样子，离他 %.1f 公里' % want_km, x)
        ok((call('/event/notices/summary', mt).get('data') or {}).get('unread') == 0 and (call('/event/notices', mt).get('data') or [{}])[0].get('unread') is False, '看过以后未读变 0')

        c = card_of(ft, 'mine', aid)
        ok(c is not None and c['state'] == 'open' and c['btn'] == 'owner' and c['female'] == {'n': 1, 'quota': 2} and c['male'] == {'n': 0, 'quota': 2} and str(c['group']['conversationId']) == acid and c['fee']['text'] == 'AA',
           '女「我发起的」里有它：报名中、女 1/2（发起人占一个）、男 0/2、能直接进群', c)
        c = card_of(mt, 'near', aid)
        ok(c is not None and c['btn'] == 'join' and c['group'] is None and c['kindName'] == '徒步' and c['cityName'] == CITY and c['district'] and abs(c['km'] - want_km) <= 0.1 and str(c['host']['id']) == fid,
           '男「附近的」里有它：按钮是「参与」、写着区、离他 %.1f 公里' % want_km, c)
        ok(card_of(mt, 'near', aid, '成都') is None and (call('/event/list?tab=near&city=' + urllib_quote('成都市'), mt).get('data') or {}).get('city') == '成都', '换到成都看「附近的」：没有它（城市名带「市」也认）')
        ok(card_of(mt, 'joined', aid) is None and card_of(ft, 'joined', aid) is None, '两个人的「我参加的」里都没有（男没报名；女是发起人，算「我发起的」）')
        d = call('/event/detail/' + aid, mt).get('data') or {}
        ok(d.get('btn') == 'join' and d.get('note') == '慢慢走，不赶路' and d.get('placeName') == pick['name'] and d.get('locFrom') == 'map' and d.get('canEdit') is False
           and len(d.get('people') or []) == 1 and d['people'][0]['host'] is True and isinstance(d.get('hostReal'), bool) and d.get('offReason') == '',
           '男看详情：说明、地图上的地点名、报名的人（只有发起人）都对', {k: d.get(k) for k in ('btn', 'note', 'placeName', 'locFrom', 'people')})
        m = d.get('map') or {}
        shift = km((m.get('lat', 0), m.get('lng', 0)), (pick['lat'], pick['lng'])) * 1000
        ok(m.get('name') == pick['name'] and 100 < shift < 900, '「看地图」用的坐标是国内地图那一套（和存的手机坐标差 %.0f 米）' % shift, m)
        d = call('/event/detail/' + aid, ft).get('data') or {}
        ok(d.get('btn') == 'owner' and d.get('canEdit') is True and abs(d['km'] - round(d_pick * 10) / 10) <= 0.1, '女（发起人）看详情：按钮是「我是发起人」、能改', {k: d.get(k) for k in ('btn', 'canEdit', 'km')})
        ok(call('/event/detail/999999999', mt).get('code') == 404, '不存在的活动：404')

        print('【5 参与 = 进群，占一个名额】')
        ok(call('/event/detail/%s/join' % aid, ft, {}).get('code') == 400, '发起人参与自己的活动：被拒')
        F.mark(); M.mark()
        r = call('/event/detail/%s/join' % aid, mt, {})
        ok(r.get('code') == 0 and str(r['data']['groupId']) == agid and str(r['data']['conversationId']) == acid, '男参与：成功，返回了活动群', r)
        ok(await F.wait(ev('change', aid)) is not None, '发起人实时收到：报名人数变了（她没有停在活动页面上也收到）')
        ok(await F.wait(T.group_event('join', agid)) is not None, '群里：发起人收到有人进群')
        row = T.conv_of(mt, acid)
        ok(row is not None and row['type'] == 2 and row['group']['kind'] == 'event' and row['group']['state'] == 'ok' and row['group']['memberCount'] == 2, '男的消息列表里马上有这个活动群（2 人）', row and row.get('group'))
        d = call('/event/detail/' + aid, mt).get('data') or {}
        ok(d['btn'] == 'joined' and d['male'] == {'n': 1, 'quota': 2} and [str(p['id']) for p in d['people']] == [fid, mid] and str(d['group']['conversationId']) == acid, '详情：按钮变成「进入群聊」，男 1/2，报名的人是发起人、他', {k: d.get(k) for k in ('btn', 'male', 'people')})
        ok(call('/event/detail/%s/join' % aid, mt, {}).get('code') == 0 and call('/event/detail/' + aid, mt)['data']['male']['n'] == 1, '再点一次参与：不报错，还是 1 个男生')
        ok(card_of(mt, 'joined', aid) is not None and card_of(mt, 'mine', aid) is None, '男「我参加的」里有它，「我发起的」里没有')
        a = await M.send(2, agid, '【自测】报名进来的，在活动群里说话 ' + stamp)
        ok(a.get('op') == 'ack', '男在活动群里能发消息', a)
        F.mark()
        r = call('/im/group/%s/leave' % agid, mt, {})
        ok(r.get('code') == 0 and await F.wait(ev('change', aid)) is not None, '男退群：发起人实时收到人数变了', r)
        d = call('/event/detail/' + aid, mt).get('data') or {}
        ok(d['btn'] == 'join' and d['male']['n'] == 0 and d['group'] is None, '退群 = 不去了：名额空出来，按钮又是「参与」', {k: d.get(k) for k in ('btn', 'male')})
        ok(call('/event/detail/%s/join' % aid, mt, {}).get('code') == 0 and call('/event/detail/' + aid, mt)['data']['btn'] == 'joined', '再参与：能进')

        print('【6 改活动】')
        ok(call('/event/mine/%s/update' % aid, mt, {'note': 'x'}).get('code') == 403, '别人改这个活动：被拒')
        ok(call('/event/mine/%s/update' % aid, ft, {}).get('data', {}).get('changed') is False, '什么都没传：没改')
        new_start = start_in(3)
        F.mark(); M.mark()
        r = call('/event/mine/%s/update' % aid, ft, {'startAt': new_start})
        ok(r.get('code') == 0 and r['data'].get('timeChanged') is True and r['data'].get('placeChanged') is False, '发起人改时间', r)
        nf = await M.wait(note('时间改了', aid))
        ok(nf is not None and '发起人把时间改成了' in nf['data']['body'], '报了名的男实时收到提醒「时间改了」：%s' % (nf and nf['data']['body']), nf)
        ok(await M.wait(T.sys_msg(agid, 'event_time')) is not None, '群里出了一行灰字：发起人把时间改成了…')
        ok(await M.wait(ev('change', aid)) is not None, '正停在活动页面上的人收到：活动变了')
        gv = call('/im/group/' + agid, mt).get('data') or {}
        d = call('/event/detail/' + aid, mt).get('data') or {}
        ok(gv.get('endAt') == d.get('startAt') and abs((time.mktime(time.strptime(gv['expireAt'][:19], '%Y-%m-%dT%H:%M:%S')) - time.mktime(time.strptime(gv['endAt'][:19], '%Y-%m-%dT%H:%M:%S'))) - 3 * 86400) < 2,
           '群的时间跟着改了：到开始时间提示、再过 3 天解散', {k: gv.get(k) for k in ('endAt', 'expireAt')})
        ok(await F.wait(note('时间改了'), timeout=1.5) is None, '发起人自己不收这条提醒')
        M.mark()
        r = call('/event/mine/%s/update' % aid, ft, {'place': '布达拉宫东门'})
        ok(r.get('code') == 0 and r['data'].get('placeChanged') is True, '发起人改地点（没在地图上选）', r)
        nf = await M.wait(note('地点改了', aid))
        ok(nf is not None and '布达拉宫东门' in nf['data']['body'] and await M.wait(T.sys_msg(agid, 'event_place')) is not None, '男收到提醒「地点改了」，群里也出了一行灰字', nf)
        d = call('/event/detail/' + aid, mt).get('data') or {}
        ok(d['place'] == '布达拉宫东门' and d['locFrom'] == 'phone' and d['placeName'] == '' and d['district'] == '' and abs(d['km'] - round(km(F_LOC, M_LOC) * 10) / 10) <= 0.1,
           '没在地图上选 → 用的是发起人手机的位置：离男 %.1f 公里（就是两个测试号之间的距离）' % km(F_LOC, M_LOC), {k: d.get(k) for k in ('place', 'locFrom', 'km')})
        ok(call('/event/mine/%s/update' % aid, ft, {'note': '电话 13800138000'}).get('code') == 400, '说明里留手机号：被拒')
        M.mark()
        r = call('/event/mine/%s/update' % aid, ft, {'note': '改过的说明', 'maleQuota': 3, 'femaleQuota': 3})
        ok(r.get('code') == 0 and r['data'].get('changed') is True and r['data'].get('timeChanged') is False, '改说明和人数', r)
        ok(await M.wait(note('时间改了'), timeout=1.5) is None and await M.wait(note('地点改了'), timeout=0.5) is None, '改说明、改人数不发提醒')
        d = call('/event/detail/' + aid, mt).get('data') or {}
        gv = call('/im/group/' + agid, mt).get('data') or {}
        ok(d['note'] == '改过的说明' and d['male']['quota'] == 3 and d['female']['quota'] == 3 and gv.get('memberLimit') == 6, '详情里是新的说明、男女各 3；群的人数上限跟着变成 6', (d.get('male'), gv.get('memberLimit')))
        r = call('/event/mine/%s/update' % aid, ft, {'maleQuota': 1, 'femaleQuota': 1})
        ok(r.get('code') == 0 and call('/event/detail/' + aid, mt)['data']['state'] == 'full' and card_of(ft, 'mine', aid)['state'] == 'full', '名额改成男 1 女 1（正好等于已报名的）：变成「人齐了」', r)
        ok(call('/event/mine/%s/update' % aid, ft, {'femaleQuota': 0}).get('code') == 400 and call('/event/mine/%s/update' % aid, ft, {'maleQuota': 11}).get('code') == 400, '名额填 0 / 11：被拒')
        call('/event/mine/%s/update' % aid, ft, {'maleQuota': 2, 'femaleQuota': 2})
        only_test_users(fid, mid, '改活动以后')

        print('【7 举报】')
        ok(call('/event/detail/%s/report' % aid, ft, {'reason': '自测'}).get('code') == 400, '举报自己的活动：被拒')
        ok(call('/event/detail/%s/report' % aid, mt, {'reason': ''}).get('code') == 400, '不写原因：被拒')
        r1 = call('/event/detail/%s/report' % aid, mt, {'reason': '【自测】借活动推销'})
        r2 = call('/event/detail/%s/report' % aid, mt, {'reason': '【自测】借活动推销'})
        ok(r1.get('code') == 0 and (r2.get('data') or {}).get('duplicated') is True, '男举报这个活动：成功；再举报一次不重复记', (r1, r2))
        lst = await admin('GET', '/events')
        row = next((e for e in (lst.get('list') or []) if str(e['id']) == aid), None)
        ok(row is not None and row['pendingReports'] == 1 and row['male'] == 1 and row['female'] == 1 and row['host']['shortId'] == fsid and row['ended'] is False and lst['counts']['on'] >= 1,
           '后台「还没开始的」里有它：1 条没处理的举报、男 1 女 1、发起人是谁', row and {k: row.get(k) for k in ('pendingReports', 'male', 'female', 'ended')})

        print('【8 发起人把人移出群：不能再报】')
        F.mark()
        r = call('/im/group/%s/kick' % agid, ft, {'userId': mid})
        ok(r.get('code') == 0 and await F.wait(ev('change', aid)) is not None, '发起人把男移出群，人数跟着变', r)
        d = call('/event/detail/' + aid, mt).get('data') or {}
        ok(d['btn'] == 'blocked' and d['male']['n'] == 0 and call('/event/detail/%s/join' % aid, mt, {}).get('code') == 403, '男看详情：按钮是「不能参与」；硬点参与被拒', d.get('btn'))
        ok(card_of(mt, 'joined', aid) is None, '男「我参加的」里没有它了')

        print('【9 到开始时间：自动结束】')
        r = await admin('POST', '/events/%s/test-start' % aid, {'inSec': 6})
        ok(not r.get('error'), '（自测用的后台接口）把 A 的开始时间挪到 6 秒以后', r)
        F.mark(); M.mark()
        t0 = time.time()
        e1 = await M.wait(ev('end', aid), timeout=15)
        ok(e1 is not None and 3 <= time.time() - t0 <= 9, '到点那一刻（%.1f 秒后）正停在活动页面上的男收到「结束了」' % (time.time() - t0), e1)
        ok(await F.wait(ev('end', aid), timeout=3) is not None, '发起人也收到')
        ok(card_of(mt, 'near', aid) is None and card_of(ft, 'near', aid) is None, '「附近的」里没有它了')
        c = card_of(ft, 'mine', aid)
        ok(c is not None and c['state'] == 'ended' and c['btn'] == 'owner' and c['group']['expireAt'], '女「我发起的」里标着「已结束」，带着群什么时候解散', c and {k: c.get(k) for k in ('state', 'btn')})
        d = call('/event/detail/' + aid, ft).get('data') or {}
        ok(d['state'] == 'ended' and d['canEdit'] is False and call('/event/mine/%s/update' % aid, ft, {'note': 'y'}).get('code') == 400 and call('/event/mine/%s/cancel' % aid, ft, {}).get('code') == 400, '已结束的活动不能改、不能取消')
        gv = call('/im/group/' + agid, ft).get('data') or {}
        ok(gv.get('state') == 'ok' and gv.get('status') == 0, '群还在（开始后 3 天才解散）', {k: gv.get(k) for k in ('state', 'status')})

        print('【10 平台下架（A 已经开始了）】')
        r = await admin('POST', '/events/%s/off' % aid, {})
        ok('原因' in str(r.get('error') or ''), '下架不写原因：不行', r)
        F.mark(); M.mark()
        r = await admin('POST', '/events/%s/off' % aid, {'reason': '【自测】在活动里推销'})
        ok(r.get('changed') is True, '后台下架 A', r)
        nf = await F.wait(note('被下架', aid))
        ok(nf is not None and '在活动里推销' in nf['data']['body'], '发起人实时收到提醒「被下架」，带着原因：%s' % (nf and nf['data']['body']), nf)
        ok(await F.wait(T.group_event('dissolved', agid)) is not None, '活动群解散了')
        d = call('/event/detail/' + aid, ft).get('data') or {}
        ok(d['state'] == 'off' and d['offReason'] == '【自测】在活动里推销', '发起人看详情：已下架，写着原因', {k: d.get(k) for k in ('state', 'offReason')})
        ok(call('/event/detail/' + aid, mt).get('data', {}).get('state') == 'off', '报过名的男还能打开看（已下架）')
        lst = await admin('GET', '/events?cat=off')
        row = next((e for e in (lst.get('list') or []) if str(e['id']) == aid), None)
        ok(row is not None and row['status'] == 2 and row['pendingReports'] == 0, '后台「取消 / 下架的」里有它，那条举报记成已处理了', row and {k: row.get(k) for k in ('status', 'pendingReports')})
        r = await admin('POST', '/events/%s/off' % aid, {'reason': '再来一次'})
        ok(r.get('changed') is False, '已经下架的再下架一次：不重复', r)

        print('【11 活动 B：女发起，「发起人给男生钱」，不在地图上选地点；然后取消】')
        await fresh_minute()
        B = {'kind': 'meal', 'title': '【自测】八廓街喝甜茶 ' + stamp, 'startAt': start_in(5), 'place': '八廓街老光明甜茶馆', 'maleQuota': 3, 'femaleQuota': 1, 'feeType': 2, 'feeAmount': 50, 'feeTo': 1}
        ok(call('/event/create', ft, {**B, 'feeAmount': 500}).get('code') == 400 and call('/event/create', ft, {**B, 'feeTo': 9}).get('code') == 400, '给 500 元 / 没说给谁：被拒')
        M.mark()
        r = call('/event/create', ft, B)
        ok(r.get('code') == 0 and r['data']['notified'] == 1, '发布 B，推给了 1 个人', r)
        bid = str(r['data']['id']); bgid = str(r['data']['group']['id'])
        ok(await M.wait(note('新活动', bid)) is not None, '男收到「新活动」')
        d = call('/event/detail/' + bid, mt).get('data') or {}
        ok(d['fee'] == {'type': 2, 'amount': 50, 'to': 1, 'text': '发起人给每位男生 50 元'} and d['locFrom'] == 'phone' and d['female'] == {'n': 1, 'quota': 1} and d['state'] == 'open' and d['cityName'] == CITY,
           '详情：费用写的是「发起人给每位男生 50 元」；位置是发起人手机的；女 1/1 满了但男还有，所以还是报名中', {k: d.get(k) for k in ('fee', 'locFrom', 'state')})
        ok(call('/event/detail/%s/join' % bid, mt, {}).get('code') == 0, '男参与 B')
        ok(call('/event/mine/%s/cancel' % bid, mt, {}).get('code') == 403, '别人取消这个活动：被拒')
        F.mark(); M.mark()
        r = call('/event/mine/%s/cancel' % bid, ft, {})
        ok(r.get('code') == 0, '发起人取消 B', r)
        nf = await M.wait(note('取消了', bid))
        ok(nf is not None and '取消' in nf['data']['body'], '报了名的男实时收到提醒「取消了」：%s' % (nf and nf['data']['body']), nf)
        sm = await M.wait(T.sys_msg(bgid, 'dissolve'))
        ok(sm is not None and json.loads(sm['data']['content'])['text'] == '活动已取消，群聊已解散', '群里那行灰字是「活动已取消，群聊已解散」', sm and sm['data'].get('content'))
        ok(await M.wait(ev('off', bid)) is not None and await M.wait(T.group_event('dissolved', bgid)) is not None, '页面收到「不办了」，群解散了')
        c = card_of(mt, 'joined', bid)
        ok(c is not None and c['state'] == 'cancelled' and c['btn'] == 'joined' and card_of(mt, 'near', bid) is None, '男「我参加的」里标着「已取消」（还能点进群看记录）；「附近的」里没有了', c and {k: c.get(k) for k in ('state', 'btn')})
        ok(call('/event/mine/%s/update' % bid, ft, {'note': 'z'}).get('code') == 400 and call('/event/mine/%s/cancel' % bid, ft, {}).get('code') == 400 and call('/event/detail/%s/join' % bid, mt, {}).get('code') == 400,
           '取消了的活动不能改、不能再取消、不能再参与')
        ok(await F.wait(note('取消了'), timeout=1) is None, '发起人自己不收「取消了」')
        only_test_users(fid, mid, '取消 B 以后')

        print('【12 男发起：提醒推不推给女，跟着她的设置走】')
        await fresh_minute()

        async def male_makes(label, expect, far=False):
            """男发起一个徒步，看女收不收得到「新活动」；测完删掉这个活动"""
            body = {'kind': 'hike', 'title': '【自测】药王山看日出 ' + label + ' ' + stamp, 'startAt': start_in(4), 'place': '药王山观景台', 'maleQuota': 1, 'femaleQuota': 2, 'feeType': 0}
            F.mark()
            r = call('/event/create', mt, body)
            got = await F.wait(note('新活动', str((r.get('data') or {}).get('id'))), timeout=4 if expect else 2)
            ok(r.get('code') == 0 and (got is not None) == expect and r['data']['notified'] == (1 if expect else 0), '%s → 女%s「新活动」' % (label, '收到' if expect else '收不到'), (r.get('data'), got))
            eid = str(r['data']['id'])
            if expect:
                d = call('/event/detail/' + eid, ft).get('data') or {}
                ok(d['fee']['text'] == '免费' and d['male'] == {'n': 1, 'quota': 1} and d['btn'] == 'join', '  女看这个活动：免费、男 1/1（发起人）、她能参与', {k: d.get(k) for k in ('fee', 'male', 'btn')})
            x = await admin('POST', '/events/%s/delete-test' % eid)
            ok(not x.get('error'), '  删掉这个活动', x)

        await male_makes('默认设置', True)
        call('/event/settings', ft, {'notify': False})
        await male_makes('她关了提醒', False)
        call('/event/settings', ft, {'notify': True, 'kinds': ['camp', 'meal']})
        await male_makes('她只要露营和聚餐', False)
        call('/event/settings', ft, {'kinds': ['hike']})
        await male_makes('她只要徒步', True)
        call('/event/settings', ft, {'kinds': [], 'km': 5})
        call('/user/location', ft, {'latitude': FAR_LOC[0], 'longitude': FAR_LOC[1]})
        d_far = km(FAR_LOC, M_LOC)
        await male_makes('她在 %.0f 公里外、只要 5 公里内的' % d_far, False)
        call('/event/settings', ft, {'km': 30})
        await male_makes('她在 %.0f 公里外、改成 30 公里内的' % d_far, True)
        call('/event/settings', ft, {'km': 5})
        call('/event/settings', ft, {'km': 0})
        await male_makes('她在 %.0f 公里外、选的是全城（同城就推）' % d_far, True)
        call('/event/settings', ft, {'km': 10})
        call('/user/location', ft, {'latitude': F_LOC[0], 'longitude': F_LOC[1]})
        only_test_users(fid, mid, '这一段以后')

        print('【13 发起人在群资料里把群解散了 = 取消活动；同时最多 3 个】')
        await fresh_minute()
        made = []
        for i in range(3):
            r = call('/event/create', mt, {'kind': 'board', 'title': '【自测】桌游局 %d %s' % (i + 1, stamp), 'startAt': start_in(6 + i), 'place': '拉萨某桌游吧', 'maleQuota': 2, 'femaleQuota': 2, 'feeType': 1})
            ok(r.get('code') == 0, '男发起第 %d 个' % (i + 1), r)
            made.append(r['data'])
        r = call('/event/create', mt, {'kind': 'board', 'title': '【自测】桌游局 4 ' + stamp, 'startAt': start_in(9), 'place': '拉萨某桌游吧', 'maleQuota': 2, 'femaleQuota': 2, 'feeType': 1})
        ok(r.get('code') == 400 and '3' in str(r.get('msg')), '第 4 个：被拒（同时最多 3 个还没开始的）', r)
        cid_, cgid = str(made[0]['id']), str(made[0]['group']['id'])
        ok(call('/event/detail/%s/join' % cid_, ft, {}).get('code') == 0, '女参与第 1 个')
        F.mark()
        r = call('/im/group/%s/dissolve' % cgid, mt, {})
        ok(r.get('code') == 0, '男在群资料里把群解散了', r)
        nf = await F.wait(note('取消了', cid_))
        ok(nf is not None and call('/event/detail/' + cid_, ft)['data']['state'] == 'cancelled', '活动跟着变成「已取消」，报了名的女收到提醒', nf)
        r = call('/event/create', mt, {'kind': 'board', 'title': '【自测】桌游局 4 ' + stamp, 'startAt': start_in(9), 'place': '拉萨某桌游吧', 'maleQuota': 2, 'femaleQuota': 2, 'feeType': 1})
        ok(r.get('code') == 0, '取消了一个以后又能发起了', r)

        print('【14 和 AI 聊着发（真的调模型，花女测试号一点牵豆）】')
        r = call('/event/ai', ft, {'text': '下周六下午三点在布达拉宫广场散步聊天，男女各 3 个人，AA', 'draft': {}})
        if r.get('code') == 402:
            print('  （女测试号没有牵豆也没填 Key：AI 这一段没测，原因 %s）' % r.get('msg'))
        else:
            dft = (r.get('data') or {}).get('draft') or {}
            ok(r.get('code') == 0 and dft.get('maleQuota') == 3 and dft.get('femaleQuota') == 3 and dft.get('feeType') == 1 and dft.get('feeAmount') == 0 and '布达拉宫' in str(dft.get('place'))
               and str(dft.get('startAt', ''))[11:] == '15:00' and dft.get('kind') and dft.get('title'),
               '一句话认出来：类型 %s、标题「%s」、时间 %s、地点 %s、男女各 3、AA；还差 %s；AI 说：%s' % (dft.get('kind'), dft.get('title'), dft.get('startAt'), dft.get('place'), r['data'].get('missing'), r['data'].get('reply')), r)
            wd = time.strptime(str(dft.get('startAt'))[:10], '%Y-%m-%d').tm_wday if dft.get('startAt') else -1
            ok(wd == 5, '认出来的日期是个周六', dft.get('startAt'))
            r2 = call('/event/ai', ft, {'text': '改一下，每个人交 100 块报名费给我', 'draft': dft})
            d2 = (r2.get('data') or {}).get('draft') or {}
            ok(r2.get('code') == 0 and d2.get('feeType') in (1, None) and d2.get('feeAmount') in (0, None) and d2.get('maleQuota') == 3, '说要收报名费：没有变成收钱（费用还是 %s）；AI 说：%s' % (d2.get('feeType'), (r2.get('data') or {}).get('reply')), r2)
            r3 = call('/event/ai', ft, {'text': '我来出钱吧，给来的女生每人 50', 'draft': dft})
            d3 = (r3.get('data') or {}).get('draft') or {}
            ok(r3.get('code') == 0 and d3.get('feeType') == 2 and d3.get('feeAmount') == 50 and d3.get('feeTo') == 2, '说「给来的女生每人 50」：认成发起人给女生 50 元；AI 说：%s' % (r3.get('data') or {}).get('reply'), r3)
        ok(call('/event/ai', ft, {'text': '', 'draft': {}}).get('code') == 400, '什么都没说：被拒')

        print('【15 没登录】')
        ok(call('/event/list').get('code') == 401 and call('/event/create', None, A).get('code') == 401, '没登录：看不了、发不了')
    finally:
        await F.close(); await M.close()
        print('【收尾】')
        await cleanup(ft, mt, fid, mid)
        T.ADMIN.close()
    print('\n全部通过（%d 项）' % CHECKS[0] if T.fails == 0 else '\n%d 项里有 %d 项没通过' % (CHECKS[0], T.fails))
    sys.exit(1 if T.fails else 0)


if __name__ == '__main__':
    asyncio.run(main())
