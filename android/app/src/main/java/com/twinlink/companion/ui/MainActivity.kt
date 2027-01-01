package com.twinlink.companion.ui

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Settings as AndroidSettings
import android.text.Editable
import android.text.TextWatcher
import android.text.Html
import android.view.ContentInfo
import android.view.Gravity
import android.view.OnReceiveContentListener
import android.view.View
import android.webkit.MimeTypeMap
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast
import com.twinlink.companion.R
import com.twinlink.companion.TwinLinkApp
import com.twinlink.companion.net.DesktopBroadcast
import com.twinlink.companion.net.DesktopDiscovery
import com.twinlink.companion.net.DesktopClient
import com.twinlink.companion.net.HotspotController
import com.twinlink.companion.net.LocalAddress
import com.twinlink.companion.net.VpnDetector
import com.twinlink.companion.protocol.ClipboardPayload
import com.twinlink.companion.protocol.CurrentTarget
import com.twinlink.companion.protocol.DiscoveredDevice
import com.twinlink.companion.protocol.DiscoveryMatch
import com.twinlink.companion.protocol.ErrorHints
import com.twinlink.companion.protocol.FileIntegrity
import com.twinlink.companion.protocol.FileNames
import com.twinlink.companion.protocol.PresenceCheck
import com.twinlink.companion.protocol.StatusCardText
import com.twinlink.companion.protocol.SyncState
import com.twinlink.companion.protocol.DesktopPairRequest
import com.twinlink.companion.protocol.DesktopPairResponse
import com.twinlink.companion.protocol.DesktopQr
import com.twinlink.companion.protocol.ChannelBarText
import com.twinlink.companion.protocol.ConnMethod
import com.twinlink.companion.protocol.HomeTab
import com.twinlink.companion.protocol.Hotspot
import com.twinlink.companion.protocol.InstalledAppInfo
import com.twinlink.companion.protocol.KeepAlive
import com.twinlink.companion.protocol.MasterSwitches
import com.twinlink.companion.protocol.NotificationMode
import com.twinlink.companion.protocol.Outbox
import com.twinlink.companion.protocol.PairedDesktop
import com.twinlink.companion.protocol.PairedDesktops
import com.twinlink.companion.protocol.Protocol
import com.twinlink.companion.protocol.SendBox
import com.twinlink.companion.protocol.SyncSettings
import com.twinlink.companion.protocol.VpnDiag
import com.twinlink.companion.protocol.Whitelist
import com.twinlink.companion.protocol.pairErrorMessage
import com.twinlink.companion.qr.QrEncode
import com.twinlink.companion.service.CompanionServerService
import com.twinlink.companion.service.RingController
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * 首页（安卓简约化 2026-12-31）：固定头部（TwinLink 32 粗 + 双生 15 →
 * 当前电脑行 → 连接/发送/同步/设置四类胶囊导航 → 同步状态条）
 * + 每页一个独立滚动容器，只显示当前页；切换 tab 一律从该页顶部开始，
 * 不保留各页滚动进度。无投屏页：投屏只在连接页顶部一行说明。
 * S 首屏、B 折叠、C 隐藏；每页一个彩色主钮，扫码入口只有一个，
 * 红色常驻按钮为 0（断开进设备行 ⋯ / 设置高级，点后确认）。
 * - 打开 App 自动扫描：ping 已配对电脑 + mDNS 发现（电脑换 IP 靠名字认回、token
 *   校验后更新地址），前台每 15 秒周期复查，状态变化自动更新界面不用手动刷新。
 * - 同步自愈：ping 通但同步未校验时自动带 token 校验补齐（推设置+发暂存）；
 *   状态条如实显示「同步 已连接/未连接」，不拿同步状态冒充投屏。
 * - 多设备：已配对列表每台同步●状态、当前高亮；发送/同步只作用于当前电脑并
 *   显示电脑名防误操作；断开单台不影响其他台（设备行 ⋯ 菜单）。
 * - 发送：发送框（链接/文字）+ 发图片（系统相册多选）+ 发文件（文件多选），
 *   批量发送带进度，电脑不在线暂存、回执已收到。
 * - 错误提示全人话「原因 + 下一步」（protocol.ErrorHints）。
 */
class MainActivity : Activity() {
    private val app get() = application as TwinLinkApp
    private val io = Executors.newCachedThreadPool()

    private lateinit var currentDeviceText: TextView
    private lateinit var syncChannelDot: TextView
    private lateinit var syncChannelText: TextView
    private lateinit var syncChannelFix: TextView
    private lateinit var statusActionButton: Button
    private lateinit var statusHintText: TextView
    private lateinit var statusSubText: TextView
    private lateinit var syncKeepaliveText: TextView
    private lateinit var diagResultText: TextView
    private lateinit var syncStateChip: TextView
    private lateinit var syncGoScanButton: Button
    /** 折叠区展开状态（B 档默认收起）：body id → 是否展开。 */
    private val foldState = mutableMapOf<Int, Boolean>()
    private lateinit var sendTargetText: TextView
    private lateinit var syncTargetText: TextView
    /** 每页一个独立滚动容器（tab 分页），切换时只显示当前页并回顶。 */
    private lateinit var pageScrolls: Map<HomeTab, ScrollView>
    private lateinit var navButtons: Map<HomeTab, Button>
    private var currentTab: HomeTab = HomeTab.CONNECT
    private lateinit var lastEventText: TextView
    private lateinit var desktopList: LinearLayout
    private lateinit var desktopEmptyText: TextView
    private lateinit var pairingCodeText: TextView
    private lateinit var pairingMetaText: TextView
    private lateinit var broadcastStatusText: TextView
    private lateinit var notificationStatusText: TextView
    private lateinit var batteryStatusText: TextView
    private lateinit var clipboardStatusText: TextView
    private lateinit var sendInput: EditText
    private lateinit var sendDetectText: TextView
    private lateinit var sendStatusText: TextView
    private lateinit var sendProgress: ProgressBar
    private lateinit var sendButton: Button
    private lateinit var outboxRow: LinearLayout
    private lateinit var outboxText: TextView
    private lateinit var settingsStatusText: TextView
    private lateinit var qrResultText: TextView
    private lateinit var chooseWhitelistButton: Button
    private lateinit var switchToPhone: Switch
    private lateinit var switchToDesktop: Switch
    private lateinit var switchNotification: Switch
    private lateinit var switchClipboardMaster: Switch
    private lateinit var switchVerificationAlways: Switch
    private lateinit var modeGroup: RadioGroup
    private lateinit var entryScanButton: Button
    private lateinit var albumQrButton: Button
    private lateinit var pingButton: Button
    private lateinit var hotspotStatusText: TextView
    private lateinit var hotspotProgress: ProgressBar
    private lateinit var hotspotStartButton: Button
    private lateinit var hotspotStopButton: Button
    private lateinit var hotspotDetailBox: LinearLayout
    private lateinit var hotspotQrImage: ImageView
    private lateinit var hotspotNameText: TextView
    private lateinit var hotspotPasswordText: TextView
    private lateinit var hotspotWarningText: TextView
    private lateinit var hotspotAfterJoinText: TextView
    private lateinit var hotspotManualBox: LinearLayout
    private lateinit var manualSsidInput: EditText
    private lateinit var manualPasswordInput: EditText
    private lateinit var vpnStatusText: TextView
    /** 最近一次 VPN 检测结果（null=未知），广播状态与诊断卡共用。 */
    private var vpnActive: Boolean? = null

    /** 回填界面时抑制监听，避免把桌面推来的设置又推回去。 */
    private var suppressSettingsListener = false
    private var connectDialog: AlertDialog? = null
    private var connectDialogId: Long = -1
    /** 各桌面同步通道状态（token → 状态），状态卡与记录行共用，自动扫描维护。 */
    private val stateByToken = mutableMapOf<String, SyncState>()
    private val presenceHandler = Handler(Looper.getMainLooper())
    private var presenceInFlight = false
    private var lastPresenceCheckAt = 0L
    /** 本轮前台已认回地址的电脑 token：同一台多网卡多地址只认一条，不来回跳地址。 */
    private val discoveryHandledTokens = mutableSetOf<String>()
    private lateinit var discovery: DesktopDiscovery
    private val presenceRunnable = object : Runnable {
        override fun run() {
            // 同步码剩余时间/过期自刷新：未配对时 presenceCheck 直接返回，
            // 靠这里每 15 秒刷一次，码过期自动换新码不留失效码在界面上
            if (::pairingCodeText.isInitialized) refreshPairingUi()
            presenceCheck(manual = false)
            presenceHandler.postDelayed(this, PresenceCheck.RECHECK_INTERVAL_MS)
        }
    }
    private var pairingInFlight = false
    private var sendingInFlight = false
    private var flushingOutbox = false
    /** 手动开系统热点后手填展示的凭据（与系统 LocalOnlyHotspot 互斥展示，系统热点优先）。 */
    private var manualHotspotCreds: Hotspot.Credentials? = null
    /** 当前详情区展示的凭据（复制按钮用）。 */
    private var shownHotspotCreds: Hotspot.Credentials? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        bindViews()

        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)

        CompanionServerService.start(this)
        wireSettingsControls()
        wireButtons()
        // 重建（旋转等）后停回原 tab 页顶部；首次打开默认连接页
        selectTab(HomeTab.fromKey(savedInstanceState?.getString(KEY_TAB)))
        if (!app.settings.onboardingDone) showOnboarding(0)
    }

    private fun bindViews() {
        currentDeviceText = findViewById(R.id.currentDeviceText)
        syncChannelDot = findViewById(R.id.syncChannelDot)
        syncChannelText = findViewById(R.id.syncChannelText)
        syncChannelFix = findViewById(R.id.syncChannelFix)
        statusActionButton = findViewById(R.id.statusActionButton)
        statusHintText = findViewById(R.id.statusHintText)
        statusSubText = findViewById(R.id.statusSubText)
        syncKeepaliveText = findViewById(R.id.syncKeepaliveText)
        diagResultText = findViewById(R.id.diagResultText)
        syncStateChip = findViewById(R.id.syncStateChip)
        syncGoScanButton = findViewById(R.id.syncGoScanButton)
        sendTargetText = findViewById(R.id.sendTargetText)
        syncTargetText = findViewById(R.id.syncTargetText)
        pageScrolls = mapOf(
            HomeTab.CONNECT to findViewById(R.id.pageConnectScroll),
            HomeTab.SEND to findViewById(R.id.pageSendScroll),
            HomeTab.SYNC to findViewById(R.id.pageSyncScroll),
            HomeTab.SETTINGS to findViewById(R.id.pageSettingsScroll),
        )
        navButtons = mapOf(
            HomeTab.CONNECT to findViewById(R.id.navConnect),
            HomeTab.SEND to findViewById(R.id.navSend),
            HomeTab.SYNC to findViewById(R.id.navSync),
            HomeTab.SETTINGS to findViewById(R.id.navSettings),
        )
        lastEventText = findViewById(R.id.lastEventText)
        desktopList = findViewById(R.id.desktopList)
        desktopEmptyText = findViewById(R.id.desktopEmptyText)
        pairingCodeText = findViewById(R.id.pairingCodeText)
        pairingMetaText = findViewById(R.id.pairingMetaText)
        broadcastStatusText = findViewById(R.id.broadcastStatusText)
        notificationStatusText = findViewById(R.id.notificationStatusText)
        batteryStatusText = findViewById(R.id.batteryStatusText)
        clipboardStatusText = findViewById(R.id.clipboardStatusText)
        sendInput = findViewById(R.id.sendInput)
        sendDetectText = findViewById(R.id.sendDetectText)
        sendStatusText = findViewById(R.id.sendStatusText)
        sendProgress = findViewById(R.id.sendProgress)
        sendButton = findViewById(R.id.sendButton)
        outboxRow = findViewById(R.id.outboxRow)
        outboxText = findViewById(R.id.outboxText)
        settingsStatusText = findViewById(R.id.settingsStatusText)
        qrResultText = findViewById(R.id.qrResultText)
        chooseWhitelistButton = findViewById(R.id.chooseWhitelistButton)
        switchToPhone = findViewById(R.id.switchClipboardToPhone)
        switchToDesktop = findViewById(R.id.switchClipboardToDesktop)
        switchNotification = findViewById(R.id.switchNotificationSync)
        switchClipboardMaster = findViewById(R.id.switchClipboardMaster)
        switchVerificationAlways = findViewById(R.id.switchVerificationAlways)
        modeGroup = findViewById(R.id.notificationModeGroup)
        entryScanButton = findViewById(R.id.entryScanButton)
        albumQrButton = findViewById(R.id.albumQrButton)
        pingButton = findViewById(R.id.pingButton)
        hotspotStatusText = findViewById(R.id.hotspotStatusText)
        hotspotProgress = findViewById(R.id.hotspotProgress)
        hotspotStartButton = findViewById(R.id.hotspotStartButton)
        hotspotStopButton = findViewById(R.id.hotspotStopButton)
        hotspotDetailBox = findViewById(R.id.hotspotDetailBox)
        hotspotQrImage = findViewById(R.id.hotspotQrImage)
        hotspotNameText = findViewById(R.id.hotspotNameText)
        hotspotPasswordText = findViewById(R.id.hotspotPasswordText)
        hotspotWarningText = findViewById(R.id.hotspotWarningText)
        hotspotAfterJoinText = findViewById(R.id.hotspotAfterJoinText)
        hotspotManualBox = findViewById(R.id.hotspotManualBox)
        manualSsidInput = findViewById(R.id.manualSsidInput)
        manualPasswordInput = findViewById(R.id.manualPasswordInput)
        vpnStatusText = findViewById(R.id.vpnStatusText)
        findViewById<TextView>(R.id.proxyGuideText).text = VpnDiag.GUIDE
        discovery = DesktopDiscovery(this)
        // 空状态文字不占行高（否则卡底多出空白行、上下内边距不一致）：
        // 有文字才显示，清空自动收起
        for (tv in listOf(diagResultText, sendStatusText, clipboardStatusText,
                          settingsStatusText)) {
            tv.visibility = if (tv.text.isNullOrEmpty()) View.GONE else View.VISIBLE
            tv.addTextChangedListener(object : TextWatcher {
                override fun afterTextChanged(s: Editable?) {
                    tv.visibility =
                        if (s.isNullOrEmpty()) View.GONE else View.VISIBLE
                }
                override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            })
        }
    }

    private fun wireButtons() {
        // 开关整行可点切换（热区不止开关本体/文字）；点开关本体由开关自己消费、不重复触发
        for (sw in listOf(switchNotification, switchVerificationAlways,
                switchClipboardMaster, switchToPhone, switchToDesktop)) {
            (sw.parent as? View)?.setOnClickListener { sw.isChecked = !sw.isChecked }
        }
        val openScan = View.OnClickListener {
            startActivityForResult(Intent(this, ScanActivity::class.java), REQUEST_SCAN)
        }
        entryScanButton.setOnClickListener(openScan)
        albumQrButton.setOnClickListener { pickQrFromAlbum() }
        findViewById<Button>(R.id.refreshCodeButton).setOnClickListener {
            app.pairing.refresh(); refreshPairingUi(); toast("同步码已刷新，5 分钟内输到电脑上有效")
        }
        pingButton.setOnClickListener { presenceCheck(manual = true) }
        // 同步状态条：已连接点进同步页，未连接直达连接页扫码（唯一扫码入口）
        findViewById<View>(R.id.syncChannelButton).setOnClickListener {
            val current = app.settings.currentDesktop
            val state = current?.let { stateByToken[it.token] } ?: SyncState.UNKNOWN
            when {
                current != null && state == SyncState.ONLINE -> selectTab(HomeTab.SYNC, fromUser = true)
                current != null && state == SyncState.OFFLINE -> presenceCheck(manual = true)
                else -> goConnect(ConnMethod.APP_QR)
            }
        }
        // 状态条右侧只做「重新连接」（已连接时隐藏），永不放断开
        statusActionButton.setOnClickListener { presenceCheck(manual = true) }
        statusHintText.setOnClickListener { goConnect(ConnMethod.APP_QR) }
        findViewById<Button>(R.id.openWirelessDebugButton).setOnClickListener {
            openWirelessDebugSettings()
        }
        findViewById<Button>(R.id.scanPhonePingButton).setOnClickListener {
            presenceCheck(manual = true)
        }
        findViewById<Button>(R.id.diagButton).setOnClickListener { runDiagnostics() }
        // B 档折叠：同步码/其他连接方式/文件与相册/同步细项/代理/高级，默认收起
        wireFold(R.id.syncCodeToggleRow, R.id.panelCode, R.id.syncCodeChevron)
        wireFold(R.id.otherMethodsToggleRow, R.id.otherMethodsBody, R.id.otherMethodsChevron)
        wireFold(R.id.filesToggleRow, R.id.filesBody, R.id.filesChevron)
        wireFold(R.id.notifDetailToggleRow, R.id.notifDetailBody, R.id.notifDetailChevron)
        wireFold(R.id.clipDetailToggleRow, R.id.clipDetailBody, R.id.clipDetailChevron)
        wireFold(R.id.proxyToggleRow, R.id.proxyBody, R.id.proxyChevron)
        wireFold(R.id.advancedToggleRow, R.id.advancedBody, R.id.advancedChevron)
        findViewById<View>(R.id.syncKeepaliveRow).setOnClickListener {
            selectTab(HomeTab.SETTINGS, fromUser = true)
        }
        syncGoScanButton.setOnClickListener {
            val current = app.settings.currentDesktop
            val state = current?.let { stateByToken[it.token] } ?: SyncState.UNKNOWN
            if (current != null && state == SyncState.OFFLINE) presenceCheck(manual = true)
            else goConnect(ConnMethod.APP_QR)
        }
        findViewById<Button>(R.id.settingsReconnectButton).setOnClickListener {
            presenceCheck(manual = true)
        }
        findViewById<Button>(R.id.settingsDisconnectButton).setOnClickListener { disconnectAll() }
        // 四类导航：切换 tab 页（每页独立滚动容器，切过去从顶部开始）
        for ((tab, button) in navButtons) button.setOnClickListener { selectTab(tab, fromUser = true) }
        findViewById<Button>(R.id.notificationSettingsButton).setOnClickListener {
            startActivity(Intent(AndroidSettings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
        }
        findViewById<Button>(R.id.autostartButton).setOnClickListener { openAutostartSettings() }
        findViewById<Button>(R.id.batteryButton).setOnClickListener { openBatterySettings() }
        sendButton.setOnClickListener { sendFromBox() }
        findViewById<Button>(R.id.pasteClipboardButton).setOnClickListener { pasteClipboardIntoBox() }
        wireRichContentPaste()
        findViewById<Button>(R.id.pickImagesButton).setOnClickListener { pickImages() }
        findViewById<Button>(R.id.pickFilesButton).setOnClickListener { pickFiles() }
        sendInput.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_SEND) { sendFromBox(); true } else false
        }
        sendInput.addTextChangedListener(object : TextWatcher {
            override fun afterTextChanged(s: Editable?) {
                sendDetectText.text = SendBox.detectHint(s?.toString().orEmpty())
            }
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
        })
        findViewById<Button>(R.id.retryOutboxButton).setOnClickListener { flushOutbox(manual = true) }
        findViewById<Button>(R.id.clearOutboxButton).setOnClickListener { confirmClearOutbox() }
        chooseWhitelistButton.setOnClickListener { showWhitelistPicker() }
        findViewById<Button>(R.id.copyQrButton).setOnClickListener {
            val text = app.settings.lastQrText
            if (text.isNullOrBlank()) toast("还没有识别结果，先让电脑发一张二维码图片过来")
            else {
                val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                cm.setPrimaryClip(ClipData.newPlainText("TwinLink 二维码", text))
                toast("已复制识别结果")
            }
        }
        // 热点直连
        hotspotStartButton.setOnClickListener { startHotspotWithPermission() }
        hotspotStopButton.setOnClickListener {
            app.hotspot.stop()
            toast("热点已关闭。下一步：把电脑切回原来的 Wi-Fi")
        }
        findViewById<Button>(R.id.hotspotManualToggleButton).setOnClickListener {
            hotspotManualBox.visibility =
                if (hotspotManualBox.visibility == View.VISIBLE) View.GONE else View.VISIBLE
        }
        findViewById<Button>(R.id.openHotspotSettingsButton).setOnClickListener { openHotspotSettings() }
        findViewById<Button>(R.id.manualHotspotShowButton).setOnClickListener { showManualHotspot() }
        findViewById<Button>(R.id.copyHotspotButton).setOnClickListener { copyHotspotCreds() }
        findViewById<Button>(R.id.vpnRecheckButton).setOnClickListener {
            refreshVpnStatus()
            toast(when (vpnActive) {
                true -> "检测到 VPN/代理正在运行：按第 1 或第 2 步让局域网/TwinLink 绕过（改完仍显示运行是正常的，看电脑能否扫到）"
                false -> "未检测到 VPN/代理在运行"
                null -> "暂时检测不到网络状态，看状态栏有没有钥匙图标"
            })
        }
        findViewById<Button>(R.id.vpnSettingsButton).setOnClickListener { openVpnSettings() }
        findViewById<Button>(R.id.replayGuideButton).setOnClickListener { showOnboarding(0) }
        findViewById<Button>(R.id.ringTestButton).setOnClickListener { toggleRingTest(it as Button) }
    }

    /**
     * 切换 tab 页：只显示目标页的滚动容器，并一律从该页顶部开始
     * （不保留各页滚动进度，切走再切回也回顶）；导航格同步选中态。
     */
    private fun selectTab(tab: HomeTab, fromUser: Boolean = false) {
        val changed = tab != currentTab
        currentTab = tab
        for ((t, scroll) in pageScrolls) {
            scroll.visibility = if (t == tab) View.VISIBLE else View.GONE
        }
        val target = pageScrolls.getValue(tab)
        target.scrollTo(0, 0)
        if (fromUser && changed) {
            // 切页淡入（120ms，与 Mac 胶囊导航的轻量切换一致，不拖慢操作）
            target.animate().cancel()
            target.alpha = 0f
            target.animate().alpha(1f).setDuration(120).start()
            // 进入任一页先按最新状态刷新（同步开关/目标电脑/VPN/广播/同步码），
            // 同步状态若已过复查间隔立即复查，不等 15 秒周期
            refreshAll()
            presenceCheck(manual = false)
        }
        // 显隐切换后布局完成再回顶一次，避免旧布局下 scrollTo 被钳制
        target.post { target.scrollTo(0, 0) }
        for ((t, button) in navButtons) {
            val selected = t == tab
            // 胶囊导航：选中白胶囊+墨字，未选中透明+灰字
            button.setBackgroundResource(
                if (selected) R.drawable.nav_selected else R.drawable.nav_idle)
            button.setTextColor(if (selected) COLOR_INK else COLOR_NAV_IDLE)
            button.typeface = if (selected)
                android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.NORMAL)
            else android.graphics.Typeface.DEFAULT
        }
    }

    /**
     * 跳到对应连接位置（状态条/同步页入口共用）：扫码直达连接页扫码卡
     * （全 App 唯一扫码入口），同步码/其他方式先展开折叠再滚动定位，
     * 热点直连在设置页。
     */
    private fun goConnect(method: ConnMethod) {
        if (method == ConnMethod.HOTSPOT) {
            selectTab(HomeTab.SETTINGS, fromUser = true)
            return
        }
        selectTab(HomeTab.CONNECT, fromUser = true)
        when (method) {
            ConnMethod.SYNC_CODE -> setFold(R.id.panelCode, R.id.syncCodeChevron, true)
            ConnMethod.NATIVE_QR, ConnMethod.USB, ConnMethod.SCAN_PHONE ->
                setFold(R.id.otherMethodsBody, R.id.otherMethodsChevron, true)
            else -> Unit
        }
        // 进扫码区一律换新同步码（旧码剩几秒也换，防扫到过期码）
        if (method == ConnMethod.APP_QR) {
            app.pairing.refresh()
            refreshPairingUi()
        }
        // selectTab 已 post 回顶，这里再 post 滚动定位（队列在后，以此为准）
        val scroll = pageScrolls.getValue(HomeTab.CONNECT)
        val card = findViewById<View>(R.id.methodsCard)
        scroll.post {
            var y = 0
            var v: View? = card
            while (v != null && v != scroll) {
                y += v.top
                v = v.parent as? View
            }
            scroll.smoothScrollTo(0, (y - dp(12)).coerceAtLeast(0))
        }
    }

    /** B 档折叠行：点整行展开/收起，右侧小字同步「展开/收起」。 */
    private fun wireFold(rowId: Int, bodyId: Int, chevronId: Int) {
        findViewById<View>(rowId).setOnClickListener {
            setFold(bodyId, chevronId, foldState[bodyId] != true)
        }
    }

    private fun setFold(bodyId: Int, chevronId: Int, expanded: Boolean) {
        foldState[bodyId] = expanded
        findViewById<View>(bodyId).visibility = if (expanded) View.VISIBLE else View.GONE
        findViewById<TextView>(chevronId).text =
            getString(if (expanded) R.string.fold_collapse else R.string.fold_expand)
    }

    /** 打开开发者选项（无线调试在里面），打不开逐级回退系统设置。 */
    private fun openWirelessDebugSettings() {
        val candidates = listOf(
            Intent(AndroidSettings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS),
            Intent(AndroidSettings.ACTION_SETTINGS),
        )
        for (intent in candidates) {
            if (runCatching { startActivity(intent) }.isSuccess) {
                toast("在开发者选项里打开「无线调试」，点「使用二维码配对设备」扫电脑端的码")
                return
            }
        }
        toast("打不开系统设置，请手动到系统设置 → 开发者选项 → 无线调试")
    }

    /** 连接诊断（连接页尾一行入口，点了才跑）：同步/广播/VPN 三项如实汇报卡在哪一步。 */
    private fun runDiagnostics() {
        refreshVpnStatus()
        refreshBroadcastStatus()
        presenceCheck(manual = false)
        val current = app.settings.currentDesktop
        val state = current?.let { stateByToken[it.token] } ?: SyncState.UNKNOWN
        val ip = LocalAddress.lanIpv4()
        val lines = listOf(
            if (current == null) "✗ 同步未连接：点上方「扫码连接电脑」扫电脑二维码"
            else when (state) {
                SyncState.ONLINE -> "✓ 同步已连接：「${current.desktopName}」（${current.desktopHost}:${current.desktopPort}）"
                SyncState.OFFLINE -> "✗ 同步未连接：「${current.desktopName}」确认同一 Wi-Fi、电脑端 TwinLink 正在运行"
                SyncState.TOKEN_INVALID -> "✗ 配对失效：重新扫电脑二维码配对一次"
                SyncState.UNKNOWN -> "◌ 同步检测中…"
            },
            if (ip == null) "✗ 未检测到局域网地址：连上 Wi-Fi，或开启「热点直连」"
            else "✓ 手机局域网地址 $ip，电脑端「扫描手机」应能找到这台手机",
            vpnStatusText.text.toString(),
            "投屏在电脑端发起；连不上在电脑端选「手机原生扫码」或插 USB",
        )
        diagResultText.text = lines.joinToString("\n")
        diagResultText.setTextColor(COLOR_INK)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(KEY_TAB, currentTab.key)
    }

    override fun onResume() {
        super.onResume()
        app.onConnectRequest = { maybeShowConnectDialog() }
        app.onSyncSettingsChanged = { refreshAll() }
        app.hotspot.onStateChanged = { state -> refreshHotspotUi(state, announce = true) }
        applyPendingClipboard()
        // vivo 等系统会把已授权的通知监听解绑（授权还在、回调不来，
        // 2027-01-01 真机实测通知不同步），回前台主动请求重绑。
        runCatching {
            android.service.notification.NotificationListenerService.requestRebind(
                ComponentName(this, com.twinlink.companion.service.NotificationSyncService::class.java))
        }
        refreshAll()
        refreshHotspotUi(app.hotspot.state, announce = false)
        maybeShowConnectDialog()
        // 自动扫描：打开即查已配对电脑在线状态 + mDNS 发现，前台周期复查
        discoveryHandledTokens.clear()
        discovery.start { found -> runOnUiThread { onDiscovered(found) } }
        lastPresenceCheckAt = 0 // 每次打开/回到 App 立即自动扫描，不等周期
        presenceHandler.removeCallbacks(presenceRunnable)
        presenceHandler.post(presenceRunnable)
    }

    override fun onPause() {
        presenceHandler.removeCallbacks(presenceRunnable)
        discovery.stop()
        app.onConnectRequest = null
        app.onSyncSettingsChanged = null
        app.hotspot.onStateChanged = null
        super.onPause()
    }

    // ---- 按钮反馈：执行中禁用 + 文案变「…中」，防重复点击 ----
    private fun Button.setBusy(busy: Boolean, busyText: String? = null) {
        if (busy) {
            if (tag == null) tag = text.toString()
            isEnabled = false
            if (busyText != null) text = busyText
        } else {
            isEnabled = true
            (tag as? String)?.let { text = it }
            tag = null
        }
    }

    // ---- 三步新手引导：首次打开自动弹（可跳过），设置页可重新看 ----
    private fun showOnboarding(step: Int) {
        val steps = listOf(
            "第 1 步 · App 扫码连接电脑" to
                "手机与电脑连同一 Wi-Fi，在「连接」页点「扫码连接电脑」扫电脑端 TwinLink 的配对二维码（相机不方便时也可从相册选图识别），" +
                "扫完通知/剪贴板同步才开通。也可以让电脑在「扫描手机」里点这台手机、手机点「允许」，"
                + "或把同步码输到电脑；没有路由器时在「设置」页用「热点直连」。最多配对 4 台电脑，已配对的会自动重新连接。",
            "第 2 步 · 允许通知同步" to
                "在「设置」页的保活引导里去系统设置授权「TwinLink 通知同步」读取通知，" +
                "微信、验证码等通知就会同步到电脑。范围可在「同步」页改成只同步验证码或白名单应用。",
            "第 3 步 · 发送与保活" to
                "「发送到电脑」粘贴或选择任何内容，自动判断链接/文字/图片/文件送到电脑；" +
                "电脑不在线会先暂存、上线自动发送。再按保活引导开自启动、加电池白名单，避免被系统杀后台断连。" +
                "电脑端点「找手机」时手机会大声响铃（静音也出声），可在「设置 → 高级」先试响铃。",
        )
        val (title, body) = steps[step]
        AlertDialog.Builder(this)
            .setTitle(title).setMessage(body).setCancelable(false)
            .setNegativeButton("跳过") { _, _ -> app.settings.onboardingDone = true }
            .setPositiveButton(if (step < steps.lastIndex) "下一步" else "开始使用") { _, _ ->
                if (step < steps.lastIndex) showOnboarding(step + 1)
                else app.settings.onboardingDone = true
            }
            .show().also { DialogButtons.fill(it) }
    }

    /** 设置页试响铃：与电脑端「找手机」同一条播放路径（闹钟通道），再点一次停止。 */
    private fun toggleRingTest(button: Button) {
        if (RingController.isRinging) {
            RingController.stop(this, "in-app-test")
            button.text = getString(R.string.btn_ring_test)
            return
        }
        val started = RingController.start(this, "本机测试", 15)
        if (!started) return toast("响铃启动失败：检查手机音量与勿扰设置后重试")
        button.text = getString(R.string.btn_ring_stop)
        toast("正在试响铃（闹钟铃声，静音模式也出声），15 秒后自动停")
        button.postDelayed({
            if (!RingController.isRinging) button.text = getString(R.string.btn_ring_test)
        }, 15_500)
    }

    // ---- App 扫码配对（相机/相册共用入口，同步通道） ----
    private fun pickQrFromAlbum() {
        startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE); type = "image/*"
        }, REQUEST_ALBUM_QR)
    }

    /** 扫到/识别到二维码文本：校验是电脑配对码 → POST 电脑 /v1/pair → 保存记录并设为当前。 */
    private fun handleScannedQr(qrText: String) {
        when (val parsed = DesktopQr.parse(qrText)) {
            is DesktopQr.ParseResult.Err -> toast(parsed.reject.userMessage)
            is DesktopQr.ParseResult.Ok -> pairWithDesktop(parsed.qr)
        }
    }

    private fun setPairingBusy(busy: Boolean) {
        entryScanButton.setBusy(busy, "配对中…")
        albumQrButton.setBusy(busy)
    }

    private fun pairWithDesktop(qr: DesktopQr) {
        if (pairingInFlight) return toast("正在配对「${qr.name}」，请稍等")
        val phoneHost = LocalAddress.lanIpv4()
        if (phoneHost == null)
            return toast("未检测到局域网地址：请先连 Wi-Fi，或在「设置」页开启「热点直连」后再扫码")
        // 已满 4 台且这是新桌面：先提示删一台，别浪费一次性配对码去撞 409
        val existing = app.settings.pairings
        // 同一台电脑换了地址重扫也算已知（按名字+port 身份认），满员不挡同台重配
        val isKnown = PairedDesktops.isKnown(existing, qr.name, qr.host, qr.port)
        if (!isKnown && existing.size >= PairedDesktops.MAX) {
            selectTab(HomeTab.CONNECT)
            return toast("已配对的电脑达到上限（4 台），请先在上方当前电脑列表点「⋯」解除一台再扫")
        }
        pairingInFlight = true
        setPairingBusy(true)
        statusSubText.text = "正在与「${qr.name}」配对…"
        val request = DesktopPairRequest(qr.code, app.settings.phoneName, phoneHost, Protocol.PHONE_PORT, app.settings.deviceId)
        io.execute {
            val outcome = runCatching { DesktopClient.pairWithDesktop(qr.host, qr.port, request.toJson()) }
            runOnUiThread {
                pairingInFlight = false
                setPairingBusy(false)
                val result = outcome.getOrNull()
                when {
                    result == null -> {
                        toast(ErrorHints.unreachable(qr.name,
                            ErrorHints.classify(outcome.exceptionOrNull())) + "然后重新扫码。")
                        refreshAll()
                    }
                    result.ok -> {
                        val resp = runCatching { DesktopPairResponse.fromJson(result.body, qr.name) }.getOrNull()
                        if (resp == null) {
                            toast("电脑返回的配对结果不合法，请让电脑刷新二维码后重新扫")
                            refreshAll()
                        } else {
                            val entry = PairedDesktop(resp.token, resp.desktopName, qr.host, qr.port)
                            when (app.settings.addPairing(entry)) {
                                PairedDesktops.AddResult.FULL -> {
                                    selectTab(HomeTab.CONNECT)
                                    toast("已配对的电脑达到上限（4 台），请先在「已配对的电脑」删除一台再扫")
                                }
                                else -> {
                                    app.settings.currentDesktopToken = entry.token
                                    stateByToken[entry.token] = SyncState.ONLINE
                                    app.settings.lastEvent = "已扫码连接「${resp.desktopName}」"
                                    toast("已连接「${resp.desktopName}」，通知与剪贴板同步已开通")
                                }
                            }
                            refreshAll()
                            flushOutbox(manual = false)
                        }
                    }
                    else -> {
                        toast(pairErrorMessage(result.status, Protocol.parseErrorCode(result.body)))
                        refreshAll()
                    }
                }
            }
        }
    }

    // ---- 热点直连（方式 6，无路由器时用） ----
    private fun hotspotPermission(): String =
        if (Build.VERSION.SDK_INT >= 33) Manifest.permission.NEARBY_WIFI_DEVICES
        else Manifest.permission.ACCESS_FINE_LOCATION

    private fun startHotspotWithPermission() {
        val permission = hotspotPermission()
        if (checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED) {
            manualHotspotCreds = null
            app.hotspot.start()
        } else {
            requestPermissions(arrayOf(permission), REQUEST_HOTSPOT_PERMISSION)
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int, permissions: Array<out String>, grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQUEST_HOTSPOT_PERMISSION) return
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) {
            manualHotspotCreds = null
            app.hotspot.start()
        } else {
            hotspotManualBox.visibility = View.VISIBLE
            hotspotStatusText.text =
                "没拿到开热点需要的权限，自动开启用不了。下一步：按下方引导手动开系统热点，或到系统设置里给 TwinLink 开「附近设备」权限后重试。"
            hotspotStatusText.setTextColor(COLOR_AMBER)
            toast("未授予开热点权限，已展开手动开热点引导")
        }
    }

    /** 热点状态 → 界面。announce 时对状态变化给 toast（开启成功/失败/被系统关闭）。 */
    private fun refreshHotspotUi(state: HotspotController.State, announce: Boolean) {
        hotspotProgress.visibility =
            if (state is HotspotController.State.Starting) View.VISIBLE else View.GONE
        when (state) {
            HotspotController.State.Idle -> {
                hotspotStartButton.visibility = View.VISIBLE
                hotspotStartButton.setBusy(false)
                hotspotStartButton.text = getString(R.string.btn_hotspot_start)
                hotspotStopButton.visibility = View.GONE
                if (manualHotspotCreds != null) {
                    showHotspotDetail(manualHotspotCreds!!)
                    hotspotStatusText.text =
                        "正在展示手动热点「${manualHotspotCreds!!.ssid}」：让电脑扫二维码或选这个热点加入。" +
                            "用完到系统设置关掉热点，再把电脑切回原来的 Wi-Fi。"
                    hotspotStatusText.setTextColor(COLOR_GREEN)
                } else {
                    hotspotDetailBox.visibility = View.GONE
                    shownHotspotCreds = null
                    hotspotStatusText.text =
                        "未开启。无路由器、户外或出差时点下方开启，电脑连上这个热点就能照常连接。"
                    hotspotStatusText.setTextColor(COLOR_DIM)
                }
            }
            HotspotController.State.Starting -> {
                hotspotStartButton.visibility = View.VISIBLE
                hotspotStartButton.setBusy(true, "正在开启热点…")
                hotspotStopButton.visibility = View.GONE
                hotspotStatusText.text = "正在开启热点，请稍等…"
                hotspotStatusText.setTextColor(COLOR_DIM)
            }
            is HotspotController.State.On -> {
                hotspotStartButton.visibility = View.GONE
                hotspotStopButton.visibility = View.VISIBLE
                hotspotStopButton.setBusy(false)
                showHotspotDetail(state.creds)
                hotspotStatusText.text =
                    "热点已开启「${state.creds.ssid}」，等待电脑加入。电脑加入后到「连接」页扫码完成连接。"
                hotspotStatusText.setTextColor(COLOR_GREEN)
                if (announce) toast("热点已开启「${state.creds.ssid}」，让电脑加入这个热点")
                refreshPairingUi()
                refreshBroadcastStatus()
            }
            is HotspotController.State.Failed -> {
                hotspotStartButton.visibility = View.VISIBLE
                hotspotStartButton.setBusy(false)
                hotspotStartButton.text = "重新开启热点直连"
                hotspotStopButton.visibility = View.GONE
                hotspotDetailBox.visibility = View.GONE
                shownHotspotCreds = null
                hotspotStatusText.text = state.userMessage
                hotspotStatusText.setTextColor(COLOR_RED)
                hotspotManualBox.visibility = View.VISIBLE
                if (announce) toast("热点没开起来，已展开手动开热点引导")
            }
            is HotspotController.State.StoppedBySystem -> {
                hotspotStartButton.visibility = View.VISIBLE
                hotspotStartButton.setBusy(false)
                hotspotStopButton.visibility = View.GONE
                hotspotDetailBox.visibility = View.GONE
                shownHotspotCreds = null
                hotspotStatusText.text = state.userMessage
                hotspotStatusText.setTextColor(COLOR_AMBER)
                if (announce) toast("热点已关闭，把电脑切回原来的 Wi-Fi")
                refreshPairingUi()
                refreshBroadcastStatus()
            }
        }
    }

    /** 展示热点凭据：二维码（WIFI:T:WPA;S:…;P:…;;）+ 明文名/密码 + 无外网提醒 + 加入后下一步。 */
    private fun showHotspotDetail(creds: Hotspot.Credentials) {
        shownHotspotCreds = creds
        hotspotDetailBox.visibility = View.VISIBLE
        val bitmap = QrEncode.encodeBitmap(Hotspot.wifiQrPayload(creds))
        if (bitmap != null) {
            hotspotQrImage.setImageBitmap(bitmap)
            hotspotQrImage.visibility = View.VISIBLE
        } else {
            hotspotQrImage.visibility = View.GONE
        }
        hotspotNameText.text = "热点名称：${creds.ssid}"
        hotspotPasswordText.text = if (creds.isOpen) "热点密码：无密码（开放网络）"
            else "热点密码：${creds.password}"
        hotspotWarningText.text = Hotspot.NO_INTERNET_WARNING
        hotspotAfterJoinText.text = Hotspot.AFTER_JOIN_HINT
    }

    /** 手动降级：手填系统热点名/密码 → 校验 → 同样展示二维码 + 明文。 */
    private fun showManualHotspot() {
        when (val result = Hotspot.validateManual(
            manualSsidInput.text.toString(), manualPasswordInput.text.toString())) {
            is Hotspot.ManualResult.Err -> toast(result.userMessage)
            is Hotspot.ManualResult.Ok -> {
                manualHotspotCreds = result.creds
                refreshHotspotUi(app.hotspot.state, announce = false)
                toast("已展示手动热点「${result.creds.ssid}」，让电脑扫二维码加入")
            }
        }
    }

    private fun copyHotspotCreds() {
        val creds = shownHotspotCreds ?: return toast("还没有可复制的热点，先开启热点直连")
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val text = if (creds.isOpen) "热点名称：${creds.ssid}（无密码）"
            else "热点名称：${creds.ssid}\n热点密码：${creds.password}"
        cm.setPrimaryClip(ClipData.newPlainText("TwinLink 热点", text))
        toast("已复制热点名和密码")
    }

    /** 跳系统热点设置：各厂商入口不一，逐个试，最后回退无线设置/系统设置。 */
    private fun openHotspotSettings() {
        val candidates = listOf(
            Intent("android.settings.TETHER_SETTINGS"),
            Intent(AndroidSettings.ACTION_WIRELESS_SETTINGS),
            Intent(AndroidSettings.ACTION_SETTINGS),
        )
        for (intent in candidates) {
            if (runCatching { startActivity(intent) }.isSuccess) {
                toast("请在系统设置里打开个人热点，再回来填写热点名和密码")
                return
            }
        }
        toast("打不开系统设置，请手动到系统设置里打开个人热点")
    }

    // ---- 同步开关：首页总开关 + 设置区细项（通知模式/白名单/双向） ----
    private fun wireSettingsControls() {
        switchNotification.setOnCheckedChangeListener { _, checked ->
            if (suppressSettingsListener) return@setOnCheckedChangeListener
            saveAndPushSettings(MasterSwitches.applyNotificationMaster(app.settings.syncSettings, checked))
            toast(if (checked) "通知同步已打开，通知将同步到电脑" else "通知同步已关闭，电脑不再收到手机通知")
        }
        switchClipboardMaster.setOnCheckedChangeListener { _, checked ->
            if (suppressSettingsListener) return@setOnCheckedChangeListener
            saveAndPushSettings(MasterSwitches.applyClipboardMaster(app.settings.syncSettings, checked))
            refreshSettingsUi()
            toast(if (checked) "剪贴板双向同步已打开" else "剪贴板双向同步已关闭（单方向细项在「同步」页）")
        }
        listOf(switchToPhone, switchToDesktop, switchVerificationAlways)
            .forEach { sw -> sw.setOnCheckedChangeListener { _, _ -> onSettingsEdited() } }
        modeGroup.setOnCheckedChangeListener { _, _ -> onSettingsEdited() }
    }

    /** 同步区细项改动：持久化 + POST 推送当前电脑，反馈结果。 */
    private fun onSettingsEdited() {
        if (suppressSettingsListener) return
        val updated = app.settings.syncSettings.copy(
            clipboardDesktopToPhone = switchToPhone.isChecked,
            clipboardPhoneToDesktop = switchToDesktop.isChecked,
            notificationMode = when (modeGroup.checkedRadioButtonId) {
                R.id.modeCode -> NotificationMode.CODE
                R.id.modeImportant -> NotificationMode.IMPORTANT
                else -> NotificationMode.ALL
            },
            verificationCodeAlways = switchVerificationAlways.isChecked,
        )
        saveAndPushSettings(updated)
        refreshSettingsUi()
    }

    private fun saveAndPushSettings(updated: SyncSettings) {
        app.settings.syncSettings = updated
        refreshWhitelistButton(updated)
        val desktops = CurrentTarget.targets(app.settings.pairings, app.settings.currentDesktopToken)
        val current = desktops.firstOrNull()
        if (current == null) {
            settingsStatusText.text = "设置已保存（尚未配对电脑，配对后自动同步）"
            return
        }
        settingsStatusText.text = "设置已保存，正在同步到「${current.desktopName}」…"
        io.execute {
            val (ok, _) = DesktopBroadcast.postJsonToAll(desktops, Protocol.PATH_SETTINGS, updated.toJson())
            runOnUiThread {
                settingsStatusText.text = if (ok > 0)
                    "设置已同步到「${current.desktopName}」"
                else "设置已保存，但「${current.desktopName}」离线未同步（上线后自动补齐）"
            }
        }
    }

    private fun refreshSettingsUi() {
        val s = app.settings.syncSettings
        suppressSettingsListener = true
        switchNotification.isChecked = s.notificationSync
        switchClipboardMaster.isChecked = MasterSwitches.clipboardMasterChecked(s)
        switchToPhone.isChecked = s.clipboardDesktopToPhone
        switchToDesktop.isChecked = s.clipboardPhoneToDesktop
        switchVerificationAlways.isChecked = s.verificationCodeAlways
        modeGroup.check(when (s.notificationMode) {
            NotificationMode.ALL -> R.id.modeAll
            NotificationMode.CODE -> R.id.modeCode
            NotificationMode.IMPORTANT -> R.id.modeImportant
        })
        suppressSettingsListener = false
        refreshWhitelistButton(s)
    }

    private fun refreshWhitelistButton(s: SyncSettings) {
        chooseWhitelistButton.text = "白名单应用（已选 ${s.importantApps.size} 个）"
        chooseWhitelistButton.visibility =
            if (s.notificationMode == NotificationMode.IMPORTANT) View.VISIBLE else View.GONE
    }

    // ---- 白名单选 App（已装应用勾选，带搜索） ----
    private fun showWhitelistPicker() {
        // 查询已装应用 + loadLabel 在应用多时很慢，放后台线程，避免点按钮后界面卡死
        chooseWhitelistButton.setBusy(true, "读取应用中…")
        io.execute {
            val installed = runCatching { queryInstalledApps() }.getOrDefault(emptyList())
            runOnUiThread {
                chooseWhitelistButton.setBusy(false)
                if (!isFinishing && !isDestroyed) showWhitelistPickerDialog(installed)
            }
        }
    }

    private fun showWhitelistPickerDialog(installed: List<InstalledAppInfo>) {
        var selected = app.settings.syncSettings.importantApps
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; setPadding(dp(20), dp(8), dp(20), 0)
        }
        val search = EditText(this).apply {
            hint = "搜索应用名或包名"; setSingleLine(true); textSize = 13f
            includeFontPadding = false; gravity = Gravity.CENTER_VERTICAL
            setBackgroundResource(R.drawable.input_bg)
            setPadding(dp(16), dp(8), dp(16), dp(8))
            setTextColor(COLOR_INK); setHintTextColor(COLOR_DIM)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(40))
                .apply { bottomMargin = dp(8) }
        }
        val listLayout = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val scroll = ScrollView(this).apply {
            // 隐藏滚动条但保留滚动（老板要求，四端统一）
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(420))
            addView(listLayout)
        }
        container.addView(search); container.addView(scroll)

        fun rebuild(query: String) {
            listLayout.removeAllViews()
            val apps = Whitelist.pickerList(installed, selected, query)
            if (apps.isEmpty()) {
                listLayout.addView(TextView(this).apply {
                    text = "没有匹配的应用"; textSize = 12.5f; setTextColor(COLOR_DIM)
                    includeFontPadding = false; gravity = Gravity.CENTER
                    setPadding(0, dp(12), 0, dp(12))
                })
                return
            }
            // 一次最多渲染 120 行（已勾选排最前不会被截掉）：几百个 CheckBox
            // 全塞进 LinearLayout 会让弹窗打开/搜索输入明显卡顿
            for (appInfo in apps.take(120)) {
                val cb = CheckBox(this).apply {
                    text = if (appInfo.installed) "${appInfo.label}\n${appInfo.packageName}"
                           else "${appInfo.label}（未安装）\n${appInfo.packageName}"
                    textSize = 13f; includeFontPadding = false
                    gravity = Gravity.CENTER_VERTICAL
                    setTextColor(COLOR_INK)
                    buttonTintList = android.content.res.ColorStateList.valueOf(0xFF1A73F2.toInt())
                    isChecked = appInfo.packageName in selected
                    minHeight = dp(40)
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT)
                    setPadding(0, dp(6), 0, dp(6))
                    setOnCheckedChangeListener { _, checked ->
                        when (val r = Whitelist.toggle(selected, appInfo.packageName, checked)) {
                            is Whitelist.ToggleResult.Ok -> selected = r.selected
                            Whitelist.ToggleResult.Full -> {
                                isChecked = false
                                toast("白名单最多 ${SyncSettings.MAX_IMPORTANT_APPS} 个应用，先取消一个再选")
                            }
                        }
                    }
                }
                listLayout.addView(cb)
            }
            if (apps.size > 120) listLayout.addView(TextView(this).apply {
                text = "还有 ${apps.size - 120} 个应用未显示，在上方搜索框输入名称或包名缩小范围"
                textSize = 13f; setTextColor(COLOR_DIM); includeFontPadding = false
                setPadding(0, dp(10), 0, dp(10))
            })
        }
        rebuild("")
        // 搜索防抖：停顿 180ms 再重建列表，避免逐字输入时反复全量重建卡顿
        val searchHandler = Handler(Looper.getMainLooper())
        var pendingRebuild: Runnable? = null
        search.addTextChangedListener(object : TextWatcher {
            override fun afterTextChanged(s: Editable?) {
                pendingRebuild?.let { searchHandler.removeCallbacks(it) }
                val query = s?.toString().orEmpty()
                pendingRebuild = Runnable { rebuild(query) }
                    .also { searchHandler.postDelayed(it, 180) }
            }
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
        })

        AlertDialog.Builder(this)
            .setTitle("选择白名单应用（最多 ${SyncSettings.MAX_IMPORTANT_APPS} 个）")
            .setView(container)
            .setPositiveButton("确定") { _, _ ->
                saveAndPushSettings(app.settings.syncSettings.copy(
                    importantApps = SyncSettings.sanitizeApps(selected)))
                toast("白名单已更新（${selected.size} 个应用），只同步这些应用的通知")
            }
            .setNegativeButton("取消", null)
            .show().also { DialogButtons.fill(it) }
    }

    /** 有桌面图标的已装应用（去重、排除自己），供白名单勾选。 */
    private fun queryInstalledApps(): List<InstalledAppInfo> {
        val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val seen = mutableSetOf<String>()
        return packageManager.queryIntentActivities(intent, 0)
            .mapNotNull { ri ->
                val pkg = ri.activityInfo?.packageName ?: return@mapNotNull null
                if (pkg == packageName || !seen.add(pkg)) null
                else InstalledAppInfo(ri.loadLabel(packageManager).toString(), pkg)
            }
    }

    // ---- 连接请求确认弹窗（扫描手机路径：广播 + 弹确认） ----
    private fun maybeShowConnectDialog() {
        val pending = app.connectGate.current() ?: run {
            connectDialog?.dismiss(); connectDialog = null; connectDialogId = -1; return
        }
        if (connectDialogId == pending.id && connectDialog?.isShowing == true) return
        connectDialog?.dismiss()
        connectDialogId = pending.id
        connectDialog = AlertDialog.Builder(this)
            .setTitle("电脑请求连接")
            .setMessage("「${pending.request.desktopName}」（${pending.request.desktopHost}）在电脑端「扫描手机」里选中了这台手机，想与它配对。\n允许后，通知与剪贴板将同步到它。60 秒内未确认将自动拒绝。")
            .setCancelable(false)
            .setPositiveButton("允许") { _, _ ->
                if (app.connectGate.resolve(pending.id, true)) {
                    toast("已允许「${pending.request.desktopName}」连接")
                    flushOutbox(manual = false)
                } else toast("连接请求已过期，请让电脑重新发起")
            }
            .setNegativeButton("拒绝") { _, _ ->
                app.connectGate.resolve(pending.id, false)
                toast("已拒绝「${pending.request.desktopName}」连接")
            }
            .show().also { DialogButtons.fill(it) }
    }

    // ---- 刷新 ----
    private fun refreshAll() {
        val s = app.settings
        refreshStatusCard()
        lastEventText.text = s.lastEvent?.let { "最近：$it" } ?: ""
        lastEventText.visibility = if (s.lastEvent.isNullOrEmpty()) View.GONE else View.VISIBLE
        val enabled = AndroidSettings.Secure.getString(contentResolver, "enabled_notification_listeners").orEmpty()
        val granted = enabled.split(':').any { it.startsWith("$packageName/") }
        notificationStatusText.text = if (granted) "已授权" else "未授权：点「去设置」允许读取通知"
        notificationStatusText.setTextColor(if (granted) COLOR_GREEN else COLOR_AMBER)
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        val batteryOk = pm.isIgnoringBatteryOptimizations(packageName)
        batteryStatusText.text = if (batteryOk) "已加入白名单" else "未加入：可能被系统杀后台断连"
        batteryStatusText.setTextColor(if (batteryOk) COLOR_GREEN else COLOR_AMBER)
        // 同步页只报保活授权状态，授权动作在设置页保活引导（不重复摆开关）
        syncKeepaliveText.text =
            "通知授权${if (granted) "已开" else "未开"} · 电池白名单${if (batteryOk) "已加" else "未加"}"
        syncKeepaliveText.setTextColor(
            if (granted && batteryOk) COLOR_GREEN else COLOR_AMBER)
        qrResultText.text = s.lastQrText?.let { "最近识别：$it" }
            ?: "电脑发来的图片会自动存入相册；图中有二维码时，识别结果会显示在这里。"
        sendDetectText.text = SendBox.detectHint(sendInput.text.toString())
        refreshSettingsUi()
        rebuildDesktopList()
        refreshPairingUi()
        refreshVpnStatus()
        refreshBroadcastStatus()
        refreshOutboxUi()
        refreshTargetLabels()
    }

    /**
     * 头部刷新：当前电脑行 + 同步状态条。状态只说已连接/未连接，
     * 右侧只在未连接时显示「重新连接」，永不放断开。
     */
    private fun refreshStatusCard() {
        val current = app.settings.currentDesktop
        val state = current?.let { stateByToken[it.token] } ?: SyncState.UNKNOWN
        val lines = StatusCardText.lines(current, state, app.settings.pairings.size)
        currentDeviceText.text = "当前电脑：${current?.desktopName ?: "未连接"}"
        val sync = ChannelBarText.sync(current != null, state)
        syncChannelDot.setTextColor(if (sync.on) COLOR_GREEN_DOT else COLOR_DIM_DOT)
        syncChannelText.text = "同步 ${sync.detail}"
        syncChannelText.setTextColor(if (sync.on) COLOR_INK else COLOR_DIM)
        syncChannelFix.text = sync.fixTitle ?: "去扫码"
        syncChannelFix.visibility =
            if (sync.fixTitle == null) View.INVISIBLE else View.VISIBLE
        val action = ChannelBarText.actionTitle(current != null, state)
        statusActionButton.visibility = if (action == null) View.GONE else View.VISIBLE
        if (action != null) statusActionButton.text = action
        statusHintText.visibility = if (current == null) View.VISIBLE else View.GONE
        statusSubText.text = lines.sub
        statusSubText.visibility = if (lines.sub.isEmpty()) View.GONE else View.VISIBLE
        // 同步页清单头：已连接只留状态徽标，未连接给一个主钮（去扫码/重新连接）
        val syncOn = current != null && state == SyncState.ONLINE
        syncStateChip.visibility = if (syncOn) View.VISIBLE else View.GONE
        syncGoScanButton.visibility = if (syncOn) View.GONE else View.VISIBLE
        syncGoScanButton.text =
            if (current != null && state == SyncState.OFFLINE) "重新连接" else "去扫码"
    }

    /** 发送/同步分区副标题带当前电脑名，防误操作发错台。 */
    private fun refreshTargetLabels() {
        val current = app.settings.currentDesktop
        sendTargetText.text = CurrentTarget.sendLabel(current) +
            " · 粘贴或选择任何内容，自动识别链接/文字/图片/文件"
        syncTargetText.text = if (current == null)
            "还没连上电脑：先到「连接」页扫码，扫完这里的开关才生效"
        else CurrentTarget.syncLabel(current)
    }

    /** 代理/VPN 诊断：检测 VPN 网络是否活跃（TRANSPORT_VPN），结果写进设置区诊断卡。 */
    private fun refreshVpnStatus() {
        vpnActive = VpnDetector.isVpnActive(this)
        val verdict = VpnDiag.judge(vpnActive)
        vpnStatusText.text = verdict.statusLine
        vpnStatusText.setTextColor(when (verdict.level) {
            VpnDiag.Level.OK -> COLOR_GREEN
            VpnDiag.Level.WARN -> COLOR_AMBER
            VpnDiag.Level.UNKNOWN -> COLOR_DIM
        })
    }

    /** 跳系统 VPN 设置（看哪个 VPN 已连接、关「阻止无 VPN 时的连接」），打不开逐级回退。 */
    private fun openVpnSettings() {
        val candidates = listOf(
            Intent(AndroidSettings.ACTION_VPN_SETTINGS),
            Intent(AndroidSettings.ACTION_WIRELESS_SETTINGS),
            Intent(AndroidSettings.ACTION_SETTINGS),
        )
        for (intent in candidates) {
            if (runCatching { startActivity(intent) }.isSuccess) {
                toast("看哪个 VPN 显示「已连接」，点齿轮查「阻止无 VPN 时的连接」是否开着")
                return
            }
        }
        toast("打不开系统设置，请手动到系统设置 → 网络 → VPN 查看")
    }

    /**
     * 扫描手机广播状态（C 档：正常时隐藏，只在出事时出现）：
     * 无局域网地址/广播没起来/VPN 活跃才在当前电脑卡底提示。
     */
    private fun refreshBroadcastStatus() {
        val ip = LocalAddress.lanIpv4()
        val problem = when {
            ip == null ->
                "未检测到局域网地址：连上 Wi-Fi，或在「设置」页开启「热点直连」后，电脑才能扫描到这台手机。"
            app.mdnsBroadcasting == false ->
                "自动发现广播没起来：电脑可能扫不到这台手机，可改用下方扫码或同步码。"
            vpnActive == true -> VpnDiag.BROADCAST_VPN_HINT
            else -> null
        }
        broadcastStatusText.visibility = if (problem == null) View.GONE else View.VISIBLE
        if (problem != null) {
            broadcastStatusText.text = problem
            broadcastStatusText.setTextColor(COLOR_AMBER)
        }
    }

    /**
     * 当前电脑列表行：左电脑名 + 同步状态（已连接/未连接，IP 收进诊断），
     * 右侧钮高 36——多台时非当前行「设为当前」撑满剩余宽，每行无边框「⋯」菜单里
     * 解除配对（红色断开不常驻）。单台不摆「当前/切换」概念。
     * 所有行左右边缘齐平（上一轮对齐居中修复保持）。
     */
    private fun rebuildDesktopList() {
        desktopList.removeAllViews()
        // 渲染层再收敛一次：旧数据/缓存里若残留同电脑重复行，界面也只显示一台
        val desktops = PairedDesktops.dedupe(app.settings.pairings)
        desktopEmptyText.visibility = if (desktops.isEmpty()) View.VISIBLE else View.GONE
        val currentToken = app.settings.currentDesktop?.token
        val multi = desktops.size > 1
        for ((index, d) in desktops.withIndex()) {
            val isCurrent = d.token == currentToken
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(10), dp(8), dp(10), dp(8))
                minimumHeight = dp(52)
                isClickable = true
                setBackgroundResource(
                    if (isCurrent) R.drawable.device_row_current else R.drawable.device_row)
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                ).apply { if (index > 0) topMargin = dp(8) }
                setOnClickListener { selectDesktop(d) }
            }
            val texts = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                layoutParams = LinearLayout.LayoutParams(0,
                    LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            }
            val nameRow = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                minimumHeight = dp(20)
            }
            nameRow.addView(TextView(this).apply {
                text = d.desktopName
                includeFontPadding = false; gravity = Gravity.CENTER_VERTICAL
                setCompoundDrawablesWithIntrinsicBounds(R.drawable.ic_desktop, 0, 0, 0)
                compoundDrawablePadding = dp(6)
                compoundDrawableTintList = android.content.res.ColorStateList.valueOf(
                    if (isCurrent) 0xFF1A73F2.toInt() else COLOR_DIM)
                textSize = 14f
                typeface = android.graphics.Typeface.create(
                    "sans-serif-medium", android.graphics.Typeface.NORMAL)
                setSingleLine(true); ellipsize = android.text.TextUtils.TruncateAt.END
                setTextColor(COLOR_INK)
                layoutParams = LinearLayout.LayoutParams(0,
                    LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            })
            if (isCurrent && multi) nameRow.addView(TextView(this).apply {
                text = "当前"; textSize = 10f; setTextColor(Color.WHITE)
                includeFontPadding = false; gravity = Gravity.CENTER
                typeface = android.graphics.Typeface.create(
                    "sans-serif-medium", android.graphics.Typeface.NORMAL)
                setSingleLine(true)
                setPadding(dp(6), dp(2), dp(6), dp(2))
                setBackgroundResource(R.drawable.badge_current)
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                ).apply { marginStart = dp(4) }
            })
            texts.addView(nameRow)
            texts.addView(TextView(this).apply {
                tag = "state:${d.token}"
                textSize = 11.5f; includeFontPadding = false
                text = stateLabel(d, isCurrent && multi)
                setTextColor(stateColor(d))
                setSingleLine(true); ellipsize = android.text.TextUtils.TruncateAt.END
                setPadding(dp(26), 0, 0, 0)
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                ).apply { topMargin = dp(3) }
            })
            // 「设为当前」撑满行剩余宽（与文字区等分，整颗可点高 36），不再定宽留空
            fun rowButton(label: String, onClick: () -> Unit) = Button(this).apply {
                text = label; textSize = 12.5f; isAllCaps = false
                typeface = android.graphics.Typeface.create(
                    "sans-serif-medium", android.graphics.Typeface.NORMAL)
                setSingleLine(true); ellipsize = android.text.TextUtils.TruncateAt.END
                minWidth = 0; minHeight = 0; gravity = Gravity.CENTER
                includeFontPadding = false
                setPadding(dp(4), 0, dp(4), 0)
                stateListAnimator = null
                setBackgroundResource(R.drawable.btn_ghost)
                setTextColor(COLOR_INK)
                layoutParams = LinearLayout.LayoutParams(0, dp(36), 1f)
                setOnClickListener { onClick() }
            }
            // ⋯ 无边框图标钮：直接展示不加按钮框，36x36 热区整颗可点
            fun menuButton(onClick: () -> Unit) = Button(this).apply {
                text = "⋯"; textSize = 16f; isAllCaps = false
                setSingleLine(true)
                minWidth = dp(36); minHeight = 0; gravity = Gravity.CENTER
                includeFontPadding = false
                setPadding(0, 0, 0, 0)
                stateListAnimator = null
                setBackgroundResource(R.drawable.icon_borderless)
                setTextColor(COLOR_DIM)
                contentDescription = "更多操作"
                layoutParams = LinearLayout.LayoutParams(dp(36), dp(36))
                setOnClickListener { onClick() }
            }
            val showSelect = multi && !isCurrent
            val buttonGrid = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                // 有「设为当前」时按钮区与文字区等分撑满；只有 ⋯ 时文字区占满剩余
                layoutParams = if (showSelect) LinearLayout.LayoutParams(
                    0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f,
                ).apply { marginStart = dp(10) } else LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                ).apply { marginStart = dp(6) }
            }
            if (showSelect) buttonGrid.addView(
                rowButton("设为当前") { selectDesktop(d) })
            buttonGrid.addView(menuButton { showDesktopMenu(d) }.apply {
                if (showSelect)
                    (layoutParams as LinearLayout.LayoutParams).marginStart = dp(6)
            })
            row.addView(texts); row.addView(buttonGrid)
            desktopList.addView(row)
        }
    }

    /** 设备行 ⋯ 菜单：解除配对只在这里出现，点后还有确认（写明恢复方式）。 */
    private fun showDesktopMenu(d: PairedDesktop) {
        AlertDialog.Builder(this)
            .setTitle(d.desktopName)
            .setItems(arrayOf("解除配对")) { _, _ -> confirmDeleteDesktop(d) }
            .setNegativeButton("取消", null)
            .show().also { DialogButtons.fill(it) }
    }

    private fun stateLabel(d: PairedDesktop, isCurrent: Boolean): String =
        StatusCardText.rowLabel(stateByToken[d.token] ?: SyncState.UNKNOWN, isCurrent)

    private fun stateColor(d: PairedDesktop): Int = when (stateByToken[d.token]) {
        SyncState.ONLINE -> COLOR_GREEN
        SyncState.OFFLINE, SyncState.TOKEN_INVALID -> COLOR_RED
        else -> COLOR_DIM
    }

    /** 点选配对记录：设为当前电脑 + 立即检测，发送/同步随即只作用于它。 */
    private fun selectDesktop(d: PairedDesktop) {
        val entry = PairedDesktops.selectCurrent(app.settings.pairings, d.token)
            ?: return toast("这条配对记录已不存在。下一步：到「连接」页点「扫码连接电脑」重新扫码。")
        app.settings.currentDesktopToken = entry.token
        refreshStatusCard(); rebuildDesktopList(); refreshTargetLabels()
        toast("当前电脑已切换为「${entry.desktopName}」，发送与同步只作用于它")
        presenceCheck(manual = false)
    }

    /**
     * 自动扫描（打开 App / 前台每 15 秒 / 手动点「立即检测」）：
     * ping 全部已配对电脑探活，ping 通再带 token 校验同步通道（自愈补齐）；
     * 状态变化自动更新状态卡与列表，上线时推设置+发暂存，离线/配对失效人话提示。
     * 不用手动刷新。
     */
    private fun presenceCheck(manual: Boolean) {
        val desktops = app.settings.pairings
        if (desktops.isEmpty()) {
            if (manual) toast("还没有配对电脑。下一步：到「连接」页点「扫码连接电脑」扫电脑二维码。")
            return
        }
        if (presenceInFlight) return
        if (!manual && !PresenceCheck.shouldRecheck(lastPresenceCheckAt, System.currentTimeMillis()))
            return
        presenceInFlight = true
        if (manual) { pingButton.isEnabled = false; pingButton.alpha = 0.35f }
        io.execute {
            val results = desktops.map { d ->
                val client = DesktopClient.forDesktop(d)
                val pingOk = runCatching { client.ping().ok }.getOrDefault(false)
                val verifyStatus = if (pingOk)
                    runCatching { client.verifyToken().status }.getOrNull() else null
                d to PresenceCheck.judge(pingOk, verifyStatus)
            }
            runOnUiThread {
                presenceInFlight = false
                lastPresenceCheckAt = System.currentTimeMillis()
                if (manual) { pingButton.isEnabled = true; pingButton.alpha = 1f }
                var syncHealed = false
                val liveResults = results.filter {
                    app.settings.findByToken(it.first.token) != null
                }
                liveResults.forEach { (d, state) ->
                    val before = stateByToken[d.token]
                    stateByToken[d.token] = state
                    when (PresenceCheck.transition(before, state)) {
                        PresenceCheck.Transition.CAME_ONLINE -> {
                            toast("「${d.desktopName}」同步已自动连上")
                            syncHealed = true
                        }
                        PresenceCheck.Transition.WENT_OFFLINE ->
                            toast("「${d.desktopName}」已离线，发送的内容会先暂存，上线后自动发送")
                        PresenceCheck.Transition.TOKEN_BROKEN ->
                            toast(ErrorHints.unreachable(d.desktopName, ErrorHints.Kind.TOKEN_INVALID))
                        PresenceCheck.Transition.NONE -> {
                            // 首次检测就在线：同样补齐同步（推设置+发暂存），但不刷屏提示
                            if (before == null && state == SyncState.ONLINE) syncHealed = true
                        }
                    }
                }
                refreshStatusCard(); rebuildDesktopList(); refreshTargetLabels()
                if (manual) {
                    val online = liveResults.count { it.second == SyncState.ONLINE }
                    toast("检测完成：同步已连接 $online/${liveResults.size} 台电脑")
                }
                if (syncHealed) {
                    // 同步通道自动补齐：把最新设置推给当前电脑 + 重发暂存
                    saveAndPushSettings(app.settings.syncSettings)
                    flushOutbox(manual = false)
                }
            }
        }
    }

    /**
     * mDNS 发现设备：若是已配对电脑换了 IP，带 token 到新地址校验，
     * 通过才更新记录并提示；校验不过不乱改（可能是同名其他设备）。
     */
    private fun onDiscovered(found: DiscoveredDevice) {
        val candidate = DiscoveryMatch.hostUpdateCandidate(
            app.settings.pairings, found, LocalAddress.lanIpv4(),
            ownName = app.settings.phoneName) ?: return
        // 同一台电脑多网卡/多地址重复发现：本轮已认回一条地址就不再处理其余
        // 地址条目（只显示/只用一台，不在两个地址间来回跳、重复弹窗）
        if (candidate.token in discoveryHandledTokens) return
        io.execute {
            val ok = runCatching {
                DesktopClient(found.host, found.port, candidate.token).verifyToken().ok
            }.getOrDefault(false)
            if (!ok) return@execute // 这条地址验不过，留给同台另一条地址再试
            runOnUiThread {
                if (!discoveryHandledTokens.add(candidate.token)) return@runOnUiThread
                // 校验期间用户已解除配对：整组已删，不许被迟到的发现回调复活/误报
                if (app.settings.findByToken(candidate.token) == null) return@runOnUiThread
                app.settings.updatePairingHost(candidate.token, found.host, found.port)
                stateByToken[candidate.token] = SyncState.ONLINE
                toast("「${candidate.desktopName}」换了地址，已自动跟上（${found.host}）")
                refreshStatusCard(); rebuildDesktopList()
                flushOutbox(manual = false)
            }
        }
    }

    private fun confirmDeleteDesktop(d: PairedDesktop) {
        AlertDialog.Builder(this)
            .setTitle("解除配对")
            .setMessage("解除与「${d.desktopName}」的配对？只影响这一台，其他已配对电脑不受影响；之后需重新扫码配对。")
            .setPositiveButton("解除配对") { _, _ ->
                io.execute { runCatching { DesktopClient.forDesktop(d).postJson(Protocol.PATH_UNPAIR, "{}") } }
                app.settings.removePairingByToken(d.token)
                val aliveTokens = app.settings.pairings.map { it.token }.toSet()
                stateByToken.keys.retainAll(aliveTokens)
                toast("已解除与「${d.desktopName}」的配对，其他电脑不受影响")
                refreshAll()
            }
            .setNegativeButton("取消", null)
            .show().also { DialogButtons.fill(it) }
    }

    /** 输入同步码展示（手机展示、电脑输入；手机端不展示自己的配对二维码）。 */
    private fun refreshPairingUi() {
        if (app.pairing.isExpired()) app.pairing.refresh() // 过期码自动换新，不展示失效码
        val code = app.pairing.code
        pairingCodeText.text = "${code.substring(0, 3)} ${code.substring(3)}"
        val ip = LocalAddress.lanIpv4()
        val mins = (app.pairing.remainingMs() / 1000 + 59) / 60
        pairingMetaText.text = if (ip == null)
            "未检测到局域网地址：请先连 Wi-Fi，或在「设置」页开启「热点直连」"
        else "手机地址 $ip · 同步码约 $mins 分钟内有效、用过即作废"
    }

    // ---- 保活引导跳转 ----
    private fun openAutostartSettings() {
        for (target in KeepAlive.autostartTargets(Build.MANUFACTURER ?: "")) {
            val intent = Intent().apply {
                component = ComponentName(target.packageName, target.className)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            if (runCatching { startActivity(intent) }.isSuccess) {
                toast("请在系统设置里允许 TwinLink 自启动/后台运行")
                return
            }
        }
        // 厂商入口都打不开：回退应用详情页（权限/电池/自启动多半能从这里进）
        runCatching {
            startActivity(Intent(AndroidSettings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:$packageName")))
            toast("请在应用设置里允许 TwinLink 自启动/后台运行")
        }.onFailure { toast("打不开系统设置，请手动到系统设置里允许 TwinLink 自启动") }
    }

    private fun openBatterySettings() {
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        if (pm.isIgnoringBatteryOptimizations(packageName)) {
            toast("已在电池白名单里，无需再设置")
            return
        }
        val direct = Intent(AndroidSettings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
            Uri.parse("package:$packageName"))
        if (runCatching { startActivity(direct) }.isFailure) {
            runCatching { startActivity(Intent(AndroidSettings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }
                .onFailure { toast("打不开电池设置，请手动到系统设置里把 TwinLink 加入电池白名单") }
        }
    }

    // ---- 发送到电脑（统一发送框 + 离线暂存） ----
    /** 打开 App（前台）时，把电脑发来的剪贴板真正写入系统剪贴板（开关关则丢弃）。 */
    private fun applyPendingClipboard() {
        val pending = app.settings.pendingClipboard ?: return
        app.settings.pendingClipboard = null
        if (!app.settings.syncSettings.clipboardDesktopToPhone) {
            clipboardStatusText.text = "收到电脑剪贴板，但「电脑到手机」同步已关闭，未应用。"
            return
        }
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        cm.setPrimaryClip(ClipData.newPlainText("TwinLink", pending))
        clipboardStatusText.text = "已应用电脑剪贴板（${pending.length} 字），现在可以粘贴。"
        toast("已应用电脑剪贴板，现在可以粘贴")
    }

    /**
     * 粘贴剪贴板（受「手机 → 电脑」细项开关约束）：文字/链接进发送框保留，
     * 图片/文件 Uri 走现有文件快传直接发送，图文混排两者都处理、文字不丢。
     * 注意绝不能对 Uri 项用 coerceToText——它会把 Uri 串当文字返回，图片/文件
     * 永远走不到快传（旧逻辑的 bug）；分类见 [SendBox.planPaste]。
     */
    private fun pasteClipboardIntoBox() {
        if (!app.settings.syncSettings.clipboardPhoneToDesktop)
            return toast("「手机 → 电脑」剪贴板同步已关闭，先打开「同步」页的剪贴板总开关或细项")
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val clip = cm.primaryClip?.takeIf { it.itemCount > 0 }
            ?: return toast("手机剪贴板是空的，先复制文字、链接、图片或文件")
        handlePastePlan(SendBox.planPaste(clipItems(clip)))
    }

    /** ClipData 全部项 → 纯逻辑项（Uri 项不取文字，防 Uri 串混进发送框）。 */
    private fun clipItems(clip: ClipData): List<SendBox.PasteItem> =
        (0 until clip.itemCount).map { i ->
            val item = clip.getItemAt(i)
            val uri = item.uri?.toString()
            val text = if (uri != null) null else
                item.text?.toString()
                    ?: item.htmlText?.let {
                        Html.fromHtml(it, Html.FROM_HTML_MODE_LEGACY).toString().trim()
                    }
            SendBox.PasteItem(text, uri)
        }

    /**
     * 执行粘贴计划：有图片/文件 Uri 就走快传（先落本机缓存，见
     * [copyPastedToCache]），同时把剪贴板文字保留进发送框（已有内容不覆盖、
     * 追加在后）；只有文字则进发送框等点「发送」。
     */
    private fun handlePastePlan(plan: SendBox.PastePlan) {
        if (plan.uris.isEmpty() && plan.text == null)
            return toast("手机剪贴板里没有可发送的内容，先复制文字、链接、图片或文件")
        if (plan.uris.isNotEmpty() && sendingInFlight)
            return toast("正在发送，请稍等")
        plan.text?.let { text ->
            val existing = sendInput.text.toString()
            val merged = when {
                plan.uris.isEmpty() -> text // 纯文字粘贴：整框替换（原行为）
                existing.isBlank() -> text
                existing.contains(text) -> existing // 已在框里，不重复追加
                else -> "$existing\n$text"
            }
            sendInput.setText(merged)
            sendInput.setSelection(merged.length)
        }
        if (plan.uris.isEmpty()) {
            toast("已粘贴到发送框，点「发送」送到电脑")
            return
        }
        val uris = plan.uris.map { Uri.parse(it) }
        sendStatusText.text = "已粘贴 ${uris.size} 个图片/文件，正在发送到电脑…"
        sendStatusText.setTextColor(COLOR_INK)
        io.execute {
            val copied = uris.mapNotNull { copyPastedToCache(it) }
            runOnUiThread {
                when {
                    copied.isNotEmpty() -> sendFileUris(copied)
                    // 落缓存失败（剪贴板授权已失效等）：仍试原 Uri 快传一次，
                    // 失败原因由快传的回执人话说明，不在这里静默吞掉
                    else -> sendFileUris(uris)
                }
            }
        }
    }

    /**
     * 把剪贴板图片/文件先复制到本机缓存再快传：剪贴板 Uri 的读授权是临时的，
     * 电脑离线进暂存队列后原 Uri 可能已失效；落缓存后暂存/重发都读得到。
     * 文件名清洗 + 无扩展名时按 MIME 补扩展名（截图粘贴常只有无名 Uri）。
     * 须在后台线程调用；读不出来返回 null。
     */
    private fun copyPastedToCache(uri: Uri): Uri? {
        runCatching {
            grantUriPermission(packageName, uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val mime = runCatching { contentResolver.getType(uri) }.getOrNull()
        var name = FileNames.sanitize(queryFileName(uri))
        if (!name.contains('.')) {
            val ext = mime?.let {
                MimeTypeMap.getSingleton().getExtensionFromMimeType(it)
            }
            if (!ext.isNullOrBlank()) name = "$name.$ext"
            else if (mime?.startsWith("image/") == true) name = "$name.jpg"
        }
        val dir = File(cacheDir, "pasted").apply { mkdirs() }
        // 清掉一周前的旧粘贴缓存（暂存队列引用的一周内保留）
        val cutoff = System.currentTimeMillis() - 7L * 24 * 3600 * 1000
        dir.listFiles()?.forEach { if (it.lastModified() < cutoff) it.deleteRecursively() }
        // 时间戳放目录名，文件名保持原样（发送到电脑的名字不带时间戳前缀）
        val dest = File(File(dir, "${System.currentTimeMillis()}").apply { mkdirs() }, name)
        return try {
            val input = contentResolver.openInputStream(uri) ?: return null
            input.use { ins ->
                dest.outputStream().use { out ->
                    val buf = ByteArray(64 * 1024)
                    var total = 0L
                    while (true) {
                        val n = ins.read(buf)
                        if (n == -1) break
                        total += n
                        if (total > Protocol.MAX_FILE_BYTES + 1) break // 超大截停，快传预检会报超限
                        out.write(buf, 0, n)
                    }
                }
            }
            Uri.fromFile(dest)
        } catch (e: Exception) {
            dest.delete(); null
        }
    }

    /**
     * 发送框富内容粘贴（长按粘贴/键盘贴图，API 31+）：图片/文件不进输入框
     * 变 Uri 串，而是走与「粘贴剪贴板」相同的快传；纯文字交回系统默认插入。
     */
    private fun wireRichContentPaste() {
        if (Build.VERSION.SDK_INT < 31) return
        sendInput.setOnReceiveContentListener(
            // 注意：setOnReceiveContentListener 的 MIME 不许以 * 开头（"*/*" 会抛
            // IllegalArgumentException 闪退），文件类用各大类通配覆盖。
            arrayOf("image/*", "text/*", "application/*", "audio/*", "video/*"),
            OnReceiveContentListener { _, payload: ContentInfo ->
                val plan = SendBox.planPaste(clipItems(payload.clip))
                if (plan.uris.isEmpty()) {
                    payload // 纯文字：系统默认粘贴进输入框
                } else {
                    handlePastePlan(plan)
                    null // 已消费：图片/文件走快传，不往输入框塞 Uri 串
                }
            },
        )
    }

    /** 发送框发送：自动判断链接/文字 → 发给当前电脑；没收到则暂存。 */
    private fun sendFromBox() {
        if (sendingInFlight) return toast("正在发送，请稍等")
        when (val classified = SendBox.classifyText(sendInput.text.toString())) {
            is SendBox.Classified.Rejected -> {
                sendStatusText.text = classified.userMessage
                toast(classified.userMessage)
            }
            is SendBox.Classified.Ready -> sendText(classified.kind, classified.payload)
        }
    }

    private fun sendText(kind: SendBox.Kind, payload: String) {
        val desktops = CurrentTarget.targets(app.settings.pairings, app.settings.currentDesktopToken)
        if (desktops.isEmpty()) {
            val queued = enqueueOutbox(kind, payload, payload.take(30), mime = null)
            sendStatusText.text = if (queued)
                "尚未配对电脑，${kind.label}已暂存，配对成功后自动发送。下一步：到「连接」页点「扫码连接电脑」完成配对。"
            else SendBox.receipt(kind, 0, 0, queued = false)
            toast(sendStatusText.text.toString())
            if (queued) sendInput.text.clear()
            return
        }
        sendingInFlight = true
        sendButton.setBusy(true, "发送中…")
        sendProgress.visibility = View.VISIBLE
        io.execute {
            val (ok, total) = DesktopBroadcast.postJsonToAll(
                desktops, Protocol.PATH_CLIPBOARD,
                ClipboardPayload(payload, System.currentTimeMillis()).toJson())
            runOnUiThread {
                sendingInFlight = false
                sendButton.setBusy(false)
                sendProgress.visibility = View.GONE
                val queued = ok == 0 &&
                    enqueueOutbox(kind, payload, payload.take(30), mime = null)
                sendStatusText.text = SendBox.receipt(kind, ok, total, queued)
                sendStatusText.setTextColor(if (ok > 0) COLOR_GREEN else COLOR_AMBER)
                toast(sendStatusText.text.toString())
                if (ok > 0 || queued) sendInput.text.clear()
                if (ok > 0) presenceCheck(manual = false)
            }
        }
    }

    /** 发图片：系统相册选择器多选（OpenMultipleDocuments 限定图片）。 */
    private fun pickImages() {
        startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE); type = "image/*"
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or
                Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        }, REQUEST_IMAGES)
    }

    /** 发文件：文件选择器多选（OpenMultipleDocuments 形态）。 */
    private fun pickFiles() {
        startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE); type = "*/*"
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or
                Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        }, REQUEST_FILES)
    }

    /** 从选择器结果取全部 URI（单选 data / 多选 clipData）。 */
    private fun pickedUris(data: Intent?): List<Uri> {
        if (data == null) return emptyList()
        val clip = data.clipData
        if (clip != null && clip.itemCount > 0)
            return (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri }
        return listOfNotNull(data.data)
    }

    /**
     * 批量发送选中的图片/文件到当前电脑：逐个发送带进度（n/总数+文件名）。
     * 已知 0 字节的直接拦下提示重选（不发、不暂存）；发不出去且重试可能成功的
     * 逐个暂存，电脑上线后自动重发；空文件/超大等不可重试的明说原因。
     */
    private fun sendFileUris(uris: List<Uri>) {
        if (uris.isEmpty()) return toast("没有选中内容。下一步：重新点「发图片」或「发文件」选择。")
        if (sendingInFlight) return toast("正在发送，请稍等")
        uris.forEach { uri ->
            runCatching {
                contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        }
        val allItems = uris.map { uri ->
            val name = queryFileName(uri)
            Triple(uri, name, mimeOf(uri, name))
        }
        // 选择器已报大小且为 0 的：当场拦下，不进发送/暂存（大小未知靠发送前预检兜底）
        val (emptyItems, items) = allItems.partition { (uri, _, _) ->
            queryFileSize(uri) == 0L
        }
        if (emptyItems.isNotEmpty()) {
            val msg = emptyItems.joinToString("\n") { (_, name, _) ->
                FileIntegrity.userMessage(FileIntegrity.Verdict.EMPTY, name)
            }
            sendStatusText.text = msg
            sendStatusText.setTextColor(COLOR_AMBER)
            toast(msg)
            if (items.isEmpty()) return
        }
        val desktops = CurrentTarget.targets(app.settings.pairings, app.settings.currentDesktopToken)
        val current = desktops.firstOrNull()
        if (current == null) {
            var queued = 0
            items.forEach { (uri, name, mime) ->
                if (enqueueOutbox(SendBox.kindForMime(mime), uri.toString(), name, mime)) queued++
            }
            sendStatusText.text =
                "尚未配对电脑，已暂存 $queued/${items.size} 个，配对成功后自动发送。下一步：到「连接」页点「扫码连接电脑」完成配对。"
            sendStatusText.setTextColor(COLOR_AMBER)
            toast(sendStatusText.text.toString())
            return
        }
        sendingInFlight = true
        sendButton.setBusy(true, "发送中…")
        sendProgress.visibility = View.VISIBLE
        io.execute {
            var ok = 0
            val failures = mutableListOf<Pair<Triple<Uri, String, String?>, FileSendOutcome>>()
            items.forEachIndexed { index, item ->
                val (uri, name, mime) = item
                runOnUiThread {
                    sendStatusText.text =
                        ErrorHints.batchProgress(index + 1, items.size, name) +
                            " →「${current.desktopName}」"
                }
                when (val outcome = sendFileToDesktops(uri, name, mime, desktops)) {
                    FileSendOutcome.Ok -> ok++
                    else -> failures += item to outcome
                }
            }
            runOnUiThread {
                sendingInFlight = false
                sendButton.setBusy(false)
                sendProgress.visibility = View.GONE
                // 只暂存「重试可能成功」的（电脑离线/校验对不上）；空文件/超大重试也没用，
                // 不进暂存队列，直接把原因和下一步告诉用户重新选/重新发
                var queued = 0
                failures.filter { it.second.retryable }.forEach { (item, _) ->
                    val (uri, name, mime) = item
                    if (enqueueOutbox(SendBox.kindForMime(mime), uri.toString(), name, mime))
                        queued++
                }
                val receipt = ErrorHints.batchReceipt(
                    ok, items.size, current.desktopName, queued > 0)
                val firstFailure = failures.firstOrNull()?.second?.message
                sendStatusText.text = if (firstFailure != null && ok < items.size)
                    "$receipt\n$firstFailure" else receipt
                sendStatusText.setTextColor(
                    if (ok == items.size) COLOR_GREEN else COLOR_AMBER)
                toast(sendStatusText.text.toString())
                if (ok > 0) presenceCheck(manual = false)
            }
        }
    }

    /** 单个文件发送结果：失败带人话原因，[retryable] 决定要不要进暂存自动重发。 */
    private sealed class FileSendOutcome(val message: String?, val retryable: Boolean) {
        object Ok : FileSendOutcome(null, false)
        class Failed(message: String, retryable: Boolean) :
            FileSendOutcome(message, retryable)
    }

    /**
     * 文件发给目标桌面（当前电脑）。发送前先把内容落到缓存临时文件并数清字节、
     * 算校验和：0 字节/超大/读不出来根本不发（不在电脑上落 0 字节空文件）；
     * 发完核对电脑回执的字节数，对不上算没送达并提示重试。须在后台线程调用。
     */
    private fun sendFileToDesktops(
        uri: Uri, name: String, mime: String?, desktops: List<PairedDesktop>,
    ): FileSendOutcome {
        val spooled = spoolToCache(uri, name)
            ?: return FileSendOutcome.Failed(
                "「$name」读不出来，没有发送。下一步：确认文件还在、能正常打开后重新选择发送。",
                retryable = false)
        val (temp, size, sha256) = spooled
        try {
            if (size <= 0L) return FileSendOutcome.Failed(
                FileIntegrity.userMessage(FileIntegrity.Verdict.EMPTY, name),
                retryable = false)
            if (size > Protocol.MAX_FILE_BYTES) return FileSendOutcome.Failed(
                FileIntegrity.userMessage(FileIntegrity.Verdict.TOO_LARGE, name),
                retryable = false)
            var lastFailure: FileSendOutcome.Failed? = null
            for (d in desktops) {
                val result = runCatching {
                    DesktopClient.forDesktop(d).sendFile(name, mime, size, sha256) { out ->
                        temp.inputStream().use { it.copyTo(out) }
                    }
                }
                val resp = result.getOrNull()
                when {
                    resp == null -> lastFailure = FileSendOutcome.Failed(
                        ErrorHints.unreachable(d.desktopName,
                            ErrorHints.classify(result.exceptionOrNull())),
                        retryable = true)
                    !resp.ok -> lastFailure = FileSendOutcome.Failed(
                        // 电脑端完整性拒绝（空/不完整）带的是人话原因，直接透传给用户看
                        parseServerMessage(resp.body)
                            ?: ErrorHints.httpError(d.desktopName, resp.status,
                                Protocol.parseErrorCode(resp.body)),
                        retryable = Protocol.parseErrorCode(resp.body) !=
                            Protocol.Err.EMPTY_FILE)
                    else -> {
                        val verdict = FileIntegrity.checkReceipt(size, resp.body)
                        if (verdict == FileIntegrity.Verdict.OK)
                            return FileSendOutcome.Ok
                        lastFailure = FileSendOutcome.Failed(
                            FileIntegrity.userMessage(verdict, name) +
                                "（电脑回执字节数对不上）",
                            retryable = true)
                    }
                }
            }
            return lastFailure ?: FileSendOutcome.Failed(
                "「$name」没发出去。下一步：确认同一 Wi-Fi、电脑端 TwinLink 正在运行后重试。",
                retryable = true)
        } finally {
            temp.delete()
        }
    }

    /**
     * 把选中内容复制到缓存临时文件，边复制边数字节、算 SHA-256（上限 200MB+1 截停）。
     * 读不出来返回 null。临时文件用完即删（调用方 finally）。
     */
    private fun spoolToCache(uri: Uri, name: String): Triple<File, Long, String>? {
        val temp = try {
            File.createTempFile("twinlink-send-", ".tmp", cacheDir)
        } catch (e: Exception) { return null }
        return try {
            val digest = MessageDigest.getInstance("SHA-256")
            var total = 0L
            val input = contentResolver.openInputStream(uri)
                ?: run { temp.delete(); return null }
            input.use { ins ->
                temp.outputStream().use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = ins.read(buf)
                        if (n == -1) break
                        total += n
                        if (total > Protocol.MAX_FILE_BYTES + 1) break // 超大：截停报超限
                        digest.update(buf, 0, n)
                        out.write(buf, 0, n)
                    }
                }
            }
            val sha = digest.digest().joinToString("") { "%02x".format(it) }
            Triple(temp, total, sha)
        } catch (e: Exception) {
            temp.delete(); null
        }
    }

    /** 电脑端错误响应里的人话 message（完整性拒绝时透传），没有返回 null。 */
    private fun parseServerMessage(body: String): String? = try {
        org.json.JSONObject(body).optJSONObject("error")
            ?.optString("message")?.ifBlank { null }
    } catch (e: Exception) { null }

    /** 入暂存队列并刷新界面；满了返回 false 并 toast 原因。 */
    private fun enqueueOutbox(kind: SendBox.Kind, payload: String, displayName: String, mime: String?): Boolean {
        val items = app.settings.outbox
        val id = maxOf(System.currentTimeMillis(), (items.maxOfOrNull { it.id } ?: 0L) + 1)
        val item = Outbox.Item(id, kind, payload, displayName, mime, System.currentTimeMillis())
        return when (val result = Outbox.enqueue(items, item)) {
            is Outbox.EnqueueResult.Ok -> {
                app.settings.persistOutbox(result.items)
                refreshOutboxUi()
                true
            }
            is Outbox.EnqueueResult.Full -> {
                toast(result.userMessage)
                false
            }
        }
    }

    private fun refreshOutboxUi() {
        val items = app.settings.outbox
        outboxRow.visibility = if (items.isEmpty()) View.GONE else View.VISIBLE
        if (items.isNotEmpty()) {
            val names = items.take(3).joinToString("、") { "「${it.displayName}」" }
            outboxText.text = "已暂存 ${items.size} 条待发送：$names" +
                if (items.size > 3) " 等" else "" + "。电脑上线后自动发送。"
        }
    }

    /**
     * 把暂存逐条重发：任一台电脑收到即出队；仍发不出去的留队。
     * manual=true（点「立即重发暂存」）时无论结果都回报；自动触发只在有发送成功时提示。
     */
    private fun flushOutbox(manual: Boolean) {
        if (flushingOutbox) {
            if (manual) toast("正在重发暂存，请稍等")
            return
        }
        val items = app.settings.outbox
        if (items.isEmpty()) {
            if (manual) toast("没有暂存内容")
            return
        }
        val desktops = CurrentTarget.targets(app.settings.pairings, app.settings.currentDesktopToken)
        if (desktops.isEmpty()) {
            if (manual) toast("尚未配对电脑，暂存会在配对成功后自动发送")
            return
        }
        flushingOutbox = true
        if (manual) {
            sendProgress.visibility = View.VISIBLE
            sendStatusText.text = "正在重发暂存（${items.size} 条）…"
        }
        io.execute {
            var remaining = items
            var sent = 0
            var droppedNote: String? = null
            for (item in items) {
                when (item.kind) {
                    SendBox.Kind.TEXT, SendBox.Kind.LINK -> {
                        val ok = DesktopBroadcast.postJsonToAll(
                            desktops, Protocol.PATH_CLIPBOARD,
                            ClipboardPayload(item.payload,
                                System.currentTimeMillis()).toJson()).first
                        if (ok > 0) {
                            remaining = Outbox.remove(remaining, item.id); sent++
                        }
                    }
                    SendBox.Kind.IMAGE, SendBox.Kind.FILE -> {
                        val outcome = runCatching {
                            sendFileToDesktops(Uri.parse(item.payload),
                                item.displayName, item.mime, desktops)
                        }.getOrNull()
                        when {
                            outcome == FileSendOutcome.Ok -> {
                                remaining = Outbox.remove(remaining, item.id); sent++
                            }
                            // 空文件/超大/源文件没了：重试永远不会成功，出队并明说
                            outcome != null && !outcome.retryable -> {
                                remaining = Outbox.remove(remaining, item.id)
                                droppedNote = outcome.message
                            }
                            else -> Unit // 电脑离线等：留队下次自动重发
                        }
                    }
                }
            }
            val finalDroppedNote = droppedNote
            val finalRemaining = remaining
            runOnUiThread {
                flushingOutbox = false
                app.settings.persistOutbox(finalRemaining)
                refreshOutboxUi()
                if (manual) sendProgress.visibility = View.GONE
                when {
                    finalDroppedNote != null && sent == 0 -> {
                        sendStatusText.text = finalDroppedNote
                        sendStatusText.setTextColor(COLOR_AMBER)
                        toast(sendStatusText.text.toString())
                    }
                    sent > 0 && finalRemaining.isEmpty() -> {
                        sendStatusText.text = "暂存已全部发送，电脑已收到（$sent 条）"
                        sendStatusText.setTextColor(COLOR_GREEN)
                        toast(sendStatusText.text.toString())
                    }
                    sent > 0 -> {
                        sendStatusText.text =
                            "暂存已发送 $sent 条，仍有 ${finalRemaining.size} 条没发出去（电脑可能又离线了）"
                        toast(sendStatusText.text.toString())
                    }
                    manual -> {
                        sendStatusText.text =
                            "暂存仍没发出去：电脑不在线。下一步：确认同一 Wi-Fi（或已连手机热点）、电脑端 TwinLink 正在运行后重试。"
                        sendStatusText.setTextColor(COLOR_AMBER)
                        toast(sendStatusText.text.toString())
                    }
                }
            }
        }
    }

    private fun confirmClearOutbox() {
        val count = app.settings.outbox.size
        if (count == 0) return toast("没有暂存内容")
        AlertDialog.Builder(this)
            .setTitle("清空暂存")
            .setMessage("清空 $count 条暂存内容？清空后不会再自动发送到电脑。")
            .setPositiveButton("清空") { _, _ ->
                app.settings.persistOutbox(emptyList())
                refreshOutboxUi()
                toast("已清空 $count 条暂存")
            }
            .setNegativeButton("取消", null)
            .show().also { DialogButtons.fill(it) }
    }

    private fun disconnectAll() {
        val desktops = app.settings.pairings
        if (desktops.isEmpty()) return toast("尚未配对电脑")
        AlertDialog.Builder(this)
            .setTitle("全部断开配对")
            .setMessage("断开与全部 ${desktops.size} 台电脑的配对？之后需重新扫码配对。")
            .setPositiveButton("断开全部") { _, _ ->
                io.execute {
                    desktops.forEach { d ->
                        runCatching { DesktopClient.forDesktop(d).postJson(Protocol.PATH_UNPAIR, "{}") }
                    }
                }
                app.settings.clearAllPairings()
                stateByToken.clear()
                app.pairing.refresh()
                refreshAll()
                toast("已断开全部配对，需要时重新扫码连接")
            }
            .setNegativeButton("取消", null)
            .show().also { DialogButtons.fill(it) }
    }

    @Deprecated("单文件/单图选择用旧 API 即可，避免多引依赖")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (resultCode != RESULT_OK) return
        when (requestCode) {
            REQUEST_SCAN -> data?.getStringExtra(ScanActivity.EXTRA_QR_TEXT)?.let { handleScannedQr(it) }
            REQUEST_IMAGES, REQUEST_FILES -> sendFileUris(pickedUris(data))
            REQUEST_ALBUM_QR -> data?.data?.let { uri ->
                statusSubText.text = "正在识别图片中的二维码…"
                albumQrButton.setBusy(true, "识别中…")
                io.execute {
                    val text = runCatching { QrImagePicker.decodeUri(this, uri) }.getOrNull()
                    runOnUiThread {
                        albumQrButton.setBusy(false)
                        if (text == null) {
                            toast("这张图片里没识别到二维码，换一张电脑配对二维码图片或直接扫码")
                            refreshAll()
                        } else handleScannedQr(text)
                    }
                }
            }
        }
    }

    /** 选择器报告的文件大小（字节）；未知返回 null（发送前预检兜底数清）。 */
    private fun queryFileSize(uri: Uri): Long? = try {
        contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { c ->
            if (c.moveToFirst() && !c.isNull(0)) c.getLong(0) else null
        }
    } catch (e: Exception) { null }

    private fun queryFileName(uri: Uri): String {
        // file://（粘贴落缓存）等无 provider 的 Uri 查询会抛，兜底用路径末段
        runCatching {
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
                ?.use { c ->
                    if (c.moveToFirst()) c.getString(0)?.let { return it }
                }
        }
        return uri.lastPathSegment?.substringAfterLast('/') ?: "未命名文件"
    }

    /** MIME：provider 报的优先；file:// 等报不出的按扩展名推（图片不误判成文件）。 */
    private fun mimeOf(uri: Uri, name: String): String? =
        runCatching { contentResolver.getType(uri) }.getOrNull()
            ?: name.substringAfterLast('.', "").lowercase()
                .takeIf { it.isNotEmpty() }
                ?.let { MimeTypeMap.getSingleton().getMimeTypeFromExtension(it) }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()
    private fun toast(msg: String) = Toast.makeText(this, msg, Toast.LENGTH_LONG).show()

    companion object {
        private const val REQUEST_IMAGES = 42
        private const val REQUEST_FILES = 46
        private const val MAX_BATCH_PICK = 20
        private const val REQUEST_SCAN = 43
        private const val REQUEST_ALBUM_QR = 44
        private const val REQUEST_HOTSPOT_PERMISSION = 45
        private const val KEY_TAB = "home_tab"
        private val COLOR_GREEN = Color.parseColor("#1E9E52")
        private val COLOR_AMBER = Color.parseColor("#B97A0F")
        private val COLOR_RED = Color.parseColor("#E0423D")
        private val COLOR_DIM = Color.parseColor("#73787F")
        private val COLOR_INK = Color.parseColor("#212429")
        private val COLOR_NAV_IDLE = Color.parseColor("#73787F")
        private val COLOR_GREEN_DOT = Color.parseColor("#29B861")
        private val COLOR_DIM_DOT = Color.parseColor("#2E000000")
    }
}
