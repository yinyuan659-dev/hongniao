import { BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { compact, normalize, SEX_TRADE } from './spam-filter';

/**
 * 违法有害词过滤（2026-12-02，为公安的安全评估补的）。用户自己写、别人看得到的文字，存库 / 发出去之前都过一遍：
 * 昵称、签名、动态、评论、聊天里的文字消息、群名和群公告、相亲活动、线路、领队介绍。
 *
 *   - 内置词表在下面（ILLEGAL），只放「出现了基本就是违法有害信息」的词，宁可少也不误伤正常聊天：
 *     所以没有单个的「赌」「毒」「枪」，也没有「赌博」「吸毒」（相亲资料里常写「不赌博、不吸毒」）。
 *   - 色情招嫖用 spam-filter.ts 里现成的那一组（SEX_TRADE）。广告 / 引流那几层（spamReason）只用在相亲活动里，没有搬到这里。
 *   - 平台可以在后台追加自己的词：sys_setting 的 badwords_extra（一行一个），接口 GET / PUT /api/admin/badwords，最多 60 秒生效。
 *   - 匹配前先抹平：全角转半角、小写、去零宽字符，再去掉空格、标点和 emoji（防「冰 毒」「冰•毒」这类拆字）。
 *   - 命中就抛 BadWordException（400，客户端看到「内容里有不能发的词，请改一下再发」），不存、不发；
 *     哪个号、什么时候、在哪种内容里、命中了哪个词，由操作日志记下来（op-log.ts：action = block.场景），**不记原文**。
 */

export type TextScene = 'nickname' | 'signature' | 'moment' | 'comment' | 'message' | 'group' | 'event' | 'trip' | 'intro';

export const BAD_WORD_MSG = '内容里有不能发的词，请改一下再发';

export class BadWordException extends BadRequestException {
  constructor(readonly scene: TextScene, readonly why: string) {
    super(BAD_WORD_MSG);
  }
}

/** 内置词表：[类别, 规则]。在「抹平以后」的文字上匹配，所以只写小写、不带空格 */
const ILLEGAL: [string, RegExp][] = [
  ['邪教 / 分裂 / 暴恐', /法轮功|法轮大法|全能神|东突|藏独|疆独|台独|港独|伊斯兰国|(?<![a-z])isis(?![a-z])|颠覆国家政权|分裂国家/],
  ['枪支爆炸物', /枪支|买枪|卖枪|气枪|猎枪|仿真枪|炸药|雷管|管制刀具|弓弩/],
  ['毒品 / 迷药', /冰毒|海洛因|麻古|摇头丸|可卡因|(?<![a-z0-9])k粉(?![丝色红])|氯胺酮|迷奸|迷药|迷幻药|听话水|乖乖水|催情水|催情药/],
  ['赌博', /网赌|博彩|六合彩|时时彩|百家乐|赌球|赌盘|真人荷官|娱乐城|返水/],
  ['诈骗 / 黑产', /刷单|代开发票|办假证|假证件|假币|洗黑钱|信用卡套现|花呗套现|裸贷|校园贷|代孕|卖肾|卖卵|买卖银行卡|收购银行卡|出售身份证|收购身份证|杀猪盘|跑分平台|黑客接单/],
  ['涉未成年人', /幼女|幼交|恋童|儿童色情|未成年色情/],
  ['色情', /黄片|(?<![a-z])a片(?!区)|av资源|成人视频|成人网站|黄色网站|色情片|色情视频|色情网|色情直播|裸照|福利视频|兽交|乱伦/],
];

/** 昵称、群名里不能冒充平台 */
const IMPERSONATE = /官方|客服|管理员|系统通知|系统消息|工作人员|一线牵/;

const KEY_EXTRA = 'badwords_extra';
const CACHE_MS = 60_000;
const EXTRA_MAX = 2000;
let extra: string[] = [];
let extraAt = 0;

const flat = (s: string) => compact(normalize(s));

/** 后台追加的词（抹平以后的样子）。清洗：去空的、太短的（1 个字误伤太多）、重复的 */
function cleanExtra(words: unknown): string[] {
  const list = Array.isArray(words) ? words : String(words ?? '').split(/\r?\n/);
  const out: string[] = [];
  for (const w of list) {
    const f = flat(String(w ?? ''));
    if (f.length >= 2 && f.length <= 30 && !out.includes(f)) out.push(f);
    if (out.length >= EXTRA_MAX) break;
  }
  return out;
}

/** 把后台追加的词读进内存（60 秒读一次；读不到就用上一次的） */
export async function refreshBadwords(prisma: PrismaService, force = false): Promise<void> {
  if (!force && Date.now() - extraAt < CACHE_MS) return;
  try {
    const row = await prisma.sysSetting.findUnique({ where: { key: KEY_EXTRA } });
    extra = cleanExtra(row?.value ?? '');
    extraAt = Date.now();
  } catch {
    /* 数据库一时读不到：照用内置的和上一次读到的 */
  }
}

export async function getExtraWords(prisma: PrismaService): Promise<string[]> {
  await refreshBadwords(prisma, true);
  return [...extra];
}

export async function setExtraWords(prisma: PrismaService, words: unknown): Promise<string[]> {
  const list = cleanExtra(words);
  const value = list.join('\n');
  await prisma.sysSetting.upsert({ where: { key: KEY_EXTRA }, create: { key: KEY_EXTRA, value }, update: { value } });
  extra = list;
  extraAt = Date.now();
  return [...extra];
}

/** 内置词表有几类、几条规则（给后台看个数，不把词表吐出去） */
export const BUILTIN_GROUPS = ILLEGAL.length + 1;

/** 这段文字里有没有违法有害词：有就返回「类别「词」」，没有返回 null。只看内置的和已经读进内存的追加词 */
export function illegalReason(text: string, scene?: TextScene): string | null {
  const f = flat(text ?? '');
  if (!f) return null;
  for (const [label, re] of ILLEGAL) {
    const m = f.match(re);
    if (m) return `${label}「${m[0]}」`;
  }
  const s = f.match(SEX_TRADE);
  if (s) return `色情招嫖「${s[0]}」`;
  const hit = extra.find((w) => f.includes(w));
  if (hit) return `平台追加「${hit}」`;
  if (scene === 'nickname' || scene === 'group') {
    const p = f.match(IMPERSONATE);
    if (p) return `冒充平台「${p[0]}」`;
  }
  return null;
}

/** 不读库的检查（纯函数里用，比如线路、活动的字段清洗）：命中就抛 BadWordException */
export function checkText(scene: TextScene, ...parts: (string | null | undefined)[]): void {
  const why = illegalReason(parts.filter(Boolean).join('\n'), scene);
  if (why) throw new BadWordException(scene, why);
}

/** 存库 / 发出去之前调用：先把后台追加的词读进来（60 秒一次），再检查 */
export async function assertText(prisma: PrismaService, scene: TextScene, ...parts: (string | null | undefined)[]): Promise<void> {
  if (!parts.some((p) => p && p.trim())) return;
  await refreshBadwords(prisma);
  checkText(scene, ...parts);
}
