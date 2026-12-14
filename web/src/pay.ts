import { api } from './api';

/**
 * 充值（收款）在网页这边共用的小东西。后端见 houduan/src/pay/。
 *
 * 在哪打开的，决定这一页上出什么（用户 2026-12-09 定的）：
 *   browser      普通浏览器（电脑、手机都算，包括 iPhone 的 Safari）：直接跳支付宝付。
 *   wechat       微信里：微信打不开支付宝，提示换到浏览器里付。
 *   android_app  安卓 App 的内嵌网页：App 没接支付宝的 App 支付，跳到系统浏览器里付。
 *   ios_app      iPhone App 的内嵌网页：**不出现支付宝、浏览器这些付款入口**（App 里买虚拟商品只能用苹果内购，也不能引导去别处付）。
 *                新版 App 声明自己会内购时，充值页出苹果内购（iap.ts）；老版本什么入口都没有。
 */
export type PayEnv = 'browser' | 'wechat' | 'android_app' | 'ios_app';

export function payEnv(): PayEnv {
  const w = window as any;
  if (w.webkit?.messageHandlers?.peiwan) return 'ios_app';
  if (w.PeiwanNative) return 'android_app';
  if (/MicroMessenger/i.test(navigator.userAgent)) return 'wechat';
  return 'browser';
}

/** 下单后服务器给的：订单号、支付宝的付款地址（整页跳过去）、金额、哪时候到期 */
export interface PayStart {
  orderNo: string;
  url: string;
  amount: string;
  expireAt: string;
}

/** 付完跳回来问到的一笔订单（不带是谁的） */
export interface PayOrderView {
  orderNo: string;
  biz: string;
  /** pending 待付款 | paid 已付款 | closed 已关闭 | part_refund 部分退款 | refunded 已退款 */
  status: string;
  amount: string;
  beans: string;
  refunded: string;
  expireAt: string;
  paidAt: string | null;
}

const LAST = 'hn_pay_last';

/** 跳去支付宝之前记一下这一单：付完跳回来（或者中途点返回）时，回来的那一页靠它知道是哪一单、是从哪下的单 */
export function rememberOrder(no: string, via: 'web' | 'ticket') {
  try { localStorage.setItem(LAST, JSON.stringify({ no, via, at: Date.now() })); } catch { /* 存不了就算了 */ }
}

/** 这个浏览器里最近下的那一单（一小时以内的） */
export function lastOrder(): { no: string; via: 'web' | 'ticket' } | null {
  try {
    const o = JSON.parse(localStorage.getItem(LAST) ?? 'null');
    if (o && typeof o.no === 'string' && Date.now() - Number(o.at) < 3600_000) return { no: o.no, via: o.via === 'ticket' ? 'ticket' : 'web' };
  } catch { /* 当没有 */ }
  return null;
}

/** 登录着的网页里充值：下单，然后整页跳到支付宝 */
export async function payTopup(yuan: number): Promise<void> {
  const r = await api<PayStart>('/pay/topup', { method: 'POST', body: { yuan, client: 'web' } });
  rememberOrder(r.orderNo, 'web');
  location.href = r.url;
}

/** 凭条页里充值（给凭条上的那个号）：下单，然后整页跳到支付宝 */
export async function payByTicket(ticket: string, yuan: number): Promise<void> {
  const r = await api<PayStart>('/pay/ticket/topup', { method: 'POST', body: { ticket, yuan } });
  rememberOrder(r.orderNo, 'ticket');
  location.href = r.url;
}

/** A thank-you payment ("谢媒", pages/Marry.tsx) from a signed-in page in a normal browser: create the order, go to Alipay */
export async function payThanks(yuan: number): Promise<void> {
  const r = await api<PayStart>('/pay/thanks', { method: 'POST', body: { yuan, client: 'web' } });
  rememberOrder(r.orderNo, 'web');
  location.href = r.url;
}

/** WeChat / the Android App cannot pay in place: ask for a ticket that lets the phone's browser pay a thank-you for this account */
export function thanksTicket(): Promise<{ ticket: string; url: string }> {
  return api<{ ticket: string; url: string }>('/pay/ticket', { method: 'POST', body: { for: 'thanks' } });
}

/** The ticket page pays a thank-you for the account on the ticket */
export async function payThanksByTicket(ticket: string, yuan: number): Promise<void> {
  const r = await api<PayStart>('/pay/ticket/thanks', { method: 'POST', body: { ticket, yuan } });
  rememberOrder(r.orderNo, 'ticket');
  location.href = r.url;
}

/**
 * 安卓 App：让 App 用手机的系统浏览器打开一个网址（只开我们自己的域名，App 那边会再检查一遍）。
 * 老版本的 App 没有这个动作，返回 false，调用方改成让用户自己复制链接。
 */
export function openInBrowser(url: string): boolean {
  const w = window as any;
  try {
    if (typeof w.PeiwanNative?.openBrowser === 'function') {
      w.PeiwanNative.openBrowser(url);
      return true;
    }
  } catch { /* 交给调用方 */ }
  return false;
}

/** 复制一段文字，成功返回 true（不是 https 的页面、老的内嵌网页里没有 navigator.clipboard，用老办法兜一次） */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 往下走老办法 */ }
  try {
    const box = document.createElement('textarea');
    box.value = text;
    box.setAttribute('readonly', '');
    box.style.position = 'fixed';
    box.style.opacity = '0';
    document.body.appendChild(box);
    box.select();
    const ok = document.execCommand('copy');
    box.remove();
    return ok;
  } catch {
    return false;
  }
}
