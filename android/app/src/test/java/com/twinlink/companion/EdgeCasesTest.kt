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
import com.twinlink.companion.protocol.constantTimeEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** 边界用例补强：空/超长/乱码/过期 token/噪音过滤，配合 ProtocolTest 的常规路径。 */

private fun assertThrowsAny(block: () -> Unit) {
    try { block(); fail("应抛异常") } catch (e: Exception) { /* expected */ }
}

class VerificationCodeEdgeTest {
    @Test fun emptyAndBlank() {
        assertNull(VerificationCode.extract("", ""))
        assertNull(VerificationCode.extract("  ", "验证码"))
        assertNull(VerificationCode.extract("验证码", "没有数字"))
    }
    @Test fun codeBeforeKeywordEnglish() {
        assertEquals("123456", VerificationCode.extract("", "123456 is your verification code"))
    }
    @Test fun codeBeforeKeywordChinese() {
        assertEquals("884821", VerificationCode.extract("", "884821 是您的验证码，请勿泄露"))
    }
    @Test fun amountBeforeKeywordNotCode() {
        // 金额在关键词之前、中间无连接词，不误标
        assertNull(VerificationCode.extract("", "金额1299元，验证码已发送请查收"))
    }
    @Test fun tooShortAndTooLongDigits() {
        assertNull(VerificationCode.extract("", "验证码 123"))
        assertNull(VerificationCode.extract("", "验证码 123456789")) // 9 位不截取
        assertEquals("12345678", VerificationCode.extract("", "验证码 12345678"))
        assertEquals("1234", VerificationCode.extract("", "otp: 1234"))
    }
    @Test fun otpInsideWordNotKeyword() {
        assertNull(VerificationCode.extract("", "hotpot 123456 已下单"))
    }
    @Test fun secondKeywordOccurrenceFound() {
        val text = "验证码已发送到您的手机，请注意查收短信。" + "。".repeat(40) + "code is 654321"
        assertEquals("654321", VerificationCode.extract("", text))
    }
    @Test fun uppercaseKeyword() {
        assertEquals("998877", VerificationCode.extract("OTP", "Your OTP is 998877"))
    }
    @Test fun garbageText() {
        assertNull(VerificationCode.extract("🎉🎉", "乱码\u0000\u0001没有关键词 123456"))
    }
}

class NotificationFilterEdgeTest {
    private fun sync(pkg: String = "com.tencent.mm", title: String = "t", text: String = "x",
                     ongoing: Boolean = false, summary: Boolean = false) =
        NotificationFilter.shouldSync(pkg, "com.twinlink.companion", title, text, ongoing, summary)
    @Test fun blankPackageSkipped() { assertFalse(sync(pkg = "")); assertFalse(sync(pkg = "  ")) }
    @Test fun titleOnlyAndTextOnlySync() {
        assertTrue(sync(title = "只有标题", text = ""))
        assertTrue(sync(title = "", text = "只有正文"))
        assertFalse(sync(title = " ", text = "\n\t"))
    }
    @Test fun noiseCombinations() {
        assertFalse(sync(ongoing = true, summary = true))
        assertFalse(sync(pkg = "android", title = "充电中"))
        assertFalse(sync(pkg = "com.android.systemui", text = "截图已保存"))
    }
    @Test fun similarPackageNotOwn() {
        assertTrue(sync(pkg = "com.twinlink.companion2"))
        assertTrue(sync(pkg = "com.android.systemui2"))
    }
}

class PairingEdgeTest {
    @Test fun exactlyAtExpiryStillValidThenExpired() {
        var now = 0L
        val s = PairingSession(clock = { now })
        now = s.expiresAt
        assertFalse(s.isExpired())
        assertEquals(0L, s.remainingMs())
        now += 1
        assertTrue(s.isExpired())
        assertEquals(PairingSession.Result.Expired, s.verify(s.code))
    }
    @Test fun garbageAndEmptyCountAsAttempts() {
        val s = PairingSession()
        assertEquals(PairingSession.Result.Invalid, s.verify(""))
        assertEquals(PairingSession.Result.Invalid, s.verify("abcdef"))
        assertEquals(PairingSession.Result.Invalid, s.verify("12"))
        assertEquals(PairingSession.Result.Invalid, s.verify("1234567"))
        assertEquals(PairingSession.Result.TooManyAttempts, s.verify("!!!!!!"))
    }
    @Test fun lettersAroundCodeRejected() {
        val s = PairingSession()
        assertEquals(PairingSession.Result.Invalid, s.verify("code${s.code}"))
    }
    @Test fun hyphenAndOuterSpacesAccepted() {
        val s = PairingSession(); val c = s.code
        assertEquals(PairingSession.Result.Ok, s.verify("  ${c.substring(0, 3)}-${c.substring(3)}  "))
    }
    @Test fun expiredTokenFormatRejected() {
        // 过期/损坏 token 的格式闸：长度、大小写、非 hex、空
        assertFalse(PairingSession.isValidTokenFormat(""))
        assertFalse(PairingSession.isValidTokenFormat("a".repeat(63)))
        assertFalse(PairingSession.isValidTokenFormat("a".repeat(65)))
        assertFalse(PairingSession.isValidTokenFormat("A".repeat(64)))
        assertFalse(PairingSession.isValidTokenFormat("g".repeat(64)))
        assertFalse(PairingSession.isValidTokenFormat("a".repeat(63) + " "))
        assertTrue(PairingSession.isValidTokenFormat("0123456789abcdef".repeat(4)))
    }
    @Test fun constantTimeEqualsBasics() {
        assertTrue(constantTimeEquals("abc", "abc"))
        assertFalse(constantTimeEquals("abc", "abd"))
        assertFalse(constantTimeEquals("abc", "abcd"))
        assertFalse(constantTimeEquals("", "a"))
    }
    @Test fun refreshAfterLockoutRestores() {
        val s = PairingSession()
        val wrong = if (s.code == "000000") "111111" else "000000"
        repeat(PairingSession.MAX_ATTEMPTS) { s.verify(wrong) }
        assertEquals(PairingSession.Result.TooManyAttempts, s.verify(s.code))
        s.refresh()
        assertEquals(PairingSession.Result.Ok, s.verify(s.code))
    }
}

class ProtocolCodecEdgeTest {
    @Test fun notificationExplicitNullCode() {
        val json = """{"id":"k","appName":"微信","packageName":"com.tencent.mm","title":"t","text":"x","postedAt":1,"isVerificationCode":true,"verificationCode":null}"""
        val p = NotificationPayload.fromJson(json)
        assertNull(p.verificationCode)
        assertFalse("无码时标志应归一化为 false", p.isVerificationCode)
    }
    @Test fun notificationMissingFieldsAndGarbage() {
        assertThrowsAny { NotificationPayload.fromJson("{}") }
        assertThrowsAny { NotificationPayload.fromJson("not json") }
        assertThrowsAny { NotificationPayload.fromJson("") }
        assertThrowsAny { NotificationPayload.fromJson("[]") }
        assertThrowsAny {
            NotificationPayload.fromJson("""{"id":"k","appName":"a","packageName":"p","postedAt":-1}""")
        }
    }
    @Test fun clipboardExactLimitAndEmpty() {
        val exact = ClipboardPayload("x".repeat(Protocol.MAX_CLIPBOARD_CHARS), 5)
        assertEquals(exact, ClipboardPayload.fromJson(exact.toJson()))
        assertEquals("", ClipboardPayload.fromJson("""{"text":"","sentAt":0}""").text)
        assertThrowsAny { ClipboardPayload.fromJson("""{"text":"hi","sentAt":-5}""") }
        assertThrowsAny { ClipboardPayload.fromJson("""{"sentAt":0}""") }
        assertThrowsAny { ClipboardPayload.fromJson("乱码") }
    }
    @Test fun pairingQrValidation() {
        assertThrowsAny { PairingQr.fromJson("""{"app":"twinlink","v":2,"name":"x","host":"192.168.1.8","port":49322,"code":"123456"}""") }
        assertThrowsAny { PairingQr.fromJson("""{"app":"twinlink","v":1,"name":"x","host":"8.8.8.8","port":49322,"code":"123456"}""") }
        assertThrowsAny { PairingQr.fromJson("""{"app":"twinlink","v":1,"name":"x","host":"192.168.1.8","port":0,"code":"123456"}""") }
        assertThrowsAny { PairingQr.fromJson("""{"app":"twinlink","v":1,"name":"x","host":"192.168.1.8","port":70000,"code":"123456"}""") }
        assertThrowsAny { PairingQr.fromJson("""{"app":"twinlink","v":1,"name":"x","host":"192.168.1.8","port":49322,"code":"12345"}""") }
        assertThrowsAny { PairingQr.fromJson("""{"app":"twinlink","v":1,"name":"x","host":"","port":49322,"code":"123456"}""") }
    }
    @Test fun pairRequestValidation() {
        assertThrowsAny { PairRequest.fromJson("""{"code":"abcdef","desktopName":"M","desktopHost":"192.168.1.2","desktopPort":49321}""") }
        assertThrowsAny { PairRequest.fromJson("""{"code":"","desktopName":"M","desktopHost":"192.168.1.2","desktopPort":49321}""") }
        assertThrowsAny { PairRequest.fromJson("""{"code":"123456","desktopName":"M","desktopHost":" ","desktopPort":49321}""") }
        assertThrowsAny { PairRequest.fromJson("""{"code":"123456","desktopName":"M","desktopHost":"192.168.1.2","desktopPort":-1}""") }
        // 界面展示的空格分隔格式可接受
        assertEquals("123 456",
            PairRequest.fromJson("""{"code":"123 456","desktopName":"M","desktopHost":"192.168.1.2","desktopPort":49321}""").code)
    }
    @Test fun pairResponseValidation() {
        val good = "a".repeat(64)
        assertThrowsAny { PairResponse.fromJson("""{"token":"short","phoneName":"手机","phonePort":49322}""") }
        assertThrowsAny { PairResponse.fromJson("""{"token":"${"A".repeat(64)}","phoneName":"手机","phonePort":49322}""") }
        assertThrowsAny { PairResponse.fromJson("""{"token":"$good","phoneName":"手机","phonePort":0}""") }
        assertThrowsAny { PairResponse.fromJson("""{"token":"$good","phoneName":" ","phonePort":49322}""") }
        assertThrowsAny { PairResponse.fromJson("garbage") }
    }
    @Test fun errorJsonEdge() {
        assertNull(Protocol.parseErrorCode(""))
        assertNull(Protocol.parseErrorCode("[]"))
        assertNull(Protocol.parseErrorCode("""{"error":{"code":""}}"""))
        assertNull(Protocol.parseErrorCode("""{"error":null}"""))
        assertEquals("unauthorized",
            Protocol.parseErrorCode("""{"error":{"code":"unauthorized","message":"x"}}"""))
    }
}

class FileNamesLanEdgeTest {
    @Test fun sanitizeEdge() {
        assertEquals("未命名文件", FileNames.sanitize("/"))
        assertEquals("未命名文件", FileNames.sanitize("   "))
        assertEquals("a_b_c.txt", FileNames.sanitize("a\u0000b<c.txt"))
        assertTrue(FileNames.sanitize("x".repeat(500) + ".txt").length <= 180)
        // 截断不切开 emoji 代理对
        val emojiName = "a".repeat(179) + "🎉.txt"
        val cleaned = FileNames.sanitize(emojiName)
        assertFalse(cleaned.last().isHighSurrogate())
    }
    @Test fun lanEdge() {
        assertFalse(Lan.isPrivateOrLoopback(""))
        assertFalse(Lan.isPrivateOrLoopback("192.168.1"))
        assertFalse(Lan.isPrivateOrLoopback("192.168.1.1.1"))
        assertFalse(Lan.isPrivateOrLoopback("+192.168.1.1"))
        assertFalse(Lan.isPrivateOrLoopback("0192.168.1.1"))
        assertFalse(Lan.isPrivateOrLoopback("192.168.1.-1"))
        assertFalse(Lan.isPrivateOrLoopback("0.0.0.0"))
        assertTrue(Lan.isPrivateOrLoopback("100.64.0.1"))
        assertFalse(Lan.isPrivateOrLoopback("100.128.0.1"))
        assertTrue(Lan.isPrivateOrLoopback("169.254.1.1"))
        assertTrue(Lan.isPrivateOrLoopback("fd00::1"))
        assertTrue(Lan.isPrivateOrLoopback("fe80::1%wlan0"))
        assertFalse(Lan.isPrivateOrLoopback("2606:4700::1"))
        assertFalse(Lan.isPrivateOrLoopback("::"))
    }
}

class HttpHeadEdgeTest {
    @Test fun duplicateHeaderLastWinsAndBadLinesIgnored() {
        val head = "POST /v1/files HTTP/1.1\r\nContent-Length: 1\r\nbadline\r\nContent-Length: 99\r\n: novalue\r\n\r\n"
        val p = TinyHttpServer.parseRequestHead(head)!!
        assertEquals("99", p.headers["content-length"])
        assertFalse(p.headers.containsKey(""))
    }
    @Test fun lowercaseMethodAndEncodedPath() {
        val p = TinyHttpServer.parseRequestHead("get /v1/ping HTTP/1.0\r\n\r\n")!!
        assertEquals("GET", p.method)
    }
    @Test fun bearerTokenParsing() {
        fun req(auth: String?) = TinyHttpServer.Request("POST", "/v1/clipboard",
            if (auth == null) emptyMap() else mapOf("authorization" to auth), ByteArray(0), "192.168.1.2")
        assertEquals("abc", req("Bearer abc").bearerToken())
        assertEquals("abc", req("bearer  abc ").bearerToken())
        assertNull(req("Bearer").bearerToken())
        assertNull(req("Basic abc").bearerToken())
        assertNull(req(null).bearerToken())
        assertEquals("", req("Bearer ").bearerToken())
    }
}
