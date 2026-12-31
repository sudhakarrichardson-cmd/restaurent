package com.plotfarms.restaurent

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothManager
import android.content.Context
import java.io.IOException
import java.util.UUID

/**
 * Sends raw ESC/POS bytes to a paired Bluetooth Classic printer. Blocking:
 * call it off the main thread, after BLUETOOTH_CONNECT is granted.
 */
@SuppressLint("MissingPermission")
class BluetoothPrinter(context: Context) {
    private val adapter: BluetoothAdapter? =
        context.getSystemService(BluetoothManager::class.java)?.adapter

    private fun ready(): BluetoothAdapter {
        val a = adapter ?: throw IOException("This phone has no Bluetooth.")
        if (!a.isEnabled) throw IOException("Bluetooth is off. Turn it on and try again.")
        return a
    }

    fun paired(): List<Map<String, String>> =
        ready().bondedDevices.map { mapOf("name" to (it.name ?: ""), "address" to it.address) }
            .sortedBy { it["name"] }

    fun print(address: String, bytes: ByteArray) {
        val a = ready()
        val mac = address.trim().uppercase()
        if (!BluetoothAdapter.checkBluetoothAddress(mac)) {
            throw IOException("The printer address is not valid. Choose the printer again in Settings.")
        }
        val device = a.getRemoteDevice(mac)
        try {
            device.createRfcommSocketToServiceRecord(SERIAL_PORT).use { socket ->
                socket.connect()
                val out = socket.outputStream
                // Cheap printers have small buffers and drop data sent in one go.
                for (start in bytes.indices step CHUNK) {
                    out.write(bytes, start, minOf(CHUNK, bytes.size - start))
                    out.flush()
                    Thread.sleep(CHUNK_PAUSE_MS)
                }
                // Closing at once can cut off the last lines of the ticket.
                Thread.sleep(CLOSE_PAUSE_MS)
            }
        } catch (e: IOException) {
            throw IOException(
                "Could not reach the printer. Check that it is on, near and has paper.", e)
        }
    }

    private companion object {
        val SERIAL_PORT: UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB")
        const val CHUNK = 512
        const val CHUNK_PAUSE_MS = 20L
        const val CLOSE_PAUSE_MS = 500L
    }
}
