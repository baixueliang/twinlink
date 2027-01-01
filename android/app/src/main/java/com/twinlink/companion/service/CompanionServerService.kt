package com.twinlink.companion.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.MediaStore
import android.widget.Toast
import com.twinlink.companion.R
import com.twinlink.companion.TwinLinkApp
import com.twinlink.companion.net.DesktopBroadcast
import com.twinlink.companion.net.TinyHttpServer
import com.twinlink.companion.protocol.ClipboardPayload
import com.twinlink.companion.protocol.ConnectGate
import com.twinlink.companion.protocol.ConnectRequest
import com.twinlink.companion.protocol.FileIntegrity
import com.twinlink.companion.protocol.FileNames
import com.twinlink.companion.protocol.Lan
import com.twinlink.companion.protocol.PairRequest
import com.twinlink.companion.protocol.PairResponse
import com.twinlink.companion.protocol.PairedDesktop
import com.twinlink.companion.protocol.PairedDesktops
import com.twinlink.companion.protocol.PairingSession
import com.twinlink.companion.protocol.Protocol
import com.twinlink.companion.protocol.Ring
import com.twinlink.companion.protocol.SyncSettings
import com.twinlink.companion.protocol.pingJson
import com.twinlink.companion.qr.QrDecode
import com.twinlink.companion.ui.MainActivity
import org.json.JSONObject
import java.io.File
import java.net.URLDecoder
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors

/**
 * 手机端服务：前台服务承载局域网 HTTP 服务（端口见 Protocol.PHONE_PORT）+ mDNS 广播，
 * 处理配对/连接请求确认、同步设置、接收电脑剪贴板与文件。
 * 仅接受私网地址；除 ping/pair/connect-request 外均需已配对桌面的 token 鉴权。
 */
class CompanionServerService : Service() {
    private var server: TinyHttpServer? = null
    private var nsdManager: NsdManager? = null
    private var nsdListener: NsdManager.RegistrationListener? = null
    private val app get() = application as TwinLinkApp
    private val io = Executors.newCachedThreadPool { r -> Thread(r, "twinlink-svc").apply { isDaemon = true } }
    private val mainHandler = Handler(Looper.getMainLooper())

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForeground(NOTIF_ID, buildNotification())
        if (server == null) {
            server = TinyHttpServer(Protocol.PHONE_PORT) { req -> route(req) }.also { it.start() }
        }
        registerMdns()
        return START_STICKY
    }

    override fun onDestroy() {
        RingController.stop(this, "service-destroy")
        server?.stop()
        nsdListener?.let { l -> runCatching { nsdManager?.unregisterService(l) } }
        nsdListener = null
        super.onDestroy()
    }

    // ---- mDNS 广播：_twinlink._tcp，TXT 带 name 与 port，电脑端据此自动发现 ----
    private fun registerMdns() {
        if (nsdListener != null) return
        val nsd = getSystemService(NsdManager::class.java) ?: return
        nsdManager = nsd
        val info = NsdServiceInfo().apply {
            serviceName = app.settings.phoneName.take(48).ifBlank { "TwinLink" }
            serviceType = Protocol.MDNS_SERVICE_TYPE
            port = Protocol.PHONE_PORT
            setAttribute("name", app.settings.phoneName)
            setAttribute("port", Protocol.PHONE_PORT.toString())
            setAttribute("app", Protocol.APP_ID)
            setAttribute("v", Protocol.VERSION.toString())
        }
        val listener = object : NsdManager.RegistrationListener {
            override fun onServiceRegistered(info: NsdServiceInfo) {
                app.mdnsBroadcasting = true
                logEvent("已广播自动发现（${info.serviceName}），电脑端可直接找到这台手机")
            }
            override fun onRegistrationFailed(info: NsdServiceInfo, errorCode: Int) {
                app.mdnsBroadcasting = false
                logEvent("自动发现广播失败（$errorCode），仍可用 App 扫码/同步码连接")
                nsdListener = null
            }
            override fun onServiceUnregistered(info: NsdServiceInfo) {}
            override fun onUnregistrationFailed(info: NsdServiceInfo, errorCode: Int) {}
        }
        nsdListener = listener
        runCatching { nsd.registerService(info, NsdManager.PROTOCOL_DNS_SD, listener) }
            .onFailure { nsdListener = null }
    }

    private fun route(req: TinyHttpServer.Request): TinyHttpServer.Response {
        if (!Lan.isPrivateOrLoopback(req.remoteHost))
            return err(403, Protocol.Err.FORBIDDEN_NON_LAN, "仅允许局域网连接")
        return when {
            req.method == "POST" && req.path == Protocol.PATH_PAIR -> handlePair(req)
            req.method == "POST" && req.path == Protocol.PATH_CONNECT_REQUEST -> handleConnectRequest(req)
            req.method == "GET" && req.path == Protocol.PATH_PING ->
                ok(pingJson(app.settings.phoneName, "phone", System.currentTimeMillis()))
            req.method == "GET" && req.path == Protocol.PATH_SETTINGS ->
                authed(req) { ok(app.settings.syncSettings.toJson()) }
            req.method == "POST" && req.path == Protocol.PATH_SETTINGS ->
                authed(req) { from -> handleSettingsUpdate(req, from) }
            req.method == "POST" && req.path == Protocol.PATH_CLIPBOARD ->
                authed(req) { handleClipboard(req) }
            req.method == "POST" && req.path == Protocol.PATH_FILES ->
                authed(req) { handleFile(req) }
            req.method == "POST" && req.path == Protocol.PATH_RING ->
                authed(req) { from -> handleRing(req, from) }
            req.method == "POST" && req.path == Protocol.PATH_UNPAIR -> authed(req) { from ->
                app.settings.removePairingByToken(from.token)
                logEvent("电脑「${from.desktopName}」已断开配对")
                toast("电脑「${from.desktopName}」已断开配对")
                ok("{}")
            }
            else -> err(404, Protocol.Err.NOT_FOUND, "未知接口 ${req.method} ${req.path}")
        }
    }

    /** token 须匹配任一已配对桌面；block 收到发请求的桌面记录。 */
    private fun authed(
        req: TinyHttpServer.Request,
        block: (PairedDesktop) -> TinyHttpServer.Response,
    ): TinyHttpServer.Response {
        val from = app.settings.findByToken(req.bearerToken())
            ?: return err(401, Protocol.Err.UNAUTHORIZED, "尚未配对或 token 无效")
        return block(from)
    }

    private fun handlePair(req: TinyHttpServer.Request): TinyHttpServer.Response {
        if (req.body.size > Protocol.MAX_JSON_BYTES) return err(413, Protocol.Err.TOO_LARGE, "请求体过大")
        val pair = try { PairRequest.fromJson(req.body.toString(Charsets.UTF_8)) }
            catch (e: Exception) { return err(400, Protocol.Err.BAD_REQUEST, "配对请求格式错误") }
        if (!Lan.isPrivateOrLoopback(pair.desktopHost))
            return err(403, Protocol.Err.FORBIDDEN_NON_LAN, "电脑地址必须是局域网地址")
        return when (app.pairing.verify(pair.code)) {
            PairingSession.Result.Ok -> finishPairing(pair.desktopName, pair.desktopHost, pair.desktopPort)
            PairingSession.Result.Invalid -> err(403, Protocol.Err.PAIRING_INVALID, "配对码不正确")
            PairingSession.Result.Expired -> err(410, Protocol.Err.PAIRING_EXPIRED, "配对码已过期，请在手机上刷新")
            PairingSession.Result.TooManyAttempts ->
                err(429, Protocol.Err.TOO_MANY_ATTEMPTS, "尝试次数过多，请在手机上刷新配对码")
        }
    }

    /** 配对成功统一收尾：生成 token、入列表（满 4 台回 409）、Toast+日志反馈。 */
    private fun finishPairing(name: String, host: String, port: Int): TinyHttpServer.Response {
        val token = PairingSession.newToken()
        val result = app.settings.addPairing(PairedDesktop(token, name, host, port))
        if (result == PairedDesktops.AddResult.FULL) {
            logEvent("电脑「$name」想配对，但已配对桌面已满 ${PairedDesktops.MAX} 台")
            return err(409, Protocol.Err.PAIRING_FULL,
                "已配对桌面已满 ${PairedDesktops.MAX} 台，请先在手机上删除一台")
        }
        logEvent("已与电脑「$name」配对（共 ${app.settings.pairings.size} 台）")
        toast("已与电脑「$name」配对")
        notifyUser("配对成功", "已与电脑「$name」配对，通知与剪贴板将同步到它")
        mainHandler.post { app.onSyncSettingsChanged?.invoke() } // 借同一回调刷新界面列表
        return ok(PairResponse(token, app.settings.phoneName, Protocol.PHONE_PORT, app.settings.deviceId).toJson())
    }

    /**
     * 自动发现连接请求（免 token、仅局域网）：弹窗+通知请用户确认，
     * 本 HTTP 线程阻塞等决定：允许 200 发 token、拒绝 403、60 秒超时 408、已有待确认 409。
     */
    private fun handleConnectRequest(req: TinyHttpServer.Request): TinyHttpServer.Response {
        if (req.body.size > Protocol.MAX_JSON_BYTES) return err(413, Protocol.Err.TOO_LARGE, "请求体过大")
        val request = try { ConnectRequest.fromJson(req.body.toString(Charsets.UTF_8)) }
            catch (e: Exception) { return err(400, Protocol.Err.BAD_REQUEST, "连接请求格式错误") }
        val pending = app.connectGate.tryBegin(request)
            ?: return err(409, Protocol.Err.CONNECT_PENDING, "已有待确认的连接请求，请先在手机上处理")
        logEvent("电脑「${request.desktopName}」请求连接，等待你确认")
        notifyConnectRequest(pending)
        mainHandler.post { app.onConnectRequest?.invoke() }
        val deadline = System.currentTimeMillis() + ConnectGate.TIMEOUT_MS + 2_000
        while (System.currentTimeMillis() < deadline) {
            when (app.connectGate.poll(pending.id)) {
                ConnectGate.Decision.ALLOWED -> {
                    cancelConnectNotification()
                    return finishPairing(request.desktopName, request.desktopHost, request.desktopPort)
                }
                ConnectGate.Decision.REJECTED -> {
                    cancelConnectNotification()
                    logEvent("已拒绝电脑「${request.desktopName}」的连接请求")
                    return err(403, Protocol.Err.REJECTED, "用户拒绝了连接请求")
                }
                ConnectGate.Decision.TIMED_OUT -> {
                    cancelConnectNotification()
                    logEvent("电脑「${request.desktopName}」的连接请求超时未确认")
                    return err(408, Protocol.Err.CONNECT_TIMEOUT, "60 秒内无人确认，连接请求已超时")
                }
                null -> Thread.sleep(200)
            }
        }
        cancelConnectNotification()
        return err(408, Protocol.Err.CONNECT_TIMEOUT, "60 秒内无人确认，连接请求已超时")
    }

    /** 桌面改了设置：部分字段合并、持久化、刷新界面，并推送给其他已配对桌面保持一致。 */
    private fun handleSettingsUpdate(req: TinyHttpServer.Request, from: PairedDesktop): TinyHttpServer.Response {
        if (req.body.size > Protocol.MAX_JSON_BYTES) return err(413, Protocol.Err.TOO_LARGE, "请求体过大")
        val updated = try {
            SyncSettings.applyPartial(app.settings.syncSettings, req.body.toString(Charsets.UTF_8))
        } catch (e: Exception) {
            return err(400, Protocol.Err.BAD_REQUEST, "设置格式错误：${e.message}")
        }
        app.settings.syncSettings = updated
        logEvent("电脑「${from.desktopName}」更新了同步设置")
        toast("同步设置已按电脑「${from.desktopName}」更新")
        mainHandler.post { app.onSyncSettingsChanged?.invoke() }
        val others = app.settings.pairings.filterNot { it.token == from.token }
        if (others.isNotEmpty()) io.execute {
            DesktopBroadcast.postJsonToAll(others, Protocol.PATH_SETTINGS, updated.toJson())
        }
        return ok(updated.toJson())
    }

    /** 找手机响铃：闹钟通道真播放（静音/震动模式也出声），见 RingController。 */
    private fun handleRing(req: TinyHttpServer.Request, from: PairedDesktop): TinyHttpServer.Response {
        if (req.body.size > Protocol.MAX_JSON_BYTES) return err(413, Protocol.Err.TOO_LARGE, "请求体过大")
        val ring = try { Ring.parseRequest(req.body.toString(Charsets.UTF_8)) }
            catch (e: Exception) { return err(400, Protocol.Err.BAD_REQUEST, "响铃请求格式错误") }
        if (ring.action == Ring.ACTION_STOP) {
            RingController.stop(this, "desktop-${from.desktopName}")
            logEvent("电脑「${from.desktopName}」停止了找手机响铃")
            return ok(Ring.responseJson(ringing = false, seconds = 0))
        }
        val started = RingController.start(this, from.desktopName, ring.seconds)
        if (!started)
            return err(500, Protocol.Err.INTERNAL, "手机响铃启动失败，请在手机上打开 TwinLink 后重试")
        logEvent("电脑「${from.desktopName}」让手机响铃找手机（${ring.seconds} 秒）")
        toast("TwinLink 正在响铃找手机，点通知「停止响铃」可结束")
        return ok(Ring.responseJson(ringing = true, seconds = ring.seconds))
    }

    private fun handleClipboard(req: TinyHttpServer.Request): TinyHttpServer.Response {
        if (!app.settings.syncSettings.clipboardDesktopToPhone)
            // 与电脑端一致：开关关时接收方忽略并回 200 ignored，不报错（发送方本就不该发）
            return ok(JSONObject().put("stored", false).put("ignored", true).toString())
        if (req.body.size > Protocol.MAX_JSON_BYTES) return err(413, Protocol.Err.TOO_LARGE, "剪贴板内容过大")
        val payload = try { ClipboardPayload.fromJson(req.body.toString(Charsets.UTF_8)) }
            catch (e: Exception) { return err(400, Protocol.Err.BAD_REQUEST, "剪贴板格式错误") }
        // Android 10+ 后台应用不能写剪贴板：先暂存并提醒，用户打开 TwinLink 即自动应用
        app.settings.pendingClipboard = payload.text
        logEvent("收到电脑剪贴板（${payload.text.length} 字），打开 TwinLink 即可粘贴")
        toast("收到电脑剪贴板，打开 TwinLink 即可粘贴")
        notifyUser("收到电脑剪贴板", "点开 TwinLink 即可应用到手机剪贴板")
        return ok(JSONObject().put("stored", true).toString())
    }

    private fun handleFile(req: TinyHttpServer.Request): TinyHttpServer.Response {
        val rawName = req.header(Protocol.HEADER_FILENAME)
            ?.let { runCatching { URLDecoder.decode(it, "UTF-8") }.getOrNull() } ?: "未命名文件"
        val name = FileNames.sanitize(rawName)
        val mime = req.header("content-type")
        val isImage = QrDecode.isImageFile(name, mime)
        // 完整性校验（落盘前）：0 字节/截断/声明字节数或校验和对不上/图片解不开，
        // 一律不保存、回 400 并提示重试，绝不落 0 字节空文件还报成功。
        val declared = req.header(Protocol.HEADER_FILE_SIZE)?.toLongOrNull()
            ?: req.declaredLength
        val sha256 = FileIntegrity.sha256Hex(req.body)
        val verdict = FileIntegrity.checkReceived(
            declaredSize = declared,
            actualSize = req.body.size,
            truncated = req.truncated,
            expectedSha256 = req.header(Protocol.HEADER_FILE_SHA256),
            actualSha256 = sha256,
            isImage = isImage,
            // HEIC/SVG 部分机型 BitmapFactory 解不开，不拿它误杀好图；其余图片必须能解开
            imageDecodable = if (isImage && !isUndecodableByFactory(name, mime))
                imageDecodable(req.body) else null,
        )
        if (verdict != FileIntegrity.Verdict.OK) {
            val msg = FileIntegrity.userMessage(verdict, name)
            logEvent("收到文件失败：$msg")
            toast(msg)
            notifyUser("文件没收完整", msg)
            val status = if (verdict == FileIntegrity.Verdict.TOO_LARGE) 413 else 400
            return err(status, FileIntegrity.errorCode(verdict), msg)
        }
        // 图片存相册（Pictures/TwinLink），其余存 Download；保存失败清理残件不留空文件
        val savedAs = (if (isImage) saveToGallery(name, req.body, mime)
                       else saveToDownloads(name, req.body, mime))
            ?: run {
                val msg = "「$name」保存失败，没有留下空文件。下一步：确认手机存储空间足够后重新发送一次。"
                logEvent(msg); toast(msg)
                return err(500, Protocol.Err.INTERNAL, msg)
            }
        val where = if (isImage) "相册" else "Download"
        // 图片尝试本地识别二维码：识别到内容存下来，界面可一键复制
        val qrText = if (isImage) decodeQr(req.body) else null
        if (qrText != null) {
            app.settings.lastQrText = qrText
            logEvent("收到图片「$savedAs」已存相册，识别到二维码：${qrText.take(60)}")
            toast("收到图片并识别到二维码，打开 TwinLink 可复制内容")
            notifyUser("识别到二维码", qrText.take(120))
        } else {
            logEvent("收到文件「$savedAs」（${req.body.size} 字节），已存$where")
            toast("收到文件「$savedAs」，已存$where")
            notifyUser("收到文件", "$savedAs 已保存到$where")
        }
        mainHandler.post { app.onSyncSettingsChanged?.invoke() }
        return ok(JSONObject().apply {
            put("savedAs", savedAs); put("size", req.body.size)
            put("sha256", sha256)
            put("savedTo", if (isImage) "gallery" else "downloads")
            if (qrText != null) put("qrContent", qrText)
        }.toString())
    }

    private fun isUndecodableByFactory(name: String, mime: String?): Boolean {
        val ext = name.substringAfterLast('.', "").lowercase()
        return ext in setOf("heic", "heif", "svg") ||
            mime?.lowercase() in setOf("image/heic", "image/heif", "image/svg+xml")
    }

    /** 图片字节能否解开（只读边界不解全图）：解不开视为损坏/半截图，拒绝落盘。 */
    private fun imageDecodable(bytes: ByteArray): Boolean = try {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        bounds.outWidth > 0 && bounds.outHeight > 0
    } catch (e: Exception) { false }

    /** 解码图片字节里的二维码；过大图片先降采样，避免 OOM。解不出返回 null。 */
    private fun decodeQr(bytes: ByteArray): String? {
        return try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
            var sample = 1
            while (bounds.outWidth / sample > 2048 || bounds.outHeight / sample > 2048) sample *= 2
            val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size,
                BitmapFactory.Options().apply { inSampleSize = sample }) ?: return null
            val pixels = IntArray(bmp.width * bmp.height)
            bmp.getPixels(pixels, 0, bmp.width, 0, 0, bmp.width, bmp.height)
            val text = QrDecode.decodePixels(bmp.width, bmp.height, pixels)
            bmp.recycle()
            text
        } catch (e: Exception) { null }
    }

    /** Android 10+ 走 MediaStore 写公共相册 Pictures/TwinLink；9 及以下写应用外部 Pictures。 */
    private fun saveToGallery(name: String, bytes: ByteArray, mime: String?): String? {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return saveViaMediaStore(
                MediaStore.Images.Media.EXTERNAL_CONTENT_URI, name, bytes,
                mime?.takeIf { it.startsWith("image/") } ?: "image/png",
                Environment.DIRECTORY_PICTURES + "/TwinLink")
        }
        return saveViaFile(
            File(getExternalFilesDir(Environment.DIRECTORY_PICTURES), "TwinLink"), name, bytes)
    }

    /** Android 10+ 走 MediaStore 写公共 Download；9 及以下写应用外部目录的 Download 子目录。 */
    private fun saveToDownloads(name: String, bytes: ByteArray, mime: String?): String? {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return saveViaMediaStore(
                MediaStore.Downloads.EXTERNAL_CONTENT_URI, name, bytes,
                mime ?: "application/octet-stream", Environment.DIRECTORY_DOWNLOADS)
        }
        return saveViaFile(
            File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), ""), name, bytes)
    }

    /**
     * MediaStore 保存：先 IS_PENDING 占位、写完核对字节数再公开；
     * 任一步失败都删掉占位条目，绝不在相册/Download 留 0 字节空文件。
     */
    private fun saveViaMediaStore(
        collection: android.net.Uri, name: String, bytes: ByteArray,
        mime: String, relativePath: String,
    ): String? {
        var uri: android.net.Uri? = null
        return try {
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                put(MediaStore.MediaColumns.MIME_TYPE, mime)
                put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            uri = contentResolver.insert(collection, values) ?: return null
            val written = contentResolver.openOutputStream(uri)?.use { out ->
                out.write(bytes); out.flush(); bytes.size
            } ?: throw IllegalStateException("openOutputStream null")
            if (written != bytes.size || written == 0)
                throw IllegalStateException("written $written != ${bytes.size}")
            val done = ContentValues().apply {
                put(MediaStore.MediaColumns.IS_PENDING, 0)
            }
            if (contentResolver.update(uri, done, null, null) <= 0)
                throw IllegalStateException("publish failed")
            name
        } catch (e: Exception) {
            uri?.let { runCatching { contentResolver.delete(it, null, null) } }
            null
        }
    }

    /** 旧系统文件保存：写完核对长度，对不上删掉残件。 */
    private fun saveViaFile(dir: File, name: String, bytes: ByteArray): String? {
        return try {
            dir.mkdirs()
            val target = uniqueFile(dir, name)
            target.writeBytes(bytes)
            if (target.length() != bytes.size.toLong() || target.length() == 0L) {
                target.delete(); null
            } else target.name
        } catch (e: Exception) { null }
    }

    private fun uniqueFile(dir: File, name: String): File {
        var target = File(dir, name); var i = 1
        while (target.exists()) {
            val dot = name.lastIndexOf('.')
            target = if (dot > 0) File(dir, "${name.substring(0, dot)} ($i)${name.substring(dot)}")
                     else File(dir, "$name ($i)")
            i++
        }
        return target
    }

    private fun logEvent(msg: String) {
        val time = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date())
        app.settings.lastEvent = "$time $msg"
    }

    private fun toast(msg: String) = mainHandler.post {
        Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
    }

    private fun ok(body: String) = TinyHttpServer.Response(200, body)
    private fun err(status: Int, code: String, msg: String) =
        TinyHttpServer.Response(status, Protocol.errorJson(code, msg))

    private fun buildNotification(): Notification {
        ensureChannel()
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_connect).setColor(0xFF1A73F2.toInt())
            .setContentTitle(getString(R.string.server_notification_title))
            .setContentText(getString(R.string.server_notification_text))
            .setContentIntent(open).setOngoing(true).build()
    }

    private fun notifyUser(title: String, text: String) {
        ensureChannel()
        val open = PendingIntent.getActivity(this, 1, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val n = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_sync).setColor(0xFF1A73F2.toInt())
            .setContentTitle(title).setContentText(text)
            .setContentIntent(open).setAutoCancel(true).build()
        getSystemService(NotificationManager::class.java).notify((System.currentTimeMillis() % 100000).toInt(), n)
    }

    /** 连接请求高优先级通知：允许/拒绝按钮 + 点开进界面弹窗确认（60 秒内有效）。 */
    private fun notifyConnectRequest(pending: ConnectGate.Pending) {
        ensureChannel()
        fun actionIntent(allowed: Boolean): PendingIntent {
            val intent = Intent(this, ConnectActionReceiver::class.java).apply {
                action = if (allowed) ConnectActionReceiver.ACTION_ALLOW else ConnectActionReceiver.ACTION_DENY
                putExtra(ConnectActionReceiver.EXTRA_ID, pending.id)
            }
            return PendingIntent.getBroadcast(this, if (allowed) 10 else 11, intent,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        }
        val open = PendingIntent.getActivity(this, 2, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val n = Notification.Builder(this, CHANNEL_ALERT)
            .setSmallIcon(R.drawable.ic_stat_connect).setColor(0xFF1A73F2.toInt())
            .setContentTitle("电脑请求连接")
            .setContentText("「${pending.request.desktopName}」想与这台手机配对，允许吗？（60 秒内确认）")
            .setContentIntent(open).setAutoCancel(true)
            .setCategory(Notification.CATEGORY_CALL)
            .addAction(Notification.Action.Builder(null, "允许", actionIntent(true)).build())
            .addAction(Notification.Action.Builder(null, "拒绝", actionIntent(false)).build())
            .build()
        getSystemService(NotificationManager::class.java).notify(CONNECT_NOTIF_ID, n)
    }

    private fun cancelConnectNotification() {
        getSystemService(NotificationManager::class.java).cancel(CONNECT_NOTIF_ID)
    }

    private fun ensureChannel() {
        val nm = getSystemService(NotificationManager::class.java)
        if (nm.getNotificationChannel(CHANNEL) == null)
            nm.createNotificationChannel(NotificationChannel(CHANNEL, "TwinLink 服务", NotificationManager.IMPORTANCE_LOW))
        if (nm.getNotificationChannel(CHANNEL_ALERT) == null)
            nm.createNotificationChannel(NotificationChannel(CHANNEL_ALERT, "TwinLink 连接请求", NotificationManager.IMPORTANCE_HIGH))
    }

    companion object {
        private const val CHANNEL = "twinlink-server"
        private const val CHANNEL_ALERT = "twinlink-connect"
        private const val NOTIF_ID = 1001
        private const val CONNECT_NOTIF_ID = 1002
        fun start(context: Context) {
            val intent = Intent(context, CompanionServerService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(intent)
            else context.startService(intent)
        }
    }
}
