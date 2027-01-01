package com.twinlink.companion.ui

import android.app.AlertDialog
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout

/**
 * 弹窗按钮撑满（2026-12-31 四端统一）：双钮等分撑满整行、单钮占满，
 * 整颗按钮可点、高 40dp，不再定宽靠右留空。系统 AlertDialog 按钮条
 * 中间有 spacer 占位，一并隐藏，按钮靠 weight=1 等分剩余宽。
 */
object DialogButtons {
    fun fill(dialog: AlertDialog): AlertDialog {
        val density = dialog.context.resources.displayMetrics.density
        fun dp(v: Int) = (v * density + 0.5f).toInt()
        val buttons = listOf(
            dialog.getButton(AlertDialog.BUTTON_POSITIVE),
            dialog.getButton(AlertDialog.BUTTON_NEGATIVE),
            dialog.getButton(AlertDialog.BUTTON_NEUTRAL),
        ).filterNotNull().filter { it.visibility != View.GONE }
        for ((index, button) in buttons.withIndex()) {
            button.minWidth = 0
            button.minimumHeight = dp(40)
            button.layoutParams = LinearLayout.LayoutParams(
                0, dp(40), 1f,
            ).apply { if (index > 0) marginStart = dp(6) }
            // 隐藏按钮条里的 spacer 等非按钮占位，避免等分被空白吃掉
            (button.parent as? ViewGroup)?.let { bar ->
                for (i in 0 until bar.childCount) {
                    val child = bar.getChildAt(i)
                    if (child !is Button) child.visibility = View.GONE
                }
            }
        }
        return dialog
    }
}
