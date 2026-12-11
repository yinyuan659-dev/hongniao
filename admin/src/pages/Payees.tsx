import { useState } from 'react';
import { Brief, get, post } from '../api';
import { PageProps } from '../App';
import { Page, PrivImg, Status, Tabs, Tag, Who, askText, confirmBox, fail, fmt, toast, useLoad } from '../ui';

/**
 * 支付 → 收款码审核（支付第 2 步，后端 houduan/src/pay/payee.service.ts）。
 * 每个人自己的微信 / 支付宝收款码：别人付给他的钱直接进他自己的账户，平台不经手。现在是领队用来收旅行款。
 * 先审后用：新传的码在这里看过、通过了，才会给要付钱的人看；换码期间原来那张照常用。
 * 审的时候看：是不是一张清楚的收款码（不是付款码、不是加好友 / 进群 / 网址的二维码）。平台不存真实姓名，核对不了是不是本人的码。
 */
interface Code { state: 'none' | 'ok' | 'review' | 'rejected'; hasCode: boolean; hasPending: boolean; reject: string }
interface Row { userId: string; user: (Brief & { isLeader?: boolean }) | null; name: string; wx: Code; ali: Code; pendingAt: string | null; updatedAt: string }
const KIND: Record<'wx' | 'ali', string> = { wx: '微信', ali: '支付宝' };

export function PayeesPage({ onChanged }: PageProps) {
  const [cat, setCat] = useState('review');
  const list = useLoad(() => get<{ review: number; list: Row[] }>('/pay/payees', { cat }), [cat]);
  const rows = list.data?.list ?? [];
  const done = () => { list.reload(); onChanged(); };

  const review = async (r: Row, kind: 'wx' | 'ali', pass: boolean) => {
    let reason = '';
    if (pass) {
      if (!(await confirmBox(`通过 ${r.user?.nickname ?? ''} 的${KIND[kind]}收款码？`, '通过以后，约了他线路的人付钱时看到的就是这一张。'))) return;
    } else {
      const v = await askText('不通过的原因', { placeholder: '本人看得到', quick: ['不是收款码', '图不清楚，扫不出来', '这是付款码，要传收款码', '二维码上有别的联系方式'], danger: true, ok: '不通过' });
      if (v === null) return;
      if (!v) return toast('不通过要写原因', true);
      reason = v;
    }
    try { await post(`/pay/payees/${r.userId}/review`, { kind, pass, reason }); toast(pass ? '已通过' : '已退回'); done(); } catch (e) { fail(e); }
  };
  const voidCode = async (r: Row, kind: 'wx' | 'ali') => {
    const v = await askText(`作废 ${r.user?.nickname ?? ''} 正在用的${KIND[kind]}收款码`, { body: '作废以后没人能再扫这张码付钱给他；他要重新传、重新审。', placeholder: '原因（本人看得到）', quick: ['被举报不是本人的码', '发现是别的二维码'], danger: true, ok: '作废' });
    if (v === null) return;
    if (!v) return toast('作废要写原因', true);
    try { await post(`/pay/payees/${r.userId}/void`, { kind, reason: v }); toast('已作废'); done(); } catch (e) { fail(e); }
  };

  const cell = (r: Row, kind: 'wx' | 'ali') => {
    const c = r[kind];
    if (c.state === 'none') return <span className="muted">没传</span>;
    return (
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        {c.hasPending && (
          <div>
            <Tag color="orange">等审核</Tag>
            <div style={{ marginTop: 6 }}><PrivImg path={`/pay/payees/${r.userId}/img/${kind}?v=pending`} size={150} /></div>
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <button className="btn sm" onClick={() => review(r, kind, true)}>通过</button>
              <button className="btn ghost sm danger" onClick={() => review(r, kind, false)}>不通过</button>
            </div>
          </div>
        )}
        {c.hasCode && (
          <div>
            <Tag color="green">{c.hasPending ? '现在在用的（旧的）' : '在用'}</Tag>
            <div style={{ marginTop: 6 }}><PrivImg path={`/pay/payees/${r.userId}/img/${kind}`} size={c.hasPending ? 110 : 150} /></div>
            <div style={{ marginTop: 8 }}><button className="btn ghost sm danger" onClick={() => voidCode(r, kind)}>作废</button></div>
          </div>
        )}
        {!c.hasPending && !c.hasCode && <span><Tag color="red">没通过 / 已作废</Tag><br /><small>{c.reject}</small></span>}
      </div>
    );
  };

  return (
    <Page title="收款码审核" desc="每个人自己的微信 / 支付宝收款码（现在是领队用来收旅行款）。钱直接进他自己的账户，平台不经手。新传的码通过了才给付钱的人看；点图片看大图。">
      <div className="card">
        <div className="bar">
          <Tabs items={[['review', '等审核'], ['all', '所有设过的']]} value={cat} counts={{ review: list.data?.review ?? 0 }} onChange={setCat} />
          <span className="grow" />
          <small>审的时候看：是不是一张清楚的<b>收款码</b>（不是付款码，不是加好友、进群、网址的二维码）。</small>
        </div>
        <table>
          <thead><tr><th>谁</th><th>显示名</th><th>微信收款码</th><th>支付宝收款码</th><th>提交时间</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.userId}>
                <td><Who u={r.user} sub={r.user?.isLeader ? '领队' : '不是领队'} /></td>
                <td>{r.name || <span className="muted">没填</span>}</td>
                <td>{cell(r, 'wx')}</td>
                <td>{cell(r, 'ali')}</td>
                <td className="num">{fmt(r.pendingAt ?? r.updatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <Status loading={list.loading} error={list.error} empty={rows.length === 0} onRetry={list.reload} />
      </div>
    </Page>
  );
}
