/**
 * 装配冒烟：本机不连数据库、不连 Redis，只看整个后端的各个模块「装不装得起来」——
 * 每个服务要的依赖都找得到（找不到的话容器在服务器上一启动就挂）、支付模块的接口都登记上了。
 * 加了新的服务 / 控制器以后跑一下，比部署到服务器上才发现起不来强。
 *
 * 它不做的：不调任何 onModuleInit（所以不连库、不起定时任务）、不监听端口、不发任何请求。
 * 环境变量用的都是这里现编的假值（不读 .env，本机也没有 .env）。
 *
 * 用法（PowerShell）：cd houduan; npx ts-node scripts/wire-try.ts
 */
process.env.DATABASE_URL = 'mysql://nobody:nothing@127.0.0.1:1/none';
process.env.REDIS_URL = 'redis://127.0.0.1:1';
process.env.MASTER_KEY = '0123456789abcdef'.repeat(4);
process.env.JWT_SECRET = 'wire-try-only';

import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import Redis from 'ioredis';
import { AppModule } from '../src/app.module';
import { IapAdminController, IapController } from '../src/pay/iap.controller';
import { IapService } from '../src/pay/iap.service';
import { PayModule } from '../src/pay/pay.module';

let failed = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  if (!cond) failed++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}${!cond && detail !== undefined ? `  ← ${JSON.stringify(detail)}` : ''}`);
}

/** 一个控制器上登记了哪些接口（"GET /pay/iap/config" 这样） */
function routesOf(ctrl: { prototype: object }): string[] {
  const base = String(Reflect.getMetadata('path', ctrl) ?? '').replace(/^\/|\/$/g, '');
  const out: string[] = [];
  for (const name of Object.getOwnPropertyNames(ctrl.prototype)) {
    const fn = (ctrl.prototype as Record<string, unknown>)[name];
    if (typeof fn !== 'function' || name === 'constructor') continue;
    const method = Reflect.getMetadata('method', fn);
    if (method === undefined) continue;
    const sub = String(Reflect.getMetadata('path', fn) ?? '').replace(/^\/|\/$/g, '');
    out.push(`${RequestMethod[method]} /${[base, sub].filter(Boolean).join('/')}`);
  }
  return out;
}

// Redis 连不上会一直重试、往外打错误：这里不需要它，连接一建出来就断开
const quiet = (r: Redis) => { r.on('error', () => undefined); r.disconnect(); };

async function main() {
  console.log('一、整个后端装得起来（不连库、不连 Redis、不起定时任务）');
  let app: Awaited<ReturnType<typeof NestFactory.create>> | null = null;
  let err = '';
  try {
    app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  } catch (e) {
    err = String((e as Error)?.message ?? e).slice(0, 600);
  }
  ok(!!app, '所有模块的依赖都找得到', err);
  if (!app) return;
  try {
    const { RedisService } = await import('../src/redis/redis.service');
    const redis = app.get(RedisService, { strict: false });
    [redis.client, redis.pub, redis.sub].forEach(quiet);
  } catch { /* 拿不到就算了，结尾会直接退出 */ }

  console.log('二、支付模块的接口');
  const ctrls = (Reflect.getMetadata('controllers', PayModule) ?? []) as { name: string; prototype: object }[];
  const all = ctrls.flatMap((c) => routesOf(c));
  console.log(`    ${ctrls.length} 个控制器、${all.length} 个接口`);
  const want = ['GET /pay/iap/config', 'POST /pay/iap/finish', 'GET /admin/pay/iap', 'PUT /admin/pay/iap', 'GET /admin/pay/iap/log',
    'POST /pay/topup', 'GET /pay/result', 'POST /pay/alipay/notify', 'GET /admin/pay/orders', 'GET /admin/pay/stats'];
  ok(want.every((w) => all.includes(w)), '内购的五个接口和原来的充值接口都登记上了', want.filter((w) => !all.includes(w)));
  ok(!all.some((r) => /refund/i.test(r)), '没有任何带 refund 的接口（充了就不退）', all.filter((r) => /refund/i.test(r)));
  ok(new Set(all).size === all.length, '没有两个接口登记成同一个地址', all.filter((r, i) => all.indexOf(r) !== i));

  console.log('三、内购的服务拿得到、算得出账号编号');
  const iap = app.get(IapService, { strict: false });
  const c1 = app.get(IapController, { strict: false });
  const c2 = app.get(IapAdminController, { strict: false });
  ok(!!iap && !!c1 && !!c2 && typeof iap.core.finish === 'function', '内购的服务和两个控制器都建出来了');
}

main().then(() => {
  console.log(failed ? `\n有 ${failed} 项不对` : '\n全部通过');
  process.exit(failed ? 1 : 0);
}, (e) => {
  console.error(e);
  process.exit(1);
});
