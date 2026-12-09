/**
 * 上传前把图片收拾一下（2026-12-09，先用在注册页的头像上）。
 *
 * 为什么：选图框是「什么图片都能选」，而服务器只收 JPG、PNG、WebP、GIF（houduan/src/upload/upload.service.ts）。
 * iPhone 相册里的 HEIC、还有 AVIF、BMP 这些传上去会被拒，以前只回一句「不支持的文件类型」，用户不知道该怎么办。
 * 现在：服务器不收的格式、或者太大的图，先在浏览器里画到画布上、转成 JPG、长边缩到 maxSide 以内再传。
 * 浏览器自己都打不开的图（比如安卓的浏览器打不开 HEIC）转不了，抛 BadImageError，页面上提示换一张。
 */

const SERVER_OK = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
/** 服务器收的格式、又不超过这么大的，原样传，不折腾 */
const KEEP_BYTES = 1_000_000;

/** 这张图浏览器打不开、服务器也不收 */
export class BadImageError extends Error {
  constructor() {
    super('bad image');
  }
}

function load(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => (img.naturalWidth > 0 && img.naturalHeight > 0 ? resolve(img) : reject(new Error('empty')));
    img.onerror = () => reject(new Error('decode'));
    img.src = url;
  });
}

/** 返回可以直接上传的图片文件：要么就是原来那个，要么是转好的 JPG */
export async function toUploadImage(file: File, maxSide = 1280): Promise<File> {
  const serverOk = SERVER_OK.includes(file.type);
  // 动图转了就不动了，原样传
  if (serverOk && (file.type === 'image/gif' || file.size <= KEEP_BYTES)) return file;
  const url = URL.createObjectURL(file);
  try {
    const img = await load(url);
    const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * k));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * k));
    const g = canvas.getContext('2d');
    if (!g) throw new Error('no canvas');
    // JPG 没有透明：透明的地方垫成白的，不然会变黑
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.86));
    if (!blob || blob.size < 100) throw new Error('no blob');
    return new File([blob], (file.name.replace(/\.[^.]*$/, '') || 'image') + '.jpg', { type: 'image/jpeg' });
  } catch {
    // 转不了：本来就是服务器收的格式（只是大了点）就原样传；不是的话没办法，让用户换一张
    if (serverOk) return file;
    throw new BadImageError();
  } finally {
    URL.revokeObjectURL(url);
  }
}
