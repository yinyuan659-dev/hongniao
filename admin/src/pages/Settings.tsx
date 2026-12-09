import { useEffect, useState } from 'react';
import { get, put } from '../api';
import { Page, Status, Switch, askText, confirmBox, fail, fmt, toast, useLoad } from '../ui';

/**
 * 开关与参数：真人认证门槛、充值开关、每日推荐和喜欢、视频见面的价格、旅行（默认领队、默认返佣比例）、通话画质。
 * 都是「改了就生效」，后端最多 30 秒读到新值。App 版本（提示更新 / 强制更新）单独一页。
 */
interface Match { dailyRecs: number; dailyLikes: number; videoNeedLike: boolean }
interface TripCfg { defaultLeader: { id: string; shortId: string | null; nickname: string } | null; defaultRate: number }
interface CallCfg { width: number; height: number; fps: number; bitrate: number }
/** 充值：开关、服务器上支付宝配没配好（没配好时开不了，alipayWhy 是原因）、两张证书哪天到期 */
interface PayCfg { topupOn: boolean; alipayReady: boolean; alipayWhy: string; appId: string; sellerId: string; appCertExpire: string | null; alipayCertExpire: string | null; amounts: number[] }

export function SettingsPage() {
  const pay = useLoad(() => get<PayCfg>('/pay/config'), []);
  const setTopup = async (on: boolean) => {
    if (on && !(await confirmBox('打开充值？', '打开后，用户在网页版就能用支付宝充值牵豆了（iPhone 的 App 里不会出现）。钱直接进公司的支付宝。', { ok: '打开' }))) return;
    if (!on && !(await confirmBox('关掉充值？', '关掉后不能再下新的充值单。已经在付款的那些单不受影响：付了照样到账。', { ok: '关掉', danger: true }))) return;
    try { pay.setData(await put('/pay/config', { topupOn: on })); toast(on ? '已打开，最多 30 秒生效' : '已关掉，最多 30 秒生效'); } catch (e) { fail(e); }
  };
  const kyc = useLoad(() => get<{ required: boolean }>('/kyc/config'), []);
  const match = useLoad(() => get<Match>('/match/config'), []);
  const fee = useLoad(() => get<{ videoPerMin: string }>('/call/fee'), []);
  const trip = useLoad(() => get<TripCfg>('/trip/config'), []);
  const call = useLoad(() => get<CallCfg>('/call-config'), []);

  const setKyc = async (on: boolean) => {
    if (!on && !(await confirmBox('关掉「必须先认证」？', '关掉以后，没做真人认证的人也能发消息、发动态、评论、打语音视频、发起和参加活动。提交给公安的安全评估报告里写的是「未认证不能发布信息和通讯」，关掉就和报告对不上了。', { ok: '还是要关', danger: true }))) return;
    try { kyc.setData(await put('/kyc/config', { required: on })); toast(on ? '已打开，最多 30 秒生效' : '已关掉，最多 30 秒生效'); } catch (e) { fail(e); }
  };
  const num = async (title: string, body: string, cur: number | string, save: (n: number) => Promise<unknown>, check: (n: number) => boolean, bad: string) => {
    const v = await askText(title, { body, initial: String(cur) });
    if (v === null) return;
    const n = Number(v);
    if (v === '' || !Number.isFinite(n) || !check(n)) return toast(bad, true);
    try { await save(n); toast('已改，最多 30 秒生效'); } catch (e) { fail(e); }
  };
  const setVideoNeedLike = async (on: boolean) => {
    if (!on && !(await confirmBox('关掉「视频见面要互相喜欢」？', '关掉是测试用的：没互相喜欢也能发起视频。送审和正式上线时要开着。', { ok: '关掉', danger: true }))) return;
    try { match.setData(await put('/match/config', { videoNeedLike: on })); toast('已改'); } catch (e) { fail(e); }
  };
  const clearDefaultLeader = async () => {
    if (!(await confirmBox('不再指定默认领队？', '没有推荐人的用户，大厅「旅行」里就没有「我的领队」了（还能从排行榜看到各位领队）。'))) return;
    try { trip.setData(await put('/trip/config', { defaultLeader: '' })); toast('已取消指定'); } catch (e) { fail(e); }
  };
  const editCall = async (k: keyof CallCfg, label: string, min: number, max: number) => {
    if (!call.data) return;
    await num(`通话画质 · ${label}`, `填 ${min}～${max} 的整数。新的通话按新值，正在打的不受影响。`, call.data[k],
      async (n) => call.setData(await put('/call-config', { [k]: n })), (n) => Number.isInteger(n) && n >= min && n <= max, `${label}填 ${min}～${max} 的整数`);
  };

  return (
    <Page title="开关与参数" desc="改了就生效，不用再点保存；后端最多 30 秒读到新值。">
      <div className="grid2">
        <div>
          <div className="card">
            <div className="card-hd">真人认证</div>
            <div className="card-bd rows">
              <div className="row">
                <div><b>必须先做真人认证才能发言</b><p>打开后，没认证的人不能发消息（单聊、群聊）、发动态、评论、打语音和视频、发起和参加活动、约单；浏览、填资料、点喜欢不受影响。认证一次 1 牵豆。</p></div>
                {kyc.data ? <Switch on={kyc.data.required} onChange={setKyc} /> : <small>…</small>}
              </div>
            </div>
          </div>
          <div className="card">
            <div className="card-hd">充值牵豆<small>支付宝 · 电脑网站支付、手机网站支付</small></div>
            <div className="card-bd rows">
              <div className="row">
                <div>
                  <b>允许用户充值</b>
                  <p>档位 {pay.data?.amounts.join('、') ?? '…'} 元，1 元 = 1 牵豆（支付宝收的 1% 手续费平台出）。订单 15 分钟不付自动关。退款在「支付 → 订单」里做。</p>
                </div>
                {pay.data ? <Switch on={pay.data.topupOn} onChange={setTopup} disabled={!pay.data.alipayReady && !pay.data.topupOn} /> : <small>…</small>}
              </div>
              <div className="row">
                <div>
                  <b>服务器上的支付宝</b>
                  {pay.data?.alipayReady
                    ? <p>已配好。AppID {pay.data.appId}，收款方 {pay.data.sellerId}。应用证书 {fmt(pay.data.appCertExpire)} 到期，支付宝证书 {fmt(pay.data.alipayCertExpire)} 到期（到期前要换新的，不然收不了款）。</p>
                    : <p>{pay.data ? `没配好，充值开不了：${pay.data.alipayWhy}` : '…'}</p>}
                </div>
                {pay.data && <span className={'tag ' + (pay.data.alipayReady ? 'green' : 'red')}>{pay.data.alipayReady ? '已就绪' : '没配好'}</span>}
              </div>
            </div>
          </div>
          <div className="card">
            <div className="card-hd">每日推荐、喜欢、视频见面</div>
            <div className="card-bd rows">
              <div className="row"><div><b>每天推荐几位</b><p>每天上午 10 点换一批。1～10。</p></div><b>{match.data?.dailyRecs ?? '…'}</b>
                <button className="btn ghost sm" onClick={() => num('每天推荐几位', '填 1～10 的整数。', match.data?.dailyRecs ?? 3, async (n) => match.setData(await put('/match/config', { dailyRecs: n })), (n) => Number.isInteger(n) && n >= 1 && n <= 10, '填 1～10 的整数')}>改</button></div>
              <div className="row"><div><b>在遇见里每天能喜欢几个</b><p>每日推荐里的人、回应对方的喜欢不占这个名额。0～50。</p></div><b>{match.data?.dailyLikes ?? '…'}</b>
                <button className="btn ghost sm" onClick={() => num('在遇见里每天能喜欢几个', '填 0～50 的整数。', match.data?.dailyLikes ?? 3, async (n) => match.setData(await put('/match/config', { dailyLikes: n })), (n) => Number.isInteger(n) && n >= 0 && n <= 50, '填 0～50 的整数')}>改</button></div>
              <div className="row"><div><b>视频见面要互相喜欢</b><p>正式上线保持打开；关掉是测试用的。</p></div>{match.data ? <Switch on={match.data.videoNeedLike} onChange={setVideoNeedLike} /> : <small>…</small>}</div>
              <div className="row"><div><b>视频见面每分钟多少牵豆</b><p>只有男方付，不满 1 分钟按 1 分钟。0 = 不收费。正在打的那一通按发起时的价格算完。</p></div><b>{fee.data?.videoPerMin ?? '…'}</b>
                <button className="btn ghost sm" onClick={() => num('视频见面每分钟多少牵豆', '填 0～100，最多 4 位小数；0 = 不收费。', fee.data?.videoPerMin ?? '0.02', async (n) => fee.setData(await put('/call/fee', { videoPerMin: n })), (n) => n >= 0 && n <= 100, '填 0～100 的数')}>改</button></div>
            </div>
          </div>
        </div>
        <div>
          <div className="card">
            <div className="card-hd">旅行</div>
            <div className="card-bd rows">
              <div className="row">
                <div><b>默认领队</b><p>没有推荐人的用户，大厅「旅行」里看到的是这一位。要换人：到「用户列表」里那位领队的「操作」里打开「设为默认领队」。</p></div>
                <span>{trip.data?.defaultLeader ? `${trip.data.defaultLeader.nickname}（${trip.data.defaultLeader.shortId}）` : <span className="muted">没有指定</span>}</span>
                {trip.data?.defaultLeader && <button className="btn ghost sm" onClick={clearDefaultLeader}>取消指定</button>}
              </div>
              <div className="row"><div><b>默认返佣比例</b><p>没有单独设过比例的人都按这个算。改了只管以后的。推荐奖励的钱要等「结婚确认、谢媒、提现」做出来才会真的算。</p></div><b>{trip.data ? trip.data.defaultRate + '%' : '…'}</b>
                <button className="btn ghost sm" onClick={() => num('默认返佣比例', '填 0～100 的整数。', trip.data?.defaultRate ?? 70, async (n) => trip.setData(await put('/trip/config', { defaultRate: n })), (n) => Number.isInteger(n) && n >= 0 && n <= 100, '填 0～100 的整数')}>改</button></div>
            </div>
          </div>
          <div className="card">
            <div className="card-hd">通话画质<small>一般不用动</small></div>
            <div className="card-bd rows">
              {([['width', '宽（像素）', 160, 1920], ['height', '高（像素）', 120, 1080], ['fps', '帧率', 5, 60], ['bitrate', '码率（kbps）', 100, 8000]] as [keyof CallCfg, string, number, number][]).map(([k, label, min, max]) => (
                <div className="row" key={k}><div><b>{label}</b></div><b>{call.data?.[k] ?? '…'}</b><button className="btn ghost sm" onClick={() => editCall(k, label, min, max)}>改</button></div>
              ))}
            </div>
          </div>
        </div>
      </div>
      <Status loading={false} error={kyc.error || pay.error || match.error || fee.error || trip.error || call.error} empty={false} />
    </Page>
  );
}

interface Ver { platform: string; latest: string; minVersion: string; force: boolean; url: string; channel: string; notes: string; updatedAt: string | null }

export function VersionsPage() {
  const list = useLoad(() => get<Ver[]>('/app-version'), []);
  return (
    <Page title="App 版本" desc="App 启动时会来问有没有新版本。「最新版本」比用户装的高就提示更新；用户装的低于「最低可用版本」、或者打开了「强制更新」，就必须更新才能用。">
      <div className="grid2">
        {(list.data ?? []).map((v) => <VersionCard key={v.platform} v={v} onSaved={list.reload} />)}
      </div>
      <Status loading={list.loading} error={list.error} empty={(list.data ?? []).length === 0} onRetry={list.reload} />
    </Page>
  );
}

function VersionCard({ v, onSaved }: { v: Ver; onSaved: () => void }) {
  const [f, setF] = useState(v);
  const [busy, setBusy] = useState(false);
  useEffect(() => setF(v), [v]);
  const dirty = (['latest', 'minVersion', 'force', 'url', 'notes'] as (keyof Ver)[]).some((k) => f[k] !== v[k]);
  const save = async () => {
    if (f.force && !(await confirmBox('打开了「强制更新」', `保存后，版本低于 ${f.latest || '最新版本'} 的用户必须更新才能用。确定下载地址是对的、新包已经放上去了？`, { ok: '保存', danger: true }))) return;
    setBusy(true);
    try { await put(`/app-version/${v.platform}`, { latest: f.latest, minVersion: f.minVersion, force: f.force, url: f.url, channel: f.channel, notes: f.notes }); toast('存好了'); onSaved(); } catch (e) { fail(e); }
    setBusy(false);
  };
  const row = (label: string, k: 'latest' | 'minVersion' | 'url', ph: string) => (
    <div className="row"><div><b>{label}</b></div><input className="inp" style={{ width: k === 'url' ? 320 : 140 }} value={f[k]} placeholder={ph} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></div>
  );
  return (
    <div className="card">
      <div className="card-hd">{v.platform === 'ios' ? 'iPhone' : '安卓'}<small>{v.updatedAt ? `上次改 ${fmt(v.updatedAt)}` : '还没设过'}</small></div>
      <div className="card-bd rows">
        {row('最新版本', 'latest', '例如 1.0.1')}
        {row('最低可用版本', 'minVersion', '空 = 不限制')}
        <div className="row"><div><b>强制更新</b><p>打开后，低于最新版本的都必须更新。</p></div><Switch on={f.force} onChange={(on) => setF({ ...f, force: on })} /></div>
        {row(v.platform === 'ios' ? '下载地址（App Store / TestFlight）' : '下载地址（安装包）', 'url', 'https://…')}
        <div className="row" style={{ alignItems: 'flex-start' }}><div><b>更新说明</b><p>弹给用户看的那几句话。</p></div><textarea className="inp" style={{ width: 320 }} rows={3} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></div>
        <div className="row"><div /><button className="btn" disabled={busy || !dirty} onClick={save}>{busy ? '正在存…' : '保存'}</button></div>
      </div>
    </div>
  );
}
