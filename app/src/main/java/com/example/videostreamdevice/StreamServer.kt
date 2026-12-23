package com.example.videostreamdevice

import android.os.SystemClock
import android.util.Log
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.EOFException
import java.io.IOException
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import kotlin.math.min

/**
 * TCP-сервер на телефоне. Обслуживает нескольких зрителей сразу (планшет и компьютер), каждого —
 * в своём темпе: медленный зритель получает меньше кадров и не задерживает остальных.
 *
 * Зритель, который потерял связь и подключился заново, сменяет своё старое «зависшее»
 * подключение: у одного устройства — одно подключение. Посторонняя программа, которая
 * просто открыла порт, зрителем не становится и никому не мешает: сначала нужно прислать
 * сообщение нашего протокола (планшет и компьютер сразу присылают MSG_PING).
 *
 * Незнакомое устройство сначала — гость: ему ничего не показывают и команд от него не выполняют, пока человек
 * не разрешит подключение ([Listener.onGuestAsks], [allowGuest], [denyGuest]).
 *
 * Звук и сжатое видео для записи получает только тот, кто её попросил (см. [startRecording]). Если он
 * потерял связь, они копятся в [RecordingQueue] до его возвращения.
 *
 * Сервер полностью независим от записи видео на телефоне: что бы ни происходило
 * с сетью, запись в память телефона продолжается.
 */
class StreamServer(
    private val listener: Listener,
    private val port: Int = Protocol.PORT,
    /** Кому можно смотреть; null — всем. */
    private val access: ViewerAccess? = null,
    /** Часы (мс); в тестах — свои. */
    private val clock: () -> Long = { SystemClock.elapsedRealtime() },
) {

    /** Вызывается из фоновых потоков; о появлении и уходе зрителей — строго по порядку. */
    interface Listener {
        /** Зритель подключился. Приходит раньше любых его команд. */
        fun onViewerConnected(viewer: Int, address: String)
        /** Зритель отключился или его сменило новое подключение с того же устройства. */
        fun onViewerGone(viewer: Int)
        fun onServerError(message: String)
        /** Сервер снова работает после ошибки. */
        fun onServerReady()
        /** Команда от зрителя: MSG_TORCH, MSG_PHONE_RECORD, MSG_PC_RECORD или MSG_ZOOM. */
        fun onCommand(viewer: Int, type: Int, value: Long)
        /** Продолжить видео можно только с ключевого кадра (очередь переполнилась, компьютер вернулся): нужен новый. */
        fun onVideoOverflow()
        /** Зритель попросил присылать надписи (MSG_OVERLAY_GET); fresh — только что подписался. */
        fun onOverlayGet(value: Long, fresh: Boolean)
        /** От зрителя пришли настройки, логотип или шрифт (MSG_OVERLAY_*_SET). */
        fun onOverlayUpload(type: Int, data: ByteArray)
        /** Подключается незнакомое устройство: решает человек, ответ — [allowGuest] или [denyGuest]. */
        fun onGuestAsks(guest: Guest)
        /** Спрашивать об этом госте больше незачем: он отключился или его узнали. */
        fun onGuestGone(id: Int)
        /** Подключился монитор, которого звали по QR-коду ([invite]). */
        fun onInvitedCame(name: String)
    }

    /** @param name пусто — программа старой версии, своего названия она не сообщает */
    class Guest(val id: Int, val address: String, val name: String)

    /** Сведения о зрителе для экрана телефона. */
    class Viewer(val id: Int, val address: String, val name: String, val framesShown: Int, val latencyMs: Int)

    /** Флаги состояния. При изменении зрители узнают о нём сразу, не дожидаясь кадра. */
    @Volatile var flags: Int = 0
        set(value) {
            if (field != value) {
                field = value
                for (s in sessions) s.wake()
            }
        }
    @Volatile var recordingMs: Long = 0

    private val sessionLock = Any()
    /** Подключённые зрители, от старых к новым. Список не меняется, а заменяется целиком (под [sessionLock]). */
    @Volatile private var sessions: List<ClientSession> = emptyList()
    /** Подключились, но пока не допущены (под [sessionLock]). */
    private var guests: List<ClientSession> = emptyList()
    /** Кому идут звук и сжатое видео записи на компьютер. */
    @Volatile private var recorder: ClientSession? = null
    private val recording = RecordingQueue()
    /** Текущий запуск сервера; null — остановлен. */
    private var acceptor: Acceptor? = null
    private val nextId = AtomicInteger(1)
    /** Последние сведения о телефоне (MSG_INFO): новый зритель получает их сразу. */
    @Volatile private var info: ByteArray? = null

    fun start() {
        synchronized(sessionLock) {
            if (acceptor != null) return
            acceptor = Acceptor().also { it.start() }
        }
    }

    fun stop() {
        val old = synchronized(sessionLock) {
            acceptor?.close()
            acceptor = null
            recorder = null
            recording.clear()
            (sessions + guests).also { sessions = emptyList(); guests = emptyList() }
        }
        for (s in old) s.close()
    }

    val hasClient: Boolean get() = sessions.isNotEmpty()

    /** Стоит ли кодировать новый кадр: есть зритель, который успевает его показать. */
    fun wantsFrame(): Boolean {
        // Видео записи ждёт сети — картинку для окон передаём пореже: запись важнее. (Если оно ждёт не сети,
        // а возвращения компьютера, сеть свободна.)
        if (recorder != null && recording.videoBytes > BUSY_BYTES && clock() - frameOfferedAt < BUSY_FRAME_INTERVAL_MS) return false
        return sessions.any { it.canAcceptFrame() }
    }
    @Volatile private var frameOfferedAt = 0L

    fun offerFrame(jpeg: ByteArray, rotation: Int, captureTimeMs: Long) {
        frameOfferedAt = clock()
        for (s in sessions) if (s.canAcceptFrame()) s.offer(jpeg, rotation, captureTimeMs)
    }

    /** Начать запись на компьютер: звук и видео пойдут зрителю [viewer]. @return номер записи; 0 — зрителя уже нет. */
    fun startRecording(viewer: Int): Int = synchronized(sessionLock) {
        val s = sessions.firstOrNull { it.id == viewer } ?: return 0
        val id = recording.open()
        recorder = s
        recording.attach(s)
        id
    }

    /** Продолжить запись после переподключения: сначала — то, что компьютер не успел получить. */
    fun resumeRecording(viewer: Int): Boolean {
        val exact = synchronized(sessionLock) {
            val s = sessions.firstOrNull { it.id == viewer } ?: return false
            if (!recording.canResume) return false
            recorder = s
            recording.attach(s, s.receivedUs).also { s.wake() }
        }
        if (!exact) listener.onVideoOverflow() // ждать следующего ключевого кадра незачем — просим сразу
        return true
    }

    /** У зрителя [viewer] уже есть часть нынешней записи: это тот же компьютер, просто с новым подключением. */
    fun hasPartOfRecording(viewer: Int): Boolean = sessions.any { it.id == viewer && recording.covers(it.receivedUs) }

    /**
     * Запись [id] остановлена. Снятое, но ещё не отправленное досылается, затем приходит отметка конца.
     * [keep] — компьютер сейчас без связи: остаток ждёт его до [dropRecording].
     */
    fun finishRecording(id: Int, keep: Boolean = false) {
        recording.finish(id, keep)
        recorder?.wake()
    }

    /** Остаток записи больше не нужен: компьютер его получил или не вернулся. */
    fun dropRecording() = recording.clear()

    /** Компьютер на связи и ещё не всё забрал. */
    val delivering: Boolean get() = recorder != null && recording.videoBytes > 0

    /** Сколько сжатого видео ждёт отправки, байт. */
    val recordingBacklog: Long get() = recording.videoBytes

    fun offerAudio(captureTimeUs: Long, sampleRate: Int, pcm: ByteArray) {
        recording.offerAudio(RecordingQueue.Audio(captureTimeUs, sampleRate, pcm))
        recorder?.wake()
    }

    /** Сжатое видео записи [id]: не пропускается, пока хватает памяти. */
    fun offerVideo(id: Int, ptsUs: Long, frameFlags: Int, width: Int, height: Int, rotation: Int, data: ByteArray) {
        val ok = recording.offerVideo(id, RecordingQueue.Video(ptsUs, frameFlags, width, height, rotation, data))
        recorder?.wake()
        if (!ok) listener.onVideoOverflow()
    }

    /** Надписи для окна на компьютере (только зрителям, которые их попросили). */
    fun offerOverlay(type: Int, data: ByteArray) {
        for (s in sessions) if (s.overlayWanted) s.offerControl(type, data)
    }

    /** Сведения о телефоне (MSG_INFO) — всем зрителям. */
    fun offerInfo(data: ByteArray) {
        info = data
        for (s in sessions) s.offerControl(Protocol.MSG_INFO, data)
    }

    /** Пояснение зрителю [viewer] (0 — всем): почему команда не выполнена или запись прервалась (MSG_NOTICE). */
    fun notice(viewer: Int, text: String) {
        for (s in sessions) if (viewer == 0 || s.id == viewer) s.offerControl(Protocol.MSG_NOTICE, text.toByteArray(Charsets.UTF_8))
    }

    /** Ключ из QR-кода монитора; пусто — никого не зовём. */
    @Volatile private var invitedKey = ""

    /** Телефон считал QR-код с экрана монитора: гостя с этим ключом пускаем без вопроса, один раз. Пустой ключ — больше не ждём. */
    fun invite(key: String) { invitedKey = key }

    /** Человек разрешил подключение: устройство запоминается и сразу становится зрителем. */
    fun allowGuest(id: Int) {
        synchronized(sessionLock) {
            val s = guests.firstOrNull { it.id == id } ?: return
            access?.allow(s.deviceId, s.address, s.name, System.currentTimeMillis())
            admit(s)
        }
    }

    /**
     * Человек отказал. Связь не рвём: иначе устройство подключалось бы снова и снова.
     * @return false — отказывать уже некому: гость ушёл или его успели узнать
     */
    fun denyGuest(id: Int): Boolean = synchronized(sessionLock) {
        val s = guests.firstOrNull { it.id == id } ?: return false
        access?.deny(s.deviceId, s.address)
        s.refuse()
        true
    }

    /** Под [sessionLock]: гость становится зрителем. */
    private fun admit(s: ClientSession) {
        guests = guests.filter { it !== s }
        if (s.asking) listener.onGuestGone(s.id) // представился, когда вопрос о нём уже был на экране
        adopt(s)
        s.wake()
    }

    /** Под [sessionLock]: кто это, теперь известно (или ясно, что программа старой версии и не представится). */
    private fun decide(s: ClientSession) {
        val a = access ?: return
        if (s.allowed && s.deviceId.isNotEmpty()) a.introduce(s.deviceId, s.address, s.name)
        if (s.key.isNotEmpty() && s.key == invitedKey) {
            invitedKey = ""
            a.allow(s.deviceId, s.address, s.name, System.currentTimeMillis())
            listener.onInvitedCame(s.name)
        }
        when {
            s.allowed || guests.none { it === s } -> Unit
            a.knows(s.deviceId) -> admit(s)
            a.isDenied(s.deviceId, s.address) -> s.refuse()
            s.ask() -> listener.onGuestAsks(Guest(s.id, s.address, s.name))
        }
    }

    /** Под [sessionLock]: устройство допущено — оно становится зрителем и сменяет своё прежнее подключение. */
    private fun adopt(s: ClientSession) {
        s.allowed = true
        // Если зрителей слишком много, уходит самый давний, но не ведущий запись.
        val out = sessions.filter { it.sameDevice(s) }.toMutableList()
        val stay = (sessions - out.toSet()).toMutableList()
        while (stay.size >= MAX_VIEWERS) {
            val extra = stay.firstOrNull { it !== recorder } ?: stay.first()
            stay.remove(extra)
            out.add(extra)
        }
        sessions = stay + s
        for (o in out) {
            forgetRecorder(o)
            o.close()
            listener.onViewerGone(o.id)
        }
        info?.let { s.offerControl(Protocol.MSG_INFO, it) }
        listener.onViewerConnected(s.id, s.address)
    }

    /** Кто-то из зрителей попросил присылать надписи. */
    val overlayWanted: Boolean get() = sessions.any { it.overlayWanted }
    /** У кого-то из зрителей открыта панель надписей. */
    val overlayDemo: Boolean get() = sessions.any { it.overlayDemo }

    /** Зрители; число показанных кадров — с прошлого вызова. */
    fun viewers(): List<Viewer> = sessions.map { it.takeStats() }

    /**
     * Один запуск сервера: свой поток и свой сокет. Поэтому быстрые stop() и start() подряд
     * не оставляют двух принимающих потоков и незакрытых подключений.
     */
    private inner class Acceptor {
        @Volatile private var closed = false
        private var serverSocket: ServerSocket? = null
        /** Подключились, но ещё не представились. */
        private val waiting = AtomicInteger(0)

        fun start() {
            thread(name = "vsd-accept", isDaemon = true) { loop() }
        }

        fun close() {
            synchronized(this) {
                closed = true
                try { serverSocket?.close() } catch (_: Exception) {}
            }
        }

        private fun loop() {
            var failed = false
            while (!closed) {
                val ss = ServerSocket()
                try {
                    synchronized(this) { serverSocket = ss }
                    if (closed) return
                    ss.reuseAddress = true
                    ss.bind(InetSocketAddress(port))
                    if (failed) { failed = false; listener.onServerReady() }
                    while (!closed) greet(ss.accept())
                } catch (e: Exception) {
                    if (closed) return
                    failed = true
                    Log.w(TAG, "server error", e)
                    listener.onServerError("Ошибка сервера: ${e.message}. Повтор…")
                } finally {
                    try { ss.close() } catch (_: Exception) {}
                }
                try { Thread.sleep(1000) } catch (_: InterruptedException) { return }
            }
        }

        /** Подключение становится зрителем только после первого сообщения нашего протокола. */
        private fun greet(socket: Socket) {
            if (waiting.incrementAndGet() > MAX_WAITING) {
                waiting.decrementAndGet()
                try { socket.close() } catch (_: Exception) {}
                return
            }
            thread(name = "vsd-hello", isDaemon = true) {
                var adopted = false
                try {
                    socket.tcpNoDelay = true
                    socket.soTimeout = HELLO_TIMEOUT_MS
                    // Небольшой буфер отправки: меньше кадров «застревает» в пути.
                    socket.sendBufferSize = 128 * 1024
                    val input = DataInputStream(BufferedInputStream(socket.getInputStream()))
                    val type = input.readInt()
                    val value = input.readLong()
                    if (type !in Protocol.VIEWER_TYPES) throw IOException("неизвестное сообщение $type")
                    socket.soTimeout = Protocol.READ_TIMEOUT_MS
                    val s = ClientSession(nextId.getAndIncrement(), socket, input)
                    adopted = enter(s)
                    if (adopted) s.start(type, value)
                } catch (e: Exception) {
                    Log.i(TAG, "not a viewer: ${e.message}")
                } finally {
                    waiting.decrementAndGet()
                    if (!adopted) try { socket.close() } catch (_: Exception) {}
                }
            }
        }

        /** Знакомый (по адресу) входит сразу, остальные — сначала гости. */
        private fun enter(s: ClientSession): Boolean {
            synchronized(sessionLock) {
                if (closed) return false
                if (access == null || !access.askNew || access.knowsAddress(s.address)) {
                    adopt(s)
                    return true
                }
                // Гость с того же адреса, скорее всего, подключился заново; а слишком много гостей не бывает.
                val out = guests.filter { it.address == s.address }.ifEmpty { guests.take((guests.size - MAX_GUESTS + 1).coerceAtLeast(0)) }
                guests = guests - out.toSet() + s
                for (o in out) {
                    o.close()
                    listener.onGuestGone(o.id)
                }
            }
            return true
        }
    }

    /** Под [sessionLock]: подключение, ведущее запись, пропало — копим снятое до его возвращения. */
    private fun forgetRecorder(s: ClientSession) {
        if (recorder !== s) return
        recorder = null
        recording.detach()
    }

    private inner class ClientSession(
        val id: Int,
        private val socket: Socket,
        private val input: DataInputStream,
    ) {
        val address: String = socket.inetAddress?.hostAddress ?: "?"
        private val out = DataOutputStream(BufferedOutputStream(socket.getOutputStream(), 64 * 1024))
        private val lock = Object()
        private var pendingJpeg: ByteArray? = null
        private var pendingRotation = 0
        private var pendingCaptureMs = 0L
        /** Надписи, логотип, шрифт, сведения о телефоне: от каждого вида отправляется только последнее. */
        private val control = LinkedHashMap<Int, ByteArray>()
        @Volatile var overlayWanted = false
            private set
        @Volatile var overlayDemo = false
            private set
        /** Время последнего кадра записи, который уже есть у этого компьютера (MSG_PC_RESUME). */
        @Volatile var receivedUs = RecordingQueue.NOT_TOLD
            private set
        private val inFlight = AtomicInteger(0)
        @Volatile private var lastLatencyMs = -1
        private val framesShown = AtomicInteger(0)
        private val alive = AtomicBoolean(true)
        private val isAlive: Boolean get() = alive.get()
        private var lastSentAt = 0L
        private var lastSentFlags = -1
        private var lastFrameAt = 0L

        // Кто это (меняется под sessionLock).
        /** Номер устройства из MSG_HELLO; пусто — ещё не представилось или программа старой версии. */
        @Volatile var deviceId = ""
            private set
        @Volatile var name = ""
            private set
        /** Ключ из QR-кода, если его предъявили. */
        var key = ""
            private set
        @Volatile var allowed = false
        /** Что видит гость: просьба представиться, затем — что телефон спрашивает человека или что тот отказал. */
        @Volatile private var guestFlags = Protocol.FLAG_HELLO or Protocol.FLAG_GUEST
        private val since = clock()
        private val undecided: Boolean get() = !allowed && guestFlags and (Protocol.FLAG_ASKING or Protocol.FLAG_DENIED) == 0
        val asking: Boolean get() = guestFlags and Protocol.FLAG_ASKING != 0
        /** Пояснение для программы старой версии и когда оно отправлено. */
        @Volatile private var said = ""
        @Volatile private var saidAt = 0L

        /** Что зрителю можно знать о телефоне. */
        private val visibleFlags: Int get() = when {
            // Программы старых версий без этих двух флагов советуют обновить приложение на телефоне.
            !allowed -> if (deviceId.isEmpty() && !undecided) guestFlags or Protocol.FLAG_REMOTE or Protocol.FLAG_H264 else guestFlags
            access != null -> flags or Protocol.FLAG_HELLO
            else -> flags
        }
        private val visibleRecordingMs: Long get() = if (allowed) recordingMs else 0

        fun sameDevice(o: ClientSession) =
            if (deviceId.isNotEmpty() && o.deviceId.isNotEmpty()) deviceId == o.deviceId else address == o.address

        /** @return true — об этом госте ещё не спрашивали */
        fun ask(): Boolean {
            if (!undecided) return false
            guestFlags = guestFlags or Protocol.FLAG_ASKING
            tell("Разрешите подключение на телефоне: на его экране появился вопрос.")
            return true
        }

        fun refuse() {
            guestFlags = Protocol.FLAG_HELLO or Protocol.FLAG_GUEST or Protocol.FLAG_DENIED
            tell("На телефоне отклонили это подключение.")
        }

        /** Новая программа покажет своё пояснение по флагам, старой его нужно прислать. */
        private fun tell(text: String) {
            if (deviceId.isNotEmpty()) { wake(); return }
            said = text
            saidAt = clock()
            offerControl(Protocol.MSG_NOTICE, text.toByteArray(Charsets.UTF_8))
        }

        /** @param firstType, firstValue первое сообщение зрителя — оно уже прочитано. */
        fun start(firstType: Int, firstValue: Long) {
            thread(name = "vsd-writer", isDaemon = true) { writerLoop() }
            thread(name = "vsd-reader", isDaemon = true) { readerLoop(firstType, firstValue) }
        }

        fun takeStats() = Viewer(id, address, name, framesShown.getAndSet(0), lastLatencyMs)

        fun canAcceptFrame() = isAlive && inFlight.get() < Protocol.MAX_IN_FLIGHT

        fun offer(jpeg: ByteArray, rotation: Int, captureMs: Long) {
            synchronized(lock) {
                pendingJpeg = jpeg // старый неотправленный кадр выбрасывается
                pendingRotation = rotation
                pendingCaptureMs = captureMs
                lock.notifyAll()
            }
        }

        fun offerControl(type: Int, data: ByteArray) {
            synchronized(lock) {
                control.remove(type)
                control[type] = data
                lock.notifyAll()
            }
        }

        fun wake() {
            synchronized(lock) { lock.notifyAll() }
        }

        private fun writerLoop() {
            try {
                while (isAlive) {
                    if (undecided && clock() - since > HELLO_WAIT_MS) synchronized(sessionLock) { decide(this) }
                    // Старая программа показывает пояснение недолго, а ждать человека приходится и дольше.
                    if (!allowed && said.isNotEmpty() && clock() - saidAt > SAY_AGAIN_MS) tell(said)
                    var jpeg: ByteArray? = null
                    var rotation = 0
                    var captureMs = 0L
                    var ctlType = 0
                    var ctl: ByteArray? = null
                    synchronized(lock) {
                        val frameReady = pendingJpeg != null && inFlight.get() < Protocol.MAX_IN_FLIGHT
                        if (!recording.hasDataFor(this) && control.isEmpty() && !frameReady &&
                            visibleFlags == lastSentFlags && isAlive) {
                            lock.wait(250)
                        }
                    }
                    // Порядок важности: звук, надписи (редко и немного), видео для записи, картинка для окна.
                    val audio = recording.pollAudio(this)
                    if (audio == null) synchronized(lock) {
                        control.entries.firstOrNull()?.let { ctlType = it.key; ctl = it.value }
                        if (ctl != null) control.remove(ctlType)
                    }
                    // Видео записи накопилось — картинку для окна всё равно изредка пропускаем вперёд.
                    val busy = recording.videoBytes > BUSY_BYTES && clock() - lastFrameAt >= BUSY_FRAME_INTERVAL_MS
                    var video = if (audio == null && ctl == null && !busy) recording.pollVideo(this) else null
                    // Кадр берём, только если отправляем именно его: иначе он пропал бы.
                    if (audio == null && ctl == null && video == null) synchronized(lock) {
                        if (pendingJpeg != null && inFlight.get() < Protocol.MAX_IN_FLIGHT) {
                            jpeg = pendingJpeg
                            rotation = pendingRotation
                            captureMs = pendingCaptureMs
                            pendingJpeg = null
                        }
                    }
                    if (busy && audio == null && ctl == null && jpeg == null) video = recording.pollVideo(this)
                    if (!isAlive) break
                    val now = clock()
                    val f = visibleFlags
                    val vid = video
                    val frame = jpeg
                    val ctlData = ctl
                    when {
                        audio != null -> Protocol.writeAudio(out, f, audio.sampleRate, audio.captureTimeUs,
                            now, recordingMs, lastLatencyMs, audio.pcm)
                        ctlData != null -> Protocol.writeMessage(out, ctlType, 0, f, now, visibleRecordingMs, lastLatencyMs, ctlData)
                        vid != null -> Protocol.writeVideo(out, f, vid.rotation, now, recordingMs, lastLatencyMs,
                            vid.ptsUs, vid.frameFlags, vid.width, vid.height, vid.data)
                        frame != null -> {
                            inFlight.incrementAndGet()
                            lastFrameAt = now
                            Protocol.writeMessage(out, Protocol.MSG_FRAME, rotation, f, captureMs,
                                recordingMs, lastLatencyMs, frame)
                        }
                        f != lastSentFlags || now - lastSentAt >= Protocol.HEARTBEAT_MS ->
                            // Нет кадров (камера запускается / зритель не успевает) или изменилось
                            // состояние — сообщаем его, чтобы зритель знал, что связь жива.
                            Protocol.writeMessage(out, Protocol.MSG_STATUS, 0, f, now,
                                visibleRecordingMs, lastLatencyMs, null)
                        else -> continue
                    }
                    lastSentAt = now
                    lastSentFlags = f
                }
            } catch (e: Throwable) { // и нехватка памяти: приложение не должно упасть посреди записи
                Log.i(TAG, "writer finished: $e")
            } finally {
                closeAndNotify()
            }
        }

        private fun readerLoop(firstType: Int, firstValue: Long) {
            try {
                handle(firstType, firstValue)
                while (isAlive) handle(input.readInt(), input.readLong())
            } catch (e: SocketTimeoutException) {
                Log.i(TAG, "client silent for ${Protocol.READ_TIMEOUT_MS} ms, dropping")
            } catch (e: Throwable) {
                Log.i(TAG, "reader finished: $e")
            } finally {
                closeAndNotify()
            }
        }

        private fun handle(type: Int, value: Long) {
            if (type == Protocol.MSG_HELLO) {
                if (value < 0 || value > Protocol.MAX_HELLO) throw IOException("Слишком длинное представление: $value")
                val hello = ViewerAccess.parseHello(String(readData(value.toInt()), Charsets.UTF_8))
                if (hello != null && deviceId.isEmpty()) synchronized(sessionLock) {
                    deviceId = hello.id
                    name = hello.name
                    key = hello.key
                    decide(this)
                }
                return
            }
            if (!allowed) {
                // Гость может только напоминать, что он на связи. Данные от него не принимаем вовсе.
                if (type in DATA_TYPES) throw IOException("Данные от гостя: $type")
                return
            }
            when (type) {
                Protocol.MSG_ACK -> {
                    if (inFlight.decrementAndGet() < 0) inFlight.set(0)
                    lastLatencyMs = (clock() - value).toInt()
                    framesShown.incrementAndGet()
                    wake()
                }
                Protocol.MSG_PING -> Unit
                Protocol.MSG_PC_RESUME -> receivedUs = value
                Protocol.MSG_TORCH, Protocol.MSG_PHONE_RECORD, Protocol.MSG_PC_RECORD, Protocol.MSG_ZOOM ->
                    listener.onCommand(id, type, value)
                Protocol.MSG_OVERLAY_GET -> {
                    val was = overlayWanted
                    overlayWanted = value and 1L != 0L
                    overlayDemo = overlayWanted && value and 2L != 0L
                    if (!overlayWanted) synchronized(lock) { control.keys.removeAll(OVERLAY_TYPES) }
                    listener.onOverlayGet(value, overlayWanted && !was)
                }
                Protocol.MSG_OVERLAY_SET, Protocol.MSG_OVERLAY_LOGO_SET, Protocol.MSG_OVERLAY_FONT_SET -> {
                    val limit = if (type == Protocol.MSG_OVERLAY_SET) Protocol.MAX_SETTINGS else Protocol.MAX_UPLOAD
                    if (value < 0 || value > limit) throw IOException("Слишком большие данные: $value")
                    listener.onOverlayUpload(type, readData(value.toInt()))
                }
                // Неизвестное сообщение от более новой версии — пропускаем, а не рвём связь.
                else -> Log.w(TAG, "unknown message $type ignored")
            }
        }

        /** Память занимаем по мере получения данных, а не по обещанному размеру. */
        private fun readData(size: Int): ByteArray {
            val data = ByteArrayOutputStream(min(size, 64 * 1024))
            val buf = ByteArray(min(size, 64 * 1024).coerceAtLeast(1))
            while (data.size() < size) {
                val n = input.read(buf, 0, min(buf.size, size - data.size()))
                if (n < 0) throw EOFException()
                data.write(buf, 0, n)
            }
            return data.toByteArray()
        }

        /** @return true, если именно этот вызов закрыл подключение. */
        fun close(): Boolean {
            val closedNow = alive.compareAndSet(true, false)
            try { socket.close() } catch (_: Exception) {}
            wake()
            return closedNow
        }

        private fun closeAndNotify() {
            if (!close()) return
            synchronized(sessionLock) {
                if (guests.any { it === this }) {
                    guests = guests.filter { it !== this }
                    listener.onGuestGone(id)
                    return
                }
                if (sessions.none { it === this }) return // уже сменён новым подключением или сервер остановлен
                sessions = sessions.filter { it !== this }
                forgetRecorder(this)
                listener.onViewerGone(id)
            }
        }
    }

    companion object {
        private const val TAG = "StreamServer"
        /** Планшет, компьютер и пара запасных. */
        const val MAX_VIEWERS = 4
        private const val MAX_WAITING = 16
        private const val MAX_GUESTS = 8
        /** Столько ждём, что гость представится; потом считаем его программу старой. */
        private const val HELLO_WAIT_MS = 2500L
        private const val SAY_AGAIN_MS = 10_000L
        private val DATA_TYPES = setOf(Protocol.MSG_OVERLAY_SET, Protocol.MSG_OVERLAY_LOGO_SET, Protocol.MSG_OVERLAY_FONT_SET)
        private val OVERLAY_TYPES = setOf(Protocol.MSG_OVERLAY, Protocol.MSG_OVERLAY_LOGO, Protocol.MSG_OVERLAY_FONT)
        /** Столько ждём от нового подключения первого сообщения. */
        private const val HELLO_TIMEOUT_MS = 3000
        /** Видео записи ждёт отправки дольше ~1 с: сеть занята, картинка для окон — не чаще 2 раз в секунду. */
        private const val BUSY_BYTES = 1024L * 1024
        private const val BUSY_FRAME_INTERVAL_MS = 500L
    }
}
