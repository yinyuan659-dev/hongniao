/**
 * 推荐链接（2026-12-12 补上的）。链接长这样：https://gphnai.com/t/?u=推荐人的 6 位 ID（「推荐链接和海报」页 InviteCard.tsx 里的那个）。
 *
 * 老项目里 /t/ 是一张单独的落地页，这个仓库里没有：打开它落到的就是这个网页（nginx 找不到文件时回 index.html）。
 * 在补上这一段以前，链接里的 ID 没有人读，从链接来注册的人**不会**记到推荐人名下。现在：
 *   1. 网页一打开（main.tsx 最前面）就把 ?u= 里的 ID 记在这个浏览器里，给推荐人记一次「被打开」，然后进注册流程；
 *   2. 注册页看到记着的 ID：顶上出一行「××邀请你来」，注册时把它交给服务器（/auth/register 的 inviteCode）；
 *      服务器把新用户记到这个人名下（user.inviter_id），只在注册时记这一次，以后不变。
 * 已经注册过的设备打开别人的链接：照常进广场，不会改绑。
 * 领队：记到他名下的人，「旅行」页最上面一直是他（后端 trip.service.ts 按 inviter_id 找「我的领队」）。
 */

const KEY = 'hn_inviter';
/** 记多久：打开链接以后 7 天内在这个浏览器里注册都算 */
const KEEP_MS = 7 * 86400_000;
const okCode = (s: unknown): s is string => typeof s === 'string' && /^\d{6}$/.test(s);

/** 网页一打开就调一次：网址上带着 ?u=6 位 ID 的，记下来，然后把网址换成「进门」那一页 */
export function captureInvite(): void {
  let code: string | null = null;
  try {
    code = new URLSearchParams(location.search).get('u');
  } catch {
    return;
  }
  if (code === null) return;
  if (okCode(code)) {
    try { localStorage.setItem(KEY, JSON.stringify({ code, at: Date.now() })); } catch { /* 存不了（隐私模式）：这一次就绑不上，照常注册 */ }
    // 给推荐人记一次「被打开」（他的页面上「30 天内被打开」那个数）。失败不要紧
    // The server no longer uses this record to guess the inviter of App registrations (removed 2026-12-12): those users fill it in under "Me → My inviter" (/inviter).
    try {
      void fetch('/api/app/invite/click', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }), keepalive: true }).catch(() => undefined);
    } catch { /* 不要紧 */ }
  }
  // 不管 ID 对不对，网址都换掉：/t/?u=… 不是一个真的页面。ID 对的直接去「进门」（没注册 → 注册页）；不对的回首页
  try {
    history.replaceState(null, '', okCode(code) ? '/#/start' : '/');
  } catch { /* 换不了就算了 */ }
}

/** 这个浏览器里记着的推荐人 ID（7 天内的）；没有返回 null */
export function pendingInvite(): string | null {
  try {
    const o = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (o && okCode(o.code) && Date.now() - Number(o.at) < KEEP_MS) return o.code;
  } catch { /* 当没有 */ }
  return null;
}

export function clearInvite(): void {
  try { localStorage.removeItem(KEY); } catch { /* 不要紧 */ }
}
