package com.twinlink.companion

import com.twinlink.companion.protocol.DiscoveredDevice
import com.twinlink.companion.protocol.DiscoveryMatch
import com.twinlink.companion.protocol.PairedDesktop
import com.twinlink.companion.protocol.PairedDesktops
import com.twinlink.companion.protocol.Protocol
import com.twinlink.companion.protocol.SendBox
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 发送页粘贴不止文字：剪贴板图片/文件 Uri 走快传、文字保留进发送框；
 * 同一电脑/手机重复条目合并只显示一台。
 */
class PastePlanTest {

    @Test fun imageUriOnlyGoesToFileTransferNotTextBox() {
        // 截图复制：只有图片 Uri，绝不能把 Uri 串当文字
        val plan = SendBox.planPaste(listOf(
            SendBox.PasteItem(text = null, uri = "content://media/external/images/123")))
        assertEquals(listOf("content://media/external/images/123"), plan.uris)
        assertNull(plan.text)
    }

    @Test fun fileUriWithLabelTextStillFileOnly() {
        // 文件项附带的 text 是文件名/标签，不算正文保留
        val plan = SendBox.planPaste(listOf(
            SendBox.PasteItem(text = "报告.pdf", uri = "content://docs/报告.pdf")))
        assertEquals(1, plan.uris.size)
        assertNull(plan.text)
    }

    @Test fun textOnlyRetainedInBox() {
        val plan = SendBox.planPaste(listOf(
            SendBox.PasteItem(text = "https://example.com/a", uri = null)))
        assertEquals("https://example.com/a", plan.text)
        assertTrue(plan.uris.isEmpty())
    }

    @Test fun mixedTextAndImagesBothHandled() {
        // 图文混排：图片走快传，文字保留，一样不丢
        val plan = SendBox.planPaste(listOf(
            SendBox.PasteItem(text = "看这张图", uri = null),
            SendBox.PasteItem(text = null, uri = "content://media/1"),
            SendBox.PasteItem(text = null, uri = "content://media/2"),
            SendBox.PasteItem(text = "第二段", uri = null),
        ))
        assertEquals("看这张图\n第二段", plan.text)
        assertEquals(listOf("content://media/1", "content://media/2"), plan.uris)
    }

    @Test fun duplicateUrisSentOnce() {
        val plan = SendBox.planPaste(listOf(
            SendBox.PasteItem(null, "content://media/1"),
            SendBox.PasteItem(null, "content://media/1"),
            SendBox.PasteItem(null, "content://media/2"),
        ))
        assertEquals(listOf("content://media/1", "content://media/2"), plan.uris)
    }

    @Test fun blankClipboardIsEmptyPlan() {
        val plan = SendBox.planPaste(listOf(
            SendBox.PasteItem(text = "  ", uri = null),
            SendBox.PasteItem(text = null, uri = ""),
        ))
        assertNull(plan.text)
        assertTrue(plan.uris.isEmpty())
        assertEquals(SendBox.PastePlan(null, emptyList()), SendBox.planPaste(emptyList()))
    }
}

class DedupeVariantsTest {
    private fun d(name: String, host: String, token: String, port: Int = 49321) =
        PairedDesktop(token.repeat(64).take(64), name, host, port)

    private val mac = d("bai的MacBook Pro", "192.168.1.10", "a")

    @Test fun fullWidthNameVariantMerges() {
        val v = d("ｂａｉ的ＭａｃＢｏｏｋ Ｐｒｏ", "192.168.1.77", "c")
        assertEquals(1, PairedDesktops.dedupe(listOf(mac, v)).size)
    }

    @Test fun modelOnlyNameMergesWithOwnerName() {
        // 一处只报型号、一处带机主名：同一台只显示一条
        val modelOnly = d("MacBook Pro", "192.168.43.5", "c")
        assertTrue(PairedDesktops.sameIdentity(mac, modelOnly))
        assertEquals(1, PairedDesktops.dedupe(listOf(mac, modelOnly)).size)
    }

    @Test fun differentOwnersSameModelDoNotMerge() {
        val other = d("li的MacBook Pro", "192.168.1.11", "c")
        assertFalse(PairedDesktops.sameIdentity(mac, other))
        assertEquals(2, PairedDesktops.dedupe(listOf(mac, other)).size)
    }

    @Test fun genericSuffixVariantMerges() {
        val a = d("书房电脑", "192.168.1.10", "a")
        val b = d("书房", "192.168.1.77", "c")
        assertEquals(1, PairedDesktops.dedupe(listOf(a, b)).size)
        // 泛称本身仍不按名合并两台无名电脑
        val unnamed1 = d("电脑", "192.168.1.30", "d")
        val unnamed2 = d("电脑", "192.168.1.31", "e")
        assertEquals(2, PairedDesktops.dedupe(listOf(unnamed1, unnamed2)).size)
    }

    @Test fun shortGenericNameDoesNotSuffixMerge() {
        // 「Mac」太短太泛，不能靠后缀把别的电脑并进来
        val short = d("Mac", "192.168.1.99", "c")
        assertFalse(PairedDesktops.sameIdentity(mac, short))
    }

    @Test fun removeByTokenRemovesWholeDuplicateGroup() {
        // 解除一台时重复行一并去掉，不在列表里复活成第二行
        val dup = d("MacBook Pro", "192.168.43.5", "c")
        val win = d("DESKTOP-1", "192.168.1.20", "b")
        val next = PairedDesktops.removeByToken(listOf(mac, dup, win), mac.token)
        assertEquals(listOf(win), next)
        // 不存在的 token 不动列表
        assertEquals(listOf(mac, win),
            PairedDesktops.removeByToken(listOf(mac, win), "z".repeat(64)))
    }

    @Test fun discoveredVariantsAndBridgingMergeToOne() {
        val found = listOf(
            DiscoveredDevice("bai的MacBook Pro", "192.168.1.10", 49321),
            DiscoveredDevice("MacBook Pro", "192.168.43.5", 49321), // 只报型号+热点网段
            DiscoveredDevice("bais-macbook-pro.local", "192.168.1.10", 49321), // 主机名+同址桥接
            DiscoveredDevice("DESKTOP-1", "192.168.1.20", 49321),
            DiscoveredDevice("电脑", "192.168.1.30", 49321),
            DiscoveredDevice("电脑", "192.168.1.31", 49321), // 泛称不同地址不误并
        )
        val deduped = DiscoveryMatch.dedupeDiscovered(found)
        assertEquals(4, deduped.size)
        assertEquals("192.168.1.10", deduped.first().host)
    }

    @Test fun ownPhoneOtherInterfaceNotRecognizedAsDesktop() {
        // 手机自己广播的另一网卡地址（ownHost 对不上）：手机端口+本机名不认成电脑
        val pairings = listOf(d("V2506A", "192.168.1.10", "a"))
        val own = DiscoveredDevice("V2506A", "192.168.43.1", Protocol.PHONE_PORT)
        assertNull(DiscoveryMatch.hostUpdateCandidate(
            pairings, own, ownHost = "192.168.1.50", ownName = "V2506A"))
        // 真电脑同名换地址（电脑端口）仍能认回
        val moved = DiscoveredDevice("MacBook Pro", "192.168.1.77", 49321)
        assertEquals(mac, DiscoveryMatch.hostUpdateCandidate(
            listOf(mac), moved, ownHost = "192.168.1.50", ownName = "V2506A"))
    }
}
