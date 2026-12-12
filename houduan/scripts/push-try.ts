/**
 * Phone push, checked on this machine without a database and without Apple:
 *   1. the rules (src/push/push.rules.ts): what a notification says, how it is packed, which answers kill a token, the provider token;
 *   2. PushService with a fake database, a fake registry and a fake Apple: who gets a push and who does not;
 *   3. the WebSocket dead-connection check in im.gateway.ts, with real sockets on a local port.
 * Not covered here (needs the server): Apple really accepting the key and delivering to a phone.
 *
 * Run: cd houduan; npx ts-node scripts/push-try.ts
 */
import { generateKeyPairSync, verify as cryptoVerify } from 'crypto';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import WebSocket, { WebSocketServer } from 'ws';
import { ConnectionRegistry } from '../src/im/connection.registry';
import { ImGateway } from '../src/im/im.gateway';
import type { ApnsResult, ApnsSender } from '../src/push/apns.client';
import { apnsJwt, APNS_HOST, ApnsRequest, buildApns, clip, collapseIdOf, messagePreview, offlinePush, PushEnv, PushNote, tokenIsDead, validToken } from '../src/push/push.rules';
import { PushService } from '../src/push/push.service';

let failed = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  if (!cond) failed++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}${!cond && detail !== undefined ? `  ← ${JSON.stringify(detail, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}` : ''}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function rules() {
  console.log('一、通知里写什么、怎么打包');
  ok(messagePreview('text', '明天下午有空吗') === '明天下午有空吗' && messagePreview('text', '  多个\n\n空白  ') === '多个 空白', '文字消息：原样显示，换行和多余的空白收成一个空格');
  const long = messagePreview('text', '啊'.repeat(200));
  ok(Array.from(long).length === 81 && long.endsWith('…'), '很长的文字：只留前 80 个字，后面加省略号', Array.from(long).length);
  ok(clip('😀😀😀😀', 3) === '😀😀😀…', '按字截：表情不会被切成两半');
  ok(['image', 'video', 'audio', 'file', 'location', 'whatever'].map((t) => messagePreview(t, '{"url":"/res/x"}')).join(' ') === '[图片] [视频] [语音] [文件] [位置] [消息]', '图片、视频、语音、文件、位置：只写是什么，不带内容');

  const note: PushNote = { title: '小林', body: '明天下午有空吗', hn: { kind: 'chat', convId: '123', convType: 1, targetId: '456', title: '小林' }, threadId: 'conv-123', collapseId: 'conv-123' };
  const r = buildApns(note, { topic: 'com.wh.hongniang', badge: 3, now: 1_800_000_000_000 });
  const aps = r.payload.aps as Record<string, unknown>;
  ok(JSON.stringify(aps.alert) === '{"title":"小林","body":"明天下午有空吗"}' && aps.badge === 3 && aps.sound === 'default' && aps['thread-id'] === 'conv-123', '通知内容：标题、正文、角标、声音、按会话归到一起', aps);
  ok(JSON.stringify(r.payload.hn) === '{"kind":"chat","convId":"123","convType":1,"targetId":"456","title":"小林"}', '带给 App 的那一段（点了去哪）原样放在 hn 里', r.payload.hn);
  ok(r.headers['apns-topic'] === 'com.wh.hongniang' && r.headers['apns-push-type'] === 'alert' && r.headers['apns-priority'] === '10' && r.headers['apns-collapse-id'] === 'conv-123'
    && r.headers['apns-expiration'] === String(1_800_000_000 + 86_400), '请求头：包名、类型 alert、马上送、同一个会话只留最新一条、一天内送不到就算了', r.headers);
  const call = buildApns({ ...note, ttlSec: 3600, collapseId: undefined, threadId: undefined }, { topic: 't', badge: -5, now: 0 });
  ok(call.headers['apns-expiration'] === '3600' && !('apns-collapse-id' in call.headers) && (call.payload.aps as Record<string, unknown>).badge === 0 && !('thread-id' in (call.payload.aps as object)), '可以单独定有效期；没给折叠标记就不带；角标不会是负数');
  ok(Buffer.byteLength(JSON.stringify(buildApns({ ...note, title: '名'.repeat(500), body: '字'.repeat(5000) }, { topic: 't', badge: 1 }).payload)) < 1000, '标题、正文再长，整个通知也远小于苹果的 4KB 上限');
  ok(collapseIdOf('conv-1') === 'conv-1' && collapseIdOf(undefined) === undefined && collapseIdOf('x'.repeat(100))!.length === 40 && collapseIdOf('x'.repeat(100)) === collapseIdOf('x'.repeat(100)), '折叠标记最长 64 字节：太长的换成它的摘要（同样的输入摘要一样）');

  console.log('二、设备令牌、苹果的回答');
  ok(validToken('a'.repeat(64)) && validToken('0123456789ABCDEF'.repeat(4)) && !validToken('a'.repeat(63)) && !validToken('g'.repeat(64)) && !validToken('') && !validToken(null) && !validToken('a'.repeat(201)), '设备令牌：64 位以上的十六进制才认');
  ok(tokenIsDead(410, 'Unregistered') && tokenIsDead(400, 'BadDeviceToken') && tokenIsDead(400, 'DeviceTokenNotForTopic'), 'App 删了、令牌不对、令牌是别的 App 的 → 这个令牌以后不再发');
  ok(!tokenIsDead(200, '') && !tokenIsDead(429, 'TooManyRequests') && !tokenIsDead(403, 'InvalidProviderToken') && !tokenIsDead(400, 'BadCollapseId') && !tokenIsDead(500, '') && !tokenIsDead(0, 'timeout'),
    '发太快、我们的密钥不对、苹果出错、连不上 → 不是令牌的问题，令牌留着');
  ok(APNS_HOST.sandbox === 'api.sandbox.push.apple.com' && APNS_HOST.production === 'api.push.apple.com', '两个环境两个地址');

  console.log('三、给苹果看的凭证（用临时造的一把密钥）');
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const jwt = apnsJwt({ teamId: 'TEAM123456', keyId: 'KEY1234567', keyPem: pem, now: 1_800_000_000_000 });
  const [h, p, s] = jwt.split('.');
  const dec = (x: string) => JSON.parse(Buffer.from(x, 'base64url').toString());
  ok(jwt.split('.').length === 3 && JSON.stringify(dec(h)) === '{"alg":"ES256","kid":"KEY1234567"}' && JSON.stringify(dec(p)) === '{"iss":"TEAM123456","iat":1800000000}', '头里是 ES256 和密钥编号，内容是团队编号和签发时间', [dec(h), dec(p)]);
  ok(Buffer.from(s, 'base64url').length === 64 && cryptoVerify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')), '签名 64 字节，用公钥验得过');
}

// ---------- PushService with fakes ----------

interface Row { id: bigint; userId: bigint; platform: string; token: string; env: string; appVersion: string; deviceRowId: bigint | null; invalidAt: Date | null; lastSeenAt: Date }

function world() {
  const db = {
    tokens: [] as Row[],
    devices: [] as { id: bigint; userId: bigint; revokedAt: Date | null }[],
    unread: new Map<string, number>(),
  };
  const prisma = {
    pushDevice: {
      upsert: async ({ where, create, update }: { where: { token: string }; create: Omit<Row, 'id'>; update: Partial<Row> }) => {
        const have = db.tokens.find((t) => t.token === where.token);
        if (have) Object.assign(have, update);
        else db.tokens.push({ id: BigInt(db.tokens.length + 1), ...create });
      },
      deleteMany: async ({ where }: { where: { token: string; userId: bigint } }) => {
        const before = db.tokens.length;
        db.tokens = db.tokens.filter((t) => !(t.token === where.token && t.userId === where.userId));
        return { count: before - db.tokens.length };
      },
      findMany: async ({ where }: { where: { userId: { in: bigint[] } } }) => db.tokens.filter((t) => where.userId.in.includes(t.userId) && t.platform === 'ios' && !t.invalidAt),
      update: async ({ where, data }: { where: { id: bigint }; data: Partial<Row> }) => { Object.assign(db.tokens.find((t) => t.id === where.id)!, data); },
    },
    userDevice: { findMany: async ({ where }: { where: { id: { in: bigint[] } } }) => db.devices.filter((d) => where.id.in.includes(d.id)) },
    message: { count: async ({ where }: { where: { receiverId?: bigint } }) => (where.receiverId !== undefined ? db.unread.get(where.receiverId.toString()) ?? 0 : 0) },
    groupMember: { findMany: async () => [] },
    matchAction: { count: async () => 0 },
    notification: { count: async () => 0 },
    conversation: { findMany: async () => [] },
  };
  /** which devices / accounts are connected */
  const live = { devices: new Set<string>(), users: new Set<string>() };
  const registry = {
    hasLocalDevice: (u: string, did: string) => live.devices.has(`${u}:${did}`),
    onlineSet: async (ids: bigint[]) => new Set(ids.map(String).filter((u) => live.users.has(u))),
    setPusher: () => undefined,
  };
  const sent: { env: PushEnv; token: string; req: ApnsRequest }[] = [];
  const answers = new Map<string, ApnsResult>();
  const apple: ApnsSender = { send: async (env, token, req) => { sent.push({ env, token, req }); return answers.get(token) ?? { status: 200, reason: '' }; } };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const svc = new PushService(prisma as any, registry as any, { get: () => undefined } as any);
  svc.useSender(apple);
  return { db, live, sent, answers, svc };
}

const T = (c: string) => c.repeat(64);
const NOTE: PushNote = { title: '小林', body: '在吗', hn: { kind: 'chat', convId: '9', convType: 1, targetId: '2', title: '小林' }, collapseId: 'conv-9' };

async function service() {
  console.log('四、登记、注销设备令牌');
  {
    const { db, svc } = world();
    const thrown = async (fn: () => Promise<unknown>) => { try { await fn(); return ''; } catch (e) { return String((e as Error).message); } };
    const r = await svc.register(1n, 11n, { platform: 'ios', token: T('A'), env: 'sandbox', appVersion: '1.1 (2)' });
    ok(r.ok && db.tokens.length === 1 && db.tokens[0].token === T('a') && db.tokens[0].userId === 1n && db.tokens[0].env === 'sandbox' && db.tokens[0].deviceRowId === 11n && db.tokens[0].appVersion === '1.1(2)',
      '登记：记下是谁、哪台登录设备、哪个环境、App 版本；令牌一律存成小写', db.tokens[0]);
    await svc.register(1n, 11n, { platform: 'ios', token: T('a'), env: 'sandbox' });
    ok(db.tokens.length === 1, '同一个令牌再交一遍：还是一行');
    db.tokens[0].invalidAt = new Date();
    await svc.register(2n, 22n, { platform: 'ios', token: T('a'), env: 'production' });
    ok(db.tokens.length === 1 && db.tokens[0].userId === 2n && db.tokens[0].deviceRowId === 22n && db.tokens[0].env === 'production' && db.tokens[0].invalidAt === null,
      '同一台手机换了账号再交：这个令牌改归新账号（只属于最后交它的那个账号）；之前标过作废的重新启用');
    ok(/iPhone/.test(await thrown(() => svc.register(1n, 1n, { platform: 'android', token: T('a'), env: 'sandbox' }))) && /令牌/.test(await thrown(() => svc.register(1n, 1n, { platform: 'ios', token: 'xyz', env: 'sandbox' })))
      && /env/.test(await thrown(() => svc.register(1n, 1n, { platform: 'ios', token: T('b'), env: 'xcode' }))) && db.tokens.length === 1, '平台不是 ios、令牌不对、环境不认识：报错，不存');
    ok((await svc.remove(1n, T('a'))).removed === 0 && db.tokens.length === 1, '别的账号来注销这个令牌：不动');
    ok((await svc.remove(2n, T('A'))).removed === 1 && db.tokens.length === 0, '自己来注销：删掉');
  }

  console.log('五、推给谁、不推给谁');
  {
    const { db, live, sent, svc } = world();
    db.devices.push({ id: 11n, userId: 1n, revokedAt: null }, { id: 12n, userId: 1n, revokedAt: null });
    await svc.register(1n, 11n, { platform: 'ios', token: T('a'), env: 'sandbox' });
    await svc.register(1n, 12n, { platform: 'ios', token: T('b'), env: 'production' });
    db.unread.set('1', 4);

    let r = await svc.dispatch([1n], NOTE);
    ok(r.sent === 2 && sent.length === 2 && sent[0].env === 'sandbox' && sent[1].env === 'production' && (sent[0].req.payload.aps as { badge: number }).badge === 4,
      '这个人的两台 iPhone 都没连着：两台都推，各走各的环境；角标是没读的条数', r);
    sent.length = 0;
    live.devices.add('1:11');
    r = await svc.dispatch([1n], NOTE);
    ok(r.sent === 1 && r.skipped === 1 && sent[0].token === T('b'), '其中一台正连着（App 开着）：只推给没连着的那一台', r);
    sent.length = 0;
    live.devices.add('1:12');
    r = await svc.dispatch([1n, 1n, '1'], NOTE);
    ok(r.sent === 0 && r.skipped === 2 && sent.length === 0, '两台都连着：一条都不推（名单里重复写了这个人也一样）', r);

    live.devices.clear();
    db.devices[0].revokedAt = new Date();
    r = await svc.dispatch([1n], NOTE);
    ok(r.sent === 1 && sent.length === 1 && sent[0].token === T('b'), '其中一台已经被从账号上移除了（「不是我，去移除」）：那一台不再收到这个账号的通知', r);
    sent.length = 0;
    db.devices[1].userId = 7n;
    r = await svc.dispatch([1n], NOTE);
    ok(r.sent === 0 && sent.length === 0, '设备已经改挂到别的账号下了、令牌还没重新登记：不推');
    r = await svc.dispatch([999n], NOTE);
    ok(r.sent === 0 && r.skipped === 0 && r.failed === 0, '这个人没登记过令牌：什么都不做');
  }
  {
    const { db, live, sent, svc } = world();
    await svc.register(3n, undefined, { platform: 'ios', token: T('c'), env: 'production' });
    let r = await svc.dispatch([3n], NOTE);
    ok(r.sent === 1 && db.tokens[0].deviceRowId === null, '登录令牌里没有设备信息的（老令牌）：账号哪儿都没连着就推');
    sent.length = 0;
    live.users.add('3');
    r = await svc.dispatch([3n], NOTE);
    ok(r.sent === 0 && r.skipped === 1, '　……账号在别处连着就不推（分不清是不是这一台）');
  }

  console.log('六、苹果的回答怎么处理');
  {
    const { db, sent, answers, svc } = world();
    db.devices.push({ id: 11n, userId: 1n, revokedAt: null }, { id: 12n, userId: 1n, revokedAt: null }, { id: 13n, userId: 1n, revokedAt: null });
    await svc.register(1n, 11n, { platform: 'ios', token: T('a'), env: 'production' });
    await svc.register(1n, 12n, { platform: 'ios', token: T('b'), env: 'production' });
    await svc.register(1n, 13n, { platform: 'ios', token: T('c'), env: 'production' });
    answers.set(T('a'), { status: 410, reason: 'Unregistered' });
    answers.set(T('b'), { status: 429, reason: 'TooManyRequests' });
    const r = await svc.dispatch([1n], NOTE);
    ok(r.sent === 1 && r.failed === 2 && db.tokens[0].invalidAt instanceof Date && db.tokens[1].invalidAt === null && db.tokens[2].invalidAt === null,
      '苹果说令牌作废（410）：记下来；说发太快（429）：令牌留着；别的那台照常发出去', r);
    sent.length = 0;
    const again = await svc.dispatch([1n], NOTE);
    ok(sent.length === 2 && !sent.some((s) => s.token === T('a')) && again.failed === 1, '下一条：作废的那个令牌不再发');
  }
  {
    const { db, svc } = world();
    db.devices.push({ id: 11n, userId: 1n, revokedAt: null });
    await svc.register(1n, 11n, { platform: 'ios', token: T('a'), env: 'production' });
    svc.useSender({ send: async () => { throw new Error('boom'); } });
    const r = await svc.dispatch([1n], NOTE);
    ok(r.sent === 0, '发的时候出了意外的错：不往外抛（发消息的人不受影响）', r);
    svc.useSender(null);
    ok((await svc.dispatch([1n], NOTE)).sent === 0 && svc.ready === false && (await svc.register(1n, 11n, { platform: 'ios', token: T('a'), env: 'production' })).ready === false,
      '服务器没配推送密钥：令牌照收，不发推送');
  }
  {
    const calls: unknown[] = [];
    offlinePush({ pushOffline: (ids: unknown, n: unknown) => calls.push([ids, n]) }, [1n], NOTE);
    offlinePush({ pushOffline: () => { throw new Error('x'); } }, [1n], NOTE);
    offlinePush({ deliver: async () => undefined }, [1n], NOTE);
    offlinePush(null, [1n], NOTE);
    offlinePush({ pushOffline: (ids: unknown) => calls.push(ids) }, [], NOTE);
    ok(calls.length === 1, '各处发推送用的那个小入口：有推送就交给它；没有接推送的（测试里的假对象）、出错的、名单是空的，都安静地什么都不做');
  }
}

// ---------- the dead-connection check, with real sockets ----------

async function heartbeat() {
  console.log('七、长连接的死连接检查（本机真的开一个 WebSocket 服务）');
  const redis = { client: { hset: async () => 1, hdel: async () => 1, hmget: async (_k: string, ...ks: string[]) => ks.map(() => null), hget: async () => null, exists: async () => 0 }, sub: { subscribe: async () => 1, unsubscribe: async () => 1, on: () => undefined }, pub: { publish: async () => 1 } };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const registry = new ConnectionRegistry(redis as any);
  const jwt = { verify: (t: string) => { const [sub, did] = t.split('.'); if (!/^\d+$/.test(sub)) throw new Error('bad'); return { sub, did }; } };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const gw = new ImGateway(jwt as any, registry, {} as any, { drop: () => undefined, set: () => undefined } as any, { write: () => undefined } as any);
  const http = createServer();
  const wss = new WebSocketServer({ server: http, path: '/ws' });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (gw as any).server = wss;
  wss.on('connection', (ws, req) => { void gw.handleConnection(ws, req); ws.on('close', () => void gw.handleDisconnect(ws)); });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const url = (t: string) => `ws://127.0.0.1:${(http.address() as AddressInfo).port}/ws?token=${t}`;
  const open = (t: string, opt: WebSocket.ClientOptions = {}) => new Promise<WebSocket>((res, rej) => { const w = new WebSocket(url(t), opt); w.on('open', () => res(w)); w.on('error', rej); });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sweep = async () => { (gw as any).sweep(); await sleep(60); };

  const good = await open('1.11');
  // A frozen App: the connection is there, but nothing answers the server's pings
  const frozen = await open('2.22', { autoPong: false });
  // An old client that never answers pings but keeps talking (its own { op: 'ping' } every few seconds)
  const chatty = await open('3.33', { autoPong: false });
  await sleep(60);
  ok(registry.hasLocalDevice('1', '11') && registry.hasLocalDevice('2', '22') && !registry.hasLocalDevice('1', '22') && !registry.hasLocalDevice('9', '11'), '连上以后：按「哪个账号的哪台登录设备」认得出谁连着');

  let pongs = 0;
  chatty.on('message', (raw) => { if (JSON.parse(raw.toString()).op === 'pong') pongs++; });
  for (let i = 0; i < 5; i++) {
    chatty.send(JSON.stringify({ op: 'ping' }));
    await sweep();
  }
  ok(good.readyState === WebSocket.OPEN && registry.hasLocalDevice('1', '11'), '正常的连接（收到服务器的 ping 会自动回）：查了 5 轮还连着');
  ok(frozen.readyState !== WebSocket.OPEN && !registry.hasLocalDevice('2', '22') && !(await registry.isOnline('2')), '被冻住的连接（两轮都没回应）：服务器把它断了，这个人不再算在线');
  ok(chatty.readyState === WebSocket.OPEN && registry.hasLocalDevice('3', '33') && pongs === 5, '不回服务器的 ping、但自己一直在发心跳的老客户端：不会被误断', pongs);

  const bad = new WebSocket(url('nope'));
  const code = await new Promise<number>((r) => { bad.on('close', (c) => r(c)); bad.on('error', () => undefined); });
  await sweep();
  ok(code === 4001, '登录令牌不对的连接：照旧当场拒绝（4001），不参与检查');

  good.close(); chatty.close();
  await sleep(60);
  ok(!registry.hasLocalDevice('1', '11') && !registry.hasLocalDevice('3', '33'), '正常断开：马上不算在线');
  gw.onModuleDestroy();
  wss.close();
  http.close();
}

rules();
void service().then(heartbeat).then(() => {
  console.log(failed ? `\n有 ${failed} 项不对` : '\n全部通过');
  process.exit(failed ? 1 : 0);
}, (e) => {
  console.error(e);
  process.exit(1);
});
