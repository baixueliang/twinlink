package com.twinlink.companion

import com.twinlink.companion.protocol.Hotspot
import com.twinlink.companion.protocol.MasterSwitches
import com.twinlink.companion.protocol.Outbox
import com.twinlink.companion.protocol.SendBox
import com.twinlink.companion.protocol.SyncSettings
import com.twinlink.companion.qr.QrDecode
import com.twinlink.companion.qr.QrEncode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 热点直连纯逻辑：Wi-Fi 二维码内容、SSID 清洗、手填校验、失败文案。 */
class HotspotLogicTest {

    @Test fun wifiQrPayloadWpa() {
        assertEquals(
            "WIFI:T:WPA;S:AndroidShare_1234;P:abcd1234;;",
            Hotspot.wifiQrPayload(Hotspot.Credentials("AndroidShare_1234", "abcd1234")),
        )
    }

    @Test fun wifiQrPayloadEscapesSpecialChars() {
        // 名/密码里的 ; , : " \ 必须转义，否则扫码方会截断字段
        assertEquals(
            """WIFI:T:WPA;S:my\;hot\,spot;P:p\:a\"s\\s;;""",
            Hotspot.wifiQrPayload(Hotspot.Credentials("my;hot,spot", """p:a"s\s""")),
        )
    }

    @Test fun wifiQrPayloadOpenNetwork() {
        assertEquals(
            "WIFI:T:nopass;S:OpenNet;;",
            Hotspot.wifiQrPayload(Hotspot.Credentials("OpenNet", "")),
        )
    }

    @Test fun cleanSsidStripsQuotesAndSpaces() {
        assertEquals("AndroidShare_1", Hotspot.cleanSsid("\"AndroidShare_1\""))
        assertEquals("My Hotspot", Hotspot.cleanSsid("  My Hotspot  "))
        assertEquals("", Hotspot.cleanSsid(null))
        assertEquals("", Hotspot.cleanSsid("   "))
        // 内部引号不动
        assertEquals("a\"b", Hotspot.cleanSsid("a\"b"))
    }

    @Test fun validateManualOk() {
        val r = Hotspot.validateManual("  vivo热点 ", "12345678")
        assertTrue(r is Hotspot.ManualResult.Ok)
        assertEquals(Hotspot.Credentials("vivo热点", "12345678"), (r as Hotspot.ManualResult.Ok).creds)
    }

    @Test fun validateManualOpenNetworkOk() {
        val r = Hotspot.validateManual("OpenNet", "")
        assertTrue(r is Hotspot.ManualResult.Ok)
        assertTrue((r as Hotspot.ManualResult.Ok).creds.isOpen)
    }

    @Test fun validateManualRejectsEmptySsid() {
        val r = Hotspot.validateManual("  ", "12345678")
        assertTrue(r is Hotspot.ManualResult.Err)
        assertTrue((r as Hotspot.ManualResult.Err).userMessage.contains("热点名称"))
    }

    @Test fun validateManualRejectsShortPassword() {
        val r = Hotspot.validateManual("Net", "1234567")
        assertTrue(r is Hotspot.ManualResult.Err)
        assertTrue((r as Hotspot.ManualResult.Err).userMessage.contains("8–63"))
    }

    @Test fun validateManualRejectsTooLongSsidBytes() {
        // 11 个汉字 = 33 字节 > 32 字节上限
        val r = Hotspot.validateManual("热点名称太长了啊啊啊啊", "12345678")
        assertTrue(r is Hotspot.ManualResult.Err)
    }

    @Test fun failureMessagesHaveReasonAndNextStep() {
        for (reason in listOf(
            Hotspot.FAIL_NO_CHANNEL, Hotspot.FAIL_GENERIC,
            Hotspot.FAIL_INCOMPATIBLE_MODE, Hotspot.FAIL_TETHERING_DISALLOWED, 99,
        )) {
            val msg = Hotspot.failureMessage(reason)
            assertTrue("reason=$reason 应含下一步", msg.contains("下一步"))
            assertTrue("reason=$reason 应引导手动开热点", msg.contains("手动"))
        }
        assertTrue(Hotspot.failureMessage(Hotspot.FAIL_TETHERING_DISALLOWED).contains("不允许"))
    }

    @Test fun warningsMentionNoInternetAndSwitchBack() {
        assertTrue(Hotspot.NO_INTERNET_WARNING.contains("没有原来的 Wi-Fi"))
        assertTrue(Hotspot.NO_INTERNET_WARNING.contains("切回原来的 Wi-Fi"))
        assertTrue(Hotspot.AFTER_JOIN_HINT.contains("扫描手机"))
    }
}

/** 热点二维码生成 → 解码往返（ZXing 本地编解码）。 */
class HotspotQrRoundTripTest {

    @Test fun wifiQrRoundTrip() {
        val payload = Hotspot.wifiQrPayload(Hotspot.Credentials("AndroidShare_5678", "pass1234"))
        val matrix = QrEncode.encodeMatrix(payload, 512)
        assertTrue(matrix != null)
        val size = matrix!!.size
        val pixels = IntArray(size * size) { i ->
            if (matrix[i / size][i % size]) 0xFF000000.toInt() else 0xFFFFFFFF.toInt()
        }
        assertEquals(payload, QrDecode.decodePixels(size, size, pixels))
    }

    @Test fun encodeRejectsBlank() {
        assertNull(QrEncode.encodeMatrix(""))
        assertNull(QrEncode.encodeMatrix("   "))
        assertNull(QrEncode.encodeMatrix("x", 0))
    }
}

/** 「发送到电脑」统一发送框：自动判断、回执文案。 */
class SendBoxClassifyTest {

    @Test fun classifyLink() {
        val r = SendBox.classifyText("https://example.com/a?b=1")
        assertTrue(r is SendBox.Classified.Ready)
        r as SendBox.Classified.Ready
        assertEquals(SendBox.Kind.LINK, r.kind)
        assertEquals("https://example.com/a?b=1", r.payload)
    }

    @Test fun classifyBareDomainAsLink() {
        val r = SendBox.classifyText("example.com/path") as SendBox.Classified.Ready
        assertEquals(SendBox.Kind.LINK, r.kind)
        assertEquals("https://example.com/path", r.payload)
    }

    @Test fun classifyText() {
        val r = SendBox.classifyText("明天上午十点开会，记得带电脑") as SendBox.Classified.Ready
        assertEquals(SendBox.Kind.TEXT, r.kind)
        assertEquals("明天上午十点开会，记得带电脑", r.payload)
    }

    @Test fun classifyTextWithLinkInsideIsText() {
        // 整段不只是链接 → 按文字原样发，不截取链接
        val r = SendBox.classifyText("看这个 https://example.com 很有用") as SendBox.Classified.Ready
        assertEquals(SendBox.Kind.TEXT, r.kind)
    }

    @Test fun classifyEmptyRejected() {
        assertTrue(SendBox.classifyText("") is SendBox.Classified.Rejected)
        assertTrue(SendBox.classifyText("   \n ") is SendBox.Classified.Rejected)
    }

    @Test fun classifyTooLongRejected() {
        val r = SendBox.classifyText("a".repeat(100_001))
        assertTrue(r is SendBox.Classified.Rejected)
        assertTrue((r as SendBox.Classified.Rejected).userMessage.contains("太长"))
    }

    @Test fun kindForMime() {
        assertEquals(SendBox.Kind.IMAGE, SendBox.kindForMime("image/png"))
        assertEquals(SendBox.Kind.IMAGE, SendBox.kindForMime("image/jpeg"))
        assertEquals(SendBox.Kind.FILE, SendBox.kindForMime("application/pdf"))
        assertEquals(SendBox.Kind.FILE, SendBox.kindForMime(null))
    }

    @Test fun detectHint() {
        assertTrue(SendBox.detectHint("").contains("粘贴或选择任何内容"))
        assertTrue(SendBox.detectHint("https://example.com").contains("链接"))
        assertTrue(SendBox.detectHint("一段文字").contains("文字"))
    }

    @Test fun receiptAllReceived() {
        assertEquals("电脑已收到链接（2 台）", SendBox.receipt(SendBox.Kind.LINK, 2, 2, queued = false))
    }

    @Test fun receiptPartial() {
        val msg = SendBox.receipt(SendBox.Kind.FILE, 1, 2, queued = false)
        assertTrue(msg.contains("1/2"))
    }

    @Test fun receiptQueuedWhenOffline() {
        val msg = SendBox.receipt(SendBox.Kind.TEXT, 0, 1, queued = true)
        assertTrue(msg.contains("不在线"))
        assertTrue(msg.contains("暂存"))
        assertTrue(msg.contains("自动发送"))
    }

    @Test fun receiptFailedHasNextStep() {
        val msg = SendBox.receipt(SendBox.Kind.IMAGE, 0, 1, queued = false)
        assertTrue(msg.contains("下一步"))
    }
}

/** 离线暂存队列：入队去重/上限、出队、JSON 往返与坏数据容忍。 */
class OutboxTest {

    private fun item(id: Long, payload: String, kind: SendBox.Kind = SendBox.Kind.TEXT) =
        Outbox.Item(id, kind, payload, payload.take(10), null, 1000L + id)

    @Test fun enqueueAppends() {
        val r = Outbox.enqueue(emptyList(), item(1, "你好")) as Outbox.EnqueueResult.Ok
        assertEquals(1, r.items.size)
        val r2 = Outbox.enqueue(r.items, item(2, "世界")) as Outbox.EnqueueResult.Ok
        assertEquals(listOf("你好", "世界"), r2.items.map { it.payload })
    }

    @Test fun enqueueDedupesSameKindAndPayload() {
        val first = (Outbox.enqueue(emptyList(), item(1, "你好")) as Outbox.EnqueueResult.Ok).items
        val again = (Outbox.enqueue(first, item(2, "你好")) as Outbox.EnqueueResult.Ok).items
        assertEquals(1, again.size)
        // 同 payload 不同 kind 不算重复
        val other = (Outbox.enqueue(first, item(3, "你好", SendBox.Kind.LINK))
            as Outbox.EnqueueResult.Ok).items
        assertEquals(2, other.size)
    }

    @Test fun enqueueFullRejected() {
        val full = (1..Outbox.MAX_ITEMS).map { item(it.toLong(), "内容$it") }
        val r = Outbox.enqueue(full, item(999, "多一条"))
        assertTrue(r is Outbox.EnqueueResult.Full)
        assertTrue((r as Outbox.EnqueueResult.Full).userMessage.contains("暂存已满"))
    }

    @Test fun removeById() {
        val items = listOf(item(1, "a"), item(2, "b"))
        assertEquals(listOf(2L), Outbox.remove(items, 1).map { it.id })
        assertEquals(items, Outbox.remove(items, 99))
    }

    @Test fun jsonRoundTrip() {
        val items = listOf(
            item(1, "文字内容"),
            Outbox.Item(2, SendBox.Kind.IMAGE, "content://media/1", "照片.jpg", "image/jpeg", 2000L),
            Outbox.Item(3, SendBox.Kind.LINK, "https://example.com", "https://ex", null, 3000L),
        )
        assertEquals(items, Outbox.fromJson(Outbox.toJson(items)))
    }

    @Test fun fromJsonToleratesBadData() {
        assertEquals(emptyList<Outbox.Item>(), Outbox.fromJson(null))
        assertEquals(emptyList<Outbox.Item>(), Outbox.fromJson(""))
        assertEquals(emptyList<Outbox.Item>(), Outbox.fromJson("不是JSON"))
        // 未知 kind / 空 payload 的条目丢弃，好的保留
        val raw = """[{"id":1,"kind":"BOGUS","payload":"x"},{"id":2,"kind":"TEXT","payload":""},
            {"id":3,"kind":"TEXT","payload":"好的","displayName":"好的","createdAt":5}]"""
        val parsed = Outbox.fromJson(raw)
        assertEquals(1, parsed.size)
        assertEquals("好的", parsed[0].payload)
    }
}

/** 首页总开关 ↔ 设置区细项换算。 */
class MasterSwitchesTest {

    @Test fun clipboardMasterCheckedWhenEitherDirectionOn() {
        assertTrue(MasterSwitches.clipboardMasterChecked(
            SyncSettings(clipboardDesktopToPhone = true, clipboardPhoneToDesktop = false)))
        assertTrue(MasterSwitches.clipboardMasterChecked(
            SyncSettings(clipboardDesktopToPhone = false, clipboardPhoneToDesktop = true)))
        assertFalse(MasterSwitches.clipboardMasterChecked(
            SyncSettings(clipboardDesktopToPhone = false, clipboardPhoneToDesktop = false)))
    }

    @Test fun applyClipboardMasterTogglesBothDirections() {
        val off = MasterSwitches.applyClipboardMaster(SyncSettings(), false)
        assertFalse(off.clipboardDesktopToPhone)
        assertFalse(off.clipboardPhoneToDesktop)
        val on = MasterSwitches.applyClipboardMaster(off, true)
        assertTrue(on.clipboardDesktopToPhone)
        assertTrue(on.clipboardPhoneToDesktop)
        // 其他细项不受影响
        assertEquals(SyncSettings().notificationMode, on.notificationMode)
        assertEquals(SyncSettings().importantApps, on.importantApps)
    }

    @Test fun applyNotificationMasterOnlyTouchesNotification() {
        val s = MasterSwitches.applyNotificationMaster(SyncSettings(), false)
        assertFalse(s.notificationSync)
        assertTrue(s.clipboardDesktopToPhone)
        assertTrue(s.verificationCodeAlways)
    }
}
