package com.twinlink.companion.net

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import com.twinlink.companion.protocol.Hotspot

/**
 * 热点直连（方式 6）手机侧：WifiManager.startLocalOnlyHotspot 开本地热点。
 * 系统生成热点名/密码（App 不能指定），本类只负责开/关与状态回调；
 * 二维码内容、失败文案等纯逻辑在 protocol.Hotspot。
 *
 * 注意（须真机验证，尤其 vivo）：LocalOnlyHotspot 无互联网共享、部分厂商限制
 * 并发/时长/要求定位开关开启；开不了时界面降级为手动开系统热点 + 手填展示。
 * 权限由界面层先行申请：Android 13+ NEARBY_WIFI_DEVICES，之前 ACCESS_FINE_LOCATION，
 * 另需清单里的 CHANGE_WIFI_STATE / ACCESS_WIFI_STATE。
 *
 * 实例挂在 TwinLinkApp 上：用户离开首页热点不自动关，回来界面按 [state] 回显。
 */
class HotspotController(context: Context) {

    sealed interface State {
        data object Idle : State
        data object Starting : State
        data class On(val creds: Hotspot.Credentials) : State
        /** 开失败：[userMessage] 为「原因 + 下一步」，界面据此展开手动降级区。 */
        data class Failed(val userMessage: String) : State
        /** 热点被系统关掉（超时/无客户端/用户在系统里关）：界面提示切回原 Wi-Fi。 */
        data class StoppedBySystem(val userMessage: String) : State
    }

    @Volatile var state: State = State.Idle
        private set

    /** 状态变化回调（主线程）。界面在 onResume 挂、onPause 摘。 */
    @Volatile var onStateChanged: ((State) -> Unit)? = null

    private val appContext = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private var reservation: WifiManager.LocalOnlyHotspotReservation? = null

    val isOn: Boolean get() = state is State.On
    val isStarting: Boolean get() = state is State.Starting

    /** 开热点。已在开/已开时忽略（防重复点击）；结果经 [onStateChanged] 回报。 */
    fun start() {
        if (state is State.Starting || state is State.On) return
        val wifi = appContext.getSystemService(WifiManager::class.java)
        if (wifi == null) {
            setState(State.Failed(Hotspot.failureMessage(Hotspot.FAIL_GENERIC)))
            return
        }
        setState(State.Starting)
        val callback = object : WifiManager.LocalOnlyHotspotCallback() {
            override fun onStarted(res: WifiManager.LocalOnlyHotspotReservation) {
                reservation = res
                val creds = extractCredentials(res)
                if (creds == null || creds.ssid.isBlank()) {
                    // 拿不到名/密码就没法让电脑加入：关掉并走手动降级，别留一个无名热点
                    runCatching { res.close() }
                    reservation = null
                    setState(State.Failed(
                        "热点开起来了，但读不到热点名/密码，电脑没法加入。下一步：按下方引导手动开系统热点，再把名和密码填回来展示。"))
                } else {
                    setState(State.On(creds))
                }
            }

            override fun onStopped() {
                reservation = null
                // 主动 close() 也会触发 onStopped：只有此前是 On/Starting 且非主动关才提示
                if (state is State.On || state is State.Starting) {
                    setState(State.StoppedBySystem(
                        "热点已关闭。下一步：把电脑切回原来的 Wi-Fi，手机也会恢复原来的网络。"))
                }
            }

            override fun onFailed(reason: Int) {
                reservation = null
                setState(State.Failed(Hotspot.failureMessage(reason)))
            }
        }
        runCatching { wifi.startLocalOnlyHotspot(callback, mainHandler) }
            .onFailure {
                // 权限不足等会直接抛 SecurityException：同样给原因 + 手动降级下一步
                setState(State.Failed(
                    "手机不允许 App 开热点（${it.javaClass.simpleName}）。下一步：确认已授予附近设备/定位权限后重试，或按下方引导手动开系统热点。"))
            }
    }

    /** 主动关热点。关后界面引导电脑切回原 Wi-Fi。 */
    fun stop() {
        val res = reservation
        reservation = null
        // 先落 Idle 再 close，避免 onStopped 把主动关闭误报成「被系统关掉」
        if (state is State.On || state is State.Starting) setState(State.Idle)
        runCatching { res?.close() }
    }

    private fun setState(next: State) {
        state = next
        mainHandler.post { onStateChanged?.invoke(next) }
    }

    @Suppress("DEPRECATION") // wifiConfiguration / SoftApConfiguration.ssid 在新 API 已弃用但仍可用
    private fun extractCredentials(
        res: WifiManager.LocalOnlyHotspotReservation,
    ): Hotspot.Credentials? {
        return if (Build.VERSION.SDK_INT >= 30) {
            val config = res.softApConfiguration ?: return null
            Hotspot.Credentials(
                ssid = Hotspot.cleanSsid(config.ssid),
                password = config.passphrase.orEmpty(),
            )
        } else {
            val config = res.wifiConfiguration ?: return null
            Hotspot.Credentials(
                ssid = Hotspot.cleanSsid(config.SSID),
                password = config.preSharedKey?.trim('"').orEmpty(),
            )
        }
    }
}
