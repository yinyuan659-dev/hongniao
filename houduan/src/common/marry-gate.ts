import type { PrismaService } from '../prisma/prisma.service';

/**
 * "Is this person in a confirmed marriage" — asked by the recommendation / like code (match.service.ts), which must not
 * depend on the marriage module. Two people who both confirmed leave the pool: they are not recommended, get no
 * recommendations and cannot be liked (owner's decision 2026-12-12, design/18-xiemei-flow.html point 3).
 */

/** Of these people, the ones in a confirmed marriage (as id strings) */
export async function marriedAmong(prisma: PrismaService, ids: bigint[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!ids.length) return out;
  const rows = await prisma.marriage.findMany({
    where: { status: 'confirmed', OR: [{ userLowId: { in: ids } }, { userHighId: { in: ids } }] },
    select: { userLowId: true, userHighId: true },
  });
  const want = new Set(ids.map((i) => i.toString()));
  for (const r of rows) {
    if (want.has(r.userLowId.toString())) out.add(r.userLowId.toString());
    if (want.has(r.userHighId.toString())) out.add(r.userHighId.toString());
  }
  return out;
}

export async function isMarried(prisma: PrismaService, userId: bigint): Promise<boolean> {
  return (await marriedAmong(prisma, [userId])).has(userId.toString());
}
