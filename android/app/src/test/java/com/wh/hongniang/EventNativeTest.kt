package com.wh.hongniang

import com.wh.hongniang.net.Api
import com.wh.hongniang.ui.screen.ConversationItem
import com.wh.hongniang.ui.screen.EventNoticeSummary
import com.wh.hongniang.ui.screen.EventPinFee
import com.wh.hongniang.ui.screen.EventPinInfo
import com.wh.hongniang.ui.screen.amapAppUri
import com.wh.hongniang.ui.screen.amapWebUri
import com.wh.hongniang.ui.screen.eventFeeTag
import com.wh.hongniang.ui.screen.eventWhenText
import com.wh.hongniang.ui.screen.isEventChangeNote
import com.wh.hongniang.ui.screen.isEventNotice
import com.wh.hongniang.ui.screen.mapPoint
import com.wh.hongniang.ui.screen.withNoticeRow
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 相亲活动在原生这边的几样（样稿 design/15-event.html）：活动群顶上的活动卡怎么写时间和费用、服务器的返回读不读得出来、
 * 消息页「活动提醒」那一行插在哪、哪些推送算活动提醒、「看地图」开的地址。
 */
class EventNativeTest {
    @Test
    fun whenText() {
        // 服务器给的是带 Z 的时间，卡片上按北京时间写
        assertEquals("周六 12 月 5 日 09:00", eventWhenText("2026-12-05T01:00:00.000Z"))
        // 跨了一天：UTC 的周日晚上是北京时间的周一早上
        assertEquals("周一 11 月 30 日 02:46", eventWhenText("2026-11-29T18:46:00.000Z"))
        assertEquals("周日 1 月 3 日 23:05", eventWhenText("2027-01-03T15:05:00Z"))
        // 读不出来：空的，不崩
        assertEquals("", eventWhenText(""))
        assertEquals("", eventWhenText("明天下午"))
    }

    @Test
    fun feeTag() {
        assertEquals("免费", eventFeeTag(EventPinFee(0)))
        assertEquals("AA", eventFeeTag(EventPinFee(1)))
        assertEquals("给女生 ¥50 / 人", eventFeeTag(EventPinFee(2, 50, 2)))
        assertEquals("给男生 ¥200 / 人", eventFeeTag(EventPinFee(2, 200, 1)))
        assertEquals("每人给 ¥30", eventFeeTag(EventPinFee(2, 30, 0)))
    }

    /** 服务器 GET /event/detail/:id 返回的样子（字段照 houduan/src/event/event.service.ts 的 card + detail；多出来的项不该让解析失败） */
    @Test
    fun decodeDetail() {
        val body = """{"id":"23","kind":"hike","kindName":"徒步","title":"【自测】布达拉宫广场散步","startAt":"2026-11-29T18:46:00.000Z",
            "place":"布达拉宫广场","district":"城关区","cityName":"拉萨","km":0.4,
            "host":{"id":"4","nickname":"测试·小周","avatar":"/res/hongniang/image/a.jpg","gender":1},
            "fee":{"type":2,"amount":50,"to":2,"text":"发起人给每位女生 50 元"},"male":{"n":1,"quota":2},"female":{"n":1,"quota":2},
            "state":"open","btn":"joined","group":{"id":"51","conversationId":"55","name":"【自测】布达拉宫广场散步","status":0,"expireAt":"2026-12-02T18:46:00.000Z"},
            "note":"慢慢走","placeName":"布达拉宫广场","placeAddr":"北京东路167号","locFrom":"map","map":{"lat":29.651264,"lng":91.118222,"name":"布达拉宫广场"},
            "hostReal":true,"people":[{"id":"4","avatar":"","gender":1,"host":true}],"canEdit":false,"offReason":""}"""
        val e = Api.json.decodeFromString(EventPinInfo.serializer(), body)
        assertEquals("23", e.id)
        assertEquals("布达拉宫广场", e.place)
        assertEquals("open", e.state)
        assertEquals("周一 11 月 30 日 02:46", eventWhenText(e.startAt))
        assertEquals("给女生 ¥50 / 人", eventFeeTag(e.fee))
    }

    /** GET /event/notices/summary：收到过提醒的、一条都没收到过的 */
    @Test
    fun decodeSummary() {
        val has = Api.json.decodeFromString(EventNoticeSummary.serializer(), """{"unread":2,"last":{"title":"地点改了","body":"发起人把集合地点改成了 布达拉宫东门","createdAt":"2026-11-29T15:47:10.000Z"}}""")
        assertEquals(2, has.unread)
        assertEquals("发起人把集合地点改成了 布达拉宫东门", has.last?.body)
        val none = Api.json.decodeFromString(EventNoticeSummary.serializer(), """{"unread":0,"last":null}""")
        assertEquals(0, none.unread)
        assertNull(none.last)
    }

    /**
     * 服务器的真实返回（src/test/resources/event_fixture.json，deploy/event_app_fixture.py 用两个测试号在测试服务器上真走了一遍存下来的）：
     * App 自己的解析代码读不读得出来。接口改了以后重新跑一次那个脚本，再跑这个测试。
     */
    @Test
    fun realServerSamples() {
        val fx = Api.json.parseToJsonElement(javaClass.classLoader!!.getResourceAsStream("event_fixture.json")!!.readBytes().toString(Charsets.UTF_8)) as JsonObject
        fun obj(k: String) = fx[k] as JsonObject
        // 活动详情：报了名的人看到的、发起人看到的，活动卡要的几项都读得出来
        for (k in listOf("detailJoined", "detailOwner")) {
            val e = Api.json.decodeFromJsonElement(EventPinInfo.serializer(), obj(k))
            assertTrue("$k 的 id", e.id.isNotEmpty() && e.id.all { it.isDigit() })
            assertEquals("布达拉宫广场", e.place)
            assertEquals("open", e.state)
            assertTrue("$k 的时间读成了「${eventWhenText(e.startAt)}」", Regex("^周[一二三四五六日] \\d{1,2} 月 \\d{1,2} 日 \\d{2}:\\d{2}$").matches(eventWhenText(e.startAt)))
            assertEquals("给女生 ¥50 / 人", eventFeeTag(e.fee))
        }
        // 消息页那一行：一条都没收到过的、收到过的
        val none = Api.json.decodeFromJsonElement(EventNoticeSummary.serializer(), obj("summaryNone"))
        assertEquals(0, none.unread)
        assertNull(none.last)
        val has = Api.json.decodeFromJsonElement(EventNoticeSummary.serializer(), obj("summary"))
        assertEquals(1, has.unread)
        assertEquals("新活动", has.last?.title)
        assertTrue(has.last!!.body.contains("发起了徒步"))
        assertEquals(listOf("提醒", "x"), withNoticeRow(listOf(conv("x", "2026-01-01T00:00:00.000Z")), has.last!!.createdAt).map { it?.id ?: "提醒" })
        // 推送：活动提醒算；群里「加入了群聊」那行灰字不算活动改了，「发起人把时间改成了…」算
        assertTrue(isEventNotice(obj("noticeFrame")))
        val time = obj("sysTime")["data"] as JsonObject
        assertTrue(isEventChangeNote((time["type"] as kotlinx.serialization.json.JsonPrimitive).content, (time["content"] as kotlinx.serialization.json.JsonPrimitive).content))
        val join = obj("sysJoin")["data"] as JsonObject
        assertFalse(isEventChangeNote((join["type"] as kotlinx.serialization.json.JsonPrimitive).content, (join["content"] as kotlinx.serialization.json.JsonPrimitive).content))
        assertFalse(isEventNotice(obj("sysTime")))
    }

    private fun conv(id: String, at: String) = ConversationItem(id = id, lastMsgAt = at)

    /** 「活动提醒」那一行按时间插进消息列表（列表已经从新到旧排好；返回的 null 就是那一行） */
    @Test
    fun noticeRowPosition() {
        val list = listOf(conv("a", "2026-11-29T15:00:00.000Z"), conv("b", "2026-11-29T12:00:00.000Z"), conv("c", "2026-11-28T09:00:00.000Z"))
        fun ids(at: String?) = withNoticeRow(list, at).map { it?.id ?: "提醒" }
        // 一条提醒都没收到过：没有这一行
        assertEquals(listOf("a", "b", "c"), ids(null))
        assertEquals(listOf("a", "b", "c"), ids(""))
        // 刚来的提醒：排最上面
        assertEquals(listOf("提醒", "a", "b", "c"), ids("2026-11-29T15:30:00.000Z"))
        assertEquals(listOf("a", "提醒", "b", "c"), ids("2026-11-29T13:00:00.000Z"))
        // 比所有会话都旧：放最后
        assertEquals(listOf("a", "b", "c", "提醒"), ids("2026-11-01T00:00:00.000Z"))
        // 一个会话都没有：只有这一行
        assertEquals(listOf<String?>(null), withNoticeRow(emptyList(), "2026-11-29T13:00:00.000Z").map { it?.id })
    }

    private fun frame(text: String) = Api.json.parseToJsonElement(text) as JsonObject

    @Test
    fun whichFramesAreNotices() {
        assertTrue(isEventNotice(frame("""{"op":"notify","event":"event","data":{"title":"新活动","body":"x","refId":"23"}}""")))
        // 动态被评论的提醒不算
        assertFalse(isEventNotice(frame("""{"op":"notify","event":"comment","data":{"from":"x"}}""")))
        // 活动列表的变化（给网页用的）不算
        assertFalse(isEventNotice(frame("""{"op":"event","data":{"event":"new","eventId":"23","city":"拉萨"}}""")))
        assertFalse(isEventNotice(frame("""{"op":"notify","event":{"x":1}}""")))
        assertFalse(isEventNotice(frame("""{"op":"msg"}""")))
    }

    /** 群里哪几行灰字说明活动改了（活动卡要重新取） */
    @Test
    fun whichNotesChangeThePin() {
        assertTrue(isEventChangeNote("sys", """{"k":"event_time","text":"发起人把时间改成了 周一 11 月 30 日 03:46"}"""))
        assertTrue(isEventChangeNote("sys", """{"k":"event_place","text":"发起人把集合地点改成了 布达拉宫东门"}"""))
        assertFalse(isEventChangeNote("sys", """{"k":"join","text":"测试·小林 加入了群聊"}"""))
        // 普通消息里写了这几个字不算
        assertFalse(isEventChangeNote("text", """{"k":"event_time"}"""))
        assertFalse(isEventChangeNote("sys", "不是 JSON"))
    }

    @Test
    fun mapPointAndUris() {
        assertEquals(29.651264 to 91.118222, mapPoint("29.651264", "91.118222"))
        assertEquals(29.65 to 91.11, mapPoint(" 29.65 ", "91.11"))
        // 不是数字、出了范围：不开地图
        assertNull(mapPoint("abc", "91.1"))
        assertNull(mapPoint("29.6", ""))
        assertNull(mapPoint("95", "91.1"))
        assertNull(mapPoint("29.6", "191"))
        assertNull(mapPoint("NaN", "91.1"))
        // 高德 App：纬度、经度分开给，dev=0（坐标已经是国内地图那一套）
        assertEquals(
            "androidamap://viewMap?sourceApplication=yixianqian&poiname=%E5%B8%83%E8%BE%BE%E6%8B%89%E5%AE%AB%E5%B9%BF%E5%9C%BA&lat=29.651264&lon=91.118222&dev=0",
            amapAppUri(29.651264, 91.118222, "布达拉宫广场"),
        )
        // 高德网页：position 是「经度,纬度」；名字里的空格、& 不能把地址弄坏
        assertEquals(
            "https://uri.amap.com/marker?position=91.118222,29.651264&name=A%20%26%20B&coordinate=gaode&src=yixianqian",
            amapWebUri(29.651264, 91.118222, "A & B"),
        )
    }
}
