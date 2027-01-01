package com.twinlink.companion

import com.twinlink.companion.protocol.ScanPreviewTransform
import com.twinlink.companion.protocol.ScanStatusText
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** 扫码页进入/回来状态刷新文案 + 预览等比裁切（不拉伸变形）。 */
class ScanStatusTextTest {
    @Test fun entryBeforeCameraOpensShowsOpeningNotQrHint() {
        assertEquals("正在打开相机…", ScanStatusText.decide(
            delivered = false, hasCameraPermission = true,
            cameraRunning = false, cameraFailed = false))
    }

    @Test fun runningCameraShowsQrHint() {
        assertEquals("二维码 5 分钟有效、只能用一次", ScanStatusText.decide(
            delivered = false, hasCameraPermission = true,
            cameraRunning = true, cameraFailed = false))
    }

    @Test fun permissionRevokedWhileAwayOverridesStaleRunningHint() {
        // 去系统设置收回权限再回来：不能还显示「二维码 5 分钟有效」
        assertTrue(ScanStatusText.decide(
            delivered = false, hasCameraPermission = false,
            cameraRunning = false, cameraFailed = false).contains("没有相机权限"))
    }

    @Test fun cameraFailureAndAlbumAndDeliveredTakePriority() {
        assertTrue(ScanStatusText.decide(false, true, false, cameraFailed = true)
            .contains("打不开相机"))
        assertTrue(ScanStatusText.decide(false, true, true, false, albumDecoding = true)
            .contains("正在识别"))
        assertTrue(ScanStatusText.decide(true, false, false, true).contains("正在连接"))
    }
}

class ScanPreviewTransformTest {
    @Test fun portraitPhoneWithLandscapeSensorCropsSidesNotStretch() {
        // 360x800 竖屏，预览帧 1280x720 显示旋转 90° → 屏幕上 720x1280(0.5625)，
        // 视图比 0.45，预览相对更宽 → 横向放大裁边，纵向不缩放
        val (sx, sy) = ScanPreviewTransform.centerCropScale(360, 800, 1280, 720, 90)
        assertEquals(1f, sy, 0.001f)
        assertEquals(0.5625f / 0.45f, sx, 0.001f)
    }

    @Test fun tallerPreviewCropsTopBottom() {
        val (sx, sy) = ScanPreviewTransform.centerCropScale(800, 360, 720, 1280, 0)
        assertEquals(1f, sx, 0.001f)
        assertTrue(sy > 1f)
    }

    @Test fun sameRatioAndInvalidInputDoNotScale() {
        assertEquals(1f to 1f, ScanPreviewTransform.centerCropScale(720, 1280, 720, 1280, 0))
        assertEquals(1f to 1f, ScanPreviewTransform.centerCropScale(0, 800, 1280, 720, 90))
        assertEquals(1f to 1f, ScanPreviewTransform.centerCropScale(360, 800, 0, 0, 90))
    }
}
