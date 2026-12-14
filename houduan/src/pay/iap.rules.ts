import { createHash, verify as cryptoVerify, X509Certificate } from 'crypto';
import { MICRO_PER_FEN, TOPUP_AMOUNTS } from './pay.rules';
import { THANKS_IAP_TEST_YUAN, THANKS_IAP_YUAN } from '../marry/marry.rules';

/**
 * iPhone 上充牵豆走苹果内购（App Store 的规定：App 里用的虚拟东西只能用内购买）。这里是纯规矩（不碰数据库、不联网），
 * 本机能直接测：scripts/iap-try.ts（测试用的假证书链是 deploy/iap_fixture.py 造的）。
 *
 * 用户 2026-12-09 定的：
 *   - **iPhone 上也是 1 元 = 1 牵豆，和安卓、网页一致**（23:35 定的：「ios 也按照 1 元等于 1 豆，费用我来调即可，二边一致即可」。
 *     之前选过「iPhone 上少给豆（0.7）」，已作废）。苹果抽的那部分怎么消化由他自己调各项收费，这里不管。
 *   - 手机推送、App 里调苹果购买的那段（StoreKit 2）由 Mac 那边做；服务器这一半在这里。
 *
 * 怎么走：
 *   1. App 向服务器要「这个账号的编号」（iapAccountToken，一个固定的 UUID）和商品列表；
 *   2. App 调苹果购买，带上那个编号（StoreKit 2 的 appAccountToken）；付完苹果给 App 一张**带苹果签名的交易凭证**（JWS）；
 *   3. App 把凭证交给服务器。服务器核对：签名真的是苹果的（verifyAppleJws）、是我们这个 App、是我们的商品、是这个账号买的、
 *      没被退款、这笔交易没入过账（checkIapTransaction）→ 加牵豆；
 *   4. 服务器说入账了，App 才告诉苹果「这笔交付完了」。没交付完的，下次打开 App 苹果会再给一遍，服务器按交易号认出来不会多加。
 *
 * **没有退款**（用户 2026-12-09 23:16 定：「用户没有退款这个说法，冲了就不退了」）：我们不提供退款，也不接苹果的退款通知、不扣回牵豆。
 * 用户自己去找苹果申请退款，苹果批不批我们管不了；万一苹果给退了，那几颗豆就留在他账上（这里不处理）。
 * 交上来的凭证如果已经标着「被苹果退过」，不给入账（checkIapTransaction 里那一条留着：没入账的不该再入）。
 *
 * 核对签名不用联网、也不用苹果给的密钥：凭证里带着三张证书（苹果的根证书 → 中间证书 → 签这张凭证的证书），
 * 认准根证书是「Apple Root CA - G3」（指纹写死在下面），一级一级验下来就行。
 */

/** 我们 App 在苹果那边的包名 */
export const IAP_BUNDLE_ID = 'com.wh.hongniang';
/** 苹果内购的单在 pay_order.channel、pay_notify.channel 里写的是这个 */
export const IAP_CHANNEL = 'apple_iap';
/** iPhone 上 1 元给多少牵豆（微元）：1 牵豆，和支付宝充值一样（MICRO_PER_FEN × 100） */
export const IAP_MICRO_PER_YUAN = MICRO_PER_FEN * 100;
/**
 * 「Apple Root CA - G3」的 SHA-256 指纹（ECDSA 384 位，2039-04-30 到期）。凭证里带的根证书必须是它。
 * **2026-12-09 核对过**：和苹果官方「受信任的根证书列表」（https://support.apple.com/en-us/105116，表里 Apple Root CA - G3 那一行）
 * 写的 `63 34 3A BF B8 9A 6A 03 EB B5 7E 9B 3F 5F A7 BE 7C 4F 5C 75 6F 30 17 B3 A8 C4 88 C3 65 3E 91 79` 一字不差。
 * （直接下证书文件 https://www.apple.com/certificateauthority/AppleRootCA-G3.cer 来算没成功：开发电脑连不上，服务器上苹果回 403。）
 */
export const APPLE_ROOT_G3_SHA256 = '63343ABFB89A6A03EBB57E9B3F5FA7BE7C4F5C756F3017B3A8C488C3653E9179';
/** 苹果给证书加的两个标记：签凭证的那张证书（App Store 收据签名）、中间证书（Apple Worldwide Developer Relations） */
const OID_LEAF = Buffer.from('060a2a864886f76364060b01', 'hex'); // 1.2.840.113635.100.6.11.1
const OID_INTERMEDIATE = Buffer.from('060a2a864886f76364060201', 'hex'); // 1.2.840.113635.100.6.2.1

export interface IapProduct {
  /** 苹果后台里的商品编号 */
  id: string;
  /** 卖多少元（苹果后台里要选同样的价格） */
  yuan: number;
  fen: number;
  /** 到账多少牵豆（微元） */
  micro: number;
  /** beans = a top-up (credits beans) | thanks = a thank-you payment ("谢媒", src/marry/): no beans, an order of its own */
  kind: 'beans' | 'thanks';
}
/** 六档商品：编号是「包名.beans.多少元」，都是「消耗型」。苹果后台要照这个建 */
export const IAP_PRODUCTS: IapProduct[] = TOPUP_AMOUNTS.map((yuan) => ({
  id: `${IAP_BUNDLE_ID}.beans.${yuan}`, yuan, fen: yuan * 100, micro: yuan * IAP_MICRO_PER_YUAN, kind: 'beans',
}));
/**
 * Thank-you payments in the iPhone App (2026-12-14): Apple has no "type an amount", so each amount is a consumable product,
 * "bundle id.thanks.<yuan>": 520 / 1048 / 1599 / 1999 / 7499 (the CNY price points Apple offers; the products exist in App Store
 * Connect with exactly these ids and prices). What the server books for a purchase is the amount in the product id.
 */
// The temporary test amount(s) come first: the list is shown smallest first
export const IAP_THANKS_PRODUCTS: IapProduct[] = [...THANKS_IAP_TEST_YUAN, ...THANKS_IAP_YUAN].map((yuan) => ({
  id: `${IAP_BUNDLE_ID}.thanks.${yuan}`, yuan, fen: yuan * 100, micro: 0, kind: 'thanks',
}));
export const iapProduct = (id: unknown): IapProduct | null => [...IAP_PRODUCTS, ...IAP_THANKS_PRODUCTS].find((p) => p.id === id) ?? null;
/** 「1」「5」「100」这样写到账多少牵豆（不是整数时最多两位小数） */
export const microToBeans = (micro: number): string => String(Number((micro / (MICRO_PER_FEN * 100)).toFixed(2)));

/**
 * 每个账号一个固定的编号（UUID 的样子，小写）。App 购买时带给苹果，苹果原样写进凭证里；
 * 服务器靠它认「这张凭证是这个账号买的」——别人拿到这张凭证交上来，编号对不上，不给入账。
 * 由账号 id 和服务器的密钥算出来，不用存；别人算不出来。
 */
export function iapAccountToken(userId: bigint | string, secret: string): string {
  const h = createHash('sha256').update(`iap-account:${userId}:${secret}`).digest();
  h[6] = (h[6] & 0x0f) | 0x40; // 写成第 4 版 UUID 的样子（苹果只认 UUID）
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

const b64u = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const fp = (s: string) => s.replace(/[^0-9a-f]/gi, '').toUpperCase();

export type JwsResult = { ok: true; payload: Record<string, unknown> } | { ok: false; why: string };

/**
 * 核对一张苹果签名的 JWS（交易凭证就是这种）。只有签名确实出自苹果才返回里面的内容。
 * roots：认哪几张根证书（SHA-256 指纹）。线上只有 APPLE_ROOT_G3_SHA256；测试时换成假证书链的根。
 */
export function verifyAppleJws(jws: unknown, opts: { roots?: string[]; now?: Date; /** longest accepted input; a server notification wraps a whole transaction and is longer */ maxLen?: number } = {}): JwsResult {
  const no = (why: string): JwsResult => ({ ok: false, why });
  if (typeof jws !== 'string' || jws.length > (opts.maxLen ?? 20_000)) return no('凭证不对');
  const parts = jws.split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return no('凭证不对');
  let header: { alg?: unknown; x5c?: unknown };
  try {
    header = JSON.parse(b64u(parts[0]).toString('utf8'));
  } catch {
    return no('凭证不对');
  }
  // 只认 ES256。alg 写成 none / HS256 之类的一律不认（那是伪造凭证的老办法）
  if (header.alg !== 'ES256') return no('签名方式不对');
  const x5c = Array.isArray(header.x5c) ? header.x5c : [];
  if (x5c.length !== 3 || x5c.some((c) => typeof c !== 'string')) return no('凭证里没有带齐三张证书');
  let leaf: X509Certificate, mid: X509Certificate, root: X509Certificate;
  try {
    [leaf, mid, root] = (x5c as string[]).map((c) => new X509Certificate(Buffer.from(c, 'base64')));
  } catch {
    return no('凭证里的证书读不出来');
  }
  const roots = (opts.roots ?? [APPLE_ROOT_G3_SHA256]).map(fp);
  if (!roots.includes(fp(root.fingerprint256))) return no('根证书不是苹果的');
  try {
    if (!root.verify(root.publicKey) || !mid.checkIssued(root) || !mid.verify(root.publicKey) || !leaf.checkIssued(mid) || !leaf.verify(mid.publicKey)) return no('证书一级一级对不上');
  } catch {
    return no('证书一级一级对不上');
  }
  const now = (opts.now ?? new Date()).getTime();
  for (const c of [leaf, mid, root]) {
    if (now < new Date(c.validFrom).getTime() || now > new Date(c.validTo).getTime()) return no('证书不在有效期里');
  }
  if (!leaf.raw.includes(OID_LEAF) || !mid.raw.includes(OID_INTERMEDIATE)) return no('证书不是用来签 App Store 凭证的');
  let good = false;
  try {
    const sig = b64u(parts[2]);
    good = sig.length === 64 && cryptoVerify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key: leaf.publicKey, dsaEncoding: 'ieee-p1363' }, sig);
  } catch {
    good = false;
  }
  if (!good) return no('签名不对');
  try {
    const payload = JSON.parse(b64u(parts[1]).toString('utf8'));
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? { ok: true, payload } : no('凭证内容不对');
  } catch {
    return no('凭证内容不对');
  }
}

export type IapEnv = 'Production' | 'Sandbox';
/**
 * 不给入账的是哪一种（给程序看的；why 是给人看的话）：
 * bundle 不是这个 App | product 不是我们的商品 | type 不是消耗型 | txn 交易号不对 | account 不是这个账号买的
 * | refunded 已经被苹果退款 | env 环境不认识 | sandbox 沙盒的购买、这个账号没开 | quantity 数量不对
 */
export type IapRejectCode = 'bundle' | 'product' | 'type' | 'txn' | 'account' | 'refunded' | 'env' | 'sandbox' | 'quantity';
export type IapVerdict =
  | { act: 'credit'; transactionId: string; product: IapProduct; quantity: number; env: IapEnv; purchasedAt: Date | null }
  | { act: 'reject'; why: string; code: IapRejectCode };

/**
 * 一笔苹果交易在 pay_order 里的订单号：A + P（正式）/ S（沙盒）+ 苹果的交易号。
 * **不是随机的，是由交易号直接算出来的**——pay_order.order_no 是唯一的，同一笔交易第二次来建单会撞唯一键，建不出第二张。
 * （支付宝的订单号是 P 开头、后面 12 位时间 + 12 位随机，和这个不会撞；不登录就能查的 /pay/result 只认 P 开头的那种，查不到苹果的单。）
 * 正式和沙盒的交易号是两套，分开写免得万一撞号。order_no 最长 32 位，所以交易号最长认 30 位（现在苹果的是十几位）。
 */
export const iapOrderNo = (env: IapEnv, transactionId: string): string => `A${env === 'Sandbox' ? 'S' : 'P'}${transactionId}`;
/** 订单号是不是苹果内购的；是的话是哪个环境 */
export function iapEnvOfOrderNo(orderNo: unknown): IapEnv | null {
  const m = typeof orderNo === 'string' ? /^A([PS])\d{1,30}$/.exec(orderNo) : null;
  return m ? (m[1] === 'S' ? 'Sandbox' : 'Production') : null;
}
/** 内购入账在牵豆流水（ai_ledger）里的幂等键：同一笔交易只加一次。正式的是 iap:交易号，沙盒的是 iap:sandbox:交易号 */
export const iapCreditKey = (env: IapEnv, transactionId: string): string => (env === 'Sandbox' ? `iap:sandbox:${transactionId}` : `iap:${transactionId}`);

/**
 * 签名已经核对过的交易内容，能不能给这个账号入账。
 * ctx.accountToken = 这个账号的编号（iapAccountToken）；ctx.allowSandbox = 这个账号能不能用「沙盒」里的购买入账
 * （沙盒 = 不花真钱的测试购买：苹果的审核员、TestFlight 的测试用户、开发时都是它。只给后台指定的账号开，不然测试用户能白拿牵豆）。
 */
export function checkIapTransaction(p: Record<string, unknown>, ctx: { accountToken: string; allowSandbox: boolean; bundleId?: string }): IapVerdict {
  const no = (code: IapRejectCode, why: string): IapVerdict => ({ act: 'reject', why, code });
  const str = (k: string) => (typeof p[k] === 'string' ? (p[k] as string) : '');
  if (str('bundleId') !== (ctx.bundleId ?? IAP_BUNDLE_ID)) return no('bundle', '不是这个 App 的购买');
  const product = iapProduct(p.productId);
  if (!product) return no('product', '不是我们卖的东西');
  if (str('type') && str('type') !== 'Consumable') return no('type', '商品的类型不对');
  const transactionId = str('transactionId');
  // 最长 30 位：订单号是 A + P/S + 交易号，order_no 那一列最长 32 位（见 iapOrderNo）
  if (!/^\d{1,30}$/.test(transactionId)) return no('txn', '交易号不对');
  if (str('appAccountToken').toLowerCase() !== ctx.accountToken.toLowerCase()) return no('account', '这笔购买不是这个账号的');
  if (p.revocationDate !== undefined && p.revocationDate !== null) return no('refunded', '这笔购买已经被苹果退款了');
  const env = str('environment');
  if (env !== 'Production' && env !== 'Sandbox') return no('env', '购买的环境不对');
  if (env === 'Sandbox' && !ctx.allowSandbox) return no('sandbox', '这是测试环境里的购买，不能入账');
  const q = p.quantity === undefined ? 1 : Number(p.quantity);
  if (!Number.isInteger(q) || q < 1 || q > 10) return no('quantity', '数量不对');
  const at = typeof p.purchaseDate === 'number' && Number.isFinite(p.purchaseDate) ? new Date(p.purchaseDate) : null;
  return { act: 'credit', transactionId, product, quantity: q, env, purchasedAt: at };
}