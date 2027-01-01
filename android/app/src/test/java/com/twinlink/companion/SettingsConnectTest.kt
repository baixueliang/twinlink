package com.twinlink.companion

import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import com.twinlink.companion.net.TinyHttpServer
import com.twinlink.companion.protocol.ConnectGate
import com.twinlink.companion.protocol.ConnectRequest
import com.twinlink.companion.protocol.NotificationMode
import com.twinlink.companion.protocol.PRESET_IMPORTANT_APPS
import com.twinlink.companion.protocol.PairedDesktop
import com.twinlink.companion.protocol.PairedDesktops
import com.twinlink.companion.protocol.PairingSession
import com.twinlink.companion.protocol.SyncSettings
import com.twinlink.companion.qr.QrDecode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class SyncSettingsTest {
    @Test fun defaultsAllOnModeAll() {
        val s = SyncSettings()
        assertTrue(s.clipboardDesktopToPhone); assertTrue(s.clipboardPhoneToDesktop)
        assertTrue(s.notificationSync); assertEquals(NotificationMode.ALL, s.notificationMode)
        assertEquals(PRESET_IMPORTANT_APPS.map { it.second }, s.importantApps)
    }
    @Test fun roundTrip() {
        val s = SyncSettings(false, true, false, NotificationMode.IMPORTANT,
            listOf("com.tencent.mm", "com.example.app"))
        assertEquals(s, SyncSettings.fromJson(s.toJson()))
    }
    @Test fun partialMergeKeepsOtherFields() {
        val base = SyncSettings(notificationMode = NotificationMode.CODE,
            importantApps = listOf("com.tencent.mm"))
        val out = SyncSettings.applyPartial(base, """{"notificationSync":false}""")
        assertFalse(out.notificationSync)
        assertEquals(NotificationMode.CODE, out.notificationMode)
        assertEquals(listOf("com.tencent.mm"), out.importantApps)
        assertTrue(out.clipboardDesktopToPhone)
    }
    @Test fun partialMergeEmptyObjectIsNoop() {
        val base = SyncSettings(clipboardPhoneToDesktop = false)
        assertEquals(base, SyncSettings.applyPartial(base, "{}"))
    }
    @Test fun invalidModeRejected() {
        try { SyncSettings.applyPartial(SyncSettings(), """{"notificationMode":"sometimes"}"""); fail("应抛错") }
        catch (e: IllegalArgumentException) { /* expected */ }
    }
    @Test fun wrongTypesRejected() {
        for (bad in listOf("""{"notificationSync":"yes"}""", """{"importantApps":"com.tencent.mm"}""",
            """{"notificationMode":3}""")) {
            try { SyncSettings.applyPartial(SyncSettings(), bad); fail("应抛错: $bad") }
            catch (e: Exception) { /* expected */ }
        }
    }
    @Test fun importantAppsSanitized() {
        val out = SyncSettings.applyPartial(SyncSettings(),
            """{"importantApps":["com.tencent.mm","com.tencent.mm","not a package","../evil","com.ok.app"]}""")
        assertEquals(listOf("com.tencent.mm", "com.ok.app"), out.importantApps)
    }
    @Test fun importantAppsCapped() {
        val many = (1..80).map { "com.example.app$it" }
        assertEquals(SyncSettings.MAX_IMPORTANT_APPS, SyncSettings.sanitizeApps(many).size)
    }
    @Test fun gateAllMode() {
        val s = SyncSettings(notificationMode = NotificationMode.ALL)
        assertTrue(s.shouldForwardNotification("com.any", false))
        assertTrue(s.shouldForwardNotification("com.any", true))
    }
    @Test fun gateCodeModeOnlyCodes() {
        val s = SyncSettings(notificationMode = NotificationMode.CODE)
        assertFalse(s.shouldForwardNotification("com.tencent.mm", false))
        assertTrue(s.shouldForwardNotification("com.tencent.mm", true))
    }
    @Test fun gateImportantModeOnlyListed() {
        // verificationCodeAlways=false 时是第一批的严格白名单语义：验证码也不例外
        val s = SyncSettings(notificationMode = NotificationMode.IMPORTANT,
            importantApps = listOf("com.tencent.mm"), verificationCodeAlways = false)
        assertTrue(s.shouldForwardNotification("com.tencent.mm", false))
        assertFalse(s.shouldForwardNotification("com.other.app", true))
        assertFalse(s.shouldForwardNotification("com.other.app", false))
    }
    @Test fun gateImportantModeVerificationCodeAlwaysByDefault() {
        // 第二批默认 verificationCodeAlways=true：白名单外应用的验证码放行，普通通知仍拦
        val s = SyncSettings(notificationMode = NotificationMode.IMPORTANT,
            importantApps = listOf("com.tencent.mm"))
        assertTrue(s.verificationCodeAlways)
        assertTrue(s.shouldForwardNotification("com.other.app", true))
        assertFalse(s.shouldForwardNotification("com.other.app", false))
        assertTrue(s.shouldForwardNotification("com.tencent.mm", false))
    }
    @Test fun gateMasterSwitchOffBlocksAll() {
        for (mode in NotificationMode.entries) {
            val s = SyncSettings(notificationSync = false, notificationMode = mode)
            assertFalse(s.shouldForwardNotification("com.tencent.mm", true))
        }
    }
}

class ConnectGateTest {
    private fun req(host: String = "192.168.1.2") = ConnectRequest("MacBook", host, 49321)

    @Test fun allowFlow() {
        var now = 0L; val gate = ConnectGate(clock = { now })
        val p = gate.tryBegin(req())!!; assertNotNull(gate.current())
        assertNull(gate.poll(p.id))
        assertTrue(gate.resolve(p.id, true))
        assertEquals(ConnectGate.Decision.ALLOWED, gate.poll(p.id))
        assertNull(gate.current())
    }
    @Test fun rejectFlow() {
        val gate = ConnectGate(clock = { 0L })
        val p = gate.tryBegin(req())!!
        assertTrue(gate.resolve(p.id, false))
        assertEquals(ConnectGate.Decision.REJECTED, gate.poll(p.id))
    }
    @Test fun secondRequestWhilePendingIsBusy() {
        val gate = ConnectGate(clock = { 0L })
        assertNotNull(gate.tryBegin(req()))
        assertNull(gate.tryBegin(req("192.168.1.3"))) // 防刷：已有待确认
        assertNull(gate.tryBegin(req()))              // 同一桌面重复请求同样 409
    }
    @Test fun timeoutAfter60s() {
        var now = 0L; val gate = ConnectGate(clock = { now })
        val p = gate.tryBegin(req())!!
        now = 59_999; assertNull(gate.poll(p.id))
        now = 60_000
        assertEquals(ConnectGate.Decision.TIMED_OUT, gate.poll(p.id))
        assertNull(gate.current())
        assertNotNull(gate.tryBegin(req())) // 超时后可重新发起
    }
    @Test fun resolveAfterTimeoutFails() {
        var now = 0L; val gate = ConnectGate(clock = { now })
        val p = gate.tryBegin(req())!!
        now = 61_000
        assertFalse(gate.resolve(p.id, true))
    }
    @Test fun staleIdCannotResolve() {
        val gate = ConnectGate(clock = { 0L })
        val p = gate.tryBegin(req())!!
        assertFalse(gate.resolve(p.id + 99, true))
        assertNull(gate.poll(p.id)) // 当前请求不受影响
    }
    @Test fun doubleResolveSecondFails() {
        val gate = ConnectGate(clock = { 0L })
        val p = gate.tryBegin(req())!!
        assertTrue(gate.resolve(p.id, true))
        assertFalse(gate.resolve(p.id, false))
        assertEquals(ConnectGate.Decision.ALLOWED, gate.poll(p.id))
    }
    @Test fun requestParseDefaultsAndValidation() {
        val r = ConnectRequest.fromJson("""{"desktopName":"PC","desktopHost":"10.0.0.5"}""")
        assertEquals(49321, r.desktopPort); assertEquals("PC", r.desktopName)
        for (bad in listOf(
            """{"desktopName":"PC","desktopHost":"8.8.8.8","desktopPort":49321}""", // 非局域网
            """{"desktopName":"PC","desktopHost":"192.168.1.2","desktopPort":0}""",
            """{"desktopName":"PC","desktopPort":49321}""",
        )) {
            try { ConnectRequest.fromJson(bad); fail("应抛错: $bad") }
            catch (e: Exception) { /* expected */ }
        }
    }
    @Test fun requestNameTrimmedAndCapped() {
        val r = ConnectRequest.fromJson(
            """{"desktopName":"  ${"x".repeat(100)}  ","desktopHost":"192.168.1.2","desktopPort":49321}""")
        assertEquals(64, r.desktopName.length)
    }
}

class PairedDesktopsTest {
    private fun entry(i: Int, host: String = "192.168.1.$i") =
        PairedDesktop(PairingSession.newToken(), "电脑$i", host, 49321)

    @Test fun addUpToFourThenFull() {
        var list = emptyList<PairedDesktop>()
        for (i in 1..4) {
            val (next, result) = PairedDesktops.addOrReplace(list, entry(i))
            assertEquals(PairedDesktops.AddResult.ADDED, result); list = next
        }
        val (next, result) = PairedDesktops.addOrReplace(list, entry(5))
        assertEquals(PairedDesktops.AddResult.FULL, result)
        assertEquals(4, next.size)
    }
    @Test fun sameDesktopReplacesEvenWhenFull() {
        var list = emptyList<PairedDesktop>()
        for (i in 1..4) list = PairedDesktops.addOrReplace(list, entry(i)).first
        val fresh = entry(99, host = "192.168.1.2") // 同 host+port 重新配对
        val (next, result) = PairedDesktops.addOrReplace(list, fresh)
        assertEquals(PairedDesktops.AddResult.REPLACED, result)
        assertEquals(4, next.size); assertTrue(next.any { it.token == fresh.token })
    }
    @Test fun removeAndFindByToken() {
        val a = entry(1); val b = entry(2)
        val list = listOf(a, b)
        assertEquals(b, PairedDesktops.findByToken(list, b.token))
        assertNull(PairedDesktops.findByToken(list, "0".repeat(64)))
        assertNull(PairedDesktops.findByToken(list, null))
        assertEquals(listOf(b), PairedDesktops.removeByToken(list, a.token))
    }
    @Test fun jsonRoundTripAndCorruptTolerance() {
        val list = listOf(entry(1), entry(2))
        assertEquals(list, PairedDesktops.fromJson(PairedDesktops.toJson(list)))
        assertTrue(PairedDesktops.fromJson(null).isEmpty())
        assertTrue(PairedDesktops.fromJson("not json").isEmpty())
        assertTrue(PairedDesktops.fromJson("""[{"token":"bad","desktopHost":"8.8.8.8","desktopPort":1}]""").isEmpty())
    }
}

class QrDecodeTest {
    @Test fun imageFileDetection() {
        assertTrue(QrDecode.isImageFile("a.png", null))
        assertTrue(QrDecode.isImageFile("photo", "image/jpeg"))
        assertTrue(QrDecode.isImageFile("IMG_1.JPG", "application/octet-stream"))
        assertFalse(QrDecode.isImageFile("doc.pdf", "application/pdf"))
        assertFalse(QrDecode.isImageFile("noext", null))
    }
    @Test fun decodesGeneratedQr() {
        val content = "https://example.com/twinlink-test"
        val size = 400
        val matrix = QRCodeWriter().encode(content, BarcodeFormat.QR_CODE, size, size)
        val pixels = IntArray(size * size) { i ->
            val x = i % size; val y = i / size
            if (matrix[x, y]) 0xFF000000.toInt() else 0xFFFFFFFF.toInt()
        }
        assertEquals(content, QrDecode.decodePixels(size, size, pixels))
    }
    @Test fun nonQrImageReturnsNull() {
        val pixels = IntArray(100 * 100) { 0xFFFFFFFF.toInt() }
        assertNull(QrDecode.decodePixels(100, 100, pixels))
        assertNull(QrDecode.decodePixels(0, 0, IntArray(0)))
        assertNull(QrDecode.decodePixels(10, 10, IntArray(5))) // 像素不足不崩
    }
    @Test fun httpReasonForNewCodes() {
        assertEquals("Request Timeout", TinyHttpServer.reason(408))
        assertEquals("Conflict", TinyHttpServer.reason(409))
    }
}
