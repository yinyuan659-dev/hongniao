import type { PrismaService } from '../prisma/prisma.service';
import type { ConnectionRegistry } from '../im/connection.registry';
import { offlinePush } from '../push/push.rules';

/**
 * 旅行款、收款码的提醒「留底」（2026-12-09）。
 *
 * 以前只有两种提醒：对方在线时弹一句话、页面上的红色数字。不在线的人回来以后看不到发生过什么。现在每一条都往 notification 表里记一条，
 * **和相亲活动的提醒并在消息页的同一行里**（GET /event/notices/summary、/event/notices 两个接口把这两种也算进去——见 event.service.ts 的
 * noticeSummary / notices）。这样已经装在手机上的 App 不用更新就看得到：那一行、红点、底部「消息」的数字都是原生按那两个接口画的。
 *
 * kind（notification.kind 最长 10 个字符）：
 *   pay    一笔旅行款有动静（有人说付了、领队确认 / 说没收到、取消、申请介入、平台给结论、提醒领队）。ref_id = pay_order.id
 *   payee  我的收款码审核有结果（通过 / 没通过 / 被平台作废）。ref_id = 0
 *   （marry、reward 两种见下面 PAY_NOTICE_KINDS 上面的英文说明）
 * 点了去哪由看的人是谁决定（payNoticeLinks）：付钱的人 → 那一笔的付款页；收钱的领队 → 那条线路「约单的人」；收款码 → 收款方式页。
 *
 * 手机不在线时弹系统通知：2026-12-12 起 iPhone 接了苹果的推送（src/push/），下面 writePayNotice 里顺手发一条；安卓还没有接厂商推送。
 */
/**
 * Two more kinds since 2026-12-12 (src/marry/):
 *   marry  marriage confirmation (someone says you two got married, the answer, both confirmed, revoked). ref_id = marriage.id   (2026-12-12, src/marry/)
 *   reward a referral reward for me (earned, paid out). ref_id = referral_reward.id
 */
export const PAY_NOTICE_KINDS = ['pay', 'payee', 'marry', 'reward'] as const;
export type PayNoticeKind = (typeof PAY_NOTICE_KINDS)[number];

/**
 * 记一条提醒，并叫这些人的消息页重新取一次（{ op: 'conv_refresh' }：原生、网页收到都会重新取消息列表、提醒那一行、底部的数字）。
 * 出错只写日志：提醒没记上不能让「我付了」「收到了」跟着失败。
 */
export async function writePayNotice(
  prisma: PrismaService, registry: ConnectionRegistry, userIds: bigint[],
  n: { kind: PayNoticeKind; title: string; body: string; refId: bigint; /** where a tapped phone push goes (path in the web app); default: the notices list */ link?: string }, onError: (e: unknown) => void = () => undefined,
) {
  const ids = [...new Map(userIds.map((u) => [u.toString(), u])).values()];
  if (!ids.length) return;
  try {
    await prisma.notification.createMany({ data: ids.map((userId) => ({ userId, kind: n.kind, title: n.title.slice(0, 60), body: n.body.slice(0, 200), refId: n.refId })) });
    await registry.deliver(ids, { op: 'conv_refresh' });
    // Phone push for whoever is not connected; a tap opens the notices list (where each line links to the right page for that person)
    offlinePush(registry, ids, { title: n.title || '一线牵', body: n.body || n.title, hn: { kind: 'notice', link: n.link || '/event/notices' }, threadId: `notice-${n.kind}` });
  } catch (e) {
    onError(e);
  }
}

/** 这些提醒点了各去哪一页（网页里的路径）；没地方可去的（那一笔已经删了）是 null。返回 Map<提醒 id, 路径> */
export async function payNoticeLinks(prisma: PrismaService, viewer: bigint, rows: { id: bigint; kind: string; refId: bigint }[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const orderIds = [...new Set(rows.filter((r) => r.kind === 'pay' && r.refId > 0n).map((r) => r.refId))];
  const orders = orderIds.length
    ? await prisma.payOrder.findMany({ where: { id: { in: orderIds }, payee: 'leader_qr' }, select: { id: true, userId: true, payeeUserId: true, biz: true, bizId: true } })
    : [];
  const omap = new Map(orders.map((o) => [o.id.toString(), o]));
  // Marriage notices open the page for "me and that person": the other one of the pair
  const marryIds = [...new Set(rows.filter((r) => r.kind === 'marry' && r.refId > 0n).map((r) => r.refId))];
  const marriages = marryIds.length ? await prisma.marriage.findMany({ where: { id: { in: marryIds } }, select: { id: true, userLowId: true, userHighId: true } }) : [];
  const mmap = new Map(marriages.map((m) => [m.id.toString(), m]));
  for (const r of rows) {
    if (r.kind === 'payee') {
      out.set(r.id.toString(), '/payee');
    } else if (r.kind === 'reward') {
      out.set(r.id.toString(), '/rewards');
    } else if (r.kind === 'marry') {
      const m = mmap.get(r.refId.toString());
      out.set(r.id.toString(), !m ? null : m.userLowId === viewer ? `/marry/${m.userHighId}` : m.userHighId === viewer ? `/marry/${m.userLowId}` : null);
    } else if (r.kind === 'pay') {
      const o = omap.get(r.refId.toString());
      out.set(r.id.toString(), !o ? null : o.userId === viewer ? `/trip/${o.bizId}/pay/${o.biz}` : o.payeeUserId === viewer ? `/leader/trip/${o.bizId}/orders` : null);
    }
  }
  return out;
}
