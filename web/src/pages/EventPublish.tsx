import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api, reasonOf } from '../api';
import { inNativeApp, openNativeH5 } from '../bridge';
import { AiWalletView, Ic, KycFeeLine, Nav, Orb, useBack, useToast } from '../hn';
import { useApp } from '../store';
import { Confirm } from '../trip';
import { EVENT_KINDS, EventDetail, PlacePick, draftTime, feeLine, fromLocalInput, kindName, reportBrowserLocation, toLocalInput, whenFull } from '../event';
import { EVENT_CITY_KEY } from './Event';

/**
 * 发起活动、改活动（样稿 design/15-event.html 第 3 组、第 4 组左屏）：
 *   EventPublishPage  /event/new        默认和 AI 聊（一句话说完也行，差什么问什么），右上角切到表单（兜底：自己想填、牵豆不够、AI 出错）
 *   EventEditPage     /event/:id/edit   发起人改时间、地点、说明（类型、标题、费用不能改；人数在详情页改）
 *
 * 集合地点：发起人写的那句话拿去服务器查地图（GET /event/place），列出最像的几个让他自己点一个；
 * 都不是、或者地图查不了 → 用他手机现在的位置；位置也没有 → 照样能发，只是别人看不到距离。
 * 为什么不直接用查到的第一个：地图几乎不说「找不到」，编一个不存在的地方它也给出几个名字像的。
 */

/** 表里的各项（没填的是空字符串 / null）。startAt 是 <input type="datetime-local"> 的写法（当北京时间） */
interface Form {
  kind: string; title: string; startAt: string; place: string; male: string; female: string;
  feeType: number | null; feeAmount: string; feeTo: number | null; note: string;
}
const EMPTY: Form = { kind: '', title: '', startAt: '', place: '', male: '', female: '', feeType: null, feeAmount: '', feeTo: null, note: '' };

/** 活动的位置怎么定的。q 是定的时候集合地点那句话（话改了就要重新定）：map 地图上选的 | phone 用我现在的位置 | keep 改活动时没动、保持原样 */
type Loc = { how: 'map'; q: string; pick: PlacePick } | { how: 'phone'; q: string } | { how: 'keep'; q: string };

const num = (s: string) => (s.trim() === '' ? null : Number(s));
/** 表单 → 和 AI 聊时带过去的「已经填好的」 */
const toDraft = (f: Form) => ({
  kind: f.kind || null, title: f.title.trim() || null, startAt: f.startAt ? fromLocalInput(f.startAt) : null, place: f.place.trim() || null,
  maleQuota: num(f.male), femaleQuota: num(f.female), feeType: f.feeType,
  feeAmount: f.feeType === 2 ? num(f.feeAmount) : f.feeType === null ? null : 0,
  feeTo: f.feeType === 2 ? f.feeTo : f.feeType === null ? null : 0,
  note: f.note.trim() || null,
});
/** AI 认出来的 → 表单 */
function fromDraft(d: Record<string, any>): Form {
  const s = (v: unknown) => (v === null || v === undefined ? '' : String(v));
  const feeType = [0, 1, 2].includes(d?.feeType) ? (d.feeType as number) : null;
  return {
    kind: s(d?.kind), title: s(d?.title), startAt: d?.startAt ? s(d.startAt).replace(' ', 'T').slice(0, 16) : '', place: s(d?.place),
    male: s(d?.maleQuota), female: s(d?.femaleQuota), feeType,
    feeAmount: feeType === 2 && d?.feeAmount ? s(d.feeAmount) : '', feeTo: feeType === 2 && [0, 1, 2].includes(d?.feeTo) ? d.feeTo : null, note: s(d?.note),
  };
}

/** 还差什么（和后端 cleanFields 查的是同一批）。都对返回空字符串 */
function lackOf(f: Form): string {
  if (!f.kind) return '请选活动类型';
  if (f.title.trim().length < 4) return '标题至少 4 个字';
  if (!f.startAt) return '请选开始时间';
  if (f.place.trim().length < 2) return '请写集合地点';
  const ok = (v: string) => /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 10;
  if (!ok(f.male) || !ok(f.female)) return '男生、女生各填 1～10 人（算上你自己）';
  if (f.feeType === null) return '请选费用怎么算';
  if (f.feeType === 2) {
    if (!/^\d+$/.test(f.feeAmount) || Number(f.feeAmount) < 1 || Number(f.feeAmount) > 200) return '每人填 1～200 元的整数';
    if (f.feeTo === null) return '请选这笔钱给女生、给男生，还是都给';
  }
  return '';
}

const savedCity = () => { try { return sessionStorage.getItem(EVENT_CITY_KEY) ?? ''; } catch { return ''; } };

interface PlaceResult { ok: boolean; list: PlacePick[]; hasLoc: boolean }
/** 查集合地点。查不了（网络、服务器、地图都算）一律当成 ok=false */
const searchPlace = (q: string): Promise<PlaceResult> => {
  const city = savedCity();
  return api<PlaceResult>(`/event/place?q=${encodeURIComponent(q)}${city ? `&city=${encodeURIComponent(city)}` : ''}`)
    .then((r) => ({ ok: !!r.ok, list: r.list ?? [], hasLoc: !!r.hasLoc }))
    .catch(() => ({ ok: false, list: [], hasLoc: false }));
};

/**
 * 「用我现在的位置」：浏览器里现取一次定位报给服务器（App 里原生每分钟在报，不用管）。
 * 返回服务器知不知道我在哪（不知道也能发，只是不显示距离）。
 */
async function usePhoneLoc(knownOnServer: boolean): Promise<boolean> {
  if (inNativeApp()) return knownOnServer;
  return (await reportBrowserLocation()) || knownOnServer;
}

/** 候选地点下面那行小字：区 · 地址（有的地点地图给的地址就是区名，只写一遍） */
const pickSub = (p: PlacePick) => [p.district, p.addr === p.district ? '' : p.addr].filter(Boolean).join(' · ') || p.city;
/** 选定以后显示的那一行绿字 */
const locText = (loc: Loc | null, place: string, keepText = '') => {
  if (!loc || loc.q !== place.trim()) return '';
  if (loc.how === 'map') return `✓ ${loc.pick.name === place.trim() ? '' : `${loc.pick.name} · `}${pickSub(loc.pick)}`;
  if (loc.how === 'phone') return '✓ 用你手机现在的位置';
  return keepText;
};

/** 候选地点的列表（AI 聊天里的气泡、表单里弹的那一层共用） */
function PickList({ list, loc, q, onPick, onPhone, dead }: { list: PlacePick[]; loc: Loc | null; q: string; onPick: (p: PlacePick) => void; onPhone: () => void; dead?: boolean }) {
  const cur = loc && loc.q === q ? loc : null;
  return (
    <div style={dead ? { opacity: 0.5, pointerEvents: 'none' } : undefined}>
      {list.map((p) => {
        const on = cur?.how === 'map' && cur.pick.sig === p.sig;
        return (
          <div key={p.sig} className={`ev-pk-r${on ? ' on' : ''}`} data-pick={p.name} onClick={() => onPick(p)}>
            <Ic n="pin" s={15} />
            <div className="hn-grow"><b>{p.name}</b><small>{pickSub(p)}</small></div>
            {on && <Ic n="check" s={15} />}
          </div>
        );
      })}
      <div className={`ev-pk-x${cur?.how === 'phone' ? ' on' : ''}`} data-act="pick-phone" onClick={onPhone}>{list.length ? '都不是 · 用我现在的位置' : '用我现在的位置'}</div>
    </div>
  );
}

/**
 * 表单里点「查地图 / 换一个」弹的那一层：查一次，列出来让他点。
 * 地图查不了 → 不出列表，直接按「用我现在的位置」算（onDone 的第二个参数说明一下）。
 */
function PlaceSheet({ q, loc, onDone, onClose }: { q: string; loc: Loc | null; onDone: (loc: Loc, tip?: string) => void; onClose: () => void }) {
  const [r, setR] = useState<PlaceResult | null>(null);
  const [busy, setBusy] = useState(false);
  const phone = async (known: boolean, tip?: string) => {
    if (busy) return;
    setBusy(true);
    const has = await usePhoneLoc(known);
    onDone({ how: 'phone', q }, tip ?? (has ? undefined : '没拿到你的位置：活动照样能发，只是别人看不到离多远'));
  };
  useEffect(() => {
    let alive = true;
    void searchPlace(q).then((v) => {
      if (!alive) return;
      if (!v.ok) return void phone(v.hasLoc, '地图现在查不了，活动的位置先按你手机现在的位置算');
      setR(v);
    });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);
  return (
    <div className="hn-dim" onClick={onClose}>
      <div className="hn-sheet" data-info="place-sheet" onClick={(e) => e.stopPropagation()} style={{ paddingTop: 18 }}>
        <div style={{ fontSize: 17, fontWeight: 800 }}>集合地点在地图上是哪一个？</div>
        <div className="hn-t2" style={{ marginTop: 4, marginBottom: 10 }}>「{q}」 · 选了以后，别人能看到这个活动离他多远</div>
        {!r ? <div className="hn-t2" style={{ padding: '18px 0', textAlign: 'center' }}>{busy ? '正在取你的位置…' : '正在地图上找…'}</div> : (
          <>
            {r.list.length === 0 && <div className="hn-t2" style={{ lineHeight: 1.7, marginBottom: 8 }}>地图上没找到。关掉这一层，换个说法再查（加上区、地铁站、商场名）；或者：</div>}
            <PickList list={r.list} loc={loc} q={q} onPick={(p) => onDone({ how: 'map', q, pick: p })} onPhone={() => void phone(r.hasLoc)} />
          </>
        )}
        <button className="hn-btn flat" style={{ marginTop: 8, height: 46, fontSize: 15 }} onClick={onClose}>取消</button>
      </div>
    </div>
  );
}

/** 集合地点那一格（发起、修改共用）：一句话 + 下面一行「地图上选的是哪个」+ 右边「查地图 / 换一个」 */
function PlaceField({ value, loc, keepText, onChange, onFind }: { value: string; loc: Loc | null; keepText?: string; onChange: (v: string) => void; onFind: () => void }) {
  const text = locText(loc, value, keepText);
  const canFind = value.trim().length >= 2;
  return (
    <div className="tp-fld" style={{ alignItems: 'center' }}>
      <span>集合地点</span>
      <div className="ev-place">
        <input data-f="place" maxLength={60} value={value} placeholder="比如：龙泉驿地铁站 B 口" onChange={(e) => onChange(e.target.value)} />
        {canFind && <span className={`ev-picked${text ? '' : ' no'}`} data-info="picked">{text || '还没在地图上选'}</span>}
      </div>
      {canFind && <span className="ev-go" data-act="find-place" onClick={onFind}>{text ? '换一个' : '查地图'}</span>}
    </div>
  );
}

type ChatItem = { who: 'me' | 'ai'; text: string } | { who: 'picks'; q: string; list: PlacePick[]; hasLoc: boolean };
const HELLO = '想办个什么活动？一句话说完也行，比如：「周六早上 9 点龙泉山徒步，龙泉驿地铁站 B 口集合，男女各 4 个，AA」。';

export function EventPublishPage() {
  const nav = useNavigate();
  const back = useBack();
  const me = useApp((s) => s.user);
  const [toast, showToast] = useToast();
  const [mode, setMode] = useState<'ai' | 'form'>('ai');
  const [f, setF] = useState<Form>(EMPTY);
  const [loc, setLoc] = useState<Loc | null>(null);
  const [busy, setBusy] = useState(false);
  const [needKyc, setNeedKyc] = useState(false);
  const [finding, setFinding] = useState(false);
  // 和 AI 聊
  const [chat, setChat] = useState<ChatItem[]>([{ who: 'ai', text: HELLO }]);
  const [said, setSaid] = useState('');
  const [thinking, setThinking] = useState(false);
  const [missing, setMissing] = useState<string[] | null>(null);
  const [wallet, setWallet] = useState<{ start: number; now: number } | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const locRef = useRef(loc);
  locRef.current = loc;

  const loadWallet = () => api<AiWalletView>('/ai-wallet').then((w) => setWallet((p) => ({ start: p?.start ?? w.balanceMicro, now: w.balanceMicro }))).catch(() => {});
  useEffect(() => { if (mode === 'ai') void loadWallet(); }, [mode]);
  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [chat.length, thinking, missing, loc]);

  const place = f.place.trim();
  const located = !!loc && loc.q === place;

  /** AI 认出了集合地点（或者换了一个）：去地图上找，列出来让他点 */
  const findInChat = async (q: string) => {
    const r = await searchPlace(q);
    if (!r.ok) {
      const has = await usePhoneLoc(r.hasLoc);
      setLoc({ how: 'phone', q });
      setChat((c) => [...c, { who: 'ai', text: has ? '地图现在查不了，活动的位置先按你手机现在的位置算，集合地点的文字照样显示。' : '地图现在查不了，也不知道你现在在哪：活动照样能发，只是别人看不到离多远。' }]);
      return;
    }
    setChat((c) => [...c, { who: 'picks', q, list: r.list, hasLoc: r.hasLoc }]);
  };
  const pickPhone = async (q: string, known: boolean) => {
    const has = await usePhoneLoc(known);
    setLoc({ how: 'phone', q });
    if (!has) showToast('没拿到你的位置：活动照样能发，只是别人看不到离多远');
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
      const r = await api<{ draft: Record<string, unknown>; missing: string[]; reply: string }>('/event/ai', { method: 'POST', body: { text, draft: toDraft(f) } });
      const next = fromDraft(r.draft);
      setF(next);
      setMissing(r.missing);
      setChat((c) => [...c, { who: 'ai', text: r.reply }]);
      void loadWallet();
      const q = next.place.trim();
      // 集合地点是新认出来的、或者换了：重新在地图上找
      if (q.length >= 2 && locRef.current?.q !== q) {
        setLoc(null);
        await findInChat(q);
      }
    } catch (e: any) {
      const reason = reasonOf(e);
      if (reason === 'no_balance') fallToForm('牵豆不够了，改成自己填（不花牵豆）');
      else if (reason === 'need_key' || reason === 'key_invalid' || reason === 'key_no_balance') fallToForm('你的 Key 现在用不了，改成自己填');
      else if (reason === 'ai_down') fallToForm('AI 暂时没反应，改成自己填');
      else setChat((c) => [...c, { who: 'ai', text: e.message || '我这边出了点问题，再说一次，或者点右上角「自己填」。' }]);
    }
    setThinking(false);
  };

  const submit = async () => {
    if (busy) return;
    const lack = lackOf(f);
    if (lack) return showToast(lack);
    // 集合地点还没定在地图上是哪一个：先让他选
    if (!located) { showToast('先选一下集合地点在地图上是哪一个'); return setFinding(true); }
    setBusy(true);
    try {
      const city = savedCity();
      const body = {
        kind: f.kind, title: f.title.trim(), startAt: fromLocalInput(f.startAt), place, maleQuota: Number(f.male), femaleQuota: Number(f.female),
        feeType: f.feeType, ...(f.feeType === 2 ? { feeAmount: Number(f.feeAmount), feeTo: f.feeTo } : {}), note: f.note.trim(),
        ...(city ? { cityName: city } : {}), ...(loc?.how === 'map' ? { pick: loc.pick } : {}),
      };
      const r = await api<{ id: string }>('/event/create', { method: 'POST', body });
      showToast('发布成功，活动群已经建好');
      setTimeout(() => nav(`/event/${r.id}`, { replace: true }), 700);
    } catch (e: any) {
      if (reasonOf(e) === 'need_kyc') setNeedKyc(true);
      else {
        showToast(e.message || '没发布成功');
        // 地点的签名对不上（放太久、服务器换过密钥）：重新选
        if (String(e.message).includes('重新选')) setLoc(null);
      }
      setBusy(false);
    }
  };

  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF((p) => ({ ...p, [k]: v }));
  const used = wallet ? Math.max(0, wallet.start - wallet.now) / 1_000_000 : 0;
  const kyc = needKyc && (
    <Confirm
      title="先完成真人认证" body={<>发起活动要先做真人认证（身份证 + 刷脸），<KycFeeLine />。认证完回来再点一次发布。</>} ok="去认证"
      onOk={() => { if (!openNativeH5('/kyc?next=/me')) nav(`/kyc?next=${encodeURIComponent('/event/new')}`); }} onClose={() => setNeedKyc(false)}
    />
  );
  const sheet = finding && place.length >= 2 && (
    <PlaceSheet q={place} loc={loc} onClose={() => setFinding(false)} onDone={(l, tip) => { setLoc(l); setFinding(false); if (tip) showToast(tip); }} />
  );

  if (mode === 'ai') {
    const ready = missing !== null && missing.length === 0 && located && !thinking;
    /** 最后一组候选才能点（前面的是换地点之前的） */
    const lastPicks = chat.reduce((n, m, i) => (m.who === 'picks' ? i : n), -1);
    return (
      <div className="hn-page">
        {toast}
        <Nav title="发起活动" badge="人工智能" onBack={back} right={<span className="tp-swt" data-act="to-form" onClick={() => setMode('form')}>自己填</span>} />
        <div className="hn-scroll hn-chat">
          {chat.map((m, i) => (m.who === 'picks' ? (
            <div key={i} className="hn-br"><Orb /><div className="ev-pk" data-info="picks">
              <div className="ev-pk-h">{m.list.length ? '集合地点我在地图上找到这几个，是哪一个？' : `地图上没找到「${m.q}」。换个说法再说一次（加上区、地铁站、商场名），或者：`}</div>
              <PickList list={m.list} loc={loc} q={m.q} dead={i !== lastPicks || m.q !== place} onPick={(p) => setLoc({ how: 'map', q: m.q, pick: p })} onPhone={() => void pickPhone(m.q, m.hasLoc)} />
            </div></div>
          ) : m.who === 'me' ? (
            <div key={i} className="hn-br me"><div className="hn-bb me">{m.text}</div><div className="hn-meav" style={me?.avatar ? { backgroundImage: `url(${me.avatar})` } : undefined} /></div>
          ) : (
            <div key={i} className="hn-br"><Orb /><div className="hn-bb ai">{m.text}</div></div>
          )))}
          {thinking && <div className="hn-br"><Orb /><div className="hn-bb ai" style={{ color: 'var(--hn-ink3)' }}>正在认…</div></div>}
          {ready && (
            <div className="hn-br"><Orb /><div className="tp-pv ev-pv" data-info="preview">
              <div className="hn-row" style={{ gap: 8, alignItems: 'flex-start' }}><span className="ev-ty">{kindName(f.kind)}</span><b style={{ fontSize: 14, lineHeight: 1.55 }}>{f.title}</b></div>
              <div className="tp-kv"><span>时间</span>{whenFull(draftTime(f.startAt))}</div>
              <div className="tp-kv"><span>集合</span><div>{place}<small>{locText(loc, place)}</small></div></div>
              <div className="tp-kv"><span>人数</span>男 {f.male} · 女 {f.female}（算上你自己）</div>
              <div className="tp-kv"><span>费用</span>{feeLine({ type: f.feeType ?? 0, amount: Number(f.feeAmount) || 0, to: f.feeTo ?? 0 })}</div>
              {f.note && <div className="tp-kv"><span>说明</span>{f.note}</div>}
              <div className="hn-t3" style={{ marginTop: 7, lineHeight: 1.5 }}>都对就点「发布」。要改直接跟我说，比如「改成 8 点」「换个地方集合」。</div>
            </div></div>
          )}
          <div ref={endRef} />
        </div>
        <div className="hn-dock">
          {ready && (
            <div className="hn-row" style={{ marginBottom: 2 }}>
              <button className="hn-btn ghost" style={{ flex: 1, height: 46, fontSize: 15 }} data-act="to-form-edit" onClick={() => setMode('form')}>再改改</button>
              <button className="hn-btn" style={{ flex: 1.5, height: 46, fontSize: 15 }} data-act="submit" disabled={busy} onClick={submit}>{busy ? '正在发布…' : '发布'}</button>
            </div>
          )}
          <div className="hn-ibar">
            <input value={said} placeholder="说说你想办的活动…" onChange={(e) => setSaid(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && say()} />
            <button className="hn-send" disabled={!said.trim() || thinking} data-act="say" onClick={say}><Ic n="up" s={20} /></button>
          </div>
          {wallet && <div className="hn-cost" onClick={() => nav('/ai-fee')}>这次 AI 用了 <b>{used < 0.01 && used > 0 ? '不到 0.01' : used.toFixed(2)} 牵豆</b> · 还剩 <b>{(wallet.now / 1_000_000).toFixed(2)}</b> <Ic n="right" s={12} /></div>}
        </div>
        {sheet}
        {kyc}
      </div>
    );
  }

  const now = Date.now();
  return (
    <div className="hn-page" style={{ background: '#fbf7f5' }}>
      {toast}
      <Nav title="发起活动" onBack={back} right={<span className="tp-swt" data-act="to-ai" onClick={() => setMode('ai')}>AI 帮我填</span>} />
      <div className="hn-scroll" style={{ paddingBottom: 16 }}>
        <div className="ev-chips">
          {EVENT_KINDS.map(([k, name]) => <span key={k} className={f.kind === k ? 'on' : ''} data-kind={k} onClick={() => set('kind', k)}>{name}</span>)}
        </div>
        <div className="tp-fld"><span>标题</span><input data-f="title" maxLength={40} value={f.title} placeholder="做什么，比如：龙泉山徒步，下山吃火锅" onChange={(e) => set('title', e.target.value)} /></div>
        <div className="tp-fld"><span>时间</span><input data-f="startAt" type="datetime-local" min={toLocalInput(now + 3600_000)} max={toLocalInput(now + 30 * 86400_000)} value={f.startAt} onChange={(e) => set('startAt', e.target.value)} /></div>
        <PlaceField value={f.place} loc={loc} onChange={(v) => set('place', v)} onFind={() => setFinding(true)} />
        <div className="tp-f2">
          <div className="tp-fld"><span style={{ width: 40 }}>男生</span><input data-f="male" inputMode="numeric" value={f.male} placeholder="1～10" onChange={(e) => set('male', e.target.value.replace(/\D/g, '').slice(0, 2))} /><span style={{ width: 'auto' }}>人</span></div>
          <div className="tp-fld"><span style={{ width: 40 }}>女生</span><input data-f="female" inputMode="numeric" value={f.female} placeholder="1～10" onChange={(e) => set('female', e.target.value.replace(/\D/g, '').slice(0, 2))} /><span style={{ width: 'auto' }}>人</span></div>
        </div>
        <div className="ev-seg" data-f="feeType">
          {(['免费', 'AA', '我给参与的人钱'] as const).map((label, i) => <span key={i} className={f.feeType === i ? 'on' : ''} data-fee={i} onClick={() => set('feeType', i)}>{label}</span>)}
        </div>
        {f.feeType === 2 && (
          <div className="tp-f2" style={{ alignItems: 'stretch' }}>
            <div className="tp-fld" style={{ flex: 0.8 }}><span style={{ width: 52 }}>每人 ¥</span><input data-f="feeAmount" inputMode="numeric" value={f.feeAmount} placeholder="1～200" onChange={(e) => set('feeAmount', e.target.value.replace(/\D/g, '').slice(0, 3))} /></div>
            <div className="ev-seg" data-f="feeTo" style={{ margin: 0, flex: 1.2, borderRadius: 16 }}>
              {([[2, '给女生'], [1, '给男生'], [0, '都给']] as const).map(([v, label]) => <span key={v} className={f.feeTo === v ? 'on' : ''} style={{ height: 40 }} data-to={v} onClick={() => set('feeTo', v)}>{label}</span>)}
            </div>
          </div>
        )}
        <div className="tp-fld ta"><span>说明</span><textarea data-f="note" rows={3} maxLength={500} value={f.note} placeholder="路线、强度、要带什么（可以不填）" onChange={(e) => set('note', e.target.value)} /></div>
        <div className="hn-t3" style={{ margin: '0 28px 9px', lineHeight: 1.6 }}>人数算上你自己：你占自己那一边的一个名额。时间按北京时间，要在 1 小时以后、30 天以内。</div>
        <div className="ev-warn">活动在公共场所进行；钱的事都在线下，不在 App 里收付{f.feeType === 2 ? '；你写的「给参与的人钱」要当面给到' : ''}。活动里不要留电话、微信、网址。有人举报属实，活动会被下架。</div>
      </div>
      <div className="hn-dock"><button className="hn-btn" style={{ width: '100%' }} data-act="submit" disabled={busy} onClick={submit}>{busy ? '正在发布…' : '发布'}</button></div>
      {sheet}
      {kyc}
    </div>
  );
}

/** 发起人改时间、地点、说明。只把改了的项交上去；地点那句话没动、也没重新选，位置保持原样 */
export function EventEditPage() {
  const { id } = useParams<{ id: string }>();
  const nav = useNavigate();
  const back = useBack();
  const [toast, showToast] = useToast();
  const [d, setD] = useState<EventDetail | null>(null);
  const [err, setErr] = useState('');
  const [startAt, setStartAt] = useState('');
  const [place, setPlace] = useState('');
  const [note, setNote] = useState('');
  const [loc, setLoc] = useState<Loc | null>(null);
  const [finding, setFinding] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<EventDetail>(`/event/detail/${id}`).then((v) => {
      if (!v.canEdit) return setErr(v.btn === 'owner' ? '这个活动已经不能改了' : '这不是你发起的活动');
      setD(v);
      setStartAt(toLocalInput(v.startAt));
      setPlace(v.place);
      setNote(v.note);
      setLoc({ how: 'keep', q: v.place.trim() });
    }).catch((e: any) => setErr(e.message || '打不开这个活动'));
  }, [id]);

  if (!d) {
    return (
      <div className="hn-page" style={{ background: '#fbf7f5' }}>
        <Nav title="改活动" onBack={back} />
        <div className="tp-empty">{err || '加载中…'}</div>
      </div>
    );
  }
  const q = place.trim();
  const keepText = d.locFrom === 'map' ? `✓ ${[d.placeName === d.place ? '' : d.placeName, d.district, d.placeAddr].filter(Boolean).join(' · ')}` : d.locFrom === 'phone' ? '✓ 用的是你发布时手机的位置' : '没有位置（别人看不到离多远）';
  const submit = async () => {
    if (busy) return;
    const body: Record<string, unknown> = {};
    if (startAt && startAt !== toLocalInput(d.startAt)) body.startAt = fromLocalInput(startAt);
    if (note.trim() !== d.note) body.note = note.trim();
    const located = !!loc && loc.q === q;
    if (q !== d.place.trim() || (located && loc.how !== 'keep')) {
      if (q.length < 2) return showToast('请写集合地点');
      if (!located || loc.how === 'keep') { showToast('地点改了：先选一下它在地图上是哪一个'); return setFinding(true); }
      body.place = q;
      const city = savedCity();
      if (city) body.cityName = city;
      if (loc.how === 'map') body.pick = loc.pick;
    }
    if (!startAt) return showToast('请选开始时间');
    if (!Object.keys(body).length) return showToast('没有改动');
    setBusy(true);
    try {
      await api(`/event/mine/${d.id}/update`, { method: 'POST', body });
      showToast('改好了');
      setTimeout(() => ((window.history.state?.idx ?? 0) > 0 ? nav(-1) : nav(`/event/${d.id}`, { replace: true })), 700);
    } catch (e: any) {
      showToast(e.message || '没改成功');
      if (String(e.message).includes('重新选')) setLoc(null);
      setBusy(false);
    }
  };
  const now = Date.now();
  return (
    <div className="hn-page" style={{ background: '#fbf7f5' }}>
      {toast}
      <Nav title="改时间、地点、说明" onBack={back} />
      <div className="hn-scroll" style={{ paddingBottom: 16 }}>
        <div className="tp-box" style={{ margin: '2px 16px 10px' }}>
          <div className="hn-row" style={{ gap: 8 }}><span className="ev-ty">{d.kindName}</span><b className="tp-ell" style={{ fontSize: 14.5 }}>{d.title}</b></div>
          <div className="hn-t3" style={{ marginTop: 6, lineHeight: 1.6 }}>{feeLine(d.fee)} · 男 {d.male.quota} · 女 {d.female.quota}。类型、标题、费用不能改；人数回上一页改。</div>
        </div>
        <div className="tp-fld"><span>时间</span><input data-f="startAt" type="datetime-local" min={toLocalInput(now + 3600_000)} max={toLocalInput(now + 30 * 86400_000)} value={startAt} onChange={(e) => setStartAt(e.target.value)} /></div>
        <PlaceField value={place} loc={loc} keepText={keepText} onChange={setPlace} onFind={() => setFinding(true)} />
        <div className="tp-fld ta"><span>说明</span><textarea data-f="note" rows={4} maxLength={500} value={note} placeholder="路线、强度、要带什么（可以不填）" onChange={(e) => setNote(e.target.value)} /></div>
        <div className="hn-t3" style={{ margin: '2px 28px 0', lineHeight: 1.6 }}>时间、地点改了，群里会出一行提示，报了名的人各收到一条提醒。时间按北京时间，要在 1 小时以后、30 天以内。</div>
      </div>
      <div className="hn-dock"><button className="hn-btn" style={{ width: '100%' }} data-act="submit" disabled={busy} onClick={submit}>{busy ? '正在保存…' : '保存'}</button></div>
      {finding && q.length >= 2 && (
        <PlaceSheet q={q} loc={loc} onClose={() => setFinding(false)} onDone={(l, tip) => { setLoc(l); setFinding(false); if (tip) showToast(tip); }} />
      )}
    </div>
  );
}
