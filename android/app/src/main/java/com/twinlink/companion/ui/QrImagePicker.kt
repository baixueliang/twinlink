package com.twinlink.companion.ui

import android.content.Context
import android.graphics.BitmapFactory
import android.net.Uri
import com.twinlink.companion.qr.QrDecode

/** 从相册选图识别二维码（扫码的备选路径）：本地解码，不联网。须在后台线程调用。 */
object QrImagePicker {
    /** 解码成功返回二维码文本；图片里没有可识别二维码/读图失败返回 null。 */
    fun decodeUri(context: Context, uri: Uri): String? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        context.contentResolver.openInputStream(uri)?.use {
            BitmapFactory.decodeStream(it, null, bounds)
        } ?: return null
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        while (bounds.outWidth / (sample * 2) >= 1024 && bounds.outHeight / (sample * 2) >= 1024) sample *= 2
        val bmp = context.contentResolver.openInputStream(uri)?.use {
            BitmapFactory.decodeStream(it, null, BitmapFactory.Options().apply { inSampleSize = sample })
        } ?: return null
        return try {
            val pixels = IntArray(bmp.width * bmp.height)
            bmp.getPixels(pixels, 0, bmp.width, 0, 0, bmp.width, bmp.height)
            QrDecode.decodePixels(bmp.width, bmp.height, pixels)
        } finally {
            bmp.recycle()
        }
    }
}
