import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, getDeviceId, setDid, setToken, UserProfile } from '../api';
import { useApp } from '../store';
import { IcpFooter } from '../hn';
import { toUploadImage } from '../image';
import { clearInvite, pendingInvite } from '../invite';
import { t } from '../i18n';

const AGES = Array.from({ length: 43 }, (_, i) => 18 + i); // 18 - 60
const ITEM_H = 44;

/** iOS 风格单列滚轮选择器 */
function AgeWheel({ value, onConfirm, onClose }: { value: number | null; onConfirm: (age: number) => void; onClose: () => void }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState(value ?? 22);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    const idx = AGES.indexOf(value ?? 22);
    scrollRef.current?.scrollTo({ top: Math.max(idx, 0) * ITEM_H });
  }, []);

  const onScroll = () => {
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      const el = scrollRef.current;
      if (!el) return;
      const idx = Math.min(AGES.length - 1, Math.max(0, Math.round(el.scrollTop / ITEM_H)));
      setCurrent(AGES[idx]);
      el.scrollTo({ top: idx * ITEM_H, behavior: 'smooth' });
    }, 80);
  };

  return (
    <div className="mask bottom" onClick={onClose}>
      <div className="sheet" style={{ padding: 0 }} onClick={(e) => e.stopPropagation()}>
        <div className="row" style={{ padding: '14px 16px' }}>
          <span className="muted" style={{ cursor: 'pointer', fontSize: 15 }} onClick={onClose}>{t('common.cancel')}</span>
          <span className="grow" style={{ textAlign: 'center', fontWeight: 600 }}>{t('profile.age')}</span>
          <span className="accent" style={{ cursor: 'pointer', fontSize: 15 }} onClick={() => onConfirm(current)}>{t('common.ok')}</span>
        </div>
        <div style={{ position: 'relative', height: ITEM_H * 5 }}>
          {/* 中间选中带 */}
          <div style={{
            position: 'absolute', top: ITEM_H * 2, left: 16, right: 16, height: ITEM_H,
            borderRadius: 10, background: 'var(--bg-input)', pointerEvents: 'none',
          }} />
          {/* 上下渐隐 */}
          <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 2, background: 'linear-gradient(to bottom, var(--bg-card) 0%, transparent 35%, transparent 65%, var(--bg-card) 100%)' }} />
          <div
            ref={scrollRef}
            onScroll={onScroll}
            className="no-scrollbar"
            style={{ height: '100%', overflowY: 'auto', scrollSnapType: 'y mandatory', position: 'relative', zIndex: 1 }}
          >
            <div style={{ height: ITEM_H * 2 }} />
            {AGES.map((a) => (
              <div
                key={a}
                style={{
                  height: ITEM_H, display: 'flex', alignItems: 'center', justifyContent: 'center',
                  scrollSnapAlign: 'center',
                  fontSize: a === current ? 20 : 16,
                  fontWeight: a === current ? 600 : 400,
                  color: a === current ? 'var(--text)' : 'var(--text-3)',
                  transition: 'font-size 0.12s, color 0.12s',
                }}
              >
                {a}
              </div>
            ))}
            <div style={{ height: ITEM_H * 2 }} />
          </div>
        </div>
        <div style={{ height: 'env(safe-area-inset-bottom)' }} />
      </div>
    </div>
  );
}

/** 一机一号注册：头像+昵称+年纪+性别，无密码 */
export function RegisterPage() {
  const nav = useNavigate();
  const setUser = useApp((s) => s.setUser);
  const [nickname, setNickname] = useState('');
  const [age, setAge] = useState<number | null>(null);
  const [gender, setGender] = useState<1 | 2 | 0>(0);
  const [avatarFile, setAvatarFile] = useState<File | null>(null);
  const [avatarPreview, setAvatarPreview] = useState('');
  const [showAge, setShowAge] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  // 从别人的推荐链接进来的（invite.ts）：顶上告诉他是谁邀请的，注册时把推荐人的 ID 交给服务器。没有的话这一页和以前一模一样
  // Log in with the 11-digit account number (server: houduan/src/auth/account-login.rules.ts). The entry is always here and
  // the same for everybody; the server only lets in accounts an administrator put on its list.
  const [acct, setAcct] = useState<{ no: string; err: string; busy: boolean } | null>(null);
  const loginWithAccount = async () => {
    if (!acct || acct.busy || acct.no.length !== 11) return;
    setAcct({ ...acct, busy: true, err: '' });
    try {
      const r = await api<{ token: string; did?: string; user: UserProfile }>('/auth/account', { method: 'POST', body: { deviceId: getDeviceId(), account: acct.no } });
      setToken(r.token);
      setDid(r.did);
      setUser(r.user);
      nav('/plaza', { replace: true });
    } catch (e: any) {
      setAcct({ no: acct.no, busy: false, err: e.message || '没有登录上，请再试一次' });
    }
  };
  const [inviteCode] = useState(() => pendingInvite());
  const [inviter, setInviter] = useState<{ nickname: string; avatar: string } | null>(null);
  useEffect(() => {
    if (!inviteCode) return;
    api<{ nickname: string; avatar: string }>(`/app/invite/card/${inviteCode}`)
      .then((c) => setInviter({ nickname: String(c.nickname ?? ''), avatar: String(c.avatar ?? '') }))
      .catch(() => setInviter(null)); // 查不到这个人（ID 不对、号被封了）：不显示，注册照常；服务器那边也不会绑
  }, []);

  const submit = async () => {
    if (!avatarFile) return setError(t('register.needAvatar'));
    if (!nickname.trim()) return setError(t('register.needNickname'));
    if (!age) return setError(t('register.needAge'));
    if (!gender) return setError(t('register.needGender'));
    setLoading(true);
    setError('');
    try {
      const form = new FormData();
      form.append('file', avatarFile);
      const uploadRes = await fetch('/api/upload/avatar', { method: 'POST', body: form });
      const uploadJson = await uploadRes.json();
      // 「不支持的文件类型」用户看不懂：换成说清楚要什么图的那一句
      if (uploadJson.code !== 0) throw new Error(/不支持|not supported/i.test(String(uploadJson.msg)) ? t('register.avatarBad') : uploadJson.msg || t('register.avatarUploadFailed'));

      const r = await api<{ token: string; did?: string; user: UserProfile }>('/auth/register', {
        method: 'POST',
        // inviteCode：推荐人的 6 位 ID。服务器只在注册时把新用户记到他名下一次，以后不变
        body: { deviceId: getDeviceId(), nickname: nickname.trim(), age, gender, avatar: uploadJson.data.url, ...(inviteCode ? { inviteCode } : {}) },
      });
      clearInvite();
      setToken(r.token);
      setDid(r.did);
      setUser(r.user);
      nav('/plaza', { replace: true });
      // 注册完都先去 AI 红娘那里做资料收集。
      // （老项目里从邀请页来的人会被直接带去邀请人的主页；这里的推荐人是朋友、是领队，不是相亲对象，不这么做了。）
      nav('/interview');
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="app">
      <div className="page page-pad page-center">
        <div style={{ textAlign: 'center', fontSize: 28, fontWeight: 700, letterSpacing: 6, marginBottom: inviter ? 16 : 30 }}>{t('app.name')}</div>

        {/* 从推荐链接来的：是谁邀请的 */}
        {inviter && (
          <div data-info="inviter" style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 18, padding: '10px 14px', borderRadius: 16, background: 'var(--bg-input)', border: '1px solid var(--line)' }}>
            <div className="avatar" style={{ width: 40, height: 40, flexShrink: 0 }}>{inviter.avatar && <img src={inviter.avatar} alt="" />}</div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t('invite.bannerTitle', { name: inviter.nickname, app: t('app.name') })}</div>
              <div className="small" style={{ marginTop: 2 }}>{t('invite.bannerSub')}</div>
            </div>
            <a href="/welcome.html" style={{ flexShrink: 0, fontSize: 12, color: 'var(--accent)', textDecoration: 'none', whiteSpace: 'nowrap' }}>{t('invite.bannerMore')}</a>
          </div>
        )}

        {/* 头像 */}
        <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 24 }}>
          <div className="avatar" style={{ width: 88, height: 88, cursor: 'pointer', border: '1px solid var(--line)' }} onClick={() => fileRef.current?.click()}>
            {avatarPreview ? <img src={avatarPreview} alt="" /> : <span className="small">{t('register.pickAvatar')}</span>}
          </div>
          <input
            ref={fileRef} type="file" accept="image/*" hidden
            onChange={async (e) => {
              const picked = e.target.files?.[0] ?? null;
              // 同一张图再选一次也要有反应
              e.target.value = '';
              if (!picked) return;
              setError('');
              try {
                // 服务器只收 JPG / PNG / WebP / GIF：别的格式（iPhone 的 HEIC 等）、太大的图，先在浏览器里转成 JPG 再传（image.ts）
                const f = await toUploadImage(picked);
                setAvatarFile(f);
                setAvatarPreview(URL.createObjectURL(f));
              } catch {
                setAvatarFile(null);
                setAvatarPreview('');
                setError(t('register.avatarBad'));
              }
            }}
          />
        </div>

        {/* 昵称 */}
        <input className="input" value={nickname} maxLength={30} placeholder={t('profile.nickname')} onChange={(e) => setNickname(e.target.value)} />

        {/* 年纪：选择器 */}
        <div className="input row" style={{ cursor: 'pointer', justifyContent: 'space-between' }} onClick={() => setShowAge(true)}>
          <span style={{ color: age ? 'var(--text)' : 'var(--text-3)' }}>{age ? t('profile.ageYears', { n: age }) : t('profile.age')}</span>
          <span className="muted">›</span>
        </div>

        {/* 性别：小巧胶囊 */}
        <div className="row" style={{ justifyContent: 'center', gap: 14, margin: '6px 0 4px' }}>
          {([[1, t('register.male')], [2, t('register.female')]] as const).map(([v, label]) => (
            <span
              key={v}
              onClick={() => setGender(v)}
              style={{
                padding: '8px 30px', borderRadius: 18, fontSize: 14, cursor: 'pointer',
                background: gender === v ? 'var(--accent-grad)' : 'var(--bg-input)',
                color: gender === v ? '#fff' : 'var(--text-2)',
                fontWeight: gender === v ? 600 : 400,
              }}
            >
              {label}
            </span>
          ))}
        </div>
        <div className="small" style={{ textAlign: 'center', marginBottom: 8 }}>{t('profile.genderLocked')}</div>

        {error && <p className="hint" style={{ color: 'var(--danger)' }}>{error}</p>}

        <button className="btn mt12" disabled={loading} onClick={submit}>{loading ? t('register.creating') : t('register.enter')}</button>

        {/* 换了手机 / 换了浏览器：做过真人认证的，刷脸回到原来的号（样稿 design/05-recover.html） */}
        <div
          onClick={() => nav('/recover')}
          style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 14, padding: '12px 14px', borderRadius: 16, border: '1px solid var(--line)', background: 'var(--bg-input)', cursor: 'pointer' }}
        >
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 14, fontWeight: 600 }}>换了手机？已有账号</div>
            <div className="small" style={{ marginTop: 3 }}>做过真人认证的，刷脸就能回到原来的号</div>
          </div>
          <span style={{ flexShrink: 0, padding: '6px 14px', borderRadius: 15, fontSize: 13, fontWeight: 600, color: 'var(--accent)', border: '1px solid var(--accent)', whiteSpace: 'nowrap' }}>刷脸找回</span>
        </div>

        <div data-act="account-login" style={{ textAlign: 'center', marginTop: 12, fontSize: 13, color: 'var(--accent)', cursor: 'pointer' }} onClick={() => setAcct({ no: '', err: '', busy: false })}>已有账号？输入账号登录</div>

        <p className="hint">{t('register.deviceHint')}</p>
        <p className="hint" style={{ marginTop: 6 }}>
          {t('register.consent')}
          <span style={{ color: 'var(--accent)', cursor: 'pointer' }} onClick={() => nav('/agreement/user')}>{t('register.userAgreement')}</span>
          {t('register.and')}
          <span style={{ color: 'var(--accent)', cursor: 'pointer' }} onClick={() => nav('/agreement/privacy')}>{t('register.privacyPolicy')}</span>
        </p>
        <div className="page-sp" />
        <IcpFooter />
      </div>

      {acct && (
        <div className="mask" onClick={() => !acct.busy && setAcct(null)}>
          <div className="dialog" onClick={(e) => e.stopPropagation()}>
            <h3>输入账号登录</h3>
            <p>账号是 11 位数字，在原来那台设备的「我的 → 账号与安全」里能看到。</p>
            <input
              data-f="account-no" inputMode="numeric" autoFocus value={acct.no} placeholder="11 位账号"
              style={{ width: '100%', background: 'var(--bg-input)', border: '1px solid var(--line)', outline: 'none', color: 'var(--text)', fontSize: 16, padding: 12, borderRadius: 12, marginTop: 4, letterSpacing: 1 }}
              onChange={(e) => setAcct({ ...acct, no: e.target.value.replace(/\D/g, '').slice(0, 11), err: '' })}
              onKeyDown={(e) => e.key === 'Enter' && loginWithAccount()}
            />
            {acct.err && <div data-info="account-err" style={{ color: '#ff453a', fontSize: 13, marginTop: 8, lineHeight: 1.5 }}>{acct.err}</div>}
            <button className="btn" style={{ marginTop: 14 }} disabled={acct.busy || acct.no.length !== 11} onClick={loginWithAccount}>{acct.busy ? '正在登录…' : '登录'}</button>
            <div className="muted" style={{ marginTop: 14, fontSize: 14, cursor: 'pointer' }} onClick={() => !acct.busy && setAcct(null)}>取消</div>
          </div>
        </div>
      )}

      {/* 年纪：iOS 滚轮 */}
      {showAge && (
        <AgeWheel
          value={age}
          onConfirm={(a) => { setAge(a); setShowAge(false); }}
          onClose={() => setShowAge(false)}
        />
      )}
    </div>
  );
}
