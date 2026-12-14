import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, loginDeviceId, reasonOf } from '../api';
import { hnNative } from '../bridge';
import { IdNoField, Ic, Nav, Orb, useToast } from '../hn';
import { copyText, openInBrowser, payByTicket, payEnv } from '../pay';
import { aliyunMetaInfo } from './Kyc';
import { saveKycPending } from './KycResult';

/**
 * 换了手机 / 换了浏览器：用「身份证 + 刷脸」找回原来的账号（/recover，不用登录）。样稿 design/05-recover.html。
 * 只有做过真人认证的账号能这样找回。先查这张身份证有没有认证过的账号：
 *   没有 → 不刷脸、不花钱，显示「没有找到账号」；
 *   有 → 跳到刷脸页（和真人认证是同一个页面），刷完回到 /kyc-result，通过就登录原来的账号。
 * 这一步不显示账号的任何信息，刷脸通过以后才显示。
 *
 * The fee (owner, 2026-12-14): a face check costs the platform money, so the account must hold the fee BEFORE one is started.
 * When it does not, the server starts nothing and answers needPay with a pay ticket for exactly the amount needed
 * (houduan/src/kyc/recover.service.ts). This page then offers to pay it — Alipay in a browser, "open the browser" in WeChat and
 * the Android App — and the person comes back and presses "next" again. Inside the iPhone App nothing about paying may be shown
 * (same rule as everywhere else): there the page can only say that the account cannot be recovered right now.
 */
/**
 * Customer service (owner, 2026-12-14). Shown where the page itself has no way forward: inside the iPhone App an account that is
 * short of beans cannot be topped up from here (nothing about paying may appear there), so the person is sent to people:
 * the WeChat ID, and "online customer service" = our public support page, opened in the phone's browser.
 * The App itself never opens a page where something can be paid for; the wording here says nothing about paying either.
 */
const SUPPORT_WECHAT = 'mathlove2';
const SUPPORT_PAGE = '/support.html?lang=zh#recover-beans';
/** In an App that knows the "support" action: the phone's browser (the address is fixed on the native side). Otherwise this page goes there. */
function openSupport() {
  if ((window as any).__hnSupport && hnNative('support')) return;
  location.href = SUPPORT_PAGE;
}

export function RecoverPage() {
  const nav = useNavigate();
  const [name, setName] = useState('');
  const [idNo, setIdNo] = useState('');
  const [busy, setBusy] = useState(false);
  const [notFound, setNotFound] = useState(false);
  /** The account does not hold the fee of a face check: what has to be paid first (ticket '' = topping up is off right now) */
  const [needPay, setNeedPay] = useState<{ feeBeans: string; payYuan: number; ticket: string } | null>(null);
  /** Android App without the "open the browser" action: the link to copy */
  const [link, setLink] = useState('');
  const [toast, showToast] = useToast();
  const env = payEnv();

  // 从刷脸页按返回键回来：把按钮从「处理中…」恢复成可点
  useEffect(() => {
    const on = () => setBusy(false);
    window.addEventListener('pageshow', on);
    return () => window.removeEventListener('pageshow', on);
  }, []);

  // 在 App 里是原生注册页打开的内嵌网页：返回 = 关掉网页回注册页
  const back = () => { if (!hnNative('close')) nav('/register', { replace: true }); };

  const submit = async () => {
    if (busy) return;
    if (!/^[\u4e00-\u9fa5·]{2,20}$/.test(name.trim())) return showToast('请输入正确的真实姓名');
    if (!/^\d{17}[\dX]$/.test(idNo.trim())) return showToast('请输入 18 位身份证号');
    setBusy(true);
    try {
      // 真实刷脸要用的浏览器环境参数。取不到先不带（测试期的模拟刷脸用不着；真实刷脸服务器会提示重试）
      const metaInfo = await Promise.race([
        aliyunMetaInfo().catch(() => undefined),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 6000)),
      ]);
      const r = await api<{ found: boolean; certifyId?: string; url?: string; provider?: string; needPay?: boolean; feeBeans?: string; payYuan?: number; ticket?: string }>(
        '/recover/start',
        { method: 'POST', body: { deviceId: loginDeviceId(), name: name.trim(), idNo: idNo.trim(), metaInfo } },
      );
      if (r.found && r.needPay) {
        setLink('');
        setNeedPay({ feeBeans: r.feeBeans ?? '', payYuan: Number(r.payYuan) || 0, ticket: r.ticket ?? '' });
        setBusy(false);
        return;
      }
      if (!r.found || !r.certifyId) {
        setNotFound(true);
        setBusy(false);
        return;
      }
      saveKycPending(r.certifyId, '/plaza', 'recover');
      if (r.provider === 'mock') return nav(`/kyc-mock?c=${encodeURIComponent(r.certifyId)}`);
      window.location.href = r.url!;
    } catch (e) {
      // 这台设备上已经登录着一个号：回首页（在那个号里做真人认证会走并号）
      if (reasonOf(e) === 'device_in_use') {
        window.alert((e as Error).message);
        if (!hnNative('close')) nav('/', { replace: true });
      } else showToast((e as Error).message);
      setBusy(false);
    }
  };

  /** Pay what the account is short of. Browser: this page goes to Alipay and comes back through /pay/result. WeChat / Android App: the phone's browser. */
  const payFee = async () => {
    if (!needPay?.ticket || busy) return;
    const path = `/pay/go?t=${needPay.ticket}&y=${needPay.payYuan}`;
    if (env === 'wechat') return nav(path);
    if (env === 'android_app') {
      const url = `${location.origin}/#${path}`;
      if (!openInBrowser(url)) setLink(url);
      return;
    }
    setBusy(true);
    try {
      // The result page offers "go on recovering" when it finds this (same tab, so it survives the trip to Alipay)
      try { sessionStorage.setItem('hn_recover_pay', '1'); } catch { /* the result page then shows its usual text */ }
      await payByTicket(needPay.ticket, needPay.payYuan);
    } catch (e) {
      showToast(reasonOf(e) === 'ticket_expired' ? '等太久了，请点「我付好了」重新来一次' : (e as Error).message);
      setBusy(false);
    }
  };

  if (needPay) {
    const canPay = env !== 'ios_app' && !!needPay.ticket && needPay.payYuan > 0;
    return (
      <div className="hn-page">
        <Nav title="找回账号" onBack={() => setNeedPay(null)} />
        <div className="hn-scroll">
          <div style={{ padding: '44px 28px 0', textAlign: 'center' }}>
            <div style={{ width: 92, height: 92, borderRadius: 46, margin: '0 auto', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#fff1e0', color: '#f08c00', boxShadow: '0 0 0 10px rgba(240,140,0,.08)' }}><Ic n="wallet" s={38} /></div>
            <div data-info="recover-need-pay" style={{ fontSize: 21, fontWeight: 800, marginTop: 22 }}>账号里的牵豆不够</div>
            <div className="hn-t2" style={{ marginTop: 10, lineHeight: 1.7 }}>
              刷脸找回一次要 {needPay.feeBeans} 牵豆，从你原来的账号里扣。<br />那个账号里的牵豆不够{canPay ? `，先充 ${needPay.payYuan} 元（${needPay.payYuan} 牵豆）再找回。` : '，现在不能在这里找回。'}
            </div>
          </div>
          {!canPay && (
            <div style={{ padding: '22px 20px 0' }}>
              <div className="hn-glass" data-info="recover-support" style={{ padding: '14px 16px', textAlign: 'center' }}>
                <div className="hn-t2" style={{ fontSize: 13.5, lineHeight: 1.7 }}>请加客服微信，客服帮你处理</div>
                <div className="hn-num" style={{ fontSize: 20, fontWeight: 800, marginTop: 6, letterSpacing: 0.5, userSelect: 'all' }}>{SUPPORT_WECHAT}</div>
                <button className="hn-btn ghost" data-act="copy-support" style={{ marginTop: 12, height: 42 }} onClick={async () => showToast((await copyText(SUPPORT_WECHAT)) ? '微信号已复制，到微信里搜索添加' : `复制不了，请记一下：${SUPPORT_WECHAT}`)}><Ic n="copy" s={15} />复制微信号</button>
                <button className="hn-btn ghost" data-act="open-support" style={{ marginTop: 10, height: 42 }} onClick={openSupport}>在线客服</button>
              </div>
            </div>
          )}
          {canPay && (
            <div style={{ padding: '22px 20px 0' }}>
              <div className="hn-glass" style={tip}><Ic n="info" s={15} style={tipIc} /><span>充的牵豆进你原来的账号。付完回到这一页，点「我付好了」再填一次就能刷脸。刷脸没通过不扣牵豆。</span></div>
              {env === 'wechat' && <div className="hn-t3" style={{ textAlign: 'center', marginTop: 10, lineHeight: 1.6 }}>微信里打不开支付宝，下一步教你换到手机浏览器里付款</div>}
              {env === 'android_app' && <div className="hn-t3" style={{ textAlign: 'center', marginTop: 10, lineHeight: 1.6 }}>会打开手机浏览器，用支付宝付款</div>}
              {link && (
                <div className="hn-glass" style={{ padding: 14, fontSize: 13, lineHeight: 1.7, marginTop: 12 }}>
                  这个版本的 App 打不开浏览器。请复制链接，到手机浏览器的地址栏里粘贴打开（10 分钟内有效）。
                  <button className="hn-btn ghost" style={{ marginTop: 10 }} onClick={async () => showToast((await copyText(link)) ? '链接已复制' : '复制不了，请长按自己复制')}><Ic n="copy" s={15} />复制链接</button>
                </div>
              )}
            </div>
          )}
        </div>
        <div style={dock}>
          {canPay && <button className="hn-btn" data-act="recover-pay" disabled={busy} onClick={payFee}>{busy ? '请稍等…' : env === 'browser' ? `支付宝支付 ¥${needPay.payYuan.toFixed(2)}` : `去浏览器付款 ¥${needPay.payYuan.toFixed(2)}`}</button>}
          <button className="hn-btn ghost" style={{ marginTop: canPay ? 10 : 0 }} onClick={() => setNeedPay(null)}>{canPay ? '我付好了，继续找回' : '返回'}</button>
        </div>
        {toast}
      </div>
    );
  }

  if (notFound) {
    return (
      <div className="hn-page">
        <Nav title="找回账号" onBack={() => setNotFound(false)} />
        <div className="hn-scroll">
          <div style={{ padding: '44px 28px 0', textAlign: 'center' }}>
            <div style={{ width: 92, height: 92, borderRadius: 46, margin: '0 auto', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#fff1e0', color: '#f08c00', boxShadow: '0 0 0 10px rgba(240,140,0,.08)' }}><Ic n="info" s={46} /></div>
            <div style={{ fontSize: 21, fontWeight: 800, marginTop: 22 }}>没有找到账号</div>
            <div className="hn-t2" style={{ marginTop: 10, lineHeight: 1.7 }}>这张身份证没有做过真人认证的账号。<br />请核对姓名和证号有没有填错。</div>
          </div>
          <div style={{ padding: '22px 20px 0' }}>
            <div className="hn-glass" style={tip}><Ic n="info" s={15} style={tipIc} /><span>以前的账号如果没做过真人认证，换了手机就找不回了，只能重新注册。原来那台手机还能打开的话，先在那台手机上做完真人认证，再回来找回。</span></div>
          </div>
        </div>
        <div style={dock}>
          <button className="hn-btn" onClick={() => setNotFound(false)}>重新填写</button>
          <button className="hn-btn ghost" style={{ marginTop: 10 }} onClick={back}>注册新账号</button>
        </div>
        {toast}
      </div>
    );
  }

  return (
    <div className="hn-page">
      <Nav title="找回账号" onBack={back} />
      <div className="hn-scroll" style={{ padding: '6px 20px 20px' }}>
        <div style={{ textAlign: 'center', paddingTop: 6 }}>
          <div style={{ display: 'flex', justifyContent: 'center' }}><Orb size="lg" /></div>
          <div style={{ fontSize: 20, fontWeight: 800, marginTop: 14 }}>用身份证 + 刷脸找回</div>
          <div className="hn-t2" style={{ marginTop: 6 }}>只有做过真人认证的账号能这样找回</div>
        </div>
        <div className="hn-t3" style={{ margin: '20px 4px 6px' }}>真实姓名</div>
        <div className="hn-field"><input value={name} maxLength={20} placeholder="与身份证一致" onChange={(e) => setName(e.target.value)} /></div>
        <div className="hn-t3" style={{ margin: '14px 4px 6px' }}>身份证号</div>
        <IdNoField value={idNo} onChange={setIdNo} />
        <div className="hn-glass" style={{ ...tip, marginTop: 16 }}><Ic n="lock" s={15} style={tipIc} /><span>先查这张身份证有没有认证过的账号。有，就刷脸确认是你本人；没有，就不用刷。我们不保存你填的证号。</span></div>
      </div>
      <div style={dock}>
        <button className="hn-btn" disabled={busy} onClick={submit}>{busy ? '处理中…' : '下一步'}</button>
        <div className="hn-t3" style={{ textAlign: 'center', marginTop: 8 }}>点「下一步」即同意把姓名、身份证号交给认证服务商核验</div>
      </div>
      {toast}
    </div>
  );
}

const tip = { display: 'flex', gap: 9, alignItems: 'flex-start', padding: '11px 14px', borderRadius: 16, fontSize: 12.5, lineHeight: 1.6, color: 'var(--hn-ink2)' } as const;
const tipIc = { color: 'var(--hn-rose)', marginTop: 2, flexShrink: 0 } as const;
const dock = { padding: '10px 16px calc(14px + env(safe-area-inset-bottom))', flexShrink: 0 } as const;
