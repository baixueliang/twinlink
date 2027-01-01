package com.twinlink.companion.net

import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.Executors

/**
 * 极小 HTTP/1.1 服务器（局域网协议专用）：支持 Content-Length 与 chunked 请求体、
 * 无 keep-alive。读不满/中途断开如实标 [Request.truncated]，绝不把截断的请求体
 * 当完整内容交给上层（传图截断曾落 0 字节/半截文件）。不引第三方库是为了开源
 * 可审计；请求解析抽成纯函数 [parseRequestHead] 便于单测。
 */
class TinyHttpServer(private val port: Int, private val handler: (Request) -> Response) {
    data class Request(
        val method: String, val path: String,
        val headers: Map<String, String>, // key 小写
        val body: ByteArray, val remoteHost: String,
        /** Content-Length 声明的字节数（chunked/未声明为 null）。 */
        val declaredLength: Long? = null,
        /** 请求体没读满就断开（截断）：上层必须拒绝保存并提示重试。 */
        val truncated: Boolean = false,
    ) {
        fun header(name: String): String? = headers[name.lowercase()]
        fun bearerToken(): String? = header("authorization")
            ?.takeIf { it.startsWith("Bearer ", ignoreCase = true) }?.substring(7)?.trim()
    }
    data class Response(val status: Int, val body: String, val contentType: String = "application/json; charset=utf-8")

    @Volatile private var running = false
    private var socket: ServerSocket? = null
    private val pool = Executors.newCachedThreadPool { r -> Thread(r, "twinlink-http").apply { isDaemon = true } }

    fun start() {
        if (running) return
        running = true
        val server = ServerSocket(port).apply { reuseAddress = true }
        socket = server
        pool.execute {
            while (running) {
                try {
                    val client = server.accept()
                    pool.execute { handle(client) }
                } catch (e: Exception) { if (running) Thread.sleep(200) }
            }
        }
    }

    fun stop() { running = false; try { socket?.close() } catch (_: Exception) {} }

    private fun handle(client: Socket) {
        client.use { c ->
            c.soTimeout = 15_000
            val input = BufferedInputStream(c.getInputStream())
            val head = readHead(input) ?: return
            val parsed = parseRequestHead(head) ?: run { write(c, Response(400, "{}")); return }
            val declared = parsed.headers["content-length"]?.toLongOrNull()
            if (declared != null && (declared < 0 || declared > MAX_BODY)) {
                write(c, Response(413, "{}")); return
            }
            val chunked = parsed.headers["transfer-encoding"]
                ?.contains("chunked", ignoreCase = true) == true
            val (body, truncated) = when {
                chunked -> readChunked(input, MAX_BODY)
                declared != null -> readExactly(input, declared.toInt())
                else -> ByteArray(0) to false // 无请求体（如 GET）
            }
            val request = Request(parsed.method, parsed.path, parsed.headers, body,
                c.inetAddress.hostAddress ?: "",
                declaredLength = declared, truncated = truncated)
            val response = try { handler(request) } catch (e: Exception) {
                Response(500, """{"error":{"code":"internal","message":"internal error"}}""")
            }
            write(c, response)
        }
    }

    private fun write(c: Socket, r: Response) {
        val body = r.body.toByteArray(Charsets.UTF_8)
        val head = "HTTP/1.1 ${r.status} ${reason(r.status)}\r\n" +
            "Content-Type: ${r.contentType}\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
        c.getOutputStream().apply { write(head.toByteArray(Charsets.US_ASCII)); write(body); flush() }
    }

    private fun readHead(input: InputStream): String? {
        val buf = ByteArrayOutputStream()
        var matched = 0
        while (buf.size() < MAX_HEAD) {
            val b = input.read(); if (b == -1) return null
            buf.write(b)
            matched = when {
                b == '\r'.code && (matched == 0 || matched == 2) -> matched + 1
                b == '\n'.code && (matched == 1 || matched == 3) -> matched + 1
                else -> 0
            }
            if (matched == 4) return buf.toString(Charsets.US_ASCII.name())
        }
        return null
    }

    object BodyReader {
        /** 读满 [length] 字节；中途 EOF 返回已读部分 + truncated=true，不冒充完整。 */
        fun readExactly(input: InputStream, length: Int): Pair<ByteArray, Boolean> {
            val body = ByteArray(length); var read = 0
            while (read < length) {
                val n = input.read(body, read, length - read)
                if (n == -1) break
                read += n
            }
            return if (read == length) body to false else body.copyOf(read) to true
        }

        /**
         * 读 chunked 请求体（电脑端若用 chunked 发文件，旧逻辑按 0 字节保存空文件）。
         * 任一块读不满/格式坏/超上限都标 truncated，上层拒绝保存。
         */
        fun readChunked(input: InputStream, maxBody: Int): Pair<ByteArray, Boolean> {
            val out = ByteArrayOutputStream()
            while (true) {
                val sizeLine = readLine(input) ?: return out.toByteArray() to true
                val size = sizeLine.substringBefore(';').trim().toIntOrNull(16)
                    ?: return out.toByteArray() to true
                if (size == 0) { // 尾部 trailer 读到空行结束（读不到也不影响已收内容）
                    while (true) {
                        val line = readLine(input)
                        if (line.isNullOrEmpty()) break
                    }
                    return out.toByteArray() to false
                }
                if (size < 0 || out.size() + size > maxBody)
                    return out.toByteArray() to true
                val (chunk, cut) = readExactly(input, size)
                out.write(chunk)
                if (cut) return out.toByteArray() to true
                // 每块后跟 CRLF
                val crlf = readExactly(input, 2)
                if (crlf.second) return out.toByteArray() to true
            }
        }

        private fun readLine(input: InputStream): String? {
            val buf = ByteArrayOutputStream()
            while (buf.size() < 8192) {
                val b = input.read()
                if (b == -1) return if (buf.size() == 0) null else buf.toString("US-ASCII")
                if (b == '\n'.code) return buf.toString("US-ASCII").trimEnd('\r')
                buf.write(b)
            }
            return null
        }
    }

    private fun readExactly(input: InputStream, length: Int) =
        BodyReader.readExactly(input, length)

    private fun readChunked(input: InputStream, maxBody: Int) =
        BodyReader.readChunked(input, maxBody)

    data class ParsedHead(val method: String, val path: String, val headers: Map<String, String>)

    companion object {
        const val MAX_HEAD = 16 * 1024
        const val MAX_BODY = 210 * 1024 * 1024 // 文件上限 200MB + 余量

        fun parseRequestHead(head: String): ParsedHead? {
            val lines = head.split("\r\n").filter { it.isNotEmpty() }
            if (lines.isEmpty()) return null
            val parts = lines[0].split(' ')
            if (parts.size < 2) return null
            val headers = mutableMapOf<String, String>()
            for (line in lines.drop(1)) {
                val idx = line.indexOf(':'); if (idx <= 0) continue
                headers[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
            }
            return ParsedHead(parts[0].uppercase(), parts[1].substringBefore('?'), headers)
        }

        fun reason(status: Int): String = when (status) {
            200 -> "OK"; 400 -> "Bad Request"; 401 -> "Unauthorized"; 403 -> "Forbidden"
            404 -> "Not Found"; 408 -> "Request Timeout"; 409 -> "Conflict"
            410 -> "Gone"; 413 -> "Payload Too Large"
            429 -> "Too Many Requests"; else -> "Internal Server Error"
        }
    }
}
