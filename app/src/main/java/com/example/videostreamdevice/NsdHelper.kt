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

    private var discovery: NsdManager.DiscoveryListener? = null
    private val resolveQueue = ArrayDeque<NsdServiceInfo>()
    private var resolving = false
    private var onFound: ((Found) -> Unit)? = null
    private var onLost: ((String) -> Unit)? = null

    /** Колбэки вызываются в главном потоке. */
    fun startDiscovery(onFound: (Found) -> Unit, onLost: (String) -> Unit) {
        if (discovery != null) return
        this.onFound = onFound
        this.onLost = onLost
        val l = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(serviceType: String) {}
            override fun onDiscoveryStopped(serviceType: String) {}
            override fun onStartDiscoveryFailed(serviceType: String, code: Int) { Log.w(TAG, "discovery failed $code") }
            override fun onStopDiscoveryFailed(serviceType: String, code: Int) {}
            override fun onServiceFound(info: NsdServiceInfo) {
                main.post { resolveQueue.addLast(info); resolveNext() }
            }
            override fun onServiceLost(info: NsdServiceInfo) {
                main.post { this@NsdHelper.onLost?.invoke(info.serviceName) }
            }
        }
        discovery = l
        try { nsd.discoverServices(Protocol.SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, l) } catch (e: Exception) {
            Log.w(TAG, "discover", e); discovery = null
        }
    }

    fun stopDiscovery() {
        discovery?.let { try { nsd.stopServiceDiscovery(it) } catch (_: Exception) {} }
        discovery = null
        resolveQueue.clear()
        onFound = null
        onLost = null
    }

    @Suppress("DEPRECATION") // resolveService работает на всех версиях; новый API — только с Android 14
    private fun resolveNext() {
        if (resolving || discovery == null) return
        val next = resolveQueue.removeFirstOrNull() ?: return
        resolving = true
        try {
            nsd.resolveService(next, object : NsdManager.ResolveListener {
                override fun onResolveFailed(info: NsdServiceInfo, code: Int) {
                    main.post { resolving = false; resolveNext() }
                }
                override fun onServiceResolved(info: NsdServiceInfo) {
                    val host = hostOf(info)
                    main.post {
                        resolving = false
                        if (host != null) onFound?.invoke(Found(info.serviceName, host, info.port))
                        resolveNext()
                    }
                }
            })
        } catch (e: Exception) {
            resolving = false
        }
    }

    @Suppress("DEPRECATION")
    private fun hostOf(info: NsdServiceInfo): String? {
        if (Build.VERSION.SDK_INT >= 34) {
            val addrs = info.hostAddresses
            (addrs.firstOrNull { it is Inet4Address } ?: addrs.firstOrNull())?.hostAddress?.let { return it }
        }
        return info.host?.hostAddress
    }

    companion object { private const val TAG = "NsdHelper" }
}
