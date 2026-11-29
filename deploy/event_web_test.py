# -*- coding: utf-8 -*-
"""
网页端「同城相亲活动」的实测（2026-11-29，样稿 design/15-event.html）：两个测试号（女 997353、男 711405）各开一个 360 宽的手机浏览器真的点，
看另一边是不是不刷新就跟着变。平台那一边（到点、下架）由脚本通过 SSH 调后台接口代替。

  python deploy/event_web_test.py            测本机刚构建的 web/dist（页面文件用本机的，接口和 WebSocket 连测试服务器）
  python deploy/event_web_test.py live       测已经部署到服务器上的网页

先设好 $env:HN_PW 和 $env:PYTHONIOENCODING='utf-8'；本机模式要先 cd web; npm run build。截图存到 design/live/event-web-*.png。

【不打扰真实用户】和 event_live_test.py 一样：测试活动都放在拉萨、标题以【自测】开头；开始前查过除了两个测试号没有人在拉萨（有就停）；
两个测试号临时改成拉萨，每次发布以后查一遍「活动提醒只发给了这两个测试号」。
测完还原（用的是 event_live_test.py 的收尾）：自测活动和它们的群、提醒、举报彻底删掉；两个测试号的城市、位置、提醒设置改回原来的。
不碰线路、领队这些（用户留着的测试数据）。和 AI 聊那一段会花女测试号一点牵豆（一句话）。
"""
import asyncio, json, os, re, sys, time
from urllib.parse import parse_qs, urlparse
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import group_live_test as T  # noqa: E402
import group_web_test as W  # noqa: E402  （serve_local、device_id、go、shot、visible、ok；它的 main 不会跑）
import event_live_test as E  # noqa: E402  （sql、only_test_users、cleanup、拉萨的几个坐标；它的 main 不会跑）

ok, go, shot, visible, call = W.ok, W.go, W.shot, W.visible, T.call
WEEK = '一二三四五六日'


def bj(hours):
    """北京时间，现在往后几小时"""
    return time.gmtime(time.time() + 8 * 3600 + hours * 3600)


def when_full(t):
    """页面上「周六 12 月 5 日 09:00」那种写法"""
    return '周%s %d 月 %d 日 %02d:%02d' % (WEEK[t.tm_wday], t.tm_mon, t.tm_mday, t.tm_hour, t.tm_min)


def km_text(km):
    if km < 1:
        return '不到 1 km'
    return '%d km' % round(km) if km >= 10 else ('%s km' % (int(km) if km == int(km) else km))


def open_user(browser, dev_path, errors, who, geo=None):
    """开一个 360 宽的手机页面。geo 给了就是「已经允许定位」的浏览器，位置在 geo"""
    opts = dict(viewport={'width': 360, 'height': 700}, device_scale_factor=2, is_mobile=True, has_touch=False)
    if geo:
        opts.update(geolocation={'latitude': geo[0], 'longitude': geo[1]}, permissions=['geolocation'])
    ctx = browser.new_context(**opts)
    ctx.add_init_script("localStorage.setItem('pw_device_id', %s)" % json.dumps(W.device_id(dev_path)))
    if not W.LIVE:
        ctx.route('**/*', W.serve_local)
    page = ctx.new_page()
    page.on('pageerror', lambda e: errors.append('%s: %s' % (who, str(e)[:200])))
    page.goto(W.SITE + '/')
    page.wait_for_url('**/#/plaza', timeout=20000)
    return page


def wait_text(page, sel, want, timeout=10000):
    """等 sel 里出现 want（不刷新页面）"""
    try:
        page.locator(sel, has_text=want).first.wait_for(state='visible', timeout=timeout)
        return True
    except Exception:
        return False


def wait_gone(page, sel, timeout=10000):
    try:
        page.locator(sel).first.wait_for(state='detached', timeout=timeout)
    except Exception:
        pass
    return page.locator(sel).count() == 0


def text_of(page, sel='.hn-page'):
    loc = page.locator(sel)
    return loc.last.inner_text() if loc.count() else ''


def hall_event(page, sub='near'):
    """到大厅的「相亲活动」tab 的某个小标签"""
    go(page, '#/chat')
    go(page, '#/hall')
    if 'on' not in (page.locator('.tp-tt [data-tab="event"]').get_attribute('class') or ''):
        page.locator('.tp-tt [data-tab="event"]').click()
    if 'on' not in (page.locator('.ev-sub [data-sub="%s"]' % sub).get_attribute('class') or ''):
        page.locator('.ev-sub [data-sub="%s"]' % sub).click()
    page.wait_for_timeout(700)


def event_id(page):
    m = re.search(r'#/event/(\d+)', page.url)
    return m.group(1) if m else ''


def tab_badge(page):
    """底部「消息」上的数字（没有就是 0）"""
    m = re.search(r'(\d+)', page.locator('.tabbar .tab', has_text='消息').inner_text())
    return int(m.group(1)) if m else 0


def prepare(ft, mt, fid, mid):
    """开始前：确认不会打扰到别人、记下两个测试号原来的样子、临时改到拉萨（做法照 event_live_test.py）"""
    others = E.sql("SELECT COUNT(*) FROM user WHERE id NOT IN (%s, %s) AND (city_name = '%s' OR (latitude BETWEEN 28.6 AND 30.7 AND longitude BETWEEN 89.9 AND 92.4))" % (fid, mid, E.CITY))
    if not ok(others and others[0][0] == '0', '除了两个测试号，没有人的城市是拉萨、也没有人的位置在拉萨周围 100 公里里', others):
        return None
    p, st = E.load_state()
    if st is None:
        rows = {r[0]: r for r in E.sql('SELECT id, IFNULL(latitude, "NULL"), IFNULL(longitude, "NULL"), gender FROM user WHERE id IN (%s, %s)' % (fid, mid))}
        st = {}
        for uid, tok in ((fid, ft), (mid, mt)):
            me = call('/user/me', tok).get('data') or {}
            r = rows[uid]
            # 城市从接口取（中文不会走样）；位置接口不给，从库里取
            st[uid] = {'city': me.get('cityName') or '', 'code': me.get('cityCode') or '', 'lat': None if r[1] == 'NULL' else r[1], 'lng': None if r[2] == 'NULL' else r[2], 'gender': r[3]}
        if any('?' in v['city'] or '?' in v['code'] for v in st.values()):
            print('  ✗ 测试号现在的城市里有问号，像是以前改坏了，先停下来看')
            return None
        json.dump(st, open(p, 'w', encoding='utf-8'), ensure_ascii=False)
    print('  两个测试号原来的样子记下了：女 城市「%s」位置%s；男 城市「%s」位置%s' % (st[fid]['city'], '有' if st[fid]['lat'] else '空', st[mid]['city'], '有' if st[mid]['lat'] else '空'))
    if not ok(st[fid]['gender'] == '2' and st[mid]['gender'] == '1', '女测试号是女、男测试号是男'):
        return None
    if asyncio.run(E.delete_tests()):
        print('  （上一次留下的自测活动先删了）')
    for tok in (ft, mt):
        call('/user/me', tok, {'cityName': E.CITY, 'cityCode': ''}, method='PUT')
        call('/event/settings', tok, {'notify': True, 'km': 10, 'kinds': []})
    ok((call('/user/me', ft).get('data') or {}).get('cityName') == E.CITY and (call('/user/me', mt).get('data') or {}).get('cityName') == E.CITY, '两个测试号的城市临时改成拉萨')
    return st


def main():
    admin = T.AdminSession()
    T.ADMIN = admin
    ft, fid, fsid, fname = T.enter(os.path.join(HERE, 'dev_f.json'))
    mt, mid, msid, mname = T.enter(os.path.join(HERE, 'dev_m.json'))
    print('%s：女 %s（%s）/ 男 %s（%s）' % ('服务器上的网页' if W.LIVE else '本机 web/dist', fsid, fname, msid, mname))
    stamp = time.strftime('%H%M%S')
    title_a = '【自测】布达拉宫广场散步 ' + stamp
    title_b = '【自测】八廓街喝甜茶 ' + stamp
    errors = []
    print('【0 开始前：不能打扰到真实用户】')
    st = prepare(ft, mt, fid, mid)
    if st is None:
        admin.close()
        sys.exit(1)
    f_no_loc = st[fid]['lat'] is None
    try:
        with sync_playwright() as p:
            b = p.chromium.launch(channel='msedge', headless=True, args=['--no-proxy-server', '--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable'])
            try:
                # 女：一开始没允许定位；男：已经允许定位、人在拉萨
                F = open_user(b, os.path.join(HERE, 'dev_f.json'), errors, '女')
                M = open_user(b, os.path.join(HERE, 'dev_m.json'), errors, '男', geo=E.M_LOC)
                if not W.LIVE:
                    js = [s for s in F.evaluate("[...document.scripts].map(s => s.src)") if '/assets/' in s]
                    local = [f for f in os.listdir(os.path.join(W.DIST, 'assets')) if f.endswith('.js')]
                    ok(js and os.path.basename(urlparse(js[0]).path) in local, '页面跑的是本机刚构建的那一份', (js, local))

                print('【1 大厅「相亲活动」：三个小标签、城市、小铃铛、定位】')
                hall_event(F)
                subs = F.locator('.ev-sub span').all_inner_texts()
                ok(subs == ['附近的', '我参加的', '我发起的'] and 'on' in (F.locator('.ev-sub [data-sub="near"]').get_attribute('class') or ''), '三个小标签「附近的 / 我参加的 / 我发起的」，默认停在附近的', subs)
                ok(wait_text(F, '[data-act="event-city"]', E.CITY) and F.locator('[data-act="event-bell"]').count() == 1 and F.locator('[data-info="bell-dot"]').count() == 0, '右上角是城市「拉萨」和小铃铛，没有红点')
                ok(visible(F, '拉萨现在没有还没开始的活动') and F.locator('[data-act="event-new"]').is_visible(), '现在没有活动：一句话说明，右下角有「发起活动」')
                box = F.locator('[data-act="event-new"]').bounding_box()
                ok(box and box['y'] > 520 and box['x'] > 200, '「发起活动」在屏幕右下角（内容不满一屏时也是）', box)
                if f_no_loc:
                    ok(F.locator('[data-info="no-loc"]').count() == 1 and visible(F, '打开定位，能看到每个活动离你多远'), '服务器不知道她在哪（浏览器也没允许定位）：顶上有一行「打开定位…」')
                    shot(F, 'event-web-1-hall-empty.png')
                    F.context.grant_permissions(['geolocation'])
                    F.context.set_geolocation({'latitude': E.F_LOC[0], 'longitude': E.F_LOC[1]})
                    F.locator('[data-act="locate"]').click()
                    ok(wait_gone(F, '[data-info="no-loc"]') and (call('/event/list?tab=near', ft).get('data') or {}).get('hasLoc') is True, '点「打开」、允许定位：那一行没了，服务器记下了她的位置')
                else:
                    print('  （女测试号原来就有位置，「打开定位」那一行没看）')
                    call('/user/location', ft, {'latitude': E.F_LOC[0], 'longitude': E.F_LOC[1]})
                F.locator('[data-act="event-city"]').click()
                ok(visible(F, '选择城市'), '点城市：弹出城市选择')
                F.locator('.sheet').get_by_text('成都', exact=True).first.click()
                ok(wait_text(F, '[data-act="event-city"]', '成都') and visible(F, '成都现在没有还没开始的活动'), '换到成都：右上角变成「成都」，列表是成都的')
                F.locator('[data-sub="mine"]').click()
                ok(visible(F, '你还没有发起过活动'), '「我发起的」是空的（这个标签不分城市）')
                F.locator('[data-act="event-city"]').click()
                F.locator('.sheet').get_by_text(E.CITY, exact=True).first.click()
                ok(wait_text(F, '[data-act="event-city"]', E.CITY) and 'on' in (F.locator('.ev-sub [data-sub="near"]').get_attribute('class') or '') and visible(F, '拉萨现在没有还没开始的活动'), '换回拉萨：自动回到「附近的」')

                print('【2 活动提醒是空的、提醒设置】')
                F.locator('[data-act="event-bell"]').click()
                ok(visible(F, '还没有提醒'), '点小铃铛进「活动提醒」：还没有提醒')
                F.locator('[data-act="notice-settings"]').click()
                ok(visible(F, '有新活动时提醒我') and 'on' in (F.locator('[data-act="notify"]').get_attribute('class') or '') and 'on' in (F.locator('[data-km="10"]').get_attribute('class') or '')
                   and F.locator('.ev-kms span').all_inner_texts() == ['5 km', '10 km', '30 km', '全城'] and F.locator('.ev-chips span').count() == 7 and F.locator('.ev-chips span.on').count() == 0,
                   '右上角「设置」进提醒设置：默认开着、10 km；四档 5 / 10 / 30 / 全城；七种类型一个都没选')
                F.locator('[data-km="30"]').click()
                F.locator('[data-kind="hike"]').click()
                F.wait_for_timeout(900)
                s = call('/event/settings', ft).get('data') or {}
                ok(s.get('km') == 30 and s.get('kinds') == ['hike'] and 'on' in (F.locator('[data-km="30"]').get_attribute('class') or ''), '点「30 km」、点「徒步」：点一下就存了', s)
                shot(F, 'event-web-2-settings.png')
                F.locator('[data-act="notify"]').click()
                F.wait_for_timeout(700)
                ok((call('/event/settings', ft).get('data') or {}).get('notify') is False and 'on' not in (F.locator('[data-act="notify"]').get_attribute('class') or ''), '关掉提醒：存了，开关变灰')
                F.locator('[data-act="notify"]').click()
                F.wait_for_timeout(500)
                F.locator('[data-kind="hike"]').click()
                F.locator('[data-km="10"]').click()
                F.wait_for_timeout(900)
                s = call('/event/settings', ft).get('data') or {}
                ok(s.get('notify') is True and s.get('km') == 10 and s.get('kinds') == [], '改回默认的：开着、10 km、类型都要', s)

                print('【3 发起活动 A（男发起，自己填表单，AA，地点在地图上选）】')
                hall_event(F)
                hall_event(M)
                M.wait_for_timeout(1500)
                ok((call('/event/list?tab=near', mt).get('data') or {}).get('hasLoc') is True and M.locator('[data-info="no-loc"]').count() == 0, '男的浏览器已经允许定位：进这个 tab 时悄悄把位置报上去了，没有「打开定位」那一行')
                M.locator('[data-act="event-new"]').click()
                ok(visible(M, '想办个什么活动') and M.locator('[data-act="to-form"]').count() == 1, '点「发起活动」：默认是和 AI 聊，右上角有「自己填」')
                ok(visible(M, '还剩', 6000), '底下写着这次 AI 用了多少牵豆、还剩多少')
                M.locator('[data-act="to-form"]').click()
                ok(M.locator('[data-f="title"]').count() == 1 and M.locator('[data-act="to-ai"]').count() == 1 and M.locator('.ev-chips span').all_inner_texts() == ['徒步', '露营', '骑行', '飞盘', '桌游', '聚餐', '其他'], '切到表单：七种类型，右上角变成「AI 帮我填」')
                M.locator('[data-act="submit"]').click()
                ok(visible(M, '请选活动类型'), '什么都没填就点发布：提示先选类型')
                t_a = bj(3)
                M.locator('[data-kind="hike"]').click()
                M.locator('[data-f="title"]').fill(title_a)
                M.locator('[data-f="startAt"]').fill(time.strftime('%Y-%m-%dT%H:%M', t_a))
                M.locator('[data-f="place"]').fill('布达拉宫广场')
                M.locator('[data-f="male"]').fill('2')
                M.locator('[data-f="female"]').fill('2')
                M.locator('[data-act="submit"]').click()
                ok(visible(M, '请选费用怎么算'), '没选费用：提示选费用')
                M.locator('[data-fee="2"]').click()
                ok(M.locator('[data-f="feeAmount"]').count() == 1 and M.locator('[data-f="feeTo"] span').all_inner_texts() == ['给女生', '给男生', '都给'], '选「我给参与的人钱」：多出一行——每人多少元、给女生 / 给男生 / 都给')
                M.locator('[data-fee="1"]').click()
                ok(M.locator('[data-f="feeAmount"]').count() == 0, '改选 AA：那一行没了')
                ok(visible(M, '还没在地图上选') and M.locator('[data-act="find-place"]').inner_text() == '查地图', '写了集合地点、还没在地图上选：下面一行灰字，右边「查地图」')
                M.locator('[data-act="submit"]').click()
                ok(visible(M, '先选一下集合地点在地图上是哪一个') and visible(M, '集合地点在地图上是哪一个？'), '这时候点发布：先弹出地图上找到的几个地点让他选')
                try:
                    M.locator('[data-info="place-sheet"] .ev-pk-r').first.wait_for(state='visible', timeout=12000)
                except Exception:
                    pass
                picks = M.locator('[data-info="place-sheet"] .ev-pk-r b').all_inner_texts()
                ok(1 <= len(picks) <= 3 and '布达拉宫' in picks[0] and visible(M, '都不是 · 用我现在的位置'), '真的去地图上查了「布达拉宫广场」：%s；最下面一行「都不是 · 用我现在的位置」' % '、'.join(picks), picks)
                M.wait_for_timeout(300)
                shot(M, 'event-web-3-place-sheet.png')
                M.locator('[data-info="place-sheet"] .ev-pk-r').first.click()
                ok(wait_text(M, '[data-info="picked"]', '✓') and M.locator('[data-act="find-place"]').inner_text() == '换一个', '点第一个：下面一行绿字写着选中的地点，右边变成「换一个」', text_of(M, '[data-info="picked"]'))
                M.locator('[data-f="note"]').fill('加我微信 abc123456')
                M.locator('[data-act="submit"]').click()
                ok(visible(M, '活动里不能留联系方式'), '说明里留微信号：发不出去，提示不能留联系方式')
                M.locator('[data-f="note"]').fill('慢慢走，不赶路')
                M.wait_for_timeout(2600)
                shot(M, 'event-web-4-form.png')
                M.locator('[data-act="submit"]').click()
                ok(visible(M, '发布成功'), '都填好了：发布成功')
                M.wait_for_url(re.compile(r'#/event/\d+$'), timeout=10000)
                aid = event_id(M)
                M.locator('[data-act="event-btn"]').wait_for(state='visible', timeout=8000)
                body = text_of(M)
                ok('我发起的活动' in body and M.locator('[data-info="event-head"] [data-state="open"]').count() == 1 and title_a in body and when_full(t_a) in body and '各付各的（AA）' in body and '慢慢走，不赶路' in body,
                   '发布完直接到这个活动的详情（发起人看到的）：报名中、标题、时间「%s」、费用、说明' % when_full(t_a), body)
                ok('已报名 1 / 4' in body and M.locator('[data-side="male"] .hn-meav').count() == 1 and M.locator('[data-side="male"] .emp').count() == 1 and M.locator('[data-side="female"] .emp').count() == 2 and '1 / 2' in text_of(M, '[data-side="male"]'),
                   '已报名 1 / 4：发起人自己占男生的一个名额，空位是虚线圈', text_of(M, '[data-info="people"]'))
                ok(M.locator('[data-act="edit"]').count() == 1 and M.locator('[data-act="quota"]').count() == 1 and M.locator('[data-act="cancel"]').count() == 1 and M.locator('[data-act="event-more"]').count() == 0
                   and M.locator('[data-act="event-btn"]').inner_text() == '进入群聊' and '你是发起人，也是群主' in text_of(M, '.tp-dockb') and '1 人在群里' in text_of(M, '.tp-dockb'),
                   '发起人多出「管理」：改时间地点说明、改人数、取消活动；底下是「进入群聊」；没有举报入口', text_of(M, '.tp-dockb'))
                shot(M, 'event-web-5-detail-owner.png')
                E.only_test_users(fid, mid, '发布 A 以后')
                det_f = call('/event/detail/' + aid, ft).get('data') or {}
                card = F.locator('[data-event="%s"]' % aid)
                try:
                    card.wait_for(state='visible', timeout=8000)
                except Exception:
                    pass
                ct = card.inner_text() if card.count() else ''
                ok(title_a in ct and '徒步' in ct and '%s 发起' % mname in ct and 'AA' in ct and '男 1/2 · 女 0/2' in ct and card.locator('[data-act="card-btn"]').inner_text() == '参与' and '布达拉宫广场' in ct,
                   '女正停在「附近的」：不刷新，活动卡出现了（类型、标题、地点、谁发起的、费用、人数、「参与」）', ct)
                ok(det_f.get('km') is not None and km_text(det_f['km']) in ct and det_f.get('district') and det_f['district'] in ct, '卡片上写着离她多远（%s）和区名（%s）' % (km_text(det_f.get('km') or 0), det_f.get('district')), ct)
                ok(F.locator('[data-info="bell-dot"]').count() == 1, '她右上角的小铃铛带上了红点')
                ok(tab_badge(F) >= 1, '底部「消息」上的数字把这条提醒算进去了（现在是 %d）' % tab_badge(F))
                F.wait_for_timeout(400)
                shot(F, 'event-web-6-hall.png')

                print('【4 消息页多一行「活动提醒」→ 提醒列表】')
                badge_before = tab_badge(F)
                go(F, '#/chat')
                row = F.locator('[data-row="event-notice"]')
                row.wait_for(state='visible', timeout=8000)
                rt = row.inner_text()
                ok('活动提醒' in rt and mname in rt and '徒步' in rt and row.locator('.cs-badge').inner_text() == '1', '消息页多了一行「活动提醒」：预览是最新一条提醒，红点 1', rt)
                first_row = F.locator('.cl-row').first.get_attribute('data-row')
                ok(first_row == 'event-notice', '刚来的提醒，这一行排在最上面')
                box = row.locator('.ev-sq').bounding_box()
                ok(box and abs(box['width'] - 54) < 1, '头像是橙色的铃铛方块')
                shot(F, 'event-web-7-chatlist.png')
                row.click()
                nt = F.locator('.ev-nt').first
                nt.wait_for(state='visible', timeout=8000)
                ntt = nt.inner_text()
                ok(F.locator('.ev-nt').count() == 1 and 'unread' in (nt.get_attribute('class') or '') and '新活动' in ntt and '徒步' in ntt and title_a in ntt and ('%s 发起' % mname) in ntt and '布达拉宫广场' in ntt and 'AA' in ntt and km_text(det_f.get('km') or 0) in ntt,
                   '点进去是提醒列表：一条「新活动」，左边带红条（没看过），写着类型、离她多远、标题、谁发起、时间、地点、费用', ntt)
                shot(F, 'event-web-8-notices.png')
                F.go_back()
                row = F.locator('[data-row="event-notice"]')
                row.wait_for(state='visible', timeout=8000)
                F.wait_for_timeout(1200)
                ok(row.locator('.cs-badge').count() == 0 and tab_badge(F) == badge_before - 1, '看过以后回到消息页：那一行还在，红点没了，底部「消息」的数字少了 1', (row.inner_text(), badge_before, tab_badge(F)))
                row.click()
                F.locator('.ev-nt').first.wait_for(state='visible', timeout=8000)
                ok('unread' not in (F.locator('.ev-nt').first.get_attribute('class') or ''), '再进提醒列表：那一条不带红条了')
                F.locator('.ev-nt').first.click()

                print('【5 活动详情 → 看地图、举报、参与 = 进群】')
                btn = F.locator('[data-act="event-btn"]')
                btn.wait_for(state='visible', timeout=8000)
                body = text_of(F)
                ok(event_id(F) == aid and btn.inner_text() == '参与' and btn.get_attribute('data-btn') == 'join', '点那条提醒进活动详情，底下的按钮是「参与」')
                ok(title_a in body and when_full(t_a) in body and '各付各的（AA）' in body and '慢慢走，不赶路' in body and ('离你 ' + km_text(det_f.get('km') or 0)) in body and det_f['district'] in text_of(F, '[data-info="place"]'),
                   '详情：类型、离你多远、标题、时间、地点（带区名）、费用、说明', body)
                ok('已报名 1 / 4' in body and '还差 2 位' in text_of(F, '[data-side="female"]') and '还差 1 位' in text_of(F, '[data-side="male"]') and '参与 = 进这个活动的群' in body and '女生还有 2 个名额' in body,
                   '已报名 1 / 4，女生还差 2 位、男生还差 1 位；按钮旁边写着「女生还有 2 个名额」', text_of(F, '.tp-dockb'))
                host = text_of(F, '[data-info="host"]')
                ok(mname in host and '发起人' in host and '点头像看他的相亲画像' in host, '发起人那一块：昵称、「发起人」小标、点头像看他的相亲画像', host)
                # 末尾的 0：这段脚本算出来的值要是个函数，Playwright 会顺手调它一次（等于多「开」了一个窗口）
                F.evaluate("window.__opened = []; window.open = (u) => { window.__opened.push(String(u)); return null; }; 0")
                F.locator('[data-act="map"]').click()
                opened = F.evaluate('window.__opened')
                u = urlparse(opened[0]) if opened else None
                q = parse_qs(u.query) if u else {}
                want = det_f.get('map') or {}
                ok(u is not None and u.netloc == 'uri.amap.com' and u.path == '/marker' and q.get('position') == ['%s,%s' % (want.get('lng'), want.get('lat'))] and q.get('name') == [want.get('name')] and q.get('coordinate') == ['gaode'],
                   '点「看地图」：浏览器里开的是高德的网页，位置是这个活动的点（经度,纬度），带着地点名', opened)
                F.locator('[data-act="event-more"]').click()
                F.locator('[data-act="report"]').click()
                ok(visible(F, '发起人不会知道是你举报的'), '右上角「···」→「举报这个活动」：弹出原因')
                F.locator('[data-reason="借活动推销、拉人"]').click()
                ok(visible(F, '举报已提交'), '选一个原因：举报已提交')
                F.wait_for_timeout(2600)
                F.locator('[data-act="event-more"]').click()
                F.locator('[data-act="report"]').click()
                F.locator('[data-reason="借活动推销、拉人"]').click()
                ok(visible(F, '你已经举报过了'), '再举报一次：提示已经举报过了（不重复记）')
                lst = admin.call('GET', '/events')
                arow = next((e for e in (lst.get('list') or []) if str(e['id']) == aid), None)
                ok(arow is not None and arow['pendingReports'] == 1, '后台看得到这条举报（1 条没处理的）', arow and arow.get('pendingReports'))
                F.wait_for_timeout(2600)
                btn.click()
                sheet = F.locator('[data-info="join-sheet"]')
                sheet.wait_for(state='visible', timeout=5000)
                stx = sheet.inner_text()
                ok('参加这个活动' in stx and '参与 = 进这个活动的群' in stx and '费用：各付各的（AA）' in stx and '在公共场所见面，见面前不要转账' in stx and ('发起人 ' + mname) in stx,
                   '点「参与」：先弹一层说明（进群、费用、安全三条）', stx)
                F.wait_for_timeout(400)
                shot(F, 'event-web-9-join-sheet.png')
                F.locator('[data-act="join-confirm"]').click()
                F.wait_for_url('**/#/chatroom/**', timeout=10000)
                ok(visible(F, '（2）') and '布达拉宫广场散步' in F.locator('.navbar .title').inner_text(), '点「参与并进群」：直接进了活动群的聊天页（2 人）', F.locator('.navbar .title').inner_text())
                pin = F.locator('[data-info="event-pin"]')
                ok(wait_text(F, '[data-info="event-pin"]', '看活动') and when_full(t_a) in pin.inner_text() and '布达拉宫广场 · AA' in pin.inner_text(), '群聊页顶上钉着活动卡：时间、集合地点、费用、「看活动」', pin.inner_text() if pin.count() else '')
                W.send(F, '【自测】报名进来的 ' + stamp)
                ok(visible(F, '【自测】报名进来的 ' + stamp), '在活动群里能发消息')
                F.wait_for_timeout(2500)
                shot(F, 'event-web-10-group.png')
                ok(wait_text(M, '[data-info="people"]', '已报名 2 / 4') and wait_text(M, '.tp-dockb', '2 人在群里') and M.locator('[data-side="female"] .hn-meav').count() == 1,
                   '发起人正停在详情上：不刷新就变成已报名 2 / 4、2 人在群里，女生那一排多了她的头像', text_of(M, '[data-info="people"]'))
                depth = F.evaluate('history.state && history.state.idx')
                pin.click()
                F.locator('[data-act="event-btn"]').wait_for(state='visible', timeout=8000)
                ok(F.locator('[data-act="event-btn"]').inner_text() == '进入群聊' and '你已经报名了' in text_of(F, '.tp-dockb') and '已报名 2 / 4' in text_of(F), '点活动卡回详情：按钮变成「进入群聊」，已报名 2 / 4', text_of(F, '.tp-dockb'))
                F.locator('[data-act="event-btn"]').click()
                F.wait_for_url('**/#/chatroom/**', timeout=8000)
                ok(visible(F, '【自测】报名进来的 ' + stamp) and F.evaluate('history.state && history.state.idx') == depth, '在这一页点「进入群聊」：退回刚才那一页群聊（没有再叠一层）', (depth, F.evaluate('history.state && history.state.idx')))
                M.locator('[data-side="female"] .hn-meav').first.click()
                M.wait_for_url('**/#/u/%s' % fid, timeout=8000)
                ok(True, '发起人点她的头像：进她的相亲画像')
                M.go_back()
                M.locator('[data-act="event-btn"]').wait_for(state='visible', timeout=8000)

                print('【6 发起人改人数、改时间、改地点】')
                F.locator('[data-info="event-pin"]').click()
                F.locator('[data-act="event-btn"]').wait_for(state='visible', timeout=8000)
                M.locator('[data-act="quota"]').click()
                dlg = M.locator('[data-info="quota-dialog"]')
                ok(dlg.locator('[data-quota="male"] b').nth(1).inner_text() == '2' and dlg.get_by_role('button', name='保存').is_disabled(), '点「改人数」：现在男 2 女 2，没改的时候保存是灰的', dlg.inner_text())
                dlg.locator('[data-quota="male"] [data-act="minus"]').click()
                ok(dlg.locator('[data-quota="male"] [data-act="minus"]').is_disabled() and dlg.locator('[data-quota="female"] [data-act="minus"]').is_enabled(), '男生减到 1（已经报名 1 人）就不能再减了')
                dlg.locator('[data-quota="male"] [data-act="plus"]').click()
                dlg.locator('[data-quota="female"] [data-act="plus"]').click()
                dlg.get_by_role('button', name='保存').click()
                ok(visible(M, '人数改好了') and wait_text(M, '[data-info="people"]', '已报名 2 / 5') and wait_text(F, '[data-info="people"]', '已报名 2 / 5') and '还差 2 位' in text_of(F, '[data-side="female"]'),
                   '女生改成 3：两边都变成已报名 2 / 5（女的那边没刷新）', (text_of(M, '[data-info="people"]'), text_of(F, '[data-info="people"]')))
                M.wait_for_timeout(2600)
                M.locator('[data-act="edit"]').click()
                M.locator('[data-f="startAt"]').wait_for(state='visible', timeout=8000)
                ok(M.locator('[data-f="startAt"]').input_value() == time.strftime('%Y-%m-%dT%H:%M', t_a) and M.locator('[data-f="place"]').input_value() == '布达拉宫广场' and M.locator('[data-f="note"]').input_value() == '慢慢走，不赶路'
                   and '✓' in text_of(M, '[data-info="picked"]') and visible(M, '类型、标题、费用不能改'),
                   '点「改时间、地点、说明」：原来的时间、地点（连同地图上选的那个）、说明都带出来了', text_of(M))
                M.locator('[data-act="submit"]').click()
                ok(visible(M, '没有改动'), '什么都没改就点保存：提示没有改动')
                t_a2 = bj(4)
                M.locator('[data-f="startAt"]').fill(time.strftime('%Y-%m-%dT%H:%M', t_a2))
                M.wait_for_timeout(2600)
                M.locator('[data-act="submit"]').click()
                ok(visible(M, '改好了'), '把时间往后挪 1 小时：改好了')
                ok(wait_text(M, '[data-info="when"]', when_full(t_a2)) and M.locator('[data-act="event-btn"]').count() == 1, '回到详情，时间是新的', text_of(M, '[data-info="when"]'))
                ok(wait_text(F, '[data-info="when"]', when_full(t_a2)), '女正停在详情上：不刷新，时间跟着变了', text_of(F, '[data-info="when"]'))
                M.wait_for_timeout(2600)
                M.locator('[data-act="edit"]').click()
                M.locator('[data-f="place"]').wait_for(state='visible', timeout=8000)
                M.locator('[data-f="place"]').fill('布达拉宫东门')
                ok(visible(M, '还没在地图上选'), '把地点那句话改了：下面变回「还没在地图上选」')
                M.locator('[data-act="submit"]').click()
                ok(visible(M, '地点改了：先选一下它在地图上是哪一个') and visible(M, '集合地点在地图上是哪一个？'), '点保存：先让他选新地点在地图上是哪一个')
                M.locator('[data-info="place-sheet"] [data-act="pick-phone"]').wait_for(state='visible', timeout=12000)
                M.locator('[data-info="place-sheet"] [data-act="pick-phone"]').click()
                ok(wait_text(M, '[data-info="picked"]', '✓ 用你手机现在的位置'), '点「都不是 · 用我现在的位置」：下面写着用你手机现在的位置')
                M.wait_for_timeout(2600)
                M.locator('[data-act="submit"]').click()
                ok(visible(M, '改好了') and wait_text(M, '[data-info="place"]', '布达拉宫东门'), '保存：详情里是新地点')
                ok(wait_text(F, '[data-info="place"]', '布达拉宫东门'), '女那边不刷新，地点跟着变了', text_of(F, '[data-info="place"]'))
                d2 = call('/event/detail/' + aid, ft).get('data') or {}
                want_km = round(E.km(E.F_LOC, E.M_LOC) * 10) / 10
                ok(d2.get('locFrom') == 'phone' and abs((d2.get('km') or 0) - want_km) <= 0.2 and wait_text(F, '[data-info="km"]', km_text(d2.get('km') or 0)),
                   '活动的位置变成了发起人手机的位置：离她 %s（就是两个测试号之间的距离 %.1f 公里）' % (km_text(d2.get('km') or 0), want_km), (d2.get('locFrom'), d2.get('km')))
                E.only_test_users(fid, mid, '改活动以后')
                go(F, '#/chat')
                row = F.locator('[data-row="event-notice"]')
                row.wait_for(state='visible', timeout=8000)
                ok(wait_text(F, '[data-row="event-notice"] .cs-badge', '2') and '发起人把集合地点改成了 布达拉宫东门' in row.inner_text(), '女的消息页「活动提醒」那一行：红点 2（时间改了、地点改了各一条），预览是最新那条', row.inner_text())
                row.click()
                F.locator('.ev-nt').first.wait_for(state='visible', timeout=8000)
                kinds = [F.locator('.ev-nt').nth(i).get_attribute('data-notice') for i in range(F.locator('.ev-nt').count())]
                n0 = F.locator('.ev-nt').first.inner_text()
                ok(kinds == ['place', 'time', 'new'] and '地点改了' in n0 and '你参加的活动' in n0 and title_a in n0 and F.locator('.ev-nt.unread').count() == 2 and ('发起人把时间改成了 ' + when_full(t_a2)) in F.locator('.ev-nt').nth(1).inner_text(),
                   '提醒列表：地点改了、时间改了（都带红条，写着「你参加的活动」）、新活动', kinds)
                shot(F, 'event-web-11-notices-changed.png')
                go(F, '#/chat')
                grow = F.locator('.cl-row', has_text='布达拉宫广场散步').first
                grow.wait_for(state='visible', timeout=8000)
                ok('活动' in grow.inner_text(), '消息列表里这个活动群带着「活动」小标签', grow.inner_text())
                grow.click()
                pin = F.locator('[data-info="event-pin"]')
                ok(visible(F, '发起人把时间改成了 ' + when_full(t_a2)) and visible(F, '发起人把集合地点改成了 布达拉宫东门'), '群里出了两行灰字：发起人把时间改成了…、把集合地点改成了…')
                ok(wait_text(F, '[data-info="event-pin"]', when_full(t_a2)) and '布达拉宫东门 · AA' in pin.inner_text(), '群聊页顶上的活动卡也是新的时间、新的地点', pin.inner_text() if pin.count() else '')

                print('【7 到开始时间：自动结束】')
                hall_event(F)
                card = F.locator('[data-event="%s"]' % aid)
                card.wait_for(state='visible', timeout=8000)
                ok(card.locator('[data-act="card-btn"]').inner_text() == '进入群聊' and '男 1/2 · 女 1/3' in card.inner_text(), '女回到「附近的」：她报了名的活动，卡片上的按钮是「进入群聊」，人数是男 1/2 · 女 1/3', card.inner_text())
                r = admin.call('POST', '/events/%s/test-start' % aid, {'inSec': 8})
                ok(not r.get('error'), '（自测用的后台接口）把 A 的开始时间挪到 8 秒以后', r)
                t0 = time.time()
                ok(wait_gone(F, '[data-event="%s"]' % aid, 20000), '到点那一刻（%.0f 秒后）：女的「附近的」不刷新，这张卡没了' % (time.time() - t0))
                F.locator('[data-sub="joined"]').click()
                card = F.locator('[data-event="%s"]' % aid)
                card.wait_for(state='visible', timeout=8000)
                ct = card.inner_text()
                ok(card.locator('[data-state="ended"]').count() == 1 and '自动解散' in ct and '群聊' in ct and card.locator('[data-act="card-btn"]').inner_text() == '进入群聊', '「我参加的」里标着「已结束」，写着群聊什么时候自动解散，还能进群', ct)
                shot(F, 'event-web-12-joined-ended.png')
                ok(wait_text(M, '[data-info="event-head"] [data-state="ended"]', '已结束') and M.locator('[data-act="edit"]').count() == 0 and M.locator('[data-act="cancel"]').count() == 0 and '活动已经开始了' in text_of(M, '.tp-dockb'),
                   '发起人正停在详情上：不刷新就变成「已结束」，「管理」那几行没了（不能改、不能取消）', text_of(M, '.tp-dockb'))
                card.locator('[data-act="card-btn"]').click()
                F.wait_for_url('**/#/chatroom/**', timeout=8000)
                ok(visible(F, '活动已结束，这个群') and F.locator('input.input').count() == 1, '群里：输入框上面提示「活动已结束，这个群 3 天后自动解散」，照常能发')

                print('【8 平台下架（A 已经开始了）】')
                r = admin.call('POST', '/events/%s/off' % aid, {'reason': '【自测】在活动里推销'})
                ok(r.get('changed') is True, '（后台）下架 A，写了原因', r)
                ok(wait_text(M, '[data-info="off-reason"]', '【自测】在活动里推销') and M.locator('[data-info="event-head"] [data-state="off"]').count() == 1, '发起人的详情不刷新：变成「已下架」，红底写着原因', text_of(M))
                ok(visible(F, '这个群已解散') and wait_gone(F, '[data-info="event-pin"]'), '女正停在群里：不刷新，输入框换成「这个群已解散」，顶上不再钉活动卡')
                go(M, '#/chat')
                mrow = M.locator('[data-row="event-notice"]')
                mrow.wait_for(state='visible', timeout=8000)
                ok('平台核实后下架了' in mrow.inner_text() and '在活动里推销' in mrow.inner_text() and mrow.locator('.cs-badge').count() == 1, '发起人的消息页多了「活动提醒」一行：有人举报，平台核实后下架了…', mrow.inner_text())
                mrow.click()
                M.locator('.ev-nt').first.wait_for(state='visible', timeout=8000)
                ok(M.locator('.ev-nt').first.get_attribute('data-notice') == 'off' and '你发起的活动' in M.locator('.ev-nt').first.inner_text() and '被下架' in M.locator('.ev-nt').first.inner_text(), '点进去：一条「被下架」，写着「你发起的活动」和原因', M.locator('.ev-nt').first.inner_text())
                hall_event(F, 'joined')
                card = F.locator('[data-event="%s"]' % aid)
                card.wait_for(state='visible', timeout=8000)
                ok('dim' in (card.get_attribute('class') or '') and card.locator('[data-state="off"]').count() == 1 and card.locator('[data-act="card-btn"]').count() == 0, '女的「我参加的」里这张卡变灰了，标着「已下架」', card.inner_text())

                print('【9 发起活动 B（女发起，和 AI 聊：我给来的男生钱）】')
                hall_event(M)
                F.locator('[data-act="event-new"]').click()
                F.locator('.hn-ibar input').wait_for(state='visible', timeout=8000)
                F.locator('.hn-ibar input').fill('下周六下午三点在八廓街喝甜茶聊天，男女各 3 个人，我出钱，给来的男生每人 50 块')
                F.locator('[data-act="say"]').click()
                ok(visible(F, '正在认…', 3000), '说了一句：先出一个「正在认…」')
                try:
                    F.wait_for_function("() => { const b = [...document.querySelectorAll('.hn-bb.ai')]; return b.length >= 2 && !b.some(x => x.innerText.includes('正在认')); }", timeout=60000)
                    said = F.locator('.hn-bb.ai').nth(1).inner_text()
                except Exception:
                    said = ''
                ai_ok = ok(bool(said) and '出了点问题' not in said and F.locator('[data-act="to-form"]').count() == 1, 'AI 回了一句：%s' % said, text_of(F))
                if ai_ok:
                    try:
                        F.locator('[data-info="picks"] .ev-pk-r').first.wait_for(state='visible', timeout=15000)
                    except Exception:
                        pass
                    picks = F.locator('[data-info="picks"] .ev-pk-r b').all_inner_texts()
                    ok(1 <= len(picks) <= 3 and visible(F, '集合地点我在地图上找到这几个，是哪一个？') and F.locator('[data-info="preview"]').count() == 0,
                       'AI 认出集合地点以后去地图上查了，列出来让她点：%s；这时候还没出那张卡' % '、'.join(picks), picks)
                    F.locator('[data-info="picks"] .ev-pk-r').first.click()
                    pv = F.locator('[data-info="preview"]')
                    try:
                        pv.wait_for(state='visible', timeout=6000)
                    except Exception:
                        pass
                    pvt = pv.inner_text() if pv.count() else ''
                    ok('男 3 · 女 3（算上你自己）' in pvt and '发起人给每位男生 50 元' in pvt and '15:00' in pvt and '周六' in pvt and '✓' in pvt and 'on' in (F.locator('[data-info="picks"] .ev-pk-r').first.get_attribute('class') or ''),
                       '点了一个：选中的那个描了红边，下面出一张卡——时间（周六 15:00）、集合（绿字是选中的地点）、男 3 女 3、发起人给每位男生 50 元', pvt)
                    ok(F.locator('[data-act="submit"]').inner_text() == '发布' and F.locator('[data-act="to-form-edit"]').inner_text() == '再改改', '底下出现「再改改」「发布」（必须自己点发布）')
                    F.wait_for_timeout(600)
                    shot(F, 'event-web-13-publish-ai.png')
                    F.locator('[data-act="to-form-edit"]').click()
                    v = {k: F.locator('[data-f="%s"]' % k).input_value() for k in ('title', 'startAt', 'place', 'male', 'female', 'feeAmount')}
                    ok(v['male'] == '3' and v['female'] == '3' and v['feeAmount'] == '50' and v['startAt'][11:] == '15:00' and '八廓街' in v['place'] and v['title'] and F.locator('.ev-chips span.on').count() == 1
                       and 'on' in (F.locator('[data-fee="2"]').get_attribute('class') or '') and 'on' in (F.locator('[data-to="1"]').get_attribute('class') or '') and '✓' in text_of(F, '[data-info="picked"]'),
                       '点「再改改」到表单：AI 认出来的都带过来了（类型、标题、时间、地点和地图上选的那个、男 3 女 3、我给参与的人钱、每人 50、给男生）', v)
                else:
                    print('  （AI 这一段没走通，下面改成自己填表单把 B 发出来）')
                    if F.locator('[data-act="to-form"]').count():
                        F.locator('[data-act="to-form"]').click()
                    F.locator('[data-kind="meal"]').click()
                    F.locator('[data-f="startAt"]').fill(time.strftime('%Y-%m-%dT%H:%M', bj(30)))
                    F.locator('[data-f="place"]').fill('八廓街')
                    F.locator('[data-f="male"]').fill('3')
                    F.locator('[data-f="female"]').fill('3')
                    F.locator('[data-fee="2"]').click()
                    F.locator('[data-f="feeAmount"]').fill('50')
                    F.locator('[data-to="1"]').click()
                    F.locator('[data-act="find-place"]').click()
                    F.locator('[data-info="place-sheet"] [data-act="pick-phone"]').wait_for(state='visible', timeout=12000)
                    F.locator('[data-info="place-sheet"] [data-act="pick-phone"]').click()
                # 标题换成【自测】开头的（收尾只删【自测】开头的活动）
                F.locator('[data-f="title"]').fill(title_b)
                F.wait_for_timeout(300)
                shot(F, 'event-web-14-form-give.png')
                F.locator('[data-act="submit"]').click()
                ok(visible(F, '发布成功'), '标题改成【自测】开头的，点发布：发布成功')
                F.wait_for_url(re.compile(r'#/event/\d+$'), timeout=10000)
                bid = event_id(F)
                F.locator('[data-act="event-btn"]').wait_for(state='visible', timeout=8000)
                ok('发起人给每位男生 50 元，线下当面给' in text_of(F, '[data-info="fee"]') and '已报名 1 / 6' in text_of(F), '她看到的详情：费用写的是「发起人给每位男生 50 元，线下当面给」，已报名 1 / 6', text_of(F, '[data-info="fee"]'))
                E.only_test_users(fid, mid, '发布 B 以后')
                card = M.locator('[data-event="%s"]' % bid)
                try:
                    card.wait_for(state='visible', timeout=8000)
                except Exception:
                    pass
                ct = card.inner_text() if card.count() else ''
                ok(title_b in ct and card.locator('.ev-fee.give').count() == 1 and card.locator('.ev-fee.give').inner_text() == '给男生 ¥50 / 人' and '男 0/3 · 女 1/3' in ct, '男正停在「附近的」：不刷新，B 的卡出现了，费用小标是黄的「给男生 ¥50 / 人」', ct)
                ok(M.locator('[data-info="bell-dot"]').count() == 1, '他的小铃铛带上了红点')
                shot(M, 'event-web-15-hall-give.png')
                card.locator('[data-act="card-btn"]').click()
                sheet = M.locator('[data-info="join-sheet"]')
                try:
                    sheet.wait_for(state='visible', timeout=8000)
                except Exception:
                    pass
                stx = sheet.inner_text() if sheet.count() else ''
                ok(event_id(M) == bid and '发起人给每位到场的男生 50 元，线下当面给' in stx and '没给到平台也追不回来' in stx, '点卡片上的「参与」：进详情，说明直接弹出来；费用那一条写的是发起人给每位到场的男生 50 元、平台不担保', stx)
                M.wait_for_timeout(400)
                shot(M, 'event-web-16-join-sheet-give.png')
                M.get_by_text('再看看', exact=True).click()
                ok(wait_gone(M, '[data-info="join-sheet"]', 3000) and M.locator('[data-act="event-btn"]').inner_text() == '参与' and '男生还有 3 个名额' in text_of(M, '.tp-dockb'), '点「再看看」：弹层收起，没有报名', text_of(M, '.tp-dockb'))

                print('【10 发起人取消活动】')
                F.wait_for_timeout(1500)
                F.locator('[data-act="cancel"]').click()
                ok(visible(F, '取消这个活动？') and visible(F, '取消后群聊当场解散'), '发起人点「取消活动」：先问一句')
                F.locator('.hn-dialog').get_by_role('button', name='取消活动').click()
                ok(visible(F, '已取消') and wait_text(F, '[data-info="event-head"] [data-state="cancelled"]', '已取消') and F.locator('[data-act="cancel"]').count() == 0, '确定：状态变成「已取消」，「管理」没了')
                ok(wait_text(M, '[data-act="event-btn"]', '已取消') and M.locator('[data-act="event-btn"]').is_disabled() and '发起人取消了这个活动' in text_of(M, '.tp-dockb'), '男正停在这个活动的详情上：不刷新，按钮变成灰的「已取消」', text_of(M, '.tp-dockb'))
                hall_event(F, 'mine')
                card = F.locator('[data-event="%s"]' % bid)
                card.wait_for(state='visible', timeout=8000)
                ok('dim' in (card.get_attribute('class') or '') and card.locator('[data-state="cancelled"]').count() == 1 and F.locator('.ev-card').count() == 1, '她的「我发起的」里只有 B，变灰了，标着「已取消」', card.inner_text())
                hall_event(M, 'mine')
                card = M.locator('[data-event="%s"]' % aid)
                card.wait_for(state='visible', timeout=8000)
                ok(card.locator('[data-state="off"]').count() == 1 and M.locator('.ev-card').count() == 1, '他的「我发起的」里只有 A，标着「已下架」', card.inner_text())
                M.locator('[data-sub="near"]').click()
                M.wait_for_timeout(1200)
                ok(M.locator('.ev-card').count() == 0 and visible(M, '拉萨现在没有还没开始的活动'), '「附近的」里两个活动都没有了')
                ok(not errors, '两个页面全程没有脚本报错', errors)
            finally:
                b.close()
    finally:
        print('【收尾：全部还原】')
        asyncio.run(E.cleanup(ft, mt, fid, mid))
        admin.close()
    bad = W.fails + T.fails
    print('有 %d 条不对' % bad if bad else '全部通过')
    sys.exit(1 if bad else 0)


if __name__ == '__main__':
    main()
