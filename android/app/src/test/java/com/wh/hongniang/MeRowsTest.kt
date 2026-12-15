package com.wh.hongniang

import com.wh.hongniang.net.Api
import com.wh.hongniang.net.EnterResp
import com.wh.hongniang.ui.screen.MarryStateBrief
import com.wh.hongniang.ui.screen.kycBriefOf
import com.wh.hongniang.ui.screen.kycFeeLine
import com.wh.hongniang.ui.screen.marriedOf
import com.wh.hongniang.ui.screen.rewardsRowOf
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The server answers the native pages started to read on 2026-12-14 (verification fee, marriage, referral rewards, the 11-digit
 * account number): does the App's own reading code understand them, and do the rows / sentences come out as agreed.
 *
 * The samples are written by hand after the server code (houduan/src/kyc/kyc.service.ts, houduan/src/marry/marry.core.ts,
 * houduan/src/auth/auth.service.ts) — they are not recorded from a running server. What the pages look like is not tested here.
 */
class MeRowsTest {
    private fun obj(s: String) = Api.json.parseToJsonElement(s) as JsonObject

    @Test
    fun kycFeeComesFromTheServer() {
        val k = kycBriefOf(obj("""{"required":true,"realname":false,"feeMicro":2000000,"feeYuan":"2.00","feeBeans":"2","balanceYuan":"0.00"}"""))
        assertTrue(k.need)
        assertEquals("2", k.feeBeans)
        assertEquals("认证一次 2 牵豆", kycFeeLine(k.feeBeans))
        assertEquals("1.5", kycBriefOf(obj("""{"required":true,"realname":true,"feeBeans":"1.5"}""")).feeBeans)
        assertFalse(kycBriefOf(obj("""{"required":true,"realname":true,"feeBeans":"1.5"}""")).need)
        // A number instead of a string reads the same
        assertEquals("2", kycBriefOf(obj("""{"required":false,"realname":false,"feeBeans":2}""")).feeBeans)
    }

    @Test
    fun unknownFeeShowsNoNumber() {
        // An older server (no feeBeans), null, or something that is not a plain amount: never a guessed number
        listOf("""{"required":true,"realname":false}""", """{"required":true,"feeBeans":null}""", """{"required":true,"feeBeans":""}""", """{"required":true,"feeBeans":"2 牵豆"}""").forEach {
            val k = kycBriefOf(obj(it))
            assertNull(it, k.feeBeans)
            assertEquals("认证要扣牵豆，多少以认证页上写的为准", kycFeeLine(k.feeBeans))
        }
        assertEquals("认证要扣牵豆，多少以认证页上写的为准", kycFeeLine(""))
    }

    private fun marry(s: String) = Api.json.decodeFromString(MarryStateBrief.serializer(), s)

    @Test
    fun marryEntryInChatMenu() {
        // The whole answer of GET /marry/with/:peerId; the App reads three fields of it
        val full = """{"on":true,"mutual":true,"state":"none","peer":{"id":"12","nickname":"x","avatar":""},"at":null,"canClaim":true,"expireDays":7}"""
        assertTrue(marry(full).showEntry)
        // Feature on, not liking each other, nothing claimed: nothing to do, nothing to see
        assertFalse(marry("""{"on":true,"mutual":false,"state":"none"}""").showEntry)
        // Feature on and a claim exists (whatever the likes say now)
        listOf("waiting", "asked", "denied", "taken").forEach { assertTrue(it, marry("""{"on":true,"mutual":false,"state":"$it"}""").showEntry) }
        // Feature off: only a confirmed marriage keeps its entry
        assertFalse(marry("""{"on":false,"mutual":true,"state":"none"}""").showEntry)
        assertFalse(marry("""{"on":false,"mutual":true,"state":"waiting"}""").showEntry)
        assertTrue(marry("""{"on":false,"mutual":false,"state":"confirmed"}""").showEntry)
        // Nothing sent at all
        assertFalse(marry("{}").showEntry)
    }

    @Test
    fun rewardsRow() {
        // Feature off and nothing ever earned: no row
        assertNull(rewardsRowOf(obj("""{"on":false,"list":[],"available":"0.00"}""")))
        // Feature on: the row is there even with nothing to withdraw
        assertEquals("0.00", rewardsRowOf(obj("""{"on":true,"payeeReady":false,"frozen":"0.00","available":"0.00","withdrawing":"0.00","withdrawn":"0.00","minWithdraw":100,"canWithdraw":false,"open":null,"list":[],"withdraws":[],"autoDoneDays":7}""")))
        // Feature switched off later, but rewards were earned: the row stays
        assertEquals("361.81", rewardsRowOf(obj("""{"on":false,"available":"361.81","list":[{"id":"1","reward":"361.81","state":"available"}]}""")))
        // The amount is missing or not a number: the row shows no amount instead of a broken one
        assertEquals("0.00", rewardsRowOf(obj("""{"on":true,"list":[]}""")))
        assertEquals("0.00", rewardsRowOf(obj("""{"on":true,"list":[],"available":null}""")))
    }

    @Test
    fun marriedRow() {
        assertTrue(marriedOf(obj("""{"on":true,"married":{"id":"3","peer":{"id":"12"},"at":"2026-12-14T08:00:00.000Z"},"thanks":[]}""")))
        assertFalse(marriedOf(obj("""{"on":true,"married":null,"thanks":[]}""")))
        assertFalse(marriedOf(obj("""{"on":true}""")))
    }

    @Test
    fun accountNoInOwnProfile() {
        // POST /auth/account answers like /auth/enter; one's own profile carries the 11-digit number
        val r = Api.json.decodeFromString(EnterResp.serializer(), """{"registered":true,"token":"a.b.c","did":"7","user":{"id":"1","shortId":"100001","accountNo":"18888888888","nickname":"演示","gender":1}}""")
        assertEquals("18888888888", r.user?.accountNo)
        assertEquals("7", r.did)
        // Other people's profiles (and older servers) do not send it
        assertNull(Api.json.decodeFromString(EnterResp.serializer(), """{"registered":true,"token":"a.b.c","user":{"id":"1","nickname":"x","gender":2}}""").user?.accountNo)
    }
}
