# -*- coding: utf-8 -*-
"""
把领队入驻说明片渲染成 mp4（竖屏 1080×1920，30 帧）。

  python design/video/leader/render.py --fake --keys     没有配音也能看画面：按字数估时长，只出每个画面的一张图（out/keys/*.jpg）
  python design/video/leader/render.py --keys            用真配音的时长，只出关键帧
  python design/video/leader/render.py                   出成片 out/leader.mp4（配音 + 画面）

配音在 E:\\liuliang\\21-AI涨潮-竖版口播\\制作\\work\\hn-leader\\vo\\（voice.py 生成的候选 + check_voice.py 挑出来的 pick.json）。
要换某一句用哪一版：改 pick.json 里那一句的文件名再跑一遍（画面要重渲，约十几分钟）。
画面是 page.html（按时间 t 画），手机页面的截图是 capture.py 拍的 shots/。要 ffmpeg 在 PATH 里。
"""
import io, json, os, subprocess, sys, wave
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace', line_buffering=True)
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'out')
VO = r'E:\liuliang\21-AI涨潮-竖版口播\制作\work\hn-leader\vo'
FPS = 30
SR = 24000
FAKE = '--fake' in sys.argv
KEYS = '--keys' in sys.argv


def timeline(cfg):
    """每一句从第几秒到第几秒。返回 (tl, 每句用的 wav)"""
    pick = {} if FAKE else json.load(open(os.path.join(VO, 'pick.json'), encoding='utf-8'))
    lines, wavs, t = [], [], cfg.get('lead', 0.6)
    for i, ln in enumerate(cfg['lines']):
        if FAKE:
            dur, f = max(0.9, len(ln['vo']) / 4.6), None
        else:
            f = os.path.join(VO, pick[str(i)])
            with wave.open(f, 'rb') as w:
                assert w.getframerate() == SR and w.getnchannels() == 1 and w.getsampwidth() == 2, f
                dur = w.getnframes() / SR
        lines.append({'i': i, 't0': round(t, 3), 't1': round(t + dur, 3), 'text': ln['text'], 'scene': ln['scene'], 'shot': ln['shot']})
        wavs.append(f)
        nxt = cfg['lines'][i + 1] if i + 1 < len(cfg['lines']) else None
        t += dur + (0 if nxt is None else ln.get('gap', cfg.get('scene_gap', 0.9) if nxt['scene'] != ln['scene'] else cfg.get('gap', 0.32)))
    return {'dur': round(t + cfg.get('tail', 2.2), 3), 'fps': FPS, 'lines': lines}, wavs


def build_audio(tl, wavs, path):
    """把每一句按时间轴摆好，中间填静音，写成一条 24k 单声道 wav"""
    total = int(tl['dur'] * SR)
    buf = bytearray(total * 2)
    for ln, f in zip(tl['lines'], wavs):
        with wave.open(f, 'rb') as w:
            data = w.readframes(w.getnframes())
        a = int(ln['t0'] * SR) * 2
        buf[a:a + len(data)] = data[:max(0, len(buf) - a)]
    with wave.open(path, 'wb') as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes(bytes(buf))


def handle(route):
    u = urlparse(route.request.url)
    f = os.path.join(HERE, u.path.lstrip('/').replace('/', os.sep))
    return route.fulfill(path=f) if os.path.isfile(f) else route.fulfill(status=404, body='not found')


def main():
    cfg = json.load(open(os.path.join(HERE, 'script.json'), encoding='utf-8'))
    meta = json.load(open(os.path.join(HERE, 'shots', 'meta.json'), encoding='utf-8'))
    tl, wavs = timeline(cfg)
    os.makedirs(OUT, exist_ok=True)
    json.dump(tl, open(os.path.join(OUT, 'timeline.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    print('一共 %d 句，片长 %.1f 秒（%d 分 %02d 秒）%s' % (len(tl['lines']), tl['dur'], tl['dur'] // 60, tl['dur'] % 60, '，时长是按字数估的' if FAKE else ''))

    with sync_playwright() as p:
        b = None
        for ch in ('chrome', 'msedge'):
            try:
                b = p.chromium.launch(channel=ch, headless=True, args=['--no-proxy-server', '--force-color-profile=srgb'])
                break
            except Exception:
                continue
        if not b:
            raise SystemExit('没找到 Chrome 也没找到 Edge')
        ctx = b.new_context(viewport={'width': 1080, 'height': 1920}, device_scale_factor=1, locale='zh-CN')
        ctx.route('**/*', handle)
        P = ctx.new_page()
        errs = []
        P.on('pageerror', lambda e: errs.append(str(e)[:200]))
        P.goto('http://video.local/page.html')
        P.evaluate('([tl, meta]) => init(tl, meta)', [tl, meta])
        P.evaluate('() => Promise.all([...document.images].map(i => i.decode ? i.decode().catch(() => 0) : 0)).then(() => document.fonts.ready).then(() => true)')
        print('字体：', P.evaluate("() => ['Noto Sans SC', 'Microsoft YaHei'].map(f => f + (document.fonts.check('40px \"' + f + '\"') ? ' 有' : ' 没有')).join('，')"))

        if KEYS:
            kd = os.path.join(OUT, 'keys')
            os.makedirs(kd, exist_ok=True)
            for f in os.listdir(kd):
                os.remove(os.path.join(kd, f))
            seen = set()
            # 片头（第一句旁白之前的实拍 + 片名）也出两张
            if tl['lines'][0]['t0'] > 2:
                for k, t in enumerate((1.0, tl['lines'][0]['t0'] - 0.9)):
                    P.evaluate('t => seek(t)', t)
                    P.screenshot(path=os.path.join(kd, 's0-%d-cold.jpg' % k), type='jpeg', quality=80)
            for ln in tl['lines']:
                # 每个画面一张：取这一句念到快完的时候（该出来的都出来了）
                t = max(ln['t0'] + 0.2, ln['t1'] - 0.15)
                P.evaluate('t => seek(t)', t)
                name = 's%d-%d-%02d.jpg' % (ln['scene'], ln['shot'], ln['i'])
                P.screenshot(path=os.path.join(kd, name), type='jpeg', quality=80)
                seen.add((ln['scene'], ln['shot']))
            print('关键帧 %d 张在 %s' % (len(tl['lines']), kd))
        else:
            if FAKE:
                raise SystemExit('出成片要真配音，去掉 --fake')
            vo = os.path.join(OUT, 'vo.wav')
            build_audio(tl, wavs, vo)
            silent = os.path.join(OUT, '_video.mp4')
            n = int(tl['dur'] * FPS)
            ff = subprocess.Popen(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'image2pipe', '-framerate', str(FPS), '-c:v', 'mjpeg', '-i', '-',
                                   '-c:v', 'libx264', '-preset', 'medium', '-crf', '21', '-maxrate', '3500k', '-bufsize', '7000k', '-pix_fmt', 'yuv420p', '-r', str(FPS), silent], stdin=subprocess.PIPE)
            for k in range(n):
                P.evaluate('t => seek(t)', k / FPS)
                ff.stdin.write(P.screenshot(type='jpeg', quality=93))
                if k % 300 == 0:
                    print('  渲染 %d / %d 帧' % (k, n))
            ff.stdin.close()
            if ff.wait() != 0:
                raise SystemExit('ffmpeg 出错')
            final = os.path.join(OUT, 'leader.mp4')
            subprocess.check_call(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-i', silent, '-i', vo, '-map', '0:v', '-map', '1:a', '-c:v', 'copy',
                                   '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000', '-ac', '2', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', '-shortest', final])
            os.remove(silent)
            print('成片：%s（%.1f MB）' % (final, os.path.getsize(final) / 1048576))
        print('页面报错：', errs or '没有')
        b.close()


if __name__ == '__main__':
    main()
