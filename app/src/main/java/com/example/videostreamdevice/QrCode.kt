package com.example.videostreamdevice

import android.graphics.Bitmap
import android.graphics.Color
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.EncodeHintType
import com.google.zxing.LuminanceSource
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.GlobalHistogramBinarizer
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel

/** Ищет на картинке QR-код, как бы он ни был повёрнут (библиотека ZXing). Не потокобезопасен. */
class QrReader {
    private val reader = QRCodeReader()
    private val hints = mapOf(DecodeHintType.TRY_HARDER to true)

    /** Кадр камеры: [luma] — яркость точек, по [stride] в строке (сама картинка — первые [width]). @return текст кода или null */
    fun read(luma: ByteArray, stride: Int, width: Int, height: Int): String? =
        read(PlanarYUVLuminanceSource(luma, stride, height, 0, 0, width, height, false))

    /** Снимок экрана: точки ARGB, строка за строкой. */
    fun read(pixels: IntArray, width: Int, height: Int): String? = read(RGBLuminanceSource(width, height, pixels))

    /** Отделяем чёрное от белого двумя способами: первый терпит неровный свет, второй надёжнее, когда код повёрнут наискось. */
    private fun read(source: LuminanceSource): String? =
        sequenceOf(HybridBinarizer(source), GlobalHistogramBinarizer(source)).firstNotNullOfOrNull {
            try { reader.decode(BinaryBitmap(it), hints).text } catch (_: ReaderException) { null }
        }
}

/** Рисунок QR-кода вместе с белым полем: строки, true — чёрная клетка. */
fun qrGrid(text: String): List<BooleanArray> {
    val m = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 0, 0,
        mapOf(EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.M, EncodeHintType.MARGIN to 4))
    return List(m.height) { y -> BooleanArray(m.width) { x -> m[x, y] } }
}

/** Картинка с QR-кодом; сторона — не больше [size] точек: клетки одинаковые, без размытых краёв. */
fun qrBitmap(text: String, size: Int): Bitmap {
    val grid = qrGrid(text)
    val cell = (size / grid.size).coerceAtLeast(1)
    val side = grid.size * cell
    val pixels = IntArray(side * side) { if (grid[it / side / cell][it % side / cell]) Color.BLACK else Color.WHITE }
    return Bitmap.createBitmap(pixels, side, side, Bitmap.Config.RGB_565)
}
