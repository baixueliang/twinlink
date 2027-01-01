package com.twinlink.companion.service

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.widget.Toast
import com.twinlink.companion.TwinLinkApp

/** 连接请求通知的允许/拒绝按钮：决断确认门，阻塞中的 HTTP 线程随即回 200/403。 */
class ConnectActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val app = context.applicationContext as? TwinLinkApp ?: return
        val id = intent.getLongExtra(EXTRA_ID, -1L)
        val allowed = intent.action == ACTION_ALLOW
        val name = app.connectGate.current()?.request?.desktopName ?: "电脑"
        if (app.connectGate.resolve(id, allowed)) {
            Toast.makeText(context,
                if (allowed) "已允许「$name」连接" else "已拒绝「$name」连接",
                Toast.LENGTH_LONG).show()
        } else {
            Toast.makeText(context, "连接请求已过期，请让电脑重新发起", Toast.LENGTH_LONG).show()
        }
        context.getSystemService(NotificationManager::class.java).cancel(1002)
    }

    companion object {
        const val ACTION_ALLOW = "com.twinlink.companion.CONNECT_ALLOW"
        const val ACTION_DENY = "com.twinlink.companion.CONNECT_DENY"
        const val EXTRA_ID = "connect_id"
    }
}
