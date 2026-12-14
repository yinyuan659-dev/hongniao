# -*- coding: utf-8 -*-
"""
造一套**假的**「苹果签名的交易凭证」给本机测试用（houduan/scripts/iap-try.ts 读它）。不联网、不碰服务器。

  python deploy/iap_fixture.py        写出 houduan/scripts/iap-fixture.json

真的凭证是苹果用自己的证书签的，我们拿不到苹果的私钥，测不了「核对签名」这段代码。所以这里自己造一条一模一样结构的证书链：
  假的根证书 → 假的中间证书（带苹果中间证书的那个标记）→ 假的签名证书（带「App Store 收据签名」的那个标记），
再用它签各种凭证：好的、被改过的、换了根的、过期的、没带标记的、标着被苹果退过的、测试环境的、别的 App 的……
测试时把「认哪张根证书」换成这条假链的根；线上认的是写死的苹果根证书指纹，这套假的在线上一张都过不了（iap-try.ts 里有一条专门测这个）。

私钥只在这个脚本跑的时候在内存里，不写到任何文件里。写出去的只有证书和签好的凭证。
"""
import base64, datetime, io, json, os, sys
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.x509.oid import NameOID

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(os.path.dirname(HERE), 'houduan', 'scripts', 'iap-fixture.json')
OID_LEAF = x509.ObjectIdentifier('1.2.840.113635.100.6.11.1')
OID_MID = x509.ObjectIdentifier('1.2.840.113635.100.6.2.1')
NOW = datetime.datetime.now(datetime.timezone.utc)
DAY = datetime.timedelta(days=1)
BUNDLE = 'com.wh.hongniang'
# 测试里的那个账号、算账号编号用的密钥（都是随便写的，只在本机测试里用）
USER_ID = '1001'
SECRET = 'iap-try-secret-only-for-local-tests'


def account_token(user_id, secret):
    """和 houduan/src/pay/iap.rules.ts 的 iapAccountToken 是同一个算法（iap-try.ts 里会核对两边算出来一样）"""
    import hashlib
    h = bytearray(hashlib.sha256(('iap-account:%s:%s' % (user_id, secret)).encode()).digest())
    h[6] = (h[6] & 0x0f) | 0x40
    h[8] = (h[8] & 0x3f) | 0x80
    x = bytes(h[:16]).hex()
    return '%s-%s-%s-%s-%s' % (x[:8], x[8:12], x[12:16], x[16:20], x[20:])


TOKEN = account_token(USER_ID, SECRET)      # 测试里「这个账号的编号」


def b64u(b):
    return base64.urlsafe_b64encode(b).rstrip(b'=').decode()


def cert(subject, key, issuer_name, issuer_key, ca, oid=None, not_before=None, not_after=None):
    b = (x509.CertificateBuilder()
         .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, subject)]))
         .issuer_name(issuer_name)
         .public_key(key.public_key())
         .serial_number(x509.random_serial_number())
         .not_valid_before(not_before or NOW - DAY)
         .not_valid_after(not_after or NOW + 3650 * DAY)
         .add_extension(x509.BasicConstraints(ca=ca, path_length=None), critical=True))
    if oid is not None:
        b = b.add_extension(x509.UnrecognizedExtension(oid, b'\x05\x00'), critical=False)
    return b.sign(issuer_key, hashes.SHA256())


class Chain:
    """一条假的证书链：根 → 中间 → 签名证书"""

    def __init__(self, name, leaf_oid=True, mid_oid=True, leaf_expired=False):
        self.root_key, self.mid_key, self.leaf_key = (ec.generate_private_key(ec.SECP256R1()) for _ in range(3))
        root_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'FAKE Root for tests - ' + name)])
        self.root = cert('FAKE Root for tests - ' + name, self.root_key, root_name, self.root_key, True)
        self.mid = cert('FAKE Intermediate - ' + name, self.mid_key, self.root.subject, self.root_key, True, OID_MID if mid_oid else None)
        self.leaf = cert('FAKE Receipt Signing - ' + name, self.leaf_key, self.mid.subject, self.mid_key, False, OID_LEAF if leaf_oid else None,
                         not_before=NOW - 30 * DAY if leaf_expired else None, not_after=NOW - DAY if leaf_expired else None)

    def x5c(self):
        return [base64.b64encode(c.public_bytes(serialization.Encoding.DER)).decode() for c in (self.leaf, self.mid, self.root)]

    def fingerprint(self):
        return self.root.fingerprint(hashes.SHA256()).hex().upper()

    def sign(self, payload, alg='ES256', x5c=None):
        head = b64u(json.dumps({'alg': alg, 'x5c': self.x5c() if x5c is None else x5c}).encode())
        body = b64u(json.dumps(payload, ensure_ascii=False).encode())
        r, s = decode_dss_signature(self.leaf_key.sign(('%s.%s' % (head, body)).encode(), ec.ECDSA(hashes.SHA256())))
        return '%s.%s.%s' % (head, body, b64u(r.to_bytes(32, 'big') + s.to_bytes(32, 'big')))


def txn(**kw):
    """一笔交易的内容（StoreKit 2 / App Store Server API 的 JWSTransaction 里我们用到的那几项）"""
    t = {'transactionId': '2000000812345678', 'originalTransactionId': '2000000812345678', 'bundleId': BUNDLE, 'productId': BUNDLE + '.beans.5',
         'purchaseDate': int(NOW.timestamp() * 1000), 'originalPurchaseDate': int(NOW.timestamp() * 1000), 'quantity': 1, 'type': 'Consumable',
         'appAccountToken': TOKEN, 'inAppOwnershipType': 'PURCHASED', 'signedDate': int(NOW.timestamp() * 1000), 'environment': 'Production',
         'storefront': 'CHN', 'currency': 'CNY', 'price': 5000}
    t.update(kw)
    return {k: v for k, v in t.items() if v is not None}


def main():
    good, other = Chain('good'), Chain('other root')
    no_leaf_oid, no_mid_oid, expired = Chain('leaf without mark', leaf_oid=False), Chain('intermediate without mark', mid_oid=False), Chain('expired leaf', leaf_expired=True)
    ok = good.sign(txn())
    head, body, sig = ok.split('.')
    tampered_body = b64u(json.dumps(txn(productId=BUNDLE + '.beans.100'), ensure_ascii=False).encode())
    # 把「签名方式」改成 none、签名留空：伪造凭证的老办法
    none_head = b64u(json.dumps({'alg': 'none', 'x5c': good.x5c()}).encode())
    refund_txn = good.sign(txn(revocationDate=int(NOW.timestamp() * 1000), revocationReason=0))
    cases = {
        'good': ok,
        'sandbox': good.sign(txn(environment='Sandbox', transactionId='2000000899990001')),
        'qty3': good.sign(txn(quantity=3, transactionId='2000000899990002')),
        'tampered': '%s.%s.%s' % (head, tampered_body, sig),
        'algNone': '%s.%s.' % (none_head, body),
        'algNoneWithSig': '%s.%s.%s' % (none_head, body, sig),
        'otherRoot': other.sign(txn()),
        # 证书带的是好链的三张，签名却是别人的私钥签的
        'wrongKey': other.sign(txn(), x5c=good.x5c()),
        # 签名证书是好链的，根换成了别人的（一级一级对不上）
        'mixedChain': good.sign(txn(), x5c=[good.x5c()[0], good.x5c()[1], other.x5c()[2]]),
        'twoCerts': good.sign(txn(), x5c=good.x5c()[:2]),
        'leafNoMark': no_leaf_oid.sign(txn()),
        'midNoMark': no_mid_oid.sign(txn()),
        'expiredLeaf': expired.sign(txn()),
        'refunded': refund_txn,
        'otherBundle': good.sign(txn(bundleId='com.someone.else')),
        'otherProduct': good.sign(txn(productId='com.wh.hongniang.vip.month')),
        'otherAccount': good.sign(txn(appAccountToken='11111111-2222-4333-8444-555555555555')),
        'noAccount': good.sign(txn(appAccountToken=None)),
        'xcodeEnv': good.sign(txn(environment='Xcode')),
        'subscription': good.sign(txn(type='Auto-Renewable Subscription')),
        'badTxnId': good.sign(txn(transactionId='abc; DROP TABLE')),
        # 交易号 31 位：订单号那一列放不下（A + P/S + 交易号最长 32 位），不认
        'longTxnId': good.sign(txn(transactionId='2' * 31)),
        # 下面几张是测「交凭证入账」那一整段流程用的（iap-try.ts 第五段）
        'good10': good.sign(txn(productId=BUNDLE + '.beans.10', transactionId='2000000812345679', price=10000)),
        # 沙盒里的交易号和上面那张正式的一模一样：两套号万一撞了，也不能算成同一笔
        'sandboxSameId': good.sign(txn(environment='Sandbox')),
        'refundedSandbox': good.sign(txn(environment='Sandbox', transactionId='2000000899990003', revocationDate=int(NOW.timestamp() * 1000), revocationReason=1)),
    }
    # Thank-you purchases ("谢媒") made in the iPhone App, and App Store Server Notifications (V2) about them (iap-try.ts, part 7)
    thanks = txn(productId=BUNDLE + '.thanks.520', transactionId='2000000877770001', price=520000)
    thanks_sb = txn(productId=BUNDLE + '.thanks.7499', transactionId='2000000877770002', price=7499000, environment='Sandbox')
    cases['thanks520'] = good.sign(thanks)
    cases['thanksSandbox'] = good.sign(thanks_sb)
    cases['thanksOther'] = good.sign(txn(productId=BUNDLE + '.thanks.66', transactionId='2000000877770003'))

    def notice(kind, t, signer=good, sub=None, tamper=False):
        inner = signer.sign(t)
        if tamper:
            h, _b, s = inner.split('.')
            inner = '%s.%s.%s' % (h, b64u(json.dumps(dict(t, transactionId='2000000812345678')).encode()), s)
        p = {'notificationType': kind, 'notificationUUID': '00000000-0000-4000-8000-%012d' % len(notices), 'version': '2.0', 'signedDate': int(NOW.timestamp() * 1000),
             'data': {'bundleId': t.get('bundleId'), 'environment': t.get('environment'), 'signedTransactionInfo': inner}}
        if sub:
            p['subtype'] = sub
        return signer.sign(p)

    notices = {}
    notices['refundThanks'] = notice('REFUND', dict(thanks, revocationDate=int(NOW.timestamp() * 1000), revocationReason=0))
    notices['refundBeans'] = notice('REFUND', txn(revocationDate=int(NOW.timestamp() * 1000), revocationReason=0))
    notices['refundUnknown'] = notice('REFUND', dict(thanks, transactionId='2000000877779999'))
    notices['otherType'] = notice('CONSUMPTION_REQUEST', thanks)
    notices['otherBundle'] = notice('REFUND', dict(thanks, bundleId='com.someone.else'))
    notices['otherRoot'] = notice('REFUND', thanks, signer=other)
    notices['innerTampered'] = notice('REFUND', thanks, tamper=True)

    out = {'_说明': '假的证书链签出来的凭证，只给 iap-try.ts 测试用（deploy/iap_fixture.py 造的）。线上只认苹果的根证书，这里的一张都过不了。',
           'madeAt': NOW.isoformat(), 'root': good.fingerprint(), 'otherRoot': other.fingerprint(), 'token': TOKEN, 'userId': USER_ID, 'secret': SECRET,
           'bundleId': BUNDLE, 'cases': cases, 'notices': notices}
    json.dump(out, open(OUT, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    print('写了 %s：%d 张凭证，%d 字节' % (os.path.relpath(OUT, os.path.dirname(HERE)), len(cases), os.path.getsize(OUT)))


if __name__ == '__main__':
    main()
