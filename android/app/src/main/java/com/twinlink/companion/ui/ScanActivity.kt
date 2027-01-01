package com.twinlink.companion.ui

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.animation.ObjectAnimator
import android.animation.ValueAnimator
import android.graphics.Matrix
import android.graphics.SurfaceTexture
import android.hardware.Camera
import android.net.Uri
import android.os.Bundle
import android.provider.Settings as AndroidSettings
import android.view.Surface
import android.view.View
import android.view.animation.AccelerateDecelerateInterpolator
import android.view.TextureView
import android.widget.Button
import android.widget.TextView
import android.widget.Toast
import com.twinlink.companion.R
import com.twinlink.companion.protocol.ScanPreviewTransform
import com.twinlink.companion.protocol.ScanStatusText
import com.twinlink.companion.qr.QrDecode
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 扫码连接电脑：相机预览帧（NV21 的 Y 平面）喂 ZXing 本地解码，
 * 扫到任意二维码即回传文本给 MainActivity 校验+配对（本页不做协议判断）。
 * 用系统 Camera 预览而非 CameraX：零新增依赖；QR 本身旋转不变，解码无需旋转帧。
 * 无相机权限时引导去系统设置，或改走「从相册选图识别」。
 */
@Suppress("DEPRECATION") // android.hardware.Camera：见类注释
class ScanActivity : Activity(), TextureView.SurfaceTextureListener {
    private lateinit var preview: TextureView
    private lateinit var statusText: TextView
    private lateinit var scanLine: View
    private var scanLineAnimator: ObjectAnimator? = null
    private var camera: Camera? = null
    /** 相机打开/启动失败（与「还没开」区分，状态文案如实显示）。 */
    private var cameraFailed = false
    private var albumDecoding = false
    private var previewSize: Camera.Size? = null
    private val delivered = AtomicBoolean(false)
    private val decoding = AtomicBoolean(false)
    private val io = Executors.newSingleThreadExecutor()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_scan)
        preview = findViewById(R.id.cameraPreview)
        statusText = findViewById(R.id.scanStatusText)
        scanLine = findViewById(R.id.scanLine)
        preview.surfaceTextureListener = this
        findViewById<Button>(R.id.scanCancelButton).setOnClickListener { finish() }
        findViewById<Button>(R.id.scanAlbumButton).setOnClickListener { pickFromAlbum() }
        // 进入即按真实状态刷新（相机还没开不先显示「二维码 5 分钟有效」）
        refreshScanStatus()
        if (!hasCameraPermission()) {
            requestPermissions(arrayOf(Manifest.permission.CAMERA), REQUEST_CAMERA)
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQUEST_CAMERA) return
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) {
            cameraFailed = false
            refreshScanStatus()
            if (preview.isAvailable) startCamera(preview.surfaceTexture)
        } else {
            refreshScanStatus()
            AlertDialog.Builder(this)
                .setTitle("需要相机权限")
                .setMessage("扫码连接电脑需要用相机扫描电脑屏幕上的配对二维码。也可以不授权，改从相册选一张二维码图片识别。")
                .setPositiveButton("去系统设置授权") { _, _ ->
                    startActivity(Intent(AndroidSettings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:$packageName")))
                }
                .setNeutralButton("从相册选图") { _, _ -> pickFromAlbum() }
                .setNegativeButton("取消", null)
                .show().also { DialogButtons.fill(it) }
        }
    }

    // ---- 相机预览 + 逐帧解码 ----
    override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) {
        if (hasCameraPermission()) startCamera(surface) else refreshScanStatus()
    }

    override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) {
        applyPreviewTransform()
    }
    override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean { stopCamera(); return true }
    override fun onSurfaceTextureUpdated(surface: SurfaceTexture) {}

    override fun onPause() { stopScanLine(); stopCamera(); super.onPause() }

    override fun onDestroy() { stopCamera(); io.shutdownNow(); super.onDestroy() }

    override fun onResume() {
        super.onResume()
        // 回到扫码页（从系统设置/相册返回等）先按当前权限与相机状态刷新，
        // 权限在设置里被收回/刚授予都如实显示，不留残留文案
        refreshScanStatus()
        if (hasCameraPermission()) {
            cameraFailed = false
            if (preview.isAvailable) startCamera(preview.surfaceTexture)
        }
    }

    private fun hasCameraPermission(): Boolean =
        checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED

    /** 状态文案唯一出口：按 delivered/权限/相机/相册识别的当前真实状态刷新。 */
    private fun refreshScanStatus() {
        if (!::statusText.isInitialized) return
        statusText.text = ScanStatusText.decide(
            delivered = delivered.get(),
            hasCameraPermission = hasCameraPermission(),
            cameraRunning = camera != null,
            cameraFailed = cameraFailed,
            albumDecoding = albumDecoding,
        )
    }

    /** 扫描线往返动画：只在相机开着时跑，离开页面即停，不耗电不残留。 */
    private fun startScanLine() {
        val frame = findViewById<View>(R.id.scanFrame)
        frame.post {
            if (camera == null || delivered.get()) return@post
            val travel = (frame.height - scanLine.height).coerceAtLeast(0).toFloat()
            scanLine.visibility = View.VISIBLE
            scanLineAnimator?.cancel()
            scanLineAnimator = ObjectAnimator.ofFloat(scanLine, "translationY", 0f, travel).apply {
                duration = 1600
                repeatCount = ValueAnimator.INFINITE
                repeatMode = ValueAnimator.REVERSE
                interpolator = AccelerateDecelerateInterpolator()
                start()
            }
        }
    }

    private fun stopScanLine() {
        scanLineAnimator?.cancel(); scanLineAnimator = null
        if (::scanLine.isInitialized) {
            scanLine.visibility = View.INVISIBLE
            scanLine.translationY = 0f
        }
    }

    /** 预览等比裁切：TextureView 默认拉伸铺满，按帧宽高比居中放大裁边不变形。 */
    private fun applyPreviewTransform() {
        val size = previewSize ?: return
        if (preview.width <= 0 || preview.height <= 0) return
        val (sx, sy) = ScanPreviewTransform.centerCropScale(
            preview.width, preview.height, size.width, size.height,
            displayOrientationDegrees())
        preview.setTransform(Matrix().apply {
            setScale(sx, sy, preview.width / 2f, preview.height / 2f)
        })
    }

    private fun startCamera(surface: SurfaceTexture?) {
        if (camera != null || surface == null || delivered.get()) return
        val cam = try { Camera.open(backCameraId()) } catch (e: Exception) { null }
        if (cam == null) {
            cameraFailed = true; refreshScanStatus(); return
        }
        camera = cam
        try {
            val params = cam.parameters
            choosePreviewSize(params)?.let { params.setPreviewSize(it.width, it.height) }
            if (params.supportedFocusModes.contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE))
                params.focusMode = Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE
            cam.parameters = params
            cam.setDisplayOrientation(displayOrientationDegrees())
            cam.setPreviewTexture(surface)
            val size = cam.parameters.previewSize
            cam.setPreviewCallback { data, _ -> onFrame(data, size.width, size.height) }
            cam.startPreview()
            previewSize = size
            cameraFailed = false
            applyPreviewTransform()
            refreshScanStatus()
            startScanLine()
        } catch (e: Exception) {
            stopCamera()
            cameraFailed = true; refreshScanStatus()
        }
    }

    private fun onFrame(data: ByteArray?, width: Int, height: Int) {
        if (data == null || delivered.get() || !decoding.compareAndSet(false, true)) return
        // 复制 Y 平面后异步解码，避免堵住预览回调；解码中丢弃后续帧
        val yPlane = data.copyOf(minOf(data.size, width * height))
        runCatching {
            io.execute {
                // 解码异常也必须复位 decoding，否则后续帧全被丢弃、扫码静默失效
                val text = try {
                    QrDecode.decodeYPlane(width, height, yPlane)
                } catch (e: Exception) { null } finally { decoding.set(false) }
                if (text != null) deliver(text)
            }
        }.onFailure { decoding.set(false) }
    }

    private fun stopCamera() {
        camera?.let { cam ->
            runCatching { cam.setPreviewCallback(null) }
            runCatching { cam.stopPreview() }
            runCatching { cam.release() }
        }
        camera = null
        previewSize = null
    }

    private fun backCameraId(): Int {
        val info = Camera.CameraInfo()
        for (i in 0 until Camera.getNumberOfCameras()) {
            Camera.getCameraInfo(i, info)
            if (info.facing == Camera.CameraInfo.CAMERA_FACING_BACK) return i
        }
        return 0
    }

    private fun choosePreviewSize(params: Camera.Parameters): Camera.Size? =
        params.supportedPreviewSizes
            ?.filter { it.width in 640..1920 }
            ?.minByOrNull { kotlin.math.abs(it.width - 1280) + kotlin.math.abs(it.height - 720) }
            ?: params.supportedPreviewSizes?.firstOrNull()

    private fun displayOrientationDegrees(): Int {
        val info = Camera.CameraInfo()
        Camera.getCameraInfo(backCameraId(), info)
        val rotation = when (windowManager.defaultDisplay.rotation) {
            Surface.ROTATION_90 -> 90
            Surface.ROTATION_180 -> 180
            Surface.ROTATION_270 -> 270
            else -> 0
        }
        return if (info.facing == Camera.CameraInfo.CAMERA_FACING_FRONT)
            (360 - (info.orientation + rotation) % 360) % 360
        else (info.orientation - rotation + 360) % 360
    }

    // ---- 相册备选 ----
    private fun pickFromAlbum() {
        startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE); type = "image/*"
        }, REQUEST_ALBUM)
    }

    @Deprecated("单图选择用旧 API 即可，避免多引依赖")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQUEST_ALBUM) return
        val uri = if (resultCode == RESULT_OK) data?.data else null
        if (uri == null) { refreshScanStatus(); return } // 相册取消：恢复当前扫码状态
        albumDecoding = true; refreshScanStatus()
        io.execute {
            val text = runCatching { QrImagePicker.decodeUri(this, uri) }.getOrNull()
            runOnUiThread {
                albumDecoding = false
                if (text == null) {
                    statusText.text = "这张图片里没识别到二维码，换一张或直接对准电脑二维码扫码"
                    toast("没识别到二维码，请换一张电脑配对二维码图片")
                } else deliver(text)
            }
        }
    }

    private fun deliver(qrText: String) {
        if (!delivered.compareAndSet(false, true)) return
        runOnUiThread {
            stopScanLine(); refreshScanStatus()
            setResult(RESULT_OK, Intent().putExtra(EXTRA_QR_TEXT, qrText))
            finish()
        }
    }

    private fun toast(msg: String) = Toast.makeText(this, msg, Toast.LENGTH_LONG).show()

    companion object {
        const val EXTRA_QR_TEXT = "qr_text"
        private const val REQUEST_CAMERA = 7
        private const val REQUEST_ALBUM = 8
    }
}
