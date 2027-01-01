package com.twinlink.companion.qr

import android.graphics.Bitmap
import android.graphics.Color
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel

/**
 * 二维码生成（ZXing core，本地生成、无网络）：热点直连展示 Wi-Fi 二维码用。
 * [encodeMatrix] 是纯逻辑（返回黑白点阵），可在 JVM 单测往返解码；[toBitmap] 是 Android 侧转换。
 */
object QrEncode {

    /** 内容 → size×size 黑白点阵（true=黑）。内容为空/太长返回 null，绝不抛错。 */
    fun encodeMatrix(content: String, size: Int = 512): Array<BooleanArray>? {
        if (content.isBlank() || size <= 0) return null
        return try {
            val hints = mapOf(
                EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.M,
                EncodeHintType.MARGIN to 1,
                EncodeHintType.CHARACTER_SET to "UTF-8",
            )
            val matrix = QRCodeWriter().encode(content, BarcodeFormat.QR_CODE, size, size, hints)
            Array(matrix.height) { y -> BooleanArray(matrix.width) { x -> matrix.get(x, y) } }
        } catch (e: Exception) { null }
    }

    /** 点阵 → Bitmap（白底黑码，深色界面上也保持可扫对比度）。 */
    fun toBitmap(matrix: Array<BooleanArray>): Bitmap {
        val height = matrix.size
        val width = if (height == 0) 0 else matrix[0].size
        val pixels = IntArray(width * height) { i ->
            if (matrix[i / width][i % width]) Color.BLACK else Color.WHITE
        }
        return Bitmap.createBitmap(pixels, width, height, Bitmap.Config.ARGB_8888)
    }

    /** 一步到位：内容 → Bitmap，失败返回 null（界面降级为只显示明文名/密码）。 */
    fun encodeBitmap(content: String, size: Int = 512): Bitmap? =
        encodeMatrix(content, size)?.let { toBitmap(it) }
}
