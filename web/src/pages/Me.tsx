import { CSSProperties, ReactNode, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, UserProfile } from '../api';
import { useApp } from '../store';
import { wsManager } from '../ws';
import { ScanFlow } from './ChatList';
import { ScanIcon } from '../components/QrScanner';
import { SYSTEM, langChoice, languages, setLang, t } from '../i18n';
import { Ic, KycFeeLine } from '../hn';
import { FLASH_KEY } from './KycResult';

/** 画像卡片上深聊按钮的字 */
const DEEP_LABEL = { none: '和 AI 红娘深聊', chatting: '继续聊', draft: '去确认画像', done: '再聊聊' } as const;

/** 大标题滚出去多少像素以后，顶栏变成半透明的一条、中间出现小标题 */
const COLLAPSE_AT = 44;

/**
 * 把一段文字复制到剪贴板，成功返回 true。
 * 浏览器只在 https 页面上提供 navigator.clipboard；现在测试环境是 http，所以再用老办法（选中一个看不见的输入框再复制）兜一次。
 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 往下走老办法 */ }
  try {
    const box = document.createElement('textarea');
    box.value = text;
    box.setAttribute('readonly', '');
    box.style.position = 'fixed';
    box.style.opacity = '0';
    document.body.appendChild(box);
    box.select();
    const ok = document.execCommand('copy');
    box.remove();
    return ok;
  } catch {
    return false;
  }
}

/** 分组里的一行：彩色小图标 + 名字 + 右边的东西（值和箭头 / 开关） */
function Cell({ icon, color, title, onClick, children }: { icon: string; color: string; title: string; onClick: () => void; children?: ReactNode }) {
  return (
    <div className="me-cell" onClick={onClick}>
      <span className="me-ico" style={{ background: color }}><Ic n={icon} s={17} /></span>
      <span className="me-cell-title">{title}</span>
      {children}
    </div>
  );
}

/** 一行右边：（橙色小点）+ 灰色的值 + 箭头 */
function Val({ value, dot }: { value?: string; dot?: boolean }) {
  return (
    <span className="me-val">
      {dot && <span className="me-dot" />}
      {value}
      <Ic n="right" s={15} style={{ color: 'var(--text-3)' }} />
    </span>
  );
}

/**
 * 我的。
 *
 * 排法照 iOS 系统「设置」：整页一起滚（头像卡、相亲画像、各个分组都在同一个滚动区里），
 * 顶上是大标题「我的」，往上滑到大标题看不见时，顶栏中间出现小标题；每一行左边一个彩色小图标，右边灰色的值和箭头；
 * 开关的说明写在分组下面的小灰字里。样稿：design/06-me.html（用户 2026-11-25 确认）。
 */
export function MePage() {
  const nav = useNavigate();
  const { user, setUser } = useApp();
  const [me, setMe] = useState<UserProfile | null>(user);
  const [scanning, setScanning] = useState(false);
  const [picking, setPicking] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [copied, setCopied] = useState(false);

  /** 牵豆余额；null = 还没取到 */
  const [balance, setBalance] = useState<string | null>(null);
  /** 实人认证：后台要求且还没认证时，「账号与安全」里多一行提示去完成 */
  const [kyc, setKyc] = useState<{ required: boolean; realname: boolean } | null>(null);
  /** 能登录这个账号的设备有几台；null = 还没取到 */
  const [deviceCount, setDeviceCount] = useState<number | null>(null);
  /** Who invited me; null = not loaded yet (the row then shows no value) */
  const [inviter, setInviter] = useState<{ bound: boolean; inviter: { nickname: string } | null } | null>(null);
  const [married, setMarried] = useState(false);
  /** null = no row; otherwise the amount that can be withdrawn right now */
  const [rewards, setRewards] = useState<string | null>(null);
  /** 并号后回到原来的账号时的一次性提示 */
  const [flash, setFlash] = useState('');

  useEffect(() => {
    api<UserProfile>('/user/me').then((u) => {
      setMe(u);
      setUser(u);
    }).catch(() => {});
    api<{ balance: string }>('/ai-wallet').then((w) => setBalance(w.balance)).catch(() => {});
    api<{ required: boolean; realname: boolean }>('/kyc/status').then(setKyc).catch(() => {});
    api<{ devices: unknown[] }>('/devices').then((r) => setDeviceCount(r.devices.length)).catch(() => {});
    api<{ bound: boolean; inviter: { nickname: string } | null }>('/app/invite/inviter').then(setInviter).catch(() => {});
    // Marriage / referral rewards (pages/Marry.tsx): rows appear only when there is something behind them
    api<{ on: boolean; married: unknown }>('/marry/mine').then((m) => setMarried(!!m.married)).catch(() => {});
    api<{ on: boolean; list: unknown[]; available: string }>('/marry/rewards').then((r) => setRewards(r.on || r.list.length > 0 ? r.available ?? '0.00' : null)).catch(() => {});
    // 并号后回到原来的账号：顶上提示一次
    try {
      const f = sessionStorage.getItem(FLASH_KEY);
      if (f) { setFlash(f); sessionStorage.removeItem(FLASH_KEY); }
    } catch { /* 提示出不来不影响 */ }
    // 平台把我设成领队 / 取消领队：服务器推过来，「领队后台」那一行当场出现 / 消失
    wsManager.connect();
    return wsManager.on((frame) => {
      if (frame.op === 'trip' && frame.data?.event === 'leader') {
        const on = !!frame.data.on;
        setMe((m) => (m ? { ...m, isLeader: on } : m));
      }
    });
  }, []);

  const toggleVideo = async () => {
    if (!me) return;
    try {
      const u = await api<UserProfile>('/user/me', { method: 'PUT', body: { allowVideo: !me.allowVideo } });
      setMe({ ...me, allowVideo: u.allowVideo });
    } catch (e: any) {
      alert(e.message);
    }
  };

  if (!me) return <div className="empty">{t('common.loading')}</div>;
  const deep = me.deepStatus ?? 'none';
  // 完成度：只做完点选问答 62%，深聊也确认了 100%
  const percent = deep === 'done' ? 100 : deep === 'draft' ? 90 : deep === 'chatting' ? 75 : 62;
  const choice = langChoice();
  const langName = choice === SYSTEM ? t('lang.system') : languages.find((l) => l.code === choice)?.name ?? choice;
  const needKyc = !!kyc?.required && !kyc.realname;
  const real = kyc?.realname ?? me.realname;
  // 「女 27 · 成都」；没选城市就不写城市
  const about = `${me.gender === 1 ? t('me.male') : t('me.female')} ${me.age}${me.cityName ? ` · ${me.cityName}` : ''}`;

  const copyId = (e: { stopPropagation: () => void }) => {
    // 点 ID 这一小段是复制，不进「基本资料」
    e.stopPropagation();
    copyText(me.shortId!).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const noWrap: CSSProperties = { whiteSpace: 'nowrap' };

  return (
    <div className="me-page no-scrollbar" onScroll={(e) => setCollapsed(e.currentTarget.scrollTop > COLLAPSE_AT)}>
      {/* 顶栏：扫一扫一直在右上角；滑动以后变成半透明的一条，中间出现小标题 */}
      <div className={`me-top${collapsed ? ' on' : ''}`}>
        <span className="me-top-title">{t('tab.me')}</span>
        <span className="me-top-scan" title={t('me.scan')} onClick={() => setScanning(true)}>
          <ScanIcon size={21} color="var(--accent)" />
        </span>
      </div>
      <div className="me-lt">{t('tab.me')}</div>

      {flash && (
        <div onClick={() => setFlash('')} style={{ display: 'flex', gap: 9, alignItems: 'flex-start', margin: '0 16px 12px', padding: '11px 14px', borderRadius: 12, fontSize: 12.5, lineHeight: 1.6, background: '#e9f8ef', border: '1px solid #c9efd9', color: '#1d6b45' }}>
          <Ic n="check" s={15} style={{ color: '#12b76a', marginTop: 2, flexShrink: 0 }} /><span>{flash}</span>
        </div>
      )}

      {/* 第一张卡：我是谁。点了进「基本资料」（头像、昵称、签名、照片）；下半部分是关注 / 粉丝 */}
      <div className="me-card">
        <div className="me-who" onClick={() => nav('/edit-profile')}>
          <div className="avatar" style={{ width: 62, height: 62 }}>
            {me.avatar ? <img src={me.avatar} alt="" /> : null}
          </div>
          <div className="grow" style={{ minWidth: 0 }}>
            <div className="me-who-name">
              <span>{me.nickname}</span>
              {real && <span className="me-real">真人认证</span>}
            </div>
            <div className="me-who-sub">
              {about}
              {me.shortId && (
                <span onClick={copyId} style={{ cursor: 'pointer' }}>
                  {' · '}ID {me.shortId}{' '}
                  {copied ? <span style={{ color: 'var(--accent)' }}>{t('common.copied')}</span> : <Ic n="copy" s={12} style={{ verticalAlign: '-1px' }} />}
                </span>
              )}
            </div>
            <div className="me-who-sub" style={{ marginTop: 3 }}>{me.signature || t('me.noSignatureHint')}</div>
          </div>
          <Ic n="right" s={15} style={{ color: 'var(--text-3)', flexShrink: 0 }} />
        </div>
        <div className="me-stats">
          <div><b>{me.following ?? 0}</b>{t('me.following')}</div>
          <div><b>{me.fans ?? 0}</b>{t('me.fans')}</div>
        </div>
      </div>

      {/* 我的相亲画像：基本情况（点选问答，必做）+ AI 深聊（可选）。没做完基本情况不能点喜欢、不会被推荐 */}
      <div className="hn-hero-card" style={{ margin: '16px 16px 0', borderRadius: 18 }}>
        <div className="hn-row">
          <div className="hn-grow">
            <div style={{ fontSize: 18, fontWeight: 800 }}>我的相亲画像</div>
            <div style={{ fontSize: 12.5, opacity: 0.92, marginTop: 6, lineHeight: 1.6 }}>
              {!me.profileDone ? <>基本情况还没填完<br />填完才能喜欢别人、被推荐</>
                : deep === 'done' ? <>基本情况和 AI 深聊都完成了<br />想法变了可以再聊聊</>
                  : deep === 'draft' ? <>AI 红娘整理好了画像<br />等你看一眼、点确认</>
                    : deep === 'chatting' ? <>基本情况已完成<br />和 AI 红娘聊到一半</>
                      : <>基本情况已完成<br />再和 AI 红娘聊聊，推荐更准</>}
            </div>
          </div>
          {me.profileDone && (
            <div className="hn-ring" style={{ background: `conic-gradient(#fff 0 ${percent}%, rgba(255,255,255,.28) ${percent}% 100%)` }}><span>{percent}%</span></div>
          )}
        </div>
        <div className="hn-row" style={{ marginTop: 14 }}>
          {me.profileDone
            ? <>
              <button className="hn-pill w" style={noWrap} onClick={() => nav('/card/me')}>查看画像 <Ic n="right" s={14} /></button>
              <button className="hn-pill g" style={noWrap} onClick={() => nav('/deep')}><Ic n="spark" s={14} />{DEEP_LABEL[deep]}</button>
            </>
            : <button className="hn-pill w" style={noWrap} onClick={() => nav('/interview')}>继续填写 <Ic n="right" s={14} /></button>}
        </div>
      </div>

      <div className="me-gh">{t('me.group.content')}</div>
      <div className="me-card">
        <Cell icon="image" color="#ff9500" title={t('me.myMoments')} onClick={() => nav('/my-moments')}><Val /></Cell>
      </div>

      {/* 牵豆（原来叫 AI 余额，1 元 = 1 牵豆）：视频见面、AI 功能、真人认证都从这里扣 */}
      <div className="me-gh">牵豆</div>
      <div className="me-card">
        <Cell icon="wallet" color="#34c759" title="我的牵豆" onClick={() => nav('/ai-fee')}><Val value={balance === null ? undefined : `${balance}`} /></Cell>
      </div>

      {/* 账号与安全：真人认证（后台要求且还没做时才出现）、能登录这个账号的设备（换手机刷脸找回后会多出来，可以移除） */}
      <div className="me-gh">账号与安全</div>
      <div className="me-card">
        {needKyc && <Cell icon="shield" color="#ff9500" title="真人认证" onClick={() => nav('/kyc?next=/me')}><Val value="未完成" dot /></Cell>}
        <Cell icon="lock" color="#007aff" title="登录设备" onClick={() => nav('/devices')}><Val value={deviceCount === null ? undefined : `${deviceCount} 台`} /></Cell>
        {/* The 11-digit account number of this account. Tap = copy. */}
        {me.accountNo && <Cell icon="list" color="#8e8e93" title="我的账号" onClick={async () => setFlash((await copyText(me.accountNo!)) ? '账号已复制' : `我的账号：${me.accountNo}`)}><span className="me-val" data-info="account-no" style={{ fontVariantNumeric: 'tabular-nums' }}>{me.accountNo}</span></Cell>}
      </div>
      {needKyc && <div className="me-gf">做过真人认证才能发消息、发动态、评论、语音和视频见面、参加活动。<KycFeeLine />。</div>}

      <div className="me-gh">{t('me.group.tools')}</div>
      <div className="me-card">
        {/* 领队后台：只有平台设成领队的人有这一行（发布线路、看约单、改名额） */}
            {me.isLeader && <Cell icon="car" color="#ff3d63" title="领队后台" onClick={() => nav('/leader')}><Val /></Cell>}
            {/* 收款方式（支付第 2 步）：自己的微信 / 支付宝收款码。领队用它收旅行款。
                2026-12-14 (owner): shown to everyone who has done the real-person verification as well — a referrer's withdrawal is paid to
                this code, and uploading one needs the verification anyway. Leaders keep the row whether verified or not. */}
            {(me.isLeader || real) && <Cell icon="wallet" color="#12b76a" title="收款方式" onClick={() => nav('/payee')}><Val /></Cell>}
        <Cell icon="link" color="#af52de" title={t('me.inviteCard')} onClick={() => nav('/invite-card')}><Val /></Cell>
        {/* My inviter: who referred me. Not bound yet → fill in the 6-digit ID there (once, never changes) */}
        <Cell icon="users" color="#ff9f0a" title={t('me.inviter')} onClick={() => nav('/inviter')}>
          <Val value={inviter === null ? undefined : inviter.bound ? inviter.inviter?.nickname ?? '' : t('me.inviterNone')} />
        </Cell>
        {rewards !== null && <Cell icon="wallet" color="#12b76a" title="推荐奖励" onClick={() => nav('/rewards')}><Val value={Number(rewards) > 0 ? `可提现 ¥${rewards}` : undefined} /></Cell>}
        {married && <Cell icon="heart" color="#ff3d63" title="我们结婚了" onClick={() => nav('/marry')}><Val /></Cell>}
      </div>

      <div className="me-gh">{t('me.group.settings')}</div>
      <div className="me-card">
        {/* 相亲资料 = AI 红娘的那页问答（头像 / 昵称 / 照片墙在最上面那张卡里改） */}
        <Cell icon="heart" color="var(--accent)" title="相亲资料" onClick={() => nav('/interview')}><Val value={me.profileDone ? '已填完' : '未填完'} /></Cell>
        {/* 视频见面：默认关，自己和对方都打开才能互相发起视频通话 */}
        <Cell icon="video" color="#5ac8fa" title={t('me.videoMeet')} onClick={toggleVideo}><span className={`switch${me.allowVideo ? ' on' : ''}`} /></Cell>
        <Cell icon="globe" color="#8e8e93" title={t('lang.title')} onClick={() => setPicking(true)}><Val value={langName} /></Cell>
      </div>
      {/* 开关的说明：写在这一组下面 */}
      <div className="me-gf">{t('me.videoMeet')}：{t('me.videoMeetSub')}</div>

      <div className="me-gh">{t('me.group.about')}</div>
      <div className="me-card">
        <Cell icon="doc" color="#8e8e93" title={t('agreement.web.userTitle')} onClick={() => nav('/agreement/user')}><Val /></Cell>
        <Cell icon="shield" color="#8e8e93" title={t('agreement.web.privacyTitle')} onClick={() => nav('/agreement/privacy')}><Val /></Cell>
        {/* Closing one's own account (pages/AccountClose.tsx): the page explains what is lost and asks to type a word before anything happens */}
        <Cell icon="x" color="#8e8e93" title="注销账号" onClick={() => nav('/account/close')}><Val /></Cell>
      </div>
      <div className="me-ver">{t('app.name')}</div>

      {/* 扫一扫：邀请名片 → 私聊 */}
      {scanning && <ScanFlow onClose={() => setScanning(false)} />}

      {/* 语言：跟随系统 + 打包进来的每种语言（名字用各自的语言写） */}
      {picking && (
        <div className="mask" onClick={() => setPicking(false)}>
          <div className="card" style={{ width: 280, padding: '8px 0' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ padding: '12px 20px', fontSize: 16, fontWeight: 600 }}>{t('lang.title')}</div>
            {[{ code: SYSTEM, name: t('lang.system') }, ...languages].map((l) => (
              <div key={l.code} style={{ display: 'flex', padding: '14px 20px', fontSize: 15, cursor: 'pointer' }} onClick={() => (l.code === choice ? setPicking(false) : setLang(l.code))}>
                <span style={{ flex: 1 }}>{l.name}</span>
                {l.code === choice && <span style={{ color: 'var(--accent)', fontWeight: 700 }}>✓</span>}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
