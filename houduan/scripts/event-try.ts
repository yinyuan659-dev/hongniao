/**
 * 相亲活动里不连数据库就能核对的那几样：坐标换算、距离、时间的读法和写法、发起时填的内容怎么检查、地点的签名。
 * 不碰我们自己的服务器。设了环境变量 AMAP_KEY 时会另外真调高德几次（只读）：拿高德自己的「坐标转换」核对我们的换算，再真查两个地点。
 *
 * 用法（PowerShell）：
 *   cd houduan; npx ts-node -T scripts/event-try.ts
 *   带上高德 Key（从凭据文档里取，不要打出来）：
 *   $env:AMAP_KEY = [regex]::Match([IO.File]::ReadAllText('..\服务器凭据-勿提交.md', [Text.Encoding]::UTF8), 'Key：`([0-9a-f]{32})`').Groups[1].Value
 *   npx ts-node -T scripts/event-try.ts; Remove-Item Env:\AMAP_KEY
 * 全部通过最后一行是「全部通过」；有一条不对会直接报错退出。
 */
import { cleanFields, feeText, parseStart, startStr, whenText } from '../src/event/event.service';
import { PlaceService, cityOf, distanceKm, gcjToWgs, wgsToGcj } from '../src/event/place.service';

let n = 0;
function ok(cond: unknown, what: string) {
  if (!cond) { console.error(`✗ ${what}`); process.exit(1); }
  n++;
  console.log(`✓ ${what}`);
}
function throws(fn: () => unknown, has: string, what: string) {
  try { fn(); } catch (e: any) { return ok(String(e?.message ?? '').includes(has), `${what} → 「${e?.message}」`); }
  ok(false, `${what}（应该报错，没报）`);
}

async function main() {
  // ---- 坐标 ----
  const pts: [number, number][] = [[30.657275, 104.066276], [39.9087, 116.3975], [31.2304, 121.4737], [22.5431, 114.0579], [43.8256, 87.6168]];
  for (const [lat, lng] of pts) {
    const [gLat, gLng] = wgsToGcj(lat, lng);
    const [bLat, bLng] = gcjToWgs(gLat, gLng);
    const moved = distanceKm(lat, lng, gLat, gLng) * 1000;
    const back = distanceKm(lat, lng, bLat, bLng) * 1000;
    ok(moved > 50 && moved < 1000 && back < 1, `(${lat}, ${lng}) 换成国内地图坐标挪了 ${moved.toFixed(0)} 米，换回来差 ${back.toFixed(3)} 米`);
  }
  const [oLat, oLng] = wgsToGcj(35.6762, 139.6503);
  ok(oLat === 35.6762 && oLng === 139.6503, '国外的点（东京）不换算');
  // 成都天府广场 → 春熙路，直线 1.3 公里左右；成都 → 北京 1500 多公里
  const d1 = distanceKm(30.657275, 104.066276, 30.655441, 104.080816);
  ok(d1 > 1.2 && d1 < 1.6, `天府广场地铁站 A 口 → 春熙路 IFS 直线 ${d1.toFixed(2)} 公里`);
  const d2 = distanceKm(30.5728, 104.0668, 39.9042, 116.4074);
  ok(d2 > 1480 && d2 < 1560, `成都 → 北京 直线 ${d2.toFixed(0)} 公里`);
  ok(cityOf('成都市') === '成都' && cityOf(' 北京 ') === '北京' && cityOf(null) === '', '城市名去掉「市」');

  // ---- 时间 ----
  const t = parseStart('2026-12-05 09:00');
  ok(t && t.toISOString() === '2026-12-05T01:00:00.000Z', '「2026-12-05 09:00」当北京时间读');
  ok(parseStart('2026-12-05T09:00')?.getTime() === t!.getTime(), '中间是 T 也认');
  ok(parseStart('2026-12-05T01:00:00.000Z')?.getTime() === t!.getTime(), '带时区的写法也认');
  ok(parseStart(t!.getTime())?.getTime() === t!.getTime(), '毫秒数也认');
  ok(parseStart('周六早上九点') === null && parseStart('2026-13-45 09:00') === null && parseStart('') === null, '乱写的不认');
  ok(whenText(t!) === '周六 12 月 5 日 09:00', `写成给人看的：${whenText(t!)}`);
  ok(startStr(t!) === '2026-12-05 09:00', `写回草稿：${startStr(t!)}`);
  ok(whenText(new Date('2026-12-31T16:30:00Z')) === '周五 1 月 1 日 00:30', '跨年跨天按北京时间算');

  // ---- 发起时填的内容 ----
  const now = Date.parse('2026-11-29T12:00:00+08:00');
  const base = { kind: 'hike', title: '龙泉山徒步，下山一起吃火锅', startAt: '2026-12-05 09:00', place: '龙泉驿地铁站 B 口', maleQuota: 4, femaleQuota: 4, feeType: 1 };
  const f = cleanFields(base, now);
  ok(f.kind === 'hike' && f.maleQuota === 4 && f.feeType === 1 && f.feeAmount === 0 && f.note === '', '正常的一条能过');
  throws(() => cleanFields({ ...base, kind: 'party' }, now), '活动类型', '类型不认识');
  throws(() => cleanFields({ ...base, title: '徒步' }, now), '标题', '标题太短');
  throws(() => cleanFields({ ...base, startAt: '2026-11-29 12:30' }, now), '1 小时以后', '开始时间不到 1 小时以后');
  throws(() => cleanFields({ ...base, startAt: '2027-01-05 09:00' }, now), '30 天以内', '开始时间超过 30 天');
  throws(() => cleanFields({ ...base, startAt: '周六' }, now), '开始时间不对', '开始时间乱写');
  throws(() => cleanFields({ ...base, place: 'A' }, now), '集合地点', '地点太短');
  throws(() => cleanFields({ ...base, maleQuota: 0 }, now), '1～10', '男生 0 人');
  throws(() => cleanFields({ ...base, femaleQuota: 11 }, now), '1～10', '女生 11 人');
  throws(() => cleanFields({ ...base, feeType: 3 }, now), '费用只能选', '费用类型不认识');
  throws(() => cleanFields({ ...base, feeType: 2, feeAmount: 0, feeTo: 2 }, now), '1～200', '给参与的人 0 元');
  throws(() => cleanFields({ ...base, feeType: 2, feeAmount: 201, feeTo: 2 }, now), '1～200', '给参与的人 201 元');
  throws(() => cleanFields({ ...base, feeType: 2, feeAmount: 50, feeTo: 5 }, now), '给男生、给女生', '没说给谁');
  const g = cleanFields({ ...base, feeType: 2, feeAmount: 50, feeTo: 2 }, now);
  ok(feeText(g) === '发起人给每位女生 50 元' && feeText(f) === 'AA' && feeText({ feeType: 0, feeAmount: 0, feeTo: 0 }) === '免费', `费用写成一句话：${feeText(g)}`);
  ok(cleanFields({ ...base, feeType: 1, feeAmount: 99, feeTo: 1 }, now).feeAmount === 0, 'AA 的时候金额不留');
  throws(() => cleanFields({ ...base, note: '加我微信 abc12345 详聊' }, now), '联系方式', '说明里留微信号');
  throws(() => cleanFields({ ...base, note: '电话 13800138000' }, now), '联系方式', '说明里留手机号');
  throws(() => cleanFields({ ...base, title: '高端外围上门服务，可约' }, now), '不能发的词', '标题是招嫖广告');

  // ---- 地点的签名 ----
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'local-try-secret';
  const keep = process.env.AMAP_KEY ?? '';
  const places = new PlaceService();
  const sign = (p: any) => (places as any).sign(p);
  const p = sign({ name: '龙泉驿地铁站B口', addr: '2号线', district: '龙泉驿区', city: '成都', lat: 30.561894, lng: 104.265399 });
  ok(/^[0-9a-f]{32}$/.test(p.sig) && places.verify(p)?.name === '龙泉驿地铁站B口', '我们给出去的地点，原样交回来认');
  ok(places.verify({ ...p, lat: 30.6 }) === null, '坐标被改过的不认');
  ok(places.verify({ ...p, name: '别的地方' }) === null, '名字被改过的不认');
  ok(places.verify({ ...p, sig: '' }) === null && places.verify(null) === null && places.verify({}) === null, '没有签名 / 空的不认');
  process.env.AMAP_KEY = '';
  const off = await places.search('天府广场', '成都');
  ok(off.ok === false && off.reason === 'off', '没配 Key 时不查，告诉调用的人「查不了」');
  process.env.GEO_PROVIDER = 'off'; process.env.AMAP_KEY = 'x';
  ok(places.enabled === false, 'GEO_PROVIDER=off 时不查');
  delete process.env.GEO_PROVIDER;
  process.env.AMAP_KEY = keep;

  // ---- 真调高德（给了 Key 才做）----
  if (keep) {
    // 高德自己的「坐标转换」：手机坐标 → 高德坐标。和我们算的比
    for (const [lat, lng] of pts.slice(0, 3)) {
      const res: any = await (await fetch(`https://restapi.amap.com/v3/assistant/coordinate/convert?key=${keep}&locations=${lng},${lat}&coordsys=gps`, { signal: AbortSignal.timeout(8000) })).json();
      const [aLng, aLat] = String(res?.locations ?? '').split(',').map(Number);
      const [mLat, mLng] = wgsToGcj(lat, lng);
      const diff = distanceKm(aLat, aLng, mLat, mLng) * 1000;
      ok(res?.status === '1' && diff < 2, `(${lat}, ${lng}) 我们的换算和高德自己的换算差 ${diff.toFixed(2)} 米`);
    }
    const r1 = await places.search('天府广场地铁站A口', '成都');
    ok(r1.ok && r1.list.length >= 1 && r1.list.length <= 3 && r1.list[0].name.includes('天府广场') && r1.list[0].city === '成都' && r1.list[0].district === '青羊区',
      `真查「天府广场地铁站A口」：${r1.ok ? r1.list.map((x) => `${x.name}（${x.district}）`).join('、') : r1.reason}`);
    if (r1.ok) {
      // 高德给的天府广场地铁站 A 口是 (30.657275, 104.066276)（高德坐标）；我们换成手机坐标以后应该离它 400～700 米（成都这一带的偏移量）
      const dd = distanceKm(r1.list[0].lat, r1.list[0].lng, 30.657275, 104.066276) * 1000;
      ok(dd > 300 && dd < 800 && places.verify(r1.list[0]) !== null, `查到的坐标已经换成手机那一套（和高德原坐标差 ${dd.toFixed(0)} 米），签名对`);
    }
    const r2 = await places.search('一', '成都');
    ok(r2.ok && r2.list.length === 0, '只有一个字不查');
    process.env.AMAP_KEY = '0'.repeat(32);
    const r3 = await places.search('天府广场', '成都');
    ok(r3.ok === false && r3.reason === 'down', 'Key 不对时告诉调用的人「查不了」，不报错');
    process.env.AMAP_KEY = keep;
  } else {
    console.log('（没设 AMAP_KEY，真调高德的那几条跳过）');
  }

  console.log(`\n全部通过（${n} 条）`);
}

main().catch((e) => { console.error(e); process.exit(1); });
