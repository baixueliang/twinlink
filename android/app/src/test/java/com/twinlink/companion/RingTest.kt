package com.twinlink.companion

import com.twinlink.companion.protocol.Protocol
import com.twinlink.companion.protocol.Ring
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class RingTest {
    @Test fun emptyBodyDefaultsToStart() {
        val r = Ring.parseRequest("")
        assertEquals(Ring.ACTION_START, r.action)
        assertEquals(Ring.DEFAULT_SECONDS, r.seconds)
    }

    @Test fun startWithSeconds() {
        val r = Ring.parseRequest("""{"action":"start","seconds":45}""")
        assertEquals(Ring.ACTION_START, r.action)
        assertEquals(45, r.seconds)
    }

    @Test fun stopAction() {
        assertEquals(Ring.ACTION_STOP, Ring.parseRequest("""{"action":"stop"}""").action)
    }

    @Test fun secondsClamped() {
        assertEquals(Ring.MIN_SECONDS, Ring.parseRequest("""{"seconds":1}""").seconds)
        assertEquals(Ring.MAX_SECONDS, Ring.parseRequest("""{"seconds":600}""").seconds)
        assertEquals(Ring.MIN_SECONDS, Ring.parseRequest("""{"seconds":-5}""").seconds)
    }

    @Test fun badActionRejected() {
        try {
            Ring.parseRequest("""{"action":"explode"}"""); fail("应抛异常")
        } catch (e: IllegalArgumentException) { /* 预期 */ }
    }

    @Test fun badSecondsTypeRejected() {
        try {
            Ring.parseRequest("""{"seconds":"30"}"""); fail("应抛异常")
        } catch (e: IllegalArgumentException) { /* 预期 */ }
    }

    @Test fun badJsonRejected() {
        try {
            Ring.parseRequest("not json"); fail("应抛异常")
        } catch (e: Exception) { /* 预期 */ }
    }

    @Test fun responseShape() {
        val json = Ring.responseJson(ringing = true, seconds = 30)
        assertTrue(json.contains("\"ringing\":true"))
        assertTrue(json.contains("\"seconds\":30"))
        assertEquals("/v1/ring", Protocol.PATH_RING)
    }
}
