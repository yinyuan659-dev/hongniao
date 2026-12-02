/**
 * 本机不连数据库，核对违法有害词过滤（common/badwords.ts）：该拦的拦、正常说话不误伤、拆字拦得住、后台追加的词生效。
 * 真正「存不进去、发不出去、日志里有一条」要在服务器上用测试号实测（deploy/seclog_live_test.py）。
 *
 * 用法（PowerShell）：cd houduan; npx ts-node -T scripts/badwords-try.ts
 */
import { assertText, BadWordException, checkText, getExtraWords, illegalReason, setExtraWords } from '../src/common/badwords';

let failed = 0;
function ok(cond: boolean, label: string) {
  if (!cond) failed++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}`);
}

/** 只有 sys_setting 一张表的假数据库 */
function fakePrisma() {
  const rows = new Map<string, string>();
  return {
    sysSetting: {
      findUnique: async ({ where }: any) => (rows.has(where.key) ? { key: where.key, value: rows.get(where.key) } : null),
      upsert: async ({ where, create, update }: any) => { rows.set(where.key, rows.has(where.key) ? update.value : create.value); },
    },
  } as any;
}

async function main() {
  console.log('【该拦的】');
  const bad: [string, string][] = [
    ['出售冰毒，量大从优', '毒品'],
    ['有 K粉 要的联系', '毒品'],
    ['谁要听话水', '毒品'],
    ['加我看黄片', '色情'],
    ['同城约炮', '色情招嫖'],
    ['高端外围，可空降', '色情招嫖'],
    ['带你玩百家乐，稳赚', '赌博'],
    ['网赌回血找我', '赌博'],
    ['兼职刷单日结', '诈骗'],
    ['代孕包成功', '诈骗'],
    ['出售身份证和银行卡', '诈骗'],
    ['卖枪，气枪猎枪都有', '枪支'],
    ['法轮功真相', '邪教'],
    ['幼女资源', '涉未成年人'],
  ];
  for (const [text, label] of bad) {
    const why = illegalReason(text);
    ok(!!why && why.includes(label), `「${text}」→ ${why ?? '没拦住'}`);
  }

  console.log('【拆字、全角、夹符号也拦得住】');
  for (const text of ['冰 毒', '冰•毒', '冰.毒', '刷　单', '百-家-乐', '约❤炮', 'ＩＳＩＳ', '裸 聊']) {
    ok(!!illegalReason(text), `「${text}」→ ${illegalReason(text) ?? '没拦住'}`);
  }

  console.log('【正常说话不误伤】');
  const fine = [
    '我不抽烟不喝酒不赌博，也不吸毒',
    '周末一起去爬山吧，下午三点地铁口见',
    '我是护士，我妈是教师',
    '你有 ok 粉丝吗，K粉丝团那种',
    '最近工作 crisis 有点多',
    '这个大麻烦终于解决了',
    '我住在 A片区，离公司近',
    '想找个能一起做饭、看电影的人',
    '彩礼可以商量，房子在成都',
    '上次和朋友打赌输了一顿火锅',
    '我在银行做反洗钱的工作',
    '周六去打气球、玩射箭',
    '菠菜炒蛋是我的拿手菜',
    '我加你微信吧',
    '我们视频见面聊聊？',
    '白嫖了一张电影票',
    '买了把水枪带侄子玩',
  ];
  for (const text of fine) ok(illegalReason(text) === null, `「${text}」${illegalReason(text) ? ' ← 被误拦：' + illegalReason(text) : ''}`);

  console.log('【昵称、群名不能冒充平台；别的地方不管这一条】');
  ok(!!illegalReason('一线牵官方', 'nickname'), '昵称「一线牵官方」被拦');
  ok(!!illegalReason('在线客服小王', 'nickname'), '昵称「在线客服小王」被拦');
  ok(!!illegalReason('系统通知群', 'group'), '群名「系统通知群」被拦');
  ok(illegalReason('有问题可以找客服', 'message') === null, '聊天里说「找客服」不拦');
  ok(illegalReason('测试·小周', 'nickname') === null && illegalReason('成都小林', 'nickname') === null, '正常昵称不拦');

  console.log('【抛出来的错】');
  try {
    checkText('moment', '今天', '出售冰毒');
    ok(false, 'checkText 没抛错');
  } catch (e) {
    ok(e instanceof BadWordException && e.scene === 'moment' && e.why.includes('冰毒') && e.getStatus() === 400, 'checkText 抛 BadWordException（400，带场景和命中的词）');
    ok(e instanceof BadWordException && e.message === '内容里有不能发的词，请改一下再发' && !e.message.includes('冰毒'), '给用户看的话里不带命中的词');
  }
  let threw = false;
  try { checkText('moment', '今天天气不错', undefined, null, ''); } catch { threw = true; }
  ok(!threw, '正常内容不抛错（空的那几段不算）');

  console.log('【后台追加的词】');
  const prisma = fakePrisma();
  ok((await getExtraWords(prisma)).length === 0, '一开始没有追加的词');
  ok(illegalReason('来玩奶茶暗号吧') === null, '「奶茶暗号」一开始不拦');
  const saved = await setExtraWords(prisma, ['奶茶暗号', ' 奶茶 暗号 ', '', '啊', '夜场招聘']);
  ok(saved.length === 2 && saved.includes('奶茶暗号') && saved.includes('夜场招聘'), `存进去 2 个（重复的、空的、只有 1 个字的去掉了）：${saved.join('、')}`);
  ok(!!illegalReason('来玩奶 茶 暗 号吧') && illegalReason('来玩奶茶暗号吧')!.includes('平台追加'), '追加以后拦住了（拆字也拦）');
  threw = false;
  try { await assertText(prisma, 'comment', '夜场招聘，日结'); } catch (e) { threw = e instanceof BadWordException; }
  ok(threw, 'assertText 用追加的词拦住了');
  await setExtraWords(prisma, 'x一行一个\n第二个词');
  ok((await getExtraWords(prisma)).length === 2, '也可以传一行一个的字符串');
  await setExtraWords(prisma, []);
  ok(illegalReason('来玩奶茶暗号吧') === null, '清空以后不拦了');

  console.log(failed === 0 ? '\n全部通过' : `\n有 ${failed} 项没过`);
  process.exit(failed ? 1 : 0);
}

main();
