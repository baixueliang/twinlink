package com.twinlink.companion.protocol

/**
 * 扫码页状态文案（纯逻辑，可单测）：进入/回到扫码页、权限结果、相册取消后
 * 都按当前真实状态刷新，不留上一状态的残留文案（如相机还没开就显示
 * 「二维码 5 分钟有效」、权限已收回仍显示可扫、相册取消后停在「识别中」）。
 */
object ScanStatusText {
    fun decide(
        delivered: Boolean,
        hasCameraPermission: Boolean,
        cameraRunning: Boolean,
        cameraFailed: Boolean,
        albumDecoding: Boolean = false,
    ): String = when {
        delivered -> "已识别二维码，正在连接电脑…"
        albumDecoding -> "正在识别图片中的二维码…"
        !hasCameraPermission -> "没有相机权限，无法扫码；可改从相册选图识别"
        cameraFailed -> "打不开相机，请改用相册选图识别"
        cameraRunning -> "二维码 5 分钟有效、只能用一次"
        else -> "正在打开相机…"
    }
}

/**
 * 相机预览等比裁切（center-crop）缩放因子（纯逻辑，可单测）：
 * TextureView 默认把预览帧拉伸铺满全屏，宽高比不一致时画面变形；
 * 按预览帧显示方向的宽高比等比放大、居中裁掉溢出部分，画面不变形。
 * 返回 (scaleX, scaleY)，两者 ≥1 且至少一个为 1；入参非法时返回 (1,1) 不缩放。
 */
object ScanPreviewTransform {
    fun centerCropScale(
        viewWidth: Int, viewHeight: Int,
        previewWidth: Int, previewHeight: Int,
        displayRotationDegrees: Int,
    ): Pair<Float, Float> {
        if (viewWidth <= 0 || viewHeight <= 0 || previewWidth <= 0 || previewHeight <= 0)
            return 1f to 1f
        // 预览帧是传感器方向；显示旋转 90/270 时宽高互换才是屏幕上的宽高比
        val rotated = displayRotationDegrees % 180 != 0
        val pw = if (rotated) previewHeight else previewWidth
        val ph = if (rotated) previewWidth else previewHeight
        val viewRatio = viewWidth.toFloat() / viewHeight
        val previewRatio = pw.toFloat() / ph
        return if (previewRatio > viewRatio) {
            // 预览更宽：高度铺满、横向放大裁两边
            (previewRatio / viewRatio) to 1f
        } else {
            1f to (viewRatio / previewRatio)
        }
    }
}
