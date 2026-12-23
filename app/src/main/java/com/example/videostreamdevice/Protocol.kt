package com.example.videostreamdevice

import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.net.Inet4Address
import java.net.NetworkInterface

/**
 * Простой протокол поверх TCP (версия 2, совместима с версией 1).
 *
 * Телефон -> зритель (планшет или компьютер):
 *   int  MAGIC
 *   int  type            MSG_FRAME, MSG_STATUS, MSG_AUDIO, MSG_VIDEO, MSG_OVERLAY*, MSG_INFO или MSG_NOTICE
 *   int  rotation        MSG_FRAME: на сколько градусов по часовой повернуть JPEG, чтобы он стал
 *                        таким, как в записи; MSG_AUDIO: частота дискретизации, Гц
 *   int  flags           FLAG_*
 *   long sentAtMs        MSG_FRAME: время съёмки кадра (часы телефона, elapsedRealtime, мс),
 *                        возвращается в ACK; остальные сообщения: время отправки
 *   long recordingMs     длительность текущей записи на телефоне
 *   int  rttMs           последняя измеренная задержка «съёмка → показ у зрителя» (-1, если неизвестно)
 *   int  payloadLength   длина данных
 *   byte[payloadLength]  MSG_FRAME: JPEG; MSG_AUDIO: long время первого отсчёта (мкс, часы телефона)
 *                        + PCM 16 бит моно little-endian
 *
 * Зритель -> телефон:
 *   int  type            MSG_ACK, MSG_PING или команда (MSG_TORCH, MSG_PHONE_RECORD, MSG_PC_RECORD, MSG_OVERLAY_*)
 *   long value           ACK: sentAtMs подтверждаемого кадра; команды: см. ниже
 *   byte[value]          только у MSG_OVERLAY_SET, MSG_OVERLAY_LOGO_SET, MSG_OVERLAY_FONT_SET: данные
 *
 * Команды зритель посылает, только если телефон выставил FLAG_REMOTE (надписи — FLAG_OVERLAY):
 * телефон старой версии таких сообщений не знает.
 *
 * Надписи (приложение 0.7+): зритель присылает MSG_OVERLAY_GET — с этого момента телефон присылает ему
 * MSG_OVERLAY (настройки и список шрифтов в JSON) при каждом изменении, а также логотип (MSG_OVERLAY_LOGO)
 * и свой шрифт (MSG_OVERLAY_FONT). Планшет надписи не запрашивает и таких сообщений не получает.
 *
 * Первым говорит зритель: пока от него не пришло ни одного сообщения протокола (обычно MSG_PING), телефон ничего ему
 * не передаёт. Незнакомому зрителю телефон (приложение 0.9+) сначала сообщает только FLAG_HELLO и FLAG_GUEST, а картинку
 * показывает и команды выполняет, когда человек разрешил подключение (см. [ViewerAccess]).
 *
 * Зрителей может быть несколько (приложение 0.8+), например планшет и компьютер одновременно: каждый
 * получает картинку в своём темпе. Звук и сжатое видео записи идут только тому, кто её попросил.
 *
 * Сведения о телефоне (MSG_INFO) и пояснения (MSG_NOTICE) появились в версии 0.8; более старые
 * зрители пропускают их, как и любые незнакомые сообщения.
 *
 * Телефон держит у каждого зрителя не более MAX_IN_FLIGHT неподтверждённых кадров. Если сеть
 * или зритель не успевают, лишние кадры просто не отправляются: картинка
 * становится реже, но задержка не накапливается. Звук не пропускается.
 */
object Protocol {
    const val PORT = 8765
    const val SERVICE_TYPE = "_vsdcam._tcp."
    const val MAGIC = 0x56534431 // "VSD1"

    const val MSG_FRAME = 1
    const val MSG_STATUS = 2
    const val MSG_AUDIO = 4
    /** Сжатое видео (H.264 или H.265) для записи на компьютер. rotation — поворот по часовой для
     *  «прямого» кадра; payload: long ptsUs, int frameFlags (VIDEO_*), int width, int height,
     *  затем сжатые данные в формате Annex-B (со стартовыми кодами). */
    const val MSG_VIDEO = 5
    const val VIDEO_KEY = 1
    const val VIDEO_CONFIG = 2
    /** Данные сжаты в H.265 (HEVC), иначе — в H.264. */
    const val VIDEO_HEVC = 4
    /** Запись остановлена, и всё снятое уже отправлено (данных в сообщении нет). */
    const val VIDEO_END = 8
    /** Надписи: JSON (UTF-8) — настройки, шрифты, сведения о логотипе. */
    const val MSG_OVERLAY = 6
    /** Логотип (PNG) для окна на компьютере; пустые данные — логотипа нет. */
    const val MSG_OVERLAY_LOGO = 7
    /** Свой шрифт: int длина имени, имя (UTF-8), файл шрифта; пустые данные — шрифта нет. */
    const val MSG_OVERLAY_FONT = 8
    /** Сведения о телефоне (JSON, UTF-8): заряд, свободное место, увеличение. См. [PhoneInfo]. */
    const val MSG_INFO = 9
    /** Пояснение для зрителя (UTF-8), почему его команда не выполнена: «Камера ещё не готова.» */
    const val MSG_NOTICE = 30

    const val MSG_ACK = 10
    const val MSG_PING = 11
    /** value: 1 — включить подсветку, 0 — выключить. */
    const val MSG_TORCH = 12
    /** value: 1 — начать запись в память телефона, 0 — остановить. */
    const val MSG_PHONE_RECORD = 13
    /** value: биты 0–7 — действие (1 — начать запись на компьютер со звуковым сигналом,
     *  2 — продолжить после переподключения без сигнала, 0 — остановить); биты 8–23 — высота
     *  кадра для записи сжатым видео (720 или 1080; 0 — старый компьютер: запись из кадров JPEG);
     *  биты 24–31 — сжатие: PC_CODEC_H264 или PC_CODEC_HEVC. См. [pcRecordValue]. */
    const val MSG_PC_RECORD = 14
    const val PC_CODEC_H264 = 0
    const val PC_CODEC_HEVC = 1
    /** Присылать надписи. value: бит 0 — присылать (0 — перестать); бит 1 — открыта панель надписей:
     *  бегущая строка всё время видна на картинке для зрителя (в запись это не попадает). */
    const val MSG_OVERLAY_GET = 15
    /** Новые настройки надписей: value — длина JSON, затем JSON (как в MSG_OVERLAY.settings). */
    const val MSG_OVERLAY_SET = 16
    /** Новый логотип: value — длина файла картинки (0 — убрать логотип), затем сам файл. */
    const val MSG_OVERLAY_LOGO_SET = 17
    /** Свой шрифт: value — длина данных (0 — удалить), затем int длина имени, имя (UTF-8), файл шрифта. */
    const val MSG_OVERLAY_FONT_SET = 18
    /** Увеличение камеры: value — кратность × 100 (200 — двукратное). Телефон 0.8+ сообщает возможные
     *  и текущее значения в MSG_INFO; телефон старой версии команду пропускает. */
    const val MSG_ZOOM = 19
    /** Перед «продолжить запись» (MSG_PC_RECORD, действие 2): value — время (ptsUs) последнего кадра видео,
     *  который уже есть у компьютера. Телефон с FLAG_PC_RESUME дошлёт всё, что снял после него. */
    const val MSG_PC_RESUME = 20
    /** Зритель представляется: value — длина данных, данные — строки UTF-8: номер устройства (случайный, но всегда один и
     *  тот же), название для человека и, если телефон только что считал с экрана зрителя QR-код, ключ из него (см. QrPair).
     *  Посылается один раз, когда телефон выставил FLAG_HELLO (приложение 0.9+): более старый телефон принял бы данные за
     *  следующие сообщения. */
    const val MSG_HELLO = 21
    const val MAX_HELLO = 4 * 1024
    /** Все сообщения зрителя (с запасом для новых версий): с другого «разговор» с телефоном не начинается. */
    val VIEWER_TYPES = MSG_ACK..29
    /** Наибольший размер данных от зрителя (логотип, шрифт). */
    const val MAX_UPLOAD = 25 * 1024 * 1024
    /** Наибольший размер настроек надписей (JSON). */
    const val MAX_SETTINGS = 1024 * 1024

    const val FLAG_RECORDING = 1
    const val FLAG_AUDIO = 2
    const val FLAG_FALLBACK = 4
    const val FLAG_TORCH = 8
    const val FLAG_HAS_FLASH = 16
    /** Нажата «Начать запись»: звучит сигнал, через полсекунды запись начнётся. */
    const val FLAG_RECORDING_STARTING = 32
    /** Телефон держат не так, как в начале записи: в видео кадр будет повёрнут. */
    const val FLAG_ORIENTATION_MISMATCH = 64
    /** Телефон понимает команды MSG_TORCH, MSG_PHONE_RECORD, MSG_PC_RECORD. */
    const val FLAG_REMOTE = 128
    /** Идёт запись на компьютер: телефон передаёт звук микрофона и кадры лучшего качества. */
    const val FLAG_PC_RECORDING = 256
    const val FLAG_PC_STARTING = 512
    /** Камера открыта, можно начинать запись. */
    const val FLAG_CAMERA_READY = 1024
    /** Телефон умеет записывать на компьютер сжатым видео H.264 (720p или Full HD). */
    const val FLAG_H264 = 2048
    /** Идёт запись на компьютер сжатым видео (MSG_VIDEO), а не из кадров JPEG. */
    const val FLAG_PC_VIDEO = 4096
    /** У телефона есть аппаратный кодировщик H.265 (HEVC): можно записывать меньшие файлы. */
    const val FLAG_HEVC = 8192
    /** Телефон понимает MSG_OVERLAY_* (надписи можно настраивать с компьютера). */
    const val FLAG_OVERLAY = 16384
    /** Запись в память телефона остановлена, файл дописывается (FLAG_RECORDING пока тоже выставлен). */
    const val FLAG_SAVING = 32768
    /** Обрыв связи не прерывает запись на компьютер: телефон снимает дальше и досылает снятое
     *  (MSG_PC_RESUME), а конец записи отмечает VIDEO_END. */
    const val FLAG_PC_RESUME = 65536
    /** Компьютер, на который идёт запись, пропал из сети: телефон продолжает снимать и ждёт его. */
    const val FLAG_PC_WAITING = 131072
    /** Телефон ждёт, что зритель представится (MSG_HELLO). */
    const val FLAG_HELLO = 262144
    /** Зритель ещё не допущен: картинки не будет, команды не выполняются. */
    const val FLAG_GUEST = 524288
    /** Вместе с FLAG_GUEST: на экране телефона появился вопрос, разрешить ли подключение. */
    const val FLAG_ASKING = 1048576
    /** Вместе с FLAG_GUEST: на телефоне ответили «Отклонить». */
    const val FLAG_DENIED = 2097152

    const val MAX_IN_FLIGHT = 2
    const val MAX_PAYLOAD = 8 * 1024 * 1024

    /** Если от собеседника нет ни одного байта столько времени — связь считается потерянной. */
    const val READ_TIMEOUT_MS = 4000
    const val HEARTBEAT_MS = 1000L

    /** Значение команды MSG_PC_RECORD. */
    fun pcRecordValue(action: Int, height: Int, codec: Int): Long =
        (action.toLong() and 0xFF) or ((height.toLong() and 0xFFFF) shl 8) or ((codec.toLong() and 0xFF) shl 24)
    fun pcAction(value: Long): Int = (value and 0xFF).toInt()
    fun pcHeight(value: Long): Int = ((value shr 8) and 0xFFFF).toInt()
    fun pcCodec(value: Long): Int = ((value shr 24) and 0xFF).toInt()

    class Header(
        val type: Int,
        val rotation: Int,
        val flags: Int,
        val sentAtMs: Long,
        val recordingMs: Long,
        val rttMs: Int,
        val payloadLength: Int,
    )

    fun writeMessage(
        out: DataOutputStream, type: Int, rotation: Int, flags: Int,
        sentAtMs: Long, recordingMs: Long, rttMs: Int, payload: ByteArray?,
    ) {
        writeHeader(out, type, rotation, flags, sentAtMs, recordingMs, rttMs, payload?.size ?: 0)
        if (payload != null) out.write(payload)
        out.flush()
    }

    /** Кусок звука: [captureTimeUs] + PCM. */
    fun writeAudio(
        out: DataOutputStream, flags: Int, sampleRate: Int, captureTimeUs: Long,
        nowMs: Long, recordingMs: Long, rttMs: Int, pcm: ByteArray,
    ) {
        writeHeader(out, MSG_AUDIO, sampleRate, flags, nowMs, recordingMs, rttMs, 8 + pcm.size)
        out.writeLong(captureTimeUs)
        out.write(pcm)
        out.flush()
    }

    /** Кусок сжатого видео (кадр или параметры кодека). */
    fun writeVideo(
        out: DataOutputStream, flags: Int, rotation: Int, nowMs: Long, recordingMs: Long, rttMs: Int,
        ptsUs: Long, frameFlags: Int, width: Int, height: Int, data: ByteArray,
    ) {
        writeHeader(out, MSG_VIDEO, rotation, flags, nowMs, recordingMs, rttMs, 20 + data.size)
        out.writeLong(ptsUs)
        out.writeInt(frameFlags)
        out.writeInt(width)
        out.writeInt(height)
        out.write(data)
        out.flush()
    }

    private fun writeHeader(
        out: DataOutputStream, type: Int, rotation: Int, flags: Int,
        sentAtMs: Long, recordingMs: Long, rttMs: Int, payloadLength: Int,
    ) {
        out.writeInt(MAGIC)
        out.writeInt(type)
        out.writeInt(rotation)
        out.writeInt(flags)
        out.writeLong(sentAtMs)
        out.writeLong(recordingMs)
        out.writeInt(rttMs)
        out.writeInt(payloadLength)
    }

    /** Собеседник говорит не на нашем протоколе. */
    class FormatException(message: String) : IOException(message)

    fun readHeader(input: DataInputStream): Header {
        val magic = input.readInt()
        if (magic != MAGIC) throw FormatException("Неверный формат данных (это не наше приложение?)")
        val h = Header(
            type = input.readInt(),
            rotation = input.readInt(),
            flags = input.readInt(),
            sentAtMs = input.readLong(),
            recordingMs = input.readLong(),
            rttMs = input.readInt(),
            payloadLength = input.readInt(),
        )
        if (h.payloadLength < 0 || h.payloadLength > MAX_PAYLOAD) {
            throw FormatException("Некорректный размер кадра: ${h.payloadLength}")
        }
        return h
    }
}

object NetUtils {
    /** IPv4-адреса устройства в локальной сети (Wi-Fi, точка доступа, кабель), самые вероятные — первыми. */
    fun localIpv4Addresses(): List<String> = try {
        NetworkInterface.getNetworkInterfaces().toList()
            .filter { it.isUp && !it.isLoopback }
            .flatMap { nif -> nif.inetAddresses.toList().filterIsInstance<Inet4Address>().map { nif.name to (it.hostAddress ?: "") } }
            .filter { (name, address) -> isLocalNetwork(name, address) }
            .sortedBy { (name, _) -> if (name.startsWith("wlan") || name.startsWith("swlan") || name.startsWith("ap")) 0 else 1 }
            .map { it.second }
            .distinct()
    } catch (e: Exception) {
        emptyList()
    }

    /** Мобильный интернет, VPN и служебные интерфейсы: по их адресам планшет и компьютер не подключатся. */
    private val FOREIGN = Regex("rmnet|ccmni|^(v4-|clat|pdp|seth|tun|ppp|ipsec|dummy|lo$)")

    fun isLocalNetwork(interfaceName: String, address: String): Boolean =
        address.isNotEmpty() && !FOREIGN.containsMatchIn(interfaceName) && !address.startsWith("192.0.0.")

    fun formatDuration(ms: Long): String {
        val totalSec = ms / 1000
        val h = totalSec / 3600
        val m = (totalSec % 3600) / 60
        val s = totalSec % 60
        return if (h > 0) "%d:%02d:%02d".format(h, m, s) else "%02d:%02d".format(m, s)
    }
}
