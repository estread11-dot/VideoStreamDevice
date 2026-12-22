package com.example.videostreamdevice

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.net.Inet4Address

/**
 * Автоматическое обнаружение телефона в локальной сети (mDNS / DNS-SD, встроено в Android).
 * Если роутер блокирует multicast, обнаружение не сработает — тогда используется ручной ввод адреса.
 */
class NsdHelper(context: Context) {
    private val nsd = context.applicationContext.getSystemService(Context.NSD_SERVICE) as NsdManager
    private val main = Handler(Looper.getMainLooper())

    // ---------- Телефон: объявить сервис ----------
    private var registration: NsdManager.RegistrationListener? = null

    fun register(name: String) {
        if (registration != null) return
        val info = NsdServiceInfo().apply {
            serviceName = name
            serviceType = Protocol.SERVICE_TYPE
            port = Protocol.PORT
        }
        val l = object : NsdManager.RegistrationListener {
            override fun onServiceRegistered(info: NsdServiceInfo) { Log.i(TAG, "registered ${info.serviceName}") }
            override fun onRegistrationFailed(info: NsdServiceInfo, code: Int) { Log.w(TAG, "register failed $code") }
            override fun onServiceUnregistered(info: NsdServiceInfo) {}
            override fun onUnregistrationFailed(info: NsdServiceInfo, code: Int) {}
        }
        registration = l
        try { nsd.registerService(info, NsdManager.PROTOCOL_DNS_SD, l) } catch (e: Exception) {
            Log.w(TAG, "register", e); registration = null
        }
    }

    fun unregister() {
        registration?.let { try { nsd.unregisterService(it) } catch (_: Exception) {} }
        registration = null
    }

    // ---------- Планшет: искать сервисы ----------
    data class Found(val name: String, val host: String, val port: Int)

    /** Найденное имя, адрес которого ещё узнаём. */
    private class Job(val info: NsdServiceInfo) {
        var attempts = 0
        /** Телефон успел исчезнуть из сети. */
        var lost = false
    }

    private var discovery: NsdManager.DiscoveryListener? = null
    private val resolveQueue = ArrayDeque<Job>()
    /** Адреса узнаём по одному: до Android 14 система не умеет искать несколько сразу. */
    private var current: Job? = null
    private var currentListener: NsdManager.ResolveListener? = null
    private var onFound: ((Found) -> Unit)? = null
    private var onLost: ((String) -> Unit)? = null

    /** Колбэки вызываются в главном потоке. */
    fun startDiscovery(onFound: (Found) -> Unit, onLost: (String) -> Unit) {
        if (discovery != null) return
        this.onFound = onFound
        this.onLost = onLost
        discover()
    }

    private fun discover() {
        val l = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(serviceType: String) {}
            override fun onDiscoveryStopped(serviceType: String) {}
            override fun onStartDiscoveryFailed(serviceType: String, code: Int) {
                Log.w(TAG, "discovery failed $code")
                val failed = this
                main.post { retryDiscovery(failed) }
            }
            override fun onStopDiscoveryFailed(serviceType: String, code: Int) {}
            override fun onServiceFound(info: NsdServiceInfo) {
                val from = this
                main.post { if (discovery === from) enqueue(info) }
            }
            override fun onServiceLost(info: NsdServiceInfo) {
                val from = this
                main.post { if (discovery === from) forget(info.serviceName) }
            }
        }
        discovery = l
        try { nsd.discoverServices(Protocol.SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, l) } catch (e: Exception) {
            Log.w(TAG, "discover", e)
            retryDiscovery(l)
        }
    }

    /** Поиск не запустился (сеть ещё поднимается) — пробуем снова через 3 с. */
    private fun retryDiscovery(failed: NsdManager.DiscoveryListener) {
        if (discovery !== failed) return
        main.postDelayed({ if (discovery === failed) discover() }, 3000)
    }

    fun stopDiscovery() {
        val l = discovery
        discovery = null
        onFound = null
        onLost = null
        resolveQueue.clear()
        main.removeCallbacksAndMessages(null)
        currentListener?.let { cancelResolve(it) }
        current = null
        currentListener = null
        if (l != null) try { nsd.stopServiceDiscovery(l) } catch (_: Exception) {}
    }

    private fun enqueue(info: NsdServiceInfo) {
        val name = info.serviceName
        // Один телефон система может найти несколько раз (по разным интерфейсам).
        if (resolveQueue.any { it.info.serviceName == name } || current?.let { !it.lost && it.info.serviceName == name } == true) return
        resolveQueue.addLast(Job(info))
        resolveNext()
    }

    private fun forget(name: String) {
        resolveQueue.removeAll { it.info.serviceName == name }
        current?.let { if (it.info.serviceName == name) it.lost = true }
        onLost?.invoke(name)
    }

    @Suppress("DEPRECATION") // resolveService работает на всех версиях; новый API — только с Android 14
    private fun resolveNext() {
        if (current != null || discovery == null) return
        val job = resolveQueue.removeFirstOrNull() ?: return
        job.attempts++
        val l = object : NsdManager.ResolveListener {
            override fun onResolveFailed(info: NsdServiceInfo, code: Int) {
                val from = this
                main.post { finished(job, from, null) }
            }
            override fun onServiceResolved(info: NsdServiceInfo) {
                val from = this
                val host = hostOf(info)
                main.post { finished(job, from, host?.let { Found(info.serviceName, it, info.port) }) }
            }
        }
        current = job
        currentListener = l
        // Android иногда не отвечает вовсе — тогда из-за одного телефона не нашлись бы и остальные.
        main.postDelayed({
            if (currentListener === l) {
                Log.w(TAG, "resolve timeout: ${job.info.serviceName}")
                cancelResolve(l)
                finished(job, l, null)
            }
        }, RESOLVE_TIMEOUT_MS)
        try {
            nsd.resolveService(job.info, l)
        } catch (e: Exception) {
            Log.w(TAG, "resolve", e)
            finished(job, l, null)
        }
    }

    private fun finished(job: Job, from: NsdManager.ResolveListener, found: Found?) {
        if (currentListener !== from) return // запоздалый ответ на уже оставленный запрос
        current = null
        currentListener = null
        if (found != null) {
            if (!job.lost) onFound?.invoke(found)
        } else if (!job.lost && job.attempts < MAX_ATTEMPTS) {
            // Не вышло (часто — «система занята другим поиском»): чуть позже ещё раз.
            main.postDelayed({
                if (discovery != null && !job.lost) { resolveQueue.addLast(job); resolveNext() }
            }, 1000)
        }
        resolveNext()
    }

    private fun cancelResolve(l: NsdManager.ResolveListener) {
        if (Build.VERSION.SDK_INT >= 34) try { nsd.stopServiceResolution(l) } catch (_: Exception) {}
    }

    @Suppress("DEPRECATION")
    private fun hostOf(info: NsdServiceInfo): String? {
        if (Build.VERSION.SDK_INT >= 34) {
            val addrs = info.hostAddresses
            (addrs.firstOrNull { it is Inet4Address } ?: addrs.firstOrNull())?.hostAddress?.let { return it }
        }
        return info.host?.hostAddress
    }

    companion object {
        private const val TAG = "NsdHelper"
        private const val RESOLVE_TIMEOUT_MS = 5000L
        private const val MAX_ATTEMPTS = 3
    }
}
