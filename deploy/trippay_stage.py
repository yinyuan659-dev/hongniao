# -*- coding: utf-8 -*-
"""
给用户自己上手试「领队用收款码收旅行款」备一套测试数据（2026-12-09 他让配的）。先设好 $env:HN_PW 和 $env:PYTHONIOENCODING='utf-8'。

  python deploy/trippay_stage.py up      备好：男测试号（711405，本来就是领队 + 默认领队）配上微信、支付宝两张**假的**收款码并审核通过，
                                         再发一条小金额的线路（定金 1 元 + 尾款 2 元）并上架。跑两遍不会多出东西。
  python deploy/trippay_stage.py down    收走：删掉那条线路（连同它的群、约单记录、旅行款订单），撤掉两张假码。
  python deploy/trippay_stage.py look    只看现在有没有备着。

**假的收款码**：一张白底图，上面写着「测试用收款码 · 不是真的 · 不要付钱」，没有二维码，扫不出东西、付不了钱。
只是为了让付款页有东西显示、流程走得下去。要用真的，他自己在那个号上「我的 → 收款方式」里换。

备好以后怎么试：用任何一个号（做过真人认证的）在大厅「旅行」里找到「【自测】体验·…」这条线路 → 约单进群 → 线路详情底下「付定金 ¥1」
→ 看到那张假码 → 点「我付了」。领队那一头（确认收到 / 说没收到）要用男测试号操作；或者等满 24 小时 / 领队说没收到以后申请平台介入，
在后台「支付 → 订单 → 要平台处理」里给结论。

注意：
  - 线路标题用「【自测】体验·」开头。trippay_live_test.py 只删「【自测】收款」开头的线路，不会删它；**但它收尾会把男测试号的收款码撤掉**，
    所以跑完那个实测以后要重新跑一遍这里的 up。这条线路上有别人的订单时，那个实测里「领队只有 1 笔等确认」那一条会不过。
  - 不动线路 16、不动男测试号的领队身份和默认领队。男测试号不是领队时这个脚本直接停（不替他设）。
"""
import asyncio, io, os, sys
from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import trippay_live_test as L  # noqa: E402  （它会把输出换成一行一行写、把调接口换成耐得住慢的；它的 main 不会跑）

T = L.T
ok, call, admin = T.ok, T.call, T.admin
STAGE = '【自测】体验·'
TITLE = STAGE + '川西小环线 3 天'
NAME = '测试·小周（假码）'
STAGE_ARG = sys.argv[1] if len(sys.argv) > 1 else ''


def fake_code(kind_name, color):
    """一张 720×720 的白底图：粗边框 + 几行字，说明这是测试用的、不是真的收款码。没有二维码"""
    img = Image.new('RGB', (720, 720), 'white')
    d = ImageDraw.Draw(img)
    d.rectangle([20, 20, 699, 699], outline=color, width=14)
    font = None
    for f in ('msyhbd.ttc', 'msyh.ttc', 'simhei.ttf', 'simsun.ttc'):
        try:
            font = lambda size, f=f: ImageFont.truetype(os.path.join(os.environ.get('WINDIR', r'C:\Windows'), 'Fonts', f), size)  # noqa: E731
            font(20)
            break
        except Exception:
            font = None
    if font is None:
        raise SystemExit('这台电脑上没找到中文字体，画不了那张图')
    lines = [('测试用收款码', 76, color), (kind_name, 60, color), ('不是真的', 64, '#d92d20'), ('不要付钱', 64, '#d92d20'), ('一线牵 · 自测', 34, '#8c7d83')]
    y = 110
    for text, size, fill in lines:
        ft = font(size)
        w = d.textlength(text, font=ft)
        d.text(((720 - w) / 2, y), text, font=ft, fill=fill)
        y += size + 44
    b = io.BytesIO()
    img.save(b, 'PNG')
    return b.getvalue()


async def my_trips():
    lst = await admin('GET', '/trips?cat=all&size=100')
    return lst.get('list') or []


async def look(mt):
    p = call('/payee', mt).get('data') or {}
    rows = [t for t in await my_trips() if str(t.get('title', '')).startswith(STAGE)]
    print('男测试号的收款方式：显示名「%s」，微信 %s，支付宝 %s' % (p.get('name'), (p.get('wx') or {}).get('state'), (p.get('ali') or {}).get('state')))
    for t in rows:
        print('体验线路：%s %s  状态 %s  收法 %s 定金 %s 尾款 %s  已定 %s / %s' % (t['id'], t.get('title'), t.get('status'), t.get('payMode'), t.get('deposit'), t.get('balance'), t.get('confirmed'), t.get('quota')))
    if not rows:
        print('没有体验线路')
    return p, rows


async def up(mt, mid):
    me = call('/user/me', mt).get('data') or {}
    if not me.get('isLeader'):
        raise SystemExit('男测试号现在不是领队。这个脚本不替他设（设了以后取消会连带下架他的线路），先问用户')
    p = call('/payee', mt).get('data') or {}
    ok(p.get('canSet') is True, '男测试号做过真人认证，能设收款方式', p)
    for kind, kind_name, color in (('wx', '微信', '#07a35a'), ('ali', '支付宝', '#1677ff')):
        if (p.get(kind) or {}).get('state') == 'ok':
            print('  · %s收款码已经是「可以用」，不动' % kind_name)
            continue
        key = (L.upload(mt, 'payee', fake_code(kind_name, color)).get('data') or {}).get('key', '')
        r = call('/payee/code/%s' % kind, mt, {'key': key})
        ok(r.get('code') == 0 and (r['data'][kind] or {}).get('hasPending') is True, '%s：传了一张写明「测试用、不是真的」的图，等审核' % kind_name, r)
        r = await admin('POST', '/pay/payees/%s/review' % mid, {'kind': kind, 'pass': True})
        ok(r.get('pass') is True, '%s：后台审核通过' % kind_name, r)
    r = call('/payee/name', mt, {'name': NAME})
    ok(r.get('code') == 0, '显示名改成「%s」' % NAME, r)
    L.notices(mt)   # 审核通过的那两条提醒算看过，免得那个号的消息页挂着红点

    rows = [t for t in await my_trips() if str(t.get('title', '')).startswith(STAGE) and t.get('status') in (0, 1)]
    if rows:
        tid = str(rows[0]['id'])
        print('  · 体验线路已经有了（%s），不再发' % tid)
    else:
        # 视频、封面用他现有线路上的那一套（真的文件，大厅里放得出来）；没有就用占位的地址
        mine = (call('/trip/mine', mt).get('data') or {}).get('trips') or []
        src = next((t for t in mine if t.get('videoUrl')), {})
        fields = {'title': TITLE, 'videoUrl': src.get('videoUrl') or L.VIDEO, 'coverUrl': src.get('coverUrl') or L.COVER, 'startDate': L.day(14), 'days': 3, 'gatherPlace': '成都',
                  'price': 3, 'quota': 6, 'itinerary': '第 1 天 成都 → 都江堰\n第 2 天 都江堰 → 青城山\n第 3 天 回成都\n（自测用的线路，不是真的要出发）',
                  'feeNote': '自测用：定金 1 元 + 尾款 2 元，用来试付款的流程。收款码是假的，不要真的付钱。', 'payMode': 'split', 'deposit': 1, 'balance': 2}
        r = call('/trip/create', mt, fields)
        if not ok(r.get('code') == 0, '发了一条体验线路：定金 1 元 + 尾款 2 元', r):
            return
        tid = str(r['data']['id'])
    row = next((t for t in await my_trips() if str(t['id']) == tid), {})
    if row.get('status') == 0:
        r = await admin('POST', '/trips/%s/review' % tid, {'pass': True})
        ok(r.get('pass') is True, '后台审核通过，上架', r)
    d = call('/trip/detail/' + tid, mt).get('data') or {}
    ok(d.get('status') == 1 and d.get('pay') == {'mode': 'split', 'deposit': 1, 'balance': 2, 'text': '定金 ¥1 + 尾款 ¥2'}, '线路 %s「%s」在架，收法：定金 ¥1 + 尾款 ¥2' % (tid, d.get('title')), d.get('pay'))
    p = call('/payee', mt).get('data') or {}
    ok((p.get('wx') or {}).get('state') == 'ok' and (p.get('ali') or {}).get('state') == 'ok' and p.get('name') == NAME, '男测试号：微信、支付宝两张（假的）收款码都是「可以用」', p)


async def down(mt):
    for t in await my_trips():
        if str(t.get('title', '')).startswith(STAGE):
            r = await admin('POST', '/trips/%s/delete-test' % t['id'])
            ok(not r.get('error'), '删掉体验线路 %s %s（连同它的群、约单记录、旅行款订单）' % (t['id'], t['title']), r)
    p = call('/payee', mt).get('data') or {}
    for k in ('wx', 'ali'):
        if (p.get(k) or {}).get('state') != 'none':
            call('/payee/code/%s/remove' % k, mt, {})
    p = call('/payee', mt).get('data') or {}
    ok((p.get('wx') or {}).get('state') == 'none' and (p.get('ali') or {}).get('state') == 'none', '男测试号的两张收款码都撤掉了', p)


async def main():
    if STAGE_ARG not in ('up', 'down', 'look'):
        raise SystemExit(__doc__)
    T.ADMIN = T.AdminSession()
    try:
        mt, mid, msid, mname = T.enter(os.path.join(HERE, 'dev_m.json'))
        print('男测试号 %s' % msid)
        if STAGE_ARG == 'up':
            await up(mt, mid)
        elif STAGE_ARG == 'down':
            await down(mt)
        await look(mt)
    finally:
        T.ADMIN.close()
    print('有 %d 条不对' % T.fails if T.fails else '全部通过')
    sys.exit(1 if T.fails else 0)


if __name__ == '__main__':
    asyncio.run(main())
