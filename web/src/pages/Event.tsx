import { MutableRefObject, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, reasonOf } from '../api';
import { hnNative, inNativeApp, openMap, openNativeH5 } from '../bridge';
import { CityPickerSheet } from '../components/CityPicker';
import { Ic, KycFeeLine, Nav, useBack, useToast } from '../hn';
import { useApp } from '../store';
import { Chevron, Confirm } from '../trip';
import { wsManager } from '../ws';
import {
  EVENT_KINDS, EventBtn, EventCard, EventCardData, EventDetail, EventStateTag, agoText, feeLine, feeSheet, feeTag, groupEndText, kmText, locAsked, locGranted,
  markLocAsked, openEventGroup, placeLine, reportBrowserLocation, useEventLive, useNoticeSummary, whenFull, whenShort,
} from '../event';

/**
 * 同城相亲活动给用户看的四页（样稿 design/15-event.html 第 1、2、4、5、6 组）：
 *   EventTab           大厅里的「相亲活动」tab：附近的 / 我参加的 / 我发起的
 *   EventDetailPage    /event/:id        活动详情：底下「参与」→ 先弹一层说明 → 进活动群；发起人自己看多出「管理」
 *   EventNoticesPage   /event/notices    活动提醒（消息页那一行、大厅的小铃铛点进来）
 *   EventSettingsPage  /event/settings   提醒设置
 * 发起活动、改时间地点说明在 pages/EventPublish.tsx。
 */

type Sub = 'near' | 'joined' | 'mine';
interface ListData { tab: Sub; city: string; hasLoc: boolean; list: EventCardData[] }

const SUB_KEY = 'hn_event_sub';
/** 「附近的」看的是哪个城市（没选过 = 我资料里的城市）。发起活动时查地点也先在这个城市里找 */
export const EVENT_CITY_KEY = 'hn_event_city';
const saved = (k: string) => { try { return sessionStorage.getItem(k) ?? ''; } catch { return ''; } };
const save = (k: string, v: string) => { try { sessionStorage.setItem(k, v); } catch { /* 存不了就算了 */ } };

const SUBS: [Sub, string][] = [['near', '附近的'], ['joined', '我参加的'], ['mine', '我发起的']];

/**
 * 大厅「相亲活动」tab。
 *   reloadRef  把「重新取一次」的函数交给外面（大厅的下拉刷新、再点一下 tab 用）
 *   corner     大厅顶上那一行最右边留的位置：城市和小铃铛画在那里
 */
export function EventTab({ reloadRef, corner }: { reloadRef?: MutableRefObject<(() => Promise<unknown>) | null>; corner: HTMLElement | null }) {
  const nav = useNavigate();
  const me = useApp((s) => s.user);
  const [toast, showToast] = useToast();
  const [sub, setSubState] = useState<Sub>(() => (SUBS.some((x) => x[0] === saved(SUB_KEY)) ? (saved(SUB_KEY) as Sub) : 'near'));
  const [city, setCity] = useState(() => saved(EVENT_CITY_KEY));
  const [d, setD] = useState<ListData | null>(null);
  const [err, setErr] = useState('');
  const [picking, setPicking] = useState(false);
  const [locating, setLocating] = useState(false);
  const notice = useNoticeSummary();
  const native = inNativeApp();
  /** 只认最后一次发出去的请求（连着换标签、换城市时，先发的可能后回来） */
  const seq = useRef(0);

  const load = () => {
    const n = ++seq.current;
    return api<ListData>(`/event/list?tab=${sub}${sub === 'near' && city ? `&city=${encodeURIComponent(city)}` : ''}`)
      .then((v) => { if (n === seq.current) { setD(v); setErr(''); } })
      .catch((e: any) => { if (n === seq.current) setErr(e.message || '加载失败'); });
  };
  useEffect(() => { setD(null); void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [sub, city]);
  // 「附近的」只关心这个城市的、和已经在列表里的；另外两个标签是我自己的活动，有变化都重新取
  useEventLive(load, (e) => sub !== 'near' || !d || e.city === d.city || d.list.some((x) => x.id === e.eventId));
  useEffect(() => {
    if (!reloadRef) return;
    reloadRef.current = load;
    return () => { reloadRef.current = null; };
  });

  /** 取浏览器的定位报给服务器，成了就重新取列表（卡片上出现「几 km」） */
  const locate = async (manual: boolean) => {
    if (locating) return;
    setLocating(true);
    const ok = await reportBrowserLocation();
    setLocating(false);
    if (ok) void load();
    else if (manual) showToast('没拿到位置。在浏览器的设置里允许这个网站用定位，再点一次');
  };
  // 浏览器里的网页版不像 App 那样每分钟报位置：已经允许过定位的，进来悄悄更新一次；没允许过、服务器又不知道我在哪的，主动问一次（只问一次）
  const tried = useRef(false);
  const hasLoc = d?.hasLoc;
  useEffect(() => {
    if (native || tried.current || hasLoc === undefined) return;
    tried.current = true;
    void locGranted().then((granted) => {
      if (granted) return locate(false);
      if (!hasLoc && !locAsked()) { markLocAsked(); return locate(false); }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasLoc, native]);

  const setSub = (v: Sub) => { setSubState(v); save(SUB_KEY, v); };
  const open = (e: EventCardData) => nav(`/event/${e.id}`);
  const onBtn = (e: EventCardData) => {
    if ((e.btn === 'joined' || e.btn === 'owner') && e.group?.conversationId) return openEventGroup(nav, e.group);
    // 「参与」：进详情，在那里弹说明
    nav(`/event/${e.id}${e.btn === 'join' ? '?ask=1' : ''}`);
  };

  const shownCity = sub === 'near' ? d?.city || city : city || me?.cityName || '';
  const empty = sub === 'near'
    ? (d?.city ? `${d.city}现在没有还没开始的活动。\n点右下角「发起活动」办一个。` : '先在右上角选一个城市。')
    : sub === 'joined' ? '你还没有参加活动。\n到「附近的」看看。' : '你还没有发起过活动。\n点右下角「发起活动」办一个。';

  return (
    <>
      {toast}
      {corner && createPortal(
        <>
          <b data-act="event-city" onClick={() => setPicking(true)}>{shownCity || '选城市'} ▾</b>
          <div className="ev-bell" data-act="event-bell" onClick={() => nav('/event/notices')}><Ic n="bell" s={19} />{!!notice?.unread && <em data-info="bell-dot" />}</div>
        </>,
        corner,
      )}
      <div className="ev-sub">
        {SUBS.map(([k, label]) => <span key={k} className={sub === k ? 'on' : ''} data-sub={k} onClick={() => (k === sub ? void load() : setSub(k))}>{label}</span>)}
      </div>
      {/* 不知道我在哪：活动照样都看得到，只是卡片上不写「几 km」 */}
      {d && !d.hasLoc && sub === 'near' && (
        <div className="ev-hint" data-info="no-loc">
          <Ic n="pin" s={15} />
          <span>{native ? '在手机的设置里允许一线牵用定位，能看到每个活动离你多远' : '打开定位，能看到每个活动离你多远'}</span>
          {!native && <b data-act="locate" onClick={() => locate(true)}>{locating ? '定位中…' : '打开 ›'}</b>}
        </div>
      )}
      {err && d && <div className="hn-t3" data-info="refresh-failed" style={{ textAlign: 'center', padding: '2px 20px 8px', color: '#d92d20' }}>没刷新成功：{err}</div>}
      {!d && <div className="tp-empty">{err || '加载中…'}</div>}
      {d?.list.map((e) => <EventCard key={e.id} e={e} mode={sub === 'near' ? 'near' : 'mine'} gender={me?.gender} onOpen={() => open(e)} onBtn={() => onBtn(e)} />)}
      {d && d.list.length === 0 && <div className="tp-empty" style={{ padding: '56px 30px', whiteSpace: 'pre-line' }}>{empty}</div>}
      {picking && <CityPickerSheet current={shownCity} onClose={() => setPicking(false)} onSelect={(c) => { setPicking(false); setCity(c); save(EVENT_CITY_KEY, c); if (sub !== 'near') setSub('near'); }} />}
    </>
  );
}

// ---------- 活动详情 ----------

const REPORT_REASONS = ['借活动推销、拉人', '向参与的人收钱、要转账', '色情低俗', '骚扰、辱骂', '线下不安全', '其他'];

/** 举报这个活动：选原因 → 提交（选「其他」要写一句） */
function EventReportSheet({ eventId, onClose, onDone }: { eventId: string; onClose: () => void; onDone: (tip: string) => void }) {
  const [other, setOther] = useState(false);
  const [text, setText] = useState('');
  const submit = async (reason: string) => {
    try {
      const r = await api<{ duplicated?: boolean }>(`/event/detail/${eventId}/report`, { method: 'POST', body: { reason } });
      onDone(r?.duplicated ? '你已经举报过了，平台正在核实' : '举报已提交，平台会尽快核实');
    } catch (e: any) {
      onDone(e.message || '没提交成功');
    }
    onClose();
  };
  return (
    <div className="hn-dim" onClick={onClose}>
      <div className="hn-sheet" onClick={(e) => e.stopPropagation()} style={{ paddingTop: 18 }}>
        <div style={{ fontSize: 17, fontWeight: 800 }}>举报这个活动</div>
        <div className="hn-t2" style={{ marginTop: 4 }}>发起人不会知道是你举报的。核实后平台会下架活动。</div>
        {!other ? (
          <div style={{ marginTop: 10 }}>
            {REPORT_REASONS.map((r) => (
              <div key={r} className="hn-lr" style={{ padding: 0, borderBottom: '1px solid var(--hn-line)' }} data-reason={r} onClick={() => (r === '其他' ? setOther(true) : submit(r))}>
                {r}<Ic n="right" style={{ marginLeft: 'auto', color: 'var(--hn-ink3)' }} />
              </div>
            ))}
          </div>
        ) : (
          <>
            <textarea autoFocus maxLength={200} value={text} placeholder="说说是什么情况" style={{ width: '100%', minHeight: 88, border: 'none', outline: 'none', resize: 'none', borderRadius: 16, background: '#faf6f6', padding: '12px 14px', fontSize: 15, lineHeight: 1.6, fontFamily: 'inherit', color: 'var(--hn-ink)', marginTop: 12 }} onChange={(e) => setText(e.target.value)} />
            <button className="hn-btn" style={{ marginTop: 12, height: 46, fontSize: 15 }} disabled={!text.trim()} onClick={() => submit(`其他：${text.trim()}`)}>提交</button>
          </>
        )}
        <button className="hn-btn flat" style={{ marginTop: 12, height: 46, fontSize: 15 }} onClick={onClose}>取消</button>
      </div>
    </div>
  );
}

/** 底下那一条：按钮上写什么、左边两行小字写什么 */
function dockOf(d: EventDetail, gender?: number): { label: string; cls: string; hint: [string, string] } {
  const side = gender === 1 ? '男生' : gender === 2 ? '女生' : '';
  const gone = d.group && d.group.status !== 0 ? '群聊已解散，记录还能看' : '';
  const b: EventBtn = d.btn;
  if (b === 'join') {
    const left = gender === 1 ? d.male.quota - d.male.n : d.female.quota - d.female.n;
    return { label: '参与', cls: '', hint: ['参与 = 进这个活动的群', `${side}还有 ${left} 个名额`] };
  }
  if (b === 'joined' || b === 'owner') {
    const hint: [string, string] = d.state === 'cancelled' ? [b === 'owner' ? '你取消了这个活动' : '发起人取消了这个活动', gone]
      : d.state === 'off' ? ['这个活动被平台下架了', gone]
      : d.state === 'ended' ? ['活动已经开始了', groupEndText(d.group)]
      : b === 'owner' ? ['你是发起人，也是群主', `${d.male.n + d.female.n} 人在群里`] : ['你已经报名了', '细节在群里商量'];
    return { label: '进入群聊', cls: d.group?.conversationId ? ' line' : ' off', hint };
  }
  if (b === 'full') return { label: side ? `${side}已满` : '名额已满', cls: ' off', hint: [`${side || '你这一边'}的名额满了`, '有人退出就能再报'] };
  if (b === 'blocked') return { label: '不能参与', cls: ' off', hint: ['你已被移出这个活动的群', '不能再参与'] };
  if (b === 'ended') return { label: '已结束', cls: ' off', hint: ['活动已经开始了', '不能再报名'] };
  if (b === 'cancelled') return { label: '已取消', cls: ' off', hint: ['发起人取消了这个活动', ''] };
  return { label: '已下架', cls: ' off', hint: ['这个活动被平台下架了', ''] };
}

const QUOTA_MAX = 10;

export function EventDetailPage() {
  const { id } = useParams<{ id: string }>();
  const nav = useNavigate();
  const back = useBack();
  const me = useApp((s) => s.user);
  const [toast, showToast] = useToast();
  const [params] = useSearchParams();
  const fromGroup = params.get('from') === 'group';
  const [d, setD] = useState<EventDetail | null>(null);
  const [err, setErr] = useState('');
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [needKyc, setNeedKyc] = useState(false);
  const [menu, setMenu] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [quota, setQuota] = useState<{ male: number; female: number } | null>(null);

  const load = () => api<EventDetail>(`/event/detail/${id}`).then((v) => { setD(v); setErr(''); }).catch((e: any) => { setErr(e.message || '打不开这个活动'); setD(null); });
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [id]);
  // 只关心这个活动的变化（报名人数、改了时间地点、取消、到点结束）
  useEventLive(load, (e) => e.eventId === id);
  // 从列表的卡片上点「参与」进来的（?ask=1）：直接弹出说明
  const autoAsk = useRef(params.get('ask') === '1');
  useEffect(() => {
    if (!d || !autoAsk.current) return;
    autoAsk.current = false;
    if (d.btn === 'join') setAsking(true);
  }, [d]);

  const join = async () => {
    if (busy || !d) return;
    setBusy(true);
    try {
      const g = await api<{ groupId: string; conversationId: string; name: string }>(`/event/detail/${d.id}/join`, { method: 'POST' });
      setAsking(false);
      void load();
      openEventGroup(nav, { id: g.groupId, conversationId: g.conversationId, name: g.name });
    } catch (e: any) {
      setAsking(false);
      // 后台开着「必须先认证」时，没认证的人要先去认证
      if (reasonOf(e) === 'need_kyc') setNeedKyc(true);
      else { showToast(e.message || '没参与成功'); void load(); }
    }
    setBusy(false);
  };
  const act = async (fn: () => Promise<unknown>, done: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
      showToast(done);
    } catch (e: any) {
      showToast(e.message || '操作失败');
    }
    await load();
    setBusy(false);
  };

  if (!d) {
    return (
      <div className="hn-page" style={{ background: '#fbf7f5' }}>
        <Nav title="活动" onBack={back} />
        <div className="tp-empty">{err || '加载中…'}</div>
      </div>
    );
  }
  const owner = d.btn === 'owner';
  const dock = dockOf(d, me?.gender);
  const click = () => {
    if (d.btn === 'join') return setAsking(true);
    if ((d.btn === 'joined' || owner) && d.group?.conversationId) {
      // 是从这个活动群的聊天页顶上那张活动卡点进来的（?from=group）：群聊页就在下面一层，退回去就行，不再叠一层聊天页
      if (fromGroup) {
        if ((window.history.state?.idx ?? 0) > 0) return nav(-1);
        // App 里（原生群聊页打开的这一页网页）：把这一页关掉
        if (hnNative('close')) return;
      }
      return openEventGroup(nav, d.group);
    }
  };
  const total = d.male.quota + d.female.quota;
  const fee = feeSheet(d.fee);
  /** 相亲画像只给异性看（全站的规矩），所以同性的头像点了没有反应 */
  const canSee = (gender: number, uid: string) => !!me && uid !== me.id && gender !== me.gender;
  const row = (label: string, gender: number, side: { n: number; quota: number }) => {
    const people = d.people.filter((p) => p.gender === gender);
    return (
      <div className="hn-row" style={{ marginTop: 8, alignItems: 'flex-start' }} data-side={gender === 1 ? 'male' : 'female'}>
        <span className="hn-t2" style={{ width: 22, fontSize: 12.5, lineHeight: '32px' }}>{label}</span>
        <div className="ev-avs hn-grow">
          {people.map((p) => (
            <div key={p.id} className="hn-meav" data-person={p.id} style={{ ...(p.avatar ? { backgroundImage: `url(${p.avatar})` } : {}), cursor: canSee(p.gender, p.id) ? 'pointer' : 'default' }} onClick={() => canSee(p.gender, p.id) && nav(`/u/${p.id}`)} />
          ))}
          {Array.from({ length: Math.max(0, side.quota - side.n) }, (_, i) => <div key={`e${i}`} className="emp" />)}
        </div>
        <span className="hn-t3" style={{ lineHeight: '32px', whiteSpace: 'nowrap' }}>{owner ? `${side.n} / ${side.quota}` : side.quota > side.n ? `还差 ${side.quota - side.n} 位` : '满了'}</span>
      </div>
    );
  };

  return (
    <div className="hn-page" style={{ background: '#fbf7f5' }}>
      {toast}
      <Nav
        title={owner ? '我发起的活动' : '活动'} onBack={back}
        right={owner ? undefined : <button className="hn-icbtn" data-act="event-more" onClick={() => setMenu(true)}><Ic n="more" /></button>}
      />
      {menu && (
        <>
          <div className="hn-menu-mask" onClick={() => setMenu(false)} />
          <div className="hn-menu"><div className="red" data-act="report" onClick={() => { setMenu(false); setReporting(true); }}>举报这个活动</div></div>
        </>
      )}
      <div className="hn-scroll" style={{ paddingBottom: 96 }}>
        <div className="tp-box" style={{ marginTop: 2 }} data-info="event-head">
          <div className="hn-row" style={{ gap: 8 }}>
            <span className="ev-ty">{d.kindName}</span>
            {(owner || d.state !== 'open') && <EventStateTag state={d.state} />}
            {!owner && d.km !== null && <span className="hn-t3" data-info="km">离你 {kmText(d.km)}</span>}
          </div>
          <div style={{ fontSize: 18, fontWeight: 800, lineHeight: 1.4, marginTop: 8, wordBreak: 'break-word' }}>{d.title}</div>
          <div className="ev-inf"><Ic n="clock" s={13} /><span data-info="when">{whenFull(d.startAt)}</span></div>
          <div className="ev-inf">
            <Ic n="pin" s={13} />
            <span data-info="place">
              {placeLine(d)}
              {d.placeName && d.placeName !== d.place && <span className="hn-t3" style={{ display: 'block', marginTop: 1 }}>地图上：{d.placeName}{d.placeAddr ? ` · ${d.placeAddr}` : ''}</span>}
            </span>
            {d.map && <span className="go" data-act="map" onClick={() => openMap(d.map!.lat, d.map!.lng, d.map!.name)}>看地图 ›</span>}
          </div>
          <div className="ev-inf"><Ic n="wallet" s={13} /><span data-info="fee">{feeLine(d.fee)}</span></div>
        </div>
        {owner && d.state === 'off' && <div className="tp-box" style={{ background: '#fff5f4' }} data-info="off-reason"><h5 style={{ color: '#d92d20' }}>被平台下架了</h5><p>{d.offReason || '平台没有写原因'}</p></div>}
        {d.note && <div className="tp-box"><h5>说明</h5><p>{d.note}</p></div>}
        <div className="tp-box" data-info="people">
          <h5>已报名 {d.male.n + d.female.n} / {total}</h5>
          {row('女', 2, d.female)}
          {row('男', 1, d.male)}
        </div>
        {!owner && (
          <div className="tp-box" style={{ cursor: canSee(d.host.gender, d.host.id) ? 'pointer' : 'default' }} data-info="host" onClick={() => canSee(d.host.gender, d.host.id) && nav(`/u/${d.host.id}`)}>
            <div className="hn-row">
              <div className="hn-meav" style={d.host.avatar ? { backgroundImage: `url(${d.host.avatar})` } : undefined} />
              <div className="hn-grow">
                <b style={{ fontSize: 14 }}>{d.host.nickname}</b><span className="ev-who">发起人</span>
                <div className="hn-t3" style={{ marginTop: 3 }}>
                  {[d.hostReal ? '真人认证' : '', canSee(d.host.gender, d.host.id) ? `点头像看${d.host.gender === 2 ? '她' : '他'}的相亲画像` : ''].filter(Boolean).join(' · ') || '活动的发起人'}
                </div>
              </div>
              {canSee(d.host.gender, d.host.id) && <Chevron />}
            </div>
          </div>
        )}
        {owner && d.canEdit && (
          <>
            <div className="tp-lab">管理</div>
            <div className="tp-wb">
              <div className="tp-li" data-act="edit" onClick={() => nav(`/event/${d.id}/edit`)}>
                <Ic n="pencil" s={18} style={{ color: 'var(--hn-rose)' }} />
                <div className="hn-grow"><b>改时间、地点、说明</b><div className="hn-t3" style={{ marginTop: 2 }}>改了群里会出一行提示，报名的人各收到一条提醒</div></div>
                <Chevron />
              </div>
              <div className="tp-li" data-act="quota" onClick={() => setQuota({ male: d.male.quota, female: d.female.quota })}>
                <Ic n="users" s={18} style={{ color: 'var(--hn-rose)' }} />
                <div className="hn-grow"><b>改人数</b></div>
                <span className="end">男 {d.male.quota} · 女 {d.female.quota} <Ic n="right" s={14} /></span>
              </div>
            </div>
            <div className="tp-red" data-act="cancel" onClick={() => setCancelling(true)}>取消活动</div>
            <div className="hn-t3" style={{ textAlign: 'center', marginTop: 10, lineHeight: 1.6, padding: '0 24px' }}>类型和费用不能改（别人是看了费用才报的名），要改只能取消了重新发。要把人移出，到群资料里操作。</div>
          </>
        )}
      </div>

      <div className="tp-dockb hn-glass">
        <div className="hn-grow" style={{ paddingLeft: 10 }}>
          <div className="hn-t3">{dock.hint[0]}</div>
          <b style={{ fontSize: 13.5 }}>{dock.hint[1]}</b>
        </div>
        <button className={`hn-btn${dock.cls}`} style={{ height: 46, padding: '0 24px', fontSize: 15 }} data-act="event-btn" data-btn={d.btn} disabled={dock.cls === ' off'} onClick={click}>{dock.label}</button>
      </div>

      {asking && (
        <div className="hn-dim" onClick={() => setAsking(false)}>
          <div className="hn-sheet" data-info="join-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="tp-hd" />
            <div style={{ fontSize: 19, fontWeight: 800 }}>参加这个活动</div>
            <div className="hn-t2" style={{ marginTop: 4 }}>{d.title.split(/[，,：:]/)[0]} · {whenShort(d.startAt)} · 发起人 {d.host.nickname}</div>
            <div className="tp-pt"><Ic n="chat" s={13} /><span><b>参与 = 进这个活动的群。</b>发起人和已经报名的人都在群里，细节在群里商量。</span></div>
            <div className="tp-pt"><Ic n="wallet" s={13} /><span><b>{fee[0]}</b>{fee[1]}</span></div>
            <div className="tp-pt"><Ic n="shield" s={13} /><span>活动是用户自己组织的，不是平台办的。<b>在公共场所见面，见面前不要转账</b>；不想去了随时可以退群；有人推销、收费、骚扰，直接举报。</span></div>
            <button className="hn-btn" style={{ marginTop: 18, width: '100%' }} data-act="join-confirm" disabled={busy} onClick={join}>{busy ? '正在参与…' : '参与并进群'}</button>
            <div style={{ textAlign: 'center', color: 'var(--hn-ink2)', fontSize: 14, marginTop: 13, cursor: 'pointer' }} onClick={() => setAsking(false)}>再看看</div>
          </div>
        </div>
      )}
      {needKyc && (
        <Confirm
          title="先完成真人认证" body={<>参加活动要先做真人认证（身份证 + 刷脸），<KycFeeLine />。认证完回到这个活动。</>} ok="去认证"
          // 在 App 的大厅里：让 App 另开一页去认证（大厅的网页容器用不了摄像头），认证完那一页自己关掉，回到这里再点一次参与
          onOk={() => { if (!openNativeH5('/kyc?next=/me')) nav(`/kyc?next=${encodeURIComponent(`/event/${d.id}`)}`); }} onClose={() => setNeedKyc(false)}
        />
      )}
      {reporting && <EventReportSheet eventId={d.id} onClose={() => setReporting(false)} onDone={showToast} />}
      {cancelling && (
        <Confirm
          title="取消这个活动？" ok="取消活动"
          body={`取消后群聊当场解散${d.male.n + d.female.n > 1 ? `，报了名的 ${d.male.n + d.female.n - 1} 个人各收到一条提醒` : ''}。取消了不能恢复，要办只能重新发起。`}
          onOk={() => void act(() => api(`/event/mine/${d.id}/cancel`, { method: 'POST' }), '已取消')} onClose={() => setCancelling(false)}
        />
      )}
      {quota && (
        <div className="hn-dim center" onClick={() => setQuota(null)}>
          <div className="hn-dialog" data-info="quota-dialog" onClick={(e) => e.stopPropagation()}>
            <div style={{ fontSize: 16.5, fontWeight: 800 }}>改人数</div>
            <div className="hn-t2" style={{ marginTop: 4, fontSize: 12.5 }}>男、女各 1～{QUOTA_MAX} 人（算上你自己），不能比已经报名的少。</div>
            {([['male', '男生', d.male.n], ['female', '女生', d.female.n]] as const).map(([k, label, n]) => (
              <div key={k} className="hn-row" style={{ marginTop: 14 }} data-quota={k}>
                <div className="hn-grow"><b style={{ fontSize: 14.5 }}>{label}</b><div className="hn-t3" style={{ marginTop: 2 }}>已经报名 {n} 人</div></div>
                <div className="tp-stp">
                  <button data-act="minus" disabled={quota[k] <= Math.max(1, n)} onClick={() => setQuota({ ...quota, [k]: quota[k] - 1 })}>−</button>
                  <b>{quota[k]}</b>
                  <button data-act="plus" disabled={quota[k] >= QUOTA_MAX} onClick={() => setQuota({ ...quota, [k]: quota[k] + 1 })}>＋</button>
                </div>
              </div>
            ))}
            <div className="hn-row" style={{ marginTop: 18 }}>
              <button className="hn-btn flat" style={{ height: 44, fontSize: 14.5, flex: 1 }} onClick={() => setQuota(null)}>取消</button>
              <button
                className="hn-btn" style={{ height: 44, fontSize: 14.5, flex: 1 }} disabled={busy || (quota.male === d.male.quota && quota.female === d.female.quota)}
                onClick={() => { const q = quota; setQuota(null); void act(() => api(`/event/mine/${d.id}/update`, { method: 'POST', body: { maleQuota: q.male, femaleQuota: q.female } }), '人数改好了'); }}
              >保存</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- 提醒（相亲活动的 + 旅行款、收款码的） ----------

interface Notice {
  id: string;
  /** 哪一类：event 相亲活动 | pay 旅行款 | payee 收款码（2026-12-09 起后两种也在这一页里；老的回答里没有这一项，当 event） */
  kind?: 'event' | 'pay' | 'payee';
  /** 相亲活动的：new 新活动 | time 时间改了 | place 地点改了 | cancel 取消了 | off 被下架；旅行款 / 收款码的就是 pay / payee */
  sub: 'new' | 'time' | 'place' | 'cancel' | 'off' | 'pay' | 'payee';
  title: string;
  body: string;
  at: string;
  unread: boolean;
  /** 相亲活动的提醒：那个活动现在的样子；已经删掉了就是 null */
  event: EventCardData | null;
  /** 旅行款 / 收款码的提醒：点了去哪一页；没地方可去是 null */
  link?: string | null;
}
const PAGE = 30;

/**
 * 提醒：新的在前。进这一页就算都看过了（服务器记的），左边带红条的是进来之前没看过的。
 * 原来只有相亲活动的提醒（样稿 design/15-event.html 第 5 组）；旅行款、收款码的提醒也并进来了——有人说付了、领队确认 / 说没收到、
 * 平台给了结论、收款码审核有结果，不在线的人回来在这里看得到。
 */
/** The small grey word after the title of a non-event notice (kinds: houduan/src/pay/pay-notice.ts) */
const NOTICE_KIND_NAME: Record<string, string> = { pay: '旅行款', payee: '收款码', marry: '结婚确认', reward: '推荐奖励' };

export function EventNoticesPage() {
  const nav = useNavigate();
  const back = useBack();
  const [rows, setRows] = useState<Notice[] | null>(null);
  const [err, setErr] = useState('');
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);

  const first = () => api<Notice[]>('/event/notices').then((v) => { setRows(v); setMore(v.length >= PAGE); setErr(''); }).catch((e: any) => setErr(e.message || '加载失败'));
  useEffect(() => { void first(); }, []);
  // 停在这一页时来了新提醒：重新取（新来的那条带着红条）
  useEffect(() => {
    wsManager.connect();
    return wsManager.on((frame) => {
      // 相亲活动的新提醒；旅行款 / 收款码有动静（服务器是先记下提醒、再发这一帧的）；断线重连
      const pay = frame.op === 'trip' && (frame.data?.event === 'pay' || frame.data?.event === 'payee');
      if ((frame.op === 'notify' && frame.event === 'event') || pay || frame.op === 'ws_reopen') void first();
    });
  }, []);
  const older = async () => {
    if (busy || !rows?.length) return;
    setBusy(true);
    try {
      const v = await api<Notice[]>(`/event/notices?beforeId=${rows[rows.length - 1].id}`);
      setRows([...rows, ...v]);
      setMore(v.length >= PAGE);
    } catch { /* 下次再点 */ }
    setBusy(false);
  };

  const ctx = (n: Notice) => (n.sub === 'new'
    ? [n.event?.kindName, n.event && n.event.km !== null ? `离你 ${kmText(n.event.km)}` : ''].filter(Boolean).join(' · ') || '附近的活动'
    : n.sub === 'off' ? '你发起的活动' : '你参加的活动');
  const line = (n: Notice) => (n.sub === 'new' && n.event
    ? `${n.event.host.nickname} 发起 · ${whenShort(n.event.startAt)} · ${n.event.place} · ${feeTag(n.event.fee).text}`
    : n.body);

  return (
    <div className="hn-page" style={{ background: '#fbf7f5' }}>
      <Nav title="提醒" onBack={back} right={<span className="tp-swt" data-act="notice-settings" onClick={() => nav('/event/settings')}>设置</span>} />
      <div className="hn-scroll" style={{ paddingBottom: 24 }}>
        {rows?.map((n) => (n.kind !== 'event' ? (
          // 旅行款 / 收款码的提醒：小标题 + 一句话；点了去那一笔的付款页 / 「约单的人」/ 收款方式
          <div key={n.id} className={`ev-nt${n.unread ? ' unread' : ''}`} data-notice={n.kind} data-link={n.link ?? ''} style={n.link ? undefined : { cursor: 'default' }} onClick={() => n.link && nav(n.link)}>
            <div className="hdr"><b className="pay">{n.title}</b>{NOTICE_KIND_NAME[n.kind ?? ''] ?? ''}<span>{agoText(n.at)}</span></div>
            <h4 style={{ fontWeight: 500, fontSize: 14 }}>{n.body}</h4>
            {!n.link && <p>这一笔已经不在了</p>}
          </div>
        ) : (
          <div key={n.id} className={`ev-nt${n.unread ? ' unread' : ''}`} data-notice={n.sub} data-event={n.event?.id ?? ''} onClick={() => n.event && nav(`/event/${n.event.id}`)}>
            <div className="hdr"><b className={n.sub}>{n.title}</b>{ctx(n)}<span>{agoText(n.at)}</span></div>
            <h4>{n.event?.title ?? '这个活动已经不在了'}</h4>
            <p>{line(n)}</p>
          </div>
        )))}
        {rows && rows.length === 0 && <div className="tp-empty" style={{ whiteSpace: 'pre-line' }}>还没有提醒。{'\n'}附近的异性发起了活动、你参加的活动改了时间地点或者取消了、旅行的钱有人付了或者领队确认了，会在这里告诉你。</div>}
        {!rows && <div className="tp-empty">{err || '加载中…'}</div>}
        {more && <div className="hn-t2" style={{ textAlign: 'center', padding: '8px 0 4px', cursor: 'pointer' }} data-act="older" onClick={older}>{busy ? '加载中…' : '看更早的'}</div>}
      </div>
    </div>
  );
}

// ---------- 提醒设置 ----------

interface Settings { notify: boolean; km: number; kinds: string[]; kmChoices: number[]; allKinds: { id: string; name: string }[]; hasLoc: boolean }

export function EventSettingsPage() {
  const back = useBack();
  const [toast, showToast] = useToast();
  const [s, setS] = useState<Settings | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => { api<Settings>('/event/settings').then(setS).catch((e: any) => setErr(e.message || '加载失败')); }, []);

  /** 点一下就存；没存成功改回去 */
  const set = async (patch: { notify?: boolean; km?: number; kinds?: string[] }) => {
    if (!s) return;
    const prev = s;
    setS({ ...s, ...patch });
    try {
      setS(await api<Settings>('/event/settings', { method: 'POST', body: patch }));
    } catch (e: any) {
      setS(prev);
      showToast(e.message || '没保存成功');
    }
  };

  if (!s) {
    return (
      <div className="hn-page" style={{ background: '#fbf7f5' }}>
        <Nav title="提醒设置" onBack={back} />
        <div className="tp-empty">{err || '加载中…'}</div>
      </div>
    );
  }
  const kinds = s.allKinds.length ? s.allKinds : EVENT_KINDS.map(([id, name]) => ({ id, name }));
  const off = s.notify ? undefined : { opacity: 0.45, pointerEvents: 'none' as const };
  return (
    <div className="hn-page" style={{ background: '#fbf7f5' }}>
      {toast}
      <Nav title="提醒设置" onBack={back} />
      <div className="hn-scroll" style={{ paddingBottom: 24 }}>
        <div className="tp-wb">
          <div className="tp-li" style={{ cursor: 'default', padding: '12px 13px' }}>
            <div className="hn-grow"><b style={{ fontSize: 15 }}>有新活动时提醒我</b><div className="hn-t3" style={{ marginTop: 3 }}>附近的异性发起了活动，给我发一条提醒</div></div>
            <span className={`hn-switch${s.notify ? ' on' : ''}`} data-act="notify" onClick={() => set({ notify: !s.notify })} />
          </div>
        </div>
        <div style={off}>
          <div className="tp-lab">多远以内的活动推给我</div>
          <div className="ev-kms">
            {s.kmChoices.map((k) => <span key={k} className={s.km === k ? 'on' : ''} data-km={k} onClick={() => s.km !== k && set({ km: k })}>{k === 0 ? '全城' : `${k} km`}</span>)}
          </div>
          <div className="hn-t3" style={{ padding: '10px 22px 0', lineHeight: 1.7 }}>
            按你最近一次打开 App 时的位置算。不知道你在哪的时候，按你资料里的城市，同城的都推。{!s.hasLoc && <b style={{ color: 'var(--hn-ink2)' }}>现在不知道你在哪。</b>}
          </div>
          <div className="tp-lab" style={{ marginTop: 18 }}>只要这些类型</div>
          <div className="ev-chips wrap">
            {kinds.map((k) => {
              const on = s.kinds.includes(k.id);
              return <span key={k.id} className={on ? 'on' : ''} data-kind={k.id} onClick={() => set({ kinds: on ? s.kinds.filter((x) => x !== k.id) : [...s.kinds, k.id] })}>{k.name}</span>;
            })}
          </div>
          <div className="hn-t3" style={{ padding: '0 22px', lineHeight: 1.7 }}>一个都不选 = 什么类型都推（七种全选也是这个意思）。</div>
        </div>
        <div className="hn-t3" style={{ padding: '16px 22px 0', lineHeight: 1.7 }}>你参加的活动改了时间、被取消，不受这里的开关影响，一定会提醒。</div>
      </div>
    </div>
  );
}
