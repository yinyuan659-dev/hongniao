/**
 * 本机不连数据库、不调支付宝，把支付的规矩和流程跑一遍（src/pay/pay.rules.ts、pay.core.ts）：
 * 下单、通知验签和核对、入账只加一次、查单兜底、到点关单、关了以后才付的。
 * **没有退款**（用户 2026-12-09 23:35 定：充了就不退，后台的按钮和后端的退款代码都去掉）——最后一段核对的是「退款这条路确实没了」。
 *
 * 用的是：放在内存里的假数据库、假钱包（规矩和 ai-wallet.service.ts 的 credit 一样：同一个键只算一次）、
 * 假支付宝（查单、关单回什么由测试说了算）。通知的签名是真验的：临时生成一把密钥冒充支付宝来签，
 * 验签走的是真的那段代码（alipay.client.ts 的 notifySignOk + 官方 SDK），而且通知先按表单格式编码、再照 express 的办法解回来。
 *
 * 这里测不到的（要在服务器上测）：真的支付宝签的通知、真的数据库里两个请求同时进来（靠唯一键挡）、真的付款。
 *
 * 用法（PowerShell）：cd houduan; npx ts-node -T scripts/pay-try.ts
 */
import { createSign, generateKeyPairSync } from 'node:crypto';
import type { PayOrder } from '@prisma/client';
import { AlipaySdk } from 'alipay-sdk';
import { AlipayAnswer, AlipayClient, AlipayTrade, notifySignOk } from '../src/pay/alipay.client';
import { CLOSE_GRACE_MS, GIVE_UP_MS, NewOrder, OrderPatch, PayCore, PayStore } from '../src/pay/pay.core';
import * as rules from '../src/pay/pay.rules';
import { bjTime, checkNotify, fenToYuan, guessChannel, isIosApp, isNo, newNo, parseBjTime, yuanToFen } from '../src/pay/pay.rules';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const qs = require('qs');

let failed = 0;
function ok(cond: boolean, label: string) {
  if (!cond) failed++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}`);
}
/** 这件事应该被拒绝，而且拒绝的话里有 want */
async function refused(fn: () => Promise<unknown>, want: RegExp, label: string) {
  try {
    await fn();
    ok(false, `${label}（居然没被拒绝）`);
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    ok(want.test(msg), `${label} →「${msg}」`);
  }
}

const APP = '2021007130641669';
const SELLER = '2088000000000001';
const MICRO = 1_000_000;

// ---------- 冒充支付宝的那把密钥 ----------
const fakeAlipay = generateKeyPairSync('rsa', { modulusLength: 2048 });
const fakeApp = generateKeyPairSync('rsa', { modulusLength: 2048 });
const sdk = new AlipaySdk({
  appId: APP,
  privateKey: (fakeApp.privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer).toString('base64'),
  keyType: 'PKCS8',
  alipayPublicKey: (fakeAlipay.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64'),
});

/** 照支付宝的办法签一条通知：除了 sign、sign_type，其余参数按名字排好、用 & 连起来，SHA256withRSA */
function signed(p: Record<string, string>, key = fakeAlipay.privateKey): Record<string, string> {
  const content = Object.keys(p).sort().map((k) => `${k}=${p[k]}`).join('&');
  return { ...p, sign_type: 'RSA2', sign: createSign('RSA-SHA256').update(content, 'utf8').sign(key, 'base64') };
}
/** 通知在路上的样子：表单编码发出来，服务器照 express 的办法解回去 */
const viaForm = (p: Record<string, string>): Record<string, unknown> => qs.parse(new URLSearchParams(p).toString());

function notifyOf(o: { orderNo: string; amount: number; title: string }, over: Record<string, string> = {}) {
  const yuan = fenToYuan(o.amount);
  return viaForm(signed({
    gmt_create: '2026-12-09 18:30:01', charset: 'utf-8', seller_email: 'pay@example.com', subject: o.title, buyer_id: '2088102100000001',
    invoice_amount: yuan, notify_id: '2026120900222183005000001', fund_bill_list: `[{"amount":"${yuan}","fundChannel":"ALIPAYACCOUNT"}]`,
    notify_type: 'trade_status_sync', trade_status: 'TRADE_SUCCESS', receipt_amount: yuan, app_id: APP, buyer_pay_amount: yuan, seller_id: SELLER,
    gmt_payment: '2026-12-09 18:30:05', notify_time: '2026-12-09 18:30:06', version: '1.0', out_trade_no: o.orderNo, total_amount: yuan,
    trade_no: '2026120922001400001234567890', auth_app_id: APP, buyer_logon_id: '138****0000', point_amount: '0.00', ...over,
  }));
}

// ---------- 假的数据库、钱包、支付宝 ----------
let clock = new Date('2026-12-09T10:00:00Z');
const now = () => new Date(clock.getTime());
const tick = (ms: number) => { clock = new Date(clock.getTime() + ms); };

class FakeStore implements PayStore {
  orders: PayOrder[] = [];
  notifies: { id: bigint; orderNo: string; tradeStatus: string; verified: boolean; result: string; note: string }[] = [];
  private seq = 0n;
  private next() { this.seq += 1n; return this.seq; }
  async createOrder(d: NewOrder) {
    const o: PayOrder = {
      id: this.next(), bizId: 0n, payee: 'platform', payeeUserId: null, confirmMode: 'auto', platformFee: 0, status: 'pending', tradeNo: '', buyerId: '',
      paidAt: null, confirmedBy: '', confirmedAt: null, closeReason: '', closedAt: null, refunded: 0, proof: '', log: null, remindAt: null, createdAt: now(), updatedAt: now(), ...d,
    };
    this.orders.push(o);
    return { ...o };
  }
  // 返回的都是拷贝：和真的数据库一样，拿到手的是那一刻的样子，之后别人改了自己不知道
  async orderByNo(orderNo: string) { const o = this.orders.find((x) => x.orderNo === orderNo); return o ? { ...o } : null; }
  async orderById(id: bigint) { const o = this.orders.find((x) => x.id === id); return o ? { ...o } : null; }
  async reusable(userId: bigint, biz: string, channel: string, amount: number, minExpire: Date) {
    const o = [...this.orders].reverse().find((x) => x.userId === userId && x.biz === biz && x.channel === channel && x.amount === amount && x.status === 'pending' && x.expireAt > minExpire);
    return o ? { ...o } : null;
  }
  async moveOrder(id: bigint, from: string[], data: OrderPatch) {
    const o = this.orders.find((x) => x.id === id);
    if (!o || !from.includes(o.status)) return false;
    Object.assign(o, data);
    return true;
  }
  async dueOrders(before: Date, take: number) { return this.orders.filter((o) => o.status === 'pending' && o.expireAt < before).slice(0, take).map((o) => ({ ...o })); }
  async saveNotify(d: { orderNo: string; tradeStatus: string }) { const id = this.next(); this.notifies.push({ id, orderNo: d.orderNo, tradeStatus: d.tradeStatus, verified: false, result: '', note: '' }); return id; }
  async markNotify(id: bigint, d: { verified: boolean; result: string; note: string }) { Object.assign(this.notifies.find((n) => n.id === id)!, d); }
  last() { return this.orders[this.orders.length - 1]; }
  lastNotify() { return this.notifies[this.notifies.length - 1]; }
}

class FakeWallet {
  bal = new Map<string, number>();
  keys = new Set<string>();
  of(u: bigint) { return (this.bal.get(String(u)) ?? 0) / MICRO; }
  async credit(userId: bigint, micro: number, refKey: string) {
    const k = `${userId}:topup:${refKey}`;
    if (this.keys.has(k)) return { added: false };
    this.keys.add(k);
    this.bal.set(String(userId), (this.bal.get(String(userId)) ?? 0) + micro);
    return { added: true };
  }
}

const NONE: AlipayTrade = { state: 'none', tradeNo: '', totalFen: -1, buyerId: '', paidAt: null, note: 'ACQ.TRADE_NOT_EXIST' };
class FakeAlipay {
  appId = APP;
  sellerId = SELLER;
  trades = new Map<string, AlipayTrade>();
  closeAnswer: AlipayAnswer = { state: 'ok', note: '' };
  calls: string[] = [];
  count(what: string) { return this.calls.filter((c) => c.startsWith(what)).length; }
  payUrl(channel: string, o: { orderNo: string; amountFen: number; expireAt: Date; notifyUrl: string; returnUrl: string }) {
    this.calls.push(`payUrl ${channel} ${o.orderNo}`);
    return `https://fake-alipay/${channel}?no=${o.orderNo}&fen=${o.amountFen}&exp=${encodeURIComponent(bjTime(o.expireAt))}&notify=${o.notifyUrl}&ret=${o.returnUrl}`;
  }
  verifyNotify(p: Record<string, unknown>): p is Record<string, string> { return notifySignOk(sdk, p); }
  async query(no: string) { this.calls.push(`query ${no}`); return this.trades.get(no) ?? NONE; }
  async close(no: string) { this.calls.push(`close ${no}`); return this.closeAnswer; }
  paid(o: { orderNo: string; amount: number }, fen = o.amount): AlipayTrade {
    return { state: 'paid', tradeNo: '2026120922001400009999999999', totalFen: fen, buyerId: '2088102100000001', paidAt: parseBjTime('2026-12-09 18:31:00'), note: 'TRADE_SUCCESS' };
  }
}

function setup(opt: { on?: boolean; ready?: boolean } = {}) {
  const store = new FakeStore();
  const wallet = new FakeWallet();
  const alipay = new FakeAlipay();
  const locks = new Map<string, number>();
  const sw = { on: opt.on !== false, ready: opt.ready !== false };
  const core = new PayCore({
    store, wallet, alipay: () => (sw.ready ? (alipay as any) : null), topupOn: async () => sw.on,
    lock: async (k, sec) => { if ((locks.get(k) ?? 0) > clock.getTime()) return false; locks.set(k, clock.getTime() + sec * 1000); return true; },
    siteBase: 'https://gphnai.com', now,
  });
  return { store, wallet, alipay, core, sw, locks };
}
const META = { ip: '1.2.3.4', ua: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130', client: 'web' };
const U = 1001n;

async function main() {
  // 不让测试里故意触发的警告刷屏
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  require('@nestjs/common').Logger.overrideLogger(false);

  console.log('一、小规矩');
  ok(fenToYuan(100) === '1.00' && fenToYuan(5) === '0.05' && fenToYuan(10050) === '100.50', '分 → 元：100 → 1.00，5 → 0.05，10050 → 100.50');
  ok(yuanToFen('1') === 100 && yuanToFen('1.5') === 150 && yuanToFen('0.01') === 1 && yuanToFen(30) === 3000, '元 → 分："1"、"1.5"、"0.01"、数字 30');
  ok([' 1', '1.001', '-1', '1e2', '', '1.', 'abc', null, undefined, {}, '１'].every((v) => yuanToFen(v) === null), '不像金额的（空格、三位小数、负数、1e2、空、全角…）都不认');
  ok(bjTime(new Date('2026-12-09T10:00:00Z')) === '2026-12-09 18:00:00' && parseBjTime('2026-12-09 18:00:00')?.toISOString() === '2026-12-09T10:00:00.000Z', '北京时间来回换算对');
  ok(parseBjTime('2026-12-09T18:00:00') === null && parseBjTime(undefined) === null, '不是那个样子的时间不认');
  const no = newNo('P', now());
  ok(isNo(no, 'P') && no.length === 25 && no.startsWith('P261209180000') && !isNo(no, 'R') && !isNo('P123', 'P') && newNo('P', now()) !== no, `单号 ${no}：25 位、带北京时间、两次不一样`);
  ok(guessChannel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Mobile/15E148 Safari/604.1') === 'alipay_wap' && guessChannel('Mozilla/5.0 (Linux; Android 14) Chrome/130 Mobile') === 'alipay_wap' && guessChannel(META.ua) === 'alipay_pc', '手机 → 手机网站支付，电脑 → 电脑网站支付');
  ok(isIosApp('Mozilla/5.0 (iPhone) PeiwanApp/iOS') && !isIosApp(META.ua), '带 PeiwanApp/iOS 的认得出来');

  console.log('二、通知的核对（验签通过以后）');
  {
    const order = { orderNo: no, amount: 100, channel: 'alipay_wap', payee: 'platform', confirmMode: 'auto' };
    const cfg = { appId: APP, sellerId: SELLER };
    const p = { out_trade_no: no, app_id: APP, seller_id: SELLER, total_amount: '1.00', trade_status: 'TRADE_SUCCESS', trade_no: 'T1', buyer_id: 'B1', gmt_payment: '2026-12-09 18:30:05' };
    const v = checkNotify(order, p, cfg);
    ok(v.act === 'pay' && v.tradeNo === 'T1' && v.buyerId === 'B1' && v.paidAt?.toISOString() === '2026-12-09T10:30:05.000Z', '都对 → 入账，带出交易号、买家、付款时间');
    const bad = (over: Record<string, string>, o: typeof order | null = order, c = cfg) => { const r = checkNotify(o, { ...p, ...over }, c); return r.act === 'reject' ? r.why : `（${r.act}）`; };
    ok(/没有这笔订单/.test(bad({}, null)), `没有这笔订单 → 不认`);
    ok(/订单号/.test(bad({ out_trade_no: no + 'X' })), '订单号对不上 → 不认');
    ok(/AppID/.test(bad({ app_id: '2021007131689483' })), 'AppID 是别的应用的 → 不认');
    ok(/收款方/.test(bad({ seller_id: '2088999999999999' })), '收款方不是我们 → 不认');
    ok(/没配收款方/.test(bad({}, order, { appId: APP, sellerId: '' })), '服务器没配收款方 → 一律不认');
    ok(/金额/.test(bad({ total_amount: '0.01' })) && /金额/.test(bad({ total_amount: '1.001' })) && /金额/.test(bad({ total_amount: '100' })), '金额对不上（0.01、1.001、100）→ 不认');
    ok(/不是走平台/.test(bad({}, { ...order, payee: 'leader_qr' })) && /不是走平台/.test(bad({}, { ...order, confirmMode: 'manual' })), '订单不是平台收 / 不是自动确认的 → 不认');
    ok(/交易号/.test(bad({ trade_no: '' })), '付款成功却没有交易号 → 不认');
    ok(/不认识/.test(bad({ trade_status: 'WHATEVER' })), '不认识的交易状态 → 不认');
    ok(checkNotify(order, { ...p, trade_status: 'WAIT_BUYER_PAY' }, cfg).act === 'ignore' && checkNotify(order, { ...p, trade_status: 'TRADE_CLOSED' }, cfg).act === 'ignore', '等付款、交易关闭 → 不用处理');
    ok(checkNotify(order, { ...p, trade_status: 'TRADE_FINISHED' }, cfg).act === 'pay', '交易完结（TRADE_FINISHED）→ 也算付了');
  }

  console.log('三之前、只许付一个指定金额的凭条（刷脸找回时牵豆不够，见 pay-ticket.ts）');
  {
    // A harness of its own: the orders made here must not show up in the counts below
    const t = setup({ on: true });
    await refused(() => t.core.createTopup(U, 5, 'alipay_wap', META, [2]), /金额不对/, '凭条上写的是 2 元，付 5 元（平常的档位）→ 不认');
    await refused(() => t.core.createTopup(U, 1, 'alipay_wap', META, [2]), /金额不对/, '付 1 元 → 不认');
    await refused(() => t.core.createTopup(U, 2.5, 'alipay_wap', META, [2.5]), /金额不对/, '不是整数的金额，写在凭条上也不认');
    await refused(() => t.core.createTopup(U, 0, 'alipay_wap', META, [0]), /金额不对/, '0 元，写在凭条上也不认');
    const two = await t.core.createTopup(U, 2, 'alipay_wap', META, [2]);
    const o2 = t.store.last();
    ok(two.amount === '2.00' && o2.amount === 200 && o2.creditMicro === 2_000_000n && o2.biz === 'topup' && t.store.orders.length === 1, '付正好 2 元 → 建一张 2 元的充值单，到账 2 牵豆');
  }

  console.log('三、下单');
  {
    const t = setup({ on: false });
    await refused(() => t.core.createTopup(U, 1, 'alipay_wap', META), /没有开放/, '充值开关关着');
    t.sw.on = true; t.sw.ready = false;
    await refused(() => t.core.createTopup(U, 1, 'alipay_wap', META), /没有开放/, '开关开着但服务器没配好支付宝');
    t.sw.ready = true;
    await refused(() => t.core.createTopup(U, 2, 'alipay_wap', META), /金额不对/, '不在档位里的金额（2）');
    await refused(() => t.core.createTopup(U, 0.01, 'alipay_wap', META), /金额不对/, '0.01');
    await refused(() => t.core.createTopup(U, NaN, 'alipay_wap', META), /金额不对/, '不是数');
    await refused(() => t.core.createTopup(U, 1, 'wechat', META), /付款方式不对/, '不认识的通道');
    await refused(() => t.core.createTopup(U, 1, 'alipay_wap', { ...META, client: 'ios_app' }), /不能充值/, 'iPhone App 里的网页（自己报的）');
    await refused(() => t.core.createTopup(U, 1, 'alipay_wap', { ...META, ua: 'Mozilla/5.0 (iPhone) PeiwanApp/iOS' }), /不能充值/, 'iPhone App 里的网页（UA 带标记的）');
    ok(t.store.orders.length === 0 && t.alipay.calls.length === 0, '上面这些都没有建订单、没有碰支付宝');

    const a = await t.core.createTopup(U, 1, 'alipay_wap', META);
    const o = t.store.last();
    ok(isNo(a.orderNo, 'P') && a.amount === '1.00' && o.status === 'pending' && o.amount === 100 && o.creditMicro === 1_000_000n && o.biz === 'topup' && o.payee === 'platform' && o.confirmMode === 'auto' && o.platformFee === 0, '充 1 元：订单待付款、100 分、到账 1 牵豆、平台收、自动确认、服务费 0');
    ok(a.expireAt.getTime() - clock.getTime() === 15 * 60_000, '15 分钟后到期');
    ok(a.url.includes('notify=https://gphnai.com/api/pay/alipay/notify') && a.url.includes('ret=https://gphnai.com/pay-return.html') && a.url.includes(`fen=100`) && a.url.includes(encodeURIComponent(bjTime(a.expireAt))), '付款地址里：通知地址、跳回地址、金额、到期时间（和订单同一个）');
    tick(60_000);
    const b = await t.core.createTopup(U, 1, 'alipay_wap', META);
    ok(b.orderNo === a.orderNo && t.store.orders.length === 1, '一分钟后同金额再点一次：还是同一张单');
    const c = await t.core.createTopup(U, 5, 'alipay_wap', META);
    const d = await t.core.createTopup(U, 1, 'alipay_pc', META);
    const e = await t.core.createTopup(1002n, 1, 'alipay_wap', META);
    ok(new Set([a.orderNo, c.orderNo, d.orderNo, e.orderNo]).size === 4, '换金额、换通道、换人：各开一张新单');
    tick(12 * 60_000);
    const f = await t.core.createTopup(U, 1, 'alipay_wap', META);
    ok(f.orderNo !== a.orderNo, '原来那张只剩不到 3 分钟：开新单');
  }

  console.log('四、通知入账');
  {
    const t = setup();
    const a = await t.core.createTopup(U, 1, 'alipay_wap', META);
    const o = t.store.last();
    ok((await t.core.handleNotify({ ...notifyOf(o), sign: 'AAAA' }, '110.75.1.1')) === 'fail' && t.store.lastNotify().result === 'rejected' && !t.store.lastNotify().verified && t.wallet.of(U) === 0, '签名是瞎编的 → fail，留底「验签不过」，没加牵豆');
    const evil = generateKeyPairSync('rsa', { modulusLength: 2048 });
    ok((await t.core.handleNotify(viaForm(signed({ out_trade_no: o.orderNo, app_id: APP, seller_id: SELLER, total_amount: '1.00', trade_status: 'TRADE_SUCCESS', trade_no: 'X' }, evil.privateKey)), '6.6.6.6')) === 'fail' && t.wallet.of(U) === 0, '别人的密钥签的（内容全对）→ fail，没加牵豆');
    const good = notifyOf(o);
    ok((await t.core.handleNotify({ ...good, total_amount: '0.01' }, '110.75.1.1')) === 'fail' && t.wallet.of(U) === 0, '真签名但中途改了金额 → 验签不过');
    ok((await t.core.handleNotify({ ...good, total_amount: ['1.00', '1.00'] }, '110.75.1.1')) === 'fail', '同名参数出现两次 → 不认');
    ok((await t.core.handleNotify(notifyOf(o, { total_amount: '0.01', receipt_amount: '0.01' }), '110.75.1.1')) === 'fail' && /金额/.test(t.store.lastNotify().note) && t.store.lastNotify().verified, '支付宝签的、但金额和订单不一样 → fail，留底「金额对不上」');
    ok((await t.core.handleNotify(notifyOf(o, { app_id: '2021007131689483' }), '110.75.1.1')) === 'fail' && /AppID/.test(t.store.lastNotify().note), '支付宝签的、但是别的应用的 → fail');
    ok((await t.core.handleNotify(notifyOf(o, { seller_id: '2088999999999999' }), '110.75.1.1')) === 'fail' && /收款方/.test(t.store.lastNotify().note), '支付宝签的、但收款方不是我们 → fail');
    ok((await t.core.handleNotify(notifyOf({ ...o, orderNo: newNo('P', now()) }), '110.75.1.1')) === 'fail' && /没有这笔订单/.test(t.store.lastNotify().note), '我们没有的订单号 → fail');
    ok((await t.core.handleNotify(notifyOf(o, { trade_status: 'WAIT_BUYER_PAY' }), '110.75.1.1')) === 'success' && t.store.lastNotify().result === 'ignored' && t.wallet.of(U) === 0, '「等待付款」的通知 → success，不用处理，没加牵豆');
    ok(t.store.last().status === 'pending' && t.wallet.of(U) === 0, '到这里订单还是待付款、牵豆是 0');

    ok((await t.core.handleNotify(good, '110.75.1.1')) === 'success' && t.store.lastNotify().result === 'credited' && t.store.lastNotify().verified, '真通知（标题是中文、带 JSON 的那一栏都原样过了表单编码）→ success，入账');
    const p = t.store.last();
    ok(p.status === 'paid' && p.tradeNo === '2026120922001400001234567890' && p.buyerId === '2088102100000001' && p.confirmedBy === 'notify' && p.paidAt?.toISOString() === '2026-12-09T10:30:05.000Z', '订单：已付款、记了交易号、买家、付款时间、是通知确认的');
    ok(t.wallet.of(U) === 1, '牵豆 +1');
    ok((await t.core.handleNotify(good, '110.75.1.1')) === 'success' && t.store.lastNotify().result === 'dup' && t.wallet.of(U) === 1, '同一条通知再来一次 → success，早就入过了，牵豆还是 1');
    const [x, y] = await Promise.all([t.core.handleNotify(good, '110.75.1.1'), t.core.handleNotify(good, '110.75.1.2')]);
    ok(x === 'success' && y === 'success' && t.wallet.of(U) === 1, '两条同时到 → 牵豆还是 1');
    ok((await t.core.result(a.orderNo)).status === 'paid' && (await t.core.result(a.orderNo)).beans === '1' && t.alipay.count('query') === 0, '页面来问状态：已付款、到账 1 牵豆（已经付了的不会再去问支付宝）');
    ok(t.store.notifies.length === 13, `每一条通知都留了底（${t.store.notifies.length} 条）`);
    await refused(() => t.core.result('P123'), /没有这笔订单/, '问一个不像订单号的');
    await refused(() => t.core.result(newNo('P', now())), /没有这笔订单/, '问一个不存在的订单号');
    {
      // 领队收款码的旅行款（第 2 步）和充值在同一张表里、单号是同一种样子：这个不用登录的接口不能查到它
      const q = { ...t.store.last(), id: 9_999n, orderNo: newNo('P', now()), biz: 'trip_deposit', payee: 'leader_qr', confirmMode: 'manual', channel: 'qr_wx', status: 'claimed' };
      t.store.orders.push(q);
      const before = t.alipay.calls.length;
      await refused(() => t.core.result(q.orderNo), /没有这笔订单/, '问一张旅行款的单（领队收款码）→ 当作没有');
      ok(t.alipay.calls.length === before, '也没有为它去问支付宝');
      t.store.orders.pop();
    }

    t.sw.ready = false;
    const o2 = await t.store.createOrder({ orderNo: newNo('P', now()), userId: U, biz: 'topup', channel: 'alipay_wap', amount: 100, creditMicro: 1_000_000n, expireAt: new Date(clock.getTime() + 900_000), title: 't', ip: '', client: 'web', ua: '' });
    ok((await t.core.handleNotify(notifyOf(o2), '110.75.1.1')) === 'fail' && t.store.lastNotify().result === 'error' && t.wallet.of(U) === 1, '服务器上支付宝没配好时来了通知 → fail（让支付宝过会儿再发），留底');
  }

  console.log('五、通知没到：查单兜底');
  {
    const t = setup();
    const a = await t.core.createTopup(U, 5, 'alipay_pc', META);
    const o = t.store.last();
    ok((await t.core.result(a.orderNo)).status === 'pending' && t.alipay.count('query') === 1, '刚下单就来问：还是待付款（问了支付宝一次：没有这笔）');
    ok((await t.core.result(a.orderNo)).status === 'pending' && t.alipay.count('query') === 1, '马上又问：5 秒内不重复去问支付宝');
    t.alipay.trades.set(o.orderNo, t.alipay.paid(o, 100));
    tick(6000);
    ok((await t.core.result(a.orderNo)).status === 'pending' && t.wallet.of(U) === 0, '支付宝说付了、但金额是 1 元不是 5 元 → 不入账');
    t.alipay.trades.set(o.orderNo, t.alipay.paid(o));
    tick(6000);
    const r = await t.core.result(a.orderNo);
    ok(r.status === 'paid' && r.beans === '5' && t.wallet.of(U) === 5 && t.store.last().confirmedBy === 'query', '6 秒后再问，支付宝说付了 5 元 → 入账 5 牵豆，记的是「查单确认的」');
    ok((await t.core.handleNotify(notifyOf(o), '110.75.1.1')) === 'success' && t.store.lastNotify().result === 'dup' && t.wallet.of(U) === 5, '迟到的通知这时才来 → success，不重复加');
  }

  console.log('六、到点关单');
  {
    const t = setup();
    await t.core.createTopup(U, 1, 'alipay_wap', META);        // A：用户没打开过收银台
    const A = t.store.last();
    await t.core.createTopup(U, 5, 'alipay_wap', META);        // B：打开了收银台没付
    const B = t.store.last();
    t.alipay.trades.set(B.orderNo, { ...NONE, state: 'wait', note: 'WAIT_BUYER_PAY' });
    await t.core.createTopup(U, 10, 'alipay_wap', META);       // C：卡着点付了，通知没到
    const C = t.store.last();
    await t.core.createTopup(U, 30, 'alipay_wap', META);       // D：支付宝一直问不出来
    const D = t.store.last();
    t.alipay.trades.set(D.orderNo, { ...NONE, state: 'unknown', note: '网络不通' });
    await t.core.createTopup(U, 50, 'alipay_wap', META);       // E：等付款，但支付宝那边关不掉
    const E = t.store.last();
    t.alipay.trades.set(E.orderNo, { ...NONE, state: 'wait', note: 'WAIT_BUYER_PAY' });

    tick(14 * 60_000);
    ok((await t.core.sweep()).orders === 0 && t.alipay.count('query') === 0, '第 14 分钟：一张都不动，也不去问支付宝');
    tick(90_000);
    ok((await t.core.sweep()).orders === 0, '到期后 30 秒：还在等（留 1 分钟给卡着点付的那一笔的通知）');
    tick(40_000);
    t.alipay.trades.set(C.orderNo, t.alipay.paid(C));
    t.alipay.closeAnswer = { state: 'ok', note: '' };
    const st = (o: PayOrder) => t.store.orders.find((x) => x.id === o.id)!;
    // E 先让它关不掉
    const realClose = t.alipay.close.bind(t.alipay);
    t.alipay.close = async (n: string) => (n === E.orderNo ? (t.alipay.calls.push(`close ${n}`), { state: 'fail' as const, note: 'ACQ.TRADE_STATUS_ERROR' }) : realClose(n));
    const s = await t.core.sweep();
    ok(s.orders === 5, '到期后 70 秒：五张都轮到了');
    ok(st(A).status === 'closed' && st(A).closeReason === 'timeout', 'A 支付宝那边没有这笔 → 关闭（到点没付）');
    ok(st(B).status === 'closed' && t.alipay.calls.includes(`close ${B.orderNo}`), 'B 等付款 → 先让支付宝关单，再关闭');
    ok(st(C).status === 'paid' && t.wallet.of(U) === 10 && st(C).confirmedBy === 'query', 'C 支付宝说付了 → 入账 10 牵豆，不关');
    ok(st(D).status === 'pending', 'D 没问出来 → 先不动');
    ok(st(E).status === 'pending', 'E 支付宝那边关不掉（可能刚好付了）→ 先不动，下一轮再问');
    tick(60_000);
    t.alipay.trades.set(E.orderNo, t.alipay.paid(E));
    await t.core.sweep();
    ok(st(E).status === 'paid' && t.wallet.of(U) === 60, 'E 下一轮：支付宝说付了 → 入账 50 牵豆');
    ok(st(D).status === 'pending', 'D 还是没问出来 → 还不动');
    tick(GIVE_UP_MS);
    await t.core.sweep();
    ok(st(D).status === 'closed', 'D 到期 30 分钟还问不出来 → 本地先关掉');

    // 关了以后才收到付款成功
    ok((await t.core.handleNotify(notifyOf(A), '110.75.1.1')) === 'success' && st(A).status === 'paid' && st(A).closeReason === '' && st(A).closedAt === null && t.wallet.of(U) === 61, 'A 已经关了，这时收到付款成功的通知 → 照样入账 1 牵豆，订单改回已付款');
    t.alipay.trades.set(D.orderNo, t.alipay.paid(D));
    const forced = await t.core.sync((await t.store.orderById(D.id))!, { force: true });
    ok(forced.order.status === 'paid' && t.wallet.of(U) === 91 && /已入账/.test(forced.note), 'D 已经关了，后台点「向支付宝查单」，支付宝说付了 → 入账 30 牵豆');
    const again = await t.core.sync((await t.store.orderById(B.id))!, { force: true });
    ok(again.order.status === 'closed' && t.wallet.of(U) === 91, 'B 已经关了，后台查单，支付宝说没付 → 不变');
  }

  console.log('七、没有退款（充了就不退）');
  {
    const t = setup();
    // 退款这条路确实没了：流程里没有、支付宝那一层没有、规矩里也没有
    const core = t.core as unknown as Record<string, unknown>;
    ok(['refund', 'refundQuery', 'settleRefund'].every((k) => core[k] === undefined), '支付的流程里没有「退款」「查退款结果」这两个动作了');
    const client = AlipayClient.prototype as unknown as Record<string, unknown>;
    ok(client.refund === undefined && client.refundQuery === undefined && typeof client.query === 'function' && typeof client.close === 'function', '连支付宝的那一层也不会调退款接口了（查单、关单还在）');
    const r = rules as unknown as Record<string, unknown>;
    ok(['refundable', 'statusAfterRefund', 'refundBackKey'].every((k) => r[k] === undefined), '规矩里没有「还能退多少」这些了');
    ok(Object.keys(await t.core.sweep()).join() === 'orders', '每分钟那一轮只管到期的订单，不再管退款');

    // 历史上退过的那一笔（退款功能去掉以前，12-09 试着退过 1 元，订单现在是「部分退款」）：之后支付宝再发通知来，不能把牵豆又加一遍
    await t.core.createTopup(U, 5, 'alipay_wap', META);
    const o = t.store.last();
    const st = () => t.store.orders.find((x) => x.id === o.id)!;
    await t.core.handleNotify(notifyOf(o), '110.75.1.1');
    ok(st().status === 'paid' && t.wallet.of(U) === 5, '付了 5 元，有 5 牵豆');
    Object.assign(st(), { status: 'part_refund', refunded: 100 }); // 把它摆成历史上那一笔的样子
    ok((await t.core.handleNotify(notifyOf(o, { refund_fee: '1.00', gmt_refund: '2026-12-09 19:34:00.000' }), '110.75.1.1')) === 'success' && t.store.lastNotify().result === 'dup' && t.wallet.of(U) === 5 && st().status === 'part_refund' && st().refunded === 100,
      '历史上「部分退款」的单又收到一条「付款成功」（带退款金额的那种）→ success，牵豆不会又加一遍，订单不变');
    ok((await t.core.result(o.orderNo)).status === 'part_refund' && (await t.core.result(o.orderNo)).refunded === '1.00' && t.alipay.count('query') === 0, '页面来问这一笔：还是「部分退款、已退 1.00」，不会去问支付宝');
    const synced = await t.core.sync((await t.store.orderById(o.id))!, { force: true });
    ok(/不用查/.test(synced.note) && st().status === 'part_refund', '后台对它点「向支付宝查单」：这笔订单不用查，不变');
    Object.assign(st(), { status: 'refunded', refunded: 500 });
    ok((await t.core.handleNotify(notifyOf(o, { trade_status: 'TRADE_CLOSED' }), '110.75.1.1')) === 'success' && t.store.lastNotify().result === 'ignored' && st().status === 'refunded' && t.wallet.of(U) === 5, '历史上「已退款」的单收到「交易关闭」的通知 → success，不用处理');
  }

  console.log(failed ? `\n有 ${failed} 项不对` : '\n全部通过');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
