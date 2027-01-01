package com.twinlink.companion

import com.twinlink.companion.protocol.VpnDiag
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** 手机代理/VPN 挡局域网诊断：检测结果人话 + 小白分步说明覆盖三处改法。 */
class VpnDiagTest {
    @Test fun vpnActiveWarnsAndGuidesBypass() {
        val v = VpnDiag.judge(true)
        assertEquals(VpnDiag.Level.WARN, v.level)
        assertTrue(v.statusLine, v.statusLine.contains("VPN"))
        assertTrue(v.statusLine, v.statusLine.contains("不用关 VPN"))
    }

    @Test fun noVpnIsOkAndPointsElsewhere() {
        val v = VpnDiag.judge(false)
        assertEquals(VpnDiag.Level.OK, v.level)
        assertTrue(v.statusLine, v.statusLine.contains("未检测到"))
        assertTrue(v.statusLine, v.statusLine.contains("同一 Wi-Fi"))
    }

    @Test fun unknownDoesNotPretendNoVpn() {
        val v = VpnDiag.judge(null)
        assertEquals(VpnDiag.Level.UNKNOWN, v.level)
        assertTrue(v.statusLine, v.statusLine.contains("钥匙图标"))
        assertTrue(v.statusLine, v.statusLine.contains("重新检测"))
    }

    @Test fun guideCoversLanBypassPerAppAndSystemSwitch() {
        val g = VpnDiag.GUIDE
        // ① 允许局域网访问开关（含常见叫法）
        assertTrue(g, g.contains("允许局域网连接"))
        assertTrue(g, g.contains("绕过局域网"))
        assertTrue(g, g.contains("Allow LAN"))
        // ② 分应用代理排除 TwinLink（含勾选含义相反的坑）
        assertTrue(g, g.contains("分应用代理"))
        assertTrue(g, g.contains("TwinLink"))
        assertTrue(g, g.contains("绕过名单"))
        assertTrue(g, g.contains("代理名单"))
        // ③ 系统 VPN 设置 + 阻止无 VPN 连接
        assertTrue(g, g.contains("去系统 VPN 设置"))
        assertTrue(g, g.contains("阻止无 VPN 时的连接"))
        // 验证口径：绕过后仍显示 VPN 运行是正常的，以扫到/在线为准
        assertTrue(g, g.contains("仍显示「VPN 正在运行」是正常的"))
        // 不把关 VPN 当修法（只作临时对照验证）
        assertTrue(g, g.contains("不用关 VPN"))
        assertTrue(g, g.contains("临时停掉 VPN"))
    }

    @Test fun broadcastHintPointsToGuide() {
        assertTrue(VpnDiag.BROADCAST_VPN_HINT.contains("代理/VPN 诊断"))
        assertTrue(VpnDiag.BROADCAST_VPN_HINT.contains("不用关 VPN"))
    }
}
