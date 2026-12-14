import { useState } from 'react';
import { Brief, get, post, put } from '../api';
import { PageProps } from '../App';
import { Page, PrivImg, Status, Switch, Tabs, Tag, Who, askText, confirmBox, fail, fmt, toast, useLoad } from '../ui';

/**
 * Pay → marriage & thank-you ("结婚与谢媒"; server: houduan/src/marry/, flow: design/18-xiemei-flow.html).
 *   - The switch for the whole feature and the payment-channel fee rates (the fee is taken off before the referrer's share is computed).
 *   - Referral rewards: what the platform owes referrers. Paid BY HAND: scan the referrer's payee code, pay, then mark it "paid" here.
 *   - Marriage records: who confirmed with whom; a confirmed one can be revoked (clicked by mistake). Thank-you payments are never refunded.
 * Thank-you payments themselves are ordinary orders: see "订单" (biz = 谢媒).
 */
interface Cfg { on: boolean; feeBpAlipay: number; feeBpWechat: number; defaultRate: number }
interface Person extends Brief { thanks: { yuan: string; count: number } }
interface MRow { id: string; status: string; claimedAt: string; confirmedAt: string | null; closedAt: string | null; note: string; initiatorId: string; a: Person; b: Person }
interface RRow {
  id: string; status: string; createdAt: string; paid: string; fee: string; rate: number; reward: string;
  sentAt: string | null; sentNote: string; doneAt: string | null; doneBy: string; disputeNote: string; holdReason: string;
  payer: Brief; referrer: Brief; payee: { name: string; wx: boolean; ali: boolean }; order: { orderNo: string; channel: string; paidAt: string | null } | null;
}
interface List<T> { list: T[]; counts: Record<string, number>; sums?: Record<string, string> }

const M_STATE: Record<string, [string, 'gray' | 'blue' | 'green' | 'orange' | 'red']> = {
  pending: ['等对方确认', 'orange'], confirmed: ['已结婚', 'green'], denied: ['对方说不是', 'gray'], expired: ['过期作废', 'gray'], revoked: ['平台撤销', 'red'],
};
const R_STATE: Record<string, [string, 'gray' | 'blue' | 'green' | 'orange' | 'red']> = {
  todo: ['待发放', 'orange'], sent: ['已打款', 'blue'], done: ['已收到', 'green'], dispute: ['说没收到', 'red'], hold: ['挂起', 'gray'],
};
const DONE_BY: Record<string, string> = { user: '推荐人点的', auto: '7 天自动', admin: '平台结的' };
const pct = (bp: number) => `${(bp / 100).toFixed(2).replace(/\.?0+$/, '')}%`;

export function MarryPage({ onChanged }: PageProps) {
  const [tab, setTab] = useState('rewards');
  const [rStatus, setRStatus] = useState('todo');
  const [mStatus, setMStatus] = useState('confirmed');
  const [who, setWho] = useState('');
  const [q, setQ] = useState('');
  const cfg = useLoad(() => get<Cfg>('/marry/config'), []);
  const rewards = useLoad(() => get<List<RRow>>('/marry/rewards', { status: rStatus === 'all' ? '' : rStatus, who: q, size: 100 }), [rStatus, q]);
  const marriages = useLoad(() => get<List<MRow>>('/marry/list', { status: mStatus === 'all' ? '' : mStatus, who: q, size: 100 }), [mStatus, q]);
  const changed = () => { rewards.reload(); marriages.reload(); onChanged(); };
  const run = async (fn: () => Promise<unknown>, okText: string) => {
    try { await fn(); toast(okText); changed(); } catch (e) { fail(e); }
  };

  const toggle = async (on: boolean) => {
    if (on && !(await confirmBox('打开「结婚确认和谢媒」？', '打开后：互相喜欢的两个人的聊天页菜单里出现「我们结婚了」；两个人都确认以后可以自愿谢媒（网页、安卓用支付宝付；iPhone App 里不出付款入口）；推荐人按比例有奖励，由平台人工打款。', { ok: '打开' }))) return;
    if (!on && !(await confirmBox('关掉「结婚确认和谢媒」？', '关掉后所有入口都收起来，不能再发起确认、不能再谢媒。已经确认结婚的照旧不再被推荐；已经记下的奖励还在下面，照常发放。', { ok: '关掉', danger: true }))) return;
    try { cfg.setData(await put<Cfg>('/marry/config', { on })); toast(on ? '已打开' : '已关掉'); } catch (e) { fail(e); }
  };
  const editFee = async (key: 'feeBpAlipay' | 'feeBpWechat', name: string) => {
    const cur = cfg.data?.[key] ?? 60;
    const v = await askText(`${name}的手续费率`, { body: '填百分数，最多两位小数，0～10。比如 0.6 就是 0.6%。改了只管以后付的谢媒，已经算过的奖励不重算。', initial: String(cur / 100), placeholder: '0.6', quick: ['0', '0.38', '0.6', '1'] });
    if (v === null) return;
    const n = Number(v);
    const bp = Math.round(n * 100);
    if (!/^\d{1,2}(\.\d{1,2})?$/.test(v.trim()) || !(n >= 0 && n <= 10)) return toast('填 0～10 之间的数，最多两位小数', true);
    try { cfg.setData(await put<Cfg>('/marry/config', { [key]: bp })); toast('已保存'); } catch (e) { fail(e); }
  };

  const sent = async (r: RRow) => {
    const v = await askText(`已经把 ¥${r.reward} 打给 ${r.referrer.nickname ?? ''} 了？`, { body: '先扫他的收款码把钱打过去，再点这里。点了以后他会收到「推荐奖励已打款」的提醒。', placeholder: '备注（可以不写）：比如 微信转账、单号后四位', ok: '已打款' });
    if (v === null) return;
    await run(() => post(`/marry/rewards/${r.id}/sent`, { note: v }), '已标成「已打款」');
  };
  const move = async (r: RRow, to: 'done' | 'hold' | 'todo') => {
    let reason = '';
    if (to === 'hold') {
      const v = await askText('暂缓发放这笔奖励', { placeholder: '原因（只有后台看得到）', quick: ['核实中', '推荐人账号有问题'], ok: '挂起' });
      if (v === null) return;
      reason = v;
    } else if (to === 'done') {
      if (!(await confirmBox('把这笔奖励结清？', r.status === 'dispute' ? '推荐人说没收到。和他核对清楚、确认钱已经到了再结清。' : '推荐人还没点「收到了」。确认钱已经到了再结清。', { ok: '结清' }))) return;
    }
    await run(() => post(`/marry/rewards/${r.id}/move`, { to, reason }), to === 'done' ? '已结清' : to === 'hold' ? '已挂起' : '已恢复成待发放');
  };
  const revoke = async (m: MRow) => {
    const v = await askText(`撤销 ${m.a.nickname ?? ''} 和 ${m.b.nickname ?? ''} 的结婚确认`, { body: '撤销后两个人回到没确认的样子，重新可以被推荐。已经付的谢媒不退，已经记下的奖励不变。两个人都会收到提醒。', placeholder: '原因（只有后台看得到）', quick: ['点错了', '本人要求撤销'], danger: true, ok: '撤销' });
    if (v === null) return;
    await run(() => post(`/marry/${m.id}/revoke`, { note: v }), '已撤销');
  };

  const c = cfg.data;
  const rc = rewards.data?.counts ?? {};
  const sums = rewards.data?.sums ?? {};
  const rrows = rewards.data?.list ?? [];
  const mrows = marriages.data?.list ?? [];

  return (
    <Page title="结婚与谢媒" desc="两个人都确认「我们结婚了」以后可以自愿谢媒；推荐人按比例有奖励，由平台人工打款。谢媒的每一笔钱在「订单」里看（业务 = 谢媒）。">
      <div className="card">
        <div className="card-hd">开关和手续费率</div>
        <div className="card-bd rows">
          <div className="row"><div><b>开放「结婚确认和谢媒」</b><p>关着的时候所有入口都不出现。iPhone App 里任何时候都没有付款入口（只有结婚确认和祝福页）。</p></div>
            <Switch on={!!c?.on} disabled={!c} onChange={toggle} /></div>
          <div className="row"><div><b>支付宝的手续费率</b><p>算推荐奖励之前先从谢媒里扣掉：奖励 =（付的钱 − 手续费）× 推荐人的比例。以你的支付宝商户后台写的费率为准。</p></div>
            <b>{c ? pct(c.feeBpAlipay) : '…'}</b><button className="btn ghost sm" onClick={() => editFee('feeBpAlipay', '支付宝')}>改</button></div>
          <div className="row"><div><b>微信支付的手续费率</b><p>预留的：微信支付还没有接，现在用不上。</p></div>
            <b>{c ? pct(c.feeBpWechat) : '…'}</b><button className="btn ghost sm" onClick={() => editFee('feeBpWechat', '微信支付')}>改</button></div>
          <div className="row"><div><b>推荐人的比例</b><p>默认 {c?.defaultRate ?? 70}%，在「开关与参数 → 旅行」里改；某个人单独的比例在「用户列表」他的「操作」里改。按付款那一刻的比例算，以后改了不重算。</p></div><b>{c ? c.defaultRate + '%' : '…'}</b></div>
        </div>
      </div>

      <div className="card">
        <div className="bar">
          <Tabs items={[['rewards', '推荐奖励'], ['marriages', '结婚记录']]} value={tab} onChange={setTab} counts={{ rewards: (rc.todo ?? 0) + (rc.dispute ?? 0) }} />
          <span className="grow" />
          <input className="inp" style={{ width: 190 }} placeholder={tab === 'rewards' ? '推荐人的 6 位 ID' : '某个人的 6 位 ID'} value={who} onChange={(e) => setWho(e.target.value.trim())} onKeyDown={(e) => e.key === 'Enter' && setQ(who)} />
          <button className="btn ghost sm" onClick={() => setQ(who)}>查</button>
          {q && <button className="btn ghost sm" onClick={() => { setWho(''); setQ(''); }}>清掉</button>}
        </div>

        {tab === 'rewards' && (
          <>
            <div className="bar">
              <Tabs items={[['todo', '待发放'], ['dispute', '说没收到'], ['sent', '已打款'], ['done', '已收到'], ['hold', '挂起'], ['all', '全部']]} value={rStatus} onChange={setRStatus} counts={rc} />
              <span className="grow" />
              <small>待发放合计 <b>¥{sums.todo ?? '0.00'}</b>　已发 <b>¥{(Number(sums.sent ?? 0) + Number(sums.done ?? 0)).toFixed(2)}</b></small>
            </div>
            <table>
              <thead><tr><th>推荐人（收钱的）</th><th>奖励</th><th>怎么算的</th><th>他的收款码</th><th>状态</th><th /></tr></thead>
              <tbody>
                {rrows.map((r) => {
                  const [label, color] = R_STATE[r.status] ?? [r.status, 'gray'];
                  const hasCode = r.payee.wx || r.payee.ali;
                  return (
                    <tr key={r.id}>
                      <td><Who u={r.referrer} sub={r.payee.name ? `收款人显示名：${r.payee.name}` : undefined} /></td>
                      <td className="num"><b style={{ fontSize: 16 }}>¥{r.reward}</b><br /><small>{fmt(r.createdAt)}</small></td>
                      <td><small>谢媒的人：{r.payer.nickname ?? ''}（{r.payer.shortId ?? ''}）<br />付 ¥{r.paid}，手续费 ¥{r.fee}，按 {r.rate}%<br />{r.order ? `订单 ${r.order.orderNo}` : ''}</small></td>
                      <td>
                        {(r.status === 'todo' || r.status === 'dispute') && hasCode ? (
                          <div style={{ display: 'flex', gap: 10 }}>
                            {r.payee.wx && <div><small>微信</small><br /><PrivImg path={`/pay/payees/${r.referrer.id}/img/wx`} size={110} /></div>}
                            {r.payee.ali && <div><small>支付宝</small><br /><PrivImg path={`/pay/payees/${r.referrer.id}/img/ali`} size={110} /></div>}
                          </div>
                        ) : hasCode ? <span className="muted">有（{[r.payee.wx && '微信', r.payee.ali && '支付宝'].filter(Boolean).join('、')}）</span>
                          : <Tag color="red">还没有审核通过的收款码</Tag>}
                      </td>
                      <td>
                        <Tag color={color}>{label}</Tag>
                        {r.status === 'hold' && r.holdReason && <><br /><small>{r.holdReason}</small></>}
                        {r.status === 'dispute' && <><br /><small>他说：{r.disputeNote || '（没写）'}</small></>}
                        {r.sentAt && <><br /><small>打款 {fmt(r.sentAt)}{r.sentNote ? ` · ${r.sentNote}` : ''}</small></>}
                        {r.status === 'done' && <><br /><small>{fmt(r.doneAt)} · {DONE_BY[r.doneBy] ?? r.doneBy}</small></>}
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start' }}>
                          {(r.status === 'todo' || r.status === 'dispute') && <button className="btn sm" disabled={!hasCode} title={hasCode ? '' : '推荐人还没有审核通过的收款码'} onClick={() => sent(r)}>{r.status === 'dispute' ? '重新打了款' : '已打款'}</button>}
                          {(r.status === 'dispute' || r.status === 'sent') && <button className="btn ghost sm" onClick={() => move(r, 'done')}>结清</button>}
                          {r.status === 'todo' && <button className="btn ghost sm" onClick={() => move(r, 'hold')}>挂起</button>}
                          {r.status === 'hold' && <button className="btn ghost sm" onClick={() => move(r, 'todo')}>恢复发放</button>}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <Status loading={rewards.loading} error={rewards.error} empty={rrows.length === 0} onRetry={rewards.reload} />
          </>
        )}

        {tab === 'marriages' && (
          <>
            <div className="bar">
              <Tabs items={[['confirmed', '已结婚'], ['pending', '等对方确认'], ['denied', '对方说不是'], ['expired', '过期作废'], ['revoked', '平台撤销'], ['all', '全部']]} value={mStatus} onChange={setMStatus} counts={marriages.data?.counts ?? {}} />
            </div>
            <table>
              <thead><tr><th>先点的</th><th>另一位</th><th>状态</th><th>时间</th><th /></tr></thead>
              <tbody>
                {mrows.map((m) => {
                  const [label, color] = M_STATE[m.status] ?? [m.status, 'gray'];
                  const [first, second] = String(m.initiatorId) === String(m.a.id) ? [m.a, m.b] : [m.b, m.a];
                  const thanks = (p: Person) => (p.thanks.count ? `谢媒 ${p.thanks.count} 次，共 ¥${p.thanks.yuan}` : '没有谢媒');
                  return (
                    <tr key={m.id}>
                      <td><Who u={first} sub={thanks(first)} /></td>
                      <td><Who u={second} sub={thanks(second)} /></td>
                      <td><Tag color={color}>{label}</Tag>{m.note && <><br /><small>{m.note}</small></>}</td>
                      <td className="num"><small>发起 {fmt(m.claimedAt)}{m.confirmedAt ? <><br />确认 {fmt(m.confirmedAt)}</> : null}{m.closedAt ? <><br />结束 {fmt(m.closedAt)}</> : null}</small></td>
                      <td>{m.status === 'confirmed' && <button className="btn ghost sm danger" onClick={() => revoke(m)}>撤销</button>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <Status loading={marriages.loading} error={marriages.error} empty={mrows.length === 0} onRetry={marriages.reload} />
          </>
        )}
      </div>
    </Page>
  );
}
