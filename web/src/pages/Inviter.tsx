import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import { Ic, Nav, useBack, useToast } from '../hn';
import { pendingInvite } from '../invite';
import { parseInviteCode, QrScanner, ScanIcon } from '../components/QrScanner';
import { LeaderAvatar } from '../trip';

interface Person { id: string; shortId: string | null; nickname: string; avatar: string; isLeader: boolean }
interface Mine { bound: boolean; inviter: Person | null }

/**
 * My inviter (/inviter). Entries: "Me" page row (web, Android, iOS) and one line on the hall "Travel" tab.
 * People who register inside the App never send an invite code (only the web register page does, see invite.ts),
 * so here they can fill in the inviter's 6-digit ID afterwards.
 * Rules (owner's decision, 2026-12-12): no deadline, only while nothing is bound yet, and once bound it never changes.
 * The server applies every rule (GET /app/invite/lookup/:code, POST /app/invite/bind); this page only shows what it says.
 * Scanning (2026-12-14): the ID can also be taken from the inviter's QR code (the one on "referral link and poster" and on the
 * invite card: https://<site>/t/?u=<6-digit ID>). Scanning only fills in the ID and looks the person up — binding still needs the
 * confirm button, because it can never be changed. The button shows only where the page can use a camera.
 */
export function InviterPage() {
  const nav = useNavigate();
  const back = useBack();
  const [toast, showToast] = useToast();
  const [mine, setMine] = useState<Mine | null>(null);
  const [loadErr, setLoadErr] = useState('');
  // If this browser opened someone's invite link within the last 7 days, start with that ID filled in
  const [code, setCode] = useState(() => pendingInvite() ?? '');
  const [found, setFound] = useState<Person | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const canScan = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;

  useEffect(() => {
    api<Mine>('/app/invite/inviter').then(setMine).catch((e: any) => setLoadErr(e.message || '加载失败'));
  }, []);

  /** `id`: look up this ID instead of what is in the box (the scanner passes what it just read) */
  const lookup = async (id: string = code) => {
    if (busy) return;
    if (!/^\d{6}$/.test(id)) { setFound(null); setErr('请填 6 位数字的 ID'); return; }
    setBusy(true);
    setErr('');
    setFound(null);
    try {
      setFound(await api<Person>(`/app/invite/lookup/${id}`));
    } catch (e: any) {
      setErr(e.message || '没查到');
    } finally {
      setBusy(false);
    }
  };

  /** What the camera read: one of our invite QR codes (…/t/?u=<ID>), or just the 6 digits */
  const onScan = (text: string) => {
    setScanning(false);
    const t = text.trim();
    const id = parseInviteCode(t) ?? (/^\d{6}$/.test(t) ? t : null);
    if (!id || !/^\d{6}$/.test(id)) {
      setFound(null);
      setErr('这不是一线牵的推荐二维码。请扫 TA「推荐链接和海报」页上、或者推荐名片上的二维码。');
      return;
    }
    setCode(id);
    void lookup(id);
  };

  const bind = async () => {
    if (busy || !found) return;
    setBusy(true);
    setErr('');
    try {
      setMine(await api<Mine>('/app/invite/bind', { method: 'POST', body: { code: found.shortId ?? code } }));
      setFound(null);
      showToast('已绑定');
    } catch (e: any) {
      setErr(e.message || '没绑上，请再试一次');
    } finally {
      setBusy(false);
    }
  };

  const person = (p: Person) => (
    <div className="hn-row" style={{ gap: 12 }}>
      <LeaderAvatar u={p} size={52} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className="tp-ell" style={{ fontSize: 16.5, fontWeight: 800 }}>{p.nickname}</span>
          {p.isLeader && <span className="tp-cert" style={{ flexShrink: 0, marginLeft: 0 }}>认证领队</span>}
        </div>
        <div className="hn-t3" style={{ marginTop: 4 }}>ID {p.shortId ?? '—'}</div>
      </div>
    </div>
  );

  return (
    <div className="hn-page">
      <Nav title="我的邀请人" onBack={back} />
      <div className="hn-scroll" style={{ padding: '6px 16px 24px' }}>
        {!mine ? <div className="hn-t2" style={{ textAlign: 'center', padding: 50 }}>{loadErr || '加载中…'}</div> : mine.bound ? (
          <>
            <div className="hn-glass" data-info="inviter-bound" style={{ padding: '16px 16px' }}>
              {mine.inviter ? person(mine.inviter) : <div className="hn-t2">邀请人的账号已经不在了。</div>}
              {mine.inviter?.isLeader && (
                <button className="hn-btn line" style={{ marginTop: 14, height: 44 }} data-act="leader-page" onClick={() => nav(`/trip/leader/${mine.inviter!.id}`)}>看 TA 的领队页和线路 <Ic n="right" s={15} /></button>
              )}
            </div>
            <div className="hn-glass" style={{ ...tip, marginTop: 14 }}><Ic n="info" s={15} style={tipIc} /><span>你是通过 TA 来到一线牵的。邀请人只绑定一次，不能更改。{mine.inviter?.isLeader ? '打开「旅行」，最上面一直是 TA 和 TA 的线路。' : ''}</span></div>
          </>
        ) : (
          <>
            <div className="hn-t2" style={{ padding: '0 6px 12px', lineHeight: 1.7 }}>是朋友或领队介绍你来的？填 TA 的 6 位 ID，就算是 TA 推荐来的。</div>
            <div className="hn-field">
              {/* No maxLength on purpose: a pasted "ID 711405" must not be cut before the digits are picked out */}
              <input
                data-f="code" inputMode="numeric" value={code} placeholder="邀请人的 6 位 ID"
                onChange={(e) => { setCode(e.target.value.replace(/\D/g, '').slice(0, 6)); setFound(null); setErr(''); }}
                onKeyDown={(e) => e.key === 'Enter' && lookup()}
              />
              {canScan && <button className="hn-pill ghost" data-act="scan" style={{ padding: '0 11px' }} disabled={busy} onClick={() => setScanning(true)}><ScanIcon size={15} color="var(--hn-rose)" />扫码</button>}
              <button className="hn-pill" data-act="lookup" disabled={busy || code.length !== 6} onClick={() => lookup()}>{busy && !found ? '…' : '查找'}</button>
            </div>
            {err && <div data-info="bind-err" style={{ padding: '10px 6px 0', fontSize: 13, color: '#d92d20', lineHeight: 1.6 }}>{err}</div>}
            {found && (
              <div className="hn-glass" data-info="inviter-found" style={{ padding: '16px 16px', marginTop: 14 }}>
                {person(found)}
                {found.isLeader && <div className="hn-t2" style={{ marginTop: 10, lineHeight: 1.6 }}>TA 是领队：绑定以后，打开「旅行」，最上面一直是 TA 和 TA 的线路。</div>}
                <button className="hn-btn" style={{ marginTop: 14 }} data-act="bind" disabled={busy} onClick={bind}>{busy ? '请稍等…' : '确认，TA 是我的邀请人'}</button>
                <div className="hn-t3" style={{ textAlign: 'center', marginTop: 9 }}>只能绑定一次，绑定以后不能更改</div>
              </div>
            )}
            <div className="hn-glass" style={{ ...tip, marginTop: 14 }}><Ic n="info" s={15} style={tipIc} /><span>TA 的 ID 在哪：TA 打开「我的」，最上面那张卡里的 6 位数字；TA 的推荐名片上也有（邀请码）。{canScan ? '也可以点「扫码」，扫 TA 的推荐二维码（TA 打开「我的 → 推荐链接和海报」）。' : ''}</span></div>
            <div className="hn-glass" style={{ ...tip, marginTop: 10 }}><Ic n="shield" s={15} style={tipIc} /><span>绑定只是记下「你是谁推荐来的」。TA 只会在「通过我注册的人」里看到你的昵称和头像，看不到你的相亲资料和聊天；你和 TA 之间没有任何费用往来。没有人介绍的话，不用填。</span></div>
          </>
        )}
      </div>
      {scanning && <QrScanner hint="对准 TA 的推荐二维码" onResult={onScan} onClose={() => setScanning(false)} />}
      {toast}
    </div>
  );
}

const tip = { display: 'flex', gap: 9, alignItems: 'flex-start', padding: '11px 14px', borderRadius: 16, fontSize: 12.5, lineHeight: 1.6, color: 'var(--hn-ink2)' } as const;
const tipIc = { color: 'var(--hn-rose)', marginTop: 2, flexShrink: 0 } as const;
