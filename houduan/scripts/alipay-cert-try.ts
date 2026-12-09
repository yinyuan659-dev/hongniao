/**
 * 第 0 步：在本机验证官方 alipay-sdk 认不认我们这一套（证书方式、PKCS8 私钥、根证书里带国密证书），**不联网、不调支付宝**
 * （本机的 IP 不在支付宝的白名单里）。用的是真的私钥和三个证书，只输出「对 / 不对」、证书序列号和证书上的公开信息，不输出私钥。
 *
 * 核对四样：
 *   1. 私钥读得进来，和应用公钥证书是一对（AlipayClient 构造时就查）。
 *   2. 三个证书序列号：SDK 算的，和这里用 Node 自带的办法（crypto.X509Certificate + 自己读 DER 里的签名算法）另算的一样。
 *      根证书文件里有国密（SM2）证书，按支付宝的规矩只算 RSA 签名的那几张。
 *   3. SDK 拼出来的付款地址（电脑、手机各一条）：拿应用公钥证书里的公钥验签名能过；该带的参数都带了；时间是北京时间。
 *   4. 通知验签：瞎编的签名不认、不是字符串的参数不认、不会抛异常。
 *      （真通知的验签要等服务器上真付一笔才验得到——本机造不出支付宝的签名。）
 *
 * 用法（PowerShell）：
 *   cd houduan
 *   $env:ALIPAY_CERT_DIR='E:\hongniao\paytools\zfb\证书20261209140211'
 *   npx ts-node -T scripts/alipay-cert-try.ts
 */
import { createHash, createVerify, X509Certificate } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AlipayClient } from '../src/pay/alipay.client';
import { bjTime } from '../src/pay/pay.rules';

const APP_ID = process.env.ALIPAY_APP_ID || '2021007130641669';
const DIR = process.env.ALIPAY_CERT_DIR || '';

let failed = 0;
function ok(cond: boolean, label: string) {
  if (!cond) failed++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}`);
}

// ---------- 用 Node 自带的办法另算一遍证书序列号 ----------

/** 读一个 DER 元素的头：返回内容从哪开始、多长 */
function derHead(buf: Buffer, at: number): { start: number; len: number } {
  let len = buf[at + 1];
  let start = at + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[start + i];
    start += n;
  }
  return { start, len };
}

/** 证书的签名算法（OID，点分的样子）：Certificate ::= SEQUENCE { tbsCertificate, signatureAlgorithm SEQUENCE { OID … }, … } */
function sigOid(raw: Buffer): string {
  const outer = derHead(raw, 0);
  const tbs = derHead(raw, outer.start);
  const alg = derHead(raw, tbs.start + tbs.len);
  const oid = derHead(raw, alg.start);
  const b = raw.subarray(oid.start, oid.start + oid.len);
  const parts = [Math.floor(b[0] / 40), b[0] % 40];
  let v = 0;
  for (let i = 1; i < b.length; i++) {
    v = v * 128 + (b[i] & 0x7f);
    if (!(b[i] & 0x80)) {
      parts.push(v);
      v = 0;
    }
  }
  return parts.join('.');
}

/** 支付宝的算法：md5(签发者的名字 + 十进制的证书序号)。名字是倒过来的顺序（CN 在最前），逗号隔开 */
function snOf(c: X509Certificate): string {
  const name = c.issuer.split('\n').reverse().join(',');
  return createHash('md5').update(name + BigInt('0x' + c.serialNumber).toString(10), 'utf8').digest('hex');
}

function certsIn(file: string): X509Certificate[] {
  const pem = readFileSync(file, 'utf8');
  return (pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []).map((p) => new X509Certificate(p));
}

function main() {
  if (!DIR) {
    console.log('先设 ALIPAY_CERT_DIR（放私钥和三个证书的目录），用法见文件头');
    process.exit(2);
  }
  const names = readdirSync(DIR);
  const find = (re: RegExp) => join(DIR, names.find((n) => re.test(n)) ?? '没有这个文件');

  console.log('一、读私钥和证书，建 SDK');
  let client: AlipayClient;
  try {
    client = new AlipayClient({ appId: APP_ID, certDir: DIR, sellerId: '' });
    ok(true, '私钥读进来了（PKCS8），和应用公钥证书是一对，SDK 建起来了');
  } catch (e) {
    ok(false, `没建起来：${(e as Error).message}`);
    process.exit(1);
  }
  console.log(`    应用公钥证书：${client.appCert.subject}`);
  console.log(`      签发者 ${client.appCert.issuer}；到期 ${bjTime(client.appCert.notAfter)}`);
  console.log(`    支付宝公钥证书：${client.alipayCert.subject}`);
  console.log(`      签发者 ${client.alipayCert.issuer}；到期 ${bjTime(client.alipayCert.notAfter)}`);
  ok(client.appCert.notAfter.getTime() > Date.now() && client.alipayCert.notAfter.getTime() > Date.now(), '两张证书都没过期');

  console.log('二、证书序列号：SDK 算的 和 Node 自带的办法另算的');
  const appX = certsIn(find(/^appCertPublicKey.*\.crt$/));
  const aliX = certsIn(find(/^alipayCertPublicKey.*\.crt$/));
  const rootX = certsIn(find(/^alipayRootCert.*\.crt$/));
  console.log(`    应用公钥证书文件里 ${appX.length} 张，支付宝公钥证书文件里 ${aliX.length} 张，根证书文件里 ${rootX.length} 张`);
  const rootOids = rootX.map((c) => sigOid(c.raw));
  rootOids.forEach((o, i) => console.log(`      根证书第 ${i + 1} 张：签名算法 ${o}${o.startsWith('1.2.840.113549.1.1') ? '（RSA，算进去）' : '（不是 RSA，跳过）'}；${rootX[i].subject.split('\n').pop()}`));
  const mineRoot = rootX.filter((_, i) => rootOids[i].startsWith('1.2.840.113549.1.1')).map(snOf).join('_');
  ok(client.sn.app === snOf(appX[0]), `app_cert_sn 一致：${client.sn.app}`);
  ok(client.sn.root === mineRoot, `alipay_root_cert_sn 一致（${mineRoot.split('_').length} 段）：${client.sn.root}`);
  ok(client.sn.alipay === snOf(aliX[0]), `支付宝公钥证书的序列号一致：${client.sn.alipay}`);
  ok(rootOids.some((o) => !o.startsWith('1.2.840.113549.1.1')), '根证书文件里确实有不是 RSA 的证书（国密），SDK 没有因为它出错');

  console.log('三、付款地址：拿应用公钥证书验签名');
  const now = new Date();
  const expireAt = new Date(now.getTime() + 15 * 60_000);
  for (const [channel, method, product] of [['alipay_pc', 'alipay.trade.page.pay', 'FAST_INSTANT_TRADE_PAY'], ['alipay_wap', 'alipay.trade.wap.pay', 'QUICK_WAP_WAY']] as const) {
    const url = new URL(client.payUrl(channel, {
      orderNo: 'P261209181500TESTTEST0001', amountFen: 100, subject: '一线牵 牵豆充值 1 元', expireAt,
      notifyUrl: 'https://gphnai.com/api/pay/alipay/notify', returnUrl: 'https://gphnai.com/pay-return.html', quitUrl: 'https://gphnai.com/pay-return.html',
    }, now));
    const p: Record<string, string> = {};
    url.searchParams.forEach((v, k) => (p[k] = v));
    const sign = p.sign;
    delete p.sign;
    const content = Object.keys(p).sort().map((k) => `${k}=${p[k]}`).join('&');
    const good = createVerify('RSA-SHA256').update(content, 'utf8').verify(appX[0].publicKey, sign ?? '', 'base64');
    ok(good, `${channel}：签名验得过（${Object.keys(p).length} 个参数参与签名）`);
    ok(url.origin + url.pathname === 'https://openapi.alipay.com/gateway.do', `${channel}：发往支付宝的正式网关`);
    ok(p.method === method && p.app_id === APP_ID && p.sign_type === 'RSA2' && p.charset === 'utf-8', `${channel}：method / app_id / sign_type / charset 对`);
    ok(p.app_cert_sn === client.sn.app && p.alipay_root_cert_sn === client.sn.root, `${channel}：带了两个证书序列号（证书方式）`);
    ok(p.timestamp === bjTime(now), `${channel}：timestamp 是北京时间 ${p.timestamp}`);
    ok(p.notify_url === 'https://gphnai.com/api/pay/alipay/notify' && p.return_url === 'https://gphnai.com/pay-return.html', `${channel}：通知地址、跳回地址对`);
    let biz: Record<string, string> = {};
    try { biz = JSON.parse(p.biz_content); } catch { /* 下面会报 */ }
    ok(biz.out_trade_no === 'P261209181500TESTTEST0001' && biz.total_amount === '1.00' && biz.product_code === product && biz.time_expire === bjTime(expireAt) && biz.subject === '一线牵 牵豆充值 1 元',
      `${channel}：订单号、金额 1.00、产品码 ${product}、到期时间、标题都对`);
    ok(channel === 'alipay_pc' ? biz.quit_url === undefined : biz.quit_url === 'https://gphnai.com/pay-return.html', `${channel}：quit_url ${channel === 'alipay_pc' ? '没带（电脑不用）' : '带了'}`);
  }

  console.log('四、通知验签（只能验「假的不认」）');
  const fake = { app_id: APP_ID, out_trade_no: 'P261209181500TESTTEST0001', trade_status: 'TRADE_SUCCESS', total_amount: '1.00', sign_type: 'RSA2', sign: Buffer.alloc(256, 7).toString('base64') };
  ok(client.verifyNotify(fake) === false, '瞎编的签名：不认');
  ok(client.verifyNotify({ ...fake, sign: '' }) === false, '没有签名：不认');
  ok(client.verifyNotify({ ...fake, total_amount: ['1.00', '100.00'] }) === false, '参数不是字符串（同名参数传了两个）：不认');
  ok(client.verifyNotify({ ...fake, sign: '%E0%A4%A' }) === false, '签名里有坏的 % 编码：不认，也不抛异常');
  ok(client.verifyNotify(null as any) === false, '空的：不认');

  console.log(failed ? `\n有 ${failed} 项不对` : '\n全部通过');
  process.exit(failed ? 1 : 0);
}

main();
