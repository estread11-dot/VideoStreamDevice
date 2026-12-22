package com.example.videostreamdevice

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException

class ProtocolTest {

    @Test
    fun frameRoundTrip() {
        val buf = ByteArrayOutputStream()
        val payload = ByteArray(1000) { it.toByte() }
        Protocol.writeMessage(DataOutputStream(buf), Protocol.MSG_FRAME, 90,
            Protocol.FLAG_RECORDING or Protocol.FLAG_AUDIO, 123456L, 7000L, 42, payload)
        Protocol.writeMessage(DataOutputStream(buf), Protocol.MSG_STATUS, 0, 0, 5L, 0L, -1, null)

        val input = DataInputStream(ByteArrayInputStream(buf.toByteArray()))
        val h = Protocol.readHeader(input)
        assertEquals(Protocol.MSG_FRAME, h.type)
        assertEquals(90, h.rotation)
        assertEquals(Protocol.FLAG_RECORDING or Protocol.FLAG_AUDIO, h.flags)
        assertEquals(123456L, h.sentAtMs)
        assertEquals(7000L, h.recordingMs)
        assertEquals(42, h.rttMs)
        val got = ByteArray(h.payloadLength).also { input.readFully(it) }
        assertArrayEquals(payload, got)

        val s = Protocol.readHeader(input)
        assertEquals(Protocol.MSG_STATUS, s.type)
        assertEquals(0, s.payloadLength)
        assertEquals(-1, s.rttMs)
    }

    @Test
    fun rejectsForeignData() {
        val input = DataInputStream(ByteArrayInputStream("GET / HTTP/1.1\r\n\r\n".toByteArray() + ByteArray(40)))
        assertThrows(IOException::class.java) { Protocol.readHeader(input) }
    }

    @Test
    fun formatsDuration() {
        assertEquals("00:05", NetUtils.formatDuration(5_400))
        assertEquals("02:03", NetUtils.formatDuration(123_000))
        assertEquals("1:00:01", NetUtils.formatDuration(3_601_000))
    }

    @Test
    fun audioRoundTrip() {
        val buf = ByteArrayOutputStream()
        val pcm = ByteArray(3840) { (it % 251).toByte() }
        Protocol.writeAudio(DataOutputStream(buf), Protocol.FLAG_PC_RECORDING or Protocol.FLAG_AUDIO,
            48000, 1_234_567_890L, 999L, 0L, 25, pcm)

        val input = DataInputStream(ByteArrayInputStream(buf.toByteArray()))
        val h = Protocol.readHeader(input)
        assertEquals(Protocol.MSG_AUDIO, h.type)
        assertEquals(48000, h.rotation)
        assertEquals(Protocol.FLAG_PC_RECORDING or Protocol.FLAG_AUDIO, h.flags)
        assertEquals(8 + pcm.size, h.payloadLength)
        assertEquals(1_234_567_890L, input.readLong())
        val got = ByteArray(pcm.size).also { input.readFully(it) }
        assertArrayEquals(pcm, got)
    }

    @Test
    fun videoRoundTrip() {
        val buf = ByteArrayOutputStream()
        val data = byteArrayOf(0, 0, 0, 1, 0x65, 1, 2, 3)
        val fl = Protocol.VIDEO_KEY or Protocol.VIDEO_HEVC
        Protocol.writeVideo(DataOutputStream(buf), Protocol.FLAG_PC_VIDEO, 90, 5L, 0L, -1,
            9_876_543_210L, fl, 1920, 1080, data)

        val input = DataInputStream(ByteArrayInputStream(buf.toByteArray()))
        val h = Protocol.readHeader(input)
        assertEquals(Protocol.MSG_VIDEO, h.type)
        assertEquals(90, h.rotation)
        assertEquals(Protocol.FLAG_PC_VIDEO, h.flags)
        assertEquals(20 + data.size, h.payloadLength)
        assertEquals(9_876_543_210L, input.readLong())
        assertEquals(fl, input.readInt())
        assertEquals(1920, input.readInt())
        assertEquals(1080, input.readInt())
        val got = ByteArray(data.size).also { input.readFully(it) }
        assertArrayEquals(data, got)
    }

    @Test
    fun pcRecordValuePacksActionHeightCodec() {
        // Так значение собирает программа на компьютере: 1 + 1080 * 256 + 1 * 2^24.
        val v = Protocol.pcRecordValue(1, 1080, Protocol.PC_CODEC_HEVC)
        assertEquals(1L + 1080L * 256 + (1L shl 24), v)
        assertEquals(1, Protocol.pcAction(v))
        assertEquals(1080, Protocol.pcHeight(v))
        assertEquals(Protocol.PC_CODEC_HEVC, Protocol.pcCodec(v))
        // Старый компьютер присылает просто 1 и 2: высота 0 — запись из кадров JPEG.
        assertEquals(0, Protocol.pcHeight(1L))
        assertEquals(Protocol.PC_CODEC_H264, Protocol.pcCodec(2L))
        assertEquals(2, Protocol.pcAction(Protocol.pcRecordValue(2, 720, Protocol.PC_CODEC_H264)))
    }

    @Test
    fun flagsAreDistinctBits() {
        val all = listOf(
            Protocol.FLAG_RECORDING, Protocol.FLAG_AUDIO, Protocol.FLAG_FALLBACK, Protocol.FLAG_TORCH,
            Protocol.FLAG_HAS_FLASH, Protocol.FLAG_RECORDING_STARTING, Protocol.FLAG_ORIENTATION_MISMATCH,
            Protocol.FLAG_REMOTE, Protocol.FLAG_PC_RECORDING, Protocol.FLAG_PC_STARTING, Protocol.FLAG_CAMERA_READY,
            Protocol.FLAG_H264, Protocol.FLAG_PC_VIDEO, Protocol.FLAG_HEVC, Protocol.FLAG_OVERLAY, Protocol.FLAG_SAVING,
            Protocol.FLAG_PC_RESUME,
        )
        assertEquals(all.size, all.toSet().size)
        all.forEach { assertEquals("single bit: $it", 1, Integer.bitCount(it)) }
        assertEquals(0, all.reduce { a, b -> a and b })
    }

    @Test
    fun messageTypesAreDistinct() {
        val all = listOf(
            Protocol.MSG_FRAME, Protocol.MSG_STATUS, Protocol.MSG_AUDIO, Protocol.MSG_VIDEO, Protocol.MSG_OVERLAY,
            Protocol.MSG_OVERLAY_LOGO, Protocol.MSG_OVERLAY_FONT, Protocol.MSG_INFO, Protocol.MSG_NOTICE,
            Protocol.MSG_ACK, Protocol.MSG_PING, Protocol.MSG_TORCH, Protocol.MSG_PHONE_RECORD, Protocol.MSG_PC_RECORD,
            Protocol.MSG_OVERLAY_GET, Protocol.MSG_OVERLAY_SET, Protocol.MSG_OVERLAY_LOGO_SET,
            Protocol.MSG_OVERLAY_FONT_SET, Protocol.MSG_ZOOM, Protocol.MSG_PC_RESUME,
        )
        assertEquals(all.size, all.toSet().size)
        // Начать разговор можно любой командой зрителя, но не сообщением телефона и не запросом браузера.
        for (t in listOf(Protocol.MSG_PING, Protocol.MSG_ACK, Protocol.MSG_ZOOM)) assertTrue(t in Protocol.VIEWER_TYPES)
        for (t in listOf(Protocol.MSG_FRAME, Protocol.MSG_NOTICE, 0x47455420)) assertFalse(t in Protocol.VIEWER_TYPES)
    }

    @Test
    fun mobileAndVpnAddressesAreNotOffered() {
        // По адресам мобильной сети и VPN планшет и компьютер подключиться не смогут.
        for (n in listOf("rmnet_data0", "ccmni1", "v4-rmnet_data2", "clat4", "tun0", "ppp0", "dummy0", "ipsec12"))
            assertFalse(n, NetUtils.isLocalNetwork(n, "10.1.2.3"))
        assertFalse(NetUtils.isLocalNetwork("wlan0", "192.0.0.4")) // служебный адрес IPv6-сетей оператора
        for (n in listOf("wlan0", "swlan0", "ap0", "eth0", "rndis0", "usb0", "softap0", "bt-pan"))
            assertTrue(n, NetUtils.isLocalNetwork(n, "192.168.43.1"))
    }
}
