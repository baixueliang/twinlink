package com.twinlink.companion

import com.twinlink.companion.net.TinyHttpServer
import com.twinlink.companion.protocol.FileIntegrity
import com.twinlink.companion.protocol.FileIntegrity.Verdict
import com.twinlink.companion.protocol.Protocol
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream

/**
 * 传图完整性：0 字节/截断/校验对不上/图片损坏一律拒绝保存并提示重试，
 * 不落 0 字节空文件；chunked 请求体能完整读出（旧逻辑按 0 字节保存）。
 */
class FileIntegrityTest {
    private val png = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 1, 2, 3)

    @Test fun emptyRejected() {
        assertEquals(Verdict.EMPTY, FileIntegrity.checkReceived(0, 0))
        assertEquals(Verdict.EMPTY, FileIntegrity.checkReceived(null, 0))
        assertEquals(Verdict.EMPTY, FileIntegrity.checkReceived(100, 0, truncated = true))
        assertEquals(Protocol.Err.EMPTY_FILE, FileIntegrity.errorCode(Verdict.EMPTY))
        assertTrue(FileIntegrity.userMessage(Verdict.EMPTY, "a.png").contains("重新发送"))
    }

    @Test fun truncatedRejected() {
        assertEquals(Verdict.TRUNCATED,
            FileIntegrity.checkReceived(100, 40, truncated = true))
        assertEquals(Verdict.TRUNCATED, FileIntegrity.checkReceived(100, 40))
        assertEquals(Protocol.Err.INCOMPLETE_FILE,
            FileIntegrity.errorCode(Verdict.TRUNCATED))
    }

    @Test fun sizeAndChecksumMismatchRejected() {
        assertEquals(Verdict.SIZE_MISMATCH, FileIntegrity.checkReceived(10, 20))
        val sha = FileIntegrity.sha256Hex(png)
        assertEquals(Verdict.OK, FileIntegrity.checkReceived(
            png.size.toLong(), png.size, expectedSha256 = sha, actualSha256 = sha))
        assertEquals(Verdict.CHECKSUM_MISMATCH, FileIntegrity.checkReceived(
            png.size.toLong(), png.size,
            expectedSha256 = "0".repeat(64), actualSha256 = sha))
        // 大小写不敏感
        assertEquals(Verdict.OK, FileIntegrity.checkReceived(
            png.size.toLong(), png.size,
            expectedSha256 = sha.uppercase(), actualSha256 = sha))
    }

    @Test fun undecodableImageRejected() {
        assertEquals(Verdict.UNDECODABLE_IMAGE, FileIntegrity.checkReceived(
            png.size.toLong(), png.size, isImage = true, imageDecodable = false))
        assertEquals(Verdict.OK, FileIntegrity.checkReceived(
            png.size.toLong(), png.size, isImage = true, imageDecodable = true))
        // 非图片不看解码
        assertEquals(Verdict.OK, FileIntegrity.checkReceived(
            png.size.toLong(), png.size, isImage = false, imageDecodable = false))
    }

    @Test fun receiptMustMatchSentSize() {
        assertEquals(Verdict.OK,
            FileIntegrity.checkReceipt(1234, """{"savedAs":"a.png","size":1234}"""))
        // 电脑落了 0 字节还回成功：必须判失败提示重试
        assertEquals(Verdict.EMPTY,
            FileIntegrity.checkReceipt(1234, """{"savedAs":"a.png","size":0}"""))
        assertEquals(Verdict.SIZE_MISMATCH,
            FileIntegrity.checkReceipt(1234, """{"savedAs":"a.png","size":100}"""))
        assertEquals(Verdict.SIZE_MISMATCH, FileIntegrity.checkReceipt(1234, "{}"))
        assertEquals(Verdict.SIZE_MISMATCH, FileIntegrity.checkReceipt(1234, "not json"))
        assertEquals(Verdict.EMPTY, FileIntegrity.checkReceipt(0, """{"size":0}"""))
    }

    @Test fun readExactlyMarksTruncation() {
        val (full, cut1) = TinyHttpServer.BodyReader.readExactly(
            ByteArrayInputStream(byteArrayOf(1, 2, 3)), 3)
        assertEquals(3, full.size); assertFalse(cut1)
        val (part, cut2) = TinyHttpServer.BodyReader.readExactly(
            ByteArrayInputStream(byteArrayOf(1, 2)), 100)
        assertEquals(2, part.size); assertTrue(cut2)
    }

    @Test fun chunkedBodyReadFully() {
        val raw = "4\r\nWiki\r\n5\r\npedia\r\n0\r\n\r\n"
        val (body, cut) = TinyHttpServer.BodyReader.readChunked(
            ByteArrayInputStream(raw.toByteArray()), 1024)
        assertEquals("Wikipedia", body.toString(Charsets.UTF_8))
        assertFalse(cut)
    }

    @Test fun chunkedTruncationMarked() {
        // 声明 10 字节的块只来 3 字节就断：标截断，上层拒绝保存
        val raw = "a\r\nabc"
        val (body, cut) = TinyHttpServer.BodyReader.readChunked(
            ByteArrayInputStream(raw.toByteArray()), 1024)
        assertEquals(3, body.size); assertTrue(cut)
        // 坏的块大小行
        val (_, cut2) = TinyHttpServer.BodyReader.readChunked(
            ByteArrayInputStream("zz\r\nabc\r\n0\r\n\r\n".toByteArray()), 1024)
        assertTrue(cut2)
        // 空 chunked（0 字节文件）读出空体，靠完整性校验拒绝
        val (empty, cut3) = TinyHttpServer.BodyReader.readChunked(
            ByteArrayInputStream("0\r\n\r\n".toByteArray()), 1024)
        assertEquals(0, empty.size); assertFalse(cut3)
        assertEquals(Verdict.EMPTY,
            FileIntegrity.checkReceived(null, empty.size, truncated = cut3))
    }
}
