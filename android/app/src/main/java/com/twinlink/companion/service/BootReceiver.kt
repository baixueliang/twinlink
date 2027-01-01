package com.twinlink.companion.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.twinlink.companion.TwinLinkApp

/** 开机后若已配对，自动恢复局域网服务。 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        val app = context.applicationContext as? TwinLinkApp ?: return
        if (app.settings.isPaired) CompanionServerService.start(context)
    }
}
