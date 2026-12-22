package com.example.videostreamdevice

import android.graphics.Bitmap
import android.graphics.ImageFormat
import android.graphics.Rect
import android.graphics.YuvImage
import androidx.camera.core.ImageProxy
import java.io.ByteArrayOutputStream

/**
 * Превращает кадры камеры в JPEG. Используется встроенный в Android
 * аппаратно-независимый кодер YuvImage.compressToJpeg — без сторонних библиотек.
 * Объект не потокобезопасен: используйте один экземпляр на поток.
 */
class FrameEncoder(quality: Int = 70) {
    /** Качество JPEG (0–100); можно менять на ходу из другого потока. */
    @Volatile var quality: Int = quality
    private var nv21: ByteArray = ByteArray(0)
    private var yArr: ByteArray = ByteArray(0)
    private var uArr: ByteArray = ByteArray(0)
    private var vArr: ByteArray = ByteArray(0)
    private val jpegOut = ByteArrayOutputStream(256 * 1024)

    /**
     * YUV_420_888 (ImageAnalysis) -> JPEG. Учитывает rowStride/pixelStride любой камеры.
     * [downscale] = 2 — уменьшить вдвое по каждой стороне (картинка для окна во время записи в Full HD).
     */
    fun encode(image: ImageProxy, downscale: Int = 1): ByteArray {
        val d = if (downscale >= 2) 2 else 1
        val w = (image.width / d) and 1.inv() // чётные размеры для NV21
        val h = (image.height / d) and 1.inv()
        val ySize = w * h
        val total = ySize + ySize / 2
        if (nv21.size != total) nv21 = ByteArray(total)

        val yPlane = image.planes[0]
        val uPlane = image.planes[1]
        val vPlane = image.planes[2]

        // Яркость (Y). pixelStride для Y всегда 1.
        val yBuf = yPlane.buffer
        val yRow = yPlane.rowStride
        var pos = 0
        if (d == 1) {
            for (row in 0 until h) {
                yBuf.position(row * yRow)
                yBuf.get(nv21, pos, w)
                pos += w
            }
        } else {
            yBuf.rewind()
            val n = yBuf.remaining()
            if (yArr.size < n) yArr = ByteArray(n)
            yBuf.get(yArr, 0, n)
            for (row in 0 until h) {
                var si = row * d * yRow
                for (col in 0 until w) { nv21[pos++] = yArr[si]; si += d }
            }
        }
        yBuf.rewind()

        // Цвет: NV21 хранит пары V,U. Плоскости — сначала целиком в массивы (так быстрее).
        val uBuf = uPlane.buffer
        val vBuf = vPlane.buffer
        uBuf.rewind(); vBuf.rewind()
        val uLen = uBuf.remaining()
        val vLen = vBuf.remaining()
        if (uArr.size < uLen) uArr = ByteArray(uLen)
        if (vArr.size < vLen) vArr = ByteArray(vLen)
        uBuf.get(uArr, 0, uLen); uBuf.rewind()
        vBuf.get(vArr, 0, vLen); vBuf.rewind()
        val uRow = uPlane.rowStride
        val vRow = vPlane.rowStride
        val uStep = uPlane.pixelStride * d
        val vStep = vPlane.pixelStride * d
        val cw = w / 2
        val ch = h / 2
        for (row in 0 until ch) {
            var ui = row * d * uRow
            var vi = row * d * vRow
            for (col in 0 until cw) {
                nv21[pos++] = vArr[vi]
                nv21[pos++] = uArr[ui]
                ui += uStep
                vi += vStep
            }
        }

        jpegOut.reset()
        YuvImage(nv21, ImageFormat.NV21, w, h, null).compressToJpeg(Rect(0, 0, w, h), quality, jpegOut)
        return jpegOut.toByteArray()
    }

    /** Резервный режим: готовый Bitmap (снимок экрана предпросмотра) -> JPEG. */
    fun encode(bitmap: Bitmap): ByteArray {
        jpegOut.reset()
        bitmap.compress(Bitmap.CompressFormat.JPEG, quality, jpegOut)
        return jpegOut.toByteArray()
    }
}
