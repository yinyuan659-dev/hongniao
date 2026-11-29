import { Injectable, Logger } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * 把「集合地点」那句话查成地图上的点（相亲活动用，样稿 design/15-event.html 第 3 组）。
 *
 * 只做这一件事：文字 → 最像的几个地点（名字、地址、区、城市、坐标）。定位用的是手机自己的，算距离是下面的 distanceKm，
 * 「看地图」是客户端跳出去开地图 App，这三样都不经过地图服务。
 *
 * 2026-11-29 用用户申请的高德「Web 服务」Key 试过 13 个成都的地点，结论（所以才是「列几个让发起人自己点」，而不是直接用第一个）：
 *   - 真有的、说得具体的地方（地铁口、商场、景区、茶馆）查得准；
 *   - 高德几乎不说「找不到」：编一个不存在的地方它也给出几个名字像的；同名的很多（「万达广场」800 个）；
 *   - 「地理编码」接口对地点名靠不住，所以用的是「关键字搜索」。
 *
 * 用哪家靠环境变量切（GEO_PROVIDER，默认 amap；off = 不查）。高德对公司商用要买许可（没买的 Key 官方说只供短期少量测试），
 * 上架前用户会再定一次：买、不买继续用、或者换成天地图。换的时候只在这里加一种 search 的实现，别处不用动。
 * 查不了（没配 Key、连不上、被限了）时返回 ok=false，活动模块会退回「发起人手机的位置」，活动照样能发。
 */

/** 查到的一个地点。lat / lng 已经换算成手机定位那一套坐标（WGS-84）；sig 是服务器签的，发布时原样交回来，防止客户端自己编坐标 */
export interface PlacePick {
  name: string;
  /** 地址（街道门牌，或者地铁几号线） */
  addr: string;
  /** 区 / 县 */
  district: string;
  /** 城市，不带「市」 */
  city: string;
  lat: number;
  lng: number;
  sig: string;
}

export type PlaceResult = { ok: true; list: PlacePick[] } | { ok: false; reason: 'off' | 'down' };

const PI = Math.PI;
const A = 6378245.0;
const EE = 0.00669342162296594323;

function outOfChina(lat: number, lng: number): boolean {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}
function tLat(x: number, y: number): number {
  let r = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  r += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  r += ((20.0 * Math.sin(y * PI) + 40.0 * Math.sin((y / 3.0) * PI)) * 2.0) / 3.0;
  r += ((160.0 * Math.sin((y / 12.0) * PI) + 320 * Math.sin((y * PI) / 30.0)) * 2.0) / 3.0;
  return r;
}
function tLng(x: number, y: number): number {
  let r = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  r += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  r += ((20.0 * Math.sin(x * PI) + 40.0 * Math.sin((x / 3.0) * PI)) * 2.0) / 3.0;
  r += ((150.0 * Math.sin((x / 12.0) * PI) + 300.0 * Math.sin((x / 30.0) * PI)) * 2.0) / 3.0;
  return r;
}
function delta(lat: number, lng: number): [number, number] {
  let dLat = tLat(lng - 105.0, lat - 35.0);
  let dLng = tLng(lng - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((A * (1 - EE)) / (magic * sqrtMagic)) * PI);
  dLng = (dLng * 180.0) / ((A / sqrtMagic) * Math.cos(radLat) * PI);
  return [dLat, dLng];
}

/**
 * 手机定位的坐标（WGS-84）→ 国内地图用的坐标（GCJ-02，高德、苹果地图在国内都是这一套）。
 * 两套差几百米，所以：算距离统一用 WGS-84；给客户端「看地图」用的坐标要换成 GCJ-02。
 */
export function wgsToGcj(lat: number, lng: number): [number, number] {
  if (outOfChina(lat, lng)) return [lat, lng];
  const [dLat, dLng] = delta(lat, lng);
  return [lat + dLat, lng + dLng];
}

/** 反过来：GCJ-02 → WGS-84。没有精确的反算公式，迭代几次，误差在 1 米以内 */
export function gcjToWgs(lat: number, lng: number): [number, number] {
  if (outOfChina(lat, lng)) return [lat, lng];
  let wLat = lat;
  let wLng = lng;
  for (let i = 0; i < 4; i++) {
    const [dLat, dLng] = delta(wLat, wLng);
    wLat = lat - dLat;
    wLng = lng - dLng;
  }
  return [wLat, wLng];
}

/** 两个点之间的直线距离（公里）。两个点要是同一套坐标 */
export function distanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = (d: number) => (d * PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371.0088 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** 城市名统一成不带「市」的写法（和 user.city_name 一样）：成都市 → 成都 */
export function cityOf(raw: unknown): string {
  return String(raw ?? '').trim().replace(/市$/, '').slice(0, 30);
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v : '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);

@Injectable()
export class PlaceService {
  private readonly logger = new Logger('Place');

  private get provider(): string {
    return (process.env.GEO_PROVIDER ?? 'amap').trim().toLowerCase();
  }
  private get amapKey(): string {
    return (process.env.AMAP_KEY ?? '').trim();
  }
  /** 现在能不能查（没配 Key、或者关掉了就是不能） */
  get enabled(): boolean {
    return this.provider === 'amap' && !!this.amapKey;
  }

  /** 查最像的几个地点（最多 3 个）。city 是不带「市」的城市名，可以为空 */
  async search(q: string, city: string): Promise<PlaceResult> {
    const text = str(q, 60);
    if (!this.enabled) return { ok: false, reason: 'off' };
    if (text.length < 2) return { ok: true, list: [] };
    try {
      let rows = await this.amap(text, cityOf(city), true);
      // 限定在这个城市里一个都没有：放开城市再查一次（比如人在成都、活动办在眉山）
      if (!rows.length && city) rows = await this.amap(text, cityOf(city), false);
      return { ok: true, list: rows.slice(0, 3).map((r) => this.sign(r)) };
    } catch (e) {
      this.logger.warn(`查地点出错「${text}」: ${e instanceof Error ? e.message : e}`);
      return { ok: false, reason: 'down' };
    }
  }

  /** 高德「关键字搜索」。出错（Key 不对、超量、IP 不在白名单…）抛出去，由 search 记日志 */
  private async amap(text: string, city: string, cityLimit: boolean): Promise<Omit<PlacePick, 'sig'>[]> {
    const qs = new URLSearchParams({ key: this.amapKey, keywords: text, offset: '6', page: '1' });
    if (city) { qs.set('city', city); qs.set('citylimit', cityLimit ? 'true' : 'false'); }
    const res = await fetch(`https://restapi.amap.com/v3/place/text?${qs.toString()}`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`高德 HTTP ${res.status}`);
    const body: any = await res.json();
    if (body?.status !== '1') throw new Error(`高德 ${body?.infocode ?? ''} ${body?.info ?? ''}`.trim());
    const out: Omit<PlacePick, 'sig'>[] = [];
    for (const p of Array.isArray(body.pois) ? body.pois : []) {
      const [gLng, gLat] = String(p?.location ?? '').split(',').map(Number);
      if (!Number.isFinite(gLat) || !Number.isFinite(gLng)) continue;
      const name = str(p?.name, 80);
      if (!name) continue;
      const [lat, lng] = gcjToWgs(gLat, gLng);
      out.push({
        name,
        // 没有地址时高德给的是空数组，不是空字符串
        addr: str(p?.address, 120),
        district: str(p?.adname, 30),
        // 直辖市的 cityname 就是「北京市」；个别地点 cityname 是空的，用省名顶上
        city: cityOf(str(p?.cityname, 30) || str(p?.pname, 30)),
        lat: Number(lat.toFixed(6)),
        lng: Number(lng.toFixed(6)),
      });
    }
    return out;
  }

  private sigOf(p: Omit<PlacePick, 'sig'>): string {
    const secret = `place:${process.env.JWT_SECRET ?? ''}`;
    return createHmac('sha256', secret)
      .update([p.name, p.addr, p.district, p.city, p.lat.toFixed(6), p.lng.toFixed(6)].join('|'))
      .digest('hex')
      .slice(0, 32);
  }
  private sign(p: Omit<PlacePick, 'sig'>): PlacePick {
    return { ...p, sig: this.sigOf(p) };
  }

  /** 发布时客户端交回来的那个地点是不是我们给出去的（没被改过）。是就返回整理好的，不是返回 null */
  verify(raw: any): Omit<PlacePick, 'sig'> | null {
    const lat = Number(raw?.lat);
    const lng = Number(raw?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    const p = { name: str(raw?.name, 80), addr: str(raw?.addr, 120), district: str(raw?.district, 30), city: str(raw?.city, 30), lat, lng };
    if (!p.name) return null;
    const want = Buffer.from(this.sigOf(p));
    const got = Buffer.from(str(raw?.sig, 64));
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    return p;
  }
}
