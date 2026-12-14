import { useState } from 'react';
import { Brief, get, post, put } from '../api';
import { PageProps } from '../App';
import { Page, PrivImg, Status, Switch, Tabs, Tag, Who, askText, confirmBox, fail, fmt, toast, useLoad } from '../ui';

/**
 * Pay → marriage & thank-you ("结婚与谢媒"; server: houduan/src/marry/, flow: design/18-xiemei-flow.html).
 *   - The switch for the whole feature; what each payment channel keeps (Alipay / WeChat fee, Apple's commission) — taken off
 *     before the referrer's share is computed; how long a reward is frozen per channel; the smallest withdrawal.
 *   - Withdrawals (2026-12-14): a referrer asks for everything withdrawable in one go. Paid BY HAND: scan the referrer's payee
 *     code, pay, then mark it "paid" here (a note, no screenshot); or reject it before paying (its rewards become withdrawable
 *     again). The referrer confirms, disputes, or it counts as received after 7 days; a paid / disputed one can be settled here.
 *   - Referral rewards: one per thank-you. Frozen → withdrawable → inside a withdrawal. The only action left here is putting one
 *     aside (hold) / releasing it; void ones (refunded by Apple, sandbox purchases) are never paid.
 *   - Marriage records: who confirmed with whom; a confirmed one can be revoked (clicked by mistake). Thank-you payments are never refunded.
 * Thank-you payments themselves are ordinary orders: see "订单" (biz = 谢媒).
 */
interface Cfg { on: boolean; feeBpAlipay: number; feeBpWechat: number; feeBpApple: number; freezeDaysAlipay: number; freezeDaysApple: number; withdrawMinYuan: number; defaultRate: number }
interface Person extends Brief { thanks: { yuan: string; count: number } }
interface MRow { id: string; status: string; claimedAt: string; confirmedAt: string | null; closedAt: string | null; note: string; initiatorId: string; a: Person; b: Person }
interface RRow {
  /** todo | taken | hold | void */
  id: string; status: string; createdAt: string; paid: string; fee: string; rate: number; reward: string;
  /** Still inside its freeze right now (only meaningful while status is todo) */
  frozen: boolean; availableAt: string | null; withdrawId: string | null; holdReason: string;
  payer: Brief; referrer: Brief; order: { orderNo: string; channel: string; paidAt: string | null } | null;
}
interface WRow {
  /** pending | sent | done | dispute | rejected */
  id: string; status: string; createdAt: string; amount: string; count: number;
  sentAt: string | null; sentNote: string; doneAt: string | null; doneBy: string; disputeNote: string; rejectReason: string;
  user: Brief; payee: { name: string; wx: boolean; ali: boolean };
}
interface List<T> { list: T[]; counts: Record<string, number>; sums?: Record<string, string> }
type Color = 'gray' | 'blue' | 'green' | 'orange' | 'red';

const M_STATE: Record<string, [string, Color]> = {
  pending: ['等对方确认', 'orange'], confirmed: ['已结婚', 'green'], denied: ['对方说不是', 'gray'], expired: ['过期作废', 'gray'], revoked: ['平台撤销', 'red'],
};
const R_STATE: Record<string, [string, Color]> = {
  todo: ['还没提现', 'orange'], taken: ['在提现里', 'blue'], hold: ['挂起', 'gray'], void: ['作废', 'red'],
};
const W_STATE: Record<string, [string, Color]> = {
  pending: ['待打款', 'orange'], sent: ['已打款', 'blue'], done: ['已收到', 'green'], dispute: ['说没收到', 'red'], rejected: ['已退回', 'gray'],
};
const DONE_BY: Record<string, string> = { user: '推荐人点的', auto: '7 天自动', admin: '平台结的' };
const CHANNEL = (c: string) => (c.startsWith('apple') ? '苹果内购' : c.startsWith('alipay') ? '支付宝' : c.startsWith('wx') || c.startsWith('wechat') ? '微信支付' : c);
const pct = (bp: number) => `${(bp / 100).toFixed(2).replace(/\.?0+$/, '')}%`;

export function MarryPage({ onChanged }: PageProps) {
  const [tab, setTab] = useState('withdraws');
  const [wStatus, setWStatus] = useState('open');
  const [rStatus, setRStatus] = useState('todo');
  const [mStatus, setMStatus] = useState('confirmed');
  const [who, setWho] = useState('');
  const [q, setQ] = useState('');
  const cfg = useLoad(() => get<Cfg>('/marry/config'), []);
  const rewards = useLoad(() => get<List<RRow>>('/marry/rewards', { status: rStatus === 'all' ? '' : rStatus, who: q, size: 100 }), [rStatus, q]);
  const withdraws = useLoad(() => get<List<WRow>>('/marry/withdraws', { status: wStatus === 'all' ? '' : wStatus, who: q, size: 100 }), [wStatus, q]);
  const marriages = useLoad(() => get<List<MRow>>('/marry/list', { status: mStatus === 'all' ? '' : mStatus, who: q, size: 100 }), [mStatus, q]);
  const changed = () => { withdraws.reload(); rewards.reload(); marriages.reload(); onChanged(); };
  const run = async (fn: () => Promise<unknown>, okText: string) => {
    try { await fn(); toast(okText); changed(); } catch (e) { fail(e); }
  };

  const toggle = async (on: boolean) => {
    if (on && !(await confirmBox('打开「结婚确认和谢媒」？', '打开后：互相喜欢的两个人的聊天页菜单里出现「我们结婚了」；两个人都确认以后可以自愿谢媒（网页、安卓用支付宝付，520 元起；iPhone App 里是苹果内购的五档，要「开关与参数 → iPhone 内购」也开着才出现）；推荐人按比例有奖励，冻结到期后自己提现，由平台人工打款。', { ok: '打开' }))) return;
    if (!on && !(await confirmBox('关掉「结婚确认和谢媒」？', '关掉后所有入口都收起来，不能再发起确认、不能再谢媒。已经确认结婚的照旧不再被推荐；已经记下的奖励还在下面，照常解冻、提现、打款。', { ok: '关掉', danger: true }))) return;
    try { cfg.setData(await put<Cfg>('/marry/config', { on })); toast(on ? '已打开' : '已关掉'); } catch (e) { fail(e); }
  };
  /** A rate kept in basis points, typed as a percentage with up to two decimals (max = the largest percentage allowed) */
  const editFee = async (key: 'feeBpAlipay' | 'feeBpWechat' | 'feeBpApple', title: string, max: number, quick: string[]) => {
    const cur = cfg.data?.[key] ?? 60;
    const v = await askText(title, { body: `填百分数，最多两位小数，0～${max}。比如 0.6 就是 0.6%。改了只管以后付的谢媒，已经算过的奖励不重算。`, initial: String(cur / 100), placeholder: quick[1] ?? '0.6', quick });
    if (v === null) return;
    const n = Number(v);
    const bp = Math.round(n * 100);
    if (!/^\d{1,2}(\.\d{1,2})?$/.test(v.trim()) || !(n >= 0 && n <= max)) return toast(`填 0～${max} 之间的数，最多两位小数`, true);
    try { cfg.setData(await put<Cfg>('/marry/config', { [key]: bp })); toast('已保存'); } catch (e) { fail(e); }
  };
  /** A whole number between min and max (freeze days, the smallest withdrawal) */
  const editInt = async (key: 'freezeDaysAlipay' | 'freezeDaysApple' | 'withdrawMinYuan', title: string, body: string, min: number, max: number, quick: string[]) => {
    const cur = cfg.data?.[key];
    const v = await askText(title, { body, initial: cur === undefined ? '' : String(cur), placeholder: quick[0], quick });
    if (v === null) return;
    const n = Number(v);
    if (!/^\d{1,5}$/.test(v.trim()) || !(n >= min && n <= max)) return toast(`填 ${min}～${max} 之间的整数`, true);
    try { cfg.setData(await put<Cfg>('/marry/config', { [key]: n })); toast('已保存'); } catch (e) { fail(e); }
  };

  const sent = async (w: WRow) => {
    const v = await askText(`已经把 ¥${w.amount} 打给 ${w.user.nickname ?? ''} 了？`, { body: '先扫他的收款码把钱打过去，再点这里。点了以后他会收到「提现已打款」的提醒；他点「收到了」或者 7 天不点，这一笔就结清。', placeholder: '备注（可以不写）：比如 微信转账、单号后四位', ok: '已打款' });
    if (v === null) return;
    await run(() => post(`/marry/withdraws/${w.id}/sent`, { note: v }), '已标成「已打款」');
  };
  const settle = async (w: WRow) => {
    if (!(await confirmBox('把这笔提现结清？', w.status === 'dispute' ? '推荐人说没收到。和他核对清楚、确认钱已经到了再结清。' : '推荐人还没点「收到了」。确认钱已经到了再结清。', { ok: '结清' }))) return;
    await run(() => post(`/marry/withdraws/${w.id}/done`, {}), '已结清');
  };
  const reject = async (w: WRow) => {
    const v = await askText(`退回 ${w.user.nickname ?? ''} 的提现申请（¥${w.amount}）`, { body: '只有还没打款的才能退回。退回以后这些奖励回到「可提现」，他可以重新申请。原因他本人看得到，必须写。', placeholder: '原因（本人看得到）', quick: ['收款码有问题，请重新上传', '核实中，请稍后再申请'], danger: true, ok: '退回' });
    if (v === null) return;
    if (!v.trim()) return toast('退回要写原因', true);
    await run(() => post(`/marry/withdraws/${w.id}/reject`, { reason: v }), '已退回');
  };
  const hold = async (r: RRow, on: boolean) => {
    let reason = '';
    if (on) {
      const v = await askText('挂起这笔奖励', { body: '挂起以后这一笔不能提现，直到恢复。只有还没进提现申请的才能挂起。', placeholder: '原因（只有后台看得到）', quick: ['核实中', '推荐人账号有问题'], ok: '挂起' });
      if (v === null) return;
      reason = v;
    }
    await run(() => post(`/marry/rewards/${r.id}/hold`, { hold: on, reason }), on ? '已挂起' : '已恢复');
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
  const wc = withdraws.data?.counts ?? {};
  const wsums = withdraws.data?.sums ?? {};
  const wrows = withdraws.data?.list ?? [];
  const wcounts = { ...wc, open: (wc.pending ?? 0) + (wc.dispute ?? 0) };
  const mrows = marriages.data?.list ?? [];

  return (
    <Page title="结婚与谢媒" desc="两个人都确认「我们结婚了」以后可以自愿谢媒；推荐人按比例有奖励：先冻结，到期后推荐人自己提现，由平台人工打款。谢媒的每一笔钱在「订单」里看（业务 = 谢媒）。">
      <div className="card">
        <div className="card-hd">开关、通道扣的、冻结和提现</div>
        <div className="card-bd rows">
          <div className="row"><div><b>开放「结婚确认和谢媒」</b><p>关着的时候所有入口都不出现。网页、安卓用支付宝付（520 元起，可以自己填）；iPhone App 里只有苹果内购的五档（520 / 1048 / 1599 / 1999 / 7499，苹果有的价位；现在另外有一个临时的 8 元测试档，所有 iPhone 用户都看得到），还要「开关与参数 → iPhone 内购」开着。</p></div>
            <Switch on={!!c?.on} disabled={!c} onChange={toggle} /></div>
          <div className="row"><div><b>支付宝的手续费率</b><p>算推荐奖励之前先从谢媒里扣掉：奖励 =（付的钱 − 通道扣的）× 推荐人的比例。以你的支付宝商户后台写的费率为准。</p></div>
            <b>{c ? pct(c.feeBpAlipay) : '…'}</b><button className="btn ghost sm" onClick={() => editFee('feeBpAlipay', '支付宝的手续费率', 10, ['0', '0.38', '0.6', '1'])}>改</button></div>
          <div className="row"><div><b>微信支付的手续费率</b><p>预留的：微信支付还没有接，现在用不上。</p></div>
            <b>{c ? pct(c.feeBpWechat) : '…'}</b><button className="btn ghost sm" onClick={() => editFee('feeBpWechat', '微信支付的手续费率', 10, ['0', '0.38', '0.6', '1'])}>改</button></div>
          <div className="row"><div><b>苹果的抽成</b><p>iPhone App 里谢媒走苹果内购，苹果先抽走这一部分。一般是 30%；加入了苹果「小型企业计划」的是 15%。</p></div>
            <b>{c ? pct(c.feeBpApple) : '…'}</b><button className="btn ghost sm" onClick={() => editFee('feeBpApple', '苹果的抽成', 50, ['15', '30'])}>改</button></div>
          <div className="row"><div><b>奖励冻结几天（支付宝付的）</b><p>冻结到期以后推荐人才能提现。改了只管以后付的谢媒。</p></div>
            <b>{c ? c.freezeDaysAlipay + ' 天' : '…'}</b><button className="btn ghost sm" onClick={() => editInt('freezeDaysAlipay', '支付宝付的谢媒，奖励冻结几天', '0～365 的整数，0 就是不冻结。改了只管以后付的谢媒。', 0, 365, ['7', '15', '30'])}>改</button></div>
          <div className="row"><div><b>奖励冻结几天（苹果内购付的）</b><p>苹果可以不问我们就给用户退款，结款也晚，所以冻结得久。退了款的，没提现的奖励自动作废。</p></div>
            <b>{c ? c.freezeDaysApple + ' 天' : '…'}</b><button className="btn ghost sm" onClick={() => editInt('freezeDaysApple', '苹果内购付的谢媒，奖励冻结几天', '0～365 的整数。苹果的退款多数发生在购买后 60 天以内。改了只管以后付的谢媒。', 0, 365, ['60', '90'])}>改</button></div>
          <div className="row"><div><b>最低提现金额</b><p>推荐人可提现的奖励加起来到这个数才能提；一次提走全部可提现的。</p></div>
            <b>{c ? '¥' + c.withdrawMinYuan : '…'}</b><button className="btn ghost sm" onClick={() => editInt('withdrawMinYuan', '最低提现金额（元）', '1～10000 的整数。改了马上生效。', 1, 10000, ['100', '200', '500'])}>改</button></div>
          <div className="row"><div><b>推荐人的比例</b><p>默认 {c?.defaultRate ?? 70}%，在「开关与参数 → 旅行」里改；某个人单独的比例在「用户列表」他的「操作」里改。按付款那一刻的比例算，以后改了不重算。</p></div><b>{c ? c.defaultRate + '%' : '…'}</b></div>
        </div>
      </div>

      <div className="card">
        <div className="bar">
          <Tabs items={[['withdraws', '提现申请'], ['rewards', '推荐奖励'], ['marriages', '结婚记录']]} value={tab} onChange={setTab} counts={{ withdraws: wcounts.open }} />
          <span className="grow" />
          <input className="inp" style={{ width: 190 }} placeholder={tab === 'marriages' ? '某个人的 6 位 ID' : '推荐人的 6 位 ID'} value={who} onChange={(e) => setWho(e.target.value.trim())} onKeyDown={(e) => e.key === 'Enter' && setQ(who)} />
          <button className="btn ghost sm" onClick={() => setQ(who)}>查</button>
          {q && <button className="btn ghost sm" onClick={() => { setWho(''); setQ(''); }}>清掉</button>}
        </div>

        {tab === 'withdraws' && (
          <>
            <div className="bar">
              <Tabs items={[['open', '要处理的'], ['pending', '待打款'], ['dispute', '说没收到'], ['sent', '已打款'], ['done', '已收到'], ['rejected', '已退回'], ['all', '全部']]} value={wStatus} onChange={setWStatus} counts={wcounts} />
              <span className="grow" />
              <small>待打款合计 <b>¥{wsums.pending ?? '0.00'}</b>　已打款 <b>¥{(Number(wsums.sent ?? 0) + Number(wsums.done ?? 0)).toFixed(2)}</b></small>
            </div>
            <table>
              <thead><tr><th>推荐人（收钱的）</th><th>提现</th><th>他的收款码</th><th>状态</th><th /></tr></thead>
              <tbody>
                {wrows.map((w) => {
                  const [label, color] = W_STATE[w.status] ?? [w.status, 'gray'];
                  const hasCode = w.payee.wx || w.payee.ali;
                  const toPay = w.status === 'pending' || w.status === 'dispute';
                  return (
                    <tr key={w.id}>
                      <td><Who u={w.user} sub={w.payee.name ? `收款人显示名：${w.payee.name}` : undefined} /></td>
                      <td className="num"><b style={{ fontSize: 16 }}>¥{w.amount}</b><br /><small>{w.count} 笔奖励 · {fmt(w.createdAt)} 申请</small></td>
                      <td>
                        {toPay && hasCode ? (
                          <div style={{ display: 'flex', gap: 10 }}>
                            {w.payee.wx && <div><small>微信</small><br /><PrivImg path={`/pay/payees/${w.user.id}/img/wx`} size={110} /></div>}
                            {w.payee.ali && <div><small>支付宝</small><br /><PrivImg path={`/pay/payees/${w.user.id}/img/ali`} size={110} /></div>}
                          </div>
                        ) : hasCode ? <span className="muted">有（{[w.payee.wx && '微信', w.payee.ali && '支付宝'].filter(Boolean).join('、')}）</span>
                          : <Tag color="red">没有审核通过的收款码</Tag>}
                      </td>
                      <td>
                        <Tag color={color}>{label}</Tag>
                        {w.status === 'dispute' && <><br /><small>他说：{w.disputeNote || '（没写）'}</small></>}
                        {w.sentAt && <><br /><small>打款 {fmt(w.sentAt)}{w.sentNote ? ` · ${w.sentNote}` : ''}</small></>}
                        {w.status === 'done' && <><br /><small>{fmt(w.doneAt)} · {DONE_BY[w.doneBy] ?? w.doneBy}</small></>}
                        {w.status === 'rejected' && w.rejectReason && <><br /><small>{w.rejectReason}</small></>}
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start' }}>
                          {toPay && <button className="btn sm" disabled={!hasCode} title={hasCode ? '' : '推荐人现在没有审核通过的收款码'} onClick={() => sent(w)}>{w.status === 'dispute' ? '重新打了款' : '已打款'}</button>}
                          {(w.status === 'dispute' || w.status === 'sent') && <button className="btn ghost sm" onClick={() => settle(w)}>结清</button>}
                          {w.status === 'pending' && <button className="btn ghost sm danger" onClick={() => reject(w)}>退回</button>}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <Status loading={withdraws.loading} error={withdraws.error} empty={wrows.length === 0} onRetry={withdraws.reload} />
          </>
        )}

        {tab === 'rewards' && (
          <>
            <div className="bar">
              <Tabs items={[['todo', '还没提现'], ['taken', '在提现里'], ['hold', '挂起'], ['void', '作废'], ['all', '全部']]} value={rStatus} onChange={setRStatus} counts={rc} />
              <span className="grow" />
              <small>还没提现合计 <b>¥{sums.todo ?? '0.00'}</b>　在提现里 <b>¥{sums.taken ?? '0.00'}</b>　作废 <b>¥{sums.void ?? '0.00'}</b></small>
            </div>
            <table>
              <thead><tr><th>推荐人（收钱的）</th><th>奖励</th><th>怎么算的</th><th>状态</th><th /></tr></thead>
              <tbody>
                {rrows.map((r) => {
                  const [label, color] = r.status === 'todo' ? (r.frozen ? ['冻结中', 'orange'] as const : ['可提现', 'green'] as const) : R_STATE[r.status] ?? [r.status, 'gray'];
                  return (
                    <tr key={r.id}>
                      <td><Who u={r.referrer} /></td>
                      <td className="num"><b style={{ fontSize: 16 }}>¥{r.reward}</b><br /><small>{fmt(r.createdAt)}</small></td>
                      <td><small>谢媒的人：{r.payer.nickname ?? ''}（{r.payer.shortId ?? ''}）<br />付 ¥{r.paid}，通道扣 ¥{r.fee}，按 {r.rate}%<br />{r.order ? `${CHANNEL(r.order.channel)} · 订单 ${r.order.orderNo}` : ''}</small></td>
                      <td>
                        <Tag color={color}>{label}</Tag>
                        {r.status === 'todo' && r.availableAt && <><br /><small>{r.frozen ? '冻结到' : '解冻于'} {fmt(r.availableAt)}</small></>}
                        {r.status === 'taken' && <><br /><small>提现申请 #{r.withdrawId}</small></>}
                        {r.holdReason && <><br /><small>{r.holdReason}</small></>}
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start' }}>
                          {r.status === 'todo' && <button className="btn ghost sm" onClick={() => hold(r, true)}>挂起</button>}
                          {r.status === 'hold' && <button className="btn ghost sm" onClick={() => hold(r, false)}>恢复</button>}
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
