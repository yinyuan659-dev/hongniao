import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import QRCode from 'qrcode';
import { api } from '../api';
import { useApp } from '../store';
import { t } from '../i18n';

interface InviteMine {
  code: string;
  link: string;
  clicks30d: number;
  invited: number;
  recent: { id: string; nickname: string; avatar: string; createdAt: string }[];
}

// 头像是相对地址（/res/…），和网页同一个域名，直接用。（这里原来写死了老项目的域名 api.yyheart.com，头像一直是裂的。）
const full = (p: string) => p;

/**
 * 推荐链接和海报（「我的」页的同名一行、领队后台的「分享链接和海报」都进这里）：自己的专属链接 + 二维码。
 * 别人从这个链接注册，就记到我名下（只在注册时记一次，以后不变）——怎么记的见 invite.ts。
 * 两种人用：普通用户推荐身边单身的朋友（介绍页的「人人都是红娘」）；领队把自己的客人带进来（从这里注册的人，「旅行」页最上面一直是他）。
 * 推荐奖励（被推荐的人结婚并谢媒以后）：后台的总开关关着、自己也还没有奖励时，页面上写「还在开发、还没有开始发放」；
 * 开着（或者已经有奖励）时换成一句说明和去「推荐奖励」页（/rewards，看冻结中 / 可提现、提现）的入口。
 * 2026-12-12 以前这一页还是老项目（陪玩）的话（「价格和评分」「每一分钟都算钱」），已经全部换掉。
 */
export function InviteCardPage() {
  const nav = useNavigate();
  const { user } = useApp();
  const [info, setInfo] = useState<InviteMine | null>(null);
  const [qr, setQr] = useState('');
  const [err, setErr] = useState('');
  const [toast, setToast] = useState('');
  /** Referral rewards are switched on (or I already have some): the note below becomes a way into /rewards */
  const [rewardsOn, setRewardsOn] = useState(false);
  const isLeader = !!user?.isLeader;

  useEffect(() => {
    api<InviteMine>('/app/invite/mine').then(async (r) => {
      setInfo(r);
      setQr(await QRCode.toDataURL(r.link, { width: 480, margin: 1 }));
    }).catch((e) => setErr(e.message || t('common.loadFailed')));
    api<{ on: boolean; list: unknown[] }>('/marry/rewards').then((r) => setRewardsOn(r.on || r.list.length > 0)).catch(() => {});
  }, []);

  const flash = (s: string) => { setToast(s); setTimeout(() => setToast(''), 1500); };
  const copy = async () => {
    if (!info) return;
    try { await navigator.clipboard.writeText(info.link); flash(t('invite.linkCopied')); } catch { flash(t('invite.copyFailed')); }
  };
  const share = async () => {
    if (!info) return;
    const text = t(isLeader ? 'invite.shareTextLeader' : 'invite.shareText', { app: t('app.name') }) + info.link;
    if (navigator.share) { try { await navigator.share({ text }); } catch { /* 用户取消 */ } } else copy();
  };

  return (
    <div className="app">
      <div className="navbar">
        <span className="back" onClick={() => nav(-1)}>‹ {t('common.back')}</span>
        <span className="title">{t('me.inviteCard')}</span>
        <span className="action" />
      </div>
      <div className="page no-scrollbar" style={{ padding: 16 }}>
        {!info ? <div className="empty">{err || t('common.loading')}</div> : (
          <>
            <div className="card" style={{ padding: 18, border: '1px solid rgba(254,44,85,0.45)' }}>
              <div className="row">
                <div className="avatar" style={{ width: 52, height: 52 }}>{user?.avatar && <img src={full(user.avatar)} alt="" />}</div>
                <div className="grow">
                  <div style={{ fontSize: 11, color: 'var(--text-2)' }}>{t('invite.cardLabel', { app: t('app.name') })}</div>
                  <div style={{ fontSize: 17, fontWeight: 700 }}>{user?.nickname}</div>
                  <div style={{ fontSize: 11, color: 'var(--text-3)' }}>{t('invite.code', { code: info.code })}</div>
                </div>
              </div>
              <p data-info="invite-desc" style={{ marginTop: 14, fontSize: 12, color: 'var(--text-2)', lineHeight: 1.6 }}>
                {t('invite.desc', { app: t('app.name') })}
                {isLeader && <><br /><b style={{ color: 'var(--text)', fontWeight: 600 }}>{t('invite.descLeader')}</b></>}
              </p>
              {qr && <div style={{ textAlign: 'center', marginTop: 16 }}><img src={qr} alt="" style={{ width: 190, height: 190, borderRadius: 12, background: '#fff', padding: 6 }} /></div>}
              <div style={{ textAlign: 'center', marginTop: 8, fontSize: 11, color: 'var(--text-3)' }}>{t('invite.saveHint')}</div>
              <div onClick={copy} style={{ marginTop: 14, display: 'flex', gap: 10, alignItems: 'center', padding: '10px 12px', borderRadius: 10, background: 'var(--bg-input)', fontSize: 13 }}>
                <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{info.link.replace('https://', '')}</span>
                <span style={{ color: 'var(--accent)', fontWeight: 600, fontSize: 12 }}>{t('common.copy')}</span>
              </div>
              <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
                <button className="btn btn-ghost" style={{ flex: 1 }} onClick={copy}>{t('invite.copyLink')}</button>
                <button className="btn" style={{ flex: 1 }} onClick={share}>{t('invite.shareLink')}</button>
              </div>
              {/* The server no longer guesses the inviter of people who register in the App (2026-12-12): they fill in this code themselves (/inviter) */}
              <div data-info="invite-app-hint" style={{ marginTop: 12, fontSize: 11.5, color: 'var(--text-2)', lineHeight: 1.6 }}>{t('invite.appHint', { code: info.code })}</div>
            </div>
            <div style={{ display: 'flex', gap: 10, marginTop: 6 }}>
              {[[info.clicks30d, t('invite.opened30d')], [info.invited, t('invite.invitedCount')]].map(([n, l]) => (
                <div key={String(l)} className="card" style={{ flex: 1, textAlign: 'center', padding: '14px 0' }}>
                  <div style={{ fontSize: 20, fontWeight: 700 }}>{n}</div>
                  <div style={{ fontSize: 11, color: 'var(--text-2)', marginTop: 2 }}>{l}</div>
                </div>
              ))}
            </div>
            {rewardsOn
              ? <div data-info="invite-reward-on" onClick={() => nav('/rewards')} style={{ marginTop: 8, fontSize: 12, color: 'var(--text-2)', lineHeight: 1.6, textAlign: 'center' }}>{t('invite.rewardOn')} <b style={{ color: 'var(--accent)' }}>{t('invite.rewardOpen')}</b></div>
              : <div data-info="invite-reward" style={{ marginTop: 8, fontSize: 11, color: 'var(--text-3)', lineHeight: 1.6, textAlign: 'center' }}>{t('invite.rewardNote')}</div>}
            {info.recent.length > 0 && (
              <div style={{ marginTop: 10 }}>
                <div style={{ fontSize: 12, color: 'var(--text-2)', marginBottom: 6 }}>{t('invite.joinedViaMe')}</div>
                {info.recent.map((u) => (
                  <div key={u.id} className="row" style={{ padding: '8px 0' }}>
                    <div className="avatar" style={{ width: 38, height: 38 }}>{u.avatar && <img src={full(u.avatar)} alt="" />}</div>
                    <span className="grow" style={{ fontSize: 14 }}>{u.nickname}</span>
                    <span style={{ fontSize: 11, color: 'var(--text-3)' }}>{u.createdAt.slice(0, 10)}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
        {toast && (
          <div style={{ position: 'fixed', top: '45%', left: '50%', transform: 'translate(-50%,-50%)', background: 'rgba(0,0,0,0.85)', padding: '10px 22px', borderRadius: 10, fontSize: 14, zIndex: 300 }}>
            {toast}
          </div>
        )}
      </div>
    </div>
  );
}
