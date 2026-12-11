import { CSSProperties, useEffect, useState } from 'react';
import { getToken } from './api';
import { lang } from './i18n';
import { BadImageError, toUploadImage } from './image';

/**
 * 支付第 2 步「领队用自己的收款码收旅行款」在网页端共用的类型和小零件（样稿 design/17-trip-pay.html）。
 * 规矩都在后端（houduan/src/pay/trip-pay.service.ts、payee.service.ts）。钱是用户扫领队的收款码直接付给领队的，平台不经手。
 * 这几页在 App 里也是用内嵌网页打开的。**iPhone 的 App 里不出付款入口**（见 pay.ts 的 payEnv）。
 */

export type QrKind = 'wx' | 'ali';
export const QR_NAME: Record<QrKind, string> = { wx: '微信', ali: '支付宝' };

/** 一张收款码给本人看的样子 */
export interface CodeView {
  /** none 没传 | ok 可以用 | review 审核中 | rejected 没通过 */
  state: 'none' | 'ok' | 'review' | 'rejected';
  /** 有一张正在用的（审核中时 = 原来那张还在用） */
  hasCode: boolean;
  hasPending: boolean;
  reject: string;
}
export interface PayeeMine { canSet: boolean; isLeader: boolean; name: string; wx: CodeView; ali: CodeView }

export interface PayLog { at: string; by: 'user' | 'leader' | 'admin' | 'system'; act: string; note?: string }
export interface PayOrderView {
  orderNo: string;
  biz: string;
  label: string;
  amount: string;
  /** claimed 等领队确认 | paid 已付 | denied 领队说没收到 | dispute 平台处理中（没有「已退」：付了就不退） */
  status: string;
  via: QrKind;
  proofs: number;
  log: PayLog[];
  createdAt: string;
  canAppeal: boolean;
  appealAt: string | null;
}
export interface PayItem {
  biz: string;
  label: string;
  amount: string;
  /** none 还没付 | locked 现在还不能付 | claimed | denied | dispute | paid */
  state: string;
  canPay?: boolean;
  why?: string;
  order: PayOrderView | null;
}
/** 一条线路要付哪几笔、我各付到哪一步了 */
export interface TripPayPlan {
  tripId: string;
  title: string;
  mode: string;
  text: string;
  leader: { id: string; nickname: string; avatar: string } | null;
  payee: { name: string; kinds: QrKind[] };
  member: boolean;
  items: PayItem[];
}

/** 一笔钱的状态小标 */
export function PayTag({ state, style }: { state: string; style?: CSSProperties }) {
  const [cls, label] = state === 'paid' ? ['on', '已付'] : state === 'claimed' ? ['wait', '等领队确认'] : state === 'denied' ? ['no', '领队说没收到']
    : state === 'dispute' ? ['no', '平台处理中'] : state === 'locked' ? ['off', '之后'] : ['wait', '还没付'];
  return <span className={`tp-st ${cls}`} style={style}>{label}</span>;
}

const p2 = (n: number) => String(n).padStart(2, '0');
/** 「12-10 20:31」 */
export function payTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/** 订单上记的一件事，说成一句话。me = 谁在看（用户看到「你」，领队看到「你」的地方不一样） */
export function logText(l: PayLog, me: 'user' | 'leader', leaderName: string): string {
  const u = me === 'user' ? '你' : '对方';
  const ld = me === 'leader' ? '你' : leaderName || '领队';
  switch (l.act) {
    case 'claim': return `${u}说付了`;
    case 'proof': return `${u}加了付款截图`;
    case 'confirm': return `${ld}确认收到了`;
    case 'deny': return `${ld}说还没收到`;
    case 'cancel': return `${u}取消了这一笔`;
    case 'appeal': return `${u}申请了平台介入`;
    case 'judge_paid': return '平台认定：这一笔已付';
    case 'judge_closed': return '平台认定：这一笔没付，已关闭';
    case 'judge_back': return '平台：请双方自己再协商';
    case 'remind': return `提醒了${ld}一次`;
    default: return l.act;
  }
}

/** 私有存储里的图（收款码、付款截图）：要带着登录身份去取，取回来变成只在这个页面里能用的地址 */
export function usePrivImg(path: string | null): { url: string; err: string } {
  const [st, setSt] = useState({ url: '', err: '' });
  useEffect(() => {
    if (!path) { setSt({ url: '', err: '' }); return; }
    let alive = true;
    let made = '';
    setSt({ url: '', err: '' });
    fetch(`/api${path}`, { headers: { Authorization: `Bearer ${getToken()}`, 'Accept-Language': lang() } })
      .then(async (r) => {
        if (!(r.headers.get('content-type') ?? '').startsWith('image/')) {
          const j = await r.json().catch(() => null);
          throw new Error(j?.msg || '图片打不开');
        }
        return r.blob();
      })
      .then((b) => { made = URL.createObjectURL(b); if (alive) setSt({ url: made, err: '' }); else URL.revokeObjectURL(made); })
      .catch((e) => alive && setSt({ url: '', err: (e as Error).message || '图片打不开' }));
    return () => { alive = false; if (made) URL.revokeObjectURL(made); };
  }, [path]);
  return st;
}

export function PrivImg({ path, style, className, onClick }: { path: string | null; style?: CSSProperties; className?: string; onClick?: () => void }) {
  const { url, err } = usePrivImg(path);
  if (!url) return <div className={className} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#f6f1f2', color: 'var(--hn-ink3)', fontSize: 12, textAlign: 'center', ...style }}>{err || '加载中…'}</div>;
  return <img className={className} src={url} alt="" style={{ objectFit: 'contain', background: '#fff', ...style }} onClick={onClick} />;
}

/**
 * 把一张图传到私有存储（dir = payee 收款码 | proof 付款截图），返回文件名（不是能直接打开的地址）。
 * 先在浏览器里收拾一下：服务器不收的格式、太大的图转成 JPG（image.ts）；打不开的图报「换一张」。
 */
export async function uploadPrivate(dir: 'payee' | 'proof', picked: File): Promise<string> {
  let file: File;
  try {
    // 收款码要扫得出来，边长留大一点
    file = await toUploadImage(picked, dir === 'payee' ? 1600 : 1280);
  } catch (e) {
    throw new Error(e instanceof BadImageError ? '这张图片用不了，请换一张 JPG 或 PNG 的图（比如截图）' : '图片处理失败，换一张试试');
  }
  const form = new FormData();
  form.append('file', file);
  const res = await fetch(`/api/upload/private/${dir}`, { method: 'POST', headers: { Authorization: `Bearer ${getToken()}`, 'Accept-Language': lang() }, body: form });
  if (res.status === 413) throw new Error('图片太大了，换一张小一点的');
  const json = await res.json().catch(() => null);
  if (!json || json.code !== 0) throw new Error(json?.msg || '图片没传上去，再试一次');
  return json.data.key as string;
}

/** 把私有存储里的图存到手机上（保存收款码）。成功返回 true；内嵌网页里存不了时返回 false，调用方提示「长按图片保存」 */
export function saveImage(url: string, filename: string): boolean {
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    return !(window as any).PeiwanNative && !(window as any).webkit?.messageHandlers?.peiwan;
  } catch {
    return false;
  }
}
