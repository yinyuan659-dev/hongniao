import { useEffect, useRef, useState } from 'react';
import { NavigateFunction } from 'react-router-dom';
import { api } from './api';
import { inNativeApp, openNativeChat } from './bridge';
import { Ic } from './hn';
import { wsManager } from './ws';
import './hn.css';
import './trip.css';
import './event.css';

/**
 * 同城相亲活动（第 3 步）在网页端共用的类型和小零件。样稿 design/15-event.html，用户 2026-11-29 过关。
 * 这几页在 App 里也是用内嵌网页打开的（和大厅、旅行一样），所以三端是同一份代码。
 * 规则都在后端（houduan/src/event/event.service.ts 顶上）。列表、详情的变化服务器会推 { op: 'event', data: { event, eventId, city } }，
 * 提醒是 { op: 'notify', event: 'event', data: { title, body, refId } }；页面收到就重新取一次，不轮询。
 */

/** open 报名中 | full 人齐了（男女都满）| ended 已结束（到开始时间了）| cancelled 发起人取消了 | off 平台下架了 */
export type EventState = 'open' | 'full' | 'ended' | 'cancelled' | 'off';
/** 底下那个按钮的样子（后端算好的）：join 参与 | joined 进入群聊 | owner 我是发起人 | full 我这个性别满了 | blocked 被移出过 */
export type EventBtn = 'join' | 'joined' | 'owner' | 'full' | 'ended' | 'cancelled' | 'off' | 'blocked';

/** 这个活动的群（我在群里、或者我是发起人才有）。status 0 正常 1 已解散 2 被平台关闭；expireAt 是什么时候自动解散 */
export interface EventGroup { id: string; conversationId: string | null; name: string; status: number; expireAt: string | null }

export interface EventFee { type: number; amount: number; to: number; text: string }

/** 列表、提醒里的一张活动卡 */
export interface EventCardData {
  id: string;
  kind: string;
  kindName: string;
  title: string;
  /** 开始时间（ISO） */
  startAt: string;
  /** 发起人写的集合地点那句话 */
  place: string;
  district: string;
  cityName: string;
  /** 离我多远（公里，一位小数）；不知道就是 null */
  km: number | null;
  host: { id: string; nickname: string; avatar: string; gender: number };
  fee: EventFee;
  male: { n: number; quota: number };
  female: { n: number; quota: number };
  state: EventState;
  btn: EventBtn;
  group: EventGroup | null;
}

export interface EventDetail extends EventCardData {
  note: string;
  /** 地图上选中的那个地点（没在地图上选就是空的） */
  placeName: string;
  placeAddr: string;
  /** 位置从哪来：map 地图上选的 | phone 发起人手机的位置 | none 没有 */
  locFrom: 'map' | 'phone' | 'none';
  /** 「看地图」用的坐标（国内地图那一套，GCJ-02）；没有位置就是 null */
  map: { lat: number; lng: number; name: string } | null;
  hostReal: boolean;
  people: { id: string; avatar: string; gender: number; host: boolean }[];
  canEdit: boolean;
  offReason: string;
}

/** 查集合地点时服务器给的一个候选（发布时原样交回去，sig 是服务器签的） */
export interface PlacePick { name: string; addr: string; district: string; city: string; lat: number; lng: number; sig: string }

/** 活动类型：代号 → 名字（和后端 EVENT_KINDS 一样） */
export const EVENT_KINDS: [string, string][] = [['hike', '徒步'], ['camp', '露营'], ['ride', '骑行'], ['frisbee', '飞盘'], ['board', '桌游'], ['meal', '聚餐'], ['other', '其他']];
export const kindName = (k: string | null | undefined) => EVENT_KINDS.find((x) => x[0] === k)?.[1] ?? '活动';

// ---------- 时间：一律按北京时间写（活动都在国内，和后端群里的灰字、提醒里的写法一致） ----------

const BJ = 8 * 3600_000;
const DAY = 86400_000;
const p2 = (n: number) => String(n).padStart(2, '0');
/** 把时间点挪 8 小时，之后用 getUTC* 读出来的就是北京时间的年月日时分 */
const bj = (t: string | number | Date) => new Date(new Date(t).getTime() + BJ);
const WEEK = '日一二三四五六';

/** 「周六 12 月 5 日 09:00」 */
export function whenFull(iso: string): string {
  const d = bj(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `周${WEEK[d.getUTCDay()]} ${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日 ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
}

/** 卡片上的短写法：今天 / 明天 / 周六 / 下周三 09:00；再远的、过去的写「11 月 27 日 19:30」 */
export function whenShort(iso: string, now: number = Date.now()): string {
  const d = bj(iso);
  if (Number.isNaN(d.getTime())) return '';
  const n = bj(now);
  const day = (x: Date) => Math.floor(x.getTime() / DAY);
  const hm = `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
  const diff = day(d) - day(n);
  if (diff === 0) return `今天 ${hm}`;
  if (diff === 1) return `明天 ${hm}`;
  // 一周从周一算起
  const weekStart = day(n) - ((n.getUTCDay() + 6) % 7);
  if (diff > 1 && day(d) < weekStart + 7) return `周${WEEK[d.getUTCDay()]} ${hm}`;
  if (diff > 1 && day(d) < weekStart + 14) return `下周${WEEK[d.getUTCDay()]} ${hm}`;
  return `${d.getUTCFullYear() !== n.getUTCFullYear() ? `${d.getUTCFullYear()} 年 ` : ''}${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日 ${hm}`;
}

/** 提醒是什么时候来的：刚刚 / 10:12 / 昨天 / 11 月 22 日 */
export function agoText(iso: string, now: number = Date.now()): string {
  const d = bj(iso);
  const n = bj(now);
  if (Number.isNaN(d.getTime())) return '';
  if (now - new Date(iso).getTime() < 60_000) return '刚刚';
  const diff = Math.floor(n.getTime() / DAY) - Math.floor(d.getTime() / DAY);
  if (diff <= 0) return `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
  if (diff === 1) return '昨天';
  return `${d.getUTCFullYear() !== n.getUTCFullYear() ? `${d.getUTCFullYear()} 年 ` : ''}${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日`;
}

/** 表单里 <input type="datetime-local"> 用的「YYYY-MM-DDTHH:mm」（北京时间） */
export const toLocalInput = (t: string | number) => bj(t).toISOString().slice(0, 16);
/** 表单里的值 → 交给服务器的「YYYY-MM-DD HH:mm」（服务器当北京时间读） */
export const fromLocalInput = (v: string) => v.replace('T', ' ').slice(0, 16);
/** 「YYYY-MM-DD HH:mm」（北京时间）→ 时间点 */
export const draftTime = (v: string) => `${v.replace(' ', 'T').slice(0, 16)}:00+08:00`;

// ---------- 距离、费用、人数的写法 ----------

/** 「6.2 km」；不到 1 公里写「不到 1 km」；10 公里以上不带小数 */
export function kmText(km: number | null): string {
  if (km === null || km === undefined) return '';
  if (km < 1) return '不到 1 km';
  return `${km >= 10 ? Math.round(km) : km} km`;
}

const feeWho = (to: number) => (to === 1 ? '男生' : to === 2 ? '女生' : '');

/** 卡片上的费用小标：免费、AA 是灰的；「给女生 ¥50 / 人」是黄的（give） */
export function feeTag(f: { type: number; amount: number; to: number }): { text: string; give: boolean } {
  if (f.type === 0) return { text: '免费', give: false };
  if (f.type === 1) return { text: 'AA', give: false };
  return { text: feeWho(f.to) ? `给${feeWho(f.to)} ¥${f.amount} / 人` : `每人给 ¥${f.amount}`, give: true };
}

/** 详情里费用那一行 */
export function feeLine(f: { type: number; amount: number; to: number }): string {
  if (f.type === 0) return '免费';
  if (f.type === 1) return '各付各的（AA）';
  return `发起人给每位${feeWho(f.to) || '参与的人'} ${f.amount} 元，线下当面给`;
}

/** 点「参与」弹的那一层里费用那一条：[加粗的那句, 后面的说明] */
export function feeSheet(f: { type: number; amount: number; to: number }): [string, string] {
  if (f.type === 0) return ['费用：免费。', '不用花钱。别的花销在线下自己商量，平台不经手、不担保。'];
  if (f.type === 1) return ['费用：各付各的（AA）。', '钱的事都在线下，平台不经手、不担保。'];
  return [`费用：发起人给每位到场的${feeWho(f.to) || '人'} ${f.amount} 元，线下当面给。`, '平台不经手、不担保，没给到平台也追不回来。'];
}

export const quotaText = (e: { male: { n: number; quota: number }; female: { n: number; quota: number } }) => `男 ${e.male.n}/${e.male.quota} · 女 ${e.female.n}/${e.female.quota}`;

/** 地点那一行：有区名的写「龙泉驿区 · 龙泉驿地铁站 B 口」 */
export const placeLine = (e: { district: string; place: string }) => (e.district && !e.place.includes(e.district) ? `${e.district} · ${e.place}` : e.place);

/** 这个活动的群什么时候解散（已结束的活动卡上写的那一句） */
export function groupEndText(g: EventGroup | null): string {
  if (!g) return '';
  if (g.status !== 0) return '群聊已解散';
  return g.expireAt ? `群聊${whenShort(g.expireAt)} 自动解散` : '';
}

// ---------- 进群、看地图、位置 ----------

/** 进活动群：在 App 里交给原生的群聊页，在浏览器里进网页的聊天页 */
export function openEventGroup(nav: NavigateFunction, g: { id: string; conversationId: string | null; name: string }) {
  if (!g.conversationId) return;
  if (openNativeChat(g.conversationId, 2, g.id, g.name)) return;
  nav(`/chatroom/${g.conversationId}`, { state: { title: g.name, groupId: g.id } });
}

/** 这个浏览器里问没问过定位（只主动问一次；之后要用户自己点「打开」） */
const ASKED_KEY = 'hn_event_loc_asked';
export const locAsked = () => { try { return localStorage.getItem(ASKED_KEY) === '1'; } catch { return true; } };
export const markLocAsked = () => { try { localStorage.setItem(ASKED_KEY, '1'); } catch { /* 存不了就算了 */ } };

/** 浏览器已经允许过定位了吗（允许过的话取位置不会再弹窗）。问不出来当成没有 */
export async function locGranted(): Promise<boolean> {
  try {
    const st = await (navigator as any).permissions?.query({ name: 'geolocation' });
    return st?.state === 'granted';
  } catch {
    return false;
  }
}

/**
 * 浏览器里用：取一次浏览器的定位，报给服务器（之后列表上就有「离你多远」）。成功返回 true。
 * App 里不用它：原生每分钟在报位置（POST /user/location），内嵌网页自己也拿不到定位。
 */
export function reportBrowserLocation(): Promise<boolean> {
  return new Promise((resolve) => {
    if (inNativeApp() || !navigator.geolocation) return resolve(false);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        api('/user/location', { method: 'POST', body: { latitude: pos.coords.latitude, longitude: pos.coords.longitude } })
          .then((r: any) => resolve(r?.ok !== false))
          .catch(() => resolve(false));
      },
      () => resolve(false),
      { timeout: 8000, maximumAge: 120_000 },
    );
  });
}

// ---------- 推送 ----------

let watching = 0;

/**
 * 相亲活动的页面用它：打开时取一次（页面自己做），之后服务器推了 { op: 'event' } 就调 reload 重新取；断线重连后也补取一次。
 * only：只关心哪些事（不传 = 都关心）。
 */
export function useEventLive(reload: () => void, only?: (data: { event: string; eventId?: string; city?: string }) => boolean) {
  const fn = useRef(reload);
  fn.current = reload;
  const want = useRef(only);
  want.current = only;
  useEffect(() => {
    wsManager.connect();
    // 几个页面叠着的时候只登记一次，最后一个离开才取消
    if (watching++ === 0) wsManager.watch('event', true);
    const off = wsManager.on((frame) => {
      if (frame.op === 'ws_reopen') {
        wsManager.watch('event', true);
        fn.current();
      } else if (frame.op === 'event' && (!want.current || want.current(frame.data ?? {}))) {
        fn.current();
      }
    });
    return () => {
      off();
      if (--watching === 0) wsManager.watch('event', false);
    };
  }, []);
}

/** 消息页「活动提醒」那一行要的：没看的有几条、最新一条（一条都没收到过 last 是 null，那一行不显示） */
export interface NoticeSummary { unread: number; last: { title: string; body: string; createdAt: string } | null }

/** 活动提醒的未读数和最新一条：来了新提醒、看过了（服务器会推 conv_refresh）、断线重连后各重新取一次 */
export function useNoticeSummary(): NoticeSummary | null {
  const [s, setS] = useState<NoticeSummary | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => api<NoticeSummary>('/event/notices/summary').then((v) => alive && setS(v)).catch(() => {});
    load();
    wsManager.connect();
    const off = wsManager.on((frame) => {
      if ((frame.op === 'notify' && frame.event === 'event') || frame.op === 'conv_refresh' || frame.op === 'ws_reopen') load();
    });
    return () => { alive = false; off(); };
  }, []);
  return s;
}

// ---------- 小零件 ----------

/** 状态小标：报名中 / 人齐了 / 已结束 / 已取消 / 已下架 */
export function EventStateTag({ state }: { state: EventState }) {
  const [cls, label] = state === 'open' ? ['on', '报名中'] : state === 'full' ? ['wait', '人齐了'] : state === 'ended' ? ['off', '已结束'] : state === 'cancelled' ? ['no', '已取消'] : ['no', '已下架'];
  return <span className={`tp-st ${cls}`} data-state={state}>{label}</span>;
}

/** 卡片右下角那个小按钮上写什么、长什么样（gender：我是男是女，「男生已满 / 女生已满」要用） */
export function cardBtn(e: EventCardData, gender?: number): { label: string; cls: string } {
  switch (e.btn) {
    case 'join': return { label: '参与', cls: '' };
    case 'joined': case 'owner': return { label: '进入群聊', cls: ' in2' };
    case 'full': return { label: gender === 1 ? '男生已满' : gender === 2 ? '女生已满' : '名额已满', cls: ' off' };
    case 'blocked': return { label: '不能参与', cls: ' off' };
    case 'ended': return { label: '已结束', cls: ' off' };
    case 'cancelled': return { label: '已取消', cls: ' off' };
    default: return { label: '已下架', cls: ' off' };
  }
}

/**
 * 活动卡。mode：
 *   near  「附近的」：类型、距离、时间、标题、地点、谁发起的、费用、男女各报了几个、按钮
 *   mine  「我参加的 / 我发起的」：类型、状态、时间、标题、人数（已结束的写群什么时候解散）、「进入群聊」；取消 / 下架的变灰
 * 点卡片 onOpen；点右下角的小按钮 onBtn（参与 → 去详情弹说明；进入群聊 → 直接进群）。
 */
export function EventCard({ e, mode, gender, onOpen, onBtn }: { e: EventCardData; mode: 'near' | 'mine'; gender?: number; onOpen: () => void; onBtn: () => void }) {
  const b = cardBtn(e, gender);
  const btn = (
    <span className={`tp-sbtn${b.cls}`} style={{ height: 32 }} data-act="card-btn" data-btn={e.btn} onClick={(ev) => { if (b.cls === ' off') return; ev.stopPropagation(); onBtn(); }}>{b.label}</span>
  );
  if (mode === 'mine') {
    const dim = e.state === 'cancelled' || e.state === 'off';
    const past = dim || e.state === 'ended';
    return (
      <div className={`ev-card${dim ? ' dim' : ''}`} data-event={e.id} onClick={onOpen}>
        <div className="r r0">
          <span className="ev-ty">{e.kindName}</span><EventStateTag state={e.state} /><span className="hn-grow" />
          <span className={past ? 't2' : 'when'}>{whenShort(e.startAt)}</span>
        </div>
        <h4>{e.title}</h4>
        {!dim && (
          <div className="r">
            <span className="t2 tp-ell">{e.state === 'ended' ? groupEndText(e.group) || quotaText(e) : quotaText(e)}</span><span className="hn-grow" />
            {e.group?.conversationId && <span className="tp-sbtn in2" style={{ height: 32 }} data-act="card-btn" data-btn={e.btn} onClick={(ev) => { ev.stopPropagation(); onBtn(); }}>进入群聊</span>}
          </div>
        )}
      </div>
    );
  }
  const fee = feeTag(e.fee);
  const total = e.male.quota + e.female.quota;
  return (
    <div className="ev-card" data-event={e.id} onClick={onOpen}>
      <div className="r r0">
        <span className="ev-ty">{e.kindName}</span>{e.km !== null && <span className="ev-km" data-info="km">{kmText(e.km)}</span>}<span className="hn-grow" />
        <span className="when">{whenShort(e.startAt)}</span>
      </div>
      <h4>{e.title}</h4>
      <div className="t2 tp-ell" style={{ marginTop: 5 }}><Ic n="pin" s={12} style={{ verticalAlign: -1, marginRight: 3 }} />{placeLine(e)}</div>
      <div className="r">
        <div className="ev-av" style={e.host.avatar ? { backgroundImage: `url(${e.host.avatar})` } : undefined} />
        <span className="t2 tp-ell">{e.host.nickname} 发起</span><span className="hn-grow" />
        <span className={`ev-fee${fee.give ? ' give' : ''}`}>{fee.text}</span>
      </div>
      <div className="r">
        <span className="t2" style={{ whiteSpace: 'nowrap' }}>{quotaText(e)}</span>
        <div className="ev-bar"><i style={{ width: `${total ? Math.min(100, Math.round(((e.male.n + e.female.n) / total) * 100)) : 0}%` }} /></div>
        {btn}
      </div>
    </div>
  );
}

/**
 * 活动群的聊天页顶上钉着的那张活动卡（样稿第 4 组右屏）：时间、集合地点、费用，点了回活动详情。
 * 活动改了（时间、地点）卡片当场跟着变；活动不在了（被删了、被下架了又不是自己的）就不显示。
 */
export function EventPin({ eventId, onOpen }: { eventId: string; onOpen: () => void }) {
  const [e, setE] = useState<EventDetail | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const load = () => { api<EventDetail>(`/event/detail/${eventId}`).then((v) => alive.current && setE(v)).catch(() => alive.current && setE(null)); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, [eventId]);
  useEventLive(load, (d) => d.eventId === eventId);
  // 取消了、被下架了的活动不再钉（群也解散了）；到点结束的还钉着（群还要留 3 天）
  if (!e || e.state === 'cancelled' || e.state === 'off') return null;
  return (
    <div data-info="event-pin" onClick={onOpen} style={{ margin: '0 12px 8px', borderRadius: 16, background: '#fff', padding: '9px 12px', display: 'flex', gap: 10, alignItems: 'center', boxShadow: '0 4px 14px rgba(43, 28, 34, 0.07)', cursor: 'pointer', flexShrink: 0 }}>
      <div className="ev-sq leaf" style={{ width: 46, height: 46 }}><Ic n="leaf" s={22} /></div>
      <div className="hn-grow">
        <b className="tp-ell" style={{ fontSize: 13.5, display: 'block', color: 'var(--hn-ink)' }}>{whenFull(e.startAt)}</b>
        <div className="tp-ell" style={{ marginTop: 3, fontSize: 11, color: 'var(--hn-ink3)' }}>{e.place} · {feeTag(e.fee).text}</div>
      </div>
      <span style={{ fontSize: 12.5, color: 'var(--hn-ink2)', whiteSpace: 'nowrap' }}>看活动 ›</span>
    </div>
  );
}
