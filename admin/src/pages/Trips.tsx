import { useState } from 'react';
import { Brief, Paged, get, post } from '../api';
import { PageProps } from '../App';
import { Page, Pager, Status, Tabs, Tag, Who, askText, confirmBox, fail, fmt, toast, useLoad } from '../ui';

/**
 * 线路审核（照 design/14-admin.html 第 3 组）：三种东西要审——新发布的线路、上架后改过内容的线路、领队改的一句话介绍。
 * 先审后发：通过的那一刻线路才显示，同时自动建好这条线路的群。已经上架的可以下架（违规时用，线路群跟着解散）。
 */
interface Fields {
  title: string; videoUrl: string; coverUrl: string; startDate: string; days: number; gatherPlace: string; price: number; itinerary: string; feeNote: string;
  /** 怎么收钱（支付第 2 步）：none 不在平台上收 | deposit 只收定金 | split 定金 + 尾款 | full 一次付全款；金额是每个人的，元 */
  payMode?: string; deposit?: number; balance?: number;
}
/** 「怎么收钱」说成一句话 */
function payText(f: { payMode?: string; deposit?: number; balance?: number }): string {
  const y = (n?: number) => '¥' + (n ?? 0).toLocaleString('en-US');
  if (f.payMode === 'deposit') return `只收定金 ${y(f.deposit)}`;
  if (f.payMode === 'split') return `定金 ${y(f.deposit)} + 尾款 ${y(f.balance)}`;
  if (f.payMode === 'full') return `一次付全款 ${y(f.balance)}`;
  return '不在平台上收（钱怎么付，领队在群里跟大家说）';
}
interface Trip extends Fields {
  id: string; quota: number; confirmed: number; status: number; rejectReason: string; pending: Partial<Fields> | null; pendingAt: string | null;
  submittedAt: string; reviewedAt: string | null; leader: Brief | null; orders: number; phase: 'open' | 'departed' | 'ended' | null;
}
interface Intro { id: string; shortId: string | null; nickname: string; avatar: string; leaderIntro: string; leaderIntroPending: string | null }
type TripList = Paged<Trip> & { intros: Intro[] };

const CATS: [string, string][] = [['review', '待审核'], ['on', '已上架'], ['rejected', '没通过'], ['off', '已下架'], ['all', '全部']];
const REASONS = ['视频和线路对不上', '行程写得不清楚', '费用包含什么没写清楚', '内容里有联系方式或广告', '出发日期太近，来不及招募'];
const LABELS: [keyof Fields, string][] = [['title', '标题'], ['startDate', '出发日期'], ['days', '天数'], ['gatherPlace', '集合地'], ['price', '起价（元）'], ['itinerary', '行程'], ['feeNote', '费用说明']];

function stateTag(t: Trip) {
  if (t.status === 0) return <Tag color="orange">新发布，等审核</Tag>;
  if (t.status === 2) return <Tag color="red">没通过</Tag>;
  if (t.status === 3) return <Tag>领队下架</Tag>;
  if (t.status === 4) return <Tag color="red">平台下架</Tag>;
  return (
    <>
      {t.phase === 'open' ? <Tag color="green">招募中</Tag> : t.phase === 'departed' ? <Tag color="blue">已出发</Tag> : <Tag>已结束</Tag>}
      {t.pending && <Tag color="orange">改了内容，等审核</Tag>}
    </>
  );
}

export function TripsPage({ query, onChanged }: PageProps) {
  const [cat, setCat] = useState(query.cat || 'review');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const list = useLoad(() => get<TripList>('/trips', { cat, page, size: 20 }), [cat, page]);
  const rows = list.data?.list ?? [];
  const intros = list.data?.intros ?? [];
  const cur = rows.find((t) => t.id === open) ?? null;
  const reload = () => { list.reload(); onChanged(); };

  const reviewIntro = async (u: Intro, pass: boolean) => {
    try { await post(`/users/${u.id}/leader-intro`, { pass }); toast(pass ? '介绍已通过' : '介绍没通过，还是原来那一句'); reload(); } catch (e) { fail(e); }
  };

  return (
    <Page title="线路审核" desc="领队发布的线路要先过审才显示；上架以后改内容也要再审，审核期间用户看到的还是原来那一版。">
      {intros.length > 0 && (
        <div className="card">
          <div className="card-hd">领队的一句话介绍等审核<small>{intros.length} 条</small></div>
          <table>
            <thead><tr><th>领队</th><th>现在显示的</th><th>他新改的</th><th /></tr></thead>
            <tbody>
              {intros.map((u) => (
                <tr key={u.id}>
                  <td><Who u={u} /></td>
                  <td>{u.leaderIntro || <span className="muted">空的</span>}</td>
                  <td>{u.leaderIntroPending || <span className="muted">（清空）</span>}</td>
                  <td className="ops">
                    <button className="btn sm" onClick={() => reviewIntro(u, true)}>通过</button>
                    <button className="btn ghost sm danger" onClick={() => reviewIntro(u, false)}>不通过</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="card">
        <div className="bar"><Tabs items={CATS} value={cat} counts={list.data?.counts} onChange={(c) => { setCat(c); setPage(1); }} /></div>
        <table>
          <thead><tr><th>线路</th><th>领队</th><th>出发</th><th>起价</th><th>名额</th><th>约单</th><th>提交</th><th /></tr></thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.id}>
                <td style={{ maxWidth: 320 }}><b>{t.title}</b><div style={{ marginTop: 4 }}>{stateTag(t)}</div></td>
                <td><Who u={t.leader} /></td>
                <td className="num">{t.startDate}<br /><small>{t.days} 天 · {t.gatherPlace}</small></td>
                <td className="num">¥{t.price}</td>
                <td className="num">{t.confirmed} / {t.quota}</td>
                <td className="num">{t.orders}</td>
                <td className="num">{fmt(t.pendingAt ?? t.submittedAt)}</td>
                <td className="ops"><button className={'btn sm' + (t.status === 0 || t.pending ? '' : ' ghost')} onClick={() => setOpen(t.id)}>{t.status === 0 || t.pending ? '去审' : '看'}</button></td>
              </tr>
            ))}
          </tbody>
        </table>
        <Status loading={list.loading} error={list.error} empty={rows.length === 0} onRetry={list.reload} />
        {list.data && <Pager page={list.data.page} size={list.data.size} total={list.data.total} onPage={setPage} />}
      </div>
      {cur && <TripDrawer t={cur} onClose={() => setOpen(null)} onDone={() => { setOpen(null); reload(); }} />}
    </Page>
  );
}

function TripDrawer({ t, onClose, onDone }: { t: Trip; onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const reviewing = t.status === 0 || (t.status === 1 && !!t.pending);
  /** 上架后改过内容的：显示新的那一版，改了的那几项标出来（原来是什么、现在是什么） */
  const next = t.status === 1 && t.pending ? t.pending : null;
  const val = (k: keyof Fields) => (next && next[k] !== undefined ? next[k] : t[k]);
  const changed = (k: keyof Fields) => !!next && next[k] !== undefined && String(next[k]) !== String(t[k]);
  /** 怎么收钱：改过的那一版里带了就用新的（老版本页面提交的修改里没有这三样，等于没改） */
  const payNow = payText(t);
  const payNext = payText(next && next.payMode !== undefined ? next : t);

  const act = async (fn: () => Promise<unknown>, ok: string) => {
    if (busy) return;
    setBusy(true);
    try { await fn(); toast(ok); onDone(); } catch (e) { fail(e); }
    setBusy(false);
  };
  const pass = async () => {
    if (!(await confirmBox(t.status === 0 ? '通过，上架？' : '通过这次修改？', t.status === 0 ? '通过后线路马上显示，并自动建好这条线路的群（领队是群主）。' : '通过后新内容换上去，群的名字、封面跟着改。'))) return;
    act(async () => {
      const r = await post<{ payKept?: boolean }>(`/trips/${t.id}/review`, { pass: true });
      if (r?.payKept) toast('等审核的这段时间已经有人在这条线路上付过钱：「怎么收钱」保持原来的没有换，其它内容换上去了', true);
    }, '已通过');
  };
  const reject = async () => {
    const why = await askText('不通过的原因', { body: '领队在他的后台看得到这句话。', multiline: true, quick: REASONS, ok: '不通过', danger: true });
    if (why === null) return;
    if (!why) return toast('不通过要写原因', true);
    act(() => post(`/trips/${t.id}/review`, { pass: false, reason: why }), '已退回');
  };
  const off = async () => {
    if (!(await confirmBox('下架这条线路？', '下架后用户看不到它，线路群马上解散（聊天记录还在）。只有违规时才用。', { ok: '下架', danger: true }))) return;
    act(() => post(`/trips/${t.id}/off`), '已下架');
  };

  return (
    <div className="drawer-dim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="drawer">
        <div className="drawer-hd"><h2>{t.title}</h2><button className="btn ghost sm" onClick={onClose}>关闭</button></div>
        <div className="drawer-bd">
          {next && <div className="note">这是上架以后改过的内容。黄色底的是改了的项（划掉的是原来的）。通过之前用户看到的还是原来那一版。</div>}
          {t.status === 2 && t.rejectReason && <div className="note">上次没通过的原因：{t.rejectReason}</div>}
          <div className="card"><div className="card-bd">
            <div style={{ display: 'flex', gap: 14, alignItems: 'center', marginBottom: 14 }}>
              <Who u={t.leader} />
              <span style={{ flex: 1 }} />
              {stateTag(t)}
            </div>
            <div className="media" style={{ marginBottom: 14 }}>
              {String(val('coverUrl') || '') && <a href={String(val('coverUrl'))} target="_blank" rel="noreferrer"><img style={{ width: 120, height: 68 }} src={String(val('coverUrl'))} alt="" /></a>}
              <a className="vid" href={String(val('videoUrl'))} target="_blank" rel="noreferrer">▶ 看带队视频{changed('videoUrl') ? '（换过了）' : ''}</a>
            </div>
            <dl className="kv">
              {LABELS.map(([k, label]) => (
                <div key={k} style={{ display: 'contents' }}>
                  <dt>{label}</dt>
                  <dd className={changed(k) ? 'changed' : ''}>{changed(k) && <s>{String(t[k])}</s>}{String(val(k))}</dd>
                </div>
              ))}
              <dt>怎么收钱</dt>
              <dd className={payNext !== payNow ? 'changed' : ''} data-info="pay">
                {payNext !== payNow && <s>{payNow}</s>}{payNext}
                {payNext !== payText({}) && <><br /><small>用户约单进群以后，扫领队自己的收款码付给领队；钱不经过平台，平台不抽成、也退不了。领队的收款码在「支付 → 收款码审核」里看。</small></>}
              </dd>
              <dt>名额</dt><dd>已定 {t.confirmed} / 共 {t.quota}（领队自己管，不用审）</dd>
              <dt>约单</dt><dd>{t.orders} 人</dd>
              <dt>提交时间</dt><dd>{fmt(t.pendingAt ?? t.submittedAt)}</dd>
            </dl>
          </div></div>
          <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
            {reviewing && <button className="btn" disabled={busy} onClick={pass}>{t.status === 0 ? '通过，上架' : '通过这次修改'}</button>}
            {reviewing && <button className="btn ghost danger" disabled={busy} onClick={reject}>不通过</button>}
            {t.status === 1 && <button className="btn ghost danger" disabled={busy} onClick={off}>下架</button>}
          </div>
        </div>
      </div>
    </div>
  );
}
