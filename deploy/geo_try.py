# 拿几个地点去高德试查，看「集合地点的文字 → 坐标」查得准不准（相亲活动用，见 AI进度文档.md §8.24）。
# 只读：只调高德的两个查询接口，不碰我们自己的服务器、不改任何东西。每个地点花 2 次调用。
# Key 从「服务器凭据-勿提交.md」里取，不写在这个文件里。
# 用法：python deploy/geo_try.py                 用下面这一批成都的地点
#       python deploy/geo_try.py 成都 春熙路IFS    自己给城市和地点
import io
import json
import pathlib
import re
import sys
import urllib.parse
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
PLACES = [
    '山泉铺地铁站B口', '三岔湖北岸停车场', '东湖公园南门', '玉林路小酒馆', '春熙路IFS',
    '天府广场地铁站A口', '万达广场', '龙泉山城市森林公园丹景台', '环球中心北门', '人民公园鹤鸣茶社',
    '成都东站西广场', '麓湖水线公园', '一个不存在的地方阿斯顿',
]


def amap_key() -> str:
    text = io.open(ROOT / '服务器凭据-勿提交.md', encoding='utf-8').read()
    sec = text.split('## 高德地图 Key', 1)[1].split('\n## ', 1)[0]
    return re.search(r'Key：`([0-9a-f]{32})`', sec).group(1)


# 这台电脑开着系统代理（127.0.0.1:10808，出国用的），走它查高德一次要 4～5 秒；直连 0.3 秒。所以这里不走代理。
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def get(url: str, params: dict) -> dict:
    with OPENER.open(url + '?' + urllib.parse.urlencode(params), timeout=10) as r:
        return json.loads(r.read().decode('utf-8'))


def main():
    key = amap_key()
    city = sys.argv[1] if len(sys.argv) > 2 else '成都'
    places = sys.argv[2:] if len(sys.argv) > 2 else PLACES
    for p in places:
        print(f'\n■ {p}')
        # 关键字搜索：找「地点」（地铁口、商场、停车场这种）
        r = get('https://restapi.amap.com/v3/place/text', {'key': key, 'keywords': p, 'city': city, 'citylimit': 'true', 'offset': 3, 'page': 1})
        if r.get('status') != '1':
            print('  搜地点 出错：', r.get('info'), r.get('infocode'))
        else:
            pois = r.get('pois') or []
            print(f"  搜地点 共 {r.get('count')} 个" + ('' if pois else '（没有）'))
            for x in pois[:3]:
                print(f"    {x.get('name')} | {x.get('adname')} {x.get('address') if isinstance(x.get('address'), str) else ''} | {x.get('location')}")
        # 地理编码：把「地址」变成坐标（门牌号这种），查不到地点时的后备
        r = get('https://restapi.amap.com/v3/geocode/geo', {'key': key, 'address': p, 'city': city})
        if r.get('status') != '1':
            print('  查地址 出错：', r.get('info'), r.get('infocode'))
        else:
            gs = r.get('geocodes') or []
            if not gs:
                print('  查地址 （没有）')
            for x in gs[:1]:
                print(f"  查地址 {x.get('formatted_address')} | 精确到：{x.get('level')} | {x.get('location')}")


if __name__ == '__main__':
    main()
