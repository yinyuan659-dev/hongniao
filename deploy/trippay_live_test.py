# -*- coding: utf-8 -*-
"""
支付第 2 步「领队用自己的收款码收旅行款」在服务器上的实测（部署以后才能跑）。先设好 $env:HN_PW 和 $env:PYTHONIOENCODING='utf-8'。

  python deploy/trippay_live_test.py          跑一遍
  python deploy/trippay_live_test.py clean    只做收尾（上一次没跑完时用）

男测试号（711405）临时当领队、传收款码；女测试号（997353）当付钱的人。两个号都做过真人认证。后台接口走 SSH 在服务器上调
（group_live_test.AdminSession），管理员密码和令牌不进这台电脑。**没有一分真钱**：收款码是脚本画的一张杂色图，「我付了」「收到了」都只是点。

测的东西：传收款码（假图片不收、先审后用、换码期间旧码照常用、谁看得到图、外面直接开存储地址开不了）、没有收款码不能在线路上收钱、
线路详情里的「怎么付」、没约单不能付、我付了 → 领队说没收到 → 补截图再提交 → 申请平台介入 → 平台三种结论、领队确认以后已定人数加 1、
尾款要等定金确认、取消、付了就不退（「标已退」的接口没有了）、有人付过钱以后不能改收法、充值那套接口碰不到旅行款的单、平台作废收款码以后付不了。
测不了的：等 24 小时以后的提醒和「等满 24 小时可以申请介入」（规矩本机测过：houduan/scripts/trippay-try.ts）。

**这台电脑上发出去的命令有时会被执行两遍**（§8.37）：一上来先做一遍收尾，所以连着跑两遍不会留下东西。

**不碰别的测试数据**（2026-12-09：服务器上留着给用户自己测试用的线路 16「【自测】川西环线 7 天 2123」、男测试号是领队 + 默认领队，
用户说清再清——见 AI进度文档.md §8.26 一带）：
  - 这个脚本只删它自己建的线路：标题以「【自测】收款」开头的（MARK）。别的【自测】线路一条不动。
  - 男测试号的领队身份：开始前是领队就不动；开始前不是，才临时设成领队、测完改回去（记在 deploy/dev_trippay_state.json 里，
    上一次没跑完也能还原）。**绝不把一个本来就是领队的号改成不是领队**（那会把他所有线路下架、清掉默认领队）。不碰默认领队。
测完：它自己建的线路连同群、约单记录、旅行款订单彻底删掉；男测试号的两张收款码撤掉、显示名改回昵称。
私有存储里会留下十来张几 KB 的杂色图（没有接口删，谁也打不开）。
"""
import asyncio, io, json, os, re, sys, threading, time, urllib.request, urllib.error, uuid
from PIL import Image

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace', line_buffering=True)  # 一行一行往外写：跑得慢时看得到做到哪了
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import group_live_test as T  # noqa: E402  （AdminSession、call、enter、Conn；它的 main 不会跑）



class PatientOpener:
    """
    网络慢的时候也跑得下去（2026-12-09 晚上这台电脑出网一来一回要 3～5 秒，握手超过了原来的 15 秒）：超时放宽到 60 秒；
    **只有连接 / 握手阶段出的错才重试**（urllib 把这一段的错包成 URLError，这时请求还没发到服务器，重试不会让「我付了」「收到了」多做一遍）；
    请求已经发出去以后等回答超时的不重试，直接报错。服务器明确回了 4xx / 5xx（HTTPError）也不重试。
    """

    def __init__(self, inner):
        self.inner = inner

    def open(self, req, timeout=15):
        last = None
        for _ in range(4):
            try:
                return self.inner.open(req, timeout=max(timeout, 60))
            except urllib.error.HTTPError:
                raise
            except urllib.error.URLError as e:
                last = e
                time.sleep(2)
        raise last


T.op = PatientOpener(T.op)   # group_live_test.call / enter 用的也是它
ok, call, admin = T.ok, T.call, T.admin
VIDEO = '/res/hongniang/video/selftest-not-a-real-file.mp4'
COVER = '/res/hongniang/image/selftest-not-a-real-file.jpg'
KEY_RE = re.compile(r'^(payee|proof)/\d{4}-\d{2}-\d{2}/[0-9a-f-]{36}\.(jpeg|png|webp)$')
MARK = '【自测】收款'                                     # 这个脚本建的线路标题都以它开头；收尾只删这样的
STATE = os.path.join(HERE, 'dev_trippay_state.json')     # 记着「男测试号的领队身份是不是这个脚本临时给的」（deploy/dev_*.json 不入库）


class Conn:
    """
    一条一直开着的 WebSocket，用法和 group_live_test.Conn 一样（open / mark / wait / close），但**长连接在它自己的线程里**。

    为什么要单独一个线程（2026-12-09 第一次线上跑时踩的，9 条「实时收到」全不过，其实不是服务器没推）：
    这个脚本里调接口是同步的，调用期间主线程什么都处理不了。那天这台电脑出网一来一回要 3～5 秒——
      开着库的保活：连着几次调用就超过 20 秒，保活的应答没人处理，库自己把连接关了；
      关掉库的保活：连接一安静，就被这台电脑上的代理掐掉了。
    放到自己的线程里、开着保活（应答的等待放宽到 90 秒），两头都不耽误。
    等不到推送时会说一句连接是不是已经断了、怎么断的，免得把「连接断了」当成「服务器没推」。
    兼容老一点的 websockets 库（13.x 不认 proxy 这个参数；老库本来就不走代理）。
    """

    def __init__(self, token):
        self.token, self.frames, self.n = token, [], 0
        self.ws = self.loop = self.err = self.closed = None
        self.ready = threading.Event()

    async def open(self):
        threading.Thread(target=lambda: asyncio.run(self._main()), daemon=True).start()
        await asyncio.to_thread(self.ready.wait, 90)
        if self.err is not None:
            raise self.err
        if self.ws is None:
            raise SystemExit('长连接 90 秒没连上')

    async def _main(self):
        import websockets
        url = 'wss://gphnai.com/ws?token=%s&lang=zh' % self.token
        kw = dict(open_timeout=60, ping_interval=20, ping_timeout=90, close_timeout=5)
        try:
            try:
                ws = await websockets.connect(url, proxy=None, **kw)
            except TypeError:
                ws = await websockets.connect(url, **kw)
        except Exception as e:
            self.err = e
            self.ready.set()
            return
        self.ws, self.loop = ws, asyncio.get_running_loop()
        self.ready.set()
        try:
            async for raw in ws:
                self.frames.append(json.loads(raw))
            self.closed = '对方关的（%s %s）' % (getattr(ws, 'close_code', '?'), getattr(ws, 'close_reason', '') or '')
        except Exception as e:
            self.closed = '%s: %s' % (type(e).__name__, str(e)[:120])

    def mark(self):
        """记下现在收到第几帧；之后 wait 只看这之后来的"""
        self.n = len(self.frames)

    async def wait(self, pred, timeout=20):
        end = time.time() + timeout
        while time.time() < end:
            for f in self.frames[self.n:]:
                if pred(f):
                    return f
            await asyncio.sleep(0.1)
        seen = [(x.get('op'), (x.get('data') or {}).get('event')) for x in self.frames[self.n:]][-6:]
        print('    （没等到：长连接%s；这段时间收到的帧：%s）' % ('已经断了——' + self.closed if self.closed else '还连着', seen or '一条也没有'))
        return None

    async def close(self):
        if self.ws is not None and self.loop is not None and not self.closed:
            try:
                asyncio.run_coroutine_threadsafe(self.ws.close(), self.loop).result(10)
            except Exception:
                pass


def day(n):
    return time.strftime('%Y-%m-%d', time.gmtime(time.time() + 8 * 3600 + n * 86400))


def noise_png():
    """一张 64×64 的杂色图（每次都不一样，好分辨是哪一张）"""
    b = io.BytesIO()
    Image.frombytes('RGB', (64, 64), os.urandom(64 * 64 * 3)).save(b, 'PNG')
    return b.getvalue()


def upload(token, d, data, mime='image/png', name='a.png'):
    """传一个文件到 /api/upload/private/<d>，返回接口的回答"""
    bd = '----hn' + uuid.uuid4().hex
    body = ('--%s\r\nContent-Disposition: form-data; name="file"; filename="%s"\r\nContent-Type: %s\r\n\r\n' % (bd, name, mime)).encode() + data + ('\r\n--%s--\r\n' % bd).encode()
    req = urllib.request.Request(T.BASE + '/api/upload/private/' + d, data=body, method='POST',
                                 headers={'Content-Type': 'multipart/form-data; boundary=' + bd, **({'Authorization': 'Bearer ' + token} if token else {})})
    try:
        return json.loads(T.op.open(req, timeout=20).read().decode('utf-8'))
    except urllib.error.HTTPError as e:
        try:
            return json.loads(e.read().decode('utf-8'))
        except Exception:
            return {'code': e.code, 'msg': 'HTTP %d' % e.code}


def raw(url, token=None):
    """
    取一个地址的原始内容 → (状态码, 类型, 缓存头, 内容)。url 是站内路径（/api/… 或 /res/…）。
    我们的接口出错时 HTTP 状态码也是 200、错误码写在 JSON 的 code 里（all-exceptions.filter.ts）：回来的是 JSON 就拿它的 code 当状态码。
    """
    req = urllib.request.Request(T.BASE + url, headers={'Authorization': 'Bearer ' + token} if token else {})
    try:
        r = T.op.open(req, timeout=20)
        status, ctype, cache, data = r.status, r.headers.get('Content-Type', ''), r.headers.get('Cache-Control', ''), r.read()
    except urllib.error.HTTPError as e:
        status, ctype, cache, data = e.code, e.headers.get('Content-Type', ''), '', e.read()
    if 'json' in ctype:
        try:
            status = int(json.loads(data.decode('utf-8')).get('code', status))
        except Exception:
            pass
    return status, ctype, cache, data


def is_img(r, data=None):
    return r[0] == 200 and r[1].startswith('image/') and (data is None or r[3] == data)


def trip_event(event, **kw):
    def pred(f):
        d = f.get('data') or {}
        return f.get('op') == 'trip' and d.get('event') == event and all(str(d.get(k)) == str(v) for k, v in kw.items())
    return pred


def pay_push(tid, word):
    """只推给当事人的那一句话：{ op: 'trip', data: { event: 'pay', tripId, text } }"""
    return lambda f: f.get('op') == 'trip' and (f.get('data') or {}).get('event') == 'pay' and str(f['data'].get('tripId')) == str(tid) and word in str(f['data'].get('text'))


def item(plan, biz):
    return next((i for i in ((plan or {}).get('items') or []) if i.get('biz') == biz), {})


def plan_of(tok, tid):
    return call('/pay/trip/%s' % tid, tok).get('data') or {}


def notice_sum(tok):
    """消息页「提醒」那一行：{ unread, last }"""
    return call('/event/notices/summary', tok).get('data') or {}


def notices(tok):
    """提醒列表（取了就算看过）"""
    return call('/event/notices', tok).get('data') or []


def pay_tip(tok, tid):
    """群聊页顶上线路卡的那行小字（线路详情里带的）"""
    return (call('/trip/detail/%s' % tid, tok).get('data') or {}).get('payTip')


def confirmed_of(mt, tid):
    return next((t.get('confirmed') for t in ((call('/trip/mine', mt).get('data') or {}).get('trips') or []) if str(t.get('id')) == str(tid)), None)


async def trip_orders(fsid):
    """后台里女测试号名下的旅行款订单（领队收款码的那种）"""
    lst = await admin('GET', '/pay/orders?size=50&who=%s' % fsid)
    return [o for o in (lst.get('list') or []) if o.get('payee') == 'leader_qr']


async def cleanup(ft, mt, mid, msid, fsid, mname):
    """把这个脚本留下的东西都清掉、还原。可以反复跑。只动标题以 MARK 开头的线路，别的测试数据不碰"""
    lst = await admin('GET', '/trips?cat=all&size=100')
    for t in lst.get('list') or []:
        if str(t.get('title', '')).startswith(MARK):
            r = await admin('POST', '/trips/%s/delete-test' % t['id'])
            ok(not r.get('error'), '删掉这个脚本建的线路 %s %s（连同它的群、约单记录、旅行款订单）' % (t['id'], t['title']), r)
        else:
            print('  · 不是这个脚本建的线路，没动：%s %s' % (t['id'], t.get('title')))
    left = await trip_orders(fsid)
    ok(left == [], '女测试号名下没有旅行款订单了', [(o.get('orderNo'), o.get('status')) for o in left])
    stale = [(who, r.get('title')) for who, tok in (('女', ft), ('男', mt)) for r in notices(tok) if r.get('kind') == 'pay']
    ok(stale == [], '线路删掉以后，两个测试号「提醒」里那些旅行款的提醒也跟着没了（收款码审核的几条会留在男测试号的提醒里，没有接口删）', stale[:6])
    p = call('/payee', mt).get('data') or {}
    for k in ('wx', 'ali'):
        if (p.get(k) or {}).get('state') != 'none':
            call('/payee/code/%s/remove' % k, mt, {})
    if p.get('name', '').startswith('【自测】'):
        call('/payee/name', mt, {'name': (mname or '测试号')[:20]})
    p = call('/payee', mt).get('data') or {}
    ok(p.get('wx', {}).get('state') == 'none' and p.get('ali', {}).get('state') == 'none', '男测试号的两张收款码都撤掉了', {k: p.get(k) for k in ('wx', 'ali')})
    rv = await admin('GET', '/pay/payees')
    ok(not [r for r in (rv.get('list') or []) if str((r.get('user') or {}).get('shortId')) == msid], '后台「等审核」里没有男测试号的收款码', rv.get('review'))
    # 领队身份：只有「这个脚本临时给的」才收回去（STATE 文件在 = 是我们给的）。本来就是领队的号绝不动
    is_leader = (call('/user/me', mt).get('data') or {}).get('isLeader')
    if os.path.isfile(STATE):
        if is_leader:
            r = await admin('POST', '/users/%s/leader' % mid, {'leader': False})
            ok(r.get('isLeader') is False, '男测试号的领队身份是这个脚本临时给的：改回不是领队', r)
        os.remove(STATE)
    else:
        print('  · 男测试号的领队身份没动（现在%s领队，和开始前一样）' % ('是' if is_leader else '不是'))


async def main():
    T.ADMIN = T.AdminSession()
    ft, fid, fsid, fname = T.enter(os.path.join(HERE, 'dev_f.json'))
    mt, mid, msid, mname = T.enter(os.path.join(HERE, 'dev_m.json'))
    print('付钱的：女 %s；领队：男 %s' % (fsid, msid))
    if len(sys.argv) > 1 and sys.argv[1] == 'clean':
        await cleanup(ft, mt, mid, msid, fsid, mname)
        T.ADMIN.close()
        print('有 %d 条不对' % T.fails if T.fails else '全部通过')
        sys.exit(1 if T.fails else 0)
    stamp = time.strftime('%H%M%S')
    F, M = Conn(ft), Conn(mt)
    await F.open(); await M.open()
    fields = {'title': MARK + ' 川西环线 7 天 ' + stamp, 'videoUrl': VIDEO, 'coverUrl': COVER, 'startDate': day(10), 'days': 7, 'gatherPlace': '成都', 'price': 3980, 'quota': 3,
              'itinerary': '第 1 天 成都 → 康定\n第 2–7 天 稻城亚丁、塔公', 'feeNote': '含车辆和住宿；不含餐费、门票'}
    split = {'payMode': 'split', 'deposit': 500, 'balance': 3480}
    others, cfg0, leader0 = None, None, (call('/user/me', mt).get('data') or {}).get('isLeader')
    try:
        print('【0 开始前：先收尾一遍（上次没跑完、或者这条命令被执行了两遍时有用）】')
        await cleanup(ft, mt, mid, msid, fsid, mname)
        st0 = await admin('GET', '/pay/stats')
        me_m, me_f = call('/payee', mt).get('data') or {}, call('/payee', ft).get('data') or {}
        ok(me_m.get('canSet') is True and me_f.get('canSet') is True, '两个测试号都做过真人认证，能设收款方式', (me_m, me_f))
        ok(call('/payee').get('code') == 401 and upload(None, 'payee', noise_png()).get('code') == 401, '没登录：看不了收款方式、传不了图')
        others = [(t['id'], t.get('title'), t.get('status'), t.get('confirmed'), t.get('quota'), t.get('payMode')) for t in ((await admin('GET', '/trips?cat=all&size=100')).get('list') or [])]
        cfg0 = (await admin('GET', '/trip/config')).get('defaultLeader')
        if (call('/user/me', mt).get('data') or {}).get('isLeader'):
            print('  · 男测试号本来就是领队（给用户留着的测试数据），不动他的领队身份')
        else:
            json.dump({'madeLeader': True}, open(STATE, 'w', encoding='utf-8'))
            r = await admin('POST', '/users/%s/leader' % mid, {'leader': True})
            ok(r.get('isLeader') is True, '男测试号现在不是领队：临时设成领队（测完改回去）', r)
        # 女测试号以前约没约过这位领队的线路：约过的人本来就取得到他审过的收款码（现在他还没有码，约过 → 404 没有这张码，没约过 → 403 看不了）
        f_ordered = raw('/api/payee/img/%s/wx' % mid, ft)[0] == 404
        print('  · 女测试号以前%s约过这位领队的线路' % ('' if f_ordered else '没有'))

        print('【1 收款方式：传收款码，先审后用】')
        ok(call('/trip/create', mt, {**fields, **split}).get('reason') == 'need_payee', '还没有审过的收款码就发要收钱的线路：被拒，叫他先设收款方式')
        r = upload(mt, 'payee', b'<html><script>alert(1)</script></html>' + b' ' * 400, 'image/png', 'a.png')
        ok(r.get('code') == 400, '把一个网页说成是图片传上来：不收', r)
        ok(upload(mt, 'other', noise_png()).get('code') == 400, '传到别的目录：不收')
        img1, img2, img3 = noise_png(), noise_png(), noise_png()
        r = upload(mt, 'payee', img1)
        k1 = (r.get('data') or {}).get('key', '')
        ok(r.get('code') == 0 and bool(KEY_REQ(k1, 'payee')), '传一张真的图：收了，拿到的是文件名（不是能直接打开的地址）', r)
        for u in ('/res/hongniang-private/' + k1, '/res/hongniang/' + k1):
            x = raw(u)
            ok(x[0] in (403, 404) and x[3] != img1, '外面直接开 %s…：开不了（%d）' % (u[:30], x[0]), x[:2])
        pk = (upload(ft, 'proof', noise_png()).get('data') or {}).get('key', '')
        ok(call('/payee/code/wx', mt, {'key': pk}).get('code') == 400 and call('/payee/code/wx', mt, {'key': '../' + k1}).get('code') == 400 and call('/payee/code/qq', mt, {'key': k1}).get('code') == 400,
           '拿付款截图当收款码、文件名里带 ../、种类不是微信 / 支付宝：都不收')
        r = call('/payee/code/wx', mt, {'key': k1})
        w = (r.get('data') or {}).get('wx') or {}
        ok(r.get('code') == 0 and w == {'state': 'review', 'hasCode': False, 'hasPending': True, 'reject': ''}, '交上去：微信收款码是「审核中」，还没有能用的', r)
        ok(raw('/api/payee/img/%s/wx' % mid, mt)[0] == 404, '本人取「正在用的那张」：还没有（404）')
        x = raw('/api/payee/img/%s/wx?v=pending' % mid, mt)
        ok(is_img(x, img1) and 'no-store' in x[2], '本人取「等审核的那张」：就是刚传的那张图，带着「不要缓存」', x[:3])
        ok(raw('/api/payee/img/%s/wx?v=pending' % mid, ft)[0] == 403 and raw('/api/payee/img/%s/wx' % mid, ft)[0] == (404 if f_ordered else 403) and raw('/api/payee/img/%s/wx' % mid)[0] == 401, '别人、没登录的人：等审核的那张取不到；正在用的现在还没有')
        rv = await admin('GET', '/pay/payees')
        row = next((x for x in (rv.get('list') or []) if str((x.get('user') or {}).get('shortId')) == msid), None)
        ok(row is not None and rv.get('review', 0) >= 1 and row['wx']['hasPending'] is True and row['user'].get('isLeader') is True, '后台「收款码审核 → 等审核」里有他这张', rv.get('review'))
        ok(call('/admin/pay/payees', mt).get('code') == 401 and raw('/api/admin/pay/payees/%s/img/wx?v=pending' % mid, mt)[0] == 401, '拿普通用户的身份看后台的收款码：401')
        ok((await admin('POST', '/pay/payees/%s/review' % mid, {'kind': 'wx', 'pass': False})).get('error'), '后台不通过不写原因：不行')
        M.mark()
        r = await admin('POST', '/pay/payees/%s/review' % mid, {'kind': 'wx', 'pass': True})
        ok(r.get('pass') is True and await M.wait(trip_event('payee')) is not None, '后台通过，他本人实时收到', r)
        w = (call('/payee', mt).get('data') or {}).get('wx')
        ok(w == {'state': 'ok', 'hasCode': True, 'hasPending': False, 'reject': ''} and is_img(raw('/api/payee/img/%s/wx' % mid, mt), img1), '微信收款码变成「可以用」，正在用的就是那张图', w)
        ok((await admin('POST', '/pay/payees/%s/review' % mid, {'kind': 'wx', 'pass': True})).get('error'), '已经审过的不能再审一次')
        s = notice_sum(mt)
        ok(s.get('unread', 0) >= 1 and (s.get('last') or {}).get('title') == '收款码通过了' and '微信收款码审核通过了' in (s.get('last') or {}).get('body', ''), '留底：他的消息页「提醒」那一行有一条没看的「收款码通过了」', s)
        rows = notices(mt)
        ok(rows and rows[0].get('kind') == 'payee' and rows[0].get('link') == '/payee' and rows[0].get('unread') is True and notice_sum(mt).get('unread') == 0, '点进提醒列表：最新一条是收款码的，点了去收款方式页；看过以后红点清了', rows[:1])
        r = call('/payee/name', mt, {'name': '【自测】周 *（老猫）'})
        ok(r.get('code') == 0 and r['data']['name'] == '【自测】周 *（老猫）' and call('/payee/name', mt, {'name': '字' * 21}).get('code') == 400, '显示名：能改，超过 20 个字不行', r)
        k2 = (upload(mt, 'payee', img2).get('data') or {}).get('key', '')
        call('/payee/code/ali', mt, {'key': k2})
        r = await admin('POST', '/pay/payees/%s/review' % mid, {'kind': 'ali', 'pass': False, 'reason': '这是付款码，要传收款码'})
        a = (call('/payee', mt).get('data') or {}).get('ali')
        ok(r.get('pass') is False and a == {'state': 'rejected', 'hasCode': False, 'hasPending': False, 'reject': '这是付款码，要传收款码'}, '支付宝那张后台不通过：本人看到「没通过」和原因', a)
        k3 = (upload(mt, 'payee', img3).get('data') or {}).get('key', '')
        w = (call('/payee/code/wx', mt, {'key': k3}).get('data') or {}).get('wx')
        ok(w == {'state': 'review', 'hasCode': True, 'hasPending': True, 'reject': ''} and is_img(raw('/api/payee/img/%s/wx' % mid, mt), img1) and is_img(raw('/api/payee/img/%s/wx?v=pending' % mid, mt), img3),
           '换一张微信收款码：新的在审，这期间正在用的还是原来那张', w)
        await admin('POST', '/pay/payees/%s/review' % mid, {'kind': 'wx', 'pass': True})
        ok(is_img(raw('/api/payee/img/%s/wx' % mid, mt), img3) and raw('/api/payee/img/%s/wx?v=pending' % mid, mt)[0] == 404, '后台通过以后：正在用的换成新的那张')

        print('【2 发一条要收钱的线路】')
        ok(call('/trip/create', mt, {**fields, 'payMode': 'split', 'deposit': 0, 'balance': 3480}).get('code') == 400 and call('/trip/create', mt, {**fields, 'payMode': 'full', 'balance': 100000}).get('code') == 400, '定金填 0、全款填 10 万：被拒')
        r = call('/trip/create', mt, {**fields, **split})
        ok(r.get('code') == 0 and r['data']['status'] == 0, '定金 500 + 尾款 3480：提交成功，等审核', r)
        tid = str(r['data']['id'])
        row = next((t for t in ((await admin('GET', '/trips')).get('list') or []) if str(t['id']) == tid), {})
        ok((row.get('payMode'), row.get('deposit'), row.get('balance')) == ('split', 500, 3480), '后台待审核里看得到它打算怎么收钱', {k: row.get(k) for k in ('payMode', 'deposit', 'balance')})
        r = await admin('POST', '/trips/%s/review' % tid, {'pass': True})
        ok(r.get('pass') is True and r.get('payKept') is False, '后台通过，上架', r)
        d = call('/trip/detail/' + tid, ft).get('data') or {}
        ok(d.get('pay') == {'mode': 'split', 'deposit': 500, 'balance': 3480, 'text': '定金 ¥500 + 尾款 ¥3,480'} and d.get('btn') == 'order', '女看线路详情：怎么付是「定金 ¥500 + 尾款 ¥3,480」', d.get('pay'))
        p = plan_of(ft, tid)
        ok(item(p, 'trip_deposit').get('canPay') is False and '先约单进群' in item(p, 'trip_deposit').get('why', '') and p.get('member') is False, '还没约单：不能付（先约单进群，再付钱）', item(p, 'trip_deposit'))
        ok(call('/pay/trip/%s/claim' % tid, ft, {'biz': 'trip_deposit', 'via': 'wx'}).get('code') == 400, '没约单就点「我付了」：被拒')
        if f_ordered:
            print('  · （她以前约过这位领队别的线路，本来就取得到他的收款码，「没约过的人取不到」这一条这次测不了）')
        else:
            ok(raw('/api/payee/img/%s/wx' % mid, ft)[0] == 403, '没约过他任何线路的人：取不到他的收款码')
        ok('你自己的线路' in item(plan_of(mt, tid), 'trip_deposit').get('why', ''), '领队自己看：这是你自己的线路，不能付')
        ok(call('/trip/detail/%s/order' % tid, ft, {}).get('code') == 0, '女约单，进了线路群')
        p = plan_of(ft, tid)
        dep, bal = item(p, 'trip_deposit'), item(p, 'trip_balance')
        ok(dep.get('state') == 'none' and dep.get('canPay') is True and dep.get('amount') == '500.00' and bal.get('state') == 'locked' and bal.get('canPay') is False and bal.get('amount') == '3480.00',
           '约单以后：定金 500.00 能付了；尾款 3480.00 要等定金被确认', (dep, bal))
        ok(p.get('payee') == {'name': '【自测】周 *（老猫）', 'kinds': ['wx']} and str((p.get('leader') or {}).get('id')) == mid, '付给谁：领队、显示名、只有微信一种码', p.get('payee'))
        ok(pay_tip(ft, tid) == {'kind': 'pay', 'text': '定金还没付', 'link': '/trip/%s/pay/trip_deposit' % tid} and pay_tip(mt, tid) is None, '群聊页线路卡的小字：她是「定金还没付」，点了去付款页；领队那边现在没有', (pay_tip(ft, tid), pay_tip(mt, tid)))
        ok(is_img(raw('/api/payee/img/%s/wx' % mid, ft), img3) and raw('/api/payee/img/%s/ali' % mid, ft)[0] == 404 and raw('/api/payee/img/%s/wx?v=pending' % mid, ft)[0] == 403,
           '约过单的人：取得到审过的那张微信收款码；没有的支付宝码取不到；等审核的那张不给看')

        print('【3 我付了 → 没收到 → 再提交 → 申请平台介入 → 退回协商 → 收到了】')
        claim = lambda body: call('/pay/trip/%s/claim' % tid, ft, body)  # noqa: E731
        shot1, shot2 = noise_png(), noise_png()
        s1 = (upload(ft, 'proof', shot1).get('data') or {}).get('key', '')
        s2 = (upload(ft, 'proof', shot2).get('data') or {}).get('key', '')
        ok(bool(KEY_REQ(s1, 'proof')) and bool(KEY_REQ(s2, 'proof')), '女传了两张付款截图')
        ok(claim({'biz': 'topup', 'via': 'wx'}).get('code') == 400 and claim({'biz': 'trip_deposit', 'via': 'cash'}).get('code') == 400, '付哪一笔 / 付款方式乱填：被拒')
        ok('没有这种收款码' in str(claim({'biz': 'trip_deposit', 'via': 'ali'}).get('msg')), '说是用支付宝付的（领队没有支付宝码）：被拒')
        ok(claim({'biz': 'trip_balance', 'via': 'wx'}).get('code') == 400 and claim({'biz': 'trip_full', 'via': 'wx'}).get('code') == 400, '定金还没确认就付尾款、付这条线路没有的「全款」：被拒')
        ok(claim({'biz': 'trip_deposit', 'via': 'wx', 'proof': [k1]}).get('code') == 400 and claim({'biz': 'trip_deposit', 'via': 'wx', 'proof': ['proof/x.png']}).get('code') == 400, '截图那一栏放收款码的文件名、乱写的文件名：被拒')
        ok(await trip_orders(fsid) == [], '上面这些都没有建出订单')
        ok(confirmed_of(mt, tid) == 0, '现在已定人数是 0')
        M.mark()
        r = claim({'biz': 'trip_deposit', 'via': 'wx', 'proof': [s1]})
        o = item(r.get('data'), 'trip_deposit').get('order') or {}
        no = o.get('orderNo', '')
        ok(r.get('code') == 0 and item(r['data'], 'trip_deposit').get('state') == 'claimed' and o.get('proofs') == 1 and o.get('via') == 'wx' and o.get('canAppeal') is False and o.get('appealAt') and re.match(r'^P\d{12}[0-9A-Z]{12}$', no) is not None,
           '「我付了」（带 1 张截图）：这一笔变成「等领队确认」，现在还不能申请平台介入', r)
        ok(await M.wait(pay_push(tid, '说付了定金')) is not None, '领队实时收到「%s 说付了定金 ¥500.00，等你确认」' % fname)
        ok('已经提交过' in str(claim({'biz': 'trip_deposit', 'via': 'wx'}).get('msg')) and len(await trip_orders(fsid)) == 1, '再点一次「我付了」：已经提交过了，没有多出第二张单')
        ok(pay_tip(ft, tid) == {'kind': 'pay', 'text': '定金等领队确认', 'link': '/trip/%s/pay/trip_deposit' % tid} and pay_tip(mt, tid) == {'kind': 'collect', 'text': '1 笔等你确认', 'link': '/leader/trip/%s/orders' % tid},
           '线路卡的小字：她变成「定金等领队确认」；领队是「1 笔等你确认」，点了去「约单的人」', (pay_tip(ft, tid), pay_tip(mt, tid)))
        s = notice_sum(mt)
        rows = notices(mt)
        ok(s.get('unread', 0) >= 1 and '说付了定金' in (s.get('last') or {}).get('body', '') and rows[0].get('kind') == 'pay' and rows[0].get('unread') is True and rows[0].get('title') == '等你确认' and rows[0].get('link') == '/leader/trip/%s/orders' % tid,
           '留底：领队的「提醒」里多了一条没看的「等你确认」，点了去这条线路「约单的人」', (s, rows[:1]))
        ok('24 小时' in str(call('/pay/trip/order/%s/appeal' % no, ft, {'note': '我真的付了'}).get('msg')), '马上申请平台介入：要等满 24 小时')
        ok(call('/pay/result?no=' + no).get('code') == 404, '拿这张单的单号去问充值的「查结果」接口（不用登录的那个）：当作没有')
        td = call('/pay/trip-todo', mt).get('data') or {}
        ll = call('/pay/trip/%s/leader' % tid, mt).get('data') or {}
        ok(td == {'total': 1, 'byTrip': {tid: 1}} and ll.get('todo') == 1 and str(ll['rows'][0]['user']['id']) == fid and ll['rows'][0]['items'][0]['state'] == 'claimed' and ll['rows'][0]['items'][0]['order']['orderNo'] == no,
           '领队：有 1 笔等确认，名单里是她的定金', (td, ll.get('todo')))
        ok(call('/pay/trip/%s/leader' % tid, ft).get('code') == 403 and call('/pay/trip/order/%s/confirm' % no, ft, {}).get('code') == 403 and call('/pay/trip/order/%s/confirm' % no, None, {}).get('code') == 401, '付钱的人自己 / 没登录的人点「收到了」、看收款名单：被拒')
        ok(call('/pay/trip/order/%s/cancel' % no, mt, {}).get('code') == 403 and call('/pay/trip/order/%s/appeal' % no, mt, {'note': '不是我的单'}).get('code') == 403, '领队替她取消、替她申请介入：被拒')
        ok(is_img(raw('/api/pay/trip/order/%s/proof/0' % no, ft), shot1) and is_img(raw('/api/pay/trip/order/%s/proof/0' % no, mt), shot1) and raw('/api/pay/trip/order/%s/proof/1' % no, ft)[0] == 404 and raw('/api/pay/trip/order/%s/proof/0' % no)[0] == 401,
           '付款截图：她和领队都看得到，就是她传的那张；没有的第 2 张 404；没登录 401')
        ao = (await trip_orders(fsid))[0]
        oid = ao['id']
        ok(ao.get('status') == 'claimed' and ao.get('biz') == 'trip_deposit' and ao.get('amountYuan') == '500.00' and ao.get('channel') == 'qr_wx' and str((ao.get('payeeUser') or {}).get('shortId')) == msid and ao.get('proofs') == 1 and 'proof' not in ao and ao.get('beans') in ('0', '0.00', 0),
           '后台订单里有这一笔：旅行定金 500.00、领队收款码 · 微信、付给男测试号、1 张截图、不带牵豆', {k: ao.get(k) for k in ('status', 'biz', 'amountYuan', 'channel', 'proofs', 'beans')})
        r1, r2, r3 = await admin('POST', '/pay/orders/%s/refund' % oid, {'yuan': '1', 'reason': '自测：不该退得了'}), await admin('POST', '/pay/orders/%s/sync' % oid), await admin('POST', '/pay/orders/%s/judge' % oid, {'result': 'paid', 'note': '自测：还没申请介入'})
        # 退款接口 2026-12-09 夜里整个去掉了（充了就不退）：现在调它是「没有这个接口」，不管是哪种订单
        ok(bool(r1.get('error')) and '不用查' in str(r2.get('note')) and '不在平台处理中' in str(r3.get('error')), '后台对这一笔调「退款」（接口已经没有了）、点「向支付宝查单」、没申请介入就给结论：都不行', (r1, r2.get('note'), r3))
        # 充值的退款接口也确实没了：拿一个不存在的订单号去调（老代码会回「没有这笔订单」，现在是根本没有这个接口）。不碰真的订单
        g1, g2 = await admin('POST', '/pay/orders/999999999/refund', {'yuan': '1', 'reason': '自测：接口应该没有了'}), await admin('POST', '/pay/refunds/999999999/query')
        ok(bool(g1.get('error')) and '没有这笔' not in str(g1.get('error')) and bool(g2.get('error')) and '没有这笔' not in str(g2.get('error')), '后台的「退款」「查退款结果」两个接口都没有了（%s）' % str(g1.get('error'))[:60], (g1, g2))
        st1 = await admin('GET', '/pay/stats')
        ok(st1 == st0, '后台「平台收到」的合计没变（旅行款不经过平台，不算进去）', (st0, st1))

        F.mark()
        r = call('/pay/trip/order/%s/deny' % no, mt, {})
        ok(r.get('code') == 0 and r['data']['todo'] == 0 and await F.wait(pay_push(tid, '还没收到')) is not None, '领队点「还没收到」：她实时收到', r.get('msg'))
        dep = item(plan_of(ft, tid), 'trip_deposit')
        ok(dep.get('state') == 'denied' and dep.get('canPay') is True and dep['order']['canAppeal'] is True and [l['act'] for l in dep['order']['log']] == ['claim', 'deny'], '她这边：领队说没收到；能补截图再提交，也能申请平台介入了', dep)
        ok(call('/pay/trip/order/%s/deny' % no, mt, {}).get('code') == 400, '领队再点一次「还没收到」：不行')
        r = call('/pay/trip/order/%s/proof' % no, ft, {'proof': [s2]})
        ok(r.get('code') == 0 and item(r['data'], 'trip_deposit')['order']['proofs'] == 2 and is_img(raw('/api/pay/trip/order/%s/proof/1' % no, mt), shot2), '她补了一张截图：一共 2 张，领队看得到第 2 张', r.get('msg'))
        r = claim({'biz': 'trip_deposit', 'via': 'wx'})
        o = item(r.get('data'), 'trip_deposit').get('order') or {}
        ok(r.get('code') == 0 and o.get('orderNo') == no and o.get('status') == 'claimed' and o.get('proofs') == 2 and len(await trip_orders(fsid)) == 1, '再提交一次：还是同一张单，回到「等领队确认」', r.get('msg'))
        call('/pay/trip/order/%s/deny' % no, mt, {})
        ok(call('/pay/trip/order/%s/appeal' % no, ft, {'note': '付'}).get('code') == 400, '申请平台介入只写 1 个字：不行')
        M.mark()
        r = call('/pay/trip/order/%s/appeal' % no, ft, {'note': '【自测】12 月 10 日晚上 8 点半用微信付了 500'})
        ok(r.get('code') == 0 and item(r['data'], 'trip_deposit').get('state') == 'dispute' and await M.wait(pay_push(tid, '申请了平台介入')) is not None, '领队说没收到以后申请平台介入：马上就行，领队收到通知', r.get('msg'))
        ok('平台' in str(call('/pay/trip/order/%s/confirm' % no, mt, {}).get('msg')) and call('/pay/trip/order/%s/cancel' % no, ft, {}).get('code') == 400 and claim({'biz': 'trip_deposit', 'via': 'wx'}).get('code') == 400,
           '平台处理中：领队不能再点收到、她不能取消、不能再提交')
        lst = await admin('GET', '/pay/orders?status=dispute')
        ok(any(x.get('orderNo') == no for x in (lst.get('list') or [])) and (lst.get('counts') or {}).get('dispute', 0) >= 1, '后台「要平台处理」里有这一笔', lst.get('counts'))
        dt = await admin('GET', '/pay/orders/%s' % oid)
        ok([l['act'] for l in (dt.get('order') or {}).get('log') or []] == ['claim', 'deny', 'proof', 'claim', 'deny', 'appeal'] and dt['order']['log'][-1].get('note', '').startswith('【自测】') and dt.get('refunds') == [] and dt.get('notifies') == [],
           '后台点开：经过一条不少（我付了 → 没收到 → 加截图 → 再提交 → 没收到 → 申请介入），带着她写的话', (dt.get('order') or {}).get('log'))
        ok((await admin('POST', '/pay/orders/%s/judge' % oid, {'result': 'whatever', 'note': '自测'})).get('error') and (await admin('POST', '/pay/orders/%s/judge' % oid, {'result': 'back', 'note': ''})).get('error'), '平台给结论：结论乱填、不写处理意见都不行')
        F.mark(); M.mark()
        r = await admin('POST', '/pay/orders/%s/judge' % oid, {'result': 'back', 'note': '【自测】请双方再核对一下'})
        ok(r.get('status') == 'denied' and await F.wait(pay_push(tid, '平台处理了')) is not None and await M.wait(pay_push(tid, '平台处理了')) is not None, '平台「退回给双方协商」：回到「领队说没收到」，两边都收到通知', r)
        ok(confirmed_of(mt, tid) == 0, '到这里已定人数还是 0')
        claim({'biz': 'trip_deposit', 'via': 'wx'})
        F.mark(); M.mark()
        r = call('/pay/trip/order/%s/confirm' % no, mt, {})
        ok(r.get('code') == 0 and r['data']['todo'] == 0 and r['data']['rows'][0]['items'][0]['state'] == 'paid' and r['data']['paid'] == [{'biz': 'trip_deposit', 'label': '定金', 'count': 1, 'amount': '500.00'}],
           '领队点「收到了」：这一笔已付；已确认收到的合计 = 定金 1 人 500.00', r.get('msg') if r.get('code') else r['data'].get('paid'))
        ok(await F.wait(pay_push(tid, '确认收到了')) is not None and await M.wait(trip_event('trip', tripId=tid)) is not None, '她实时收到「领队确认收到了」；线路的名额变了也推了')
        d = call('/trip/detail/' + tid, ft).get('data') or {}
        ok(confirmed_of(mt, tid) == 1 and d.get('left') == 2, '已定人数自动加了 1（3 个名额还剩 2 位）', (confirmed_of(mt, tid), d.get('left')))
        ok(d.get('payTip') == {'kind': 'pay', 'text': '尾款还没付', 'link': '/trip/%s/pay/trip_balance' % tid} and pay_tip(mt, tid) is None, '线路卡的小字：她轮到「尾款还没付」；领队那边没有等确认的了', (d.get('payTip'), pay_tip(mt, tid)))
        s = notice_sum(ft)
        rows = notices(ft)
        titles = [r.get('title') for r in rows if r.get('kind') == 'pay']
        ok(s.get('unread', 0) >= 1 and (s.get('last') or {}).get('title') == '领队确认收到了' and rows[0].get('link') == '/trip/%s/pay/trip_deposit' % tid and titles[:4] == ['领队确认收到了', '平台给了结论', '领队说还没收到', '领队说还没收到'],
           '留底：她的「提醒」里从新到旧是 领队确认收到了 ← 平台给了结论 ← 领队说还没收到 ×2，点了去那一笔的付款页', (s.get('last'), titles[:5]))
        ok(notice_sum(ft).get('unread') == 0, '她看过以后红点清了')
        ok(call('/pay/trip/order/%s/confirm' % no, mt, {}).get('code') == 400 and call('/pay/trip/order/%s/deny' % no, mt, {}).get('code') == 400 and call('/pay/trip/order/%s/cancel' % no, ft, {}).get('code') == 400 and confirmed_of(mt, tid) == 1,
           '确认以后：领队不能再点收到 / 没收到，她不能取消；人数没有多加')
        ao = next(x for x in await trip_orders(fsid) if x['orderNo'] == no)
        ok(ao.get('status') == 'paid' and str(ao.get('confirmedBy', '')).startswith('leader:') and ao.get('paidAt'), '后台里这一笔：领队已确认，记着是领队点的', {k: ao.get(k) for k in ('status', 'confirmedBy')})

        print('【4 尾款、取消、平台认定没付、有人付过以后不能改收法、付了就不退】')
        p = plan_of(ft, tid)
        ok(item(p, 'trip_deposit').get('state') == 'paid' and item(p, 'trip_deposit').get('canPay') is False and item(p, 'trip_balance').get('state') == 'none' and item(p, 'trip_balance').get('canPay') is True, '定金确认以后：尾款能付了', p.get('items'))
        r = claim({'biz': 'trip_balance', 'via': 'wx'})
        bno = (item(r.get('data'), 'trip_balance').get('order') or {}).get('orderNo', '')
        ok(r.get('code') == 0 and bno and bno != no and item(r['data'], 'trip_balance')['order']['proofs'] == 0, '付尾款（不带截图也行）：等领队确认', r.get('msg'))
        M.mark()
        r = call('/pay/trip/order/%s/cancel' % bno, ft, {})
        ok(r.get('code') == 0 and item(r['data'], 'trip_balance').get('state') == 'none' and item(r['data'], 'trip_balance').get('order') is None and await M.wait(pay_push(tid, '取消了')) is not None, '她自己取消这一笔（点错了）：回到「还没付」，领队收到通知', r.get('msg'))
        closed = next((x for x in await trip_orders(fsid) if x['orderNo'] == bno), {})
        ok(closed.get('status') == 'closed' and closed.get('closeReason') == 'user', '后台里那一笔：已关闭（付款人自己取消的）', closed.get('status'))
        # 重新付尾款 → 领队说没收到 → 申请介入 → 平台认定没付、关闭 → 她可以再付
        r = claim({'biz': 'trip_balance', 'via': 'wx'})
        bno2 = (item(r.get('data'), 'trip_balance').get('order') or {}).get('orderNo', '')
        call('/pay/trip/order/%s/deny' % bno2, mt, {})
        call('/pay/trip/order/%s/appeal' % bno2, ft, {'note': '【自测】我付了尾款，领队说没收到'})
        id2 = next((x['id'] for x in await trip_orders(fsid) if x['orderNo'] == bno2), '')
        r = await admin('POST', '/pay/orders/%s/judge' % id2, {'result': 'closed', 'note': '【自测】没有付款记录，认定没付'})
        bal = item(plan_of(ft, tid), 'trip_balance')
        ao = next((x for x in await trip_orders(fsid) if x['orderNo'] == bno2), {})
        ok(bno2 not in ('', bno) and r.get('status') == 'closed' and ao.get('closeReason') == 'admin' and bal.get('state') == 'none' and bal.get('canPay') is True and confirmed_of(mt, tid) == 1,
           '尾款再付 → 没收到 → 申请介入 → 平台「认定没付，关闭」：这一笔关了，她可以重新付；人数还是 1', (r, bal.get('state')))
        ok((await admin('POST', '/pay/orders/%s/judge' % id2, {'result': 'paid', 'note': '【自测】再来一次'})).get('error'), '已经给过结论的不能再给')
        r = claim({'biz': 'trip_balance', 'via': 'wx'})
        bno3 = (item(r.get('data'), 'trip_balance').get('order') or {}).get('orderNo', '')
        r = call('/pay/trip/order/%s/confirm' % bno3, mt, {})
        ok(bno3 not in ('', bno, bno2) and r.get('code') == 0 and confirmed_of(mt, tid) == 1 and sorted(x['biz'] for x in r['data']['paid']) == ['trip_balance', 'trip_deposit'], '第三次付尾款、领队确认：尾款不动人数（还是 1）', r.get('msg'))
        ok(pay_tip(ft, tid) is None, '两笔都付清了：线路卡上没有那行小字了', pay_tip(ft, tid))
        r = call('/trip/mine/%s/update' % tid, mt, {**fields, 'payMode': 'full', 'balance': 3980})
        ok(r.get('code') == 400 and '付过钱' in str(r.get('msg')), '已经有人付过钱：领队想把收法改成「一次付全款」，被拒', r)
        r = call('/trip/mine/%s/update' % tid, mt, {**fields, 'feeNote': '含车辆、油费、住宿；不含餐费、门票'})
        row = next((t for t in ((await admin('GET', '/trips')).get('list') or []) if str(t['id']) == tid), {})
        ok(r.get('code') == 0 and (row.get('pending') or {}).get('payMode') == 'split' and (row.get('pending') or {}).get('deposit') == 500, '老版本的页面改内容（不带「怎么收钱」）：收法保持原来的，没有被悄悄改成「不在这里收」', row.get('pending'))
        r = await admin('POST', '/trips/%s/review' % tid, {'pass': True})
        ok(r.get('pass') is True and r.get('payKept') is False and (call('/trip/detail/' + tid, ft).get('data') or {}).get('pay', {}).get('text') == '定金 ¥500 + 尾款 ¥3,480', '后台通过这次修改：收法没变', r)
        # 付了就不退（2026-12-09 23:59 定）：领队「我已经退给他了」那个接口没有了，已付的这一笔谁也动不了
        r1, r2 = call('/pay/trip/order/%s/refunded' % no, mt, {}), call('/pay/trip/order/%s/refunded' % no, ft, {})
        ao = next(x for x in await trip_orders(fsid) if x['orderNo'] == no)
        ok(r1.get('code') == 404 and r2.get('code') == 404 and ao.get('status') == 'paid' and ao.get('refundedYuan') == '0.00' and confirmed_of(mt, tid) == 1,
           '「标已退」的接口没有了（404）：定金那一笔还是已付、已退 0.00，已定人数还是 1', (r1, r2, ao.get('status')))
        ok('已经付过了' in str(claim({'biz': 'trip_deposit', 'via': 'wx'}).get('msg')) and len([x for x in await trip_orders(fsid) if x.get('status') != 'closed']) == 2, '已经付过的定金再点「我付了」：已经付过了，没有多出单')

        print('【5 另一条「一次付全款」的线路：平台认定已付；平台作废收款码】')
        r = call('/trip/create', mt, {**fields, 'title': MARK + ' 全款线路 ' + stamp, 'payMode': 'full', 'balance': 3980})
        tid2 = str((r.get('data') or {}).get('id', ''))
        r = await admin('POST', '/trips/%s/review' % tid2, {'pass': True})
        ok(tid2 not in ('', tid) and r.get('pass') is True and call('/trip/detail/%s/order' % tid2, ft, {}).get('code') == 0, '又发了一条一次付全款 ¥3,980 的线路，上架，女约了单')
        ok(pay_tip(ft, tid2) == {'kind': 'pay', 'text': '全款还没付', 'link': '/trip/%s/pay/trip_full' % tid2} and confirmed_of(mt, tid2) == 0, '线路卡的小字：「全款还没付」；已定人数 0', pay_tip(ft, tid2))
        r = call('/pay/trip/%s/claim' % tid2, ft, {'biz': 'trip_full', 'via': 'wx'})
        n3 = (item(r.get('data'), 'trip_full').get('order') or {}).get('orderNo', '')
        call('/pay/trip/order/%s/deny' % n3, mt, {})
        call('/pay/trip/order/%s/appeal' % n3, ft, {'note': '【自测】我付了全款，领队说没收到'})
        id3 = next((x['id'] for x in await trip_orders(fsid) if x['orderNo'] == n3), '')
        ok(n3 != '' and item(plan_of(ft, tid2), 'trip_full').get('state') == 'dispute', '付全款 → 领队说没收到 → 申请介入')
        F.mark()
        r = await admin('POST', '/pay/orders/%s/judge' % id3, {'result': 'paid', 'note': '【自测】核对了转账记录，认定已付'})
        ao = next(x for x in await trip_orders(fsid) if x['orderNo'] == n3)
        ok(r.get('status') == 'paid' and str(ao.get('confirmedBy', '')).startswith('admin:') and confirmed_of(mt, tid2) == 1 and confirmed_of(mt, tid) == 1 and await F.wait(pay_push(tid2, '认定这一笔已付')) is not None,
           '平台「认定已付」：这一笔算付成，记着是平台认定的，这条线路的已定人数加 1（另一条不动），她收到通知', (r, ao.get('confirmedBy')))
        ok((await admin('POST', '/pay/orders/%s/judge' % id3, {'result': 'closed', 'note': '【自测】再来一次'})).get('error') and call('/pay/trip/order/%s/deny' % n3, mt, {}).get('code') == 400, '已经给过结论的不能再给；领队也不能再说没收到')
        ok((await admin('POST', '/pay/payees/%s/void' % mid, {'kind': 'wx', 'reason': ''})).get('error'), '平台作废收款码不写原因：不行')
        M.mark()
        r = await admin('POST', '/pay/payees/%s/void' % mid, {'kind': 'wx', 'reason': '自测：被举报不是本人的码'})
        w = (call('/payee', mt).get('data') or {}).get('wx') or {}
        ok(r.get('ok') is True and w.get('state') == 'rejected' and '自测：被举报' in w.get('reject', '') and await M.wait(trip_event('payee')) is not None, '平台作废他的微信收款码：他看到「没通过」和原因，实时收到', w)
        dep = item(plan_of(ft, tid), 'trip_deposit')
        ok(raw('/api/payee/img/%s/wx' % mid, ft)[0] == 404 and dep.get('canPay') is False and '没有可用的收款码' in dep.get('why', '') and claim({'biz': 'trip_deposit', 'via': 'wx'}).get('code') == 400, '作废以后：她取不到那张码，也付不了（领队现在没有可用的收款码）', dep)
        ok(call('/trip/create', mt, {**fields, **split, 'title': MARK + ' 没有码了 ' + stamp}).get('reason') == 'need_payee', '他再发要收钱的线路：又被拒了')
        st2 = await admin('GET', '/pay/stats')
        ok(st2 == st0, '从头到尾后台「平台收到」的合计都没变', (st0, st2))
        w0 = (call('/ai-wallet', ft).get('data') or {}).get('balance')
        print('    女测试号现在有 %s 牵豆（这一套不碰牵豆）' % w0)
    finally:
        print('【收尾：全部还原】')
        await cleanup(ft, mt, mid, msid, fsid, mname)
        if others is not None:
            now = [(t['id'], t.get('title'), t.get('status'), t.get('confirmed'), t.get('quota'), t.get('payMode')) for t in ((await admin('GET', '/trips?cat=all&size=100')).get('list') or [])]
            ok(now == others, '别的线路（包括给用户留着测试的那条）一条没动：状态、已定人数、名额、收法都和开始前一样', (others, now))
            ok((await admin('GET', '/trip/config')).get('defaultLeader') == cfg0, '默认领队没动')
            ok((call('/user/me', mt).get('data') or {}).get('isLeader') == leader0, '男测试号的领队身份和开始前一样（%s）' % ('是领队' if leader0 else '不是领队'))
            # 私有存储里没人用的旧图：现在清一次（只清传上来超过半小时的——这一遍刚传的还留着，等服务器自己每 6 小时那一轮）
            r = await admin('POST', '/pay/private/sweep', {'minutes': 30})
            ok(not r.get('error') and r.get('inUse') == 0 and r.get('kept') == r.get('total', 0) - r.get('removed', 0), '清一次私有存储里没人用的旧图：一共 %s 个，还在用 %s 个，删掉 %s 个，留下 %s 个（不到半小时的）' % (r.get('total'), r.get('inUse'), r.get('removed'), r.get('kept')), r)
            ok(call('/admin/pay/private/sweep', mt, {}).get('code') == 401, '拿普通用户的身份点清理：401')
        await F.close(); await M.close()
        T.ADMIN.close()
    print('有 %d 条不对' % T.fails if T.fails else '全部通过')
    sys.exit(1 if T.fails else 0)


def KEY_REQ(key, d):
    m = KEY_RE.match(key or '')
    return m if m and m.group(1) == d else None


if __name__ == '__main__':
    asyncio.run(main())
