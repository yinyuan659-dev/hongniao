import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';

/**
 * iPhone App 里充牵豆：苹果内购（2026-12-11）。服务器那一半见 houduan/src/pay/iap.*.ts；
 * App 里调苹果购买的那一半在 iOS 工程里（Mac 那边做）。**两边的约定写在仓库的 ios/对接约定-内购与推送.md 里，改这里要一起改那个文件。**
 *
 * 只有三样都满足，充值页才变成「能买」的样子：
 *   1. 新版 App 声明自己会内购：原生在页面加载前注入 window.__hnIap = 1（数字，是这份约定的版本号）；
 *   2. 服务器上内购的开关开着（GET /pay/iap/config 的 on）；
 *   3. 原生向苹果问到了商品（至少一样）。
 * 少一样，这一页就和老版本 App 里一模一样（不出任何购买入口，也不多发任何请求给原生）。
 *
 * 分工：**购买、把凭证交给服务器、告诉苹果「交付完了」全由原生做**，网页只负责「显示有哪几档、点了告诉原生买哪个、等结果、刷新余额」。
 * 这样网页中途被关掉、网络断了，原生照样能把这笔交完（下次打开 App 也会补交），网页不经手凭证。
 *
 * 网页 → 原生（window.webkit.messageHandlers.peiwan.postMessage）：
 *   { type: 'iap', action: 'products', ids: string[] }     问这几个商品在苹果那边的标价
 *   { type: 'iap', action: 'buy', productId: string }      买这一个
 * 原生 → 网页（window.__hnIapEvent(obj)）：
 *   { kind: 'products', products: [{ id, displayPrice }] } 苹果认的那几个商品和标价（"¥5.00"）
 *   { kind: 'buy', productId, state, message?, beans?, balance? }   这一次购买的结果（每个 buy 一定回一条）
 *   { kind: 'credited', beans?, balance? }                 不是这一页发起的入账（上次没交付完的、家长批准了的），让页面刷新余额
 *
 * Bridge version 2 (2026-12-14): thank-you payments ("谢媒", pages/Marry.tsx) are bought the same way. An App that injects
 * window.__hnIap >= 2 also delivers purchases of the products in config.thanksProducts (com.wh.hongniang.thanks.<yuan>), and
 * its `credited` event carries `productId`, so a page can tell beans from a thank-you. A version 1 App never sees those
 * products: the thank-you page stays without any way to pay there.
 */

/** beans = topping up beans (AiFee.tsx) | thanks = a thank-you payment (Marry.tsx) */
export type IapKind = 'beans' | 'thanks';

/** 充值页上的一档 */
export interface IapItem {
  /** 苹果后台里的商品编号 */
  id: string;
  /** 到账多少牵豆（"5"）; "0" for a thank-you product */
  beans: string;
  /** The amount the server books for this product, in yuan (what is shown as the price is still Apple's `price`) */
  yuan: number;
  /** 苹果给的标价，带货币符号（"¥5.00"）。页面上显示的价格只用这个，不自己拼 */
  price: string;
}

/**
 * 一次购买的结果：
 *   credited 到账了 | dup 这笔早就到过账 | rejected 服务器不给入账 | off 服务器上内购关着（这笔购买留着，开了以后自动到账）
 *   | cancelled 用户自己取消了 | pending 还要等（比如要家长批准），批准以后自动到账 | failed 没买成 / 凭证没交上（message 是原因）
 *   | busy 上一笔还没完
 */
export type IapBuyState = 'credited' | 'dup' | 'rejected' | 'off' | 'cancelled' | 'pending' | 'failed' | 'busy';
export interface IapBuyResult {
  state: IapBuyState;
  message?: string;
  beans?: string;
  balance?: string | null;
}

interface IapConfig {
  on: boolean;
  products: { id: string; yuan: number; beans: string }[];
  /** Thank-you products; empty (or missing on an old server) unless that feature is switched on */
  thanksProducts?: { id: string; yuan: number }[];
}

type IapEvent =
  | { kind: 'products'; products?: { id?: unknown; displayPrice?: unknown }[] }
  | { kind: 'buy'; productId?: string; state?: IapBuyState; message?: string; beans?: string; balance?: string | null }
  | { kind: 'credited'; productId?: string; beans?: string; balance?: string | null };

/** 一次购买最多等这么久（用户可能在输密码、刷脸）。到点还没结果就让按钮恢复，钱和牵豆不受影响：原生那边该交的照样会交 */
const BUY_WAIT_MS = 10 * 60_000;

const STATES: IapBuyState[] = ['credited', 'dup', 'rejected', 'off', 'cancelled', 'pending', 'failed', 'busy'];

/** Thank-you products need bridge version 2: an older App would not deliver such a purchase to the server */
const MIN_BRIDGE: Record<IapKind, number> = { beans: 1, thanks: 2 };
const isThanksProduct = (id: unknown) => typeof id === 'string' && id.includes('.thanks.');

/** 是不是「声明了自己会内购」的新版 iPhone App (for thank-you payments: bridge version 2 or newer) */
export function iapCapable(kind: IapKind = 'beans'): boolean {
  const w = window as any;
  return Number(w.__hnIap) >= MIN_BRIDGE[kind] && !!w.webkit?.messageHandlers?.peiwan;
}

function post(msg: Record<string, unknown>): boolean {
  try {
    (window as any).webkit.messageHandlers.peiwan.postMessage({ type: 'iap', ...msg });
    return true;
  } catch {
    return false;
  }
}

const listeners = new Set<(e: IapEvent) => void>();
function listen(fn: (e: IapEvent) => void): () => void {
  const w = window as any;
  if (!w.__hnIapEvent) {
    w.__hnIapEvent = (e: unknown) => {
      if (!e || typeof e !== 'object') return;
      for (const l of [...listeners]) {
        try { l(e as IapEvent); } catch { /* 一个出错不影响别的 */ }
      }
    };
  }
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/**
 * 充值页用：返回 null = 这一页不走内购（不是新版 iPhone App、服务器没开、苹果那边没问到商品、还没问完）。
 * 返回了东西才出购买：items 是能买的几档，buy 买一个。onCredited：不是这一页发起的入账，让页面刷新余额。
 * kind = 'thanks': the same for the thank-you products (needs bridge version 2 and a non-empty config.thanksProducts);
 * onCredited then only hears about thank-you purchases, and with kind = 'beans' only about beans.
 */
export function useIap(onCredited: (r: IapBuyResult) => void, kind: IapKind = 'beans'): { items: IapItem[]; buy: (productId: string) => Promise<IapBuyResult> } | null {
  const [items, setItems] = useState<IapItem[] | null>(null);
  const credited = useRef(onCredited);
  credited.current = onCredited;
  /** 正在等结果的那一次购买 */
  const waiting = useRef<{ productId: string; done: (r: IapBuyResult) => void } | null>(null);

  useEffect(() => {
    if (!iapCapable(kind)) return;
    let alive = true;
    /** What the server sells of this kind, in the server's order */
    let wanted: { id: string; yuan: number; beans: string }[] | null = null;
    const off = listen((e) => {
      if (!alive) return;
      if (e.kind === 'products') {
        if (!wanted) return;
        const price = new Map<string, string>();
        for (const p of Array.isArray(e.products) ? e.products : []) {
          if (typeof p?.id === 'string' && typeof p.displayPrice === 'string' && p.displayPrice.trim()) price.set(p.id, p.displayPrice.trim().slice(0, 16));
        }
        // 只出「服务器认、苹果那边也有」的；顺序按服务器给的（从小到大）
        const list = wanted.filter((p) => price.has(p.id)).map((p) => ({ id: p.id, beans: p.beans, yuan: p.yuan, price: price.get(p.id)! }));
        setItems(list.length ? list : null);
      } else if (e.kind === 'buy') {
        const w = waiting.current;
        if (!w || (e.productId && e.productId !== w.productId)) return;
        waiting.current = null;
        w.done({ state: STATES.includes(e.state as IapBuyState) ? (e.state as IapBuyState) : 'failed', message: typeof e.message === 'string' ? e.message.slice(0, 120) : undefined, beans: e.beans, balance: e.balance });
      } else if (e.kind === 'credited') {
        // Bridge version 2 says which product it was; version 1 only ever delivers beans
        if (isThanksProduct(e.productId) !== (kind === 'thanks')) return;
        credited.current({ state: 'credited', beans: e.beans, balance: e.balance });
      }
    });
    void (async () => {
      try {
        const c = await api<IapConfig>('/pay/iap/config');
        if (!alive || !c?.on) return;
        const list = kind === 'thanks'
          ? (Array.isArray(c.thanksProducts) ? c.thanksProducts : []).map((p) => ({ id: p.id, yuan: p.yuan, beans: '0' }))
          : Array.isArray(c.products) ? c.products : [];
        if (!list.length) return;
        wanted = list;
        // 原生什么时候报回来都行（苹果那边慢的时候要几秒）；一直不报，页面就一直是老样子
        post({ action: 'products', ids: list.map((p) => p.id) });
      } catch {
        /* 取不到就当没开：页面保持老样子 */
      }
    })();
    return () => {
      alive = false;
      off();
      waiting.current?.done({ state: 'failed' });
      waiting.current = null;
    };
  }, [kind]);

  const buy = useCallback((productId: string) => new Promise<IapBuyResult>((resolve) => {
    if (waiting.current) return resolve({ state: 'busy' });
    let timer = 0;
    const done = (r: IapBuyResult) => {
      window.clearTimeout(timer);
      resolve(r);
    };
    waiting.current = { productId, done };
    timer = window.setTimeout(() => {
      if (waiting.current?.done === done) waiting.current = null;
      done({ state: 'failed', message: kind === 'thanks' ? '等了很久没有结果。如果已经付了款，这笔谢媒稍后会自动记上，不用再付一次' : '等了很久没有结果。如果已经付了款，牵豆稍后会自动到账，不用再买一次' });
    }, BUY_WAIT_MS);
    if (!post({ action: 'buy', productId })) {
      waiting.current = null;
      done({ state: 'failed', message: '这个版本的 App 不能购买' });
    }
  }), [kind]);

  return items ? { items, buy } : null;
}
