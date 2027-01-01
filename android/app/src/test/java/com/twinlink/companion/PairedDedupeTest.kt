package com.twinlink.companion

import com.twinlink.companion.protocol.DiscoveredDevice
import com.twinlink.companion.protocol.DiscoveryMatch
import com.twinlink.companion.protocol.PairedDesktop
import com.twinlink.companion.protocol.PairedDesktops
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 同一台电脑多地址去重：换 IP / 热点与 Wi-Fi 两网段 / mDNS 名与 IP 重配，
 * 已配对列表只显示一条；当前台高亮跟到合并后记录；泛称名字不误并不同电脑。
 */
class PairedDedupeTest {
    private fun d(name: String, host: String, token: String, port: Int = 49321) =
        PairedDesktop(token.repeat(64).take(64), name, host, port)

    private val macOld = d("bai的MacBook Pro", "192.168.1.10", "a")
    private val win = d("DESKTOP-1", "192.168.1.20", "b")

    @Test fun sameNameNewIpRepairsAsOneRow() {
        // DHCP 换 IP 后重新扫码配对（新 token）：替换旧行，不多出一条
        val macNew = d("bai的MacBook Pro", "192.168.1.77", "c")
        val (next, result) = PairedDesktops.addOrReplace(listOf(macOld, win), macNew)
        assertEquals(PairedDesktops.AddResult.REPLACED, result)
        assertEquals(listOf(macNew, win), next) // 位置不变、只剩一条
    }

    @Test fun hotspotAndWifiAddressesMerge() {
        // 同一台先在 Wi-Fi 网段配对、后经手机热点网段重配：仍是一条
        val viaHotspot = d("bai的MacBook Pro", "192.168.43.5", "c")
        val (next, result) = PairedDesktops.addOrReplace(listOf(win, macOld), viaHotspot)
        assertEquals(PairedDesktops.AddResult.REPLACED, result)
        assertEquals(listOf(win, viaHotspot), next)
    }

    @Test fun sameTokenDifferentHostAndNameMerges() {
        val moved = d("改名后的Mac", "10.0.0.8", "a") // 同 token = 同一配对标识
        val (next, result) = PairedDesktops.addOrReplace(listOf(macOld, win), moved)
        assertEquals(PairedDesktops.AddResult.REPLACED, result)
        assertEquals(listOf(moved, win), next)
    }

    @Test fun nameCaseAndWhitespaceVariantsMerge() {
        val variant = d("  BAI的MACBOOK PRO ", "192.168.1.99", "c")
        val (next, _) = PairedDesktops.addOrReplace(listOf(macOld), variant)
        assertEquals(listOf(variant), next)
        assertTrue(PairedDesktops.isKnown(listOf(macOld), "bai的macbook pro", "192.168.1.99", 49321))
    }

    @Test fun genericNameDoesNotMergeDifferentComputers() {
        // 两台都没报名字（都叫「电脑」）不同地址：不能按名误并
        val unnamed1 = d("电脑", "192.168.1.30", "d")
        val unnamed2 = d("电脑", "192.168.1.31", "e")
        val (next, result) = PairedDesktops.addOrReplace(listOf(unnamed1), unnamed2)
        assertEquals(PairedDesktops.AddResult.ADDED, result)
        assertEquals(2, next.size)
        // 但同地址重配仍替换
        val (next2, result2) = PairedDesktops.addOrReplace(
            listOf(unnamed1), d("电脑", "192.168.1.30", "f"))
        assertEquals(PairedDesktops.AddResult.REPLACED, result2)
        assertEquals(1, next2.size)
    }

    @Test fun differentNameAndHostIsDifferentComputer() {
        assertFalse(PairedDesktops.sameIdentity(
            macOld, d("另一台Mac", "192.168.1.11", "c")))
        val (next, result) = PairedDesktops.addOrReplace(
            listOf(macOld), d("另一台Mac", "192.168.1.11", "c"))
        assertEquals(PairedDesktops.AddResult.ADDED, result)
        assertEquals(2, next.size)
    }

    @Test fun sameComputerNewPortStillOneRow() {
        // 电脑端重启换端口重配（同名或同址）：仍是同一台，只显示一条
        val otherPort = d("bai的MacBook Pro", "192.168.1.10", "c", port = 49399)
        val (next, result) = PairedDesktops.addOrReplace(listOf(macOld), otherPort)
        assertEquals(PairedDesktops.AddResult.REPLACED, result)
        assertEquals(listOf(otherPort), next)
        val renamedNewPort = d("改名后的Mac", "192.168.1.10", "c", port = 49399)
        assertTrue(PairedDesktops.sameIdentity(macOld, renamedNewPort)) // 同址
    }

    @Test fun nameSpellingVariantsMerge() {
        // 老板反馈的残留形态：同一台 Mac 在不同入口名字写法不一，旧逻辑认不出
        val variants = listOf(
            d("bai's MacBook Pro", "192.168.1.77", "c"),
            d("bai’s MacBook Pro", "192.168.1.78", "c"),
            d("bais-macbook-pro", "192.168.1.79", "c"),
            d("bais-macbook-pro.local", "192.168.1.80", "c"),
            d("bai的MacBook Pro (2)", "192.168.1.81", "c"), // mDNS 冲突后缀
            d("bai的MacBook Pro（2）", "192.168.1.82", "c"),
            d("bai的 MacBook_Pro", "192.168.1.83", "c"),
        )
        for (v in variants) {
            assertTrue("应认出同一台: ${v.desktopName}",
                PairedDesktops.sameIdentity(macOld, v))
            assertEquals(1, PairedDesktops.dedupe(listOf(macOld, v)).size)
        }
    }

    @Test fun displayNameVsHostnameRowMerges() {
        // 一条记显示名+IP、一条记主机名作名字：残留两行收敛成一条
        val byHostname = d("bais-macbook-pro.local", "192.168.1.99", "c")
        assertEquals(1, PairedDesktops.dedupe(listOf(macOld, byHostname)).size)
        // 一条的 host 是主机名、另一条名字是显示名
        val hostNamed = PairedDesktop("c".repeat(64), "某台电脑",
            "bais-macbook-pro.local", 49321)
        assertTrue(PairedDesktops.sameIdentity(macOld, hostNamed))
    }

    @Test fun persistedResidueVariantsCollapseOnLoad() {
        // 旧版本存下的三行残留（显示名/IP、所有格写法/热点网段、主机名）→ 一台
        val rows = listOf(
            macOld,
            d("bai's MacBook Pro", "192.168.43.5", "c"),
            d("bais-macbook-pro.local", "192.168.1.99", "e"),
            win,
        )
        val loaded = PairedDesktops.fromJson(PairedDesktops.toJson(rows))
        assertEquals(2, loaded.size)
        assertEquals(1, loaded.count { it.desktopName.contains("MacBook") ||
            it.desktopName.contains("macbook") })
    }

    @Test fun fullListStillAllowsSameComputerRepair() {
        val full = listOf(macOld, win, d("台式机", "192.168.1.21", "d"),
            d("笔记本", "192.168.1.22", "e"))
        val macNew = d("bai的MacBook Pro", "192.168.5.200", "c")
        val (next, result) = PairedDesktops.addOrReplace(full, macNew)
        assertEquals(PairedDesktops.AddResult.REPLACED, result)
        assertEquals(4, next.size)
        assertEquals(macNew, next.first())
    }

    @Test fun persistedDuplicatesCollapseOnLoad() {
        // 旧版本已存下的重复行（同名两地址）：读取时合并，留后配对的 token/地址、位置取首条
        val macNew = d("bai的MacBook Pro", "192.168.1.77", "c")
        val json = PairedDesktops.toJson(listOf(macOld, win, macNew))
        assertEquals(listOf(macNew, win), PairedDesktops.fromJson(json))
    }

    @Test fun duplicatesDoNotBlockNewComputer() {
        // 4 行里有 1 组重复（实际 3 台）：新电脑应能加入，不被假满员挡住
        val macNew = d("bai的MacBook Pro", "192.168.1.77", "c")
        val rows = listOf(macOld, win, d("台式机", "192.168.1.21", "d"), macNew)
        val (next, result) = PairedDesktops.addOrReplace(rows, d("新电脑", "192.168.1.50", "e"))
        assertEquals(PairedDesktops.AddResult.ADDED, result)
        assertEquals(4, next.size)
        assertEquals(1, next.count { it.desktopName == "bai的MacBook Pro" })
    }

    @Test fun dedupeBridgingGroups() {
        // 丙名字像甲、地址像乙：三条其实同一台，合并成一条
        val a = d("MacBook", "192.168.1.10", "a")
        val b = d("旧名字", "192.168.1.20", "b")
        val c = d("MacBook", "192.168.1.20", "c")
        assertEquals(1, PairedDesktops.dedupe(listOf(a, b, c)).size)
    }

    @Test fun updateHostMergesCollidingDuplicate() {
        // mDNS 认回新地址后与另一条重复行撞身份：只留刚更新（已校验）的这条
        val stale = d("bai的MacBook Pro", "192.168.1.77", "c")
        val next = PairedDesktops.updateHost(listOf(macOld, stale), macOld.token, "192.168.1.77")
        assertEquals(listOf(macOld.copy(desktopHost = "192.168.1.77")), next)
    }

    @Test fun currentHighlightFollowsMergedRecord() {
        // 当前台是旧重复行：合并后 token 重映射到保留条，高亮仍是同一台、不跳到 win
        val macNew = d("bai的MacBook Pro", "192.168.1.77", "c")
        val before = listOf(win, macOld, macNew)
        val after = PairedDesktops.dedupe(before)
        val remapped = PairedDesktops.remapCurrentToken(before, after, macOld.token)
        assertEquals(macNew.token, remapped)
        assertEquals(macNew, PairedDesktops.resolveCurrent(after, remapped))
        // 当前台未被合并：原样保留
        assertEquals(win.token, PairedDesktops.remapCurrentToken(before, after, win.token))
        assertEquals(null, PairedDesktops.remapCurrentToken(before, after, null))
    }

    @Test fun discoveredMultiAddressDedupesByIdentity() {
        val found = listOf(
            DiscoveredDevice("bai的MacBook Pro", "192.168.1.10", 49321),
            DiscoveredDevice("bai的MacBook Pro", "192.168.43.5", 49321), // 同台另一网卡
            DiscoveredDevice("DESKTOP-1", "192.168.1.20", 49321),
            DiscoveredDevice("电脑", "192.168.1.30", 49321),
            DiscoveredDevice("电脑", "192.168.1.31", 49321), // 泛称不同地址不误并
        )
        val deduped = DiscoveryMatch.dedupeDiscovered(found)
        assertEquals(4, deduped.size)
        assertEquals("192.168.1.10", deduped.first().host)
    }

    @Test fun removeByTokenRemovesBridgingGroupTransitively() {
        // 甲~乙同名、乙~丙同址，甲与丙不直接同身份，但三条是同一台：
        // 解除甲必须整组删净，丙不能留下复活；别的电脑不受影响
        val a = d("MacBook", "192.168.1.10", "a")
        val b = d("MacBook", "192.168.1.20", "c")
        val c = d("旧名字", "192.168.1.20", "e")
        assertFalse(PairedDesktops.sameIdentity(a, c))
        val other = d("DESKTOP-2", "192.168.1.30", "f")
        assertEquals(listOf(other),
            PairedDesktops.removeByToken(listOf(a, b, c, other), a.token))
        // 从丙解除同样整组删净
        assertEquals(listOf(other),
            PairedDesktops.removeByToken(listOf(a, b, c, other), c.token))
    }

    @Test fun discoveredMultiBroadcastVariantsShowOnce() {
        // 同一台多广播/多网卡：显示名、所有格写法、主机名、热点网段四条只留一条
        val found = listOf(
            DiscoveredDevice("bai的MacBook Pro", "192.168.1.10", 49321),
            DiscoveredDevice("bai's MacBook Pro", "192.168.43.5", 49321),
            DiscoveredDevice("bais-macbook-pro.local", "10.0.0.8", 49321),
            DiscoveredDevice("bai的MacBook Pro (2)", "192.168.1.11", 49321),
            DiscoveredDevice("DESKTOP-1", "192.168.1.20", 49321),
        )
        val deduped = DiscoveryMatch.dedupeDiscovered(found)
        assertEquals(2, deduped.size)
        assertEquals("192.168.1.10", deduped.first().host)
    }
}
