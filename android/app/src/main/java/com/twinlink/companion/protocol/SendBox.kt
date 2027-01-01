package com.twinlink.companion.protocol

import org.json.JSONArray
import org.json.JSONObject

/**
 * 「发送到电脑」统一发送框纯逻辑：内容自动判断（链接/文字）、离线暂存队列（Outbox）、
 * 回执文案、首页总开关与细项开关的换算。图片/文件走选择器，由界面按 MIME 判断，
 * 暂存时只存 content URI 字符串（界面须先取 persistable 读权限）。
 */
object SendBox {

    enum class Kind(val label: String) {
        LINK("链接"), TEXT("文字"), IMAGE("图片"), FILE("文件"),
    }

    sealed interface Classified {
        data class Ready(val kind: Kind, val payload: String) : Classified
        data class Rejected(val userMessage: String) : Classified
    }

    /**
     * 粘贴/输入的文本自动判断：整段是一个链接 → LINK（payload 为规范化后的链接）；
     * 其余非空文本 → TEXT 原样发送。空/超长直接拒绝并说明。
     */
    fun classifyText(raw: String): Classified {
        val text = raw.trim()
        if (text.isEmpty())
            return Classified.Rejected("发送框是空的：先粘贴或输入要发到电脑的内容")
        if (text.length > Protocol.MAX_CLIPBOARD_CHARS)
            return Classified.Rejected(
                "内容太长（${text.length} 字，上限 ${Protocol.MAX_CLIPBOARD_CHARS} 字），请分段发送或改发文件")
        val link = normalizeLink(text)
        return if (link != null) Classified.Ready(Kind.LINK, link)
        else Classified.Ready(Kind.TEXT, text)
    }

    /** 选择器选中的内容按 MIME 判断：image 开头是图片，其余是文件。 */
    fun kindForMime(mime: String?): Kind =
        if (mime?.startsWith("image/") == true) Kind.IMAGE else Kind.FILE

    /** 剪贴板里的一项：纯文字（[text]）或图片/文件 Uri（[uri]），可两者都有。 */
    data class PasteItem(val text: String?, val uri: String?)

    /**
     * 一次粘贴的处置计划：[uris] 走文件快传（图片/文件），[text] 保留进发送框。
     * 两者可同时非空（图文混排剪贴板：文件照发、文字不丢）。
     */
    data class PastePlan(val text: String?, val uris: List<String>)

    /**
     * 剪贴板内容分类（粘贴不止文字）：
     * - 带 Uri 的项一律按图片/文件处理，绝不把 Uri 字符串当文字粘进发送框
     *   （ClipData.Item.coerceToText 对 Uri 项会返回 Uri 串，旧逻辑因此永远
     *   走不到文件发送；该项附带的 text 多为文件名/标签，也不算正文）；
     * - 无 Uri 项的文字按原顺序拼接保留；
     * - 同一 Uri 重复出现只发一次（多项剪贴板常有重复条目）。
     */
    fun planPaste(items: List<PasteItem>): PastePlan {
        val uris = items.mapNotNull { it.uri?.takeIf { u -> u.isNotBlank() } }.distinct()
        val text = items.filter { it.uri.isNullOrBlank() }
            .mapNotNull { it.text?.takeIf { t -> t.isNotBlank() } }
            .joinToString("\n").ifBlank { null }
        return PastePlan(text, uris)
    }

    /** 输入过程中给用户的即时识别提示；空输入返回默认副标题式提示。 */
    fun detectHint(raw: String): String = when (val c = classifyText(raw)) {
        is Classified.Ready -> "已识别为${c.kind.label}，点「发送」送到电脑"
        is Classified.Rejected ->
            if (raw.isBlank()) "粘贴或选择任何内容，自动送到电脑" else c.userMessage
    }

    /**
     * 发送回执文案：全部收到 / 部分收到 / 一台没收到已暂存。
     * [queued] 为真表示内容已进暂存队列、电脑上线后自动重发。
     */
    fun receipt(kind: Kind, ok: Int, total: Int, queued: Boolean): String = when {
        total > 0 && ok == total -> "电脑已收到${kind.label}（$total 台）"
        ok > 0 -> "${kind.label}已送到 $ok/$total 台电脑（其余离线，下次上线时请重新发送）"
        queued -> "电脑不在线，${kind.label}已暂存，电脑上线后自动发送"
        else -> "${kind.label}没发出去：连不上电脑。下一步：确认同一 Wi-Fi、电脑端 TwinLink 正在运行后重试"
    }
}

/**
 * 离线暂存队列：电脑不在线时发送的内容先存本机，电脑上线（ping 通/配对成功/打开 App）
 * 时逐条重发，任一台电脑收到即出队。纯逻辑 + JSON 序列化，存储由 data.Settings 负责。
 */
object Outbox {
    const val MAX_ITEMS = 20

    data class Item(
        val id: Long,
        val kind: SendBox.Kind,
        /** TEXT/LINK 为文本本体；IMAGE/FILE 为 content URI 字符串。 */
        val payload: String,
        /** 展示名：文字取前 30 字，文件取文件名。 */
        val displayName: String,
        val mime: String?,
        val createdAt: Long,
    )

    sealed interface EnqueueResult {
        data class Ok(val items: List<Item>) : EnqueueResult
        data class Full(val userMessage: String) : EnqueueResult
    }

    /** 入队：同 kind+payload 已在队列里不重复加（返回原队列）；满 [MAX_ITEMS] 拒绝并说明。 */
    fun enqueue(items: List<Item>, item: Item): EnqueueResult {
        if (items.any { it.kind == item.kind && it.payload == item.payload })
            return EnqueueResult.Ok(items)
        if (items.size >= MAX_ITEMS)
            return EnqueueResult.Full(
                "暂存已满（$MAX_ITEMS 条），先让电脑上线把暂存发完，或在下方清掉暂存再发")
        return EnqueueResult.Ok(items + item)
    }

    fun remove(items: List<Item>, id: Long): List<Item> = items.filterNot { it.id == id }

    fun toJson(items: List<Item>): String = JSONArray().apply {
        items.forEach { item ->
            put(JSONObject().apply {
                put("id", item.id); put("kind", item.kind.name); put("payload", item.payload)
                put("displayName", item.displayName)
                if (item.mime != null) put("mime", item.mime)
                put("createdAt", item.createdAt)
            })
        }
    }.toString()

    /** 解析暂存队列：坏数据/未知 kind 的条目丢弃，不让一条坏记录堵死整个队列。 */
    fun fromJson(raw: String?): List<Item> {
        if (raw.isNullOrBlank()) return emptyList()
        val arr = try { JSONArray(raw) } catch (e: Exception) { return emptyList() }
        val out = mutableListOf<Item>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val kind = SendBox.Kind.entries.firstOrNull { it.name == o.optString("kind") } ?: continue
            val payload = o.optString("payload")
            if (payload.isEmpty()) continue
            out += Item(
                id = o.optLong("id", i.toLong()),
                kind = kind,
                payload = payload,
                displayName = o.optString("displayName").ifEmpty { kind.label },
                mime = o.optString("mime").ifEmpty { null },
                createdAt = o.optLong("createdAt"),
            )
            if (out.size >= MAX_ITEMS) break
        }
        return out
    }
}

/**
 * 首页总开关 ↔ 设置区细项换算：
 * 剪贴板总开关 = 双向任一开着即显示开；拨开 = 双向全开，拨关 = 双向全关。
 * 细项（单方向）仍可在设置区单独改，改完总开关按「任一开」回显。
 */
object MasterSwitches {
    fun clipboardMasterChecked(s: SyncSettings): Boolean =
        s.clipboardDesktopToPhone || s.clipboardPhoneToDesktop

    fun applyClipboardMaster(s: SyncSettings, on: Boolean): SyncSettings =
        s.copy(clipboardDesktopToPhone = on, clipboardPhoneToDesktop = on)

    fun applyNotificationMaster(s: SyncSettings, on: Boolean): SyncSettings =
        s.copy(notificationSync = on)
}
