package com.twinlink.companion

import com.twinlink.companion.net.TinyHttpServer
import com.twinlink.companion.protocol.ClipboardPayload
import com.twinlink.companion.protocol.FileNames
import com.twinlink.companion.protocol.Lan
import com.twinlink.companion.protocol.NotificationFilter
import com.twinlink.companion.protocol.NotificationPayload
import com.twinlink.companion.protocol.PairRequest
import com.twinlink.companion.protocol.PairResponse
import com.twinlink.companion.protocol.PairingQr
import com.twinlink.companion.protocol.PairingSession
import com.twinlink.companion.protocol.Protocol
import com.twinlink.companion.protocol.VerificationCode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class ProtocolCodecTest {
    @Test fun notificationRoundTripWithCode() {
        val p = NotificationPayload("k1", "微信", "com.tencent.mm", "标题", "正文", 123L, true, "8848")
        assertEquals(p, NotificationPayload.fromJson(p.toJson()))
    }
    @Test fun notificationRoundTripWithoutCode() {
        val p = NotificationPayload("k2", "邮件", "com.mail", "", "hi", 0L, false, null)
        val back = NotificationPayload.fromJson(p.toJson())
        assertEquals(p, back); assertNull(back.verificationCode)
    }
    @Test fun clipboardRoundTripChinese() {
        val p = ClipboardPayload("你好 TwinLink 双生 🎉", 999L)
        assertEquals(p, ClipboardPayload.fromJson(p.toJson()))
    }
    @Test fun clipboardRejectsOversize() {
        val big = ClipboardPayload("x".repeat(Protocol.MAX_CLIPBOARD_CHARS + 1), 0).toJson()
        try { ClipboardPayload.fromJson(big); fail("应拒绝超大剪贴板") }
        catch (e: IllegalArgumentException) { /* expected */ }
    }
    @Test fun pairingQrRoundTrip() {
        val qr = PairingQr("vivo Y500", "192.168.1.8", Protocol.PHONE_PORT, "123456")
        assertEquals(qr, PairingQr.fromJson(qr.toJson()))
    }
    @Test fun pairingQrRejectsForeignApp() {
        try { PairingQr.fromJson("""{"app":"other","v":1,"name":"x","host":"1.2.3.4","port":1,"code":"000000"}""")
            fail("应拒绝非 TwinLink 二维码") } catch (e: IllegalArgumentException) { }
    }
    @Test fun pairRequestResponseRoundTrip() {
        val req = PairRequest("123456", "MacBook", "192.168.1.2", Protocol.DESKTOP_PORT)
        assertEquals(req, PairRequest.fromJson(req.toJson()))
        val resp = PairResponse("a".repeat(64), "手机", Protocol.PHONE_PORT)
        assertEquals(resp, PairResponse.fromJson(resp.toJson()))
    }
    @Test fun errorJsonParse() {
        assertEquals(Protocol.Err.PAIRING_EXPIRED,
            Protocol.parseErrorCode(Protocol.errorJson(Protocol.Err.PAIRING_EXPIRED, "过期")))
        assertNull(Protocol.parseErrorCode("not json"))
        assertNull(Protocol.parseErrorCode("{}"))
    }
}

class PairingTest {
    @Test fun codeIsSixDigits() {
        repeat(50) { assertTrue(PairingSession().code.matches(Regex("""\d{6}"""))) }
    }
    @Test fun verifyOkThenCodeConsumed() {
        val s = PairingSession(); val code = s.code
        assertEquals(PairingSession.Result.Ok, s.verify(code))
        assertFalse("一次性：旧码应作废", s.verify(code) == PairingSession.Result.Ok && s.code == code)
    }
    @Test fun verifyAcceptsSpacedInput() {
        val s = PairingSession(); val c = s.code
        assertEquals(PairingSession.Result.Ok, s.verify("${c.substring(0,3)} ${c.substring(3)}"))
    }
    @Test fun wrongCodeInvalidThenTooManyAttempts() {
        val s = PairingSession()
        val wrong = if (s.code == "000000") "111111" else "000000"
        repeat(PairingSession.MAX_ATTEMPTS - 1) {
            assertEquals(PairingSession.Result.Invalid, s.verify(wrong))
        }
        assertEquals(PairingSession.Result.TooManyAttempts, s.verify(wrong))
        assertEquals("超限后正确码也不接受", PairingSession.Result.TooManyAttempts, s.verify(s.code))
    }
    @Test fun expiredCodeRejected() {
        var now = 1_000_000L
        val s = PairingSession(clock = { now })
        val code = s.code
        now += PairingSession.TTL_MS + 1
        assertTrue(s.isExpired())
        assertEquals(PairingSession.Result.Expired, s.verify(code))
    }
    @Test fun refreshResetsExpiryAndAttempts() {
        var now = 0L
        val s = PairingSession(clock = { now })
        now += PairingSession.TTL_MS + 1
        s.refresh()
        assertFalse(s.isExpired())
        assertEquals(PairingSession.Result.Ok, s.verify(s.code))
    }
    @Test fun tokenFormat() {
        val t = PairingSession.newToken()
        assertTrue(PairingSession.isValidTokenFormat(t))
        assertFalse(PairingSession.isValidTokenFormat("xyz"))
        assertFalse(PairingSession.newToken() == PairingSession.newToken())
    }
}

class VerificationCodeTest {
    @Test fun chineseCode() {
        assertEquals("884821", VerificationCode.extract("", "【银行】您的验证码是884821，5分钟内有效"))
    }
    @Test fun englishCode() {
        assertEquals("1234", VerificationCode.extract("Verify", "Your verification code is 1234"))
    }
    @Test fun noKeywordNoCode() {
        assertNull(VerificationCode.extract("订单", "订单号 20261230 已发货，金额 1299 元"))
    }
    @Test fun farDigitsNotCode() {
        val text = "验证码已发送到您的手机，请注意查收。" + "。".repeat(60) + "单号99887766"
        assertNull(VerificationCode.extract("", text))
    }
    @Test fun codeInTitle() {
        assertEquals("556677", VerificationCode.extract("验证码 556677", "请勿泄露"))
    }
}

class NotificationFilterTest {
    private fun sync(pkg: String = "com.tencent.mm", title: String = "t", text: String = "x",
                     ongoing: Boolean = false, summary: Boolean = false) =
        NotificationFilter.shouldSync(pkg, "com.twinlink.companion", title, text, ongoing, summary)
    @Test fun normalNotificationSyncs() { assertTrue(sync()) }
    @Test fun ownAndSystemSkipped() {
        assertFalse(sync(pkg = "com.twinlink.companion"))
        assertFalse(sync(pkg = "com.android.systemui"))
        assertFalse(sync(pkg = "android"))
    }
    @Test fun ongoingAndSummarySkipped() {
        assertFalse(sync(ongoing = true)); assertFalse(sync(summary = true))
    }
    @Test fun emptySkipped() { assertFalse(sync(title = "", text = "  ")) }
}

class FileNamesAndLanTest {
    @Test fun sanitizePathTraversal() {
        assertEquals("passwd", FileNames.sanitize("../../etc/passwd"))
        assertEquals("a_b.txt", FileNames.sanitize("""C:\temp\a:b.txt""").replace("a_b", "a_b"))
        assertEquals("报告 2026.pdf", FileNames.sanitize("报告 2026.pdf"))
        assertEquals("未命名文件", FileNames.sanitize("..."))
        assertEquals("未命名文件", FileNames.sanitize(""))
    }
    @Test fun lanCheck() {
        assertTrue(Lan.isPrivateOrLoopback("192.168.1.5"))
        assertTrue(Lan.isPrivateOrLoopback("10.0.0.3"))
        assertTrue(Lan.isPrivateOrLoopback("172.16.0.9"))
        assertTrue(Lan.isPrivateOrLoopback("127.0.0.1"))
        assertFalse(Lan.isPrivateOrLoopback("8.8.8.8"))
        assertFalse(Lan.isPrivateOrLoopback("172.32.0.1"))
        assertFalse(Lan.isPrivateOrLoopback("999.1.1.1"))
        assertFalse(Lan.isPrivateOrLoopback("evil.example.com"))
    }
}

class HttpHeadParseTest {
    @Test fun parsePairRequest() {
        val head = "POST /v1/pair HTTP/1.1\r\nHost: 192.168.1.8:49322\r\n" +
            "Content-Type: application/json\r\nContent-Length: 42\r\nAuthorization: Bearer abc\r\n\r\n"
        val p = TinyHttpServer.parseRequestHead(head)!!
        assertEquals("POST", p.method); assertEquals("/v1/pair", p.path)
        assertEquals("42", p.headers["content-length"])
        assertEquals("Bearer abc", p.headers["authorization"])
    }
    @Test fun parseStripsQueryAndToleratesGarbage() {
        assertEquals("/v1/ping", TinyHttpServer.parseRequestHead("GET /v1/ping?x=1 HTTP/1.1\r\n\r\n")!!.path)
        assertNull(TinyHttpServer.parseRequestHead(""))
        assertNull(TinyHttpServer.parseRequestHead("garbage\r\n\r\n"))
    }
}
