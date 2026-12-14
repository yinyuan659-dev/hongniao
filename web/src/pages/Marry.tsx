import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api } from '../api';
import { Ic, Nav, useBack, useToast } from '../hn';
import { copyText, openInBrowser, payEnv, payThanks, thanksTicket } from '../pay';
import { iapCapable, useIap } from '../iap';

/**
 * Marriage confirmation, thank-you payments ("谢媒") and referral rewards (2026-12-12). Server: houduan/src/marry/.
 * The flow the owner approved is design/18-xiemei-flow.html.
 *   /marry/:peerId  MarryWithPage  me and that person: start "we got married", answer, or — once both confirmed — the congratulation page
 *   /marry          MarryMinePage  my marriage (the congratulation page), or an explanation when there is none
 *   /thanks         ThanksPage     pay a thank-you: amount is up to the payer (520 yuan or more)
 *   /rewards        RewardsPage    what I earned as a referrer: frozen / withdrawable / being withdrawn / withdrawn, never who paid
 * Rules that must stay visible wherever paying is offered: voluntary, any amount or nothing, buys no exposure and no feature, not refunded.
 *
 * Inside the iPhone App (payEnv() is ios_app) Alipay, "pay in the browser" and any hint to pay elsewhere never appear (Apple's rules;
 * same as top-ups in AiFee.tsx). Since 2026-12-14 a thank-you there is an App Store in-app purchase, five fixed amounts
 * (com.wh.hongniang.thanks.<yuan>): offered only when the App declares bridge version 2 (window.__hnIap >= 2), the server lists
 * thank-you products (config.thanksProducts) and Apple has them — useIap(…, 'thanks') is non-null exactly then. Otherwise the iPhone
 * App shows no way to pay at all, as before.
 *
 * Rewards (2026-12-14): every reward is frozen for a while, then withdrawable; the referrer withdraws everything withdrawable in
 * one go, the platform pays it by hand to the referrer's payee code, the referrer confirms.
 */

interface Brief { id: string; nickname: string; avatar: string }
interface MarryState {
  on: boolean;
  mutual: boolean;
  /** none | waiting (I clicked) | asked (they clicked, I answer) | confirmed | denied (they said no) | taken (one of us is confirmed with someone else) */
  state: string;
  peer: Brief | null;
  at: string | null;
  canClaim: boolean;
  expireDays: number;
}
interface MarryMine {
  on: boolean;
  married: { id: string; peer: Brief | null; at: string | null } | null;
  thanks: { orderNo: string; amount: string; at: string | null }[];
  thanksTotal: string;
  min: number;
  max: number;
  quick: number[];
}
/** state: frozen | available | withdrawing | withdrawn | hold | void */
interface Reward { id: string; at: string; paid: string; rate: number; reward: string; state: string; availableAt: string | null }
/** status: pending | sent | done | dispute | rejected */
interface Withdraw { id: string; at: string; amount: string; count: number; status: string; sentAt: string | null; doneAt: string | null; rejectReason: string }
interface RewardsView {
  on: boolean; payeeReady: boolean;
  frozen: string; available: string; withdrawing: string; withdrawn: string;
  minWithdraw: number; canWithdraw: boolean;
  /** The withdrawal still going on (pending / sent / dispute), if any */
  open: Withdraw | null;
  list: Reward[]; withdraws: Withdraw[]; autoDoneDays: number;
}

const day = (s: string | null) => (s ? new Date(s).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' }) : '');
const shortDay = (s: string | null) => (s ? new Date(s).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) : '');
const bg = { background: '#fbf7f5' };

function Empty({ icon = 'info', title, text }: { icon?: string; title: string; text?: string }) {
  return (
    <div style={{ padding: '56px 30px 0', textAlign: 'center' }}>
      <span className="hn-sq lg" style={{ margin: '0 auto', width: 56, height: 56, borderRadius: 18 }}><Ic n={icon} s={26} /></span>
      <div style={{ fontSize: 18, fontWeight: 800, marginTop: 16 }}>{title}</div>
      {text && <div className="hn-t2" style={{ marginTop: 8, lineHeight: 1.7, fontSize: 13.5, whiteSpace: 'pre-line' }}>{text}</div>}
    </div>
  );
}

/**
 * The congratulation page: who, since when, the thank-you entry and what I have given so far.
 * In the iPhone App the entry appears only when a thank-you can be bought there (see the top of this file).
 * onPaid: a thank-you bought earlier in the App was delivered just now — the caller fetches `mine` again.
 */
function Blessing({ peer, at, mine, onPaid }: { peer: Brief | null; at: string | null; mine: MarryMine | null; onPaid: () => void }) {
  const nav = useNavigate();
  const ios = payEnv() === 'ios_app';
  const iap = useIap(onPaid, 'thanks');
  const canPay = !ios || !!iap;
  return (
    <>
      <div style={{ padding: '40px 30px 0', textAlign: 'center' }}>
        <span className="hn-sq lg" style={{ margin: '0 auto', width: 64, height: 64, borderRadius: 22, background: 'linear-gradient(135deg,#ff3d63,#ff8469)', color: '#fff' }}><Ic n="heart" s={30} /></span>
        <div style={{ fontSize: 22, fontWeight: 800, marginTop: 18 }}>恭喜你们</div>
        <div className="hn-t2" data-marry="confirmed" style={{ marginTop: 8, lineHeight: 1.7, fontSize: 14 }}>你和 <b style={{ color: 'var(--hn-ink)' }}>{peer?.nickname ?? 'TA'}</b> 确认结婚了{at ? <><br />{day(at)}</> : null}</div>
        <div className="hn-t3" style={{ marginTop: 10, lineHeight: 1.7 }}>从现在起，你们不会再被推荐给别人，也不会再收到新的推荐。<br />聊天、动态照常能用。</div>
      </div>
      {canPay && mine?.on && (
        <div className="hn-pad" style={{ marginTop: 24 }}>
          <div className="hn-glass" style={{ padding: 16 }}>
            <div style={{ fontWeight: 800, fontSize: 16 }}>谢媒</div>
            <div className="hn-t2" data-info="thanks-rules" style={{ marginTop: 6, fontSize: 13, lineHeight: 1.7 }}>完全自愿：{ios ? '谢多少自己选' : '金额自己定'}，不给也行。谢媒不换任何曝光或功能，付了不退。</div>
            <button className="hn-btn" data-act="thanks" style={{ marginTop: 12 }} onClick={() => nav('/thanks')}>{mine.thanks.length ? '再谢一次' : '谢媒'}</button>
          </div>
        </div>
      )}
      {!!mine?.thanks.length && (
        <div className="hn-pad" style={{ marginTop: 14 }}>
          <div className="hn-t3" style={{ padding: '0 4px 6px' }}>我谢过的（一共 ¥{mine.thanksTotal}）</div>
          <div className="hn-glass" style={{ overflow: 'hidden' }}>
            {mine.thanks.map((t, i) => (
              <div key={t.orderNo} className={`hn-lg${i ? ' top' : ''}`} style={{ cursor: 'default' }}>
                <div className="hn-grow" style={{ fontSize: 14 }}>{day(t.at)}</div><span className="hn-num" style={{ fontWeight: 700 }}>¥{t.amount}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

/** Me and that person */
export function MarryWithPage() {
  const { peerId = '' } = useParams();
  const back = useBack();
  const [s, setS] = useState<MarryState | null>(null);
  const [mine, setMine] = useState<MarryMine | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState<'claim' | 'no' | null>(null);
  const [toast, showToast] = useToast();

  const load = () => api<MarryState>(`/marry/with/${peerId}`).then((v) => { setS(v); setErr(''); }).catch((e: any) => setErr(e.message || '加载失败'));
  useEffect(() => { void load(); }, [peerId]);
  useEffect(() => { if (s?.state === 'confirmed') api<MarryMine>('/marry/mine').then(setMine).catch(() => {}); }, [s?.state]);

  const act = async (path: string, body: Record<string, unknown>) => {
    if (busy) return;
    setBusy(true);
    setAsk(null);
    try {
      setS(await api<MarryState>(path, { method: 'POST', body }));
    } catch (e: any) {
      showToast(e.message || '没有成功，请稍后再试');
      void load();
    }
    setBusy(false);
  };
  const name = s?.peer?.nickname ?? 'TA';

  return (
    <div className="hn-page" style={bg}>
      {toast}
      <Nav title="我们结婚了" onBack={back} />
      <div className="hn-scroll" style={{ paddingBottom: 30 }}>
        {!s && <div className="hn-t2" style={{ textAlign: 'center', padding: 60 }}>{err || '加载中…'}</div>}
        {s?.state === 'confirmed' && <Blessing peer={s.peer} at={s.at} mine={mine} onPaid={() => { api<MarryMine>('/marry/mine').then(setMine).catch(() => {}); }} />}
        {s && s.state !== 'confirmed' && !s.on && <Empty title="这个功能暂时没有开放" />}
        {s && s.on && s.state === 'taken' && <Empty title="现在不能在这里确认结婚" text="你们当中已经有人和别人确认过结婚了。" />}
        {s && s.on && (s.state === 'none' || s.state === 'denied') && (
          s.mutual ? (
            <>
              <Empty icon="heart" title={`你和 ${name} 结婚了吗？`} text={`${s.state === 'denied' ? '上一次对方没有确认。\n' : ''}点了以后会告诉 ${name}，TA 也确认了才算数。\n两个人都确认以后，你们不会再被推荐给别人。`} />
              <div className="hn-pad" style={{ marginTop: 26 }}>
                <button className="hn-btn" data-act="claim" disabled={busy || !s.canClaim} onClick={() => setAsk('claim')}>我们结婚了</button>
                <div className="hn-t3" style={{ textAlign: 'center', marginTop: 10, lineHeight: 1.7 }}>点错了自己撤不回来，要联系平台处理。</div>
              </div>
            </>
          ) : <Empty title="还不能在这里确认" text="互相喜欢的两个人才能确认结婚。" />
        )}
        {s && s.on && s.state === 'waiting' && <Empty icon="clock" title={`等 ${name} 确认`} text={`已经告诉 TA 了。TA 确认以后，你们都会收到提醒。\n${s.expireDays} 天没有回应的话，这一条自动作废，可以重新发起。`} />}
        {s && s.on && s.state === 'asked' && (
          <>
            <Empty icon="heart" title={`${name} 说你们结婚了`} text={'是真的吗？\n你点了「是的」才算数。确认以后，你们不会再被推荐给别人。'} />
            <div className="hn-pad" style={{ marginTop: 26 }}>
              <button className="hn-btn" data-act="yes" disabled={busy} onClick={() => act('/marry/respond', { peerId, yes: true })}>是的，我们结婚了</button>
              <button className="hn-btn ghost" data-act="no" style={{ marginTop: 12 }} disabled={busy} onClick={() => setAsk('no')}>不是</button>
            </div>
          </>
        )}
      </div>
      {ask && (
        <div className="hn-dim center" onClick={() => setAsk(null)}>
          <div className="hn-dialog" onClick={(e) => e.stopPropagation()}>
            <div style={{ fontSize: 16.5, fontWeight: 800 }}>{ask === 'claim' ? `确定你和 ${name} 已经结婚了？` : `确定不是？`}</div>
            <div className="hn-t2" style={{ marginTop: 6, fontSize: 13, lineHeight: 1.7 }}>{ask === 'claim' ? '会马上告诉对方。两个人都确认以后不能自己撤销。' : `会告诉 ${name}「对方没有确认」。`}</div>
            <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
              <button className="hn-btn ghost" style={{ flex: 1 }} onClick={() => setAsk(null)}>再想想</button>
              <button className="hn-btn" data-act="sure" style={{ flex: 1 }} onClick={() => (ask === 'claim' ? act('/marry/claim', { peerId }) : act('/marry/respond', { peerId, yes: false }))}>确定</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** My marriage */
export function MarryMinePage() {
  const back = useBack();
  const [m, setM] = useState<MarryMine | null>(null);
  const [err, setErr] = useState('');
  const load = () => { api<MarryMine>('/marry/mine').then(setM).catch((e: any) => setErr(e.message || '加载失败')); };
  useEffect(load, []);
  return (
    <div className="hn-page" style={bg}>
      <Nav title="我们结婚了" onBack={back} />
      <div className="hn-scroll" style={{ paddingBottom: 30 }}>
        {!m && <div className="hn-t2" style={{ textAlign: 'center', padding: 60 }}>{err || '加载中…'}</div>}
        {m?.married && <Blessing peer={m.married.peer} at={m.married.at} mine={m} onPaid={load} />}
        {m && !m.married && (m.on
          ? <Empty icon="heart" title="还没有确认结婚" text={'和对方互相喜欢以后，在你们的聊天页右上角点「我们结婚了」。\n两个人都确认了才算数。'} />
          : <Empty title="这个功能暂时没有开放" />)}
      </div>
    </div>
  );
}

/** Pay a thank-you */
export function ThanksPage() {
  const nav = useNavigate();
  const back = useBack();
  const [m, setM] = useState<MarryMine | null>(null);
  const [err, setErr] = useState('');
  const [amount, setAmount] = useState(0);
  const [custom, setCustom] = useState('');
  const [busy, setBusy] = useState(false);
  /** Android App without the "open the browser" action: the link to copy */
  const [link, setLink] = useState('');
  const [toast, showToast] = useToast();
  const env = payEnv();
  // iPhone App: App Store in-app purchase, five fixed amounts. Null unless everything it needs is there (see the top of this file);
  // while it is null the iPhone App shows no way to pay. Never non-null outside the iPhone App.
  const iap = useIap(() => showToast('你之前付的那笔谢媒已经收到了，谢谢你'), 'thanks');
  const [pid, setPid] = useState('');
  const [buying, setBuying] = useState(false);
  /** Bought in the App just now: what to say on the "thank you" panel */
  const [thanked, setThanked] = useState('');
  const item = iap ? iap.items.find((i) => i.id === pid) ?? iap.items[0] : null;
  // A capable App gets a few seconds to hear back from Apple before the page says there is nothing to buy here
  const [asking, setAsking] = useState(() => iapCapable('thanks'));
  useEffect(() => {
    const timer = window.setTimeout(() => setAsking(false), 6000);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => { api<MarryMine>('/marry/mine').then((v) => { setM(v); setAmount(v.quick[1] ?? v.quick[0] ?? v.min); }).catch((e: any) => setErr(e.message || '加载失败')); }, []);
  // Back from Alipay with the page restored as it was ("please wait…"): make the button usable again
  useEffect(() => {
    const on = () => { if (document.visibilityState === 'visible') setBusy(false); };
    document.addEventListener('visibilitychange', on);
    window.addEventListener('pageshow', on);
    return () => { document.removeEventListener('visibilitychange', on); window.removeEventListener('pageshow', on); };
  }, []);

  const yuan = custom !== '' ? Number(custom) : amount;
  const valid = !!m && Number.isInteger(yuan) && yuan >= m.min && yuan <= m.max;
  const pay = async () => {
    if (!valid || busy) return;
    setBusy(true);
    try {
      if (env === 'browser') {
        await payThanks(yuan);
        return; // the whole page went to Alipay
      }
      // WeChat and the Android App cannot pay here: a ticket, then the phone's browser
      const t = await thanksTicket();
      if (env === 'wechat') {
        nav(`/pay/go?t=${t.ticket}&k=thanks&y=${yuan}`);
        return;
      }
      const url = `${t.url}&y=${yuan}`;
      if (!openInBrowser(url)) setLink(url);
    } catch (e: any) {
      showToast(e.message || '没有成功，请稍后再试');
    }
    setBusy(false);
  };

  /** iPhone App: tell native which product to buy and wait for its answer (buying, handing the receipt to the server and telling Apple are native's job) */
  const buyIap = async () => {
    if (!iap || !item || buying) return;
    setBuying(true);
    const r = await iap.buy(item.id);
    setBuying(false);
    if (r.state === 'credited') setThanked(r.message || `谢媒 ${item.price} 已收到，谢谢你。祝你们幸福`);
    else if (r.state === 'dup') showToast(r.message || '这笔谢媒已经收到过了');
    else if (r.state === 'pending') showToast('这笔购买还在等批准，批准以后会自动记上');
    else if (r.state === 'off') showToast(r.message || '现在还不能购买。这笔购买不会丢，开放以后会自动记上');
    else if (r.state === 'rejected' || r.state === 'failed') showToast(r.message || '没有买成，请稍后再试');
    // cancelled (the user closed Apple's sheet), busy (the previous purchase is still running): nothing to say
  };

  return (
    <div className="hn-page" style={bg}>
      {toast}
      <Nav title="谢媒" onBack={back} />
      <div className="hn-scroll" style={{ paddingBottom: 30 }}>
        {!m && <div className="hn-t2" style={{ textAlign: 'center', padding: 60 }}>{err || '加载中…'}</div>}
        {m && (!m.on || !m.married) && <Empty title={m.on ? '还不能谢媒' : '这个功能暂时没有开放'} text={m.on ? '两个人都确认结婚以后才有谢媒。' : undefined} />}
        {/* iPhone App without everything in-app purchase needs: no entry leads here; if someone gets here anyway, nothing about paying is shown */}
        {m && m.on && m.married && env === 'ios_app' && !item && !thanked && (asking ? <div className="hn-t2" style={{ textAlign: 'center', padding: 60 }}>加载中…</div> : <Empty title="这里不能付款" />)}
        {m && m.on && m.married && env === 'ios_app' && thanked && (
          <>
            <Empty icon="heart" title="谢谢你" text={thanked} />
            <div className="hn-pad" style={{ marginTop: 26 }}><button className="hn-btn" data-act="thanked-back" onClick={() => nav('/marry', { replace: true })}>回去看看</button></div>
          </>
        )}
        {/* iPhone App, in-app purchase: the amounts and prices are the ones Apple has; no Alipay, no browser, no other way to pay is mentioned */}
        {m && m.on && m.married && env === 'ios_app' && item && !thanked && (
          <>
            <div className="hn-pad" style={{ marginTop: 10 }}>
              <div className="hn-glass" data-info="thanks-rules" style={{ padding: '12px 14px', fontSize: 13, lineHeight: 1.7, color: 'var(--hn-ink2)' }}>
                谢媒完全自愿：<b style={{ color: 'var(--hn-ink)' }}>谢多少自己选，不给也行</b>。谢媒不换任何曝光或功能。<b style={{ color: 'var(--hn-ink)' }}>付了不退</b>，请想好再付。
              </div>
            </div>
            <div className="hn-ttl" style={{ marginTop: 14 }}>谢多少</div>
            <div className="hn-pad" style={{ marginTop: 8 }}>
              <div className="hn-tiles">
                {iap!.items.map((i) => (
                  <div key={i.id} data-iap-item={i.id} className={`hn-tile${item.id === i.id ? ' on' : ''}`} style={{ fontSize: 15 }} onClick={() => !buying && setPid(i.id)}>{i.price}</div>
                ))}
              </div>
            </div>
            <div className="hn-pad" style={{ marginTop: 18 }}>
              <button className="hn-btn" data-iap="buy" disabled={buying} onClick={buyIap}>{buying ? '请稍等…' : `谢媒 ${item.price}`}</button>
            </div>
            <div className="hn-t3" data-iap="note" style={{ textAlign: 'center', marginTop: 10, padding: '0 20px', lineHeight: 1.6 }}>通过 App Store 购买</div>
          </>
        )}
        {m && m.on && m.married && env !== 'ios_app' && (
          <>
            <div className="hn-pad" style={{ marginTop: 10 }}>
              <div className="hn-glass" data-info="thanks-rules" style={{ padding: '12px 14px', fontSize: 13, lineHeight: 1.7, color: 'var(--hn-ink2)' }}>
                谢媒完全自愿：<b style={{ color: 'var(--hn-ink)' }}>金额自己定，不给也行</b>。谢媒不换任何曝光或功能。<b style={{ color: 'var(--hn-ink)' }}>付了不退</b>，请想好再付。
              </div>
            </div>
            <div className="hn-ttl" style={{ marginTop: 14 }}>谢多少</div>
            <div className="hn-pad" style={{ marginTop: 8 }}>
              <div className="hn-tiles">
                {m.quick.map((a) => (
                  <div key={a} className={`hn-tile${custom === '' && amount === a ? ' on' : ''}`} onClick={() => { setAmount(a); setCustom(''); }}>{a}<small>元</small></div>
                ))}
              </div>
              <div className="hn-field" style={{ marginTop: 12 }}>
                <input data-in="amount" inputMode="numeric" maxLength={5} value={custom} placeholder={`自己填（${m.min}～${m.max} 元，整数）`} onChange={(e) => setCustom(e.target.value.replace(/\D/g, '').replace(/^0+/, ''))} />
              </div>
            </div>
            <div className="hn-pad" style={{ marginTop: 18 }}>
              <button className="hn-btn" data-act="pay" disabled={busy || !valid} onClick={pay}>
                {busy ? '请稍等…' : !valid ? `金额要在 ${m.min}～${m.max} 元之间` : env === 'browser' ? `支付宝支付 ¥${yuan.toFixed(2)}` : `去浏览器付款 ¥${yuan.toFixed(2)}`}
              </button>
            </div>
            {env === 'android_app' && <div className="hn-t3" style={{ textAlign: 'center', marginTop: 10, padding: '0 20px', lineHeight: 1.6 }}>会打开手机浏览器，用支付宝付款</div>}
            {env === 'wechat' && <div className="hn-t3" style={{ textAlign: 'center', marginTop: 10, padding: '0 20px', lineHeight: 1.6 }}>微信里打不开支付宝，下一步教你换到手机浏览器里付款</div>}
            {link && (
              <div className="hn-pad" style={{ marginTop: 14 }}>
                <div className="hn-glass" style={{ padding: 14, fontSize: 13, lineHeight: 1.7 }}>
                  这个版本的 App 打不开浏览器。请复制链接，到手机浏览器的地址栏里粘贴打开（10 分钟内有效）。
                  <button className="hn-btn ghost" style={{ marginTop: 10 }} onClick={async () => showToast((await copyText(link)) ? '链接已复制' : '复制不了，请长按自己复制')}><Ic n="copy" s={15} />复制链接</button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

const REWARD_STATE: Record<string, [string, string]> = {
  frozen: ['冻结中', '#b26a00'], available: ['可提现', '#12a25e'], withdrawing: ['提现中', '#1677ff'], withdrawn: ['已提现', '#8c7d83'],
  hold: ['暂缓发放', '#8c7d83'], void: ['已取消', '#8c7d83'],
};
const WITHDRAW_STATE: Record<string, [string, string]> = {
  pending: ['等平台打款', '#b26a00'], sent: ['平台已打款', '#1677ff'], done: ['已收到', '#12a25e'], dispute: ['你说没收到 · 平台处理中', '#d4380d'], rejected: ['已退回', '#8c7d83'],
};

/** What I earned as a referrer: four sums, the withdraw button, my withdrawals, every reward */
export function RewardsPage() {
  const nav = useNavigate();
  const back = useBack();
  const [v, setV] = useState<RewardsView | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  /** Asking "withdraw all of it?" */
  const [ask, setAsk] = useState(false);
  /** The withdrawal being disputed and what the referrer writes */
  const [dis, setDis] = useState<{ id: string; note: string } | null>(null);
  const [toast, showToast] = useToast();

  const load = () => api<RewardsView>('/marry/rewards').then((r) => { setV(r); setErr(''); }).catch((e: any) => setErr(e.message || '加载失败'));
  useEffect(() => { void load(); }, []);
  /** Each of the three actions answers with the page as it is afterwards */
  const act = async (path: string, body?: Record<string, unknown>, okText?: string) => {
    if (busy) return;
    setBusy(true);
    setAsk(false);
    try {
      setV(await api<RewardsView>(path, { method: 'POST', body: body ?? {} }));
      setDis(null);
      if (okText) showToast(okText);
    } catch (e: any) {
      showToast(e.message || '没有成功，请稍后再试');
      void load();
    }
    setBusy(false);
  };

  /** Why the button cannot be pressed right now ('' = it can) */
  const why = !v || v.canWithdraw ? ''
    : v.open ? '上一笔提现结束以后才能再提'
      : !v.payeeReady ? '要先有审核通过的收款码'
        : `可提现的满 ${v.minWithdraw} 元才能提`;
  const sums: [string, string, string][] = v ? [['frozen', '冻结中', v.frozen], ['withdrawing', '提现中', v.withdrawing], ['withdrawn', '已提现', v.withdrawn]] : [];

  return (
    <div className="hn-page" style={bg}>
      {toast}
      <Nav title="推荐奖励" onBack={back} />
      <div className="hn-scroll" style={{ paddingBottom: 30 }}>
        {!v && <div className="hn-t2" style={{ textAlign: 'center', padding: 60 }}>{err || '加载中…'}</div>}
        {v && !v.on && v.list.length === 0 && v.withdraws.length === 0 && <Empty title="推荐奖励还没有开放" text={'你推荐的人结婚并自愿谢媒以后，平台按比例给你发奖励。\n开放以后在这里看得到。'} />}
        {v && (v.on || v.list.length > 0 || v.withdraws.length > 0) && (
          <>
            <div className="hn-pad" style={{ marginTop: 10 }}>
              <div className="hn-glass" style={{ padding: '14px 16px' }}>
                <div className="hn-t3">可提现</div>
                <div className="hn-num" data-sum="available" style={{ fontSize: 28, fontWeight: 800, marginTop: 2 }}>¥{v.available}</div>
                <div style={{ display: 'flex', marginTop: 12, paddingTop: 12, borderTop: '1px solid rgba(43,28,34,.08)' }}>
                  {sums.map(([k, label, yuan]) => (
                    <div key={k} style={{ flex: 1 }}><div className="hn-t3">{label}</div><div className="hn-num" data-sum={k} style={{ fontSize: 16, fontWeight: 700, marginTop: 2 }}>¥{yuan}</div></div>
                  ))}
                </div>
                <button className="hn-btn" data-act="withdraw" style={{ marginTop: 14 }} disabled={busy || !v.canWithdraw} onClick={() => setAsk(true)}>{v.canWithdraw ? `提现 ¥${v.available}` : '提现'}</button>
                {why && <div className="hn-t3" data-info="withdraw-why" style={{ textAlign: 'center', marginTop: 8 }}>{why}</div>}
              </div>
            </div>
            {!v.payeeReady && (
              <div className="hn-banner" data-info="need-payee" style={{ marginTop: 12, cursor: 'pointer' }} onClick={() => nav('/payee')}>
                <Ic n="info" s={15} style={{ marginTop: 2 }} /><span>平台把提现打到你自己的收款码。你还没有审核通过的收款码：<b>去「收款方式」上传 ›</b>（要先做真人认证）</span>
              </div>
            )}
            {v.payeeReady && <div className="hn-t3" data-act="payee" style={{ padding: '12px 22px 0', cursor: 'pointer' }} onClick={() => nav('/payee')}>提现打到你的收款码 · <b style={{ color: 'var(--hn-rose)' }}>看一下收款方式 ›</b></div>}
            <div className="hn-t3" style={{ padding: '14px 22px 6px', lineHeight: 1.7 }}>你推荐的人结婚并自愿谢媒以后，平台从实际收到的谢媒里按比例分给你。每一笔奖励先冻结一段时间，到期以后可以提现：一次提走全部可提现的，满 {v.minWithdraw} 元才能提，由平台人工打到你的收款码。只算你直接推荐的人。</div>

            {v.withdraws.length > 0 && (
              <>
                <div className="hn-ttl" style={{ marginTop: 8 }}>提现记录</div>
                <div className="hn-pad" style={{ marginTop: 8 }}>
                  {v.withdraws.map((w) => {
                    const [label, color] = WITHDRAW_STATE[w.status] ?? [w.status, '#8c7d83'];
                    return (
                      <div key={w.id} className="hn-glass" data-withdraw={w.status} style={{ padding: '13px 15px', marginBottom: 10 }}>
                        <div style={{ display: 'flex', alignItems: 'baseline' }}>
                          <b className="hn-num" style={{ fontSize: 18 }}>¥{w.amount}</b>
                          <span style={{ marginLeft: 'auto', fontSize: 12.5, fontWeight: 600, color }}>{label}</span>
                        </div>
                        <div className="hn-t3" style={{ marginTop: 4, lineHeight: 1.6 }}>{shortDay(w.at)} 申请 · {w.count} 笔奖励</div>
                        {w.status === 'pending' && <div className="hn-t3" style={{ marginTop: 6, lineHeight: 1.6 }}>平台会人工打到你的收款码，打了以后这里会变，也会提醒你。</div>}
                        {w.status === 'rejected' && w.rejectReason && <div className="hn-t3" style={{ marginTop: 6, lineHeight: 1.6 }}>原因：{w.rejectReason}</div>}
                        {w.status === 'done' && w.doneAt && <div className="hn-t3" style={{ marginTop: 6, lineHeight: 1.6 }}>{shortDay(w.doneAt)} 结清</div>}
                        {w.status === 'sent' && (
                          <>
                            <div className="hn-t3" style={{ marginTop: 6, lineHeight: 1.6 }}>平台在 {shortDay(w.sentAt)} 打到了你的收款码。{v.autoDoneDays} 天没有点的话自动算收到。</div>
                            <div style={{ display: 'flex', gap: 10, marginTop: 10 }}>
                              <button className="hn-btn ghost" data-act="dispute" style={{ flex: 1, height: 40 }} disabled={busy} onClick={() => setDis({ id: w.id, note: '' })}>没收到</button>
                              <button className="hn-btn" data-act="received" style={{ flex: 1, height: 40 }} disabled={busy} onClick={() => act(`/marry/withdraw/${w.id}/received`)}>收到了</button>
                            </div>
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            <div className="hn-ttl" style={{ marginTop: 8 }}>奖励明细</div>
            <div className="hn-pad" style={{ marginTop: 8 }}>
              {v.list.length === 0 && <div className="hn-glass hn-t2" style={{ padding: 22, textAlign: 'center' }}>还没有奖励</div>}
              {v.list.map((r) => {
                const [label, color] = REWARD_STATE[r.state] ?? [r.state, '#8c7d83'];
                return (
                  <div key={r.id} className="hn-glass" data-reward={r.state} style={{ padding: '13px 15px', marginBottom: 10 }}>
                    <div style={{ display: 'flex', alignItems: 'baseline' }}>
                      <b className="hn-num" style={{ fontSize: 18, ...(r.state === 'void' ? { textDecoration: 'line-through', color: 'var(--hn-ink3)' } : {}) }}>¥{r.reward}</b>
                      <span style={{ marginLeft: 'auto', fontSize: 12.5, fontWeight: 600, color }}>{label}</span>
                    </div>
                    <div className="hn-t3" style={{ marginTop: 4, lineHeight: 1.6 }}>{shortDay(r.at)} · 你推荐的一位用户谢媒 ¥{r.paid}，按 {r.rate}% 算</div>
                    {r.state === 'frozen' && r.availableAt && <div className="hn-t3" style={{ marginTop: 4, lineHeight: 1.6 }}>{day(r.availableAt)}以后可以提现</div>}
                    {r.state === 'void' && <div className="hn-t3" style={{ marginTop: 4, lineHeight: 1.6 }}>这一笔不发放</div>}
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>
      {ask && v && (
        <div className="hn-dim center" onClick={() => setAsk(false)}>
          <div className="hn-dialog" onClick={(e) => e.stopPropagation()}>
            <div style={{ fontSize: 16.5, fontWeight: 800 }}>提现 ¥{v.available}？</div>
            <div className="hn-t2" style={{ marginTop: 6, fontSize: 13, lineHeight: 1.7 }}>会把现在可提现的全部提出来。平台人工打到你的收款码，打了以后会提醒你；这一笔结束以前不能再提第二笔。</div>
            <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
              <button className="hn-btn ghost" style={{ flex: 1 }} onClick={() => setAsk(false)}>再想想</button>
              <button className="hn-btn" data-act="withdraw-sure" style={{ flex: 1 }} disabled={busy} onClick={() => act('/marry/withdraw', undefined, '已经申请提现')}>提现</button>
            </div>
          </div>
        </div>
      )}
      {dis && (
        <div className="hn-dim center" onClick={() => setDis(null)}>
          <div className="hn-dialog" onClick={(e) => e.stopPropagation()}>
            <div style={{ fontSize: 16.5, fontWeight: 800 }}>没有收到这笔提现？</div>
            <div className="hn-t2" style={{ marginTop: 6, fontSize: 13, lineHeight: 1.7 }}>先看一眼微信 / 支付宝的收款记录。确实没有的话告诉平台，平台会核对后处理。</div>
            <div className="hn-field" style={{ marginTop: 12, boxShadow: 'none', background: '#faf6f6' }}>
              <input maxLength={100} value={dis.note} placeholder="可以写一句情况（不写也行）" onChange={(e) => setDis({ ...dis, note: e.target.value })} />
            </div>
            <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
              <button className="hn-btn ghost" style={{ flex: 1 }} onClick={() => setDis(null)}>再看看</button>
              <button className="hn-btn" data-act="dispute-sure" style={{ flex: 1 }} disabled={busy} onClick={() => act(`/marry/withdraw/${dis.id}/dispute`, { note: dis.note })}>告诉平台</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
