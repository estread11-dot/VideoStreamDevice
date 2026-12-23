package com.example.videostreamdevice

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.util.Log
import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.SocketAddress
import kotlin.concurrent.thread

/** Телефон зовёт монитор, код которого только что считал: повторяет приглашение, пока не остановят ([stop]). */
class PairCaller(context: Context) {
    private val connectivity = context.applicationContext.getSystemService(ConnectivityManager::class.java)
    @Volatile private var current: Any? = null

    fun start(code: QrPair.Code) {
        val call = Any()
        current = call
        thread(name = "vsd-pair", isDaemon = true) {
            val sockets = open()
            try {
                val data = QrPair.packet(code.key, Protocol.PORT)
                while (current === call) {
                    for (host in code.hosts) for (s in sockets) {
                        try {
                            s.send(DatagramPacket(data, data.size, InetAddress.getByName(host), code.port))
                        } catch (e: Exception) {
                            Log.i(TAG, "$host: ${e.message}") // из этой сети туда не добраться — сработает другая
                        }
                    }
                    Thread.sleep(REPEAT_MS)
                }
            } finally {
                sockets.forEach { it.close() }
            }
        }
    }

    fun stop() { current = null }

    /**
     * Wi‑Fi без интернета Android не считает основной сетью, поэтому каждую местную сеть берём явно; а если телефон сам раздаёт
     * Wi‑Fi, нужен обычный сокет. Из каждой сети зовём дважды — с любого порта и с порта поиска устройств: на ответы
     * оттуда брандмауэр Windows точно не ругается, ведь программа на компьютере сама ищет телефоны этим способом.
     */
    private fun open(): List<DatagramSocket> {
        val local = try {
            @Suppress("DEPRECATION") // замена — подписка на сети, а нам нужен их список один раз
            connectivity.allNetworks.filter { n ->
                val c = connectivity.getNetworkCapabilities(n)
                c != null && (c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) || c.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))
            }
        } catch (e: Exception) { // на некоторых телефонах с Android 11 система отвечает SecurityException
            Log.w(TAG, "networks", e)
            emptyList()
        }
        return (listOf<Network?>(null) + local).flatMap { network -> listOfNotNull(socket(network, 0), socket(network, MDNS_PORT)) }
    }

    private fun socket(network: Network?, port: Int): DatagramSocket? {
        val s = try { DatagramSocket(null as SocketAddress?) } catch (e: Exception) { Log.w(TAG, "socket", e); return null }
        return try {
            s.reuseAddress = true // этот порт занят и самой системой
            s.bind(InetSocketAddress(port))
            network?.bindSocket(s)
            s
        } catch (e: Exception) {
            Log.i(TAG, "port $port: ${e.message}")
            s.close()
            null
        }
    }

    private companion object {
        const val TAG = "PairCaller"
        const val MDNS_PORT = 5353
        const val REPEAT_MS = 300L
    }
}

/** Планшет ждёт телефон, который считал код с его экрана. [onCall] вызывается из фонового потока. */
class PairListener(private val onCall: (key: String, host: String, port: Int) -> Unit) {
    private var socket: DatagramSocket? = null
    /** Порт, на котором ждём; 0 — не ждём. */
    val port: Int get() = socket?.localPort ?: 0

    fun start() {
        if (socket != null) return
        val s = try { DatagramSocket(0) } catch (e: Exception) { Log.w("PairListener", "open", e); return }
        socket = s
        thread(name = "vsd-pair", isDaemon = true) {
            val packet = DatagramPacket(ByteArray(64), 64)
            try {
                while (true) {
                    packet.length = 64
                    s.receive(packet)
                    val (key, port) = QrPair.parsePacket(packet.data, packet.length) ?: continue
                    onCall(key, packet.address.hostAddress ?: continue, port)
                }
            } catch (_: IOException) { /* закрыли */ }
        }
    }

    fun stop() {
        socket?.close()
        socket = null
    }
}
