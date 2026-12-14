import { useEffect, useState } from 'react';
import { get, put } from '../api';
import { Page, Status, Switch, askText, confirmBox, fail, fmt, toast, useLoad } from '../ui';

/**
 * 开关与参数：真人认证门槛、充值开关、iPhone 内购（开关、沙盒名单）、每日推荐和喜欢、视频见面的价格、旅行（默认领队、默认返佣比例）、通话画质。
 * 都是「改了就生效」，后端最多 30 秒读到新值。App 版本（提示更新 / 强制更新）单独一页。
 */
interface Match { dailyRecs: number; dailyLikes: number; videoNeedLike: boolean }
interface TripCfg { defaultLeader: { id: string; shortId: string | null; nickname: string } | null; defaultRate: number }
interface CallCfg { width: number; height: number; fps: number; bitrate: number }
/** 充值：开关、服务器上支付宝配没配好（没配好时开不了，alipayWhy 是原因）、两张证书哪天到期 */
interface PayCfg { topupOn: boolean; alipayReady: boolean; alipayWhy: string; appId: string; sellerId: string; appCertExpire: string | null; alipayCertExpire: string | null; amounts: number[] }
/**
 * iPhone 内购（2026-12-11，后端 houduan/src/pay/iap.service.ts）：总开关、能用沙盒入账的账号、送审时临时用的「沙盒给所有账号入账」。
 * 沙盒 = 不花真钱的测试购买。这几样改了马上生效。
 */
interface AcctLogin { users: { id: string; shortId: string; nickname: string; accountNo: string; status: number }[]; max: number }
interface IapCfg {
  on: boolean; sandboxAll: boolean; sandboxUsers: { id: string; shortId: string; nickname: string }[]; maxSandboxUsers: number;
  bundleId: string; products: { id: string; yuan: number; beans: string }[];
  /** The thank-you products ("谢媒") that go through the same switch; missing on a server older than 2026-12-14 */
  thanksProducts?: { id: string; yuan: number }[];
}
/** 最近交上来的一张内购凭证：谁交的、哪笔交易、哪个环境、怎么处理的 */
interface IapLog {
  id: string; createdAt: string; environment: string; verified: boolean; result: string; note: string; orderNo: string;
  userId: string; transactionId: string; productId: string; user: { shortId: string | null; nickname: string } | null;
}
const IAP_RESULT: Record<string, string> = { credited: '入了账', dup: '早就入过了', ignored: '开关关着，没入账', rejected: '没给入账', error: '处理出错' };

export function SettingsPage() {
  const pay = useLoad(() => get<PayCfg>('/pay/config'), []);
  const iap = useLoad(() => get<IapCfg>('/pay/iap'), []);
  const [iapLog, setIapLog] = useState<IapLog[] | null>(null);
  const setIap = async (on: boolean) => {
    if (on && !(await confirmBox('打开 iPhone 内购？', '打开后，新版 iPhone App 的充值页会出现购买（老版本没有变化）。先确认：苹果后台的「付费 App 协议」签好了、六个商品建好并且能买了。', { ok: '打开' }))) return;
    if (!on && !(await confirmBox('关掉 iPhone 内购？', '关掉后 App 里不再出现购买。已经付了款、还没到账的那些不会丢：留在苹果那边，重新打开以后用户再打开 App 会自动到账。', { ok: '关掉', danger: true }))) return;
    try { iap.setData(await put('/pay/iap', { on })); toast(on ? '已打开' : '已关掉'); } catch (e) { fail(e); }
  };
  const setSandboxAll = async (on: boolean) => {
    if (on && !(await confirmBox('沙盒的购买给所有账号入账？', '只在把 App 交给苹果审核的那几天打开：审核员是在沙盒里买的，他的账号事先不知道，买了不到账会被打回。打开期间，任何装了测试版（TestFlight）的人在沙盒里不花钱也能拿到牵豆。过审以后记得关掉。', { ok: '打开', danger: true }))) return;
    try { iap.setData(await put('/pay/iap', { sandboxAll: on })); toast(on ? '已打开，过审以后记得关' : '已关掉'); } catch (e) { fail(e); }
  };
  const addSandbox = async () => {
    const v = await askText('加一个能用沙盒入账的账号', { body: '填这个账号的 6 位 ID（App 里「我的」页上有）。加进来以后，他在沙盒里买的（不花真钱）会真的到账。', placeholder: '6 位 ID' });
    if (v === null) return;
    if (!/^\d{6}$/.test(v.trim())) return toast('填 6 位 ID', true);
    try { iap.setData(await put('/pay/iap', { sandboxAdd: v.trim() })); toast('加上了'); } catch (e) { fail(e); }
  };
  const removeSandbox = async (u: { id: string; nickname: string; shortId: string }) => {
    if (!(await confirmBox(`把 ${u.nickname}（${u.shortId || u.id}）拿出名单？`, '拿出以后，他在沙盒里买的不再入账。已经到账的牵豆不动。'))) return;
    try { iap.setData(await put('/pay/iap', { sandboxRemove: u.id })); toast('拿掉了'); } catch (e) { fail(e); }
  };
  const loadIapLog = async () => {
    try { setIapLog(await get<IapLog[]>('/pay/iap/log', { size: 20 })); } catch (e) { fail(e); }
  };
  const setTopup = async (on: boolean) => {
    if (on && !(await confirmBox('打开充值？', '打开后，用户在网页版就能用支付宝充值牵豆了（iPhone 的 App 里不会出现）。钱直接进公司的支付宝。', { ok: '打开' }))) return;
    if (!on && !(await confirmBox('关掉充值？', '关掉后不能再下新的充值单。已经在付款的那些单不受影响：付了照样到账。', { ok: '关掉', danger: true }))) return;
    try { pay.setData(await put('/pay/config', { topupOn: on })); toast(on ? '已打开，最多 30 秒生效' : '已关掉，最多 30 秒生效'); } catch (e) { fail(e); }
  };
  /** feeBeans: what one real-person verification costs ("2"); missing on a server older than 2026-12-14 */
  /** Accounts that can be logged into from a new device with the 11-digit account number alone (houduan/src/auth/account-login.rules.ts) */
  const acct = useLoad(() => get<AcctLogin>('/account-login'), []);
  const addAcct = async () => {
    const v = await askText('让一个账号能用 11 位账号登录', { body: '填这个账号的 6 位 ID。加进来以后，任何人在登录界面输入它的 11 位账号就能进这个账号（没有密码）。只给专门用来演示、送审的号加，不要加真人在用的号。', placeholder: '6 位 ID' });
    if (v === null) return;
    if (!/^\d{6}$/.test(v.trim())) return toast('填 6 位 ID', true);
    try { acct.setData(await put('/account-login', { add: v.trim() })); toast('加上了，马上生效'); } catch (e) { fail(e); }
  };
  const removeAcct = async (u: { id: string; nickname: string; shortId: string }) => {
    if (!(await confirmBox(`把 ${u.nickname}（${u.shortId || u.id}）拿出名单？`, '拿掉以后，新设备不能再用 11 位账号登录它。已经登录着的设备不受影响，要让它们退出，到这个号的「登录设备」里移除。', { ok: '拿掉' }))) return;
    try { acct.setData(await put('/account-login', { remove: u.id })); toast('拿掉了'); } catch (e) { fail(e); }
  };
  const kyc = useLoad(() => get<{ required: boolean; feeBeans?: string }>('/kyc/config'), []);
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
                <div><b>必须先做真人认证才能发言</b><p>打开后，没认证的人不能发消息（单聊、群聊）、发动态、评论、打语音和视频、发起和参加活动、约单；浏览、填资料、点喜欢不受影响。</p></div>
                {kyc.data ? <Switch on={kyc.data.required} onChange={setKyc} /> : <small>…</small>}
              </div>
              <div className="row" data-info="kyc-fee">
                <div><b>认证一次扣多少牵豆</b><p>认证通过才扣，不通过不扣。刷脸找回账号、并号用的也是这个数（余额不够时平台出）。阿里云每刷一次脸收平台 1 元；在 iPhone App 里充的牵豆苹果要抽成，所以默认定成 2。改了最多 30 秒生效。</p></div>
                <b>{kyc.data?.feeBeans !== undefined ? `${kyc.data.feeBeans} 牵豆` : '…'}</b>
                <button className="btn ghost sm" onClick={() => num('认证一次扣多少牵豆', '填 0～100 的数，最多两位小数；0 就是不收。', kyc.data?.feeBeans ?? 2, async (n) => kyc.setData(await put('/kyc/config', { feeBeans: n })), (n) => n >= 0 && n <= 100 && Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, '填 0～100 的数，最多两位小数')}>改</button>
              </div>
            </div>
          </div>
          <div className="card">
            <div className="card-hd">充值牵豆<small>支付宝 · 电脑网站支付、手机网站支付</small></div>
            <div className="card-bd rows">
              <div className="row">
                <div>
                  <b>允许用户充值</b>
                  <p>档位 {pay.data?.amounts.join('、') ?? '…'} 元，1 元 = 1 牵豆（支付宝收的 1% 手续费平台出）。订单 15 分钟不付自动关。充了就不退，没有退款。</p>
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
          <div className="card" data-info="acct-login">
            <div className="card-hd">用 11 位账号登录<small>给应用商店审核的演示账号用</small></div>
            <div className="card-bd rows">
              <div className="row">
                <div>
                  <b>能用账号登录的号</b>
                  <p>每个账号注册时都有一个 11 位账号（「我的 → 账号与安全」里看得到）。登录界面上的「输入账号登录」只对这里列的号有效：<b>没有密码，知道账号就能进</b>，所以只加专门演示、送审用的号。送审时把审核用的号加进来，过审以后拿掉。名单是空的时候，谁也不能用账号登录。最多 {acct.data?.max ?? 20} 个。</p>
                  <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {(acct.data?.users ?? []).map((u) => (
                      <span key={u.id} className="tag blue" data-acct={u.shortId || u.id} style={{ cursor: 'pointer', marginLeft: 0 }} title="点一下拿出名单" onClick={() => removeAcct(u)}>{u.nickname}（{u.shortId || `用户 ${u.id}`}）· 账号 {u.accountNo || '—'}{u.status !== 0 ? ' · 已停用' : ''} ✕</span>
                    ))}
                    {acct.data && acct.data.users.length === 0 && <span className="muted">名单是空的：现在谁也不能用账号登录</span>}
                  </div>
                </div>
                <button className="btn ghost sm" onClick={addAcct}>加一个</button>
              </div>
            </div>
          </div>
          <div className="card" data-info="iap">
            <div className="card-hd">iPhone 内购<small>App Store · 在 iPhone App 里充牵豆</small></div>
            <div className="card-bd rows">
              <div className="row">
                <div>
                  <b>允许在 iPhone App 里充值</b>
                  <p>档位 {iap.data?.products.map((p) => p.yuan).join('、') ?? '…'} 元，1 元 = 1 牵豆，和安卓、网页一样（苹果的抽成平台出）。只有新版 App 里才出现购买，老版本没有变化。充了就不退。和上面支付宝的开关互不影响，改了马上生效。</p>
                  {!!iap.data?.thanksProducts?.length && <p data-info="iap-thanks">iPhone App 里的谢媒（{iap.data.thanksProducts.map((p) => p.yuan).join('、')} 元，共 {iap.data.thanksProducts.length} 档）也走苹果内购，也归这个开关管；另外还要「支付 → 结婚与谢媒」的总开关开着才出现。</p>}
                </div>
                {iap.data ? <Switch on={iap.data.on} onChange={setIap} /> : <small>…</small>}
              </div>
              <div className="row" style={{ alignItems: 'flex-start' }}>
                <div>
                  <b>能用沙盒入账的账号</b>
                  <p>沙盒 = 不花真钱的测试购买（开发时、TestFlight 的测试用户、苹果的审核员买的都是它）。只有这里列的账号在沙盒里买的才到账，别人的一律不入。最多 {iap.data?.maxSandboxUsers ?? 50} 个。</p>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
                    {(iap.data?.sandboxUsers ?? []).map((u) => (
                      <span key={u.id} className="tag blue" data-sandbox={u.shortId || u.id} style={{ cursor: 'pointer' }} title="点一下拿出名单" onClick={() => removeSandbox(u)}>{u.nickname}（{u.shortId || `用户 ${u.id}`}） ✕</span>
                    ))}
                    {iap.data && iap.data.sandboxUsers.length === 0 && <span className="muted">现在一个都没有</span>}
                  </div>
                </div>
                <button className="btn ghost sm" disabled={!iap.data} onClick={addSandbox}>加一个</button>
              </div>
              <div className="row">
                <div>
                  <b>沙盒的购买给所有账号入账</b>
                  <p>平时关着。<b>只在送审那几天打开</b>：苹果的审核员是在沙盒里买的，账号是他自己新注册的、事先加不进名单，买了不到账会被打回。过审以后关掉。</p>
                </div>
                {iap.data ? <Switch on={iap.data.sandboxAll} onChange={setSandboxAll} /> : <small>…</small>}
              </div>
              <div className="row" style={{ alignItems: 'flex-start' }}>
                <div>
                  <b>苹果后台要建的商品</b>
                  <p>App {iap.data?.bundleId ?? '…'}，六个「消耗型」商品，价格选成和档位一样的：</p>
                  <p style={{ fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12, lineHeight: 1.7 }}>{(iap.data?.products ?? []).map((p) => <span key={p.id} style={{ display: 'block' }}>{p.id} → ¥{p.yuan}，到账 {p.beans} 牵豆</span>)}</p>
                </div>
              </div>
              <div className="row" style={{ alignItems: 'flex-start' }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <b>最近交上来的凭证</b>
                  <p>App 每买一笔会把苹果给的凭证交给服务器。「买了没到账」先看这里：没给入账的会写着为什么。</p>
                  {iapLog && (
                    <table style={{ marginTop: 8 }} data-info="iap-log">
                      <tbody>
                        {iapLog.map((l) => (
                          <tr key={l.id}>
                            <td className="num">{fmt(l.createdAt, true)}</td>
                            <td>{l.user ? `${l.user.nickname}（${l.user.shortId ?? '—'}）` : l.userId ? `用户 ${l.userId}` : '—'}</td>
                            <td className="wrap">
                              <span className={'tag ' + (l.result === 'credited' ? 'green' : l.result === 'rejected' || l.result === 'error' ? 'red' : 'gray')}>{IAP_RESULT[l.result] ?? l.result}</span>
                              {l.environment === 'Sandbox' && <> <span className="tag orange">沙盒</span></>}
                              {!l.verified && <> <span className="tag red">签名没验过</span></>}
                              <br /><small>{[l.productId.replace(/^.*\.beans\./, '') && `${l.productId.replace(/^.*\.beans\./, '')} 元档`, l.transactionId && `交易 ${l.transactionId}`, l.note].filter(Boolean).join(' · ') || '—'}</small>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                  {iapLog && iapLog.length === 0 && <p className="muted">还没有人交过。</p>}
                </div>
                <button className="btn ghost sm" onClick={loadIapLog}>{iapLog ? '刷新' : '看'}</button>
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
              <div className="row"><div><b>默认返佣比例</b><p>没有单独设过比例的人都按这个算。改了只管以后的。推荐奖励按它算（谢媒的开关和手续费率在「支付 → 结婚与谢媒」里）。</p></div><b>{trip.data ? trip.data.defaultRate + '%' : '…'}</b>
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
      <Status loading={false} error={kyc.error || acct.error || pay.error || iap.error || match.error || fee.error || trip.error || call.error} empty={false} />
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
