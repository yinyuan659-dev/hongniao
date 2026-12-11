import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api } from '../api';
import { Ic, Nav, useBack, useToast } from '../hn';
import { payEnv } from '../pay';
import { Confirm, TripDetail, openTripGroup, useTripLive } from '../trip';
import { PayItem, PayOrderView, PayTag, PrivImg, QR_NAME, QrKind, TripPayPlan, logText, payTime, saveImage, uploadPrivate, usePrivImg } from '../trippay';
import '../trip.css';

/**
 * 付一笔旅行款（支付第 2 步，样稿 design/17-trip-pay.html 第 3～5 组）：/trip/:id/pay/:biz（biz = trip_deposit 定金 | trip_balance 尾款 | trip_full 全款）。
 * 一页管这一笔的全过程，按它现在的状态显示：
 *   还没付 → 领队的收款码、金额、三步说明、「加截图」「我付了」；
 *   等领队确认 / 领队说没收到 / 平台处理中 / 已付 → 这一笔的经过、截图、能做的事（补截图再提交、取消、申请平台介入）。
 *   （没有「已退」：2026-12-09 23:59 用户定付了就不退，领队那边「我已经退给他了」的按钮和这个状态都拿掉了。）
 * 钱是扫领队的收款码直接付给领队的，平台不经手、不代收、也退不了——页面上要写明。
 * **iPhone 的 App 里不出收款码和「我付了」**（先按不出现做，上架前核实了苹果的规则再定）：只说明要到网页版付。
 */

const MAX_PROOF = 4;

export function TripPayPage() {
  const { id, biz } = useParams<{ id: string; biz: string }>();
  const nav = useNavigate();
  const back = useBack();
  const [toast, showToast] = useToast();
  const [p, setP] = useState<TripPayPlan | null>(null);
  const [err, setErr] = useState('');
  const [via, setVia] = useState<QrKind | null>(null);
  /** 选好、已经传上去、还没跟着「我付了」提交的截图 */
  const [proof, setProof] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  /** 领队说没收到以后，点了「补截图，再提交一次」：回到付款的样子 */
  const [again, setAgain] = useState(false);
  const [appeal, setAppeal] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ title: string; body: string; ok: string; run: () => void } | null>(null);
  const [big, setBig] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const env = payEnv();

  const load = () => api<TripPayPlan>(`/pay/trip/${id}`).then((v) => { setP(v); setErr(''); }).catch((e: any) => setErr(e.message || '打不开'));
  useEffect(() => { void load(); }, [id]);
  // 领队确认了 / 说没收到 / 平台给了结论：服务器推过来，重新取
  useTripLive(load, (e) => (e.event === 'pay' || e.event === 'trip' || e.event === 'payee') && (!e.tripId || e.tripId === id));

  const item: PayItem | undefined = p?.items.find((i) => i.biz === biz);
  const o: PayOrderView | null = item?.order ?? null;
  const kinds = p?.payee.kinds ?? [];
  const kind: QrKind | null = via && kinds.includes(via) ? via : kinds[0] ?? null;
  const qr = usePrivImg(p?.leader && kind && env !== 'ios_app' && item && (item.state === 'none' || again) ? `/payee/img/${p.leader.id}/${kind}` : null);

  const run = async (fn: () => Promise<TripPayPlan>, done?: string) => {
    if (busy) return;
    setBusy(true);
    try {
      setP(await fn());
      if (done) showToast(done);
    } catch (e: any) {
      showToast(e.message || '没成功');
      void load();
    }
    setBusy(false);
  };
  const pickProof = async (f: File | undefined) => {
    if (!f || busy) return;
    setBusy(true);
    try {
      const key = await uploadPrivate('proof', f);
      // 已经有单、而且不是在重新提交：直接加到那一笔上；否则先留着，跟「我付了」一起交
      if (o && !again && (o.status === 'claimed' || o.status === 'denied' || o.status === 'dispute')) {
        setP(await api<TripPayPlan>(`/pay/trip/order/${o.orderNo}/proof`, { method: 'POST', body: { proof: [key] } }));
        showToast('截图已加上');
      } else {
        setProof((x) => [...x, key].slice(0, MAX_PROOF));
        showToast('截图已选好，点「我付了」一起提交');
      }
    } catch (e: any) {
      showToast(e.message || '截图没传上去');
    }
    setBusy(false);
  };
  const claim = () => run(async () => {
    const r = await api<TripPayPlan>(`/pay/trip/${id}/claim`, { method: 'POST', body: { biz, via: kind, proof } });
    setProof([]);
    setAgain(false);
    return r;
  }, '已提交，等领队确认');
  const toGroup = async () => {
    try {
      const det = await api<TripDetail>(`/trip/detail/${id}`);
      if (det.group) openTripGroup(nav, det.group); else showToast('你现在不在这条线路的群里');
    } catch (e: any) {
      showToast(e.message || '打不开线路群');
    }
  };

  if (!p || !item) {
    return (
      <div className="hn-page" style={{ background: '#fbf7f5' }}>
        <Nav title="付款" onBack={back} />
        <div className="tp-empty">{err || (p ? '这条线路不在这里收这一笔' : '加载中…')}</div>
      </div>
    );
  }
  const leaderName = p.leader?.nickname ?? '领队';
  const paying = item.state === 'none' || again;
  const head = (
    <div style={{ textAlign: 'center', marginTop: 4 }}>
      {!paying && <PayTag state={item.state} style={{ fontSize: 13, padding: '4px 14px' }} />}
      {paying && <div className="hn-t2">{p.title.split(/[：:]/)[0]} · 付给领队 {leaderName}</div>}
      <div style={{ fontSize: 32, fontWeight: 800, marginTop: paying ? 2 : 8, fontVariantNumeric: 'tabular-nums' }} data-info="amount">¥{Number(item.amount).toLocaleString('en-US')}<span style={{ fontSize: 14, fontWeight: 600 }}>.{item.amount.split('.')[1] ?? '00'}</span></div>
      {!paying && <div className="hn-t2" style={{ marginTop: 2 }}>{p.title.split(/[：:]/)[0]} · 付给领队 {leaderName}</div>}
    </div>
  );
  const fileInput = <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => { void pickProof(e.target.files?.[0]); e.target.value = ''; }} />;

  // iPhone 的 App 里：不出收款码、不出「我付了」
  if (env === 'ios_app') {
    return (
      <div className="hn-page" style={{ background: '#fbf7f5' }}>
        <Nav title={item.label} onBack={back} />
        <div className="hn-scroll" style={{ paddingBottom: 24 }}>
          {head}
          <div className="tp-box"><p>{o ? `这一笔现在：${{ claimed: '等领队确认', denied: '领队说没收到', dispute: '平台处理中', paid: '领队已确认收到' }[o.status] ?? o.status}。` : ''}这条线路的钱由领队自己收，细节请在线路群里问领队。</p></div>
        </div>
      </div>
    );
  }

  return (
    <div className="hn-page" style={{ background: '#fbf7f5' }}>
      {toast}
      <Nav title={paying ? `付${item.label}` : item.label} onBack={() => (again ? setAgain(false) : back())} />
      <div className="hn-scroll" style={{ paddingBottom: 24 }}>
        {head}

        {paying && !item.canPay && <div className="tp-box" style={{ background: '#fffaf0' }} data-info="why"><p>{item.why || '现在不能付这一笔。'}</p></div>}
        {paying && item.canPay && (
          <>
            {kinds.length > 1 && (
              <div className="hn-row" style={{ margin: '10px 16px 0', gap: 8 }}>
                {kinds.map((k) => (
                  <div key={k} data-kind={k} onClick={() => setVia(k)} style={{ flex: 1, height: 38, borderRadius: 13, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13.5, cursor: 'pointer', background: k === kind ? '#fff5f6' : '#fff', color: k === kind ? 'var(--hn-rose)' : 'var(--hn-ink2)', fontWeight: k === kind ? 700 : 400, border: `1.5px solid ${k === kind ? 'var(--hn-rose)' : 'transparent'}`, boxShadow: '0 2px 8px rgba(43,28,34,0.05)' }}>{QR_NAME[k]}</div>
                ))}
              </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'center', marginTop: 12 }}>
              {qr.url
                ? <img src={qr.url} alt="" data-info="qr" style={{ width: 196, height: 196, objectFit: 'contain', background: '#fff', borderRadius: 12, boxShadow: '0 6px 18px rgba(43,28,34,0.12)' }} onClick={() => setBig(qr.url)} />
                : <div style={{ width: 196, height: 196, borderRadius: 12, background: '#f6f1f2', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--hn-ink3)', fontSize: 12.5, textAlign: 'center', padding: 12 }}>{qr.err || '收款码加载中…'}</div>}
            </div>
            <div className="hn-t2" style={{ textAlign: 'center', marginTop: 8 }}>
              收款人：{p.payee.name || leaderName}
              {qr.url && <span style={{ color: 'var(--hn-rose)', fontWeight: 700, marginLeft: 10, cursor: 'pointer' }} data-act="save" onClick={() => showToast(saveImage(qr.url, `${QR_NAME[kind!]}收款码.jpg`) ? '已保存' : '长按上面的收款码保存')}>保存收款码</span>}
            </div>
            <div className="tp-box" style={{ padding: '10px 14px' }}>
              <p>① 保存收款码 → 打开{kind ? QR_NAME[kind] : ''}「扫一扫」→ 从相册选这张图（在电脑上直接拿手机扫屏幕）<br />② 金额自己输 <b>{Number(item.amount)}</b>，付之前看一眼对方名字<br />③ 付完回来点下面的「我付了」</p>
            </div>
            {proof.length > 0 && <div className="hn-t2" style={{ textAlign: 'center', marginTop: 10 }} data-info="picked-proof">已选 {proof.length} 张付款截图，会跟「我付了」一起提交</div>}
            <div className="hn-row" style={{ padding: '12px 16px 0' }}>
              <button className="hn-btn ghost" style={{ height: 46, width: 'auto', padding: '0 14px', fontSize: 14 }} data-act="add-proof" disabled={busy || proof.length >= MAX_PROOF} onClick={() => fileRef.current?.click()}><Ic n="image" s={15} />加截图</button>
              <button className="hn-btn" style={{ height: 46, flex: 1 }} data-act="claim" disabled={busy || !kind} onClick={claim}>{busy ? '请稍等…' : again ? '再提交一次' : '我付了'}</button>
            </div>
            <div className="hn-t3" style={{ textAlign: 'center', marginTop: 9, lineHeight: 1.6, padding: '0 24px' }}>平台不经手这笔钱，也退不了。不认识的人让你私下转账、换别的码，不要付，直接举报。</div>
          </>
        )}

        {!paying && o && (
          <>
            <div className="tp-box" data-info="log">
              {o.log.filter((l) => l.act !== 'remind').map((l, i) => (
                <div key={i} style={{ display: 'flex', gap: 10, fontSize: 13, lineHeight: 1.55, paddingBottom: 10 }}>
                  <i style={{ width: 10, height: 10, borderRadius: 5, background: l.act === 'deny' || l.act === 'judge_closed' ? '#f04438' : '#12b76a', marginTop: 5, flexShrink: 0 }} />
                  <div><b>{logText(l, 'user', leaderName)}</b><br /><span className="hn-t3">{payTime(l.at)}{l.note ? ` · ${l.note}` : ''}</span></div>
                </div>
              ))}
              {o.status === 'claimed' && <div style={{ display: 'flex', gap: 10, fontSize: 13, lineHeight: 1.55 }}><i style={{ width: 10, height: 10, borderRadius: 5, background: '#f59a00', boxShadow: '0 0 0 4px #fff0d2', marginTop: 5, flexShrink: 0 }} /><div><b>等领队确认</b><br /><span className="hn-t3">已经提醒{leaderName}了。他点「收到了」这一笔才算付成。</span></div></div>}
              {o.status === 'dispute' && <div style={{ display: 'flex', gap: 10, fontSize: 13, lineHeight: 1.55 }}><i style={{ width: 10, height: 10, borderRadius: 5, background: '#f59a00', boxShadow: '0 0 0 4px #fff0d2', marginTop: 5, flexShrink: 0 }} /><div><b>平台处理中</b><br /><span className="hn-t3">平台会核对两边的说法，给出结论。</span></div></div>}
            </div>
            {(o.proofs > 0 || o.status === 'claimed' || o.status === 'denied' || o.status === 'dispute') && (
              <div className="tp-box">
                <div className="hn-row" style={{ alignItems: 'flex-start' }}>
                  <div className="hn-row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    {Array.from({ length: o.proofs }, (_, i) => <PrivImg key={i} path={`/pay/trip/order/${o.orderNo}/proof/${i}`} style={{ width: 46, height: 74, borderRadius: 8, boxShadow: '0 2px 8px rgba(43,28,34,0.14)' }} />)}
                  </div>
                  <div className="hn-grow"><b style={{ fontSize: 13.5 }}>{o.proofs > 0 ? `我传的截图（${o.proofs} 张）` : '还没传付款截图'}</b><div className="hn-t3" style={{ marginTop: 3 }}>只有你、领队和平台看得到</div></div>
                  {o.status !== 'paid' && o.proofs < MAX_PROOF && <button className="hn-pill ghost" style={{ height: 30 }} data-act="more-proof" disabled={busy} onClick={() => fileRef.current?.click()}>{o.proofs > 0 ? '再加一张' : '加截图'}</button>}
                </div>
              </div>
            )}

            {o.status === 'denied' && (
              <>
                <div className="tp-box"><p>先在群里或者私聊跟领队对一下：是不是付到了别的码上、金额对不对。<br />确实付了：补一张带<b>时间、金额、对方名字</b>的付款截图，再提交一次。</p></div>
                <div style={{ padding: '12px 16px 0' }}><button className="hn-btn" data-act="again" disabled={busy} onClick={() => setAgain(true)}>补截图，再提交一次</button></div>
              </>
            )}
            {o.status === 'paid' && <div className="tp-box" style={{ background: '#e3f7ec', boxShadow: 'none' }}><p style={{ color: '#0b7a45' }}>领队已经确认收到这一笔。钱是你直接付给领队的，平台没有经手；有问题请在线路群里找领队。</p></div>}

            {(o.status === 'claimed' || o.status === 'denied') && (
              <div className="hn-row" style={{ padding: '12px 16px 0' }}>
                <button className="hn-btn ghost" style={{ height: 44, flex: 1, fontSize: 14 }} data-act="to-group" onClick={toGroup}>去群里找领队</button>
                <button className={`hn-btn ${o.canAppeal ? 'line' : 'flat'}`} style={{ height: 44, flex: 1, fontSize: 14 }} data-act="appeal" disabled={busy || !o.canAppeal} onClick={() => setAppeal('')}>申请平台介入</button>
              </div>
            )}
            {(o.status === 'claimed' || o.status === 'denied') && (
              <div style={{ textAlign: 'center', color: 'var(--hn-ink2)', fontSize: 13.5, marginTop: 14, cursor: 'pointer' }} data-act="cancel"
                onClick={() => setConfirm({ title: '取消这一笔？', body: '如果你其实还没付、或者点错了，取消以后可以重新付。已经真的付了钱就不要取消，等领队确认。', ok: '取消这一笔', run: () => void run(() => api<TripPayPlan>(`/pay/trip/order/${o.orderNo}/cancel`, { method: 'POST' }), '已取消') })}>
                我其实没付，取消这一笔
              </div>
            )}
            {o.status === 'claimed' && !o.canAppeal && <div className="hn-t3" style={{ textAlign: 'center', marginTop: 9, lineHeight: 1.6, padding: '0 24px' }}>领队 24 小时没确认，会再提醒他一次；{o.appealAt ? `${payTime(o.appealAt)} 以后` : '那时'}「申请平台介入」就能点了。</div>}
            <div className="hn-t3" style={{ textAlign: 'center', marginTop: 9, lineHeight: 1.6, padding: '0 22px' }}>平台没有经手这笔钱，介入只能帮两边核对、提醒、记录，必要时下架线路、封号；钱要不回来时请报警。</div>
          </>
        )}
      </div>

      {fileInput}
      {confirm && <Confirm title={confirm.title} body={confirm.body} ok={confirm.ok} onOk={confirm.run} onClose={() => setConfirm(null)} />}
      {appeal !== null && o && (
        <div className="hn-dim center" onClick={() => setAppeal(null)}>
          <div className="hn-dialog" onClick={(e) => e.stopPropagation()}>
            <div style={{ fontSize: 16.5, fontWeight: 800 }}>申请平台介入</div>
            <div className="hn-t2" style={{ marginTop: 4, fontSize: 12.5, lineHeight: 1.6 }}>写一句话说明情况：什么时候、用什么付的、付了多少。有截图先加上，平台看得到。</div>
            <textarea autoFocus maxLength={200} value={appeal} placeholder="比如：12 月 10 日晚上 8 点半用微信付了 500，截图上有时间" style={{ marginTop: 12, minHeight: 96 }} onChange={(e) => setAppeal(e.target.value)} />
            <div className="hn-row" style={{ marginTop: 14 }}>
              <button className="hn-btn flat" style={{ height: 44, fontSize: 14.5, flex: 1 }} onClick={() => setAppeal(null)}>再想想</button>
              <button className="hn-btn" style={{ height: 44, fontSize: 14.5, flex: 1 }} data-act="appeal-submit" disabled={busy || appeal.trim().length < 2}
                onClick={() => { const note = appeal.trim(); setAppeal(null); void run(() => api<TripPayPlan>(`/pay/trip/order/${o.orderNo}/appeal`, { method: 'POST', body: { note } }), '已申请，平台会来处理'); }}>提交</button>
            </div>
          </div>
        </div>
      )}
      {big && <div className="hn-dim center" onClick={() => setBig(null)}><img src={big} alt="" style={{ maxWidth: '90%', maxHeight: '80%', borderRadius: 12, background: '#fff' }} /></div>}
    </div>
  );
}
