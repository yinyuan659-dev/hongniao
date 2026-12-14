# -*- coding: utf-8 -*-
"""
Reward freeze / withdrawal + thank-you by in-app purchase (2026-12-14): look at (and, when asked, change) the back-office side
on the live server. Runs on this computer; the admin API is called on the server through SSH (AdminSession in group_live_test.py):
the admin password and the login token never leave the server and are never printed. Set HN_PW first (see remote.py).

  python3 deploy/withdraw_admin.py look                     read-only: settings, switches, the three lists (counts and rows)
  python3 deploy/withdraw_admin.py call GET  /marry/withdraws?status=open
  python3 deploy/withdraw_admin.py call PUT  /marry/config '{"on": true}'        ← changes live settings: only on the owner's say-so
  python3 deploy/withdraw_admin.py call PUT  /pay/iap '{"on": true}'

Paths are what comes after /api/admin.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from group_live_test import AdminSession  # noqa: E402


def show(label, value):
    print('%s: %s' % (label, json.dumps(value, ensure_ascii=False)))


def brief(u):
    return '%s（%s）' % (u.get('nickname'), u.get('shortId') or u.get('id')) if isinstance(u, dict) else '?'


def look(a):
    cfg = a.call('GET', '/marry/config')
    show('结婚与谢媒的设置', cfg)
    iap = a.call('GET', '/pay/iap')
    show('iPhone 内购', {k: iap.get(k) for k in ('on', 'sandboxAll')} if not iap.get('error') else iap)
    if not iap.get('error'):
        show('  沙盒名单', [brief(u) for u in iap.get('sandboxUsers', [])])
        show('  牵豆商品', [p['id'] for p in iap.get('products', [])])
        show('  谢媒商品', ['%s = %s 元' % (p['id'], p['yuan']) for p in iap.get('thanksProducts', [])])
    m = a.call('GET', '/marry/list?size=20')
    show('结婚记录 各状态几条', m.get('counts', m))
    for r in m.get('list', []):
        print('  #%s %s  %s × %s  发起 %s  确认 %s' % (r['id'], r['status'], brief(r['a']), brief(r['b']), r['claimedAt'], r['confirmedAt']))
    rw = a.call('GET', '/marry/rewards?size=20')
    show('推荐奖励 各状态几条', rw.get('counts', rw))
    show('推荐奖励 各状态合计', rw.get('sums'))
    for r in rw.get('list', []):
        print('  #%s %s%s  奖励 %s（付 %s，通道扣 %s，%s%%）  推荐人 %s  谢媒的人 %s  冻结到 %s  提现 %s  %s  订单 %s' % (
            r['id'], r['status'], '（冻结中）' if r.get('frozen') else '', r['reward'], r['paid'], r['fee'], r['rate'], brief(r['referrer']), brief(r['payer']),
            r.get('availableAt'), r.get('withdrawId'), r.get('holdReason') or '', (r.get('order') or {}).get('orderNo')))
    w = a.call('GET', '/marry/withdraws?size=20')
    show('提现申请 各状态几条', w.get('counts', w))
    show('提现申请 各状态合计', w.get('sums'))
    for r in w.get('list', []):
        print('  #%s %s  %s 元（%s 笔）  %s  收款码 %s  打款 %s %s  结清 %s %s  %s %s' % (
            r['id'], r['status'], r['amount'], r['count'], brief(r['user']), r['payee'], r.get('sentAt'), r.get('sentNote') or '', r.get('doneAt'), r.get('doneBy') or '',
            r.get('disputeNote') or '', r.get('rejectReason') or ''))
    log = a.call('GET', '/pay/iap/log?size=8')
    print('最近交上来的内购凭证 / 苹果通知（新的在前）：')
    for r in log if isinstance(log, list) else []:
        print('  #%s %s  %s  验过=%s  %s  %s  %s  %s' % (r['id'], r['createdAt'], r.get('environment') or '-', r['verified'], r['result'], r.get('productId') or '-', r.get('orderNo') or '-', r.get('note') or ''))


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in ('look', 'call'):
        raise SystemExit(__doc__)
    a = AdminSession()
    try:
        if sys.argv[1] == 'look':
            look(a)
        else:
            method, path = sys.argv[2].upper(), sys.argv[3]
            body = json.loads(sys.argv[4]) if len(sys.argv) > 4 else None
            print(json.dumps(a.call(method, path, body), ensure_ascii=False, indent=1))
    finally:
        a.close()


if __name__ == '__main__':
    main()
