import { useState } from 'react';
import { Brief, get, post } from '../api';
import { PageProps, go } from '../App';
import { Page, Status, Tabs, Tag, Who, askText, confirmBox, fail, fmt, toast, useLoad } from '../ui';

/**
 * 支付 → 订单（2026-12-09，第 1 步：充值牵豆，只接了支付宝的电脑网站支付、手机网站支付；后端在 houduan/src/pay/）。
 * 能看每一笔订单、它的退款单、支付宝发来的每一条通知；能「向支付宝查单」（通知没到时兜底）、退款、查退款结果。
 * 退款只能在这里发起：退多少钱、扣回多少牵豆，这个人的牵豆不够扣（已经花掉了）就不让退。支付宝收的 1% 手续费不退给我们。
 */
interface Order {
  id: string; orderNo: string; userId: string; biz: string; payee: string; confirmMode: string; channel: string; status: string;
  amountYuan: string; refundedYuan: string; refundableYuan: string; beans: string; tradeNo: string; buyerId: string;
  paidAt: string | null; confirmedBy: string; confirmedAt: string | null; expireAt: string; closeReason: string; closedAt: string | null;
  title: string; ip: string; client: string; ua: string; createdAt: string; user: Brief | null;
}
interface Refund { id: string; refundNo: string; amountYuan: string; beans: string; reason: string; status: string; note: string; adminId: number; doneAt: string | null; createdAt: string }
interface Notify { id: string; tradeStatus: string; verified: boolean; result: string; note: string; body: string; ip: string; createdAt: string }
interface Detail { order: Order; userBeans: string; refunds: Refund[]; notifies: Notify[]; note?: string; refund?: { status: string; note: string } }
interface Stat { paid: string; paidCount: number; refund: string; refundCount: number }

const CATS: [string, string][] = [['', '全部'], ['paid', '已付款'], ['pending', '待付款'], ['closed', '已关闭'], ['refund', '有退款']];
const BIZ: Record<string, string> = { topup: '充值牵豆', trip_deposit: '旅行定金', trip_balance: '旅行尾款', trip_full: '旅行全款', thanks: '谢媒' };
const CHANNEL: Record<string, string> = { alipay_pc: '支付宝 · 电脑', alipay_wap: '支付宝 · 手机' };
const CLIENT: Record<string, string> = { web: '网页', android: '安卓 App 跳浏览器' };
const BY: Record<string, string> = { notify: '支付宝的通知', query: '服务器查单' };
const NRESULT: Record<string, [string, 'green' | 'gray' | 'red' | 'orange']> = {
  credited: ['入了账', 'green'], dup: ['早就入过了', 'gray'], ignored: ['不用处理', 'gray'], rejected: ['没接受', 'red'], error: ['处理出错', 'orange'],
};

function statusTag(s: string) {
  if (s === 'paid') return <Tag color="green">已付款</Tag>;
  if (s === 'pending') return <Tag color="blue">待付款</Tag>;
  if (s === 'closed') return <Tag>已关闭</Tag>;
  if (s === 'part_refund') return <Tag color="orange">部分退款</Tag>;
  if (s === 'refunded') return <Tag color="purple">已退款</Tag>;
  return <Tag>{s}</Tag>;
}
const refundTag = (s: string) => (s === 'success' ? <Tag color="green">退成了</Tag> : s === 'failed' ? <Tag color="red">没退成</Tag> : <Tag color="orange">处理中</Tag>);

export function OrdersPage({ query, onChanged }: PageProps) {
  const [f, setF] = useState({ status: query.status || '', who: query.who || '', no: query.no || '' });
  const [typing, setTyping] = useState({ who: f.who, no: f.no });
  const [rows, setRows] = useState<Order[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [open, setOpen] = useState<string | null>(null);
  const stats = useLoad(() => get<{ today: Stat; month: Stat }>('/pay/stats'), []);
  const first = useLoad(async () => {
    const r = await get<{ list: Order[]; nextBeforeId: string | null; counts: Record<string, number> }>('/pay/orders', { ...f, size: 30 });
    setRows(r.list);
    setNext(r.nextBeforeId);
    setCounts(r.counts);
    return r;
  }, [f.status, f.who, f.no]);
  const older = async () => {
    try {
      const r = await get<{ list: Order[]; nextBeforeId: string | null }>('/pay/orders', { ...f, size: 30, beforeId: next });
      setRows((p) => [...p, ...r.list]);
      setNext(r.nextBeforeId);
    } catch (e) { fail(e); }
  };
  const apply = () => setF({ ...f, who: typing.who.trim(), no: typing.no.trim() });
  const onKey = (e: { key: string }) => { if (e.key === 'Enter') apply(); };
  const n = (k: string) => counts[k] ?? 0;
  const tabCounts = { '': n('pending') + n('paid') + n('closed') + n('part_refund') + n('refunded'), paid: n('paid'), pending: n('pending'), closed: n('closed'), refund: n('part_refund') + n('refunded') };
  const changed = () => { first.reload(); stats.reload(); onChanged(); };
  const box = (label: string, s: Stat | undefined) => (
    <div className="card" style={{ marginTop: 0 }}>
      <div className="card-bd">
        <small>{label}</small>
        <div style={{ fontSize: 22, fontWeight: 700, marginTop: 4 }}>¥{s?.paid ?? '…'}<small style={{ fontWeight: 400, marginLeft: 8 }}>{s ? `${s.paidCount} 笔` : ''}</small></div>
        <div className="muted" style={{ marginTop: 4, fontSize: 13 }}>退款 ¥{s?.refund ?? '…'}{s ? `（${s.refundCount} 笔）` : ''}</div>
      </div>
    </div>
  );

  return (
    <Page title="订单" desc="用户付的每一笔钱。现在只有「充值牵豆」（支付宝）。到没到账只认支付宝发给服务器的通知；通知没到的，服务器会自己去查。">
      <div className="grid2" style={{ marginBottom: 16 }}>
        {box('今天收到（按付款时间，北京时间）', stats.data?.today)}
        {box('这个月收到', stats.data?.month)}
      </div>
      {n('refundProcessing') > 0 && (
        <div className="card" style={{ marginBottom: 16, borderColor: '#fcd34d', background: '#fffbeb' }}>
          <div className="card-bd">有 <b>{n('refundProcessing')}</b> 笔退款还在「处理中」（牵豆已经扣了，支付宝那边还没有明确结果）。服务器每分钟会自己去问一次；也可以点开那笔订单点「查结果」。</div>
        </div>
      )}
      <div className="card">
        <div className="bar">
          <Tabs items={CATS} value={f.status} counts={tabCounts} onChange={(s) => setF({ ...f, status: s })} />
          <span className="grow" />
          <input className="inp" style={{ width: 140 }} placeholder="账号：6 位 ID" value={typing.who} onChange={(e) => setTyping({ ...typing, who: e.target.value })} onKeyDown={onKey} />
          <input className="inp" style={{ width: 250 }} placeholder="订单号 / 支付宝交易号" value={typing.no} onChange={(e) => setTyping({ ...typing, no: e.target.value })} onKeyDown={onKey} />
          <button className="btn" onClick={apply}>查</button>
          {(f.who || f.no) && <button className="btn ghost" onClick={() => { setTyping({ who: '', no: '' }); setF({ ...f, who: '', no: '' }); }}>清掉条件</button>}
        </div>
        <table>
          <thead><tr><th>下单时间</th><th>账号</th><th>买什么</th><th>金额</th><th>怎么付的</th><th>状态</th><th>付款时间</th><th>订单号</th><th /></tr></thead>
          <tbody>
            {rows.map((o) => (
              <tr key={o.id}>
                <td className="num">{fmt(o.createdAt, true)}</td>
                <td><Who u={o.user} /></td>
                <td>{BIZ[o.biz] ?? o.biz}{o.biz === 'topup' && <><br /><small>{o.beans} 牵豆</small></>}</td>
                <td className="num"><b>¥{o.amountYuan}</b>{o.refundedYuan !== '0.00' && <><br /><small>已退 ¥{o.refundedYuan}</small></>}</td>
                <td>{CHANNEL[o.channel] ?? o.channel}<br /><small>{CLIENT[o.client] ?? o.client}</small></td>
                <td>{statusTag(o.status)}</td>
                <td className="num">{fmt(o.paidAt, true)}</td>
                <td className="num"><small>{o.orderNo}</small></td>
                <td className="ops"><button className="btn ghost sm" onClick={() => setOpen(o.id)}>看</button></td>
              </tr>
            ))}
          </tbody>
        </table>
        <Status loading={first.loading} error={first.error} empty={rows.length === 0} onRetry={first.reload} />
        {next && <div className="pager"><button className="btn ghost sm" onClick={older}>看更早的</button></div>}
      </div>
      {open && <OrderDrawer id={open} onClose={() => setOpen(null)} onDone={changed} />}
    </Page>
  );
}

function OrderDrawer({ id, onClose, onDone }: { id: string; onClose: () => void; onDone: () => void }) {
  const d = useLoad(() => get<Detail>(`/pay/orders/${id}`), [id]);
  const [busy, setBusy] = useState(false);
  const [raw, setRaw] = useState<string | null>(null);
  const o = d.data?.order;

  const run = async (fn: () => Promise<Detail>, done: (r: Detail) => void) => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await fn();
      d.setData(r);
      done(r);
      onDone();
    } catch (e) { fail(e); d.reload(); }
    setBusy(false);
  };
  const sync = () => run(() => post<Detail>(`/pay/orders/${id}/sync`), (r) => toast(r.note || '查过了'));
  const refund = async () => {
    if (!o || !d.data) return;
    const yuan = await askText(`退款 · 最多 ¥${o.refundableYuan}`, { body: `退多少元（可以只退一部分）。${o.user?.nickname ?? '这个人'}现在有 ${d.data.userBeans} 牵豆。`, initial: o.refundableYuan, ok: '下一步' });
    if (yuan === null) return;
    if (!/^\d{1,7}(\.\d{1,2})?$/.test(yuan) || Number(yuan) <= 0) return toast('金额写成 1 或 0.5 这样，最多两位小数', true);
    const reason = await askText('退款原因', { placeholder: '写给自己人看的，会记在退款单上', quick: ['用户要求退款', '充错了金额', '重复充值', '测试'], ok: '下一步' });
    if (reason === null) return;
    if (reason.length < 2) return toast('写一下退款原因', true);
    const sure = await confirmBox(`退 ¥${Number(yuan).toFixed(2)} 给 ${o.user?.nickname ?? ''}？`, (
      <>
        钱原路退回他付款的支付宝，同时从他的牵豆里<b>扣回 {Number(yuan)} 牵豆</b>（他现在有 {d.data.userBeans}）。牵豆不够扣就退不了。<br />
        支付宝收的 1% 手续费不退给我们。退了收不回来。
      </>
    ), { ok: '确定退款', danger: true });
    if (!sure) return;
    await run(() => post<Detail>(`/pay/orders/${id}/refund`, { yuan, reason }), (r) => {
      if (r.refund?.status === 'success') toast('退成了');
      else if (r.refund?.status === 'failed') toast(`没退成：${r.refund.note}（扣掉的牵豆已经加回去）`, true);
      else toast('已提交，支付宝还没有明确结果：过两分钟点「查结果」', true);
    });
  };
  const refundQuery = (rid: string) => run(() => post<Detail>(`/pay/refunds/${rid}/query`), (r) => {
    if (r.refund?.status === 'success') toast('支付宝说退成了');
    else if (r.refund?.status === 'failed') toast(`没退成：${r.refund.note}（扣掉的牵豆已经加回去）`, true);
    else toast(`还没有结果：${r.refund?.note ?? ''}`, true);
  });

  return (
    <div className="drawer-dim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="drawer">
        <div className="drawer-hd"><h2>订单 {o?.orderNo ?? ''}</h2><button className="btn ghost sm" onClick={onClose}>关闭</button></div>
        <div className="drawer-bd">
          <Status loading={d.loading} error={d.error} empty={!o} onRetry={d.reload} />
          {o && d.data && (
            <>
              <div className="card"><div className="card-bd">
                <dl className="kv">
                  <dt>状态</dt><dd>{statusTag(o.status)}{o.status === 'closed' && <small style={{ marginLeft: 8 }}>{o.closeReason === 'timeout' ? '到点没付' : o.closeReason} · {fmt(o.closedAt, true)}</small>}</dd>
                  <dt>账号</dt><dd>{o.user ? <a onClick={() => go('users', { cat: 'all', keyword: o.user?.shortId ?? '' })} style={{ cursor: 'pointer' }}>{o.user.nickname}（{o.user.shortId}）</a> : `用户 ${o.userId}`} · 现在有 {d.data.userBeans} 牵豆</dd>
                  <dt>买什么</dt><dd>{BIZ[o.biz] ?? o.biz} · {o.title}</dd>
                  <dt>金额</dt><dd><b>¥{o.amountYuan}</b>{o.biz === 'topup' ? ` → 到账 ${o.beans} 牵豆` : ''}{o.refundedYuan !== '0.00' ? ` · 已退 ¥${o.refundedYuan}` : ''}</dd>
                  <dt>怎么付的</dt><dd>{CHANNEL[o.channel] ?? o.channel} · 从{CLIENT[o.client] ?? o.client}下的单</dd>
                  <dt>下单</dt><dd>{fmt(o.createdAt, true)}（{fmt(o.expireAt, true)} 到期）</dd>
                  <dt>付款</dt><dd>{o.paidAt ? `${fmt(o.paidAt, true)} · 靠${BY[o.confirmedBy] ?? o.confirmedBy}确认的（${fmt(o.confirmedAt, true)}）` : <span className="muted">没付</span>}</dd>
                  <dt>支付宝交易号</dt><dd>{o.tradeNo || <span className="muted">—</span>}</dd>
                  <dt>买家编号</dt><dd>{o.buyerId || <span className="muted">—</span>}</dd>
                  <dt>来源地址</dt><dd>{o.ip || '—'}</dd>
                  <dt>客户端</dt><dd><small>{o.ua || '—'}</small></dd>
                </dl>
                <div style={{ marginTop: 14, display: 'flex', gap: 10 }}>
                  {(o.status === 'pending' || o.status === 'closed') && <button className="btn ghost sm" disabled={busy} onClick={sync}>向支付宝查单</button>}
                  {o.refundableYuan !== '0.00' && <button className="btn ghost sm danger" disabled={busy} onClick={refund}>退款</button>}
                </div>
                {(o.status === 'pending' || o.status === 'closed') && <small style={{ display: 'block', marginTop: 8 }}>用户说付了、这里却没到账时点「向支付宝查单」：支付宝说付了就入账，没付不会有任何变化。</small>}
              </div></div>

              <div className="card">
                <div className="card-hd">退款单</div>
                <table>
                  <tbody>
                    {d.data.refunds.map((r) => (
                      <tr key={r.id}>
                        <td className="num">{fmt(r.createdAt, true)}<br /><small>{r.refundNo}</small></td>
                        <td><b>¥{r.amountYuan}</b><br /><small>扣回 {r.beans} 牵豆</small></td>
                        <td className="wrap">{refundTag(r.status)}<br /><small>{r.reason}{r.note ? ` · ${r.note}` : ''}</small></td>
                        <td className="ops">{r.status === 'processing' && <button className="btn ghost sm" disabled={busy} onClick={() => refundQuery(r.id)}>查结果</button>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <Status loading={false} error="" empty={d.data.refunds.length === 0} />
              </div>

              <div className="card">
                <div className="card-hd">支付宝发来的通知<small>每一条都留底</small></div>
                <table>
                  <tbody>
                    {d.data.notifies.map((x) => (
                      <tr key={x.id}>
                        <td className="num">{fmt(x.createdAt, true)}<br /><small>{x.ip}</small></td>
                        <td>{x.tradeStatus || '—'}<br /><small>{x.verified ? '签名对' : '签名不对'}</small></td>
                        <td className="wrap"><Tag color={NRESULT[x.result]?.[1] ?? 'gray'}>{NRESULT[x.result]?.[0] ?? x.result}</Tag>{x.note && <><br /><small>{x.note}</small></>}</td>
                        <td className="ops"><button className="btn ghost sm" onClick={() => setRaw(raw === x.id ? null : x.id)}>{raw === x.id ? '收起' : '原文'}</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {raw && <pre style={{ margin: '0 18px 16px', padding: 12, background: '#f9fafb', borderRadius: 8, fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{pretty(d.data.notifies.find((x) => x.id === raw)?.body ?? '')}</pre>}
                <Status loading={false} error="" empty={d.data.notifies.length === 0} />
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function pretty(body: string): string {
  try { return JSON.stringify(JSON.parse(body), null, 2); } catch { return body; }
}
