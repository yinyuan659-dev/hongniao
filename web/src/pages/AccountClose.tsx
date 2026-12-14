import { useEffect, useState } from 'react';
import { api, setToken } from '../api';
import { hnNative } from '../bridge';
import { Ic, Nav, useBack, useToast } from '../hn';

/**
 * Closing one's own account (/account/close, 2026-12-14). Server and rules: houduan/src/account/account.rules.ts.
 * Entries: the last row of the "Me" page — web, and the native "Me" page of the Apps, which open this page in their web container.
 *
 * It takes effect at once and cannot be undone, so the page says exactly what is lost before anything can be pressed, and the
 * button only works after the word the server asks for ("注销") has been typed. What the platform deletes afterwards is done by
 * hand; the page promises nothing about how fast.
 *
 * After it worked every login token of the account is dead. In an App the native side is told (action "signedOut") so it goes
 * back to its start page; an App that does not know that action just gets its page closed and finds out with its next request.
 * In a browser the page is loaded again from the start, which ends on the register page.
 */
interface Check { can: boolean; reason: string; message: string; word: string }

const LOSS: [string, string][] = [
  ['这个账号马上登录不了', '注销马上生效，不能恢复。别人也不会再看到你、联系你。'],
  ['资料会被删除', '你的个人资料、照片、动态和相亲画像，平台会删除。法律要求保留的记录（比如订单、操作日志）按规定的期限保留。'],
  ['牵豆不退', '账号里剩下的牵豆不退，也不能转到别的账号。'],
  ['推荐奖励不能再提', '还没提现的推荐奖励，注销后不能再提。要提的请先提完，等平台打款、你点了「收到了」以后再来注销。'],
  ['真人认证解除', '你的身份证和这个账号解除绑定，以后可以用它认证新的账号。'],
];

export function AccountClosePage() {
  const back = useBack();
  const [c, setC] = useState<Check | null>(null);
  const [err, setErr] = useState('');
  /** What is still in the account: shown so nobody closes it without knowing */
  const [beans, setBeans] = useState<string | null>(null);
  const [reward, setReward] = useState<{ available: string; frozen: string } | null>(null);
  const [word, setWord] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [toast, showToast] = useToast();

  useEffect(() => {
    api<Check>('/account/close').then(setC).catch((e: any) => setErr(e.message || '加载失败'));
    api<{ balance: string }>('/ai-wallet').then((w) => setBeans(w.balance)).catch(() => {});
    api<{ available: string; frozen: string }>('/marry/rewards').then((r) => setReward({ available: r.available, frozen: r.frozen })).catch(() => {});
  }, []);

  const close = async () => {
    if (busy || !c?.can || word !== c.word) return;
    setBusy(true);
    try {
      await api('/account/close', { method: 'POST', body: { word } });
    } catch (e: any) {
      showToast(e.message || '没有成功，请稍后再试');
      setBusy(false);
      return;
    }
    setDone(true);
    // The token is dead on the server already; forget it here before anything else asks with it
    setToken(null);
    window.setTimeout(() => {
      if (hnNative('signedOut')) {
        // An App that does not know "signedOut" ignores it: close the page so the person is not left on a dead screen
        window.setTimeout(() => hnNative('close'), 800);
        return;
      }
      location.replace('/');
    }, 1600);
  };

  const left = [
    beans !== null && Number(beans) > 0 ? `${beans} 牵豆` : '',
    reward && Number(reward.available) > 0 ? `可提现的推荐奖励 ¥${reward.available}` : '',
    reward && Number(reward.frozen) > 0 ? `冻结中的推荐奖励 ¥${reward.frozen}` : '',
  ].filter(Boolean);

  return (
    <div className="hn-page" style={{ background: '#fbf7f5' }}>
      {toast}
      <Nav title="注销账号" onBack={back} />
      <div className="hn-scroll" style={{ padding: '6px 16px 30px' }}>
        {!c && <div className="hn-t2" style={{ textAlign: 'center', padding: 60 }}>{err || '加载中…'}</div>}
        {done && (
          <div style={{ padding: '70px 20px 0', textAlign: 'center' }}>
            <span className="hn-sq lg" style={{ margin: '0 auto', width: 56, height: 56, borderRadius: 18 }}><Ic n="check" s={26} /></span>
            <div data-info="closed" style={{ fontSize: 18, fontWeight: 800, marginTop: 16 }}>账号已注销</div>
            <div className="hn-t2" style={{ marginTop: 8, lineHeight: 1.7, fontSize: 13.5 }}>这个账号已经不能再登录。感谢你用过一线牵。</div>
          </div>
        )}
        {c && !done && !c.can && (
          <div style={{ padding: '56px 14px 0', textAlign: 'center' }}>
            <span className="hn-sq lg" style={{ margin: '0 auto', width: 56, height: 56, borderRadius: 18 }}><Ic n="info" s={26} /></span>
            <div style={{ fontSize: 18, fontWeight: 800, marginTop: 16 }}>现在还不能注销</div>
            <div className="hn-t2" data-info="close-blocked" style={{ marginTop: 8, lineHeight: 1.7, fontSize: 13.5 }}>{c.message}</div>
          </div>
        )}
        {c && !done && c.can && (
          <>
            <div className="hn-glass" style={{ padding: '4px 14px 6px', marginTop: 6 }}>
              {LOSS.map(([title, text], i) => (
                <div key={title} style={{ padding: '12px 0', borderTop: i ? '1px solid rgba(43,28,34,.07)' : 'none' }}>
                  <div style={{ fontWeight: 700, fontSize: 14.5 }}>{title}</div>
                  <div className="hn-t2" style={{ marginTop: 4, fontSize: 13, lineHeight: 1.65 }}>{text}</div>
                </div>
              ))}
            </div>
            {left.length > 0 && (
              <div className="hn-banner" data-info="close-left" style={{ margin: '12px 0 0' }}>
                <Ic n="info" s={15} style={{ marginTop: 2 }} /><span>这个账号里现在还有：<b>{left.join('、')}</b>。注销以后都不能再用。</span>
              </div>
            )}
            <div className="hn-t3" style={{ margin: '18px 4px 6px' }}>确定要注销的话，在下面输入「{c.word}」两个字</div>
            <div className="hn-field">
              <input data-f="close-word" value={word} maxLength={4} placeholder={`输入「${c.word}」`} autoComplete="off" onChange={(e) => setWord(e.target.value.trim())} />
            </div>
            <button
              className="hn-btn" data-act="close-account" disabled={busy || word !== c.word} onClick={close}
              style={{ marginTop: 16, background: '#d92d20', boxShadow: word === c.word ? '0 8px 18px rgba(217,45,32,.28)' : 'none' }}
            >{busy ? '请稍等…' : '注销账号，不能恢复'}</button>
            <button className="hn-btn ghost" style={{ marginTop: 12 }} disabled={busy} onClick={back}>不注销了</button>
          </>
        )}
      </div>
    </div>
  );
}
