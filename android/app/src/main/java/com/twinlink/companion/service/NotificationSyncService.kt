package com.twinlink.companion.service

import android.app.Notification
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import com.twinlink.companion.TwinLinkApp
import com.twinlink.companion.net.DesktopBroadcast
import com.twinlink.companion.protocol.NotificationFilter
import com.twinlink.companion.protocol.NotificationPayload
import com.twinlink.companion.protocol.Protocol
import com.twinlink.companion.protocol.VerificationCode
import java.util.concurrent.Executors

/**
 * 通知同步：用户在系统设置授权后，系统把通知回调到这里；
 * 先过噪音过滤，再按同步设置（总开关/模式：全部、只验证码、只重要应用）决定是否转发，
 * 最后只发给「当前电脑」（多设备时同步只作用于当前电脑，防误发到其他台）。
 * 失败静默丢弃（通知时效性强，不堆积重试）。
 */
class NotificationSyncService : NotificationListenerService() {
    private val executor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "twinlink-notif").apply { isDaemon = true }
    }

    override fun onNotificationPosted(sbn: StatusBarNotification) {
        val app = application as? TwinLinkApp ?: return
        val settings = app.settings
        val desktops = com.twinlink.companion.protocol.CurrentTarget
            .targets(settings.pairings, settings.currentDesktopToken)
        if (desktops.isEmpty()) return
        val sync = settings.syncSettings
        if (!sync.notificationSync) return // 总开关关：不转发
        val extras = sbn.notification.extras
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim().orEmpty()
        val text = (extras.getCharSequence(Notification.EXTRA_BIG_TEXT)
            ?: extras.getCharSequence(Notification.EXTRA_TEXT))?.toString()?.trim().orEmpty()
        val isGroupSummary = sbn.notification.flags and Notification.FLAG_GROUP_SUMMARY != 0
        if (!NotificationFilter.shouldSync(sbn.packageName, packageName, title, text, sbn.isOngoing, isGroupSummary)) return

        val code = VerificationCode.extract(title, text)
        if (!sync.shouldForwardNotification(sbn.packageName, code != null)) return
        val payload = NotificationPayload(
            id = sbn.key, appName = appLabel(sbn.packageName), packageName = sbn.packageName,
            title = title, text = text, postedAt = sbn.postTime,
            isVerificationCode = code != null, verificationCode = code,
        )
        executor.execute {
            DesktopBroadcast.postJsonToAll(desktops, Protocol.PATH_NOTIFICATIONS, payload.toJson())
        }
    }

    private fun appLabel(pkg: String): String = try {
        val info = packageManager.getApplicationInfo(pkg, 0)
        packageManager.getApplicationLabel(info).toString()
    } catch (e: Exception) { pkg }
}
