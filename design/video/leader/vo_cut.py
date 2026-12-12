# -*- coding: utf-8 -*-
"""
配音句首多出来的那个音，从声音上切掉（2026-12-12）。

克隆配音（F5-TTS）有个老毛病：参考录音的尾音会漏到生成结果的最前面，听起来像句首多了一个字
（「一带完一趟」「无在领队后台」）。换随机种子多半能躲开；有几句（开头是 带 / 队 / 在 / 钱 的）七个种子全带。
这个脚本对这几句的每个候选：
  1. 语音识别带上每个字的时间，对着稿子找出「正文第一个字」是从第几秒开始的；
  2. 在它前面一小段里找能量最低的地方下刀，切掉前面的，加 12 毫秒淡入；
  3. 把切好的再回听一遍：和稿子一样（同音字不算错）、句首没有多字，才算切成了。
切好的存成 <原名>_cut.wav（和候选放在一起），最后把每句切得最干净的那个写进 pick.json。

用法（要用装了 faster-whisper 的那个环境）：
  cd E:\\liuliang\\21-AI涨潮-竖版口播\\制作
  .venv-make\\Scripts\\python.exe E:\\hongniao\\design\\video\\leader\\vo_cut.py 0,2,14,29
"""
import difflib, io, json, os, re, sys, wave
import numpy as np

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace', line_buffering=True)
HERE = os.path.dirname(os.path.abspath(__file__))
VO = r'E:\liuliang\21-AI涨潮-竖版口播\制作\work\hn-leader\vo'
os.environ.setdefault('HF_HOME', r'E:\liuliang\21-AI涨潮-竖版口播\制作\models\hf')
os.environ.setdefault('HF_HUB_OFFLINE', '1')
PUNCT = re.compile(r"[\s，。、；：？！,.;:?!|“”\"'·\-—]")
norm = lambda s: PUNCT.sub('', s).lower()
SR = 24000


def read(path):
    with wave.open(path, 'rb') as w:
        assert w.getframerate() == SR and w.getnchannels() == 1 and w.getsampwidth() == 2
        return np.frombuffer(w.readframes(w.getnframes()), dtype='<i2').astype(np.float32) / 32768.0


def write(path, x):
    with wave.open(path, 'wb') as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes((np.clip(x, -1, 1) * 32767).astype('<i2').tobytes())


def pre_mode(i):
    """
    另一种办法（--pre）：句首那个字是爆破音、贴着切会伤到字头的句子（第 1 句「带完一趟」），让模型在前面多念一个「好。」
    （voice.py --only 0 --text "好。带完一趟，客人就散了。" --tag _pre），漏进来的杂音和「好」都在句号的停顿之前。
    这里在前 1.2 秒里找最长的那段停顿，在停顿里、离正文还有 45 毫秒的地方下刀。切完回听：不能还带着「好」，字要对。
    """
    cfg = json.load(open(os.path.join(HERE, 'script.json'), encoding='utf-8'))
    cands = json.load(open(os.path.join(VO, 'cands.json'), encoding='utf-8'))
    pick_path = os.path.join(VO, 'pick.json')
    pick = json.load(open(pick_path, encoding='utf-8'))
    ref = norm(cfg['lines'][i]['vo'])
    from faster_whisper import WhisperModel
    m = WhisperModel('medium', device='cpu', compute_type='int8')
    hear = lambda f: norm(''.join(s.text for s in m.transcribe(f, language='zh', initial_prompt='以下是普通话的句子。')[0]))
    print('line %d  稿子：%s' % (i, cfg['lines'][i]['vo']))
    best = None
    for name in sorted(n for n in cands[str(i)] if n.endswith('_pre.wav')):
        x = read(os.path.join(VO, name))
        hop = int(SR * 0.005)
        env = np.sqrt(np.convolve(x ** 2, np.ones(hop * 2) / (hop * 2), mode='same'))
        quiet = env < env.max() * 0.05
        runs, k, n = [], int(0.12 * SR), min(len(x), int(1.2 * SR))
        while k < n:
            if quiet[k]:
                j = k
                while j < len(x) and quiet[j]:
                    j += 1
                runs.append((j - k, k, j))
                k = j
            else:
                k += 1
        runs = [r for r in runs if r[0] >= int(0.05 * SR)]
        if not runs:
            print('   -- %-24s 前 1.2 秒里没有够长的停顿（%s）' % (name, hear(os.path.join(VO, name))))
            continue
        ln, r0, r1 = max(runs)
        cut = max(r0 + ln // 3, r1 - int(0.045 * SR))
        y = x[cut:].copy()
        f = int(SR * 0.006)
        y[:f] *= np.linspace(0, 1, f)
        out = name[:-4] + '_cut.wav'
        write(os.path.join(VO, out), y)
        h = hear(os.path.join(VO, out))
        score = difflib.SequenceMatcher(None, h, ref).ratio()
        good = len(h) <= len(ref) and score >= 0.85 and not h.startswith('好')
        print('   %s %-24s 停顿 %.2f～%.2f 秒（%d 毫秒），在 %.2f 秒下刀，切完 %.2f 秒，再听：%s  %.2f' % ('ok' if good else '  ', name, r0 / SR, r1 / SR, ln * 1000 // SR, cut / SR, len(y) / SR, h, score))
        if good and (best is None or (round(score, 2), ln) > best[0]):
            best = ((round(score, 2), ln), out, len(y) / SR, h)
    if best:
        pick[str(i)] = best[1]
        cands[str(i)][best[1]] = {'dur': round(best[2], 3), 'cut': True}
        print('   >> 用 %s（%s）' % (best[1], best[3]))
        json.dump(pick, open(pick_path, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
        json.dump(cands, open(os.path.join(VO, 'cands.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    else:
        print('   !! 没有切成的，pick.json 不动（还是 %s）' % pick[str(i)])


def main():
    if '--pre' in sys.argv:
        return pre_mode(int(sys.argv[1]))
    lines = [int(x) for x in sys.argv[1].split(',')]
    cfg = json.load(open(os.path.join(HERE, 'script.json'), encoding='utf-8'))
    cands = json.load(open(os.path.join(VO, 'cands.json'), encoding='utf-8'))
    pick_path = os.path.join(VO, 'pick.json')
    pick = json.load(open(pick_path, encoding='utf-8'))
    from faster_whisper import WhisperModel
    m = WhisperModel('medium', device='cpu', compute_type='int8')
    asr = lambda f, words=False: list(m.transcribe(f, language='zh', initial_prompt='以下是普通话的句子。', word_timestamps=words)[0])

    for i in lines:
        ref = norm(cfg['lines'][i]['vo'])
        print('line %d  稿子：%s' % (i, cfg['lines'][i]['vo']))
        best = None
        for name in sorted(cands[str(i)]):
            if name.endswith('_cut.wav'):
                continue
            path = os.path.join(VO, name)
            segs = asr(path, True)
            words = [w for s in segs for w in (s.words or [])]
            chars = []                                      # 识别出来的每个字（去掉标点）从第几秒开始
            for w in words:
                t = norm(w.word)
                for k, ch in enumerate(t):
                    chars.append((ch, w.start + (w.end - w.start) * k / max(1, len(t))))
            hyp = ''.join(c for c, _ in chars)
            # 稿子从识别结果的第几个字开始对得上
            blocks = [b for b in difflib.SequenceMatcher(None, hyp, ref).get_matching_blocks() if b.size >= 2]
            # blocks[0].b 可以不是 0：稿子开头一两个字被识别成同音字（「带完」→「带玩」）时，对得上的那一段是从稿子第 2、3 个字开始的
            if not blocks or blocks[0].b > 3 or blocks[0].a <= blocks[0].b:
                print('   -- %-22s 识别：%s（%s）' % (name, hyp, '句首没多字，不用切' if blocks and blocks[0].a <= blocks[0].b else '对不上，不用它'))
                continue
            k = blocks[0].a - blocks[0].b                   # 前面多出来 k 个字
            if k < 1 or k > 3:
                print('   -- %-22s 识别：%s（多出来的不是 1～3 个字，不用它）' % (name, hyp))
                continue
            t0 = chars[k][1]
            x = read(path)
            hop = int(SR * 0.005)
            env = np.sqrt(np.convolve(x ** 2, np.ones(hop * 2) / (hop * 2), mode='same'))
            a, b = max(0, int((t0 - 0.14) * SR)), min(len(x) - 1, int((t0 + 0.05) * SR))
            if b - a < hop:
                continue
            low = a + int(np.argmin(env[a:b]))
            dip = float(env[low] / max(1e-6, env.max()))
            # 最安静的那一小段是从哪到哪（正文第一个字如果是 b / d / g 这种爆破音，它的「爆」紧跟在这一段后面，淡入不能压到它）
            thr = max(env[low] * 1.8, env.max() * 0.02)
            r0, r1 = low, low
            while r0 > a and env[r0 - 1] <= thr:
                r0 -= 1
            while r1 < len(x) - 1 and r1 < low + int(0.2 * SR) and env[r1 + 1] <= thr:
                r1 += 1
            f = int(SR * 0.006)
            # 两种下刀的地方都试：安静段的中间；安静段的末尾往前一个淡入的长度（淡入正好在正文开始前结束）。回听哪个对用哪个
            tries = []
            for cut in sorted({(r0 + r1) // 2, max(r0, r1 - f)}):
                y = x[cut:].copy()
                y[:f] *= np.linspace(0, 1, f)
                tmp = os.path.join(VO, name[:-4] + '_cut_try.wav')
                write(tmp, y)
                h = norm(''.join(s.text for s in asr(tmp)))
                tries.append((difflib.SequenceMatcher(None, h, ref).ratio() if len(h) <= len(ref) else 0, cut, y, h))
                os.remove(tmp)
            tries.sort(key=lambda r: -r[0])
            _, cut, y, hyp2 = tries[0]
            out = name[:-4] + '_cut.wav'
            write(os.path.join(VO, out), y)
            score = difflib.SequenceMatcher(None, hyp2, ref).ratio()
            # 切成了：句首不再多字（识别出来的不比稿子长）、第一个字没被切坏（头两个字的读音对得上的话，前两个字会一样；同音字放过，看总分）
            good = len(hyp2) <= len(ref) and score >= 0.85
            print('   %s %-22s 多了「%s」，在 %.2f 秒下刀（那里的音量是最响处的 %2.0f%%），切完 %.2f 秒，再听：%s  %.2f' %
                  ('ok' if good else '  ', name, hyp[:k], cut / SR, dip * 100, len(y) / SR, hyp2, score))
            if good:
                key = (round(score, 2), -dip)
                if best is None or key > best[0]:
                    best = (key, out, len(y) / SR, hyp2)
        if best:
            pick[str(i)] = best[1]
            cands[str(i)][best[1]] = {'dur': round(best[2], 3), 'cut': True}
            print('   >> 用 %s（%s）' % (best[1], best[3]))
        else:
            print('   !! 这一句没有切成的，pick.json 不动（还是 %s）' % pick[str(i)])
    json.dump(pick, open(pick_path, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    json.dump(cands, open(os.path.join(VO, 'cands.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)


if __name__ == '__main__':
    main()
