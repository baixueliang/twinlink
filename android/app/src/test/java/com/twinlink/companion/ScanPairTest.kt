package com.twinlink.companion

import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import com.twinlink.companion.protocol.DesktopPairRequest
import com.twinlink.companion.protocol.DesktopPairResponse
import com.twinlink.companion.protocol.DesktopQr
import com.twinlink.companion.protocol.InstalledAppInfo
import com.twinlink.companion.protocol.KeepAlive
import com.twinlink.companion.protocol.NotificationMode
import com.twinlink.companion.protocol.PairedDesktop
import com.twinlink.companion.protocol.PairedDesktops
import com.twinlink.companion.protocol.Protocol
import com.twinlink.companion.protocol.SyncSettings
import com.twinlink.companion.protocol.Whitelist
import com.twinlink.companion.protocol.normalizeLink
import com.twinlink.companion.protocol.pairErrorMessage
import com.twinlink.companion.qr.QrDecode
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

/** 第二批：电脑二维码解析校验 / 扫码配对报文 / 白名单+验证码开关 / 点选重连 / 快捷链接 / 保活入口。 */

private fun desktopQrJson(
    app: String = "twinlink", v: Any = 1, role: String? = "desktop",
    name: String = "MacBook Pro", host: String = "192.168.1.2",
    port: Any = 49321, code: String = "123456",
): String = JSONObject().apply {
    put("app", app); put("v", v); if (role != null) put("role", role)
    put("name", name); put("host", host); put("port", port); put("code", code)
}.toString()

private fun rejectOf(json: String): DesktopQr.Reject =
    (DesktopQr.parse(json) as DesktopQr.ParseResult.Err).reject

class DesktopQrTest {
    @Test fun parsesSpecExample() {
        val r = DesktopQr.parse(
            """{"app":"twinlink","v":1,"role":"desktop","name":"MacBook Pro","host":"192.168.1.2","port":49321,"code":"123456"}""")
        val qr = (r as DesktopQr.ParseResult.Ok).qr
        assertEquals("MacBook Pro", qr.name)
        assertEquals("192.168.1.2", qr.host)
        assertEquals(49321, qr.port)
        assertEquals("123456", qr.code)
    }
    @Test fun rejectsNonJsonAndForeignQr() {
        assertEquals(DesktopQr.Reject.NOT_JSON, rejectOf("https://example.com"))
        assertEquals(DesktopQr.Reject.NOT_JSON, rejectOf(""))
        assertEquals(DesktopQr.Reject.NOT_TWINLINK, rejectOf(desktopQrJson(app = "other")))
    }
    @Test fun rejectsBadVersion() {
        assertEquals(DesktopQr.Reject.BAD_VERSION, rejectOf(desktopQrJson(v = 2)))
        assertEquals(DesktopQr.Reject.BAD_VERSION, rejectOf(desktopQrJson(v = "1")))
    }
    @Test fun rejectsPhoneQrAndMissingRole() {
        // 旧版手机二维码没有 role；role=phone 同样要明确提示扫错了端
        assertEquals(DesktopQr.Reject.NOT_DESKTOP, rejectOf(desktopQrJson(role = null)))
        assertEquals(DesktopQr.Reject.NOT_DESKTOP, rejectOf(desktopQrJson(role = "phone")))
    }
    @Test fun rejectsBadNameHostPortCode() {
        assertEquals(DesktopQr.Reject.BAD_NAME, rejectOf(desktopQrJson(name = "  ")))
        assertEquals(DesktopQr.Reject.BAD_HOST, rejectOf(desktopQrJson(host = "8.8.8.8")))
        assertEquals(DesktopQr.Reject.BAD_HOST, rejectOf(desktopQrJson(host = "example.com")))
        assertEquals(DesktopQr.Reject.BAD_HOST, rejectOf(desktopQrJson(host = "")))
        assertEquals(DesktopQr.Reject.BAD_PORT, rejectOf(desktopQrJson(port = 0)))
        assertEquals(DesktopQr.Reject.BAD_PORT, rejectOf(desktopQrJson(port = 70000)))
        assertEquals(DesktopQr.Reject.BAD_PORT, rejectOf(desktopQrJson(port = "49321")))
        assertEquals(DesktopQr.Reject.BAD_CODE, rejectOf(desktopQrJson(code = "12345")))
        assertEquals(DesktopQr.Reject.BAD_CODE, rejectOf(desktopQrJson(code = "12345a")))
        assertEquals(DesktopQr.Reject.BAD_CODE, rejectOf(desktopQrJson(code = "")))
    }
    @Test fun acceptsPrivateRangesAndTrimsName() {
        val qr = (DesktopQr.parse(desktopQrJson(name = "  台式机  ", host = "10.0.0.5")) as DesktopQr.ParseResult.Ok).qr
        assertEquals("台式机", qr.name)
        assertTrue(DesktopQr.parse(desktopQrJson(host = "172.16.0.9")) is DesktopQr.ParseResult.Ok)
        assertTrue(DesktopQr.parse(desktopQrJson(host = "100.64.1.2")) is DesktopQr.ParseResult.Ok)
    }
    @Test fun rejectMessagesAreUserFacing() {
        for (r in DesktopQr.Reject.entries) assertTrue(r.userMessage.isNotBlank())
    }
}

class DesktopPairProtocolTest {
    @Test fun pairRequestMatchesSpec() {
        val o = JSONObject(DesktopPairRequest("123456", "vivo Y500", "192.168.1.8").toJson())
        assertEquals("123456", o.getString("code"))
        assertEquals("vivo Y500", o.getString("phoneName"))
        assertEquals("192.168.1.8", o.getString("phoneHost"))
        assertEquals(49322, o.getInt("phonePort"))
    }
    @Test fun pairRequestCarriesStableDeviceId() {
        val id = "123e4567-e89b-12d3-a456-426614174000"
        val o = JSONObject(DesktopPairRequest("123456", "vivo Y500", "192.168.1.8", 49322, id).toJson())
        assertEquals(id, o.getString("deviceId"))
        // 旧版不带 deviceId 时不写该字段，电脑退回按 host 认同机
        val legacy = JSONObject(DesktopPairRequest("123456", "vivo Y500", "192.168.1.8").toJson())
        assertTrue(!legacy.has("deviceId"))
    }
    @Test fun pairResponseParsesAndFallsBackName() {
        val token = "a".repeat(64)
        val r = DesktopPairResponse.fromJson("""{"token":"$token","desktopName":"MacBook"}""", "备用名")
        assertEquals(token, r.token); assertEquals("MacBook", r.desktopName)
        val r2 = DesktopPairResponse.fromJson("""{"token":"$token"}""", "备用名")
        assertEquals("备用名", r2.desktopName)
    }
    @Test fun pairResponseRejectsBadToken() {
        for (bad in listOf("""{"token":"xyz","desktopName":"x"}""", """{"desktopName":"x"}""",
            // 旧版电脑 24 字节 48hex token 必须拒绝（定死 32 字节 64hex）
            """{"token":"${"a".repeat(48)}","desktopName":"x"}""",
            """{"token":"${"A".repeat(64)}","desktopName":"x"}""")) {
            try { DesktopPairResponse.fromJson(bad, "x"); fail("应抛错: $bad") }
            catch (e: Exception) { /* expected */ }
        }
    }
    @Test fun pairErrorMessagesByCode() {
        assertTrue(pairErrorMessage(403, Protocol.Err.PAIRING_INVALID).contains("刷新二维码"))
        assertTrue(pairErrorMessage(403, Protocol.Err.PAIRING_EXPIRED).contains("过期"))
        assertTrue(pairErrorMessage(401, Protocol.Err.UNAUTHORIZED).contains("未授权"))
        assertTrue(pairErrorMessage(409, Protocol.Err.PAIRING_FULL).contains("4 台"))
        assertTrue(pairErrorMessage(403, Protocol.Err.FORBIDDEN_NON_LAN).contains("局域网"))
    }
    @Test fun pairErrorMessagesFallbackByStatus() {
        assertTrue(pairErrorMessage(403, null).contains("403"))
        assertTrue(pairErrorMessage(404, "whatever").contains("404"))
        assertTrue(pairErrorMessage(500, null).contains("500"))
    }
}

class VerificationCodeAlwaysTest {
    @Test fun defaultsTrueAndRoundTrips() {
        assertTrue(SyncSettings().verificationCodeAlways)
        val s = SyncSettings(verificationCodeAlways = false)
        assertEquals(s, SyncSettings.fromJson(s.toJson()))
        assertTrue(JSONObject(SyncSettings().toJson()).getBoolean("verificationCodeAlways"))
    }
    @Test fun partialUpdateAndOldPayloadCompat() {
        val base = SyncSettings(verificationCodeAlways = false)
        assertTrue(SyncSettings.applyPartial(base, """{"verificationCodeAlways":true}""").verificationCodeAlways)
        // 旧端不传此字段：保持 base，不报错
        assertFalse(SyncSettings.applyPartial(base, """{"notificationSync":true}""").verificationCodeAlways)
        // 类型错误仍 400 语义（抛错）
        try { SyncSettings.applyPartial(base, """{"verificationCodeAlways":"yes"}"""); fail("应抛错") }
        catch (e: IllegalArgumentException) { /* expected */ }
    }
    @Test fun gateMatrix() {
        fun s(mode: NotificationMode, always: Boolean, sync: Boolean = true) = SyncSettings(
            notificationSync = sync, notificationMode = mode,
            importantApps = listOf("com.tencent.mm"), verificationCodeAlways = always)
        // important + 开：白名单外验证码放行、普通拦；白名单内都放行
        assertTrue(s(NotificationMode.IMPORTANT, true).shouldForwardNotification("com.other", true))
        assertFalse(s(NotificationMode.IMPORTANT, true).shouldForwardNotification("com.other", false))
        assertTrue(s(NotificationMode.IMPORTANT, true).shouldForwardNotification("com.tencent.mm", false))
        // important + 关：严格白名单（第一批语义）
        assertFalse(s(NotificationMode.IMPORTANT, false).shouldForwardNotification("com.other", true))
        assertTrue(s(NotificationMode.IMPORTANT, false).shouldForwardNotification("com.tencent.mm", true))
        // all/code 不受开关影响
        assertTrue(s(NotificationMode.ALL, false).shouldForwardNotification("com.other", false))
        assertTrue(s(NotificationMode.CODE, false).shouldForwardNotification("com.other", true))
        assertFalse(s(NotificationMode.CODE, true).shouldForwardNotification("com.other", false))
        // 总开关关：验证码也不发
        assertFalse(s(NotificationMode.IMPORTANT, true, sync = false).shouldForwardNotification("com.other", true))
    }
}

class WhitelistPickerTest {
    private val installed = listOf(
        InstalledAppInfo("微信", "com.tencent.mm"),
        InstalledAppInfo("支付宝", "com.eg.android.AlipayGphone"),
        InstalledAppInfo("浏览器", "com.android.browser"),
        InstalledAppInfo("微信分身", "com.tencent.mm"), // 同包名重复
    )
    @Test fun selectedFirstThenNameAndDedup() {
        val list = Whitelist.pickerList(installed, listOf("com.android.browser"))
        assertEquals(listOf("com.android.browser", "com.tencent.mm", "com.eg.android.AlipayGphone"),
            list.map { it.packageName })
    }
    @Test fun selectedButUninstalledKeptWithPresetLabel() {
        val list = Whitelist.pickerList(installed, listOf("com.alibaba.android.rimet"))
        val ding = list.first { it.packageName == "com.alibaba.android.rimet" }
        assertEquals("钉钉", ding.label)
        assertFalse(ding.installed)
        assertEquals(ding, list.first()) // 已选排最前，可取消勾选
    }
    @Test fun searchFiltersByLabelAndPackage() {
        assertEquals(1, Whitelist.pickerList(installed, emptyList(), "支付").size)
        assertEquals(1, Whitelist.pickerList(installed, emptyList(), "TENCENT").size)
        assertEquals(0, Whitelist.pickerList(installed, emptyList(), "不存在的应用xyz").size)
    }
    @Test fun toggleAddRemoveAndFull() {
        val added = Whitelist.toggle(listOf("com.tencent.mm"), "com.ok.app", true)
        assertEquals(listOf("com.tencent.mm", "com.ok.app"), (added as Whitelist.ToggleResult.Ok).selected)
        val removed = Whitelist.toggle(listOf("com.tencent.mm"), "com.tencent.mm", false)
        assertEquals(emptyList<String>(), (removed as Whitelist.ToggleResult.Ok).selected)
        // 已选的再勾选不重复
        val again = Whitelist.toggle(listOf("com.tencent.mm"), "com.tencent.mm", true)
        assertEquals(listOf("com.tencent.mm"), (again as Whitelist.ToggleResult.Ok).selected)
        // 满 50 再勾新应用 → Full 且不丢已有
        val full = (1..SyncSettings.MAX_IMPORTANT_APPS).map { "com.app$it.x" }
        assertEquals(Whitelist.ToggleResult.Full, Whitelist.toggle(full, "com.new.app", true))
        // 满时取消勾选仍可
        assertTrue(Whitelist.toggle(full, full.first(), false) is Whitelist.ToggleResult.Ok)
    }
}

class CurrentDesktopTest {
    private fun d(name: String, host: String, token: String) = PairedDesktop(token, name, host, 49321)
    private val list = listOf(d("MacBook", "192.168.1.2", "a".repeat(64)),
        d("台式机", "192.168.1.20", "b".repeat(64)))
    @Test fun selectCurrentByToken() {
        assertEquals("台式机", PairedDesktops.selectCurrent(list, "b".repeat(64))?.desktopName)
        assertNull(PairedDesktops.selectCurrent(list, "c".repeat(64)))
        assertNull(PairedDesktops.selectCurrent(list, null))
        assertNull(PairedDesktops.selectCurrent(emptyList(), "a".repeat(64)))
    }
    @Test fun resolveCurrentFallsBackToFirst() {
        assertEquals("台式机", PairedDesktops.resolveCurrent(list, "b".repeat(64))?.desktopName)
        // 当前记录被删后回退第一台
        assertEquals("MacBook", PairedDesktops.resolveCurrent(list, "c".repeat(64))?.desktopName)
        assertEquals("MacBook", PairedDesktops.resolveCurrent(list, null)?.desktopName)
        assertNull(PairedDesktops.resolveCurrent(emptyList(), null))
    }
    @Test fun scanPairingAddReplaceAndFull() {
        // 扫码配对保存记录：新桌面 ADDED、同 host+port 重扫 REPLACED 换 token、满 4 台 FULL
        var cur = emptyList<PairedDesktop>()
        for (i in 1..4) {
            val (next, r) = PairedDesktops.addOrReplace(cur, d("电脑$i", "192.168.1.$i", "$i".repeat(64).take(64)))
            assertEquals(PairedDesktops.AddResult.ADDED, r); cur = next
        }
        val (same, full) = PairedDesktops.addOrReplace(cur, d("新电脑", "192.168.1.99", "f".repeat(64)))
        assertEquals(PairedDesktops.AddResult.FULL, full); assertEquals(cur, same)
        val (replaced, rr) = PairedDesktops.addOrReplace(cur, d("电脑1改名", "192.168.1.1", "e".repeat(64)))
        assertEquals(PairedDesktops.AddResult.REPLACED, rr)
        assertEquals(4, replaced.size)
        assertEquals("e".repeat(64), replaced.first().token)
    }
}

class QuickSendLinkTest {
    @Test fun normalizeLinkAccepts() {
        assertEquals("https://example.com/a?b=1", normalizeLink(" https://example.com/a?b=1 "))
        assertEquals("http://192.168.1.2:8080/x", normalizeLink("http://192.168.1.2:8080/x"))
        assertEquals("https://example.com/path", normalizeLink("example.com/path"))
        assertEquals("https://www.example.com", normalizeLink("www.example.com"))
    }
    @Test fun normalizeLinkRejects() {
        for (bad in listOf("", "   ", "hello", "two words.com", "ftp://example.com",
            "javascript:alert(1)", ".example.com", "example..com", "https://", "exa mple.com")) {
            assertNull("应拒绝: $bad", normalizeLink(bad))
        }
    }
}

class KeepAliveTargetsTest {
    @Test fun vivoHasAutostartTargets() {
        val targets = KeepAlive.autostartTargets("vivo")
        assertTrue(targets.isNotEmpty())
        assertTrue(targets.any { it.packageName.contains("vivo") || it.packageName.contains("iqoo") })
        assertEquals(targets, KeepAlive.autostartTargets("VIVO")) // 大小写不敏感
    }
    @Test fun knownManufacturersAndUnknownFallback() {
        for (m in listOf("Xiaomi", "OPPO", "HUAWEI", "samsung", "Meizu"))
            assertTrue(m, KeepAlive.autostartTargets(m).isNotEmpty())
        assertTrue(KeepAlive.autostartTargets("Google").isEmpty()) // 未知厂商走应用详情回退
        assertTrue(KeepAlive.autostartTargets("").isEmpty())
    }
}

class QrDecodeYPlaneTest {
    @Test fun decodesDesktopQrFromYPlane() {
        // 用 ZXing 编码一张电脑配对二维码，转成灰度 Y 平面，验证扫码帧解码链
        val content = desktopQrJson()
        val size = 480
        val matrix = QRCodeWriter().encode(content, BarcodeFormat.QR_CODE, size, size)
        val y = ByteArray(size * size) { i ->
            val x = i % size; val yy = i / size
            if (matrix[x, yy]) 0 else 255.toByte()
        }
        assertEquals(content, QrDecode.decodeYPlane(size, size, y))
        assertTrue(DesktopQr.parse(QrDecode.decodeYPlane(size, size, y)!!) is DesktopQr.ParseResult.Ok)
    }
    @Test fun blankFrameReturnsNull() {
        assertNull(QrDecode.decodeYPlane(64, 64, ByteArray(64 * 64) { 255.toByte() }))
        assertNull(QrDecode.decodeYPlane(0, 0, ByteArray(0)))
        assertNull(QrDecode.decodeYPlane(64, 64, ByteArray(10)))
    }
}
