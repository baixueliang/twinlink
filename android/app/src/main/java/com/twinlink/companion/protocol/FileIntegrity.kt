package com.twinlink.companion.protocol

import org.json.JSONObject
import java.security.MessageDigest

/**
 * 文件传输完整性（双向共用口径）：0 字节、截断、字节数/校验和对不上、图片解不开，
 * 一律不落盘、不回成功，明确提示重试——绝不存一个 0 字节空文件还报「已收到」。
 * 纯逻辑可单测；落盘/删除残件在服务层，发送前预检在界面层。
 */
object FileIntegrity {
    enum class Verdict {
        OK, EMPTY, TRUNCATED, SIZE_MISMATCH, CHECKSUM_MISMATCH, UNDECODABLE_IMAGE, TOO_LARGE
    }

    fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes)
            .joinToString("") { "%02x".format(it) }

    /**
     * 接收方校验：[declaredSize] 为 Content-Length / X-TwinLink-Size 声明字节数
     * （null = 对方没声明，如 chunked 且无大小头），[actualSize] 为实际收到字节数，
     * [truncated] 为连接中途断开没读满，[expectedSha256] 为对方声明的校验和（可空），
     * [actualSha256] 为本地算的校验和，图片再看 [imageDecodable]（解码边界是否成立）。
     */
    fun checkReceived(
        declaredSize: Long?,
        actualSize: Int,
        truncated: Boolean = false,
        expectedSha256: String? = null,
        actualSha256: String? = null,
        isImage: Boolean = false,
        imageDecodable: Boolean? = null,
    ): Verdict = when {
        actualSize <= 0 -> Verdict.EMPTY
        actualSize > Protocol.MAX_FILE_BYTES -> Verdict.TOO_LARGE
        truncated -> Verdict.TRUNCATED
        declaredSize != null && declaredSize <= 0L -> Verdict.EMPTY
        declaredSize != null && declaredSize != actualSize.toLong() ->
            if (actualSize < declaredSize) Verdict.TRUNCATED else Verdict.SIZE_MISMATCH
        !expectedSha256.isNullOrBlank() && actualSha256 != null &&
            !expectedSha256.trim().equals(actualSha256, ignoreCase = true) ->
            Verdict.CHECKSUM_MISMATCH
        isImage && imageDecodable == false -> Verdict.UNDECODABLE_IMAGE
        else -> Verdict.OK
    }

    /** 发送方校验电脑回执：回执 size 必须与发出的字节数一致，缺失/对不上都算没送达。 */
    fun checkReceipt(sentSize: Long, receiptBody: String): Verdict {
        if (sentSize <= 0L) return Verdict.EMPTY
        val size = parseReceiptSize(receiptBody) ?: return Verdict.SIZE_MISMATCH
        return when {
            size <= 0L -> Verdict.EMPTY
            size != sentSize -> Verdict.SIZE_MISMATCH
            else -> Verdict.OK
        }
    }

    fun parseReceiptSize(body: String): Long? = try {
        val o = JSONObject(body)
        if (o.has("size")) o.optLong("size", -1L).takeIf { it >= 0 } else null
    } catch (e: Exception) { null }

    /** 接收失败回给电脑的错误码（HTTP 400，电脑端据此提示用户重试）。 */
    fun errorCode(verdict: Verdict): String = when (verdict) {
        Verdict.EMPTY -> Protocol.Err.EMPTY_FILE
        Verdict.TOO_LARGE -> Protocol.Err.TOO_LARGE
        else -> Protocol.Err.INCOMPLETE_FILE
    }

    /** 给用户看的失败原因 + 重试下一步（收图/发图共用，[name] 为文件名）。 */
    fun userMessage(verdict: Verdict, name: String): String = when (verdict) {
        Verdict.OK -> "「$name」已完整收到"
        Verdict.EMPTY ->
            "「$name」是空文件（0 字节），没有保存。下一步：确认原文件能正常打开，重新发送一次。"
        Verdict.TRUNCATED ->
            "「$name」没传完整（中途断开），没有保存。下一步：确认同一 Wi-Fi 后重新发送一次。"
        Verdict.SIZE_MISMATCH, Verdict.CHECKSUM_MISMATCH ->
            "「$name」传输校验对不上，没有保存。下一步：重新发送一次，还不行就换个文件试试。"
        Verdict.UNDECODABLE_IMAGE ->
            "「$name」图片已损坏、打不开，没有保存。下一步：在原设备上确认图片能打开后重新发送。"
        Verdict.TOO_LARGE ->
            "「$name」超过 200MB 上限，没有保存。下一步：换个小一点的文件再发。"
    }
}
