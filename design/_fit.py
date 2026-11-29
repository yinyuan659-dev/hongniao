# 量一份样稿：手机屏里有没有内容被裁掉、有没有被底部悬浮条盖住；每一组有多高（截图用）。
# 用法（在 design 目录里）：python _fit.py 15-event          只量
#                          python _fit.py 15-event shot     量完按每组的高度截图（<名字>-a.png …）
# 用本机的 Edge（Playwright），只打开本地文件，不连网。
import pathlib
import sys

from playwright.sync_api import sync_playwright

JS = r"""
() => {
  const out = { screens: [], sections: [] };
  document.querySelectorAll('section').forEach((sec) => {
    const part = sec.dataset.s;
    sec.querySelectorAll('.col').forEach((col, ci) => {
      const screen = col.querySelector('.screen');
      if (!screen) return;
      const cap = (col.querySelector('.cap')?.childNodes[0]?.textContent || '').trim();
      const sr = screen.getBoundingClientRect();
      const bad = [];
      screen.querySelectorAll('*').forEach((el) => {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return;
        if (el.closest('svg') && el.tagName !== 'svg') return;
        // 一路往上找会裁内容的祖先，取最小的可见底边
        let bottom = sr.bottom, p = el.parentElement;
        while (p && p !== screen.parentElement) {
          const cs = getComputedStyle(p);
          if (cs.overflowY !== 'visible' || p === screen) bottom = Math.min(bottom, p.getBoundingClientRect().bottom);
          p = p.parentElement;
        }
        if (r.bottom > bottom + 1.5) bad.push((el.className || el.tagName) + ' 超出 ' + Math.round(r.bottom - bottom) + 'px：' + (el.textContent || '').trim().slice(0, 16));
      });
      // 底部悬浮条（.dockb）有没有盖住正文
      const dock = screen.querySelector(':scope > .dockb');
      if (dock && !screen.querySelector(':scope > .dim')) {
        const top = dock.getBoundingClientRect().top;
        [...screen.children].forEach((c) => {
          if (c === dock || getComputedStyle(c).position === 'absolute') return;
          const r = c.getBoundingClientRect();
          if (r.height && r.bottom > top + 1.5) bad.push('被底部悬浮条盖住 ' + Math.round(r.bottom - top) + 'px：' + (c.textContent || '').trim().slice(0, 16));
        });
      }
      // 横向：有没有把屏幕撑宽
      if (screen.scrollWidth > screen.clientWidth + 1) bad.push('横向撑出 ' + (screen.scrollWidth - screen.clientWidth) + 'px');
      out.screens.push({ part, col: ci + 1, cap, bad: [...new Set(bad)].slice(0, 8) });
    });
    out.sections.push({ part, height: Math.ceil(sec.getBoundingClientRect().height) });
  });
  return out;
}
"""


def main():
    name = sys.argv[1]
    shot = len(sys.argv) > 2 and sys.argv[2] == 'shot'
    here = pathlib.Path(__file__).resolve().parent
    url = (here / f'{name}.html').as_uri()
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='msedge')
        page = browser.new_page(viewport={'width': 860, 'height': 1000}, device_scale_factor=2)
        page.goto(url)
        page.wait_for_timeout(300)
        res = page.evaluate(JS)
        ok = True
        for s in res['screens']:
            if s['bad']:
                ok = False
                print(f"[有问题] 第 {s['part']} 组 第 {s['col']} 屏「{s['cap']}」")
                for b in s['bad']:
                    print('    ', b)
        print('手机屏：', len(res['screens']), '个，', '都没有被裁' if ok else '见上')
        if shot:
            for sec in res['sections']:
                page.goto(url + '?only=' + sec['part'])
                page.wait_for_timeout(200)
                h = page.evaluate("Math.ceil(document.querySelector('section:not([style*=none])').getBoundingClientRect().height)")
                page.set_viewport_size({'width': 860, 'height': h})
                out = here / f"{name}-{sec['part']}.png"
                page.screenshot(path=str(out))
                print(out.name, h, out.stat().st_size)
        browser.close()
    sys.exit(0 if ok else 1)


if __name__ == '__main__':
    main()
