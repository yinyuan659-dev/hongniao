import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, reasonOf, uploadBlob } from '../api';
import { AiWalletView, Ic, Nav, Orb, useBack, useToast } from '../hn';
import { useApp } from '../store';
import { Chevron, Confirm, Cover, LeaderAvatar, TripCardData, TripDetail, TripState, openTripGroup, tripDate, useTripLive, yuan } from '../trip';
import { PayItem, PayTag, PayeeMine, QR_NAME, logText, payTime, usePrivImg } from '../trippay';

/**
 * 领队后台（样稿 design/13-travel.html 第 4、5 组）。入口在「我的 → 领队后台」，只有平台设成领队的人看得到。
 *   LeaderHomePage     /leader                  四个数、我的领队页（改介绍）、分享、我的线路
 *   LeaderTripPage     /leader/trip/:id         管一条线路：名额、约单的人、进群、改内容、下架
 *   LeaderOrdersPage   /leader/trip/:id/orders  约单的人
 *   LeaderPublishPage  /leader/publish[?id=]    发布 / 修改线路：默认和 AI 聊，右上角切到表单（兜底）
 */

interface MineTrip extends TripCardData {
  confirmed: number;
  /** reviewing 审核中 | open 招募中 | departed 已出发 | ended 已结束 | rejected 没通过 | off 已下架 */
  state: string;
  rejectReason: string;
  /** 上架以后又改了内容、在等审核 */
  hasPending: boolean;
}
interface MineData {
  rank: number | null; orders30: number; invited: number; rate: number;
  intro: string; introPending: string | null; trips: MineTrip[];
}

/** 平台写的原因后面要接一句话：把原因末尾的标点去掉，由页面统一加句号 */
const why = (s: string) => s.replace(/[。.！!；;，,、\s]+$/, '');

function useMine() {
  const [d, setD] = useState<MineData | null>(null);
  const [err, setErr] = useState('');
  const load = () => api<MineData>('/trip/mine').then((v) => { setD(v); setErr(''); }).catch((e: any) => setErr(e.message || '加载失败'));
  useEffect(() => { void load(); }, []);
  // 审核结果、约单、名额、被取消领队：都重新取
  useTripLive(load);
  return { d, err, load, setD };
}

/** 我的线路上一共有几笔钱在等我确认（按线路分）。有人说付了、我确认了，服务器会推过来，重新数 */
function usePayTodo() {
  const [todo, setTodo] = useState<{ total: number; byTrip: Record<string, number> }>({ total: 0, byTrip: {} });
  const load = () => api<{ total: number; byTrip: Record<string, number> }>('/pay/trip-todo').then(setTodo).catch(() => {});
  useEffect(() => { void load(); }, []);
  useTripLive(load, (e) => e.event === 'pay');
  return todo;
}

/** 领队后台首页 */
export function LeaderHomePage() {
  const nav = useNavigate();
  const back = useBack();
  const me = useApp((s) => s.user);
  const [toast, showToast] = useToast();
  const { d, err, load } = useMine();
  const [intro, setIntro] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const todo = usePayTodo();

  const saveIntro = async () => {
    if (intro === null || busy) return;
    setBusy(true);
    try {
      const r = await api<{ introPending: string | null }>('/trip/intro', { method: 'POST', body: { intro } });
      setIntro(null);
      showToast(r.introPending === null ? '没有改动' : '已提交，平台看过以后显示');
      void load();
    } catch (e: any) {
      showToast(e.message || '没保存成功');
    }
    setBusy(false);
  };

  if (!d) {
    return (
      <div className="hn-page" style={{ background: '#fbf7f5' }}>
        <Nav title="领队后台" onBack={back} />
        <div className="tp-empty">{err || '加载中…'}</div>
      </div>
    );
  }
  return (
    <div className="hn-page" style={{ background: '#fbf7f5' }}>
      {toast}
      <Nav title="领队后台" onBack={back} />
      <div className="hn-scroll" style={{ paddingBottom: 24 }}>
        <div className="tp-g4">
          <div><b>{d.rank ? `第 ${d.rank} 名` : '未上榜'}</b><span>领队排行榜</span></div>
          <div><b>{d.orders30}</b><span>近 30 天约单（人）</span></div>
          <div><b>{d.invited}</b><span>通过我注册（人）</span></div>
          <div><b>{d.rate}%</b><span>推荐奖励比例</span></div>
        </div>
        <div className="tp-wb" style={{ marginTop: 9 }}>
          <div className="tp-li" data-act="intro" onClick={() => setIntro(d.introPending ?? d.intro)}>
            <LeaderAvatar u={{ nickname: me?.nickname ?? '', avatar: me?.avatar ?? '' }} size={38} />
            <div className="hn-grow">
              <b>我的领队页</b>
              <div className="hn-t3 tp-ell" style={{ marginTop: 2 }}>{d.introPending !== null ? `新介绍审核中：${d.introPending || '（清空）'}` : d.intro || '还没写介绍'}</div>
            </div>
            <span className="end">编辑介绍 <Ic n="right" s={14} /></span>
          </div>
          <div className="tp-li" onClick={() => nav('/invite-card')}>
            <Ic n="link" s={18} style={{ color: 'var(--hn-rose)', width: 38 }} />
            <div className="hn-grow"><b>分享链接和海报</b><div className="hn-t3" style={{ marginTop: 2 }}>从这里注册的人，旅行页就是你</div></div>
            <span className="end">去分享 <Ic n="right" s={14} /></span>
          </div>
          <div className="tp-li" onClick={() => me && nav(`/trip/leader/${me.id}`)}>
            <Ic n="eye" s={18} style={{ color: 'var(--hn-rose)', width: 38 }} />
            <div className="hn-grow"><b>看看别人看到的领队页</b></div>
            <span className="end"><Ic n="right" s={14} /></span>
          </div>
          {/* 收款方式（支付第 2 步）：传了收款码、平台审过，才能在线路上选「收定金 / 尾款 / 全款」 */}
          <div className="tp-li" data-act="payee" onClick={() => nav('/payee')}>
            <Ic n="wallet" s={18} style={{ color: 'var(--hn-rose)', width: 38 }} />
            <div className="hn-grow"><b>收款方式</b><div className="hn-t3" style={{ marginTop: 2 }}>你的微信 / 支付宝收款码；钱直接进你自己的账户</div></div>
            <span className="end"><Ic n="right" s={14} /></span>
          </div>
        </div>
        <div className="tp-lab">我的线路<span className="hn-grow" /><span style={{ color: 'var(--hn-rose)', fontWeight: 700, cursor: 'pointer' }} data-act="publish" onClick={() => nav('/leader/publish')}>＋ 发布线路</span></div>
        {d.trips.length > 0 && (
          <div className="tp-wb">
            {d.trips.map((t) => (
              <div key={t.id} className="tp-li" data-mine={t.id} onClick={() => nav(`/leader/trip/${t.id}`)}>
                <Cover url={t.coverUrl} />
                <div className="hn-grow">
                  <b className="tp-ell" style={{ display: 'block' }}>{t.title}</b>
                  <div className="hn-t3 tp-ell" style={{ marginTop: 3 }}>
                    {t.state === 'rejected' ? t.rejectReason || '没通过，改了再提交'
                      : t.state === 'reviewing' ? `${tripDate(t.startDate)}出发 · 平台审核中`
                      : `${tripDate(t.startDate)}出发 · 约单 ${t.orders}${t.state === 'open' ? ` · 剩 ${t.left} 位` : ''}${t.hasPending ? ' · 改动审核中' : ''}`}
                  </div>
                </div>
                {(todo.byTrip[t.id] ?? 0) > 0 && <span className="tp-st wait" data-info="todo">{todo.byTrip[t.id]} 笔等确认</span>}
                <TripState state={t.state} />
              </div>
            ))}
          </div>
        )}
        {d.trips.length === 0 && <div className="tp-empty" style={{ padding: '36px 30px' }}>还没有线路。点右上的「发布线路」，把带队视频发进来、说一句话就行。</div>}
        <div className="hn-t3" style={{ textAlign: 'center', marginTop: 16, lineHeight: 1.7, padding: '0 28px' }}>推荐奖励的钱等「结婚谢媒」上线后才会有，现在只显示比例。</div>
      </div>

      {intro !== null && (
        <div className="hn-dim center" onClick={() => setIntro(null)}>
          <div className="hn-dialog" onClick={(e) => e.stopPropagation()}>
            <div style={{ fontSize: 16.5, fontWeight: 800 }}>一句话介绍</div>
            <div className="hn-t2" style={{ marginTop: 4, fontSize: 12.5 }}>显示在你的领队页和排行榜上。改了以后平台看过才显示。</div>
            <textarea autoFocus maxLength={60} value={intro} placeholder="比如：坦克 300 车队，川西跑了 6 年（最多 60 个字）" style={{ marginTop: 12, minHeight: 96 }} onChange={(e) => setIntro(e.target.value)} />
            <div className="hn-row" style={{ marginTop: 14 }}>
              <button className="hn-btn flat" style={{ height: 44, fontSize: 14.5, flex: 1 }} onClick={() => setIntro(null)}>取消</button>
              <button className="hn-btn" style={{ height: 44, fontSize: 14.5, flex: 1 }} disabled={busy} onClick={saveIntro}>提交</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** 管一条线路 */
export function LeaderTripPage() {
  const { id } = useParams<{ id: string }>();
  const nav = useNavigate();
  const back = useBack();
  const [toast, showToast] = useToast();
  const { d, err, load } = useMine();
  const [confirm, setConfirm] = useState<{ title: string; body: string; ok: string; run: () => void } | null>(null);
  const [quota, setQuota] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const t = d?.trips.find((x) => x.id === id);
  /** 这条线路的收款：几笔等我确认、我确认收到的合计（支付第 2 步） */
  const [pay, setPay] = useState<LeaderPay | null>(null);
  const loadPay = () => api<LeaderPay>(`/pay/trip/${id}/leader`).then(setPay).catch(() => setPay(null));
  useEffect(() => { void loadPay(); }, [id]);
  useTripLive(loadPay, (e) => e.event === 'pay' && (!e.tripId || e.tripId === id));

  const act = async (fn: () => Promise<unknown>, done?: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
      if (done) showToast(done);
      await load();
    } catch (e: any) {
      showToast(e.message || '操作失败');
    }
    setBusy(false);
  };
  const setNum = (body: { quota?: number; confirmed?: number }) => act(() => api(`/trip/mine/${id}/quota`, { method: 'POST', body }));
  const enterGroup = () => act(async () => {
    const det = await api<TripDetail>(`/trip/detail/${id}`);
    if (det.group) openTripGroup(nav, det.group); else showToast('这条线路现在没有群');
  });

  if (!d || !t) {
    return (
      <div className="hn-page" style={{ background: '#fbf7f5' }}>
        <Nav title="线路" onBack={back} />
        <div className="tp-empty">{err || (d ? '没有这条线路' : '加载中…')}</div>
      </div>
    );
  }
  const listed = t.state === 'open' || t.state === 'departed' || t.state === 'ended';
  return (
    <div className="hn-page" style={{ background: '#fbf7f5' }}>
      {toast}
      <Nav title={t.title.split(/[：:]/)[0]} onBack={back} />
      <div className="hn-scroll" style={{ paddingBottom: 24 }}>
        <div className="tp-wb">
          <div className="tp-li" style={{ padding: '12px 13px', cursor: 'default' }}>
            <Cover url={t.coverUrl} style={{ width: 54, height: 54, borderRadius: 13 }} />
            <div className="hn-grow">
              <b style={{ fontSize: 14.5, lineHeight: 1.4, display: 'block' }}>{t.title}</b>
              <div className="hn-t3" style={{ marginTop: 4 }}>{tripDate(t.startDate)}出发 · {yuan(t.price)} / 人起</div>
            </div>
            <TripState state={t.state} />
          </div>
        </div>
        {t.state === 'rejected' && <div className="tp-box" style={{ background: '#fff5f4' }}><h5 style={{ color: '#d92d20' }}>没通过</h5><p>{why(t.rejectReason) || '平台没有写原因'}。改好以后点下面「改线路内容」再提交一次。</p></div>}
        {t.state === 'reviewing' && <div className="tp-box" style={{ background: '#fffaf0' }}><p>平台正在审核。通过以后才会出现在你的领队页上，同时自动建好这条线路的群。</p></div>}
        {t.hasPending && <div className="tp-box" style={{ background: '#fffaf0' }}><p>你改的内容正在审核。通过之前，别人看到的还是原来那一版。</p></div>}
        {listed && t.rejectReason && !t.hasPending && <div className="tp-box" style={{ background: '#fff5f4' }}><p>上次改的内容没通过：{why(t.rejectReason)}。线路照原来的样子在招募。</p></div>}

        {listed && pay && (pay.mode !== 'none' || pay.todo > 0 || pay.paid.length > 0) && (
          <>
            <div className="tp-lab">收款<span className="hn-grow" /><span style={{ color: 'var(--hn-ink3)', fontSize: 12 }}>{pay.text || '现在不在这里收'}</span></div>
            <div className="tp-wb" data-info="pay-block">
              <div className="tp-li" data-act="pay-todo" onClick={() => nav(`/leader/trip/${t.id}/orders`)}>
                <Ic n="bell" s={18} style={{ color: pay.todo > 0 ? '#f59a00' : 'var(--hn-ink3)' }} />
                <div className="hn-grow"><b>{pay.todo > 0 ? `${pay.todo} 笔等你确认` : '没有等你确认的'}</b><div className="hn-t3" style={{ marginTop: 2 }}>有人点了「我付了」，会出现在「约单的人」里</div></div>
                {pay.todo > 0 && <span className="tp-st wait">去确认</span>}
                <Chevron />
              </div>
              <div className="tp-li" style={{ cursor: 'default' }}>
                <Ic n="wallet" s={18} style={{ color: 'var(--hn-rose)' }} />
                <div className="hn-grow"><b>已确认收到</b><div className="hn-t3" style={{ marginTop: 2 }}>{pay.paid.length ? pay.paid.map((x) => `${x.label} ${x.count} 人 ¥${Number(x.amount).toLocaleString('en-US')}`).join(' · ') : '还没有'}</div></div>
              </div>
            </div>
            <div className="hn-t3" style={{ margin: '8px 20px 0', lineHeight: 1.6 }}>这里的金额是你点过「收到了」的合计，只是帮你记账；钱在你自己的微信 / 支付宝里。</div>
          </>
        )}

        {listed && (
          <>
            <div className="tp-lab">名额</div>
            <div className="tp-wb">
              <div className="tp-li" style={{ cursor: 'default' }}>
                <div className="hn-grow"><b>已经定下来的人数</b><div className="hn-t3" style={{ marginTop: 2 }}>总名额 {t.quota}，页面上显示「{t.left > 0 ? `还剩 ${t.left} 位` : '名额已满'}」</div></div>
                <div className="tp-stp">
                  <button data-act="minus" disabled={busy || t.confirmed <= 0} onClick={() => setNum({ confirmed: t.confirmed - 1 })}>−</button>
                  <b data-info="confirmed">{t.confirmed}</b>
                  <button data-act="plus" disabled={busy || t.confirmed >= t.quota} onClick={() => setNum({ confirmed: t.confirmed + 1 })}>＋</button>
                </div>
              </div>
              <div className="tp-li" data-act="orders" onClick={() => nav(`/leader/trip/${t.id}/orders`)}>
                <div className="hn-grow"><b>约单的人</b><div className="hn-t3" style={{ marginTop: 2 }}>{t.orders} 人约过单{pay && pay.mode !== 'none' ? ` · ${pay.rows.filter((r) => r.items.some((i) => i.state === 'paid')).length} 人付了钱` : ''}</div></div>
                <Chevron />
              </div>
            </div>
          </>
        )}

        <div className="tp-lab">这条线路</div>
        <div className="tp-wb">
          {listed && <div className="tp-li" data-act="group" onClick={enterGroup}><Ic n="chat" s={18} style={{ color: 'var(--hn-rose)' }} /><div className="hn-grow"><b>进线路群</b></div><Chevron /></div>}
          {listed && <div className="tp-li" data-act="quota" onClick={() => setQuota(String(t.quota))}><Ic n="users" s={18} style={{ color: 'var(--hn-rose)' }} /><div className="hn-grow"><b>改总名额</b></div><span className="end">{t.quota} 人 <Ic n="right" s={14} /></span></div>}
          {t.state !== 'off' && t.state !== 'departed' && t.state !== 'ended' && (
            <div className="tp-li" data-act="edit" onClick={() => nav(`/leader/publish?id=${t.id}`)}>
              <Ic n="pencil" s={18} style={{ color: 'var(--hn-rose)' }} />
              <div className="hn-grow"><b>改线路内容</b><div className="hn-t3" style={{ marginTop: 2 }}>视频、日期、价格、行程{t.state === 'open' ? '；改了要重新审核' : ''}</div></div>
              <Chevron />
            </div>
          )}
          <div className="tp-li" onClick={() => nav(`/trip/${t.id}`)}><Ic n="eye" s={18} style={{ color: 'var(--hn-rose)' }} /><div className="hn-grow"><b>看看用户看到的样子</b></div><Chevron /></div>
        </div>

        {(t.state === 'open' || t.state === 'reviewing' || t.state === 'rejected') && (
          <>
            <div
              className="tp-red" data-act="off"
              onClick={() => setConfirm(t.state === 'open'
                ? { title: '下架这条线路？', body: `下架后不再出现在列表里，线路群同时解散（之前的聊天记录还能看）。${t.orders > 0 ? `已经有 ${t.orders} 人约单。` : ''}下架了不能恢复，要重新发布。`, ok: '下架', run: () => void act(() => api(`/trip/mine/${t.id}/off`, { method: 'POST' }), '已下架') }
                : { title: '撤回这条线路？', body: '撤回以后不再审核。想发的话重新发布一条。', ok: '撤回', run: () => void act(() => api(`/trip/mine/${t.id}/off`, { method: 'POST' }), '已撤回') })}
            >
              {t.state === 'open' ? '下架这条线路' : '撤回这条线路'}
            </div>
            {t.state === 'open' && <div className="hn-t3" style={{ textAlign: 'center', marginTop: 10, lineHeight: 1.6, padding: '0 24px' }}>下架后不再出现在列表里，线路群同时解散（记录还能看）。</div>}
          </>
        )}
        {t.state === 'departed' && <div className="hn-t3" style={{ textAlign: 'center', marginTop: 16, lineHeight: 1.6, padding: '0 24px' }}>已经出发的线路不能下架、不能改，行程结束后自己变成「已结束」。</div>}
      </div>

      {confirm && <Confirm title={confirm.title} body={confirm.body} ok={confirm.ok} onOk={confirm.run} onClose={() => setConfirm(null)} />}
      {quota !== null && (
        <div className="hn-dim center" onClick={() => setQuota(null)}>
          <div className="hn-dialog" onClick={(e) => e.stopPropagation()}>
            <div style={{ fontSize: 16.5, fontWeight: 800 }}>改总名额</div>
            <div className="hn-t2" style={{ marginTop: 4, fontSize: 12.5 }}>1～200 人，不能比已经定下来的 {t.confirmed} 人少。改名额不用审核。</div>
            <div className="hn-field" style={{ marginTop: 12, boxShadow: 'none', background: '#faf6f6' }}>
              <input autoFocus inputMode="numeric" value={quota} onChange={(e) => setQuota(e.target.value.replace(/\D/g, '').slice(0, 3))} />
            </div>
            <div className="hn-row" style={{ marginTop: 14 }}>
              <button className="hn-btn flat" style={{ height: 44, fontSize: 14.5, flex: 1 }} onClick={() => setQuota(null)}>取消</button>
              <button
                className="hn-btn" style={{ height: 44, fontSize: 14.5, flex: 1 }} disabled={busy || !quota || Number(quota) < Math.max(1, t.confirmed) || Number(quota) > 200}
                onClick={() => { const n = Number(quota); setQuota(null); void setNum({ quota: n }); }}
              >保存</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

interface OrderRow { id: string; nickname: string; avatar: string; gender: number; at: string; inGroup: boolean }
/** 领队看一条线路的收款（后端 trip-pay.service.ts 的 leaderList） */
interface LeaderPayRow { user: { id: string; nickname: string; avatar: string; gender: number }; bookedAt: string | null; inGroup: boolean; items: PayItem[] }
interface LeaderPay {
  tripId: string; title: string; mode: string; text: string;
  /** 等我确认的有几笔 */
  todo: number;
  /** 我点过「收到了」的合计 */
  paid: { biz: string; label: string; count: number; amount: string }[];
  rows: LeaderPayRow[];
}

/** 一个人付到哪一步了，说成一句话 + 右边的小标 */
function payLine(items: PayItem[]): { text: string; cls: string; label: string } | null {
  const live = items.filter((i) => i.order);
  if (!items.length) return null;
  const said = live.find((i) => i.state === 'claimed');
  if (said) return { text: `说付了${said.label} ¥${Number(said.amount).toLocaleString('en-US')} · ${payTime(said.order!.log.filter((l) => l.act === 'claim').pop()?.at ?? said.order!.createdAt)}`, cls: 'wait', label: '等你确认' };
  const hot = live.find((i) => i.state === 'dispute' || i.state === 'denied');
  if (hot) return { text: `${hot.label} ¥${Number(hot.amount).toLocaleString('en-US')} · ${hot.state === 'dispute' ? '对方申请了平台介入' : '你说还没收到'}`, cls: 'no', label: hot.state === 'dispute' ? '平台处理中' : '没收到' };
  const paid = live.filter((i) => i.state === 'paid');
  if (paid.length) {
    const rest = items.filter((i) => i.state !== 'paid');
    return { text: `${paid.map((i) => `${i.label}已收`).join(' · ')}${rest.length ? ` · ${rest.map((i) => `${i.label}还没付`).join(' · ')}` : ''}`, cls: 'on', label: rest.length ? paid[paid.length - 1].label : '付清' };
  }
  return { text: '', cls: 'off', label: '没付' };
}

/** 约单的人（这条线路在这里收钱的话，带上每个人付到哪一步、能在这里点「收到了」） */
export function LeaderOrdersPage() {
  const { id } = useParams<{ id: string }>();
  const nav = useNavigate();
  const back = useBack();
  const [toast, showToast] = useToast();
  const [rows, setRows] = useState<OrderRow[] | null>(null);
  const [pay, setPay] = useState<LeaderPay | null>(null);
  const [err, setErr] = useState('');
  /** 点开的是谁（底下弹出来他的那几笔） */
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<{ title: string; body: string; ok: string; run: () => void } | null>(null);
  const [big, setBig] = useState<string | null>(null);
  const load = () => {
    api<OrderRow[]>(`/trip/mine/${id}/orders`).then(setRows).catch((e: any) => setErr(e.message || '加载失败'));
    api<LeaderPay>(`/pay/trip/${id}/leader`).then(setPay).catch(() => setPay(null));
  };
  useEffect(() => { load(); }, [id]);
  useTripLive(load, (e) => (e.event === 'trip' || e.event === 'pay') && (!e.tripId || e.tripId === id));
  const when = (iso: string) => { const d = new Date(iso); return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

  // 只有「收到了」「还没收到」两个动作。原来还有「我已经退给他了」，2026-12-09 23:59 用户定拿掉：付了就不退
  const act = async (orderNo: string, what: 'confirm' | 'deny', done: string) => {
    if (busy) return;
    setBusy(true);
    try {
      setPay(await api<LeaderPay>(`/pay/trip/order/${orderNo}/${what}`, { method: 'POST' }));
      showToast(done);
      setOpen(null);
    } catch (e: any) {
      showToast(e.message || '没成功');
      load();
    }
    setBusy(false);
  };

  const pmap = new Map((pay?.rows ?? []).map((r) => [r.user.id, r]));
  const paysHere = !!pay && (pay.mode !== 'none' || pay.rows.some((r) => r.items.some((i) => i.order)));
  // 等我确认的排最前（后端的收款列表已经是这个顺序），其余照约单的先后
  const order = pay ? new Map(pay.rows.map((r, i) => [r.user.id, i])) : null;
  const list = rows && paysHere && order ? [...rows].sort((a, b) => (order.get(a.id) ?? 999) - (order.get(b.id) ?? 999)) : rows;
  const cur = open ? pmap.get(open) ?? null : null;
  return (
    <div className="hn-page" style={{ background: '#fbf7f5' }}>
      {toast}
      <Nav title={rows ? `约单的人（${rows.length}）` : '约单的人'} onBack={back} />
      <div className="hn-scroll" style={{ paddingBottom: 24 }}>
        {list && list.length > 0 && (
          <div className="tp-wb">
            {list.map((r) => {
              const line = paysHere ? payLine(pmap.get(r.id)?.items ?? []) : null;
              return (
                <div key={r.id} className="tp-li" data-order={r.id} onClick={() => (line && pmap.get(r.id)?.items.some((i) => i.order) ? setOpen(r.id) : nav(`/u/${r.id}`))}>
                  <div className="hn-meav" style={r.avatar ? { backgroundImage: `url(${r.avatar})` } : undefined} />
                  <div className="hn-grow"><b>{r.nickname}</b><div className="hn-t3 tp-ell" style={{ marginTop: 2 }}>{line?.text || `${when(r.at)} 约的`}{r.inGroup ? '' : ' · 现在不在群里了'}</div></div>
                  {line && <span className={`tp-st ${line.cls}`} data-info="pay-state">{line.label}</span>}
                  <Chevron />
                </div>
              );
            })}
          </div>
        )}
        {rows && rows.length === 0 && <div className="tp-empty">还没有人约单。</div>}
        {!rows && <div className="tp-empty">{err || '加载中…'}</div>}
        <div className="hn-t3" style={{ textAlign: 'center', marginTop: 14, lineHeight: 1.7, padding: '0 28px' }}>{paysHere ? '点付过钱的人，确认收没收到；点别的人看他的相亲画像。' : '点一个人看他的相亲画像。'}要把人移出，到线路群的群资料里操作。</div>
      </div>

      {cur && (
        <div className="hn-dim" onClick={() => setOpen(null)}>
          <div className="hn-sheet" data-info="pay-sheet" onClick={(e) => e.stopPropagation()} style={{ maxHeight: '82%', overflowY: 'auto' }}>
            <div className="tp-hd" />
            <div className="hn-row" style={{ cursor: 'pointer' }} onClick={() => nav(`/u/${cur.user.id}`)}>
              <div className="hn-meav" style={{ width: 42, height: 42, ...(cur.user.avatar ? { backgroundImage: `url(${cur.user.avatar})` } : {}) }} />
              <div className="hn-grow"><div style={{ fontSize: 17, fontWeight: 800 }}>{cur.user.nickname}</div><div className="hn-t3" style={{ marginTop: 2 }}>点这里看他的相亲画像</div></div>
              <Chevron />
            </div>
            {cur.items.filter((i) => i.order).map((it) => {
              const o = it.order!;
              return (
                <div key={o.orderNo} data-item={it.biz} style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--hn-line)' }}>
                  <div className="hn-row"><b style={{ fontSize: 15 }}>{it.label}</b><PayTag state={it.state === 'claimed' ? 'claimed' : it.state} /><span className="hn-grow" /><b style={{ fontSize: 20 }}>¥{Number(it.amount).toLocaleString('en-US')}</b></div>
                  <div className="hn-t3" style={{ marginTop: 4, lineHeight: 1.7 }}>
                    {o.log.filter((l) => l.act !== 'remind').map((l, i) => <div key={i}>{payTime(l.at)} {logText(l, 'leader', '')}{l.note ? `：${l.note}` : ''}</div>)}
                    <div>他选的是{QR_NAME[o.via]}</div>
                  </div>
                  {o.proofs > 0 && (
                    <div className="hn-row" style={{ marginTop: 8, alignItems: 'flex-start' }}>
                      <div className="hn-row" style={{ gap: 6 }}>{Array.from({ length: o.proofs }, (_, i) => <ProofThumb key={i} path={`/pay/trip/order/${o.orderNo}/proof/${i}`} onBig={setBig} />)}</div>
                      <div className="hn-grow" style={{ fontSize: 12.5, lineHeight: 1.6, color: '#4b3d43' }}>点了看大图。<b>以你自己微信 / 支付宝里的到账记录为准</b>，截图只是参考。</div>
                    </div>
                  )}
                  {(it.state === 'claimed' || it.state === 'denied') && (
                    <>
                      <button className="hn-btn" style={{ marginTop: 12, width: '100%', height: 46 }} data-act="confirm" disabled={busy}
                        onClick={() => setConfirm({ title: `收到 ${cur.user.nickname} 的${it.label} ¥${Number(it.amount).toLocaleString('en-US')} 了？`, body: '先看一眼你自己微信 / 支付宝里的到账记录。点了「收到了」不能撤回。', ok: '收到了', run: () => void act(o.orderNo, 'confirm', '已确认收到') })}>收到了</button>
                      {it.state === 'claimed' && <button className="hn-btn flat" style={{ marginTop: 9, width: '100%', height: 44, fontSize: 14.5 }} data-act="deny" disabled={busy} onClick={() => void act(o.orderNo, 'deny', '已告诉他还没收到')}>还没收到</button>}
                    </>
                  )}
                  {it.state === 'dispute' && <div className="hn-t2" style={{ marginTop: 8, lineHeight: 1.6 }}>对方申请了平台介入，这一笔等平台的结论。</div>}
                </div>
              );
            })}
            <div style={{ textAlign: 'center', color: 'var(--hn-ink2)', fontSize: 14, marginTop: 16, cursor: 'pointer' }} onClick={() => setOpen(null)}>关闭</div>
          </div>
        </div>
      )}
      {confirm && <Confirm title={confirm.title} body={confirm.body} ok={confirm.ok} onOk={confirm.run} onClose={() => setConfirm(null)} />}
      {big && <div className="hn-dim center" style={{ zIndex: 120 }} onClick={() => setBig(null)}><img src={big} alt="" style={{ maxWidth: '92%', maxHeight: '86%', borderRadius: 12, background: '#fff' }} /></div>}
    </div>
  );
}

/** 一张付款截图的小图，点了看大图 */
function ProofThumb({ path, onBig }: { path: string; onBig: (url: string) => void }) {
  const { url, err } = usePrivImg(path);
  if (!url) return <div style={{ width: 46, height: 74, borderRadius: 8, background: '#f6f1f2', fontSize: 10, color: 'var(--hn-ink3)', display: 'flex', alignItems: 'center', justifyContent: 'center', textAlign: 'center' }}>{err ? '打不开' : '…'}</div>;
  return <img src={url} alt="" data-info="proof" style={{ width: 46, height: 74, objectFit: 'cover', borderRadius: 8, boxShadow: '0 2px 8px rgba(43,28,34,0.14)', cursor: 'pointer' }} onClick={() => onBig(url)} />;
}

// ---------- 发布 / 修改线路 ----------

/** 表里的各项（没填的是空字符串） */
interface Form { title: string; startDate: string; days: string; gatherPlace: string; price: string; quota: string; itinerary: string; feeNote: string }
const EMPTY: Form = { title: '', startDate: '', days: '', gatherPlace: '', price: '', quota: '', itinerary: '', feeNote: '' };
const KEYS = Object.keys(EMPTY) as (keyof Form)[];
/** AI 认出来的草稿 ↔ 表单 */
const toDraft = (f: Form) => Object.fromEntries(KEYS.map((k) => [k, f[k] === '' ? null : ['days', 'price', 'quota'].includes(k) ? Number(f[k]) : f[k]]));
const fromDraft = (d: Record<string, unknown>): Form => Object.fromEntries(KEYS.map((k) => [k, d?.[k] === null || d?.[k] === undefined ? '' : String(d[k])])) as unknown as Form;

const VIDEO_MAX = 100_000_000;
const VIDEO_MAX_SEC = 180;

/** 读视频多长、取第一帧当封面。读不出来（个别内嵌浏览器）时长当 0、封面是 null，照常能发 */
function probeVideo(file: File): Promise<{ sec: number; cover: Blob | null }> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    let done = false;
    const finish = (cover: Blob | null, why = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const sec = Number.isFinite(v.duration) ? v.duration : 0;
      // 没取到封面不拦着发，但留一句话在控制台（App 里会进日志），好查是哪一步没成
      if (!cover) console.warn(`trip: no cover from video (${why}), duration=${sec}, size=${v.videoWidth}x${v.videoHeight}`);
      try { v.pause(); } catch { /* 没在播 */ }
      URL.revokeObjectURL(url);
      resolve({ sec, cover });
    };
    const timer = setTimeout(() => finish(null, 'timeout'), 8000);
    const grab = () => {
      if (done) return;
      try {
        if (!v.videoWidth || !v.videoHeight) return finish(null, 'no frame size');
        const k = Math.min(1, 720 / v.videoWidth);
        const c = document.createElement('canvas');
        c.width = Math.round(v.videoWidth * k); c.height = Math.round(v.videoHeight * k);
        c.getContext('2d')!.drawImage(v, 0, 0, c.width, c.height);
        c.toBlob((b) => finish(b, 'toBlob gave nothing'), 'image/jpeg', 0.82);
      } catch (e) {
        finish(null, `draw failed: ${e}`);
      }
    };
    v.muted = true; v.playsInline = true; v.preload = 'auto';
    v.onerror = () => finish(null, `video error ${v.error?.code ?? ''} ${v.error?.message ?? ''}`);
    // 手机上的浏览器（包括 App 里的内嵌网页）不播放就不解码画面，等不到 loadeddata：知道时长以后静音播一下逼它解码，拿到画面就停
    v.onloadedmetadata = () => { v.play().catch(() => { /* 不让自动播的话，等 loadeddata 或者超时 */ }); };
    v.onloadeddata = () => { try { v.currentTime = Math.min(0.1, (v.duration || 1) / 2); } catch { grab(); } };
    v.onseeked = grab;
    v.src = url;
  });
}

type ChatItem = { who: 'me' | 'ai'; text: string } | { who: 'video' };

export function LeaderPublishPage() {
  const nav = useNavigate();
  const back = useBack();
  const me = useApp((s) => s.user);
  const [params] = useSearchParams();
  const editId = params.get('id') ?? '';
  const [toast, showToast] = useToast();
  /** 改已有的线路直接进表单；新发布默认和 AI 聊 */
  const [mode, setMode] = useState<'ai' | 'form'>(editId ? 'form' : 'ai');
  const [f, setF] = useState<Form>(EMPTY);
  const [video, setVideo] = useState<{ videoUrl: string; coverUrl: string }>({ videoUrl: '', coverUrl: '' });
  const [progress, setProgress] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(!editId);
  // 和 AI 聊
  const [chat, setChat] = useState<ChatItem[]>([{ who: 'ai', text: '把带队视频发进来（点左下角的加号），再用一句话说说这条线路：去哪、几天、哪天出发、多少钱、收几个人。' }]);
  const [said, setSaid] = useState('');
  const [thinking, setThinking] = useState(false);
  const [missing, setMissing] = useState<string[] | null>(null);
  const [wallet, setWallet] = useState<{ start: number; now: number } | null>(null);
  /** 怎么收钱（支付第 2 步）：none 不在这里收 | deposit 只收定金 | split 定金 + 尾款 | full 一次付全款；金额是每个人的 */
  const [pm, setPm] = useState<{ mode: string; deposit: string; balance: string }>({ mode: 'none', deposit: '', balance: '' });
  /** 我有没有平台审过的收款码：没有的话只能选「不在这里收」 */
  const [hasCode, setHasCode] = useState<boolean | null>(null);
  useEffect(() => { api<PayeeMine>('/payee').then((p) => setHasCode(p.wx.hasCode || p.ali.hasCode)).catch(() => setHasCode(false)); }, []);
  const fileRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  // 改已有的线路：把现在的内容填进表单
  useEffect(() => {
    if (!editId) return;
    api<TripDetail>(`/trip/detail/${editId}`).then((t) => {
      setF({ title: t.title, startDate: t.startDate, days: String(t.days), gatherPlace: t.gatherPlace, price: String(t.price), quota: String(t.quota), itinerary: t.itinerary, feeNote: t.feeNote });
      setVideo({ videoUrl: t.videoUrl, coverUrl: t.coverUrl });
      if (t.pay) setPm({ mode: t.pay.mode, deposit: t.pay.deposit ? String(t.pay.deposit) : '', balance: t.pay.balance ? String(t.pay.balance) : '' });
      setLoaded(true);
    }).catch((e: any) => { showToast(e.message || '打不开这条线路'); setLoaded(true); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editId]);
  const loadWallet = () => api<AiWalletView>('/ai-wallet').then((w) => setWallet((p) => ({ start: p?.start ?? w.balanceMicro, now: w.balanceMicro }))).catch(() => {});
  useEffect(() => { if (mode === 'ai') void loadWallet(); }, [mode]);
  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [chat.length, thinking, missing]);

  const pickVideo = async (file: File | undefined) => {
    if (!file || progress !== null) return;
    if (!/^video\/(mp4|quicktime)$/.test(file.type)) return showToast('请选 MP4 或 MOV 格式的视频');
    if (file.size > VIDEO_MAX) return showToast('视频最大 100MB，选一个小一点的');
    setProgress(0);
    try {
      const { sec, cover } = await probeVideo(file);
      if (sec > VIDEO_MAX_SEC + 1) { setProgress(null); return showToast('视频最长 3 分钟，剪短一点再发'); }
      const videoUrl = await uploadBlob('video', file, file.name, (p) => setProgress(p));
      let coverUrl = '';
      if (cover) coverUrl = await uploadBlob('image', cover, 'cover.jpg').catch((e: any) => { console.warn(`trip: cover upload failed: ${e?.message}`); return ''; });
      setVideo({ videoUrl, coverUrl });
      if (mode === 'ai') setChat((c) => [...c.filter((x) => x.who !== 'video'), { who: 'video' }]);
    } catch (e: any) {
      showToast(e.message || '视频没传上去，再试一次');
    }
    setProgress(null);
  };

  /** AI 用不了（没牵豆也没 Key、Key 失效、模型服务不通）：改成自己填，已经认出来的带过去 */
  const fallToForm = (why: string) => { showToast(why); setMode('form'); };

  const say = async () => {
    const text = said.trim();
    if (!text || thinking) return;
    setSaid('');
    setChat((c) => [...c, { who: 'me', text }]);
    setThinking(true);
    try {
      const r = await api<{ draft: Record<string, unknown>; missing: string[]; reply: string }>('/trip/ai', { method: 'POST', body: { text, draft: toDraft(f) } });
      setF(fromDraft(r.draft));
      setMissing(r.missing);
      setChat((c) => [...c, { who: 'ai', text: r.missing.length === 0 && !video.videoUrl ? '各项都齐了，还差带队视频：点左下角的加号选一个。' : r.reply }]);
      void loadWallet();
    } catch (e: any) {
      const reason = reasonOf(e);
      if (reason === 'no_balance') fallToForm('牵豆不够了，改成自己填（不花牵豆）');
      else if (reason === 'need_key' || reason === 'key_invalid' || reason === 'key_no_balance') fallToForm('你的 Key 现在用不了，改成自己填');
      else if (reason === 'ai_down') fallToForm('AI 暂时没反应，改成自己填');
      else { setChat((c) => [...c, { who: 'ai', text: e.message || '我这边出了点问题，再说一次，或者点右上角「自己填」。' }]); }
    }
    setThinking(false);
  };

  const ready = KEYS.every((k) => f[k] !== '') && !!video.videoUrl;
  const submit = async () => {
    if (busy) return;
    if (!video.videoUrl) return showToast('先选带队视频');
    const lack = KEYS.find((k) => f[k].trim() === '');
    if (lack) return showToast(`还没填：${{ title: '标题', startDate: '出发日期', days: '天数', gatherPlace: '集合地', price: '价格', quota: '名额', itinerary: '行程', feeNote: '费用' }[lack]}`);
    if ((pm.mode === 'deposit' || pm.mode === 'split') && !(Number(pm.deposit) >= 1)) return showToast('还没填：定金多少元');
    if (pm.mode === 'split' && !(Number(pm.balance) >= 1)) return showToast('还没填：尾款多少元');
    if (pm.mode === 'full' && !(Number(pm.balance) >= 1)) return showToast('还没填：全款多少元');
    setBusy(true);
    try {
      const body = { ...f, days: Number(f.days), price: Number(f.price), quota: Number(f.quota), ...video, payMode: pm.mode, deposit: Number(pm.deposit) || 0, balance: Number(pm.balance) || 0 };
      const r = editId
        ? await api<{ pending: boolean }>(`/trip/mine/${editId}/update`, { method: 'POST', body })
        : await api<{ id: string }>('/trip/create', { method: 'POST', body });
      showToast((r as { pending?: boolean }).pending ? '已提交。审核通过之前，别人看到的还是原来那一版' : '已提交，平台审核通过后上架');
      setTimeout(() => nav('/leader', { replace: true }), 900);
    } catch (e: any) {
      showToast(e.message || '没提交成功');
      setBusy(false);
    }
  };

  const set = (k: keyof Form, v: string) => setF((p) => ({ ...p, [k]: v }));
  const tomorrow = new Date(Date.now() + 86400_000 + 8 * 3600_000).toISOString().slice(0, 10);
  const used = wallet ? Math.max(0, wallet.start - wallet.now) / 1_000_000 : 0;
  const fileInput = <input ref={fileRef} type="file" accept="video/mp4,video/quicktime" style={{ display: 'none' }} onChange={(e) => { void pickVideo(e.target.files?.[0]); e.target.value = ''; }} />;

  if (mode === 'ai') {
    return (
      <div className="hn-page">
        {toast}
        <Nav title="发布线路" badge="人工智能" onBack={back} right={<span className="tp-swt" data-act="to-form" onClick={() => setMode('form')}>自己填</span>} />
        <div className="hn-scroll hn-chat">
          {chat.map((m, i) => m.who === 'video' ? (
            <div key={i} className="hn-br me" style={{ marginBottom: 8 }}><Cover url={video.coverUrl} className="tp-vmsg"><span className="tp-play" style={{ width: 34, height: 34, top: '50%' }} /></Cover><div style={{ width: 38, flexShrink: 0 }} /></div>
          ) : m.who === 'me' ? (
            <div key={i} className="hn-br me"><div className="hn-bb me">{m.text}</div><div className="hn-meav" style={me?.avatar ? { backgroundImage: `url(${me.avatar})` } : undefined} /></div>
          ) : (
            <div key={i} className="hn-br"><Orb /><div className="hn-bb ai">{m.text}</div></div>
          ))}
          {thinking && <div className="hn-br"><Orb /><div className="hn-bb ai" style={{ color: 'var(--hn-ink3)' }}>正在认…</div></div>}
          {progress !== null && <div className="hn-t3" style={{ textAlign: 'center', marginBottom: 12 }}>视频上传中 {Math.round(progress * 100)}%</div>}
          {missing !== null && missing.length === 0 && video.videoUrl && !thinking && (
            <div className="hn-br"><Orb /><div className="tp-pv" data-info="preview">
              <div className="hn-row" style={{ gap: 9 }}><Cover url={video.coverUrl} style={{ width: 40, height: 40, borderRadius: 10, flexShrink: 0 }} /><b style={{ fontSize: 14, lineHeight: 1.4 }}>{f.title}</b></div>
              <div className="tp-kv"><span>出发</span>{tripDate(f.startDate)} · {f.days} 天 · {f.gatherPlace}集合</div>
              <div className="tp-kv"><span>价格</span>{yuan(Number(f.price))} / 人起 · 名额 {f.quota} 人</div>
              <div className="tp-kv"><span>行程</span>{f.itinerary}</div>
              <div className="tp-kv"><span>费用</span>{f.feeNote}</div>
              <div className="tp-kv"><span>收钱</span>{pm.mode === 'none' ? '不在这里收（钱怎么付在群里说）' : pm.mode === 'deposit' ? `只收定金 ¥${pm.deposit}` : pm.mode === 'split' ? `定金 ¥${pm.deposit} + 尾款 ¥${pm.balance}` : `一次付全款 ¥${pm.balance}`}</div>
              <div className="hn-t3" style={{ marginTop: 7, lineHeight: 1.5 }}>都对就点「提交审核」。要改直接跟我说，比如「价格改成 4200」。要在这里收定金 / 尾款，点「自己再改改」，在最下面选。</div>
            </div></div>
          )}
          <div ref={endRef} />
        </div>
        <div className="hn-dock">
          {ready && missing !== null && missing.length === 0 && (
            <div className="hn-row" style={{ marginBottom: 2 }}>
              <button className="hn-btn ghost" style={{ flex: 1, height: 46, fontSize: 15 }} onClick={() => setMode('form')}>自己再改改</button>
              <button className="hn-btn" style={{ flex: 1.5, height: 46, fontSize: 15 }} data-act="submit" disabled={busy} onClick={submit}>提交审核</button>
            </div>
          )}
          <div className="hn-ibar">
            <button className="hn-send" style={{ background: '#fff', color: 'var(--hn-rose)', boxShadow: '0 4px 16px rgba(43,28,34,0.07)' }} disabled={progress !== null} data-act="pick-video" onClick={() => fileRef.current?.click()}><Ic n={video.videoUrl ? 'video' : 'plus'} s={20} /></button>
            <input value={said} placeholder="说说这条线路…" onChange={(e) => setSaid(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && say()} />
            <button className="hn-send" disabled={!said.trim() || thinking} data-act="say" onClick={say}><Ic n="up" s={20} /></button>
          </div>
          {wallet && <div className="hn-cost" onClick={() => nav('/ai-fee')}>这次 AI 用了 <b>{used < 0.01 && used > 0 ? '不到 0.01' : used.toFixed(2)} 牵豆</b> · 还剩 <b>{(wallet.now / 1_000_000).toFixed(2)}</b> <Ic n="right" s={12} /></div>}
        </div>
        {fileInput}
      </div>
    );
  }

  return (
    <div className="hn-page" style={{ background: '#fbf7f5' }}>
      {toast}
      <Nav title={editId ? '改线路内容' : '发布线路'} onBack={back} right={editId ? undefined : <span className="tp-swt" data-act="to-ai" onClick={() => setMode('ai')}>AI 帮我填</span>} />
      {!loaded ? <div className="tp-empty">加载中…</div> : (
        <>
          <div className="hn-scroll" style={{ paddingBottom: 16 }}>
            {video.videoUrl ? (
              <Cover url={video.coverUrl} className="tp-up shade"><span className="tp-play" style={{ width: 38, height: 38, top: '50%' }} /><span className="tip" onClick={() => fileRef.current?.click()}>带队视频 · 点了换一个</span>{progress !== null && <span className="tp-prog" style={{ width: `${progress * 100}%` }} />}</Cover>
            ) : (
              <div className="tp-up none" data-act="pick-video" onClick={() => fileRef.current?.click()}>
                <Ic n="video" s={22} />{progress !== null ? `上传中 ${Math.round(progress * 100)}%` : '选带队视频（MP4 / MOV，最长 3 分钟、最大 100MB）'}
                {progress !== null && <span className="tp-prog" style={{ width: `${progress * 100}%` }} />}
              </div>
            )}
            <div className="tp-fld"><span>标题</span><input data-f="title" maxLength={40} value={f.title} placeholder="去哪、几天，比如：川西环线 7 天" onChange={(e) => set('title', e.target.value)} /></div>
            <div className="tp-f2">
              <div className="tp-fld"><span style={{ width: 40 }}>出发</span><input data-f="startDate" type="date" min={tomorrow} value={f.startDate} onChange={(e) => set('startDate', e.target.value)} /></div>
              <div className="tp-fld" style={{ flex: 0.62 }}><span style={{ width: 40 }}>天数</span><input data-f="days" inputMode="numeric" value={f.days} placeholder="7" onChange={(e) => set('days', e.target.value.replace(/\D/g, '').slice(0, 2))} /></div>
            </div>
            <div className="tp-fld"><span>集合地</span><input data-f="gatherPlace" maxLength={30} value={f.gatherPlace} placeholder="城市或具体地点" onChange={(e) => set('gatherPlace', e.target.value)} /></div>
            <div className="tp-f2">
              <div className="tp-fld"><span style={{ width: 40 }}>价格</span><input data-f="price" inputMode="numeric" value={f.price} placeholder="每人起价（元）" onChange={(e) => set('price', e.target.value.replace(/\D/g, '').slice(0, 6))} /></div>
              <div className="tp-fld" style={{ flex: 0.62 }}><span style={{ width: 40 }}>名额</span><input data-f="quota" inputMode="numeric" value={f.quota} placeholder="14" onChange={(e) => set('quota', e.target.value.replace(/\D/g, '').slice(0, 3))} /></div>
            </div>
            <div className="tp-fld ta"><span>行程</span><textarea data-f="itinerary" rows={4} maxLength={1000} value={f.itinerary} placeholder={'每天大概去哪，一段一行\n第 1 天 成都 → 康定\n第 2–3 天 稻城亚丁'} onChange={(e) => set('itinerary', e.target.value)} /></div>
            <div className="tp-fld ta"><span>费用</span><textarea data-f="feeNote" rows={3} maxLength={500} value={f.feeNote} placeholder="包含什么、不包含什么。比如：含车辆和住宿；不含餐费、门票" onChange={(e) => set('feeNote', e.target.value)} /></div>
            {/* 怎么收钱（支付第 2 步，样稿 design/17-trip-pay.html 第 2 组）：钱是用户扫领队自己的收款码付的，平台不经手 */}
            <div className="tp-lab" style={{ marginTop: 6 }}>怎么收钱</div>
            <div className="tp-wb" data-info="pay-modes">
              {([['none', '不在这里收', '和以前一样：钱怎么付，在群里跟大家说'], ['deposit', '只收定金', '尾款出发时当面收，或者在群里另说'], ['split', '定金 + 尾款', '两笔都在这里付、在这里确认'], ['full', '一次付全款', '']] as const).map(([m, name, sub]) => {
                const off = m !== 'none' && hasCode === false;
                return (
                  <div key={m} className="tp-li" data-mode={m} style={{ opacity: off ? 0.45 : 1 }} onClick={() => (off ? showToast('先设置收款方式，等平台审核通过') : setPm((p) => ({ ...p, mode: m })))}>
                    <span style={{ width: 18, height: 18, borderRadius: 9, flexShrink: 0, border: pm.mode === m ? '5px solid var(--hn-rose)' : '1.5px solid #d9cdd1' }} />
                    <div className="hn-grow"><b style={{ fontWeight: pm.mode === m ? 700 : 500 }}>{name}</b>{sub && <div className="hn-t3" style={{ marginTop: 2 }}>{sub}</div>}</div>
                  </div>
                );
              })}
            </div>
            {pm.mode !== 'none' && (
              <div className="tp-f2" style={{ marginTop: 9 }}>
                {pm.mode !== 'full' && <div className="tp-fld"><span style={{ width: 40 }}>定金</span><input data-f="deposit" inputMode="numeric" value={pm.deposit} placeholder="每人（元）" onChange={(e) => setPm((p) => ({ ...p, deposit: e.target.value.replace(/\D/g, '').slice(0, 5) }))} /></div>}
                {pm.mode !== 'deposit' && <div className="tp-fld"><span style={{ width: 40 }}>{pm.mode === 'full' ? '全款' : '尾款'}</span><input data-f="balance" inputMode="numeric" value={pm.balance} placeholder="每人（元）" onChange={(e) => setPm((p) => ({ ...p, balance: e.target.value.replace(/\D/g, '').slice(0, 5) }))} /></div>}
              </div>
            )}
            {pm.mode !== 'none' && <div className="hn-t3" style={{ margin: '0 28px 8px', lineHeight: 1.6 }}>用户约单进群以后才能付；钱直接付到你的收款码，你点「收到了」才算数。有人付过钱以后，这一段不能再改。</div>}
            {hasCode === false && (
              <div className="tp-box" style={{ background: '#fff4d9', boxShadow: 'none', marginTop: 4, cursor: 'pointer' }} data-act="go-payee" onClick={() => nav('/payee')}>
                <p style={{ color: '#8a5300' }}>你还没有审核通过的收款码，现在只能选「不在这里收」。<b style={{ color: '#b54708' }}>去设置收款方式 ›</b></p>
              </div>
            )}
            <div className="hn-t3" style={{ margin: '2px 28px 0', lineHeight: 1.6 }}>
              {editId ? '改了以后平台要重新审核；已经上架的线路，审核通过之前别人看到的还是原来那一版。' : '提交后平台审核，通过了才会出现在你的领队页上，同时自动建好这条线路的群。'}线路里不要留电话、微信、网址。
            </div>
          </div>
          <div className="hn-dock"><button className="hn-btn" style={{ width: '100%' }} data-act="submit" disabled={busy || progress !== null} onClick={submit}>{busy ? '正在提交…' : '提交审核'}</button></div>
        </>
      )}
      {fileInput}
    </div>
  );
}
