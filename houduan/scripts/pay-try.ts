/**
 * 本机不连数据库、不调支付宝，把支付的规矩和流程跑一遍（src/pay/pay.rules.ts、pay.core.ts）：
 * 下单、通知验签和核对、入账只加一次、查单兜底、到点关单、关了以后才付的、退款（牵豆不够扣、退成、没退成、结果不明）。
 *
 * 用的是：放在内存里的假数据库、假钱包（规矩和 ai-wallet.service.ts 的 credit / charge 一样：同一个键只算一次、不够扣报 no_balance）、
 * 假支付宝（查单、关单、退款回什么由测试说了算）。通知的签名是真验的：临时生成一把密钥冒充支付宝来签，
 * 验签走的是真的那段代码（alipay.client.ts 的 notifySignOk + 官方 SDK），而且通知先按表单格式编码、再照 express 的办法解回来。
 *
 * 这里测不到的（要在服务器上测）：真的支付宝签的通知、真的数据库里两个请求同时进来（靠唯一键挡）、真的付款和退款。
 *
 * 用法（PowerShell）：cd houduan; npx ts-node -T scripts/pay-try.ts
 */
import { createSign, generateKeyPairSync } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import type { PayOrder, PayRefund } from '@prisma/client';
import { AlipaySdk } from 'alipay-sdk';
import { AlipayAnswer, AlipayTrade, notifySignOk } from '../src/pay/alipay.client';
import { CLOSE_GRACE_MS, GIVE_UP_MS, NewOrder, NewRefund, OrderPatch, PayCore, PayStore, REFUND_SETTLE_MS } from '../src/pay/pay.core';
import { bjTime, checkNotify, fenToYuan, guessChannel, isIosApp, isNo, newNo, parseBjTime, refundable, statusAfterRefund, yuanToFen } from '../src/pay/pay.rules';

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
  refunds: PayRefund[] = [];
  notifies: { id: bigint; orderNo: string; tradeStatus: string; verified: boolean; result: string; note: string }[] = [];
  private seq = 0n;
  private next() { this.seq += 1n; return this.seq; }
  async createOrder(d: NewOrder) {
    const o: PayOrder = {
      id: this.next(), bizId: 0n, payee: 'platform', payeeUserId: null, confirmMode: 'auto', platformFee: 0, status: 'pending', tradeNo: '', buyerId: '',
      paidAt: null, confirmedBy: '', confirmedAt: null, closeReason: '', closedAt: null, refunded: 0, createdAt: now(), updatedAt: now(), ...d,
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
  async createRefund(d: NewRefund) {
    const r: PayRefund = { id: this.next(), status: 'processing', note: '', doneAt: null, createdAt: now(), updatedAt: now(), ...d };
    this.refunds.push(r);
    return { ...r };
  }
  async refundById(id: bigint) { const r = this.refunds.find((x) => x.id === id); return r ? { ...r } : null; }
  async processingRefund(orderId: bigint) { const r = this.refunds.find((x) => x.orderId === orderId && x.status === 'processing'); return r ? { ...r } : null; }
  async staleRefunds(before: Date, take: number) { return this.refunds.filter((r) => r.status === 'processing' && r.createdAt < before).slice(0, take).map((r) => ({ ...r })); }
  async refundSucceeded(refundId: bigint, at: Date) {
    const r = this.refunds.find((x) => x.id === refundId);
    if (!r || r.status !== 'processing') return false;
    Object.assign(r, { status: 'success', note: '', doneAt: at });
    const o = this.orders.find((x) => x.id === r.orderId)!;
    o.refunded += r.amount;
    o.status = statusAfterRefund(o.amount, o.refunded);
    return true;
  }
  async refundFailed(refundId: bigint, note: string, at: Date) {
    const r = this.refunds.find((x) => x.id === refundId);
    if (!r || r.status !== 'processing') return false;
    Object.assign(r, { status: 'failed', note, doneAt: at });
    return true;
  }
  async noteRefund(refundId: bigint, note: string) { const r = this.refunds.find((x) => x.id === refundId); if (r && r.status === 'processing') r.note = note; }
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
  async charge(userId: bigint, micro: number, type: string, refKey: string) {
    const k = `${userId}:${type}:${refKey}`;
    if (this.keys.has(k)) return { charged: false };
    const b = this.bal.get(String(userId)) ?? 0;
    if (b < micro) throw new BadRequestException({ message: '牵豆不足', reason: 'no_balance' });
    this.keys.add(k);
    this.bal.set(String(userId), b - micro);
    return { charged: true };
  }
  /** 花掉一些（模拟用户拿牵豆去用了） */
  spend(u: bigint, beans: number) { this.bal.set(String(u), (this.bal.get(String(u)) ?? 0) - beans * MICRO); }
}

const NONE: AlipayTrade = { state: 'none', tradeNo: '', totalFen: -1, buyerId: '', paidAt: null, note: 'ACQ.TRADE_NOT_EXIST' };
class FakeAlipay {
  appId = APP;
  sellerId = SELLER;
  trades = new Map<string, AlipayTrade>();
  closeAnswer: AlipayAnswer = { state: 'ok', note: '' };
  refundAnswer: AlipayAnswer = { state: 'ok', note: '' };
  refundQueryAnswer: AlipayAnswer = { state: 'ok', note: '' };
  calls: string[] = [];
  count(what: string) { return this.calls.filter((c) => c.startsWith(what)).length; }
  payUrl(channel: string, o: { orderNo: string; amountFen: number; expireAt: Date; notifyUrl: string; returnUrl: string }) {
    this.calls.push(`payUrl ${channel} ${o.orderNo}`);
    return `https://fake-alipay/${channel}?no=${o.orderNo}&fen=${o.amountFen}&exp=${encodeURIComponent(bjTime(o.expireAt))}&notify=${o.notifyUrl}&ret=${o.returnUrl}`;
  }
  verifyNotify(p: Record<string, unknown>): p is Record<string, string> { return notifySignOk(sdk, p); }
  async query(no: string) { this.calls.push(`query ${no}`); return this.trades.get(no) ?? NONE; }
  async close(no: string) { this.calls.push(`close ${no}`); return this.closeAnswer; }
  async refund(no: string, rno: string, fen: number) { this.calls.push(`refund ${no} ${rno} ${fen}`); return this.refundAnswer; }
  async refundQuery(no: string, rno: string, fen: number) { this.calls.push(`refundQuery ${no} ${rno} ${fen}`); return this.refundQueryAnswer; }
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
    unlock: async (k) => { locks.delete(k); },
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
  ok(refundable({ status: 'paid', amount: 1000, refunded: 0, payee: 'platform' }) === 1000 && refundable({ status: 'part_refund', amount: 1000, refunded: 400, payee: 'platform' }) === 600
    && refundable({ status: 'pending', amount: 1000, refunded: 0, payee: 'platform' }) === 0 && refundable({ status: 'refunded', amount: 1000, refunded: 1000, payee: 'platform' }) === 0
    && refundable({ status: 'paid', amount: 1000, refunded: 0, payee: 'leader_qr' }) === 0, '还能退多少：付了的能退、退过的减掉、没付 / 退完 / 不是平台收的不能退');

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

  console.log('七、退款');
  {
    const t = setup();
    await t.core.createTopup(U, 10, 'alipay_pc', META);
    const o = t.store.last();
    const st = () => t.store.orders.find((x) => x.id === o.id)!;
    await refused(() => t.core.refund(o.id, '1', '用户要求退款', 1), /不能退款/, '还没付款的订单');
    await t.core.handleNotify(notifyOf(o), '110.75.1.1');
    ok(st().status === 'paid' && t.wallet.of(U) === 10, '付了 10 元，有 10 牵豆');
    await refused(() => t.core.refund(o.id, '0', '用户要求退款', 1), /金额不对/, '退 0 元');
    await refused(() => t.core.refund(o.id, '1.001', '用户要求退款', 1), /金额不对/, '退 1.001 元');
    await refused(() => t.core.refund(o.id, '1', ' ', 1), /原因/, '不写原因');
    await refused(() => t.core.refund(o.id, '10.01', '用户要求退款', 1), /最多还能退 10\.00/, '退得比付的多');
    await refused(() => t.core.refund(999n, '1', '用户要求退款', 1), /没有这笔订单/, '不存在的订单');
    ok(t.alipay.count('refund') === 0 && t.wallet.of(U) === 10 && t.store.refunds.length === 0, '上面这些都没碰支付宝、没扣牵豆、没建退款单');

    t.wallet.spend(U, 4);
    await refused(() => t.core.refund(o.id, '8', '用户要求退款', 1), /不够扣/, '花掉了 4 牵豆还剩 6，要退 8 元');
    ok(t.alipay.count('refund') === 0 && t.wallet.of(U) === 6 && t.store.refunds[0].status === 'failed' && /不够扣/.test(t.store.refunds[0].note) && st().status === 'paid', '没让支付宝退钱、牵豆没动、退款单记成「没退成：牵豆不够扣」、订单不变');

    const r1 = await t.core.refund(o.id, '5', '用户要求退款', 7);
    ok(r1.status === 'success' && r1.adminId === 7 && r1.amount === 500 && r1.debitMicro === 5_000_000n && isNo(r1.refundNo, 'R'), '退 5 元：退成了，记了是哪个管理员');
    ok(t.wallet.of(U) === 1 && st().status === 'part_refund' && st().refunded === 500, '牵豆 6 → 1，订单「部分退款」、已退 5 元');
    ok(t.alipay.calls.includes(`refund ${o.orderNo} ${r1.refundNo} 500`), '支付宝收到的是：这笔订单、这个退款单号、500 分');
    await refused(() => t.core.refund(o.id, '5.01', '再退', 1), /最多还能退 5\.00/, '再退 5.01 元');

    t.wallet.bal.set(String(U), 5 * MICRO);
    t.alipay.refundAnswer = { state: 'fail', note: '40004 ACQ.SELLER_BALANCE_NOT_ENOUGH 卖家余额不足' };
    const r2 = await t.core.refund(o.id, '2', '用户要求退款', 1);
    ok(r2.status === 'failed' && /SELLER_BALANCE/.test(r2.note) && t.wallet.of(U) === 5 && st().refunded === 500, '支付宝明确拒绝（商户余额不足）：退款单「没退成」，扣掉的 2 牵豆加回去了，订单不变');

    t.alipay.refundAnswer = { state: 'unknown', note: '网络不通' };
    const r3 = await t.core.refund(o.id, '2', '用户要求退款', 1);
    ok(r3.status === 'processing' && t.wallet.of(U) === 3 && st().refunded === 500, '支付宝没回话：退款单「处理中」，2 牵豆先扣着，订单先不变');
    await refused(() => t.core.refund(o.id, '1', '再退一笔', 1), /还没出结果/, '上一笔还在处理中就想再退');
    t.alipay.refundQueryAnswer = { state: 'fail', note: '支付宝那边没有这笔退款' };
    ok((await t.core.refundQuery(r3.id)).status === 'processing' && t.wallet.of(U) === 3, '马上查结果，支付宝说没有这笔 → 先不当真（刚提交），还是处理中');
    tick(60_000);
    ok((await t.core.sweep()).refunds === 0, '一分钟后的那一轮：还不到两分钟，不去问');
    tick(REFUND_SETTLE_MS);
    t.alipay.refundQueryAnswer = { state: 'unknown', note: '20000 系统繁忙' };
    ok((await t.core.sweep()).refunds === 1 && (await t.store.refundById(r3.id))!.status === 'processing' && /系统繁忙/.test((await t.store.refundById(r3.id))!.note), '三分钟后的那一轮自动去问，没问出来 → 还是处理中，记下支付宝回的话');
    t.alipay.refundQueryAnswer = { state: 'ok', note: '' };
    const q = await t.core.refundQuery(r3.id);
    ok(q.status === 'success' && t.wallet.of(U) === 3 && st().refunded === 700 && st().status === 'part_refund', '后台点「查结果」，支付宝说退成了 → 退款单「退成了」，订单已退 7 元，牵豆不再动');
    ok((await t.core.refundQuery(r3.id)).status === 'success' && st().refunded === 700, '再点一次「查结果」：不会重复记');

    t.alipay.refundAnswer = { state: 'unknown', note: '网络不通' };
    const r4 = await t.core.refund(o.id, '1', '用户要求退款', 1);
    tick(REFUND_SETTLE_MS + 1000);
    t.alipay.refundQueryAnswer = { state: 'fail', note: '支付宝那边没有这笔退款' };
    const q4 = await t.core.refundQuery(r4.id);
    ok(q4.status === 'failed' && t.wallet.of(U) === 3 && st().refunded === 700, '另一笔没回话的，两分钟后查，支付宝说没有这笔 → 「没退成」，牵豆加回去');
    await t.core.refundQuery(r4.id);
    ok(t.wallet.of(U) === 3, '再查一次：牵豆不会多加');

    t.alipay.refundAnswer = { state: 'ok', note: '' };
    const r5 = await t.core.refund(o.id, '3', '全部退完', 1);
    ok(r5.status === 'success' && st().status === 'refunded' && st().refunded === 1000 && t.wallet.of(U) === 0, '把剩下的 3 元退完：订单「已退款」，牵豆 0');
    await refused(() => t.core.refund(o.id, '0.01', '再退', 1), /不能退款/, '退完了还想退');
    ok((await t.core.handleNotify(notifyOf(o, { refund_fee: '10.00', gmt_refund: '2026-12-09 19:00:00.000' }), '110.75.1.1')) === 'success' && t.store.lastNotify().result === 'dup' && t.wallet.of(U) === 0 && st().status === 'refunded',
      '退款以后支付宝又发来一条「付款成功」（带退款金额的那种）→ success，不会把牵豆又加回来');
    ok((await t.core.handleNotify(notifyOf(o, { trade_status: 'TRADE_CLOSED' }), '110.75.1.1')) === 'success' && t.store.lastNotify().result === 'ignored' && st().status === 'refunded', '全额退款后的「交易关闭」通知 → success，不用处理');

    // 同一笔订单同时点两次退款
    await t.core.createTopup(1003n, 5, 'alipay_pc', META);
    const o2 = t.store.last();
    await t.core.handleNotify(notifyOf(o2), '110.75.1.1');
    const both = await Promise.allSettled([t.core.refund(o2.id, '5', '同时点了两次', 1), t.core.refund(o2.id, '5', '同时点了两次', 1)]);
    ok(both.filter((b) => b.status === 'fulfilled').length === 1 && t.wallet.of(1003n) === 0 && t.store.orders.find((x) => x.id === o2.id)!.refunded === 500, '同时点两次退 5 元：只成一次，只扣一次');

    t.sw.ready = false;
    await refused(() => t.core.refund(o2.id, '1', '用户要求退款', 1), /没配好支付宝/, '服务器上支付宝没配好时退款');
  }

  console.log(failed ? `\n有 ${failed} 项不对` : '\n全部通过');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
