package com.twinlink.companion.net

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import com.twinlink.companion.protocol.DiscoveredDevice
import com.twinlink.companion.protocol.Protocol

/**
 * mDNS 发现附近的 TwinLink 设备（_twinlink._tcp），用于打开 App 时自动扫描：
 * 已配对电脑换了 IP 时靠名字认出来（见 protocol.DiscoveryMatch），
 * ping 已配对地址仍是主路径，发现只是补齐。
 * 注意手机自己也广播同类型服务，调用方须过滤自己的地址。
 * 发现失败（组播被 AP 隔离/代理拦截等）静默降级，不打扰用户——ping 路径照常工作。
 */
class DesktopDiscovery(context: Context) {
    private val nsd = context.applicationContext.getSystemService(NsdManager::class.java)
    private var listener: NsdManager.DiscoveryListener? = null

    /** 本轮发现已回调过的「名字|地址|端口」：同服务重复 resolve 不重复回调上层。 */
    private val reported = java.util.Collections.synchronizedSet(mutableSetOf<String>())

    /** 开始发现；每解析到一台设备回调一次（任意线程，调用方自行切主线程）。重复调用先停旧的。 */
    fun start(onFound: (DiscoveredDevice) -> Unit) {
        stop()
        reported.clear()
        val manager = nsd ?: return
        val discoveryListener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(serviceType: String) {}
            override fun onDiscoveryStopped(serviceType: String) {}
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                runCatching { manager.stopServiceDiscovery(this) }
            }
            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
            override fun onServiceLost(serviceInfo: NsdServiceInfo) {}
            override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                resolve(manager, serviceInfo, onFound)
            }
        }
        listener = discoveryListener
        runCatching {
            manager.discoverServices(
                Protocol.MDNS_SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, discoveryListener)
        }.onFailure { listener = null }
    }

    fun stop() {
        val manager = nsd ?: return
        listener?.let { runCatching { manager.stopServiceDiscovery(it) } }
        listener = null
    }

    private fun resolve(
        manager: NsdManager,
        serviceInfo: NsdServiceInfo,
        onFound: (DiscoveredDevice) -> Unit,
    ) {
        val resolveListener = object : NsdManager.ResolveListener {
            override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) {}
            override fun onServiceResolved(info: NsdServiceInfo) {
                val host = hostAddress(info) ?: return
                val name = txtName(info) ?: info.serviceName ?: return
                // 同一台同地址重复解析只报一次；同台换地址（多网卡）仍上报，
                // 由上层 DiscoveryMatch 按名字+port 认回并 token 校验后合并
                if (!reported.add("$name|$host|${info.port}")) return
                onFound(DiscoveredDevice(name, host, info.port))
            }
        }
        // NsdManager 同一时刻只允许一个 resolve 在途，冲突时静默放弃这一台，
        // 下一轮周期扫描还会再发现。
        runCatching { manager.resolveService(serviceInfo, resolveListener) }
    }

    private fun hostAddress(info: NsdServiceInfo): String? {
        val addr = if (Build.VERSION.SDK_INT >= 34) {
            info.hostAddresses.firstOrNull { it is java.net.Inet4Address }
                ?: info.hostAddresses.firstOrNull()
        } else {
            @Suppress("DEPRECATION") info.host
        }
        return addr?.hostAddress?.substringBefore('%')
    }

    /** TXT 记录 name=<设备名>（手机广播带，电脑端若广播同理）；没有则用服务名。 */
    private fun txtName(info: NsdServiceInfo): String? =
        runCatching { info.attributes["name"]?.toString(Charsets.UTF_8) }
            .getOrNull()?.takeIf { it.isNotBlank() }
}
