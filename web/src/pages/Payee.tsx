import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api, reasonOf } from '../api';
import { Ic, Nav, useBack, useToast } from '../hn';
import { useApp } from '../store';
import { Chevron, Confirm, useTripLive } from '../trip';
import { CodeView, PayeeMine, PrivImg, QR_NAME, QrKind, uploadPrivate } from '../trippay';
import '../trip.css';

/**
 * 收款方式（支付第 2 步，样稿 design/17-trip-pay.html 第 1 组）：每个人自己的微信 / 支付宝收款码。
 *   PayeePage      /payee        两张码的状态、显示名、用在哪
 *   PayeeCodePage  /payee/:kind  看 / 传 / 换一张码（kind = wx | ali）
 * 别人付给你的钱直接进你自己的微信 / 支付宝，平台不经手。码要平台审过才给别人看；换码的时候旧码照常用。
 * 现在只有领队用得上（收旅行款），入口只在领队的「我的」页和领队后台里；以后发推荐奖励也用它。
 */

function stateOf(c: CodeView): [string, string, string] {
  if (c.state === 'review') return ['wait', '审核中', c.hasCode ? '新的一张平台正在审，原来那张照常用' : '平台正在审，通过了才能用'];
  if (c.state === 'ok') return ['on', '可以用', '已经审核通过'];
  if (c.state === 'rejected') return ['no', '没通过', c.reject || '平台没有写原因'];
  return ['off', '没传', '点了传一张'];
}

export function PayeePage() {
  /** Referral rewards switched on (houduan/src/marry/): the last line below says so */
  const [rewardsOn, setRewardsOn] = useState(false);
  useEffect(() => { api<{ on: boolean }>('/marry/rewards').then((r) => setRewardsOn(r.on)).catch(() => {}); }, []);
  const nav = useNavigate();
  const back = useBack();
  const me = useApp((s) => s.user);
  const [toast, showToast] = useToast();
  const [d, setD] = useState<PayeeMine | null>(null);
  const [err, setErr] = useState('');
  const [name, setName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api<PayeeMine>('/payee').then((v) => { setD(v); setErr(''); }).catch((e: any) => setErr(e.message || '加载失败'));
  useEffect(() => { void load(); }, []);
  // 平台审完了会推过来
  useTripLive(load, (e) => e.event === 'payee');

  const saveName = async () => {
    if (name === null || busy) return;
    setBusy(true);
    try {
      setD(await api<PayeeMine>('/payee/name', { method: 'POST', body: { name } }));
      setName(null);
      showToast('已保存');
    } catch (e: any) {
      showToast(e.message || '没保存成功');
    }
    setBusy(false);
  };

  if (!d) {
    return (
      <div className="hn-page" style={{ background: '#fbf7f5' }}>
        <Nav title="收款方式" onBack={back} />
        <div className="tp-empty">{err || '加载中…'}</div>
      </div>
    );
  }
  const row = (kind: QrKind) => {
    const c = d[kind];
    const [cls, label, sub] = stateOf(c);
    return (
      <div className="tp-li" data-code={kind} onClick={() => (d.canSet ? nav(`/payee/${kind}`) : showToast('先做真人认证，再设置收款方式'))}>
        <span className="hn-sq" style={{ width: 44, height: 44, borderRadius: 12, background: kind === 'wx' ? '#e9f8ef' : '#e8f1ff', color: kind === 'wx' ? '#12a25e' : '#1677ff' }}><Ic n="wallet" s={20} /></span>
        <div className="hn-grow"><b>{QR_NAME[kind]}收款码</b><div className="hn-t3 tp-ell" style={{ marginTop: 2 }}>{sub}</div></div>
        <span className={`tp-st ${cls}`}>{label}</span><Chevron />
      </div>
    );
  };
  return (
    <div className="hn-page" style={{ background: '#fbf7f5' }}>
      {toast}
      <Nav title="收款方式" onBack={back} />
      <div className="hn-scroll" style={{ paddingBottom: 24 }}>
        <div className="tp-box" style={{ background: '#e3f7ec', color: '#0b7a45', boxShadow: 'none' }}><p style={{ color: '#0b7a45' }}>别人付给你的钱，直接进你自己的微信 / 支付宝，<b>平台不经手、不代收</b>。</p></div>
        {!d.canSet && (
          <div className="tp-box" style={{ background: '#fffaf0', cursor: 'pointer' }} onClick={() => nav(`/kyc?next=${encodeURIComponent('/payee')}`)}>
            <p>设置收款方式要先做真人认证（身份证 + 刷脸）。<b style={{ color: 'var(--hn-rose)' }}>去认证 ›</b></p>
          </div>
        )}
        <div className="tp-lab">我的收款码</div>
        <div className="tp-wb">{row('wx')}{row('ali')}</div>
        <div className="tp-lab">收款人</div>
        <div className="tp-wb">
          <div className="tp-li" data-act="name" onClick={() => (d.canSet ? setName(d.name || me?.nickname || '') : showToast('先做真人认证'))}>
            <div className="hn-grow"><b>显示名</b><div className="hn-t3" style={{ marginTop: 2 }}>付款的人扫码以后，拿它和微信 / 支付宝上显示的名字对一下</div></div>
            <span className="end">{d.name || '还没填'} <Ic n="right" s={14} /></span>
          </div>
        </div>
        <div className="tp-lab">这两个码用在哪</div>
        <div className="tp-wb">
          <div className="tp-li" style={{ cursor: 'default' }}>
            <Ic n="car" s={18} style={{ color: 'var(--hn-rose)' }} />
            <div className="hn-grow"><b>收旅行款</b><div className="hn-t3" style={{ marginTop: 2 }}>{d.isLeader ? '你是领队：用户付定金、尾款时看到的就是它' : '只有领队用得上'}</div></div>
          </div>
          <div className="tp-li" style={{ cursor: 'default' }}>
            <Ic n="heart" s={18} style={{ color: 'var(--hn-rose)' }} />
            <div className="hn-grow"><b>收推荐奖励</b><div className="hn-t3" style={{ marginTop: 2 }}>{rewardsOn ? '你推荐的人结婚并谢媒以后，平台把奖励打到这里' : '还没开放'}</div></div>
            {!rewardsOn && <span className="tp-st off">以后</span>}
          </div>
        </div>
        <div className="hn-t3" style={{ textAlign: 'center', marginTop: 14, lineHeight: 1.7, padding: '0 28px' }}>收款码只给要付钱给你的人看（约了你的线路的人），不会出现在你的领队页上。</div>
      </div>

      {name !== null && (
        <div className="hn-dim center" onClick={() => setName(null)}>
          <div className="hn-dialog" onClick={(e) => e.stopPropagation()}>
            <div style={{ fontSize: 16.5, fontWeight: 800 }}>收款人显示名</div>
            <div className="hn-t2" style={{ marginTop: 4, fontSize: 12.5, lineHeight: 1.6 }}>写成别人扫码后在微信 / 支付宝上看到的那个名字（可以只写姓，比如「周 *」），方便对方核对。</div>
            <div className="hn-field" style={{ marginTop: 12, boxShadow: 'none', background: '#faf6f6' }}>
              <input autoFocus maxLength={20} value={name} placeholder="比如：周 *（老猫）" onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="hn-row" style={{ marginTop: 14 }}>
              <button className="hn-btn flat" style={{ height: 44, fontSize: 14.5, flex: 1 }} onClick={() => setName(null)}>取消</button>
              <button className="hn-btn" style={{ height: 44, fontSize: 14.5, flex: 1 }} disabled={busy || !name.trim()} onClick={saveName}>保存</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** 看 / 传 / 换一张收款码 */
export function PayeeCodePage() {
  const { kind: raw } = useParams<{ kind: string }>();
  const kind: QrKind = raw === 'ali' ? 'ali' : 'wx';
  const nav = useNavigate();
  const back = useBack();
  const me = useApp((s) => s.user);
  const [toast, showToast] = useToast();
  const [d, setD] = useState<PayeeMine | null>(null);
  const [err, setErr] = useState('');
  /** 刚选好、还没提交的那张：本地预览地址 + 文件 */
  const [picked, setPicked] = useState<{ url: string; file: File } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const load = () => api<PayeeMine>('/payee').then((v) => { setD(v); setErr(''); }).catch((e: any) => setErr(e.message || '加载失败'));
  useEffect(() => { void load(); }, []);
  useTripLive(load, (e) => e.event === 'payee');
  useEffect(() => () => { if (picked) URL.revokeObjectURL(picked.url); }, [picked]);

  const submit = async () => {
    if (!picked || busy) return;
    setBusy(true);
    try {
      const key = await uploadPrivate('payee', picked.file);
      setD(await api<PayeeMine>(`/payee/code/${kind}`, { method: 'POST', body: { key } }));
      setPicked(null);
      showToast('已提交，平台看过以后生效');
    } catch (e: any) {
      if (reasonOf(e) === 'need_kyc') nav(`/kyc?next=${encodeURIComponent(`/payee/${kind}`)}`);
      else showToast(e.message || '没提交成功');
    }
    setBusy(false);
  };
  const remove = async () => {
    setBusy(true);
    try {
      setD(await api<PayeeMine>(`/payee/code/${kind}/remove`, { method: 'POST' }));
      showToast('已撤掉');
    } catch (e: any) {
      showToast(e.message || '没撤成');
    }
    setBusy(false);
  };

  const c = d?.[kind];
  const [cls, label, sub] = c ? stateOf(c) : ['off', '', ''];
  // 给自己看的图：有等审核的看等审核的，没有看正在用的
  const path = !picked && c && me ? (c.hasPending ? `/payee/img/${me.id}/${kind}?v=pending` : c.hasCode ? `/payee/img/${me.id}/${kind}` : null) : null;
  return (
    <div className="hn-page" style={{ background: '#fbf7f5' }}>
      {toast}
      <Nav title={`${QR_NAME[kind]}收款码`} onBack={back} />
      {!d || !c ? <div className="tp-empty">{err || '加载中…'}</div> : (
        <div className="hn-scroll" style={{ paddingBottom: 24 }}>
          <div style={{ display: 'flex', justifyContent: 'center', marginTop: 6 }}>
            {picked
              ? <img src={picked.url} alt="" data-info="picked" style={{ width: 200, height: 200, objectFit: 'contain', background: '#fff', borderRadius: 12, boxShadow: '0 6px 18px rgba(43,28,34,0.12)' }} />
              : path
                ? <PrivImg path={path} style={{ width: 200, height: 200, borderRadius: 12, boxShadow: '0 6px 18px rgba(43,28,34,0.12)' }} />
                : <div data-act="pick" onClick={() => fileRef.current?.click()} style={{ width: 200, height: 200, borderRadius: 12, background: '#fff', border: '1.5px dashed #e0d4d8', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8, color: 'var(--hn-ink3)', fontSize: 13, cursor: 'pointer' }}><Ic n="image" s={26} />点这里选收款码的图</div>}
          </div>
          <div className="hn-t2" style={{ textAlign: 'center', marginTop: 10 }}>
            {picked ? '已选好，点下面提交' : <><span className={`tp-st ${cls}`} style={{ marginRight: 6 }}>{label}</span>{sub}</>}
          </div>
          <div className="tp-box"><h5>怎么拿到收款码</h5><p>{kind === 'ali' ? '支付宝：首页「收付款」→「收款」→ 保存图片' : '微信：「收付款」→「二维码收款」→ 保存收款码'}</p></div>
          <div className="tp-box"><h5>平台会看什么</h5><p>是不是一张清楚的收款码（不是付款码、不是别的二维码）。<br />换码要重新审，审的这段时间别人看到的还是原来那张。</p></div>
          <div style={{ padding: '14px 16px 0' }}>
            {picked
              ? <div className="hn-row"><button className="hn-btn flat" style={{ flex: 1, height: 48 }} disabled={busy} onClick={() => setPicked(null)}>重选</button><button className="hn-btn" style={{ flex: 1.6, height: 48 }} data-act="submit" disabled={busy} onClick={submit}>{busy ? '正在提交…' : '提交审核'}</button></div>
              : <button className="hn-btn" data-act="pick-btn" disabled={busy} onClick={() => fileRef.current?.click()}>{c.hasCode || c.hasPending ? '换一张' : '选收款码的图'}</button>}
          </div>
          {!picked && (c.hasCode || c.hasPending) && <div style={{ textAlign: 'center', color: '#f04438', fontSize: 14, marginTop: 14, cursor: 'pointer' }} data-act="remove" onClick={() => setConfirm(true)}>撤掉这张收款码</div>}
          <div className="hn-t3" style={{ textAlign: 'center', marginTop: 12, lineHeight: 1.6, padding: '0 24px' }}>用收款码收经营的钱，笔数多、金额大时可能被微信 / 支付宝限制，这是你自己的码，请自己留意。</div>
        </div>
      )}
      <input
        ref={fileRef} type="file" accept="image/*" hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) setPicked({ url: URL.createObjectURL(f), file: f });
        }}
      />
      {confirm && <Confirm title={`撤掉${QR_NAME[kind]}收款码？`} body="撤掉以后，别人不能再用这种方式付钱给你。要再用得重新传、重新审。" ok="撤掉" onOk={() => void remove()} onClose={() => setConfirm(false)} />}
    </div>
  );
}
