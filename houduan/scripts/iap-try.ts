/**
 * 本机不联网、不连数据库，核对 iPhone 内购的规矩（src/pay/iap.rules.ts）：
 * 商品和到账多少、每个账号的编号、苹果签名的凭证怎么验、验过的交易能不能入账。（没有退款：充了就不退，不接苹果的退款通知。）
 * 凭证是 deploy/iap_fixture.py 用一条假的证书链签的（先跑它：python deploy/iap_fixture.py）。
 * 真的苹果凭证只有 App 里真买一次才拿得到——那要等 Mac 那边把购买做出来，在沙盒里测。
 *
 * 用法（PowerShell）：cd houduan; npx ts-node -T scripts/iap-try.ts
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  APPLE_ROOT_G3_SHA256, checkIapTransaction, IAP_BUNDLE_ID, IAP_PRODUCTS, iapAccountToken, iapProduct, microToBeans, verifyAppleJws,
} from '../src/pay/iap.rules';

let failed = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  if (!cond) failed++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}${!cond && detail !== undefined ? `  ← ${JSON.stringify(detail)}` : ''}`);
}
const F = JSON.parse(readFileSync(join(__dirname, 'iap-fixture.json'), 'utf8')) as { root: string; otherRoot: string; token: string; cases: Record<string, string> };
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
ok(judge('badTxnId') === '交易号不对', '交易号不是数字 → 不认');

console.log(failed ? `\n有 ${failed} 项不对` : '\n全部通过');
process.exit(failed ? 1 : 0);
