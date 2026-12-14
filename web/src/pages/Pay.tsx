import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, getToken, reasonOf } from '../api';
import { Ic, useToast } from '../hn';
import { copyText, lastOrder, payByTicket, payEnv, PayOrderView, payThanksByTicket } from '../pay';

/**
 * 充值用的两页，都不用登录：
 *   /pay/go?t=凭条      在手机的系统浏览器里给某个号充值（安卓 App、微信里不能直接付，换到浏览器里付）。PayGoPage
 *   /pay/result?no=单号  付完（或者中途退出）从支付宝跳回来看结果。PayResultPage
 * 「凭条」是 App / 微信里登录着的网页向服务器要的一串随机字，10 分钟有效，只能用来给那个号下充值单（后端 pay.service.ts）。
 * 入账不靠这两页：到没到账只认服务器收到的支付宝通知（或者服务器自己去查单），这里只是来问一声。
 */

const AMOUNTS = [1, 5, 10, 30, 50, 100];

interface TicketInfo {
  nickname: string;
  shortId: string;
  amounts: number[];
  canTopup: boolean;
  /**
   * topup (default) | thanks: a ticket for a thank-you payment ("谢媒", pages/Marry.tsx)
   * | recover: the beans a face recovery needs (pages/Recover.tsx). One fixed amount; the server tells nothing about the account,
   *   because whoever holds this ticket has not passed the face check yet.
   */
  purpose?: string;
  thanks?: { min: number; max: number; quick: number[]; canPay: boolean };
}

/** 不带返回键的顶栏（这两页是在浏览器里单独打开的，没有「上一页」） */
function Head({ title }: { title: string }) {
  return (
    <div className="hn-nav">
      <span style={{ width: 34 }} />
      <div className="mid">{title}</div>
      <span style={{ width: 34 }} />
    </div>
  );
}

/** 在浏览器里给凭条上的那个号充值 */
export function PayGoPage() {
  const [params] = useSearchParams();
  const ticket = params.get('t') ?? '';
  const [info, setInfo] = useState<TicketInfo | null>(null);
  const [err, setErr] = useState('');
  const [amount, setAmount] = useState(() => (AMOUNTS.includes(Number(params.get('y'))) ? Number(params.get('y')) : 1));
  // Thank-you ticket: the amount chosen on the page before (y), may be changed here
  const [thanksYuan, setThanksYuan] = useState(() => (/^\d{1,5}$/.test(params.get('y') ?? '') ? String(Number(params.get('y'))) : ''));
  const [busy, setBusy] = useState(false);
  const [toast, showToast] = useToast();
  const env = payEnv();

  useEffect(() => {
    api<TicketInfo>(`/pay/ticket?t=${encodeURIComponent(ticket)}`).then((i) => {
      setInfo(i);
      // A recover ticket pays one amount only
      if (i.purpose === 'recover' && i.amounts?.[0]) setAmount(i.amounts[0]);
    }).catch((e) => setErr((e as Error).message));
  }, [ticket]);
  // 从支付宝按返回键回到这一页时，浏览器会把页面原样恢复（连「正在打开支付宝…」一起）：按钮要恢复成能点的
  useEffect(() => {
    const on = () => { if (document.visibilityState === 'visible') setBusy(false); };
    document.addEventListener('visibilitychange', on);
    window.addEventListener('pageshow', on);
    return () => {
      document.removeEventListener('visibilitychange', on);
      window.removeEventListener('pageshow', on);
    };
  }, []);

  const pay = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (isThanks) await payThanksByTicket(ticket, Number(thanksYuan));
      else await payByTicket(ticket, amount);
      // 成功的话整页已经跳去支付宝了，走不到这里
    } catch (e) {
      if (reasonOf(e) === 'ticket_expired') setErr((e as Error).message);
      else showToast((e as Error).message);
      setBusy(false);
    }
  };
  const copy = async () => showToast((await copyText(location.href)) ? '链接已复制，到手机浏览器的地址栏里粘贴打开' : '复制不了，请长按地址栏自己复制');

  const amounts = info?.amounts?.length ? info.amounts : AMOUNTS;
  const isThanks = info?.purpose === 'thanks' && !!info.thanks;
  const isRecover = info?.purpose === 'recover';
  const th = info?.thanks;
  const thanksOk = !!th && /^\d{1,5}$/.test(thanksYuan) && Number(thanksYuan) >= th.min && Number(thanksYuan) <= th.max;
  return (
    <div className="hn-page">
      <Head title={isThanks ? '谢媒' : isRecover ? '找回账号' : '充值牵豆'} />
      <div className="hn-scroll" style={{ paddingBottom: 30 }}>
        {err && (
          <div style={{ padding: '60px 30px 0', textAlign: 'center' }}>
            <span className="hn-sq warn lg" style={{ margin: '0 auto' }}><Ic n="clock" s={22} /></span>
            <div style={{ fontSize: 17, fontWeight: 800, marginTop: 16 }}>打不开这个充值链接</div>
            <div className="hn-t2" style={{ marginTop: 8, lineHeight: 1.7 }}>{err}</div>
          </div>
        )}
        {!err && !info && <div className="hn-t2" style={{ textAlign: 'center', padding: 60 }}>加载中…</div>}

        {/* iPhone 的 App 里不会走到这一页（没有入口）；万一走到了也不出付款的东西 */}
        {!err && info && env === 'ios_app' && <div className="hn-t2" style={{ textAlign: 'center', padding: 60 }}>这里不能充值</div>}

        {!err && info && env !== 'ios_app' && (
          <>
            <div className="hn-pad" style={{ marginTop: 6 }}>
              {isRecover ? (
                <div className="hn-glass" data-info="recover-ticket" style={{ padding: '14px 16px' }}>
                  <div style={{ fontSize: 16, fontWeight: 800 }}>找回账号要用的牵豆</div>
                  <div className="hn-t2" style={{ marginTop: 6, fontSize: 13, lineHeight: 1.7 }}>刷脸找回要从原来的账号里扣牵豆，那个账号里的不够。这里付的钱充进那个账号，付完回到刚才的页面继续找回。</div>
                </div>
              ) : (
              <div className="hn-glass" style={{ padding: '14px 16px' }}>
                <div className="hn-t3">{isThanks ? '这个账号谢媒' : '充到这个账号'}</div>
                <div style={{ fontSize: 17, fontWeight: 800, marginTop: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{info.nickname}</div>
                <div className="hn-t2 hn-num" style={{ marginTop: 2 }}>ID {info.shortId}{!isThanks && <span className="hn-t3" style={{ marginLeft: 10 }}>1 牵豆 = 1 元</span>}</div>
              </div>
              )}
            </div>

            {(env === 'wechat' || env === 'android_app') ? (
              // 还在微信 / App 的内嵌网页里：这里付不了，教他换到浏览器
              <div className="hn-pad" style={{ marginTop: 14 }}>
                <div className="hn-glass" style={{ padding: 16, fontSize: 14, lineHeight: 1.7 }}>
                  <div style={{ fontWeight: 800, fontSize: 16 }}>请换到手机浏览器里付款</div>
                  {env === 'wechat'
                    ? <div className="hn-t2" style={{ marginTop: 8, fontSize: 13.5, lineHeight: 1.7 }}>微信里打不开支付宝。点右上角的「···」，选「在浏览器打开」；或者点下面的按钮复制链接，到手机浏览器的地址栏里粘贴打开。</div>
                    : <div className="hn-t2" style={{ marginTop: 8, fontSize: 13.5, lineHeight: 1.7 }}>点下面的按钮复制链接，到手机浏览器的地址栏里粘贴打开，用支付宝付款。</div>}
                  <div className="hn-t3" style={{ marginTop: 6, fontSize: 12 }}>{isThanks ? '链接 10 分钟内有效。' : '链接 10 分钟内有效。付完回到这里，牵豆自动到账。'}</div>
                  <button className="hn-btn" style={{ marginTop: 14 }} onClick={copy}><Ic n="copy" s={16} />复制链接</button>
                </div>
              </div>
            ) : isThanks && th ? (
              // A thank-you payment for the account above: the amount is up to the payer
              !th.canPay ? (
                <div className="hn-banner" style={{ marginTop: 14 }}><Ic n="info" s={15} style={{ marginTop: 2 }} /><span>现在还不能付款，请稍后再试。</span></div>
              ) : (
                <>
                  <div className="hn-pad" style={{ marginTop: 12 }}>
                    <div className="hn-glass" data-info="thanks-rules" style={{ padding: '12px 14px', fontSize: 13, lineHeight: 1.7, color: 'var(--hn-ink2)' }}>谢媒完全自愿：金额自己定，不给也行。谢媒不换任何曝光或功能。付了不退，请想好再付。</div>
                  </div>
                  <div className="hn-ttl" style={{ marginTop: 14 }}>谢多少</div>
                  <div className="hn-pad" style={{ marginTop: 8 }}>
                    <div className="hn-tiles">
                      {th.quick.map((a) => (
                        <div key={a} className={`hn-tile${thanksYuan === String(a) ? ' on' : ''}`} onClick={() => setThanksYuan(String(a))}>{a}<small>元</small></div>
                      ))}
                    </div>
                    <div className="hn-field" style={{ marginTop: 12 }}>
                      <input inputMode="numeric" maxLength={5} value={thanksYuan} placeholder={`自己填（${th.min}～${th.max} 元，整数）`} onChange={(e) => setThanksYuan(e.target.value.replace(/\D/g, '').replace(/^0+/, ''))} />
                    </div>
                  </div>
                  <div className="hn-pad" style={{ marginTop: 18 }}><button className="hn-btn" disabled={busy || !thanksOk} onClick={pay}>{busy ? '正在打开支付宝…' : thanksOk ? `支付宝支付 ¥${Number(thanksYuan).toFixed(2)}` : `金额要在 ${th.min}～${th.max} 元之间`}</button></div>
                </>
              )
            ) : !info.canTopup ? (
              <div className="hn-banner" style={{ marginTop: 14 }}><Ic n="info" s={15} style={{ marginTop: 2 }} /><span>充值暂时没有开放，请稍后再试。</span></div>
            ) : (
              <>
                <div className="hn-ttl" style={{ marginTop: 14 }}>充多少</div>
                <div className="hn-pad" style={{ marginTop: 8 }}>
                  <div className="hn-tiles">
                    {amounts.map((a) => (
                      <div key={a} className={`hn-tile${amount === a ? ' on' : ''}`} onClick={() => setAmount(a)}>{a}<small>{a} 元</small></div>
                    ))}
                  </div>
                </div>
                <div className="hn-pad" style={{ marginTop: 18 }}><button className="hn-btn" disabled={busy} onClick={pay}>{busy ? '正在打开支付宝…' : `支付宝支付 ¥${amount.toFixed(2)}`}</button></div>
                <div className="hn-t3" style={{ textAlign: 'center', marginTop: 10, padding: '0 20px', lineHeight: 1.6 }}>{isRecover ? '付款成功后回到刚才的页面，继续找回账号。' : '付款成功后回到 App，牵豆自动到账。'}<br />牵豆只能在一线牵里使用，不能提现、不能转给别人，不会过期<br />充值后不退款，请按需充值</div>
              </>
            )}
          </>
        )}
      </div>
      {toast}
    </div>
  );
}

/** 最多自动问几次（2 秒一次） */
const MAX_POLL = 30;

/** 从支付宝跳回来看结果 */
export function PayResultPage() {
  const nav = useNavigate();
  const [params] = useSearchParams();
  const last = lastOrder();
  const no = params.get('no') || last?.no || '';
  const [o, setO] = useState<PayOrderView | null>(null);
  const [err, setErr] = useState('');
  /** 自动问了几次；到 MAX_POLL 就停，等用户自己点「再查一次」 */
  const [tries, setTries] = useState(0);
  /** 用户点了几回「再查一次」（每点一回从头再问一轮） */
  const [round, setRound] = useState(0);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!no) {
      setErr('没有找到刚才的订单');
      return;
    }
    let stop = false;
    api<PayOrderView>(`/pay/result?no=${encodeURIComponent(no)}`)
      .then((r) => {
        if (stop) return;
        setO(r);
        setErr('');
        if (r.status === 'pending' && tries < MAX_POLL) timer.current = window.setTimeout(() => setTries((n) => n + 1), 2000);
      })
      .catch((e) => {
        if (stop) return;
        // 网络一时不通：接着问；别的错（没有这笔订单）就停
        if ((e as { code?: number }).code === undefined && tries < MAX_POLL) timer.current = window.setTimeout(() => setTries((n) => n + 1), 2000);
        else setErr((e as Error).message);
      });
    return () => {
      stop = true;
      window.clearTimeout(timer.current);
    };
  }, [no, tries, round]);

  // 这一单是不是在这个浏览器里、用登录着的网页版下的：是的话可以直接回「我的牵豆」；不是（App、微信里下的，或者支付宝跳回来的是另一个浏览器）就请他回去看
  const mine = last?.no === no && last.via === 'web' && !!getToken();
  // Paid from the recover page in this same tab (pages/Recover.tsx): offer the way back there
  const recovering = (() => { try { return sessionStorage.getItem('hn_recover_pay') === '1'; } catch { return false; } })();
  const backToRecover = () => { try { sessionStorage.removeItem('hn_recover_pay'); } catch { /* nothing to clear */ } nav('/recover', { replace: true }); };
  const waiting = o?.status === 'pending' && tries < MAX_POLL;

  // A thank-you payment ("谢媒") comes back to this same page: other words, other way back
  const thanks = o?.biz === 'thanks';
  const again = thanks ? '付一次' : '充值';
  let icon = 'clock', cls = 'warn', title = '正在确认付款结果…', text = thanks ? '付款成功后一般几秒钟就能确认，请稍等。' : '付款成功后一般几秒钟就到账，请稍等。';
  if (err) {
    icon = 'info'; title = '查不到这笔订单'; text = err;
  } else if (o?.status === 'paid') {
    icon = 'check'; cls = 'ok'; title = thanks ? '谢谢你' : '充值成功'; text = thanks ? `谢媒 ¥${o.amount} 已收到。祝你们幸福。` : `到账 ${o.beans} 牵豆（付款 ¥${o.amount}）`;
  } else if (o?.status === 'pending' && !waiting) {
    title = '还没有收到付款结果'; text = `如果已经付了款，点「再查一次」；还没付的话，回去重新${again}就行。`;
  } else if (o?.status === 'closed') {
    icon = 'x'; title = '订单已关闭'; text = `超过 15 分钟没有付款，这一单关掉了。没付的话重新${again}就行；已经扣了款的话点「再查一次」，还不对请联系客服。`;
  } else if (o?.status === 'refunded' || o?.status === 'part_refund') {
    icon = 'info'; title = o.status === 'refunded' ? '这笔订单已退款' : '这笔订单已部分退款'; text = `已退 ¥${o.refunded}，原路退回付款的支付宝。`;
  }

  return (
    <div className="hn-page">
      <Head title={thanks ? '谢媒' : '充值牵豆'} />
      <div className="hn-scroll" style={{ paddingBottom: 30 }}>
        <div style={{ padding: '56px 30px 0', textAlign: 'center' }}>
          <span className={`hn-sq ${cls} lg`} style={{ margin: '0 auto', width: 60, height: 60, borderRadius: 20 }}><Ic n={icon} s={28} /></span>
          <div style={{ fontSize: 20, fontWeight: 800, marginTop: 18 }}>{title}</div>
          <div className="hn-t2" style={{ marginTop: 8, lineHeight: 1.7, fontSize: 13.5 }}>{text}</div>
          {o && <div className="hn-t3 hn-num" style={{ marginTop: 10 }}>订单号 {o.orderNo}</div>}
        </div>
        <div className="hn-pad" style={{ marginTop: 28 }}>
          {recovering && !mine
            ? <button className="hn-btn" data-act="back-to-recover" onClick={backToRecover}>{o?.status === 'paid' ? '继续找回账号' : '回到找回账号'}</button>
            : mine
            ? <button className="hn-btn" onClick={() => nav(thanks ? '/marry' : '/ai-fee', { replace: true })}>{thanks ? '回去看看' : o?.status === 'paid' ? '看看我的牵豆' : '回到我的牵豆'}</button>
            : <div className="hn-glass" style={{ padding: '13px 16px', fontSize: 13.5, lineHeight: 1.7, textAlign: 'center' }}>{thanks ? '现在可以回到 App（或者刚才的页面）了。' : o?.status === 'paid' ? '现在可以回到 App（或者刚才的页面）了，牵豆会自动刷新。' : '可以回到 App（或者刚才的页面）重新充值。'}</div>}
          {!waiting && o?.status !== 'paid' && no && (
            <button className="hn-btn ghost" style={{ marginTop: 12 }} onClick={() => { setErr(''); setO(null); setTries(0); setRound((n) => n + 1); }}><Ic n="refresh" s={15} />再查一次</button>
          )}
          {(o?.status === 'closed' || err) && <a className="hn-t2" style={{ display: 'block', textAlign: 'center', marginTop: 16, color: 'var(--hn-rose)', textDecoration: 'none' }} href="/support.html?lang=zh">联系客服</a>}
        </div>
      </div>
    </div>
  );
}
