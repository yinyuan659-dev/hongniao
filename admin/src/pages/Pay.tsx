import { useState } from 'react';
import { Brief, get, post } from '../api';
import { PageProps, go } from '../App';
import { Page, PrivImg, Status, Tabs, Tag, Who, askText, fail, fmt, toast, useLoad } from '../ui';

/**
 * 支付 → 订单（2026-12-09，第 1 步：充值牵豆，只接了支付宝的电脑网站支付、手机网站支付；后端在 houduan/src/pay/）。
 * 能看每一笔订单、支付宝发来的每一条通知；能「向支付宝查单」（通知没到时兜底）。
 * 2026-12-11 起认得苹果内购的单（channel = apple_iap，iPhone App 里充牵豆）：显示「苹果内购」、正式 / 沙盒、苹果交易号、App 交上来的凭证；
 * 没有「向支付宝查单」，顶上的合计里苹果的另写一行（开关和沙盒名单在「开关与参数」里）。
 * **没有退款**（用户 2026-12-09 23:35 定：充了就不退，这一页的「退款」按钮拿掉、后端退款的代码也去掉）。
 * 页面上还留着的和退款有关的东西都只是历史：那一笔 12-09 试着退过 1 元的订单，状态还是「部分退款」、点开能看到当时的退款记录（只读）。
 */
interface Order {
  id: string; orderNo: string; userId: string; biz: string; payee: string; confirmMode: string; channel: string; status: string;
  amountYuan: string; refundedYuan: string; beans: string; tradeNo: string; buyerId: string;
  paidAt: string | null; confirmedBy: string; confirmedAt: string | null; expireAt: string; closeReason: string; closedAt: string | null;
  title: string; ip: string; client: string; ua: string; createdAt: string; user: Brief | null;
  /** 领队收款码的单（payee = leader_qr）才有：收款的领队、带了几张付款截图、这一笔上发生过的事 */
  payeeUser?: Brief | null; proofs?: number; log?: { at: string; by: string; act: string; note?: string }[] | null;
  /** 苹果内购的单（channel = apple_iap）才有：Production 正式 | Sandbox 沙盒（不花真钱的测试购买） */
  iapEnv?: 'Production' | 'Sandbox' | null;
}
interface Refund { id: string; refundNo: string; amountYuan: string; beans: string; reason: string; status: string; note: string; adminId: number; doneAt: string | null; createdAt: string }
interface Notify { id: string; tradeStatus: string; verified: boolean; result: string; note: string; body: string; ip: string; createdAt: string }
interface Detail { order: Order; userBeans: string; /** 历史上的退款记录（只读；退款功能已经去掉，不会再有新的） */ refunds: Refund[]; notifies: Notify[]; note?: string }
/** paid = 平台的支付宝收到的；apple = 苹果内购（正式环境）按标价算的，苹果抽成以后才结给公司；appleSandboxCount = 沙盒的测试购买有几笔（不算钱） */
interface Stat { paid: string; paidCount: number; refund: string; refundCount: number; apple?: string; appleCount?: number; appleSandboxCount?: number }

const CATS: [string, string][] = [['', '全部'], ['dispute', '要平台处理'], ['paid', '已付款'], ['pending', '待付款'], ['manual', '等领队确认'], ['closed', '已关闭']];
const BIZ: Record<string, string> = { topup: '充值牵豆', trip_deposit: '旅行定金', trip_balance: '旅行尾款', trip_full: '旅行全款', thanks: '谢媒' };
const CHANNEL: Record<string, string> = { alipay_pc: '支付宝 · 电脑', alipay_wap: '支付宝 · 手机', qr_wx: '领队收款码 · 微信', qr_ali: '领队收款码 · 支付宝', apple_iap: '苹果内购' };
/** 领队收款码的单上记的事，说成人话 */
const ACT: Record<string, string> = {
  claim: '付款人说付了', proof: '付款人加了截图', confirm: '领队确认收到', deny: '领队说还没收到', cancel: '付款人取消了', appeal: '付款人申请平台介入',
  judge_paid: '平台认定已付', judge_closed: '平台认定没付，关闭', judge_back: '平台退回给双方协商', remind: '提醒了领队一次',
};
const CLIENT: Record<string, string> = { web: '网页', android: '安卓 App 跳浏览器', ios_app: 'iPhone App' };
const BY: Record<string, string> = { notify: '支付宝的通知', query: '服务器查单', apple: '苹果签名的交易凭证' };
const NRESULT: Record<string, [string, 'green' | 'gray' | 'red' | 'orange']> = {
  credited: ['入了账', 'green'], dup: ['早就入过了', 'gray'], ignored: ['不用处理', 'gray'], rejected: ['没接受', 'red'], error: ['处理出错', 'orange'],
};

function statusTag(s: string, qr = false) {
  if (s === 'paid') return <Tag color="green">{qr ? '领队已确认' : '已付款'}</Tag>;
  if (s === 'pending') return <Tag color="blue">待付款</Tag>;
  if (s === 'closed') return <Tag>已关闭</Tag>;
  if (s === 'part_refund') return <Tag color="orange">部分退款</Tag>;
  // part_refund / refunded 只有历史上的充值单会有（退款功能已经去掉；旅行款从来不会是这两种）
  if (s === 'refunded') return <Tag color="purple">已退款</Tag>;
  // 下面三种只有领队收款码的单有（钱不经过平台，靠人点）
  if (s === 'claimed') return <Tag color="orange">等领队确认</Tag>;
  if (s === 'denied') return <Tag color="red">领队说没收到</Tag>;
  if (s === 'dispute') return <Tag color="red">要平台处理</Tag>;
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
  const tabCounts = {
    '': n('pending') + n('paid') + n('closed') + n('part_refund') + n('refunded') + n('claimed') + n('denied') + n('dispute'),
    dispute: n('dispute'), paid: n('paid'), pending: n('pending'), manual: n('claimed') + n('denied'), closed: n('closed'),
  };
  const changed = () => { first.reload(); stats.reload(); onChanged(); };
  const box = (label: string, s: Stat | undefined) => (
    <div className="card" style={{ marginTop: 0 }}>
      <div className="card-bd">
        <small>{label}</small>
        <div style={{ fontSize: 22, fontWeight: 700, marginTop: 4 }}>¥{s?.paid ?? '…'}<small style={{ fontWeight: 400, marginLeft: 8 }}>{s ? `${s.paidCount} 笔` : ''}</small></div>
        {/* 充了就不退：没有退款功能。这一行只在这段时间里历史上退过的时候才出现（12-09 试退过 1 元） */}
        {!!s && s.refundCount > 0 && <div className="muted" style={{ marginTop: 4, fontSize: 13 }}>其中以前退过 ¥{s.refund}（{s.refundCount} 笔，退款功能已经去掉）</div>}
        {/* 苹果内购另外算：那是苹果收的，按标价记，苹果抽成以后才结给公司；沙盒的测试购买没花真钱，只数笔数。有了才出现这一行 */}
        {!!s && ((s.appleCount ?? 0) > 0 || (s.appleSandboxCount ?? 0) > 0) && (
          <div className="muted" data-info="apple-stat" style={{ marginTop: 4, fontSize: 13 }}>
            另有苹果内购 ¥{s.apple ?? '0.00'}（{s.appleCount ?? 0} 笔，按标价算，苹果抽成以后才结给公司）{(s.appleSandboxCount ?? 0) > 0 ? `；沙盒测试 ${s.appleSandboxCount} 笔，没花真钱，不算在里面` : ''}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <Page title="订单" desc="用户付的每一笔钱。「充值牵豆」是平台的支付宝收的：到没到账只认支付宝发给服务器的通知，通知没到的服务器会自己去查；充了就不退，这里没有退款。iPhone App 里充值走苹果内购：钱是苹果收的，服务器验过苹果签名的凭证才入账。旅行的定金 / 尾款 / 全款是用户扫领队自己的收款码付的，钱不经过平台，靠用户点「我付了」、领队点「收到了」。">
      <div className="grid2" style={{ marginBottom: 16 }}>
        {box('今天平台收到（充值；按付款时间，北京时间）', stats.data?.today)}
        {box('这个月平台收到（充值）', stats.data?.month)}
      </div>
      {n('dispute') > 0 && (
        <div className="card" style={{ marginBottom: 16, borderColor: '#fca5a5', background: '#fef2f2', cursor: 'pointer' }} onClick={() => setF({ ...f, status: 'dispute' })}>
          <div className="card-bd">有 <b>{n('dispute')}</b> 笔旅行款用户申请了平台介入，等你给结论。点这里看。</div>
        </div>
      )}
      <div className="card">
        <div className="bar">
          <Tabs items={CATS} value={f.status} counts={tabCounts} onChange={(s) => setF({ ...f, status: s })} />
          <span className="grow" />
          <input className="inp" style={{ width: 140 }} placeholder="账号：6 位 ID" value={typing.who} onChange={(e) => setTyping({ ...typing, who: e.target.value })} onKeyDown={onKey} />
          <input className="inp" style={{ width: 250 }} placeholder="订单号 / 支付宝或苹果的交易号" value={typing.no} onChange={(e) => setTyping({ ...typing, no: e.target.value })} onKeyDown={onKey} />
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
                <td>{BIZ[o.biz] ?? o.biz}{o.biz === 'topup' ? <><br /><small>{o.beans} 牵豆</small></> : <><br /><small>{o.title}</small></>}</td>
                <td className="num"><b>¥{o.amountYuan}</b>{o.refundedYuan !== '0.00' && o.payee === 'platform' && <><br /><small>已退 ¥{o.refundedYuan}</small></>}</td>
                <td>{CHANNEL[o.channel] ?? o.channel}{o.iapEnv === 'Sandbox' && <> <Tag color="orange">沙盒</Tag></>}<br /><small>{o.payee === 'leader_qr' ? `付给 ${o.payeeUser?.nickname ?? '领队'}（${o.payeeUser?.shortId ?? '—'}）` : CLIENT[o.client] ?? o.client}</small></td>
                <td>{statusTag(o.status, o.payee === 'leader_qr')}</td>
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
  // 这里原来有「退款」「查退款结果」两个动作：2026-12-09 23:35 用户定充了就不退，连同后端的接口一起去掉了
  /** 领队收款码的单、用户申请了平台介入：给结论。result = paid 认定已付 | closed 认定没付并关闭 | back 退回双方协商 */
  const judge = async (result: 'paid' | 'closed' | 'back') => {
    if (!o) return;
    const what = result === 'paid' ? '认定这一笔已付' : result === 'closed' ? '认定这一笔没付，关闭它' : '退回给双方自己协商';
    const note = await askText(what, {
      body: result === 'paid' ? '等于替领队点了「收到了」：这一笔算付成，是第一笔的话线路的「已定人数」加 1。平台没有经手这笔钱，认定以前先核对好。'
        : result === 'closed' ? '这一笔关掉，付款人可以重新付。' : '这一笔回到「领队说没收到」，双方自己再对；付款人可以补截图重新提交，也可以再申请介入。',
      placeholder: '处理意见（双方都看得到）', multiline: true, ok: '确定', danger: result !== 'back',
    });
    if (note === null) return;
    if (note.length < 2) return toast('写一句处理意见', true);
    if (busy) return;
    setBusy(true);
    try {
      await post(`/pay/orders/${id}/judge`, { result, note });
      toast('已处理');
      d.reload();
      onDone();
    } catch (e) { fail(e); d.reload(); }
    setBusy(false);
  };
  const qr = o?.payee === 'leader_qr';
  /** 苹果内购的单：一建出来就是已付，没有「到期」「向支付宝查单」，交易号是苹果的 */
  const iap = o?.channel === 'apple_iap';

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
                  <dt>状态</dt><dd>{statusTag(o.status, qr)}{o.status === 'closed' && <small style={{ marginLeft: 8 }}>{{ timeout: '到点没付', user: '付款人自己取消的', admin: '平台认定没付' }[o.closeReason] ?? o.closeReason} · {fmt(o.closedAt, true)}</small>}</dd>
                  {qr && <dt>收款的领队</dt>}
                  {qr && <dd>{o.payeeUser ? <a onClick={() => go('users', { cat: 'all', keyword: o.payeeUser?.shortId ?? '' })} style={{ cursor: 'pointer' }}>{o.payeeUser.nickname}（{o.payeeUser.shortId}）</a> : '—'} · 钱是付款人扫他的收款码直接付的，<b>不经过平台，平台退不了</b></dd>}
                  <dt>账号</dt><dd>{o.user ? <a onClick={() => go('users', { cat: 'all', keyword: o.user?.shortId ?? '' })} style={{ cursor: 'pointer' }}>{o.user.nickname}（{o.user.shortId}）</a> : `用户 ${o.userId}`} · 现在有 {d.data.userBeans} 牵豆</dd>
                  <dt>买什么</dt><dd>{BIZ[o.biz] ?? o.biz} · {o.title}</dd>
                  <dt>金额</dt><dd><b>¥{o.amountYuan}</b>{o.biz === 'topup' ? ` → 到账 ${o.beans} 牵豆` : ''}{o.refundedYuan !== '0.00' ? ` · 已退 ¥${o.refundedYuan}` : ''}</dd>
                  <dt>怎么付的</dt><dd>{CHANNEL[o.channel] ?? o.channel} · 从{CLIENT[o.client] ?? o.client}下的单</dd>
                  {iap && <dt>环境</dt>}
                  {iap && <dd>{o.iapEnv === 'Sandbox' ? <><Tag color="orange">沙盒</Tag> 不花真钱的测试购买（这个账号在「能用沙盒入账的账号」里，或者当时开着「沙盒给所有账号入账」）；不算进收款合计</> : <>正式 · 钱是苹果收的，金额是标价，苹果抽成以后才结给公司</>}</dd>}
                  <dt>{iap ? '入账' : '下单'}</dt><dd>{fmt(o.createdAt, true)}{iap ? '' : qr ? '（这种单不会到期，一直等领队确认）' : `（${fmt(o.expireAt, true)} 到期）`}</dd>
                  <dt>{qr ? '确认' : '付款'}</dt><dd>{o.paidAt ? `${fmt(o.paidAt, true)} · ${qr ? (o.confirmedBy.startsWith('admin:') ? '平台认定已付' : '领队点的「收到了」') : `靠${BY[o.confirmedBy] ?? o.confirmedBy}确认的（${fmt(o.confirmedAt, true)}）`}` : <span className="muted">{qr ? '还没确认' : '没付'}</span>}</dd>
                  {!qr && <dt>{iap ? '苹果交易号' : '支付宝交易号'}</dt>}{!qr && <dd>{o.tradeNo || <span className="muted">—</span>}</dd>}
                  {!qr && !iap && <dt>买家编号</dt>}{!qr && !iap && <dd>{o.buyerId || <span className="muted">—</span>}</dd>}
                  <dt>来源地址</dt><dd>{o.ip || '—'}</dd>
                  <dt>客户端</dt><dd><small>{o.ua || '—'}</small></dd>
                </dl>
                {!qr && !iap && (
                  <div style={{ marginTop: 14, display: 'flex', gap: 10 }}>
                    {(o.status === 'pending' || o.status === 'closed') && <button className="btn ghost sm" disabled={busy} onClick={sync}>向支付宝查单</button>}
                  </div>
                )}
                {iap && <small style={{ display: 'block', marginTop: 12 }}>苹果内购的单没有「查单」，也退不了：用户要退款只能自己找苹果申请，苹果给不给退平台管不了，退了牵豆也不会扣回。</small>}
                {!qr && !iap && (o.status === 'pending' || o.status === 'closed') && <small style={{ display: 'block', marginTop: 8 }}>用户说付了、这里却没到账时点「向支付宝查单」：支付宝说付了就入账，没付不会有任何变化。</small>}
                {qr && o.status === 'dispute' && (
                  <>
                    <div style={{ marginTop: 14, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                      <button className="btn sm" disabled={busy} onClick={() => judge('paid')}>认定已付</button>
                      <button className="btn ghost sm danger" disabled={busy} onClick={() => judge('closed')}>认定没付，关闭这一笔</button>
                      <button className="btn ghost sm" disabled={busy} onClick={() => judge('back')}>退回给双方自己协商</button>
                    </div>
                    <small style={{ display: 'block', marginTop: 8 }}>付款人申请了平台介入。看下面的经过和截图，必要时去「群聊」里看这条线路的群、联系两边，再给结论；每一种都要写一句处理意见，双方都看得到。要下架线路、封号，到「线路审核」「用户列表」里做。</small>
                  </>
                )}
              </div></div>

              {qr && (
                <div className="card">
                  <div className="card-hd">这一笔的经过<small>付款人、领队、平台各点了什么</small></div>
                  <table>
                    <tbody>
                      {(o.log ?? []).map((l, i) => (
                        <tr key={i}>
                          <td className="num" style={{ width: 150 }}>{fmt(l.at, true)}</td>
                          <td className="wrap"><b>{ACT[l.act] ?? l.act}</b>{l.note ? <><br /><small>{l.note}</small></> : null}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <Status loading={false} error="" empty={(o.log ?? []).length === 0} />
                  <div className="card-bd" style={{ borderTop: '1px solid var(--line)' }}>
                    <b>付款截图（{o.proofs ?? 0} 张）</b><small style={{ marginLeft: 8 }}>点了看大图。截图可以作假，只是参考</small>
                    <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 10 }}>
                      {Array.from({ length: o.proofs ?? 0 }, (_, i) => <PrivImg key={i} path={`/pay/orders/${o.id}/proof/${i}`} size={130} />)}
                      {!o.proofs && <span className="muted">付款人没有传截图</span>}
                    </div>
                  </div>
                </div>
              )}

              {/* 只有历史上退过的单才有这一块（只读）：退款功能已经去掉，充了就不退 */}
              {!qr && d.data.refunds.length > 0 && <div className="card" data-info="old-refunds">
                <div className="card-hd">以前的退款记录<small>退款功能已经去掉，这里只是留底</small></div>
                <table>
                  <tbody>
                    {d.data.refunds.map((r) => (
                      <tr key={r.id}>
                        <td className="num">{fmt(r.createdAt, true)}<br /><small>{r.refundNo}</small></td>
                        <td><b>¥{r.amountYuan}</b><br /><small>扣回 {r.beans} 牵豆</small></td>
                        <td className="wrap">{refundTag(r.status)}<br /><small>{r.reason}{r.note ? ` · ${r.note}` : ''}</small></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>}

              {!qr && <div className="card">
                <div className="card-hd">{iap ? 'App 交上来的凭证' : '支付宝发来的通知'}<small>{iap ? '同一笔交易交了几遍、每遍怎么处理的' : '每一条都留底'}</small></div>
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
              </div>}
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
