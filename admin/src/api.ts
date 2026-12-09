/**
 * 后台接口都在 /api/admin/ 下，要带管理员的登录令牌（登录后 7 天有效）。
 * 令牌只放在这个标签页里（sessionStorage）：关掉标签页就要重新登录，不留在浏览器里。
 */
const KEY = 'hn_admin_token';
let onLogout: (() => void) | null = null;

export const getToken = (): string => { try { return sessionStorage.getItem(KEY) ?? ''; } catch { return ''; } };
export const setToken = (t: string) => { try { if (t) sessionStorage.setItem(KEY, t); else sessionStorage.removeItem(KEY); } catch { /* 存不了就只在这次打开里有效 */ } };
/** 登录过期（接口回 401）时叫一声，App 回到登录页 */
export const setLogoutHandler = (fn: () => void) => { onLogout = fn; };

export class ApiError extends Error {
  constructor(message: string, readonly code: number) { super(message); }
}

export async function api<T = any>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch('/api/admin' + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(getToken() ? { Authorization: 'Bearer ' + getToken() } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('连不上服务器，看看网络', 0);
  }
  let json: any = null;
  try { json = await res.json(); } catch { /* 不是 JSON */ }
  if (!json) throw new ApiError(res.status === 429 ? '点得太快了，等一会儿再试' : `服务器没有正常回应（${res.status}）`, res.status);
  if (json.code !== 0) {
    if (json.code === 401 && path !== '/login') { setToken(''); onLogout?.(); }
    throw new ApiError(json.msg || '操作没成功', json.code);
  }
  return json.data as T;
}

export const get = <T = any>(path: string, query?: Record<string, string | number | undefined | null>) => {
  const q = Object.entries(query ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
  return api<T>('GET', path + (q ? '?' + q : ''));
};
export const post = <T = any>(path: string, body: unknown = {}) => api<T>('POST', path, body);
export const put = <T = any>(path: string, body: unknown = {}) => api<T>('PUT', path, body);

/** 分页列表接口的样子 */
export interface Paged<T> { list: T[]; total: number; page: number; size: number; counts: Record<string, number> }
/** 人的简况（各个列表里带的） */
export interface Brief { id: string; shortId?: string | null; nickname?: string; avatar?: string; gender?: number; status?: number }
