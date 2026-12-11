# -*- coding: utf-8 -*-
"""
给样稿截图（shot.ps1 要用 Edge，这台电脑上没有；这个用 Playwright，Edge 没有就用 Chrome）。

  python design/shot.py 17-trip-pay a b c d e f      每一组截一张整页的 design/17-trip-pay-a.png …
  python design/shot.py 17-trip-pay                  不分组，整份截一张 design/17-trip-pay.png

宽 860（和以前的截图一样，一排两台手机），两倍清晰度。只打开本机的文件，不联网。
"""
import io, os, sys
from playwright.sync_api import sync_playwright

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
HERE = os.path.dirname(os.path.abspath(__file__))


def main():
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    name, parts = sys.argv[1], sys.argv[2:] or ['']
    src = os.path.join(HERE, name + '.html')
    if not os.path.isfile(src):
        raise SystemExit('没有 %s' % src)
    with sync_playwright() as p:
        b = None
        for ch in ('msedge', 'chrome'):
            try:
                b = p.chromium.launch(channel=ch, headless=True)
                break
            except Exception:
                continue
        if not b:
            raise SystemExit('没找到 Edge 也没找到 Chrome')
        ctx = b.new_context(viewport={'width': 860, 'height': 1000}, device_scale_factor=2, locale='zh-CN')
        page = ctx.new_page()
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)[:200]))
        for part in parts:
            page.goto('file:///' + src.replace('\\', '/') + ('?only=' + part if part else ''))
            page.wait_for_timeout(500)
            out = os.path.join(HERE, name + ('-' + part if part else '') + '.png')
            page.screenshot(path=out, full_page=True)
            w = page.evaluate('document.documentElement.scrollWidth')
            h = page.evaluate('document.documentElement.scrollHeight')
            # 手机屏里的内容有没有被底下裁掉（内容比屏幕高）
            cut = page.evaluate("""() => [...document.querySelectorAll('section')].filter(s => s.style.display !== 'none').flatMap(s => [...s.querySelectorAll('.screen')]).map((s, i) => {
                const kids = [...s.children].filter(k => !['dim', 'sheet', 'dockb', 'dock', 'island'].some(c => k.classList.contains(c)) && getComputedStyle(k).position !== 'absolute');
                const bottom = Math.max(0, ...kids.map(k => k.getBoundingClientRect().bottom)); return Math.round(bottom - s.getBoundingClientRect().bottom); })""")
            print('%s  %d×%d  %d 字节  各屏内容超出屏幕底边的像素（负数 = 没超出）：%s%s' % (os.path.basename(out), w, h, os.path.getsize(out), cut, '  ← 页面比 860 宽' if w > 860 else ''))
        b.close()
        if errors:
            print('脚本报错：', errors)


if __name__ == '__main__':
    main()
