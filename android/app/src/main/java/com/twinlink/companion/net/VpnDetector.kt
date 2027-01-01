package com.twinlink.companion.net

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities

/**
 * 检测手机当前是否有 VPN 网络活跃（代理软件以 VPN 模式运行时同样算）。
 *
 * 用 ConnectivityManager 遍历全部网络、看 capabilities 是否带
 * TRANSPORT_VPN；只看 activeNetwork 会漏掉「VPN 在但默认网络是 Wi-Fi」
 * 的分应用/绕过场景。需要 ACCESS_NETWORK_STATE（manifest 已声明）。
 * 返回 null = 检测失败，界面按「未知」提示，不冒充没开 VPN。
 * 注意：分应用代理把 TwinLink 排除后 VPN 网络仍活跃，本检测仍报 true，
 * 这是预期行为——文案里已说明以能否扫到/同步在线为验证标准。
 */
object VpnDetector {
    fun isVpnActive(context: Context): Boolean? = runCatching {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        cm.allNetworks.any { network ->
            cm.getNetworkCapabilities(network)
                ?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true
        }
    }.getOrNull()
}
