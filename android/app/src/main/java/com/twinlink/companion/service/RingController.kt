package com.twinlink.companion.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.media.ToneGenerator
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import com.twinlink.companion.R
import com.twinlink.companion.ui.MainActivity

/**
 * 找手机响铃播放器（手机端真正出声的那一环）。
 *
 * 通道选择：闹钟通道 STREAM_ALARM / USAGE_ALARM——手机静音或震动模式时
 * 铃声/通知通道不出声，但闹钟通道照常出声（勿扰模式下闹钟类也通常放行，
 * 是否放行最终由系统勿扰设置决定）。响铃期间临时把闹钟音量拉到最大，
 * 停止/超时后恢复原音量，不改用户的铃声模式。
 *
 * 声音来源：系统默认闹钟铃声 → 默认铃声 → 默认通知音，循环播放；
 * 都拿不到或播放失败时退到 ToneGenerator 蜂鸣（同样走闹钟通道），保证有声。
 * 同时循环震动，并发高优先级通知（带「停止响铃」按钮，点通知进 App）。
 * 日志 tag=TwinLinkRing，记录通道/音量/铃声模式/来源，供真机核对。
 */
object RingController {
    private const val TAG = "TwinLinkRing"
    private const val CHANNEL = "twinlink-ring"
    private const val NOTIF_ID = 1003
    const val ACTION_STOP = "com.twinlink.companion.STOP_RING"

    private val handler = Handler(Looper.getMainLooper())
    private var player: MediaPlayer? = null
    private var tone: ToneGenerator? = null
    private var toneRunnable: Runnable? = null
    private var autoStop: Runnable? = null
    private var savedAlarmVolume: Int? = null
    private var appContext: Context? = null

    @Volatile var isRinging: Boolean = false
        private set

    /** 开始响铃（已在响则重置时长）。fromName 仅用于通知文案。 */
    @Synchronized
    fun start(context: Context, fromName: String, seconds: Int): Boolean {
        val ctx = context.applicationContext
        appContext = ctx
        stopInternal(ctx, "restart", restoreVolume = false)
        val audio = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val maxVol = audio.getStreamMaxVolume(AudioManager.STREAM_ALARM)
        if (savedAlarmVolume == null)
            savedAlarmVolume = audio.getStreamVolume(AudioManager.STREAM_ALARM)
        // 临时拉满闹钟音量；勿扰下 setStreamVolume 可能被系统拒绝，失败不阻断播放
        runCatching {
            audio.setStreamVolume(AudioManager.STREAM_ALARM, maxVol, 0)
        }.onFailure { Log.w(TAG, "setStreamVolume ALARM failed: ${it.message}") }
        val nowVol = audio.getStreamVolume(AudioManager.STREAM_ALARM)
        val ringerMode = when (audio.ringerMode) {
            AudioManager.RINGER_MODE_SILENT -> "silent"
            AudioManager.RINGER_MODE_VIBRATE -> "vibrate"
            else -> "normal"
        }

        val uri = defaultSoundUri(ctx)
        var source = "tone-generator"
        var playing = false
        if (uri != null) {
            playing = runCatching {
                player = MediaPlayer().apply {
                    setAudioAttributes(
                        AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_ALARM)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                            .build())
                    setDataSource(ctx, uri)
                    isLooping = true
                    prepare()
                    start()
                }
                true
            }.getOrElse {
                Log.w(TAG, "MediaPlayer failed uri=$uri err=${it.message}")
                player?.release(); player = null; false
            }
            if (playing) source = uri.toString()
        }
        if (!playing) playing = startTone()
        if (!playing) {
            restoreVolume(ctx)
            Log.e(TAG, "ring start FAILED: no sound source could play")
            return false
        }

        vibrate(ctx)
        notifyRinging(ctx, fromName, seconds)
        isRinging = true
        val stop = Runnable { stop(ctx, "timeout") }
        autoStop = stop
        handler.postDelayed(stop, seconds * 1000L)
        Log.i(TAG, "ring started from=$fromName seconds=$seconds stream=ALARM " +
            "alarmVol=$nowVol/$maxVol ringerMode=$ringerMode source=$source")
        return true
    }

    /** 停止响铃：停播放/震动、撤通知、恢复闹钟音量。没在响也安全。 */
    @Synchronized
    fun stop(context: Context, reason: String) {
        stopInternal(context.applicationContext, reason, restoreVolume = true)
    }

    private fun stopInternal(ctx: Context, reason: String, restoreVolume: Boolean) {
        autoStop?.let { handler.removeCallbacks(it) }; autoStop = null
        toneRunnable?.let { handler.removeCallbacks(it) }; toneRunnable = null
        runCatching { player?.stop() }; player?.release(); player = null
        runCatching { tone?.stopTone() }; tone?.release(); tone = null
        runCatching { vibrator(ctx)?.cancel() }
        runCatching {
            ctx.getSystemService(NotificationManager::class.java).cancel(NOTIF_ID)
        }
        if (restoreVolume) restoreVolume(ctx)
        if (isRinging) Log.i(TAG, "ring stopped reason=$reason")
        isRinging = false
    }

    private fun restoreVolume(ctx: Context) {
        val saved = savedAlarmVolume ?: return
        savedAlarmVolume = null
        val audio = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        runCatching { audio.setStreamVolume(AudioManager.STREAM_ALARM, saved, 0) }
            .onFailure { Log.w(TAG, "restore alarm volume failed: ${it.message}") }
        Log.i(TAG, "alarm volume restored to $saved")
    }

    private fun defaultSoundUri(ctx: Context): Uri? =
        RingtoneManager.getActualDefaultRingtoneUri(ctx, RingtoneManager.TYPE_ALARM)
            ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
            ?: RingtoneManager.getActualDefaultRingtoneUri(ctx, RingtoneManager.TYPE_RINGTONE)
            ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
            ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)

    /** 兜底蜂鸣：闹钟通道 ToneGenerator 循环短鸣，保证任何机型都有声。 */
    private fun startTone(): Boolean = runCatching {
        val tg = ToneGenerator(AudioManager.STREAM_ALARM, ToneGenerator.MAX_VOLUME)
        tone = tg
        val beep = object : Runnable {
            override fun run() {
                runCatching { tg.startTone(ToneGenerator.TONE_CDMA_ALERT_CALL_GUARD, 700) }
                handler.postDelayed(this, 1000)
            }
        }
        toneRunnable = beep
        handler.post(beep)
        true
    }.getOrElse {
        Log.w(TAG, "ToneGenerator failed: ${it.message}"); tone = null; false
    }

    private fun vibrator(ctx: Context): Vibrator? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S)
            (ctx.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)
                ?.defaultVibrator
        else @Suppress("DEPRECATION") ctx.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator

    private fun vibrate(ctx: Context) {
        val v = vibrator(ctx) ?: return
        runCatching {
            // 震 800ms 停 400ms 循环（repeat=0），停铃时 cancel
            v.vibrate(VibrationEffect.createWaveform(longArrayOf(0, 800, 400), 0))
        }.onFailure { Log.w(TAG, "vibrate failed: ${it.message}") }
    }

    private fun notifyRinging(ctx: Context, fromName: String, seconds: Int) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        if (nm.getNotificationChannel(CHANNEL) == null) {
            // 声音由本控制器经闹钟通道播放，通知通道本身静音，避免双份声音
            // 且通知音在静音模式下本就不出声；通道只负责 heads-up 展示。
            val channel = NotificationChannel(
                CHANNEL, "TwinLink 找手机响铃", NotificationManager.IMPORTANCE_HIGH).apply {
                setSound(null, null)
                enableVibration(false)
                description = "电脑找手机时响铃提醒，可点「停止响铃」结束"
            }
            nm.createNotificationChannel(channel)
        }
        val open = PendingIntent.getActivity(ctx, 3, Intent(ctx, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val stopIntent = PendingIntent.getBroadcast(ctx, 4,
            Intent(ctx, RingStopReceiver::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val n = Notification.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_bell).setColor(0xFF1A73F2.toInt())
            .setContentTitle("TwinLink 正在响铃找手机")
            .setContentText("「$fromName」在找这台手机，约 $seconds 秒后自动停；点「停止响铃」立即结束")
            .setCategory(Notification.CATEGORY_ALARM)
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, "停止响铃", stopIntent).build())
            .build()
        runCatching { nm.notify(NOTIF_ID, n) }
            .onFailure { Log.w(TAG, "ring notification failed: ${it.message}") }
    }
}

/** 响铃通知「停止响铃」按钮（仅本应用可触发，manifest exported=false）。 */
class RingStopReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action == RingController.ACTION_STOP)
            RingController.stop(context, "notification-action")
    }
}
