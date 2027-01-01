package com.twinlink.companion.protocol

import java.security.MessageDigest
import java.security.SecureRandom

/**
 * 配对码与 token。规则：6 位数字、5 分钟过期、一次性（成功或失败 5 次即作废）、可随时刷新。
 * token：32 字节随机数 hex，配对成功后双方保存，后续请求走 Authorization: Bearer。
 */
class PairingSession(
    private val random: SecureRandom = SecureRandom(),
    private val clock: () -> Long = System::currentTimeMillis,
) {
    var code: String = newCode(); private set
    var expiresAt: Long = clock() + TTL_MS; private set
    private var attempts = 0

    fun refresh(): String { code = newCode(); expiresAt = clock() + TTL_MS; attempts = 0; return code }
    fun isExpired(): Boolean = clock() > expiresAt
    fun remainingMs(): Long = (expiresAt - clock()).coerceAtLeast(0)

    sealed interface Result {
        data object Ok : Result
        data object Invalid : Result
        data object Expired : Result
        data object TooManyAttempts : Result
    }

    /** 校验一次配对尝试。成功后立即作废当前码（一次性）。 */
    @Synchronized
    fun verify(input: String): Result {
        if (isExpired()) return Result.Expired
        if (attempts >= MAX_ATTEMPTS) return Result.TooManyAttempts
        // 只容忍空格/连字符分隔（如 "123 456"），字母夹带的一律算无效尝试
        val normalized = input.trim().replace(" ", "").replace("-", "")
        return if (constantTimeEquals(normalized, code)) {
            refresh() // 一次性：旧码作废，下次配对用新码
            Result.Ok
        } else {
            attempts++
            if (attempts >= MAX_ATTEMPTS) Result.TooManyAttempts else Result.Invalid
        }
    }

    private fun newCode(): String = (random.nextInt(1_000_000)).toString().padStart(6, '0')

    companion object {
        const val TTL_MS = 5 * 60 * 1000L
        const val MAX_ATTEMPTS = 5
        fun newToken(random: SecureRandom = SecureRandom()): String {
            val bytes = ByteArray(32); random.nextBytes(bytes)
            return bytes.joinToString("") { "%02x".format(it) }
        }
        fun isValidTokenFormat(token: String): Boolean =
            token.length == 64 && token.all { it in '0'..'9' || it in 'a'..'f' }
    }
}

/** 定长比较，避免时序侧信道（配对码/token 校验统一走这里）。 */
fun constantTimeEquals(a: String, b: String): Boolean =
    MessageDigest.isEqual(a.toByteArray(Charsets.UTF_8), b.toByteArray(Charsets.UTF_8))
