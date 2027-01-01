package com.twinlink.companion

import android.app.Application
import com.twinlink.companion.data.Settings
import com.twinlink.companion.net.HotspotController
import com.twinlink.companion.protocol.ConnectGate
import com.twinlink.companion.protocol.PairingSession

class TwinLinkApp : Application() {
    lateinit var settings: Settings; private set
    /** 当前配对会话（配对码）；App 进程内单例，UI 展示与服务校验共用同一份。 */
    val pairing = PairingSession()
    /** 自动发现连接请求的确认门：服务登记、UI/通知动作决断，共用同一份。 */
    val connectGate = ConnectGate()
    /**
     * 热点直连控制器：挂在 App 上，离开首页热点不自动关，回来按状态回显。
     * 进程被杀时系统会回收 LocalOnlyHotspot，不会留无主热点。
     */
    lateinit var hotspot: HotspotController; private set

    /** 前台界面回调（主线程调用）：有新的待确认连接请求 / 同步设置被桌面改了。 */
    @Volatile var onConnectRequest: (() -> Unit)? = null
    @Volatile var onSyncSettingsChanged: (() -> Unit)? = null

    /** mDNS 自动发现广播状态（服务层写入）：null=尚未回报，true=广播中，false=广播失败。 */
    @Volatile var mdnsBroadcasting: Boolean? = null

    override fun onCreate() {
        super.onCreate()
        settings = Settings(this)
        hotspot = HotspotController(this)
    }
}
