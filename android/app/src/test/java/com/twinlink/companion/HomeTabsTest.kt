package com.twinlink.companion

import com.twinlink.companion.protocol.ChannelBarText
import com.twinlink.companion.protocol.ConnMethod
import com.twinlink.companion.protocol.HomeTab
import com.twinlink.companion.protocol.SyncState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 首页 tab（安卓简约化）：四 tab 连接/发送/同步/设置，无投屏页；key 唯一，未知值回落连接页。 */
class HomeTabsTest {
    @Test fun fourTabsInOrder() {
        assertEquals(
            listOf(
                HomeTab.CONNECT, HomeTab.SEND,
                HomeTab.SYNC, HomeTab.SETTINGS,
            ),
            HomeTab.values().toList(),
        )
    }

    @Test fun keysAreUnique() {
        val keys = HomeTab.values().map { it.key }
        assertEquals(keys.size, keys.toSet().size)
    }

    @Test fun fromKeyRoundTripsEveryTab() {
        for (tab in HomeTab.values()) assertEquals(tab, HomeTab.fromKey(tab.key))
    }

    @Test fun fromKeyFallsBackToConnect() {
        assertEquals(HomeTab.CONNECT, HomeTab.fromKey(null))
        assertEquals(HomeTab.CONNECT, HomeTab.fromKey(""))
        assertEquals(HomeTab.CONNECT, HomeTab.fromKey("no-such-tab"))
        // 旧版投屏页 key 回落连接页（投屏只在连接页一行说明）
        assertEquals(HomeTab.CONNECT, HomeTab.fromKey("mirror"))
    }

    /** 连接方式路由键顺序不变：扫码唯一入口，同步码/其他方式折叠，热点在设置。 */
    @Test fun connMethodsInMacOrder() {
        assertEquals(
            listOf(
                ConnMethod.NATIVE_QR, ConnMethod.APP_QR, ConnMethod.SYNC_CODE,
                ConnMethod.USB, ConnMethod.HOTSPOT, ConnMethod.SCAN_PHONE,
            ),
            ConnMethod.values().toList(),
        )
        assertEquals(ConnMethod.APP_QR, ConnMethod.fromKey(null))
        assertEquals(ConnMethod.HOTSPOT, ConnMethod.fromKey("hotspot"))
    }

    /** 同步状态条：状态只说已连接/未连接，右侧只做重新连接、已连接隐藏，永不放断开。 */
    @Test fun channelBarTextSimplified() {
        assertEquals("未连接", ChannelBarText.sync(false, SyncState.UNKNOWN).detail)
        assertEquals("去扫码", ChannelBarText.sync(false, SyncState.UNKNOWN).fixTitle)
        val online = ChannelBarText.sync(true, SyncState.ONLINE)
        assertTrue(online.on)
        assertEquals("已连接", online.detail)
        assertNull(online.fixTitle)
        assertEquals("未连接", ChannelBarText.sync(true, SyncState.OFFLINE).detail)
        assertNull(ChannelBarText.sync(true, SyncState.OFFLINE).fixTitle)
        assertEquals("检查中", ChannelBarText.sync(true, SyncState.UNKNOWN).detail)
        assertEquals("配对失效", ChannelBarText.sync(true, SyncState.TOKEN_INVALID).detail)
        assertEquals("去扫码", ChannelBarText.sync(true, SyncState.TOKEN_INVALID).fixTitle)

        assertNull(ChannelBarText.actionTitle(true, SyncState.ONLINE))
        assertEquals("重新连接", ChannelBarText.actionTitle(true, SyncState.OFFLINE))
        assertEquals("重新连接", ChannelBarText.actionTitle(false, SyncState.UNKNOWN))
    }
}
