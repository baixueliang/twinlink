package com.twinlink.companion

import com.twinlink.companion.protocol.CurrentTarget
import com.twinlink.companion.protocol.DiscoveredDevice
import com.twinlink.companion.protocol.DiscoveryMatch
import com.twinlink.companion.protocol.ErrorHints
import com.twinlink.companion.protocol.PairedDesktop
import com.twinlink.companion.protocol.PresenceCheck
import com.twinlink.companion.protocol.StatusCardText
import com.twinlink.companion.protocol.SyncState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException

/** 第三批：自动扫描判定 / 同步自愈 / 多设备当前目标 / 人话错误 / 状态卡文案。 */
class PresenceCheckTest {
    @Test fun pingFailIsOffline() =
        assertEquals(SyncState.OFFLINE, PresenceCheck.judge(false, null))

    @Test fun pingOkVerifyOkIsOnline() =
        assertEquals(SyncState.ONLINE, PresenceCheck.judge(true, 200))

    @Test fun pingOkTokenRejectedIsTokenInvalid() {
        assertEquals(SyncState.TOKEN_INVALID, PresenceCheck.judge(true, 401))
        assertEquals(SyncState.TOKEN_INVALID, PresenceCheck.judge(true, 403))
    }

    @Test fun pingOkVerifyInconclusiveStaysOnline() =
        assertEquals(SyncState.ONLINE, PresenceCheck.judge(true, null))

    @Test fun transitions() {
        assertEquals(PresenceCheck.Transition.CAME_ONLINE,
            PresenceCheck.transition(SyncState.OFFLINE, SyncState.ONLINE))
        assertEquals(PresenceCheck.Transition.WENT_OFFLINE,
            PresenceCheck.transition(SyncState.ONLINE, SyncState.OFFLINE))
        assertEquals(PresenceCheck.Transition.TOKEN_BROKEN,
            PresenceCheck.transition(SyncState.ONLINE, SyncState.TOKEN_INVALID))
        assertEquals(PresenceCheck.Transition.NONE,
            PresenceCheck.transition(SyncState.ONLINE, SyncState.ONLINE))
        // 首次检测（before=null）不报「上线」，界面只静默补齐
        assertEquals(PresenceCheck.Transition.NONE,
            PresenceCheck.transition(null, SyncState.ONLINE))
        assertEquals(PresenceCheck.Transition.NONE,
            PresenceCheck.transition(null, SyncState.OFFLINE))
    }

    @Test fun recheckInterval() {
        assertTrue(PresenceCheck.shouldRecheck(0, 1_000))
        assertTrue(!PresenceCheck.shouldRecheck(1_000, 1_000 + 14_999))
        assertTrue(PresenceCheck.shouldRecheck(1_000, 1_000 + 15_000))
    }
}

class DiscoveryMatchTest {
    private val mac = PairedDesktop("a".repeat(64), "MacBook Pro", "192.168.1.123", 49321)
    private val win = PairedDesktop("b".repeat(64), "DESKTOP-1", "192.168.5.124", 49321)

    @Test fun sameNameNewHostIsCandidate() {
        val found = DiscoveredDevice("MacBook Pro", "192.168.5.200", 49321)
        assertEquals(mac, DiscoveryMatch.hostUpdateCandidate(listOf(mac, win), found, "192.168.1.115"))
    }

    @Test fun sameHostNoUpdate() {
        val found = DiscoveredDevice("MacBook Pro", "192.168.1.123", 49321)
        assertNull(DiscoveryMatch.hostUpdateCandidate(listOf(mac), found, "192.168.1.115"))
    }

    @Test fun unknownNameIgnored() {
        val found = DiscoveredDevice("别人的电脑", "192.168.5.200", 49321)
        assertNull(DiscoveryMatch.hostUpdateCandidate(listOf(mac), found, "192.168.1.115"))
    }

    @Test fun ownBroadcastIgnored() {
        val found = DiscoveredDevice("MacBook Pro", "192.168.1.115", 49321)
        assertNull(DiscoveryMatch.hostUpdateCandidate(listOf(mac), found, "192.168.1.115"))
    }

    @Test fun nonLanIgnored() {
        val found = DiscoveredDevice("MacBook Pro", "8.8.8.8", 49321)
        assertNull(DiscoveryMatch.hostUpdateCandidate(listOf(mac), found, "192.168.1.115"))
    }

    @Test fun portMismatchIgnored() {
        // 手机自己广播 49322，同名也不能认成电脑
        val found = DiscoveredDevice("MacBook Pro", "192.168.5.200", 49322)
        assertNull(DiscoveryMatch.hostUpdateCandidate(listOf(mac), found, "192.168.1.115"))
    }
}

class CurrentTargetTest {
    private val mac = PairedDesktop("a".repeat(64), "MacBook Pro", "192.168.1.123", 49321)
    private val win = PairedDesktop("b".repeat(64), "DESKTOP-1", "192.168.5.124", 49321)

    @Test fun onlyCurrentIsTarget() {
        assertEquals(listOf(win), CurrentTarget.targets(listOf(mac, win), win.token))
        assertEquals(listOf(mac), CurrentTarget.targets(listOf(mac, win), mac.token))
    }

    @Test fun noPairingNoTarget() =
        assertTrue(CurrentTarget.targets(emptyList(), null).isEmpty())

    @Test fun staleTokenFallsBackToFirst() =
        assertEquals(listOf(mac), CurrentTarget.targets(listOf(mac, win), "c".repeat(64)))

    @Test fun labelsShowDesktopName() {
        assertTrue(CurrentTarget.sendLabel(mac).contains("MacBook Pro"))
        assertTrue(CurrentTarget.syncLabel(win).contains("DESKTOP-1"))
        assertTrue(CurrentTarget.sendLabel(null).contains("尚未配对"))
    }
}

class StatusCardTextTest {
    private val mac = PairedDesktop("a".repeat(64), "MacBook Pro", "192.168.1.123", 49321)

    @Test fun onlineShowsConnectedAndNoSubLine() {
        val lines = StatusCardText.lines(mac, SyncState.ONLINE, 2)
        assertTrue(lines.title.contains("MacBook Pro"))
        assertTrue(lines.chip.contains("● 已连接"))
        assertTrue(lines.channels.contains("同步 ● 已连接"))
        assertEquals("", lines.sub)
    }

    @Test fun offlineSaysAutoReconnect() {
        val lines = StatusCardText.lines(mac, SyncState.OFFLINE, 1)
        assertTrue(lines.chip.contains("未连接"))
        assertTrue(lines.sub.contains("自动重新连接"))
    }

    @Test fun tokenInvalidSaysRepair() {
        val lines = StatusCardText.lines(mac, SyncState.TOKEN_INVALID, 1)
        assertTrue(lines.sub.contains("重新扫"))
    }

    @Test fun unpairedGuidesToConnect() {
        val lines = StatusCardText.lines(null, SyncState.UNKNOWN, 0)
        assertEquals("未连接电脑", lines.title)
        assertTrue(lines.sub.contains("扫码"))
    }

    @Test fun rowLabelMarksCurrent() {
        assertTrue(StatusCardText.rowLabel(SyncState.ONLINE, true).contains("当前"))
        assertTrue(!StatusCardText.rowLabel(SyncState.ONLINE, false).contains("当前"))
        assertTrue(StatusCardText.rowLabel(SyncState.OFFLINE, false).contains("同步 ○"))
    }
}

class ErrorHintsTest {
    @Test fun classifyExceptions() {
        assertEquals(ErrorHints.Kind.TIMEOUT, ErrorHints.classify(SocketTimeoutException()))
        assertEquals(ErrorHints.Kind.REFUSED, ErrorHints.classify(ConnectException()))
        assertEquals(ErrorHints.Kind.UNREACHABLE, ErrorHints.classify(UnknownHostException()))
        assertEquals(ErrorHints.Kind.UNKNOWN, ErrorHints.classify(null))
    }

    @Test fun unreachableHasReasonAndNextStep() {
        for (kind in ErrorHints.Kind.values()) {
            val msg = ErrorHints.unreachable("MacBook Pro", kind)
            assertTrue(msg, msg.contains("下一步"))
            assertTrue(msg, msg.contains("MacBook Pro"))
        }
    }

    @Test fun httpErrorHuman() {
        assertTrue(ErrorHints.httpError("Mac", 401, "unauthorized").contains("重新扫"))
        assertTrue(ErrorHints.httpError("Mac", 413, "too_large").contains("太大了"))
        assertTrue(ErrorHints.httpError(null, 500, null).contains("下一步"))
    }

    @Test fun unreachableGuidesVpnLanDirect() {
        // 手机/电脑代理 VPN(TUN) 挡局域网：给局域网直连修法，不让人关 VPN/TUN
        val msg = ErrorHints.unreachable("Mac", ErrorHints.Kind.UNREACHABLE)
        assertTrue(msg, msg.contains("允许局域网连接"))
        assertTrue(msg, msg.contains("不走代理"))
        assertTrue(msg, msg.contains("不用关 TUN"))
        val forbidden = ErrorHints.httpError("Mac", 403, "forbidden_non_lan")
        assertTrue(forbidden, forbidden.contains("允许局域网连接"))
        assertTrue(forbidden, forbidden.contains("不用关 VPN"))
    }

    @Test fun batchTexts() {
        assertTrue(ErrorHints.batchProgress(2, 5, "a.jpg").contains("2/5"))
        assertTrue(ErrorHints.batchReceipt(5, 5, "Mac", false).contains("全部 5 个"))
        assertTrue(ErrorHints.batchReceipt(0, 3, "Mac", true).contains("暂存"))
        assertTrue(ErrorHints.batchReceipt(0, 3, "Mac", false).contains("下一步"))
    }
}
