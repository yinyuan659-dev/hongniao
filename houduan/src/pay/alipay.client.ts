import { createPrivateKey, createPublicKey, X509Certificate } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AlipaySdk } from 'alipay-sdk';
import { bjTime, fenToYuan, parseBjTime, PayChannel, yuanToFen } from './pay.rules';

/**
 * 支付宝（证书方式）的一层薄封装：只管「拼付款地址、验通知的签名、查单、关单、退款、查退款」，不碰数据库。
 * 用官方的 alipay-sdk（4.14.0）。它在证书方式下自己算证书序列号、从支付宝公钥证书里取公钥；
 * 根证书文件里有国密证书，SDK 算根证书序列号时会跳过（只算 RSA 签名的那几张），本机验证过：scripts/alipay-cert-try.ts。
 *
 * 私钥和三个证书放在一个目录里（不进仓库、不进镜像，服务器上从容器外面只读挂进来）：
 *   app-private-key.txt                 应用私钥（密钥工具生成的那一串；本机那个中文名的文件也认）
 *   appCertPublicKey_<AppID>.crt        应用公钥证书
 *   alipayCertPublicKey_RSA2.crt        支付宝公钥证书
 *   alipayRootCert.crt                  支付宝根证书
 *
 * 两处容易错的：
 *   1. 时间：SDK 默认用机器的本地时间当 timestamp，容器里是 UTC，会差 8 小时 → 每次请求都自己传北京时间。
 *   2. 通知验签：用 checkNotifySignV2（不再做一次 URL 解码）。express 已经解过一次了，再解一次碰到 % 会出错。
 */

export interface AlipayOptions {
  appId: string;
  /** 放私钥和证书的目录 */
  certDir: string;
  /** 收款方的商户编号（2088 开头 16 位）。核对通知里的「收款方」用；空 = 用应用公钥证书上写的那个 */
  sellerId: string;
  gateway?: string;
  timeoutMs?: number;
}

/** 一张证书给人看的几样（都是公开信息） */
export interface CertInfo {
  subject: string;
  issuer: string;
  notAfter: Date;
}

/** 查单的结果 */
export interface AlipayTrade {
  /** paid 付了 | wait 等付款 | closed 交易关了（没付超时，或者全额退了）| none 支付宝那边没有这笔（用户没打开过收银台）| unknown 没问出来 */
  state: 'paid' | 'wait' | 'closed' | 'none' | 'unknown';
  tradeNo: string;
  /** 交易金额（分）；没问出来是 -1 */
  totalFen: number;
  buyerId: string;
  paidAt: Date | null;
  /** 没问出来 / 出错时的说明（支付宝的错误码或者异常信息），给后台看 */
  note: string;
}

export type AlipayAnswer = { state: 'ok' | 'fail' | 'unknown'; note: string };

/** 目录里找文件：先找固定的名字，没有再按样子找（本机用密钥工具原样生成的那个目录） */
function pick(dir: string, exact: string[], like: RegExp): string {
  for (const n of exact) if (existsSync(join(dir, n))) return join(dir, n);
  const hit = readdirSync(dir).filter((n) => like.test(n));
  if (hit.length === 1) return join(dir, hit[0]);
  throw new Error(`支付宝证书目录里找不到 ${exact[0]}（${hit.length ? '有多个长得像的文件' : '没有这个文件'}）`);
}

/**
 * 读应用私钥：去掉文件头的 BOM、「-----BEGIN…」那两行和所有空白，只留中间那一串。
 * 密钥工具 2.0.3 生成的是 PKCS8；万一是 PKCS1 也认。返回 PKCS8 的那一串（给 SDK）和对应的公钥（核对和证书是不是一对）。
 * 出错的提示里不带私钥的任何内容。
 */
function readPrivateKey(file: string): { pkcs8: string; publicDer: Buffer } {
  const body = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => !l.includes('-----')).join('').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]{200,}={0,2}$/.test(body)) throw new Error('应用私钥文件的内容不是一串 Base64');
  const der = Buffer.from(body, 'base64');
  let key;
  try {
    key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  } catch {
    try {
      key = createPrivateKey({ key: der, format: 'der', type: 'pkcs1' });
    } catch {
      throw new Error('应用私钥解析不了（既不是 PKCS8 也不是 PKCS1）');
    }
  }
  if (key.asymmetricKeyType !== 'rsa') throw new Error('应用私钥不是 RSA 的');
  return {
    pkcs8: (key.export({ format: 'der', type: 'pkcs8' }) as Buffer).toString('base64'),
    publicDer: createPublicKey(key).export({ format: 'der', type: 'spki' }) as Buffer,
  };
}

/** 一个证书文件里的第一张证书（支付宝公钥证书的文件里有两张，第一张才是它自己的） */
function firstCert(pem: string): X509Certificate {
  const m = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(pem);
  if (!m) throw new Error('证书文件里没有证书');
  return new X509Certificate(m[0]);
}

/**
 * 通知验签（单拿出来是为了本机能用一把临时的密钥测：scripts/pay-try.ts）。
 * 参数必须全是字符串：同名参数传两个、带方括号的参数名会被解析成数组 / 对象，一律不认。任何异常都当成验签不过。
 */
export function notifySignOk(sdk: Pick<AlipaySdk, 'checkNotifySignV2'>, params: Record<string, unknown>): params is Record<string, string> {
  if (!params || typeof params !== 'object' || typeof params.sign !== 'string' || !params.sign) return false;
  if (Object.values(params).some((v) => typeof v !== 'string')) return false;
  try {
    return sdk.checkNotifySignV2(params) === true;
  } catch {
    return false;
  }
}

const info = (c: X509Certificate): CertInfo => ({ subject: c.subject.replace(/\n/g, ', '), issuer: c.issuer.replace(/\n/g, ', '), notAfter: new Date(c.validTo) });

export class AlipayClient {
  readonly appId: string;
  readonly sellerId: string;
  /** 三个证书序列号（请求里带的 app_cert_sn、alipay_root_cert_sn，和支付宝公钥证书自己的） */
  readonly sn: { app: string; root: string; alipay: string };
  readonly appCert: CertInfo;
  readonly alipayCert: CertInfo;
  private readonly sdk: AlipaySdk;

  constructor(opts: AlipayOptions) {
    if (!/^\d{16}$/.test(opts.appId)) throw new Error('支付宝 AppID 不对');
    if (opts.sellerId && !/^2088\d{12}$/.test(opts.sellerId)) throw new Error('收款方编号不对（应该是 2088 开头的 16 位数字）');
    const dir = opts.certDir;
    const key = readPrivateKey(pick(dir, ['app-private-key.txt'], /私钥/));
    const appCertPem = readFileSync(pick(dir, [`appCertPublicKey_${opts.appId}.crt`, 'appCertPublicKey.crt'], /^appCertPublicKey.*\.crt$/), 'utf8');
    const alipayCertPem = readFileSync(pick(dir, ['alipayCertPublicKey_RSA2.crt'], /^alipayCertPublicKey.*\.crt$/), 'utf8');
    const rootCertPem = readFileSync(pick(dir, ['alipayRootCert.crt'], /^alipayRootCert.*\.crt$/), 'utf8');

    // 私钥和应用公钥证书必须是一对：不是的话签出来的请求支付宝一律不认，早点报出来
    const appX = firstCert(appCertPem);
    const certPub = appX.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
    if (!certPub.equals(key.publicDer)) throw new Error('应用私钥和应用公钥证书不是一对');
    this.appCert = info(appX);
    this.alipayCert = info(firstCert(alipayCertPem));

    this.appId = opts.appId;
    // 收款方编号：没单独配的话用应用公钥证书上写的那个（证书的 CN 就是这个应用所属商户的编号）
    this.sellerId = opts.sellerId || /(?:^|\n)CN=(2088\d{12})$/.exec(appX.subject)?.[1] || '';
    this.sdk = new AlipaySdk({
      appId: opts.appId,
      privateKey: key.pkcs8,
      keyType: 'PKCS8',
      appCertContent: appCertPem,
      alipayPublicCertContent: alipayCertPem,
      alipayRootCertContent: rootCertPem,
      gateway: opts.gateway || 'https://openapi.alipay.com/gateway.do',
      timeout: opts.timeoutMs ?? 8000,
    });
    const c = this.sdk.config;
    this.sn = { app: String(c.appCertSn ?? ''), root: String(c.alipayRootCertSn ?? ''), alipay: String(c.alipayCertSn ?? '') };
    if (!/^[0-9a-f]{32}$/.test(this.sn.app) || !/^[0-9a-f]{32}(_[0-9a-f]{32})*$/.test(this.sn.root)) throw new Error('证书序列号没算出来');
  }

  /**
   * 拼一条付款地址（只在本机签名，不发请求）：页面拿到以后整页跳过去。
   * 电脑 → 电脑网站支付；手机浏览器 → 手机网站支付。expireAt 到了支付宝那边就不让付了（和我们自己的关单时间是同一个）。
   */
  payUrl(channel: PayChannel, o: { orderNo: string; amountFen: number; subject: string; expireAt: Date; notifyUrl: string; returnUrl: string; quitUrl?: string }, now: Date = new Date()): string {
    const pc = channel === 'alipay_pc';
    const biz: Record<string, string> = {
      out_trade_no: o.orderNo,
      total_amount: fenToYuan(o.amountFen),
      subject: o.subject,
      product_code: pc ? 'FAST_INSTANT_TRADE_PAY' : 'QUICK_WAP_WAY',
      time_expire: bjTime(o.expireAt),
    };
    // 手机网站支付：用户在收银台点「返回」时回到哪
    if (!pc && o.quitUrl) biz.quit_url = o.quitUrl;
    return this.sdk.pageExec(pc ? 'alipay.trade.page.pay' : 'alipay.trade.wap.pay', 'GET', {
      timestamp: bjTime(now),
      notifyUrl: o.notifyUrl,
      returnUrl: o.returnUrl,
      bizContent: biz,
    });
  }

  /** 通知的签名对不对（用支付宝公钥证书里的公钥）。参数必须全是字符串，有一个不是就不认 */
  verifyNotify(params: Record<string, unknown>): params is Record<string, string> {
    return notifySignOk(this.sdk, params);
  }

  /** 调一个返回 JSON 的接口。支付宝的回答验过签才算数；网络不通、验签不过都算「没问出来」，不抛出去 */
  private async call(method: string, biz: Record<string, string>): Promise<{ ok: true; r: Record<string, any> } | { ok: false; note: string }> {
    try {
      const r = (await this.sdk.exec(method, { timestamp: bjTime(new Date()), bizContent: biz }, { validateSign: true })) as Record<string, any>;
      if (!r || typeof r !== 'object') return { ok: false, note: '支付宝的回答看不懂' };
      return { ok: true, r };
    } catch (e) {
      return { ok: false, note: String((e as Error)?.message ?? e).replace(/\s+/g, ' ').slice(0, 180) };
    }
  }

  private static err(r: Record<string, any>): string {
    return `${r.code ?? ''} ${r.subCode ?? ''} ${r.subMsg ?? r.msg ?? ''}`.trim().slice(0, 180);
  }

  /** 查单（alipay.trade.query） */
  async query(orderNo: string): Promise<AlipayTrade> {
    const none: AlipayTrade = { state: 'unknown', tradeNo: '', totalFen: -1, buyerId: '', paidAt: null, note: '' };
    const a = await this.call('alipay.trade.query', { out_trade_no: orderNo });
    if (!a.ok) return { ...none, note: a.note };
    const r = a.r;
    if (r.code === '40004' && r.subCode === 'ACQ.TRADE_NOT_EXIST') return { ...none, state: 'none', note: r.subCode };
    if (r.code !== '10000') return { ...none, note: AlipayClient.err(r) };
    if (r.outTradeNo !== orderNo) return { ...none, note: '支付宝回的订单号对不上' };
    const st = String(r.tradeStatus ?? '');
    const state = st === 'TRADE_SUCCESS' || st === 'TRADE_FINISHED' ? 'paid' : st === 'WAIT_BUYER_PAY' ? 'wait' : st === 'TRADE_CLOSED' ? 'closed' : 'unknown';
    return {
      state,
      tradeNo: String(r.tradeNo ?? '').slice(0, 64),
      totalFen: yuanToFen(r.totalAmount) ?? -1,
      buyerId: String(r.buyerUserId ?? r.buyerOpenId ?? '').slice(0, 64),
      paidAt: parseBjTime(r.sendPayDate),
      note: state === 'unknown' ? `不认识的交易状态 ${st.slice(0, 30)}` : st,
    };
  }

  /** 关单（alipay.trade.close）。支付宝那边没有这笔也算关了；返回 fail 多半是已经付了，调用方要再查一次 */
  async close(orderNo: string): Promise<AlipayAnswer> {
    const a = await this.call('alipay.trade.close', { out_trade_no: orderNo });
    if (!a.ok) return { state: 'unknown', note: a.note };
    const r = a.r;
    if (r.code === '10000') return { state: 'ok', note: '' };
    if (r.code === '40004' && r.subCode === 'ACQ.TRADE_NOT_EXIST') return { state: 'ok', note: r.subCode };
    if (r.code === '40004' && r.subCode !== 'ACQ.SYSTEM_ERROR') return { state: 'fail', note: AlipayClient.err(r) };
    return { state: 'unknown', note: AlipayClient.err(r) };
  }

  /**
   * 退款（alipay.trade.refund）。同一个 refundNo 重复调不会多退。
   * 支付宝的规矩：只有 fund_change = Y 才是「这一次真的退了」；别的情况（N、系统错误、网络不通）都要再用 refundQuery 问一次才算数。
   * fail = 支付宝明确拒绝了（没权限、参数不对、余额不够、交易不能退…），钱没动。
   */
  async refund(orderNo: string, refundNo: string, fen: number, reason: string): Promise<AlipayAnswer> {
    const a = await this.call('alipay.trade.refund', { out_trade_no: orderNo, out_request_no: refundNo, refund_amount: fenToYuan(fen), refund_reason: reason.slice(0, 80) });
    if (!a.ok) return { state: 'unknown', note: a.note };
    const r = a.r;
    if (r.code === '10000') return r.fundChange === 'Y' ? { state: 'ok', note: '' } : { state: 'unknown', note: `fund_change=${String(r.fundChange ?? '').slice(0, 4)}` };
    if ((r.code === '40004' && r.subCode !== 'ACQ.SYSTEM_ERROR') || r.code === '40002' || r.code === '40006') return { state: 'fail', note: AlipayClient.err(r) };
    return { state: 'unknown', note: AlipayClient.err(r) };
  }

  /**
   * 查一笔退款退没退成（alipay.trade.fastpay.refund.query）。
   * ok = 支付宝说退成了且金额一致；fail = 支付宝明确说没有这笔退款（没收到，或者没退成）；unknown = 没问出来。
   */
  async refundQuery(orderNo: string, refundNo: string, fen: number): Promise<AlipayAnswer> {
    const a = await this.call('alipay.trade.fastpay.refund.query', { out_trade_no: orderNo, out_request_no: refundNo });
    if (!a.ok) return { state: 'unknown', note: a.note };
    const r = a.r;
    if (r.code !== '10000') return { state: 'unknown', note: AlipayClient.err(r) };
    if (r.refundStatus === 'REFUND_SUCCESS') {
      return yuanToFen(r.refundAmount) === fen ? { state: 'ok', note: '' } : { state: 'unknown', note: `支付宝退的金额对不上（${String(r.refundAmount).slice(0, 12)}）` };
    }
    // 文档：没返回 refund_status = 退款请求没收到，或者没退成
    if (r.refundStatus === undefined || r.refundStatus === '') return { state: 'fail', note: '支付宝那边没有这笔退款' };
    return { state: 'unknown', note: `refund_status=${String(r.refundStatus).slice(0, 30)}` };
  }
}
