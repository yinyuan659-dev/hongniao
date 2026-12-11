import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import { readFile, rm, writeFile } from 'fs/promises';
import * as Minio from 'minio';
import { tmpdir } from 'os';
import { join } from 'path';

/** busboy 把 multipart 里直接写的 UTF-8 文件名按 latin1 解码，中文会变乱码；能还原成合法 UTF-8 的就还原 */
function fixName(n: string) {
  if (/[^\x00-\xff]/.test(n)) return n;
  const u = Buffer.from(n, 'latin1').toString('utf8');
  return u.includes('\ufffd') ? n : u;
}

function cleanName(n: string) {
  const base = n.replace(/^.*[\\/]/, '').replace(/[\x00-\x1f\x7f"]/g, '').trim();
  return (base || 'file').slice(0, 255);
}

/** 聊天文件上限 100MB（十进制）：再大 Cloudflare 免费版直接回 413，到不了源站 */
export const FILE_MAX_SIZE = 100_000_000;
export const VIDEO_MAX_SIZE = 200 * 1024 * 1024;

/** ffmpeg 转成 AAC m4a（单声道 64k） */
async function toM4a(input: Buffer): Promise<Buffer> {
  const base = join(tmpdir(), `voice-${randomUUID()}`);
  try {
    await writeFile(`${base}.in`, input);
    await new Promise<void>((res, rej) =>
      execFile('ffmpeg', ['-y', '-loglevel', 'error', '-i', `${base}.in`, '-vn', '-ac', '1', '-c:a', 'aac', '-b:a', '64k', '-f', 'mp4', `${base}.m4a`], { timeout: 30_000 }, (err, _o, stderr) =>
        err ? rej(new Error(`ffmpeg: ${String(stderr || err.message).slice(0, 200)}`)) : res(),
      ),
    );
    const out = await readFile(`${base}.m4a`);
    if (out.length < 100) throw new Error('ffmpeg 输出为空');
    return out;
  } finally {
    await rm(`${base}.in`, { force: true });
    await rm(`${base}.m4a`, { force: true });
  }
}

const ALLOWED: Record<string, string[]> = {
  image: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
  video: ['video/mp4', 'video/quicktime'],
  audio: ['audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/m4a', 'audio/x-m4a', 'audio/webm', 'audio/ogg', 'audio/wav', 'audio/3gpp', 'application/octet-stream'],
};

@Injectable()
export class UploadService implements OnModuleInit {
  private readonly logger = new Logger('Upload');
  private readonly client: Minio.Client;
  private readonly bucket: string;

  constructor(config: ConfigService) {
    this.bucket = config.get<string>('MINIO_BUCKET') ?? 'peiwan';
    this.client = new Minio.Client({
      endPoint: config.get<string>('MINIO_ENDPOINT') ?? '127.0.0.1',
      port: Number(config.get('MINIO_PORT') ?? 9000),
      useSSL: false,
      accessKey: config.get<string>('MINIO_ACCESS_KEY') ?? '',
      secretKey: config.get<string>('MINIO_SECRET_KEY') ?? '',
      // 分片默认 64MB 且整片放内存，150MB 视频要多占 160MB 堆；8MB 一片只多十几 MB
      partSize: 8 * 1024 * 1024,
    });
  }

  async onModuleInit() {
    try {
      const exists = await this.client.bucketExists(this.bucket);
      if (!exists) {
        await this.client.makeBucket(this.bucket);
      }
      // 公共读：媒体通过 nginx /res/ 路径访问
      const policy = {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { AWS: ['*'] },
            Action: ['s3:GetObject'],
            Resource: [`arn:aws:s3:::${this.bucket}/*`],
          },
        ],
      };
      await this.client.setBucketPolicy(this.bucket, JSON.stringify(policy));
    } catch (e) {
      this.logger.warn(`MinIO 初始化失败（本地无 MinIO 时可忽略）: ${e}`);
    }
  }

  /** 上传文件，返回可经 nginx /res/ 访问的相对路径 */
  async upload(kind: 'image' | 'video' | 'audio', file: { buffer: Buffer; mimetype: string; size: number }) {
    const allowed = ALLOWED[kind];
    if (!allowed?.includes(file.mimetype)) throw new BadRequestException('不支持的文件类型');
    const maxSize = kind === 'image' ? 20 * 1024 * 1024 : kind === 'audio' ? 10 * 1024 * 1024 : VIDEO_MAX_SIZE;
    if (file.size > maxSize) throw new BadRequestException('文件过大');
    // 网页版录音是 webm / ogg（Opus），iOS 播不了，统一转成 m4a
    if (kind === 'audio' && /webm|ogg/.test(file.mimetype)) {
      const m4a = await toM4a(file.buffer).catch((e) => {
        this.logger.warn(`语音转码失败: ${e}`);
        return null;
      });
      if (m4a) file = { buffer: m4a, mimetype: 'audio/mp4', size: m4a.length };
    }

    const ext = kind === 'audio' && file.mimetype === 'audio/mp4' ? 'm4a' : file.mimetype.split('/')[1].replace('quicktime', 'mov').replace('x-m4a', 'm4a').replace('mpeg', kind === 'audio' ? 'mp3' : 'mpeg').replace('octet-stream', 'm4a');
    const object = `${kind}/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.${ext}`;
    await this.client.putObject(this.bucket, object, file.buffer, file.size, {
      'Content-Type': file.mimetype,
    });
    return { url: `/res/${this.bucket}/${object}` };
  }

  /** 视频：和聊天文件一样落盘后 fPutObject，不进 Node 堆（api 容器只有 512MB 内存） */
  async uploadVideoFile(file: { path: string; mimetype: string; size: number }) {
    if (!ALLOWED.video.includes(file.mimetype)) throw new BadRequestException('不支持的文件类型');
    if (file.size <= 0) throw new BadRequestException('文件是空的');
    if (file.size > VIDEO_MAX_SIZE) throw new BadRequestException('文件过大');
    const ext = file.mimetype === 'video/quicktime' ? 'mov' : 'mp4';
    const object = `video/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.${ext}`;
    await this.client.fPutObject(this.bucket, object, file.path, { 'Content-Type': file.mimetype });
    return { url: `/res/${this.bucket}/${object}` };
  }

  /**
   * 聊天里发的任意文件：multer 先落到临时文件，再流式写进 MinIO（api 容器只有 512MB 内存）。
   * /res/ 是同源公共读，存成 octet-stream + attachment，浏览器只会下载，不会把 html / svg 当页面打开。
   */
  async uploadChatFile(file: { path: string; originalname: string; mimetype: string; size: number }) {
    if (file.size <= 0) throw new BadRequestException('文件是空的');
    if (file.size > FILE_MAX_SIZE) throw new BadRequestException('文件超过 100MB');
    const name = cleanName(fixName(file.originalname || 'file'));
    const mime = /^[\w.+-]+\/[\w.+-]+$/.test(file.mimetype ?? '') ? file.mimetype.slice(0, 120) : 'application/octet-stream';
    const ext = (/\.([a-z0-9]{1,8})$/i.exec(name)?.[1] ?? 'bin').toLowerCase();
    const object = `file/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.${ext}`;
    const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/[\\"]/g, '_');
    const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    await this.client.fPutObject(this.bucket, object, file.path, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`,
    });
    return { url: `/res/${this.bucket}/${object}`, name, size: file.size, mime };
  }

  /**
   * 服务端复制一份用户上传的媒体（image/ video/ audio/ file/ 目录），返回新地址；其它地址原样返回。
   * 转发消息时用：原消息的文件被删时，转发出去的那份不能跟着失效。
   */
  async copy(url: string) {
    const prefix = `/res/${this.bucket}/`;
    const i = url.indexOf(prefix);
    if (i < 0) return url;
    const src = url.slice(i + prefix.length).split(/[?#]/)[0];
    const m = /^(image|video|audio|file)\/[\w./-]+?\.(\w{1,8})$/.exec(src);
    if (!m) return url;
    const object = `${m[1]}/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.${m[2]}`;
    try {
      await this.client.copyObject(this.bucket, object, `/${this.bucket}/${src}`);
    } catch (e: any) {
      this.logger.warn(`copy ${src}: ${e?.message ?? e}`);
      return url;
    }
    return `${url.slice(0, i)}${prefix}${object}`;
  }

  /** 删除站内资源（只认本 bucket 的 /res/<bucket>/ 路径，其它忽略） */
  async remove(url: string) {
    const prefix = `/res/${this.bucket}/`;
    if (!url?.startsWith(prefix)) return;
    await this.client.removeObject(this.bucket, url.slice(prefix.length).split(/[?#]/)[0]).catch((e) => this.logger.warn(`remove ${url}: ${e?.message}`));
  }

  // ---------- 私有存储（2026-12-09，支付第 2 步：收款码、付款截图） ----------
  // 上面那些文件都在公开读的桶里（知道地址谁都能开）。收款码、付款截图不能这样：放在另一个没有公开读的桶里，
  // 只能由后端取出来再交给有权看的人（本人、平台、要付钱 / 收钱的那一方）。外面拿 /res/<私有桶>/… 去开会被 MinIO 拒绝。

  private get privBucket() {
    return `${this.bucket}-private`;
  }
  private privReady = false;
  private async ensurePriv() {
    if (this.privReady) return;
    if (!(await this.client.bucketExists(this.privBucket))) await this.client.makeBucket(this.privBucket);
    this.privReady = true;
  }

  /** 私有存储里的文件名长这样：payee/2026-12-09/<uuid>.jpeg。别的样子一律不认（防止拿别的路径来取东西） */
  static isPrivKey(key: unknown, dir?: 'payee' | 'proof'): key is string {
    const m = typeof key === 'string' ? /^(payee|proof)\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}\.(jpeg|png|webp)$/.exec(key) : null;
    return !!m && (!dir || m[1] === dir);
  }

  /** 存一张图到私有存储（只收 JPG / PNG / WebP，最大 5MB），返回文件名 */
  async putPrivate(dir: 'payee' | 'proof', file: { buffer: Buffer; mimetype: string; size: number }): Promise<string> {
    if (file.size > 5 * 1024 * 1024) throw new BadRequestException('图片太大了，最大 5MB');
    if (file.size < 200) throw new BadRequestException('图片是空的');
    // 是什么图看文件开头的几个字节，不信上传时自己报的类型（报成图片、里面是别的东西的不收）
    const kind = UploadService.sniffImage(file.buffer);
    if (!kind) throw new BadRequestException('请传 JPG 或 PNG 的图片');
    await this.ensurePriv();
    const key = `${dir}/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.${kind}`;
    await this.client.putObject(this.privBucket, key, file.buffer, file.size, { 'Content-Type': `image/${kind}` });
    return key;
  }

  /** 看文件开头认出是哪种图：jpeg / png / webp；都不是返回 null */
  static sniffImage(b: Buffer | undefined): 'jpeg' | 'png' | 'webp' | null {
    if (!b || b.length < 12) return null;
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
    if (b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) return 'png';
    if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
    return null;
  }

  /** 从私有存储里取一张图。调用的地方要先查过这个人有没有权看 */
  async getPrivate(key: string): Promise<{ buffer: Buffer; mime: string }> {
    if (!UploadService.isPrivKey(key)) throw new BadRequestException('图片不对');
    await this.ensurePriv();
    const stream = await this.client.getObject(this.privBucket, key).catch(() => null);
    if (!stream) throw new BadRequestException('图片不在了');
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(c as Buffer);
    return { buffer: Buffer.concat(chunks), mime: `image/${key.split('.').pop()}` };
  }

  /** 私有存储里现在有哪些文件、各是什么时候传的（清理没人用的旧图时用；只列样子对的文件名） */
  async listPrivate(): Promise<{ key: string; at: Date }[]> {
    await this.ensurePriv();
    const out: { key: string; at: Date }[] = [];
    const stream = this.client.listObjectsV2(this.privBucket, '', true);
    for await (const o of stream as AsyncIterable<{ name?: string; lastModified?: Date }>) {
      if (o.name && UploadService.isPrivKey(o.name)) out.push({ key: o.name, at: o.lastModified ?? new Date() });
    }
    return out;
  }

  /** 从私有存储里删掉这些文件（样子不对的文件名不理）。调用的地方要先确认没有人还在用它们 */
  async removePrivate(keys: string[]): Promise<number> {
    const list = keys.filter((k) => UploadService.isPrivKey(k));
    if (!list.length) return 0;
    await this.ensurePriv();
    await this.client.removeObjects(this.privBucket, list);
    return list.length;
  }

  /**
   * 后台上传 apk：校验 zip 魔数（apk 就是 zip），按时间戳命名避免 CDN/浏览器缓存旧包，
   * 返回完整下载地址（PUBLIC_RES_BASE，默认 https://api.yyheart.com）供「App 版本」页直接保存。
   */
  async uploadApk(file: { buffer: Buffer; mimetype: string; size: number; originalname?: string }) {
    const b = file.buffer;
    const isZip = b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05 || b[2] === 0x07);
    if (!isZip || !/\.apk$/i.test(file.originalname ?? '.apk')) throw new BadRequestException('请上传 .apk 安装包');
    if (file.size > 200 * 1024 * 1024) throw new BadRequestException('安装包超过 200MB');

    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const object = `apk/peiwan-${stamp}.apk`;
    await this.client.putObject(this.bucket, object, b, file.size, {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Disposition': 'attachment; filename="peiwan.apk"',
    });
    const base = (process.env.PUBLIC_RES_BASE || 'https://api.yyheart.com').replace(/\/$/, '');
    return { url: `${base}/res/${this.bucket}/${object}`, size: file.size, object };
  }
}
