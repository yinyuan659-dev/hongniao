package com.wh.hongniang

import com.wh.hongniang.net.Api
import com.wh.hongniang.net.ApiResp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * When does an answer of the server mean "the login this App holds is dead" (Api.loginDeadFor, used by Api.loginRefused).
 * Only the decision is tested here; forgetting the token and going back to the start page need a phone.
 */
class LoginDeadTest {
    @Test
    fun serverAnswer401IsRead() {
        // What the login guard's refusal looks like on the wire (houduan/src/common/all-exceptions.filter.ts): HTTP 200, code 401
        val r = Api.json.decodeFromString(ApiResp.serializer(), """{"code":401,"msg":"这台设备已退出登录","data":null}""")
        assertEquals(401, r.code)
        assertTrue(Api.loginDeadFor(r.code, "a.b.c", "a.b.c"))
    }

    @Test
    fun onlyTheCurrentTokenCounts() {
        // The answer belongs to a login that was replaced meanwhile (face recovery, account login) or already forgotten
        assertFalse(Api.loginDeadFor(401, "old.token", "new.token"))
        assertFalse(Api.loginDeadFor(401, "old.token", null))
        // The request carried no token at all
        assertFalse(Api.loginDeadFor(401, null, null))
        assertFalse(Api.loginDeadFor(401, "", ""))
    }

    @Test
    fun otherRefusalsKeepTheLogin() {
        listOf(0, 400, 403, 404, 429, 500).forEach { assertFalse("code $it", Api.loginDeadFor(it, "a.b.c", "a.b.c")) }
    }
}
