package com.plotfarms.restaurent

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.view.WindowManager
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Three small platform channels, so the app needs no third-party plugins:
 * plotfarms/printer, plotfarms/secure_store and plotfarms/device.
 */
class MainActivity : FlutterActivity() {
    // One thread each: two print jobs never interleave on the printer, and a
    // slow printer never delays saving the login.
    private val printQueue: ExecutorService = Executors.newSingleThreadExecutor()
    private val storeQueue: ExecutorService = Executors.newSingleThreadExecutor()
    private val waitingForBluetooth = mutableListOf<(Boolean) -> Unit>()

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        val messenger = flutterEngine.dartExecutor.binaryMessenger
        MethodChannel(messenger, "plotfarms/printer").setMethodCallHandler(::onPrinterCall)
        val store = SecureStore(applicationContext)
        MethodChannel(messenger, "plotfarms/secure_store").setMethodCallHandler { call, result ->
            val name = call.argument<String>("name") ?: "session"
            when (call.method) {
                "read" -> run(storeQueue, result, "STORE") { store.read(name) }
                "write" -> run(storeQueue, result, "STORE") {
                    store.write(name, call.argument<String>("value") ?: ""); null
                }
                "clear" -> run(storeQueue, result, "STORE") { store.clear(name); null }
                else -> result.notImplemented()
            }
        }
        MethodChannel(messenger, "plotfarms/device").setMethodCallHandler(::onDeviceCall)
    }

    override fun onDestroy() {
        printQueue.shutdown()
        storeQueue.shutdown()
        super.onDestroy()
    }

    private fun onPrinterCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "pairedPrinters" -> withBluetooth(result) {
                run(printQueue, result, "PRINTER") { BluetoothPrinter(applicationContext).paired() }
            }
            "printBytes" -> {
                val address = call.argument<String>("address")
                val bytes = call.argument<ByteArray>("bytes")
                if (address == null || bytes == null) {
                    result.error("BAD_ARGS", "address and bytes are required", null)
                    return
                }
                withBluetooth(result) {
                    run(printQueue, result, "PRINTER") {
                        BluetoothPrinter(applicationContext).print(address, bytes); null
                    }
                }
            }
            else -> result.notImplemented()
        }
    }

    private fun onDeviceCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "open" -> open(call, result)
            "keepScreenOn" -> {
                val flag = WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                if (call.argument<Boolean>("on") == true) {
                    window.addFlags(flag)
                } else {
                    window.clearFlags(flag)
                }
                result.success(null)
            }
            "chime" -> {
                RingtoneManager.getRingtone(
                    applicationContext,
                    RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION),
                )?.play()
                result.success(null)
            }
            "saveDownload" -> run(storeQueue, result, "SAVE") {
                saveDownload(
                    call.argument<String>("filename") ?: "report.csv",
                    call.argument<String>("mimeType") ?: "text/plain",
                    call.argument<String>("content") ?: "",
                )
            }
            else -> result.notImplemented()
        }
    }

    /** Needs no permission from Android 10 on; false on older phones. */
    private fun saveDownload(filename: String, mimeType: String, content: String): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, filename)
            put(MediaStore.Downloads.MIME_TYPE, mimeType)
        }
        val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: return false
        contentResolver.openOutputStream(uri)?.use { it.write(content.toByteArray()) }
            ?: return false
        return true
    }

    /** Opens the dialler or a map. Never places a call by itself. */
    private fun open(call: MethodCall, result: MethodChannel.Result) {
        val uri = Uri.parse(call.argument<String>("uri") ?: "")
        val action = when (uri.scheme) {
            "tel" -> Intent.ACTION_DIAL
            "geo" -> Intent.ACTION_VIEW
            else -> null
        }
        if (action == null) {
            result.notImplemented()
            return
        }
        try {
            startActivity(Intent(action, uri))
            result.success(true)
        } catch (e: ActivityNotFoundException) {
            result.success(false)
        }
    }

    private fun run(
        queue: ExecutorService,
        result: MethodChannel.Result,
        code: String,
        work: () -> Any?,
    ) {
        queue.execute {
            val outcome = runCatching(work)
            runOnUiThread {
                outcome.fold(
                    { result.success(it) },
                    { result.error(code, it.message ?: it.javaClass.simpleName, null) },
                )
            }
        }
    }

    /** Android 12+ asks the user before an app may talk to paired devices. */
    private fun withBluetooth(result: MethodChannel.Result, work: () -> Unit) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S ||
            checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            work()
            return
        }
        waitingForBluetooth += { granted ->
            if (granted) {
                work()
            } else {
                result.error(
                    "PERMISSION",
                    "Allow Nearby devices for this app in Android settings to print.",
                    null,
                )
            }
        }
        if (waitingForBluetooth.size == 1) {
            requestPermissions(arrayOf(Manifest.permission.BLUETOOTH_CONNECT), BLUETOOTH_REQUEST)
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != BLUETOOTH_REQUEST) return
        val granted = grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED
        val waiting = waitingForBluetooth.toList()
        waitingForBluetooth.clear()
        waiting.forEach { it(granted) }
    }

    private companion object {
        const val BLUETOOTH_REQUEST = 4101
    }
}
