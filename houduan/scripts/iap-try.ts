/**
 * 本机不联网、不连数据库，核对 iPhone 内购的规矩（src/pay/iap.rules.ts）和交凭证入账的整段流程（src/pay/iap.core.ts）：
 * 商品和到账多少、每个账号的编号、苹果签名的凭证怎么验、验过的交易能不能入账；
 * 开关、同一笔只入一次（重复交、同时交、中途断了再交）、别人的凭证、沙盒名单、被退过款的。（没有退款：充了就不退，不接苹果的退款通知。）
 * 并号以前买的、并号以后才交上来的（2026-12-12）：入到并进去的那个账号上，只入一次。
 * iPhone 里的谢媒（内购的另外五个商品）和苹果的退款通知（2026-12-14）：第七段。
 * 凭证是 deploy/iap_fixture.py 用一条假的证书链签的（先跑它：python deploy/iap_fixture.py）。
 * 真的苹果凭证只有 App 里真买一次才拿得到——那要等 Mac 那边把购买做出来，在沙盒里测。
 * 这里测不到的（要在服务器上测）：真的数据库里两个请求同时进来（靠 pay_order.order_no 和 ai_ledger 的唯一键挡）。
 *
 * 用法（PowerShell）：cd houduan; npx ts-node scripts/iap-try.ts
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import type { PayOrder } from '@prisma/client';
import { IapCore, IapNewOrder, IapSettings, IapStore } from '../src/pay/iap.core';
import { IapService, PrismaIapStore } from '../src/pay/iap.service';
import {
  APPLE_ROOT_G3_SHA256, checkIapTransaction, IAP_BUNDLE_ID, IAP_CHANNEL, IAP_PRODUCTS, IAP_THANKS_PRODUCTS, iapAccountToken, iapCreditKey, iapEnvOfOrderNo, iapOrderNo, iapProduct,
  microToBeans, verifyAppleJws,
} from '../src/pay/iap.rules';
import { isNo } from '../src/pay/pay.rules';

let failed = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  if (!cond) failed++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}${!cond && detail !== undefined ? `  ← ${JSON.stringify(detail)}` : ''}`);
}
const F = JSON.parse(readFileSync(join(__dirname, 'iap-fixture.json'), 'utf8')) as { root: string; otherRoot: string; token: string; userId: string; secret: string; cases: Record<string, string>; notices: Record<string, string> };
const C = F.cases;
/** 用假链的根来验 */
const v = (name: string, now?: Date) => verifyAppleJws(C[name], { roots: [F.root], now });
const why = (name: string, now?: Date) => { const r = v(name, now); return r.ok ? 'ok' : r.why; };
/** 验签 + 能不能入账，一步到位 */
const judge = (name: string, allowSandbox = false, token = F.token) => {
  const r = v(name);
  if (!r.ok) return `验签：${r.why}`;
  const c = checkIapTransaction(r.payload, { accountToken: token, allowSandbox });
  return c.act === 'credit' ? `入账 ${c.product.yuan} 元 ×${c.quantity} ${c.env}` : c.why;
};

console.log('一、商品、到账多少');
ok(IAP_PRODUCTS.map((p) => p.id).join(',') === [1, 5, 10, 30, 50, 100].map((y) => `com.wh.hongniang.beans.${y}`).join(','), '六档商品：com.wh.hongniang.beans.1 / 5 / 10 / 30 / 50 / 100');
ok(IAP_PRODUCTS.map((p) => microToBeans(p.micro)).join(' ') === '1 5 10 30 50 100' && IAP_PRODUCTS.every((p) => p.micro === p.yuan * 1_000_000 && p.fen === p.yuan * 100), 'iPhone 上也是 1 元 = 1 牵豆（和安卓、网页一致）：到账 1 / 5 / 10 / 30 / 50 / 100');
ok(iapProduct('com.wh.hongniang.beans.30')?.yuan === 30 && iapProduct('com.wh.hongniang.beans.2') === null && iapProduct(undefined) === null && iapProduct('beans.30') === null, '不在这六档里的商品编号不认');

console.log('二、每个账号的编号');
const t1 = iapAccountToken(1001n, 'secret-a');
ok(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(t1), `是 UUID 的样子（${t1}）`);
ok(t1 === iapAccountToken('1001', 'secret-a') && t1 !== iapAccountToken(1002n, 'secret-a') && t1 !== iapAccountToken(1001n, 'secret-b'), '同一个账号每次算出来一样；换个账号、换个服务器密钥都不一样');

console.log('三、苹果签名的凭证怎么验（用假证书链）');
const g = v('good');
ok(g.ok && g.payload.transactionId === '2000000812345678' && g.payload.productId === 'com.wh.hongniang.beans.5' && g.payload.bundleId === IAP_BUNDLE_ID, '好的凭证：验得过，读得出交易号、商品、包名', g);
ok(why('tampered') === '签名不对', '内容被改过（5 元的改成 100 元的，签名没变）→ 签名不对', why('tampered'));
ok(why('algNone') === '凭证不对' && why('algNoneWithSig') === '签名方式不对', '把签名方式改成 none（伪造凭证的老办法）：签名留空的 → 凭证不对；签名照抄的 → 签名方式不对', [why('algNone'), why('algNoneWithSig')]);
ok(why('otherRoot') === '根证书不是苹果的', '别人自己造的一整套证书签的 → 根证书不是苹果的', why('otherRoot'));
ok(why('wrongKey') === '签名不对', '证书带的是好的那三张、签名却是别人的私钥签的 → 签名不对', why('wrongKey'));
ok(why('mixedChain') === '根证书不是苹果的' || why('mixedChain') === '证书一级一级对不上', '三张证书不是一条链上的 → 不认', why('mixedChain'));
ok(verifyAppleJws(C.mixedChain, { roots: [F.root, F.otherRoot] }).ok === false, '就算两张根都认，拼起来的链也过不了（一级一级对不上）');
ok(why('twoCerts') === '凭证里没有带齐三张证书', '只带了两张证书 → 不认', why('twoCerts'));
ok(why('leafNoMark') === '根证书不是苹果的' && why('midNoMark') === '根证书不是苹果的' && why('expiredLeaf') === '根证书不是苹果的', '另外几条假链（各有各的根）签的：根对不上，不认');
{
  // 没带标记的那两条链各有自己的根：把它们的根也认上，才测得到「标记」这一关
  const rootOf = (jws: string) => { const { X509Certificate } = require('crypto'); const x5c = JSON.parse(Buffer.from(jws.split('.')[0], 'base64url').toString()).x5c; return new X509Certificate(Buffer.from(x5c[2], 'base64')).fingerprint256 as string; };
  const a = verifyAppleJws(C.leafNoMark, { roots: [rootOf(C.leafNoMark)] });
  const b = verifyAppleJws(C.midNoMark, { roots: [rootOf(C.midNoMark)] });
  ok(!a.ok && a.why === '证书不是用来签 App Store 凭证的' && !b.ok && b.why === '证书不是用来签 App Store 凭证的', '证书链是通的、但证书上没有「签 App Store 凭证」的标记（随便一张苹果开发者证书）→ 不认', [a, b]);
  const e = verifyAppleJws(C.expiredLeaf, { roots: [rootOf(C.expiredLeaf)] });
  ok(!e.ok && e.why === '证书不在有效期里', '签名证书过期了 → 不认', e);
}
ok(why('good', new Date('2020-01-01T00:00:00Z')) === '证书不在有效期里', '时间拨到证书生效以前 → 不认');
ok(verifyAppleJws(C.good).ok === false && (verifyAppleJws(C.good) as { why: string }).why === '根证书不是苹果的', '**线上的认法（只认苹果的根证书）下，这套假凭证一张都过不了**');
ok(Object.values(C).every((j) => !verifyAppleJws(j).ok), `${Object.keys(C).length} 张假凭证在线上的认法下全部不认`);
ok(APPLE_ROOT_G3_SHA256 === '63 34 3A BF B8 9A 6A 03 EB B5 7E 9B 3F 5F A7 BE 7C 4F 5C 75 6F 30 17 B3 A8 C4 88 C3 65 3E 91 79'.replace(/ /g, ''),
  '苹果根证书的指纹和苹果官方「受信任的根证书列表」里 Apple Root CA - G3 那一行一样（2026-12-09 对过，https://support.apple.com/en-us/105116）');
ok([undefined, null, 123, '', 'a.b', 'a.b.c.d', '!!!.###.$$$', 'x'.repeat(30000)].every((x) => !verifyAppleJws(x, { roots: [F.root] }).ok), '乱七八糟的东西（空的、不是三段的、带怪字符的、特别长的）→ 都不认，也不报错');

console.log('四、验过的交易能不能入账');
ok(judge('good') === '入账 5 元 ×1 Production', '好的：入账 5 元', judge('good'));
ok(judge('otherAccount') === '这笔购买不是这个账号的' && judge('noAccount') === '这笔购买不是这个账号的' && judge('good', false, '99999999-0000-4000-8000-000000000000') === '这笔购买不是这个账号的',
  '别人买的凭证拿来交、凭证里没写是谁买的 → 不是这个账号的');
ok(judge('refunded') === '这笔购买已经被苹果退款了', '已经被苹果退款的 → 不入账');
ok(judge('otherBundle') === '不是这个 App 的购买' && judge('otherProduct') === '不是我们卖的东西' && judge('subscription') === '商品的类型不对', '别的 App 的、不是我们的商品、不是消耗型 → 不入账');
ok(judge('sandbox') === '这是测试环境里的购买，不能入账' && judge('sandbox', true) === '入账 5 元 ×1 Sandbox', '测试环境（沙盒）里的购买：平时不入账；后台给这个账号开了才入账');
ok(judge('xcodeEnv', true) === '购买的环境不对', '开发工具里模拟的购买 → 不入账（就算开了沙盒）');
ok(judge('qty3') === '入账 5 元 ×3 Production', '一次买 3 份：按 3 份算');
ok(judge('badTxnId') === '交易号不对' && judge('longTxnId') === '交易号不对', '交易号不是数字、交易号长到订单号放不下（31 位）→ 不认', [judge('badTxnId'), judge('longTxnId')]);

// ---------- 五、交凭证入账的整段流程（iap.core.ts），用放在内存里的假数据库、假钱包 ----------

const USER = BigInt(F.userId);
const MICRO = 1_000_000;

class FakeStore implements IapStore {
  orders: PayOrder[] = [];
  notifies: { orderNo: string; environment: string; body: string; verified: boolean; result: string; note: string }[] = [];
  /** 接下来这么多次建订单直接出错（模拟加完牵豆、建订单之前断了） */
  failCreate = 0;
  async orderByNo(orderNo: string) { const o = this.orders.find((x) => x.orderNo === orderNo); return o ? { ...o } : null; }
  async createPaid(d: IapNewOrder) {
    if (this.failCreate > 0) { this.failCreate--; throw new Error('数据库断了'); }
    // 和真的数据库一样：订单号是唯一的，已经有了就建不出来
    if (this.orders.some((x) => x.orderNo === d.orderNo)) return null;
    const o: PayOrder = {
      id: BigInt(this.orders.length + 1), orderNo: d.orderNo, userId: d.userId, biz: d.biz ?? 'topup', bizId: d.bizId ?? 0n, payee: 'platform', payeeUserId: null, confirmMode: 'auto',
      channel: IAP_CHANNEL, amount: d.amount, platformFee: 0, creditMicro: d.creditMicro, status: 'paid', tradeNo: d.tradeNo, buyerId: '', paidAt: d.paidAt,
      confirmedBy: 'apple', confirmedAt: new Date(), expireAt: d.paidAt, closeReason: '', closedAt: null, refunded: 0, title: d.title, ip: d.ip, client: 'ios_app', ua: d.ua,
      proof: '', log: null, remindAt: null, createdAt: new Date(), updatedAt: new Date(),
    };
    this.orders.push(o);
    return { ...o };
  }
  async saveNotify(d: { orderNo: string; environment: string; body: string; ip: string; verified: boolean; result: string; note: string }) { this.notifies.push(d); }
  lastNotify() { return this.notifies[this.notifies.length - 1]; }
}

/** 假钱包：规矩和 ai-wallet.service.ts 的 credit 一样——同一个人、同一个键只加一次 */
class FakeWallet {
  micro = new Map<string, number>();
  ledger: { userId: string; refKey: string; micro: number; note: string }[] = [];
  async credit(userId: bigint, micro: number, refKey: string, note: string) {
    const u = userId.toString();
    const added = !this.ledger.some((l) => l.userId === u && l.refKey === refKey);
    if (added) {
      this.ledger.push({ userId: u, refKey, micro, note });
      this.micro.set(u, (this.micro.get(u) ?? 0) + micro);
    }
    return { added, balance: ((this.micro.get(u) ?? 0) / MICRO).toFixed(2) };
  }
  async has(userId: bigint, refKey: string) { return this.ledger.some((l) => l.userId === userId.toString() && l.refKey === refKey); }
  beans(userId: bigint) { return (this.micro.get(userId.toString()) ?? 0) / MICRO; }
}
/** Nobody was merged into anybody */
const noMerge = async () => [] as bigint[];

async function flow() {
  console.log('五、交凭证入账的整段流程（假数据库、假钱包）');
  const store = new FakeStore();
  const wallet = new FakeWallet();
  const set: IapSettings = { on: false, sandboxAll: false, sandboxUsers: [] };
  const core = new IapCore({ store, wallet, settings: async () => ({ ...set, sandboxUsers: [...set.sandboxUsers] }), secret: F.secret, roots: [F.root], mergedFrom: noMerge });
  const meta = { ip: '1.2.3.4', ua: 'PeiwanApp/iOS test' };
  const fin = (name: string, user = USER) => core.finish(user, C[name], meta);

  ok(iapAccountToken(F.userId, F.secret) === F.token, '账号编号：Python（造假凭证的脚本）和服务器两边算出来一样', [iapAccountToken(F.userId, F.secret), F.token]);
  ok(iapOrderNo('Production', '2000000812345678') === 'AP2000000812345678' && iapOrderNo('Sandbox', '2000000812345678') === 'AS2000000812345678'
    && iapEnvOfOrderNo('AP2000000812345678') === 'Production' && iapEnvOfOrderNo('AS1') === 'Sandbox' && iapEnvOfOrderNo('P261209000000AAAAAAAAAAAA') === null && iapEnvOfOrderNo('AX1') === null
    && iapOrderNo('Production', '2'.repeat(30)).length === 32,
  '订单号由交易号直接算出来：正式 AP…、沙盒 AS…，最长正好 32 位；支付宝的订单号认不成苹果的');
  ok(!isNo('AP2000000812345678', 'P') && !isNo('AS2000000812345678', 'P'), '不登录就能查的 /pay/result 只认 P 开头的订单号：苹果的单查不到');
  ok(iapCreditKey('Production', '77') === 'iap:77' && iapCreditKey('Sandbox', '77') === 'iap:sandbox:77', '牵豆流水的幂等键：正式 iap:交易号，沙盒 iap:sandbox:交易号');

  const cfg0 = await core.config(USER);
  ok(cfg0.on === false && cfg0.accountToken === F.token && cfg0.bundleId === IAP_BUNDLE_ID && cfg0.sandbox === false
    && cfg0.products.map((p) => `${p.id}=${p.yuan}/${p.beans}`).join(' ') === [1, 5, 10, 30, 50, 100].map((y) => `com.wh.hongniang.beans.${y}=${y}/${y}`).join(' '),
  '取配置：开关默认是关的；给出这个账号的编号、六档商品（卖多少元、到账多少牵豆）', cfg0);
  ok((await core.config(1002n)).accountToken !== F.token, '换一个账号，编号不一样');

  // 开关关着
  const off = await fin('good');
  ok(off.state === 'off' && off.finish === false && off.reason === 'iap_off' && off.beans === '0' && off.balance === null && off.transactionId === '2000000812345678', '开关关着：不入账，finish = false（这笔购买留在苹果那边）', off);
  ok(wallet.beans(USER) === 0 && store.orders.length === 0 && store.lastNotify().verified === true && store.lastNotify().result === 'ignored', '　牵豆没动、没建订单；凭证留了底（验过签、标着「没入账」）', store.lastNotify());

  // 开关开了
  set.on = true;
  const a = await fin('good');
  ok(a.state === 'credited' && a.finish === true && a.reason === '' && a.beans === '5' && a.balance === '5.00' && a.productId === 'com.wh.hongniang.beans.5' && a.environment === 'Production', '开关开了：好的凭证 → 到账 5 牵豆，finish = true', a);
  const o1 = store.orders[0];
  ok(store.orders.length === 1 && o1.orderNo === 'AP2000000812345678' && o1.userId === USER && o1.biz === 'topup' && o1.channel === 'apple_iap' && o1.payee === 'platform' && o1.status === 'paid'
    && o1.amount === 500 && o1.creditMicro === 5_000_000n && o1.tradeNo === '2000000812345678' && o1.confirmedBy === 'apple' && o1.client === 'ios_app' && o1.paidAt instanceof Date && o1.title === '一线牵 充值 5 牵豆',
  '　建了一张已付的订单：AP + 交易号、苹果内购、5 元、到账 5 牵豆、交易号记在 trade_no 上', { ...o1, id: String(o1.id), userId: String(o1.userId), creditMicro: String(o1.creditMicro), bizId: '0' });
  ok(wallet.ledger.length === 1 && wallet.ledger[0].refKey === 'iap:2000000812345678' && wallet.ledger[0].micro === 5 * MICRO && wallet.ledger[0].note === 'App Store · 5.00 元', '　牵豆流水一条：键 iap:交易号，备注「App Store · 5.00 元」', wallet.ledger[0]);
  const n1 = store.lastNotify();
  ok(n1.verified && n1.result === 'credited' && n1.orderNo === 'AP2000000812345678' && n1.environment === 'Production' && JSON.parse(n1.body).payload.transactionId === '2000000812345678' && JSON.parse(n1.body).userId === F.userId && !n1.body.includes(C.good.split('.')[2]),
    '　凭证留底：标着入了账，存的是凭证里的内容（不含签名）和是谁交的');

  const b = await fin('good');
  ok(b.state === 'dup' && b.finish === true && b.balance === '5.00' && wallet.beans(USER) === 5 && store.orders.length === 1 && wallet.ledger.length === 1 && store.lastNotify().result === 'dup', '同一张凭证再交一遍：不再加，finish = true（告诉苹果交付完了）；订单、流水都还是一条', b);
  for (let i = 0; i < 5; i++) await fin('good');
  ok(wallet.beans(USER) === 5 && store.orders.length === 1, '再交 5 遍：还是 5 牵豆、一张订单');

  // 两个请求同时交同一笔
  const both = await Promise.all([fin('good10'), fin('good10'), fin('good10')]);
  ok(both.filter((r) => r.state === 'credited').length === 1 && both.filter((r) => r.state === 'dup').length === 2 && both.every((r) => r.finish) && wallet.beans(USER) === 15
    && store.orders.filter((o) => o.orderNo === 'AP2000000812345679').length === 1 && store.orders.length === 2,
  '三个请求同时交同一笔 10 元的：只有一个入账，另两个是「到过账了」；一共 15 牵豆、这一笔只有一张订单', both.map((r) => r.state));

  // 别的账号拿这张凭证来交
  const other = await fin('good', 1002n);
  ok(other.state === 'rejected' && other.reason === 'iap_not_yours' && other.finish === false && wallet.beans(1002n) === 0 && store.lastNotify().result === 'rejected', '别的账号拿同一张凭证来交 → 不是这个账号的，不入账，finish = false', other);
  const stolen = await fin('otherAccount');
  ok(stolen.state === 'rejected' && stolen.reason === 'iap_not_yours' && stolen.finish === false && wallet.beans(USER) === 15, '凭证上写的是别人的账号编号 → 不入账', stolen);

  // 沙盒
  const s0 = await fin('sandbox');
  ok(s0.state === 'rejected' && s0.reason === 'iap_sandbox' && s0.finish === false && s0.environment === 'Sandbox' && wallet.beans(USER) === 15, '沙盒里的购买、这个账号不在名单里 → 不入账，finish = false（加进名单以后再交就能入）', s0);
  set.sandboxUsers = [F.userId];
  ok((await core.config(USER)).sandbox === true && (await core.config(1002n)).sandbox === false, '后台把这个账号加进沙盒名单：取配置时看得到，别的账号还是不行');
  const s1 = await fin('sandbox');
  const so = store.orders[store.orders.length - 1];
  ok(s1.state === 'credited' && s1.finish && wallet.beans(USER) === 20 && so.orderNo === 'AS2000000899990001' && wallet.ledger[wallet.ledger.length - 1].refKey === 'iap:sandbox:2000000899990001' && wallet.ledger[wallet.ledger.length - 1].note === 'App Store · 5.00 元（沙盒）',
    '加进名单以后同一张再交 → 入账；订单号 AS 开头，流水备注带「（沙盒）」', [s1, so.orderNo]);
  set.sandboxUsers = [];
  set.sandboxAll = true;
  const s2 = await fin('sandboxSameId');
  ok(s2.state === 'credited' && wallet.beans(USER) === 25 && store.orders.some((o) => o.orderNo === 'AS2000000812345678') && store.orders.some((o) => o.orderNo === 'AP2000000812345678'),
    '「沙盒给所有账号入账」开着（送审那几天用）：不在名单里也入；交易号和正式那一笔一模一样，也不会算成同一笔', s2);
  set.sandboxAll = false;
  ok((await fin('xcodeEnv')).reason === 'iap_rejected', '开发工具里模拟的购买 → 不入账');

  // 被苹果退过款的
  const rf = await fin('refunded');
  ok(rf.state === 'rejected' && rf.reason === 'iap_refunded' && rf.finish === true && wallet.beans(USER) === 25, '已经被苹果退款的 → 不入账，但 finish = true（再交多少遍也不会入，不用留着）', rf);
  ok((await fin('refundedSandbox')).reason === 'iap_refunded', '沙盒里被退款的：也按「被退款」算（先看退没退，再看环境）');

  // 验不过的
  const bad = await fin('tampered');
  const nb = store.lastNotify();
  ok(bad.state === 'rejected' && bad.reason === 'iap_bad' && bad.finish === false && bad.transactionId === '' && nb.verified === false && nb.result === 'rejected' && nb.note === '签名不对' && JSON.parse(nb.body).jws === C.tampered,
    '内容被改过的凭证 → 验不过，不入账；留底里存着凭证原文（查「为什么不认」用），标着没验过', bad);
  const junk = await Promise.all([core.finish(USER, undefined, meta), core.finish(USER, '', meta), core.finish(USER, { a: 1 }, meta), core.finish(USER, 'x'.repeat(30000), meta), fin('otherRoot'), fin('algNone'), fin('algNoneWithSig')]);
  ok(junk.every((r) => r.state === 'rejected' && r.reason === 'iap_bad' && !r.finish) && wallet.beans(USER) === 25, '空的、不是字符串的、特别长的、别人的证书签的、签名方式改成 none 的 → 都验不过，都不入账');
  ok((await fin('otherBundle')).reason === 'iap_rejected' && (await fin('otherProduct')).reason === 'iap_rejected' && (await fin('subscription')).reason === 'iap_rejected' && (await fin('longTxnId')).reason === 'iap_rejected' && (await fin('badTxnId')).reason === 'iap_rejected' && wallet.beans(USER) === 25,
    '别的 App 的、不是我们的商品、不是消耗型、交易号不对 → 不入账，finish = false');

  // 一次买 3 份
  const q = await fin('qty3');
  const qo = store.orders[store.orders.length - 1];
  ok(q.state === 'credited' && q.beans === '15' && wallet.beans(USER) === 40 && qo.amount === 1500 && qo.creditMicro === 15_000_000n && qo.title === '一线牵 充值 15 牵豆', '一次买 3 份 5 元的：到账 15 牵豆，订单记 15 元', q);

  // 加完牵豆、建订单之前断了
  const store2 = new FakeStore();
  const wallet2 = new FakeWallet();
  const core2 = new IapCore({ store: store2, wallet: wallet2, settings: async () => ({ on: true, sandboxAll: false, sandboxUsers: [] }), secret: F.secret, roots: [F.root], mergedFrom: noMerge });
  store2.failCreate = 1;
  let threw = '';
  try { await core2.finish(USER, C.good, meta); } catch (e) { threw = String((e as Error).message); }
  ok(threw === '数据库断了' && wallet2.beans(USER) === 5 && store2.orders.length === 0 && store2.lastNotify().result === 'error', '加完牵豆、建订单之前断了：接口报错（App 不会告诉苹果「交付完了」）；牵豆已经加上、订单还没有', threw);
  const again = await core2.finish(USER, C.good, meta);
  ok(again.state === 'dup' && again.finish === true && wallet2.beans(USER) === 5 && store2.orders.length === 1 && store2.orders[0].orderNo === 'AP2000000812345678', '下次打开 App 苹果把这笔再给一遍、再交上来：牵豆不再加，订单补上了，finish = true', again);

  await merged(meta);

  // 线上的认法
  const real = new IapCore({ store: new FakeStore(), wallet: new FakeWallet(), settings: async () => ({ on: true, sandboxAll: true, sandboxUsers: [] }), secret: F.secret, mergedFrom: async () => [USER, 1002n] });
  const realAll = await Promise.all(Object.values(C).map((j) => real.finish(USER, j, meta)));
  ok(realAll.every((r) => r.state === 'rejected' && r.reason === 'iap_bad' && !r.finish), `**线上的认法（只认苹果的根证书）下，这 ${realAll.length} 张假凭证交上来一张都入不了账**（就算开关开着、沙盒全开）`);
}

// ---------- Merged accounts: the fixtures are bought as USER; USER is later merged into OLD and OLD hands them in ----------

async function merged(meta: { ip: string; ua: string }) {
  console.log('五之二、并号以前买的、并号以后才交上来（假数据库、假钱包）');
  const OLD = 7007n;
  const via = `并入的账号（用户 ${USER}）买的`;
  /** A fresh world where `from` are the accounts merged into OLD */
  const mk = (from: bigint[], opt: { on?: boolean; sandboxUsers?: string[] } = {}) => {
    const st = new FakeStore();
    const wl = new FakeWallet();
    const cr = new IapCore({
      store: st, wallet: wl, settings: async () => ({ on: opt.on ?? true, sandboxAll: false, sandboxUsers: opt.sandboxUsers ?? [] }), secret: F.secret, roots: [F.root],
      mergedFrom: async (u) => (u === OLD ? from : []),
    });
    return { st, wl, cr };
  };

  {
    const { st, wl, cr } = mk([]);
    const r = await cr.finish(OLD, C.good, meta);
    ok(r.state === 'rejected' && r.reason === 'iap_not_yours' && r.finish === false && wl.beans(OLD) === 0 && st.orders.length === 0, '没并过号：别的账号买的凭证照旧不认，finish = false', r);
  }
  {
    const { st, wl, cr } = mk([USER]);
    const r = await cr.finish(OLD, C.good, meta);
    ok(r.state === 'credited' && r.finish === true && r.reason === '' && r.beans === '5' && r.balance === '5.00' && wl.beans(OLD) === 5 && wl.beans(USER) === 0,
      '新号买的、没交付就并进了老账号，老账号来交 → 入到老账号上 5 牵豆，finish = true', r);
    ok(st.orders.length === 1 && st.orders[0].userId === OLD && st.orders[0].orderNo === 'AP2000000812345678' && wl.ledger.length === 1 && wl.ledger[0].userId === String(OLD) && wl.ledger[0].refKey === 'iap:2000000812345678'
      && st.lastNotify().result === 'credited' && st.lastNotify().note === via, '　订单、流水都记在老账号上；留底里写着是并入的哪个账号买的', [st.orders[0]?.orderNo, wl.ledger[0], st.lastNotify().note]);
    const again = await cr.finish(OLD, C.good, meta);
    ok(again.state === 'dup' && again.finish === true && again.balance === '5.00' && wl.beans(OLD) === 5 && st.orders.length === 1 && wl.ledger.length === 1, '　同一张再交：不再加，finish = true', again);
    const both = await Promise.all([cr.finish(OLD, C.good10, meta), cr.finish(OLD, C.good10, meta), cr.finish(OLD, C.good10, meta)]);
    ok(both.filter((x) => x.state === 'credited').length === 1 && both.every((x) => x.finish) && wl.beans(OLD) === 15 && st.orders.length === 2, '　三个请求同时交另一笔 10 元的：只入一次', both.map((x) => x.state));
    const stranger = await cr.finish(8008n, C.good, meta);
    ok(stranger.state === 'rejected' && stranger.reason === 'iap_not_yours' && stranger.finish === false && wl.beans(8008n) === 0, '　不相干的第三个账号拿这张来交 → 还是不认', stranger);
    const nobody = await cr.finish(OLD, C.otherAccount, meta);
    ok(nobody.state === 'rejected' && nobody.reason === 'iap_not_yours' && nobody.finish === false && wl.beans(OLD) === 15, '　凭证上的账号编号既不是老账号、也不是并进来的号 → 不认', nobody);
    const rf = await cr.finish(OLD, C.refunded, meta);
    ok(rf.reason === 'iap_refunded' && rf.finish === true && wl.beans(OLD) === 15, '　并进来的号买的、已经被苹果退款的 → 不入账，finish = true', rf);
    const sb = await cr.finish(OLD, C.sandbox, meta);
    ok(sb.reason === 'iap_sandbox' && sb.finish === false && wl.beans(OLD) === 15 && st.lastNotify().note === `这是测试环境里的购买，不能入账（${via}）`, '　并进来的号在沙盒里买的、老账号不在沙盒名单里 → 不入账，finish = false', [sb, st.lastNotify().note]);
  }
  {
    const { st, wl, cr } = mk([USER], { sandboxUsers: [String(OLD)] });
    const r = await cr.finish(OLD, C.sandbox, meta);
    ok(r.state === 'credited' && wl.beans(OLD) === 5 && st.orders[0].orderNo === 'AS2000000899990001' && st.orders[0].userId === OLD, '　老账号在沙盒名单里：并进来的号在沙盒里买的 → 入到老账号上（看的是老账号在不在名单里）', r);
  }
  {
    const { st, wl, cr } = mk([9001n, USER, 9002n]);
    const r = await cr.finish(OLD, C.good, meta);
    ok(r.state === 'credited' && wl.beans(OLD) === 5 && st.lastNotify().note === via, '并进来过好几个号：认得出是其中哪一个买的', [r, st.lastNotify().note]);
  }
  {
    // USER handed it in (and got the beans) before merging; the merge moved USER's beans to OLD
    const { st, wl, cr } = mk([USER]);
    const first = await cr.finish(USER, C.good, meta);
    const r = await cr.finish(OLD, C.good, meta);
    ok(first.state === 'credited' && wl.beans(USER) === 5 && r.state === 'dup' && r.finish === true && r.beans === '5' && r.balance === null && wl.beans(OLD) === 0 && st.orders.length === 1 && st.orders[0].userId === USER && wl.ledger.length === 1
      && st.lastNotify().result === 'dup' && st.lastNotify().note === `${via}，并号以前已经入过账`,
    '并号以前新号已经入过这一笔（牵豆并号时转过去了）、并号以后老账号又来交 → 不再加，finish = true', [r, st.lastNotify()]);
  }
  {
    // USER got the beans but the order was lost half-way, then USER was merged
    const { st, wl, cr } = mk([USER]);
    st.failCreate = 1;
    let threw = '';
    try { await cr.finish(USER, C.good, meta); } catch (e) { threw = String((e as Error).message); }
    const r = await cr.finish(OLD, C.good, meta);
    ok(threw === '数据库断了' && wl.beans(USER) === 5 && r.state === 'dup' && r.finish === true && wl.beans(OLD) === 0 && wl.ledger.length === 1 && st.orders.length === 1 && st.orders[0].userId === USER && st.orders[0].orderNo === 'AP2000000812345678',
      '并号以前新号加完牵豆、订单没建上，并号以后老账号来交 → 不再加，订单补上（记在当时买的那个号上），finish = true', [threw, r]);
  }
  {
    const { st, wl, cr } = mk([USER], { on: false });
    const r = await cr.finish(OLD, C.good, meta);
    ok(r.state === 'off' && r.finish === false && wl.beans(OLD) === 0 && st.orders.length === 0, '开关关着：并进来的号买的也一样不入账，finish = false', r);
  }
}

// ---------- Thank-you payments bought in the iPhone App, and Apple's refund notifications ----------

async function thanksIap() {
  console.log('七、iPhone 里谢媒（内购）和苹果的退款通知');
  const N = F.notices;
  ok(IAP_THANKS_PRODUCTS.map((p) => p.id).join(',') === [8, 520, 1048, 1599, 1999, 7499].map((y) => `com.wh.hongniang.thanks.${y}`).join(',') && IAP_THANKS_PRODUCTS.every((p) => p.kind === 'thanks' && p.micro === 0 && p.fen === p.yuan * 100)
    && iapProduct('com.wh.hongniang.thanks.520')?.kind === 'thanks' && iapProduct('com.wh.hongniang.thanks.8')?.fen === 800 && iapProduct('com.wh.hongniang.thanks.66') === null && iapProduct('com.wh.hongniang.beans.5')?.kind === 'beans'
    // The web shortcuts that are not App Store products (1040, 1560, 2080, 10000) are not accepted as purchases
    && [1040, 1560, 2080, 10000].every((y) => iapProduct(`com.wh.hongniang.thanks.${y}`) === null),
  '谢媒的商品：com.wh.hongniang.thanks.520 / 1048 / 1599 / 1999 / 7499，外加临时的测试档 8 元（800 分），不带牵豆；别的金额（包括网页上的快捷数 1040 / 1560 / 2080 / 10000）不认');
  const store = new FakeStore();
  const wallet = new FakeWallet();
  const paid: { no: string; sandbox: boolean }[] = [];
  const refunded: string[] = [];
  const t = { on: false, failPaid: 0, says: 'void' };
  const thanks = {
    on: async () => t.on, marriageOf: async () => 77n,
    paid: async (o: PayOrder, sandbox: boolean) => { if (t.failPaid > 0) { t.failPaid--; throw new Error('数据库断了'); } paid.push({ no: o.orderNo, sandbox }); },
    refunded: async (o: PayOrder) => { refunded.push(o.orderNo); return t.says; },
  };
  const settings = async () => ({ on: true, sandboxAll: false, sandboxUsers: [F.userId] });
  const core = new IapCore({ store, wallet, settings, secret: F.secret, roots: [F.root], mergedFrom: noMerge, thanks });
  const meta = { ip: '1.2.3.4', ua: 'PeiwanApp/iOS test' };
  const fin = (name: string, user = USER) => core.finish(user, C[name], meta);

  ok((await core.config(USER)).thanksProducts.length === 0, '谢媒的总开关关着：取配置时不给谢媒的商品（App 里不出入口）');
  t.on = true;
  ok((await core.config(USER)).thanksProducts.map((p) => `${p.id}=${p.yuan}`).join(' ') === [8, 520, 1048, 1599, 1999, 7499].map((y) => `com.wh.hongniang.thanks.${y}=${y}`).join(' ') && (await core.config(USER)).products.length === 6,
    '开了：取配置时多出谢媒的五档和临时的 8 元测试档；充牵豆的六档照旧');
  const bare = new IapCore({ store: new FakeStore(), wallet: new FakeWallet(), settings, secret: F.secret, roots: [F.root], mergedFrom: noMerge });
  const nb = await bare.finish(USER, C.thanks520, meta);
  ok(nb.state === 'rejected' && nb.finish === false && nb.reason === 'iap_rejected', '服务器上谢媒没接上：不认，finish = false（这笔购买留在苹果那边）', nb);

  const a = await fin('thanks520');
  const o = store.orders[0];
  ok(a.state === 'credited' && a.finish === true && a.beans === '0' && a.balance === null && /520\.00/.test(a.message) && a.productId === 'com.wh.hongniang.thanks.520', '谢 520：收下了，finish = true；不加牵豆', a);
  ok(store.orders.length === 1 && o.orderNo === 'AP2000000877770001' && o.biz === 'thanks' && o.bizId === 77n && o.amount === 52_000 && o.creditMicro === 0n && o.channel === 'apple_iap' && o.status === 'paid' && o.title === '一线牵 谢媒'
    && wallet.ledger.length === 0 && paid.length === 1 && paid[0].no === o.orderNo && paid[0].sandbox === false && store.lastNotify().result === 'credited' && store.lastNotify().note === '谢媒',
  '　建了一张谢媒的订单（平台收、苹果内购、520 元、记着是哪一对）；牵豆流水没有动；交给谢媒那边记推荐奖励', { ...o, id: String(o.id), userId: String(o.userId), creditMicro: String(o.creditMicro), bizId: String(o.bizId) });
  const b = await fin('thanks520');
  ok(b.state === 'dup' && b.finish === true && store.orders.length === 1 && paid.length === 2, '同一张再交：还是一张订单，finish = true（记奖励那一步会再叫一次，它自己认得出记过了）', b);
  const other = await fin('thanks520', 1002n);
  ok(other.state === 'rejected' && other.reason === 'iap_not_yours' && other.finish === false, '别的账号拿这张来交 → 不认');
  ok((await fin('thanksOther')).reason === 'iap_rejected', '不是这五档的谢媒商品 → 不认');

  t.failPaid = 1;
  let threw = '';
  try { await fin('thanksSandbox'); } catch (e) { threw = String((e as Error).message); }
  ok(threw === '数据库断了' && store.orders.length === 2 && store.orders[1].orderNo === 'AS2000000877770002' && store.orders[1].amount === 749_900 && paid.length === 2, '沙盒里谢 7499，订单建上了、记奖励那一步出错：接口报错（App 不会告诉苹果「交付完了」）');
  const again = await fin('thanksSandbox');
  ok(again.finish === true && store.orders.length === 2 && paid.length === 3 && paid[2].sandbox === true && paid[2].no === 'AS2000000877770002', '　再交上来：奖励那一步补上了（标着是沙盒的），finish = true', again);

  // Apple's server notifications
  const n = (name: string) => core.serverNotify(N[name], '17.1.1.1');
  let r = await n('refundThanks');
  ok(r.ok && r.note === 'void' && refunded.join() === 'AP2000000877770001' && store.lastNotify().result === 'refund' && /奖励已作废/.test(store.lastNotify().note) && store.lastNotify().verified === true,
    '苹果通知：这笔谢媒被退款了 → 叫谢媒那边把奖励收回，留底里写着结果', [r, store.lastNotify().note]);
  t.says = 'late';
  r = await n('refundThanks');
  ok(r.ok && r.note === 'late' && /收不回来/.test(store.lastNotify().note), '　奖励已经发出去的：留底里写明要人工处理');
  await fin('good');
  const beansBefore = wallet.beans(USER);
  r = await n('refundBeans');
  ok(r.ok && refunded.length === 2 && wallet.beans(USER) === beansBefore && beansBefore === 5 && store.lastNotify().result === 'ignored' && /充牵豆的退款不处理/.test(store.lastNotify().note), '充牵豆的那一笔被退款：照旧不处理，牵豆不扣回', store.lastNotify().note);
  ok((await n('refundUnknown')).ok && /没有这笔订单/.test(store.lastNotify().note) && (await n('otherType')).ok && /这种通知不用处理/.test(store.lastNotify().note) && (await n('otherBundle')).ok && /不是这个 App/.test(store.lastNotify().note) && refunded.length === 2,
    '没交上来过的交易、别的种类的通知、别的 App 的通知：收下、留底、什么都不做');
  r = await n('otherRoot');
  ok(!r.ok && store.lastNotify().verified === false && store.lastNotify().result === 'rejected' && refunded.length === 2, '别人自己造的证书签的通知：不认（回错误）', r);
  r = await n('innerTampered');
  ok(r.ok && store.lastNotify().result === 'ignored' && refunded.length === 2, '外面一层是好的、里面的交易被改过：不动任何东西', r);
  ok(!(await core.serverNotify(undefined, '')).ok && !(await core.serverNotify('abc', '')).ok && !(await core.serverNotify({ a: 1 }, '')).ok && !(await core.serverNotify(C.good, '')).ok === false,
    '空的、乱七八糟的：不认；拿一张普通的交易凭证当通知发来：验得过但里面没有交易，什么都不做');
  const real = new IapCore({ store: new FakeStore(), wallet: new FakeWallet(), settings, secret: F.secret, mergedFrom: noMerge, thanks });
  const realAll = await Promise.all(Object.values(N).map((x) => real.serverNotify(x, '')));
  ok(realAll.every((x) => !x.ok) && refunded.length === 2, `**线上的认法（只认苹果的根证书）下，这 ${realAll.length} 条假通知一条都不认**`);
}

// ---------- 六、接数据库的那一层和后台的设置（iap.service.ts），用一个假的 Prisma ----------

/** 假的 Prisma：只有内购用到的那几张表、那几个动作；唯一键撞了报的错和真的一样（code = P2002） */
function fakePrisma() {
  const dup = () => Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
  const db = {
    orders: [] as Record<string, unknown>[],
    notifies: [] as Record<string, unknown>[],
    settings: new Map<string, string>(),
    users: [
      { id: 1001n, shortId: '100001', nickname: '测试·小林', avatar: '' },
      { id: 2002n, shortId: '100002', nickname: '测试·小周', avatar: '' },
      // 这个人的用户 id 正好是 6 位数字，而且和上面那位的 6 位短号一样：加名单时不能认错人
      { id: 100002n, shortId: '300003', nickname: '用户 id 是 6 位的人', avatar: '' },
      // Two accounts that were merged into user 1001
      { id: 3003n, shortId: '100003', nickname: '并掉的号 A', avatar: '', mergedInto: 1001n },
      { id: 3004n, shortId: '100004', nickname: '并掉的号 B', avatar: '', mergedInto: 1001n },
    ] as { id: bigint; shortId: string; nickname: string; avatar: string; mergedInto?: bigint }[],
    ledger: [{ userId: 3003n, type: 'topup', refKey: 'iap:55' }, { userId: 3003n, type: 'usage', refKey: 'iap:66' }],
  };
  const prisma = {
    payOrder: {
      findUnique: async ({ where }: { where: { orderNo: string } }) => db.orders.find((o) => o.orderNo === where.orderNo) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (db.orders.some((o) => o.orderNo === data.orderNo)) throw dup();
        const o = { id: BigInt(db.orders.length + 1), ...data };
        db.orders.push(o);
        return o;
      },
    },
    payNotify: {
      create: async ({ data }: { data: Record<string, unknown> }) => { db.notifies.push({ id: BigInt(db.notifies.length + 1), createdAt: new Date(), ...data }); },
      findMany: async ({ where, take }: { where: { channel: string }; take: number }) => [...db.notifies].filter((n) => n.channel === where.channel).reverse().slice(0, take),
    },
    sysSetting: {
      findMany: async ({ where }: { where: { key: { in: string[] } } }) => where.key.in.filter((k) => db.settings.has(k)).map((k) => ({ key: k, value: db.settings.get(k)! })),
      upsert: async ({ where, create }: { where: { key: string }; create: { value: string } }) => { db.settings.set(where.key, create.value); },
    },
    user: {
      findUnique: async ({ where }: { where: { shortId?: string; id?: bigint } }) => db.users.find((u) => (where.shortId !== undefined ? u.shortId === where.shortId : u.id === where.id)) ?? null,
      findMany: async ({ where }: { where: { id?: { in: bigint[] }; mergedInto?: bigint } }) =>
        (where.mergedInto !== undefined ? db.users.filter((u) => u.mergedInto === where.mergedInto).sort((a, b) => Number(b.id - a.id)) : db.users.filter((u) => where.id!.in.includes(u.id))),
    },
    aiLedger: {
      findUnique: async ({ where }: { where: { userId_type_refKey: { userId: bigint; type: string; refKey: string } } }) => {
        const k = where.userId_type_refKey;
        return db.ledger.find((l) => l.userId === k.userId && l.type === k.type && l.refKey === k.refKey) ?? null;
      },
    },
  };
  return { db, prisma };
}

async function service() {
  console.log('六、接数据库的那一层和后台的设置（假的 Prisma）');
  const { db, prisma } = fakePrisma();
  const wallet = new FakeWallet();
  const MASTER = '0123456789abcdef'.repeat(4);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const marry = { settings: async () => ({ on: false }), core: { marriageIdOf: async () => 0n, onThanksPaid: async () => 'none', onThanksRefunded: async () => 'none' } };
  const svc = new IapService(prisma as any, wallet as any, { get: (k: string) => (k === 'MASTER_KEY' ? MASTER : undefined) } as any, marry as any);
  const thrown = async (fn: () => Promise<unknown>) => { try { await fn(); return ''; } catch (e) { return String((e as Error).message); } };

  const g0 = await svc.adminGet();
  ok(g0.on === false && g0.sandboxAll === false && g0.sandboxUsers.length === 0 && g0.products.length === 6 && g0.bundleId === IAP_BUNDLE_ID, '什么都没设过：开关关、沙盒全关、名单空', g0);
  ok((await svc.adminSet({ on: true })).on === true && db.settings.get('pay_iap_on') === '1' && (await svc.settings()).on === true, '后台打开开关：sys_setting 里记 pay_iap_on = 1，马上读得到');
  const g1 = await svc.adminSet({ sandboxAdd: '100002' });
  ok(g1.sandboxUsers.length === 1 && g1.sandboxUsers[0].id === '2002' && g1.sandboxUsers[0].nickname === '测试·小周' && db.settings.get('pay_iap_sandbox_users') === '2002',
    '加沙盒名单填 6 位短号 100002：加进去的是短号是它的那个人（用户 2002），不是用户 id 正好是 100002 的那个人；库里存的是用户 id', g1.sandboxUsers);
  ok((await svc.adminSet({ sandboxAdd: '100002' })).sandboxUsers.length === 1, '同一个人再加一遍：名单里还是一个');
  ok(/找不到/.test(await thrown(() => svc.adminSet({ sandboxAdd: '999999' }))) && /6 位/.test(await thrown(() => svc.adminSet({ sandboxAdd: '2002' }))) && /6 位/.test(await thrown(() => svc.adminSet({ sandboxAdd: 'abc' })))
    && db.settings.get('pay_iap_sandbox_users') === '2002', '找不到的短号、不是 6 位数字的：报错，名单不变');
  await svc.adminSet({ sandboxAdd: '100001' });
  ok((await svc.settings()).sandboxUsers.join(',') === '2002,1001', '再加一个：名单 2002,1001');
  const g2 = await svc.adminSet({ sandboxRemove: '2002', sandboxAll: true });
  ok(g2.sandboxUsers.map((u) => u.id).join(',') === '1001' && g2.sandboxAll === true && g2.on === true, '拿掉一个、同时打开「沙盒给所有账号入账」：各改各的，开关没被碰', g2);
  await svc.adminSet({ sandboxAll: false });
  db.settings.set('pay_iap_sandbox_users', Array.from({ length: 50 }, (_, i) => String(5000 + i)).join(','));
  ok(/最多 50/.test(await thrown(() => svc.adminSet({ sandboxAdd: '100001' }))), '名单满 50 个了再加：报错');
  db.settings.set('pay_iap_sandbox_users', '1001,,abc, 7 ,2002');
  ok((await svc.settings()).sandboxUsers.join(',') === '1001,2002', '库里那一串里有乱七八糟的东西：只认是数字的');
  db.settings.set('pay_iap_sandbox_users', '');

  // 账号编号：从 MASTER_KEY 派生，不是直接拿 MASTER_KEY
  const cfg = await svc.core.config(1001n);
  ok(/^[0-9a-f-]{36}$/.test(cfg.accountToken) && cfg.accountToken !== iapAccountToken(1001n, MASTER) && cfg.accountToken === (await svc.core.config(1001n)).accountToken && cfg.on === true,
    '账号编号用的密钥是从 MASTER_KEY 派生出来的（不是 MASTER_KEY 本身），同一个账号每次一样');
  ok(/MASTER_KEY/.test(await thrown(async () => new IapService(prisma as any, wallet as any, { get: () => 'short' } as any, marry as any))), 'MASTER_KEY 不对：起不来（和消息加密那边一样的要求）');

  // 真的那一层数据库动作 + 假凭证（认假链的根）
  const store = new PrismaIapStore(prisma as any);
  const core = new IapCore({ store, wallet, settings: () => svc.settings(), secret: F.secret, roots: [F.root], mergedFrom: noMerge });
  const meta = { ip: '9.9.9.9', ua: 'x'.repeat(400) };
  const r1 = await core.finish(USER, C.good, meta);
  const o = db.orders[0] as Record<string, unknown>;
  ok(r1.state === 'credited' && db.orders.length === 1 && o.orderNo === 'AP2000000812345678' && o.biz === 'topup' && o.payee === 'platform' && o.confirmMode === 'auto' && o.channel === 'apple_iap'
    && o.status === 'paid' && o.amount === 500 && o.creditMicro === 5_000_000n && o.tradeNo === '2000000812345678' && o.confirmedBy === 'apple' && o.client === 'ios_app'
    && o.paidAt instanceof Date && o.expireAt === o.paidAt && o.confirmedAt instanceof Date && (o.ua as string).length === 300 && o.ip === '9.9.9.9',
  '入账：往 pay_order 里写的那一行各列都对（充值、平台收、苹果内购、已付、5 元、到账 5 牵豆、交易号、iPhone App；客户端特征截到 300 个字）', { ...o, id: String(o.id), userId: String(o.userId), creditMicro: String(o.creditMicro) });
  ok((await store.createPaid({ orderNo: 'AP2000000812345678', userId: USER, amount: 500, creditMicro: 5_000_000n, tradeNo: '2000000812345678', paidAt: new Date(), title: 'x', ip: '', ua: '' })) === null && db.orders.length === 1,
    '同一个订单号再建一次：数据库报「撞了唯一键」，这一层回 null、不抛错，还是一张');
  const n = db.notifies[db.notifies.length - 1];
  ok(n.channel === 'apple_iap' && n.orderNo === 'AP2000000812345678' && n.tradeStatus === 'Production' && n.verified === true && n.result === 'credited' && n.ip === '9.9.9.9', '凭证留底写进了 pay_notify：通道 apple_iap、环境写在 trade_status 那一列', { ...n, id: String(n.id), body: '…' });
  await core.finish(USER, C.sandbox, meta);
  await core.finish(USER, C.tampered, meta);
  const log = await svc.adminLog('10');
  ok(log.length === 3 && log[0].result === 'rejected' && log[0].verified === false && log[0].note === '签名不对' && log[0].userId === F.userId && log[0].user?.nickname === '测试·小林' && log[0].transactionId === ''
    && log[1].result === 'rejected' && log[1].environment === 'Sandbox' && log[1].note === '这是测试环境里的购买，不能入账' && log[1].transactionId === '2000000899990001' && log[1].productId === 'com.wh.hongniang.beans.5'
    && log[2].result === 'credited' && log[2].orderNo === 'AP2000000812345678',
  '后台「最近交上来的凭证」：从新到旧三条——验不过的、沙盒没开的（各写着为什么）、入了账的；看得出是谁交的、哪笔交易', log.map((l) => [l.result, l.note, l.userId]));
  ok((await svc.adminLog('999')).length === 3 && (await svc.adminLog('1')).length === 1 && (await svc.adminLog(undefined)).length === 3, '条数：给多少取多少，最多 50，不给就是 20');

  // 两个请求同时交同一笔、后到的那个在流水表上撞了唯一键（真的 credit 这时是整笔回滚、抛错）：接上去的那一层要当成「加过了」，不能把错抛给 App
  let calls = 0;
  const racy = { credit: async () => { calls++; if (calls === 1) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }); return { added: false, balance: '5.00' }; } };
  const svc2 = new IapService(prisma as any, racy as any, { get: () => MASTER } as any, marry as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const viaSvc = await (svc2.core as any).d.wallet.credit(USER, 5 * MICRO, 'iap:1', 'x');
  ok(viaSvc.added === false && viaSvc.balance === '5.00' && calls === 2, '加牵豆时撞了唯一键（另一个请求刚加完）：再问一次，回「加过了」，不报错');
  const broken = { credit: async () => { throw new Error('数据库连不上'); } };
  const svc3 = new IapService(prisma as any, broken as any, { get: () => MASTER } as any, marry as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ok((await thrown(() => (svc3.core as any).d.wallet.credit(USER, 5 * MICRO, 'iap:1', 'x'))) === '数据库连不上', '别的错照样抛出去（App 收到的是出错，不会告诉苹果「交付完了」）');

  // Merged accounts: what the real layer reads from the database
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const deps = (svc.core as any).d as { mergedFrom(u: bigint): Promise<bigint[]>; wallet: { has(u: bigint, k: string): Promise<boolean> } };
  ok((await deps.mergedFrom(1001n)).join(',') === '3004,3003' && (await deps.mergedFrom(2002n)).length === 0 && (await deps.mergedFrom(3003n)).length === 0, '并进某个账号的那些号：按 user.merged_into 找（1001 有两个，别人没有）');
  ok((await deps.wallet.has(3003n, 'iap:55')) === true && (await deps.wallet.has(3003n, 'iap:66')) === false && (await deps.wallet.has(3004n, 'iap:55')) === false && (await deps.wallet.has(3003n, 'iap:77')) === false,
    '某个账号入没入过某一笔：只看进账流水（type = topup）里那个账号、那个键');
}

void flow().then(service).then(thanksIap).then(() => {
  console.log(failed ? `\n有 ${failed} 项不对` : '\n全部通过');
  process.exit(failed ? 1 : 0);
}, (e) => {
  console.error(e);
  process.exit(1);
});
