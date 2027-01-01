package com.twinlink.companion.qr

import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer

/**
 * 二维码本地识别（ZXing core，仅解码、无网络）：收到图片、相册选图、相机扫码共用。
 * 纯逻辑：入参是像素数组（ARGB int），可在 JVM 单测；Android 侧从 Bitmap 取像素喂进来。
 */
object QrDecode {
    /** 图片文件判断：MIME 以 image/ 开头，或扩展名是常见图片格式。 */
    fun isImageFile(fileName: String, mime: String?): Boolean {
        if (mime?.startsWith("image/") == true) return true
        val ext = fileName.substringAfterLast('.', "").lowercase()
        return ext in setOf("png", "jpg", "jpeg", "webp", "gif", "bmp", "heic", "heif")
    }

    /** 从 ARGB 像素解码二维码文本；解不出（非二维码/太糊）返回 null，绝不抛错。 */
    fun decodePixels(width: Int, height: Int, argbPixels: IntArray): String? {
        if (width <= 0 || height <= 0 || argbPixels.size < width * height) return null
        return try {
            val source = RGBLuminanceSource(width, height, argbPixels)
            val bitmap = BinaryBitmap(HybridBinarizer(source))
            val reader = MultiFormatReader().apply {
                setHints(mapOf(
                    DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
                    DecodeHintType.TRY_HARDER to true,
                ))
            }
            reader.decode(bitmap).text?.takeIf { it.isNotBlank() }
        } catch (e: Exception) { null }
    }

    /**
     * 从相机 Y 平面（灰度）解码二维码：扫码界面每帧调用。
     * [yPlane] 须是紧凑的 width*height 字节（行跨度已由调用方处理）。
     * 实时帧不用 TRY_HARDER（求快，下一帧再试）；解不出返回 null，绝不抛错。
     */
    fun decodeYPlane(width: Int, height: Int, yPlane: ByteArray): String? {
        if (width <= 0 || height <= 0 || yPlane.size < width * height) return null
        return try {
            val source = PlanarYUVLuminanceSource(yPlane, width, height, 0, 0, width, height, false)
            val bitmap = BinaryBitmap(HybridBinarizer(source))
            val reader = MultiFormatReader().apply {
                setHints(mapOf(DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE)))
            }
            reader.decode(bitmap).text?.takeIf { it.isNotBlank() }
        } catch (e: Exception) { null }
    }
}
