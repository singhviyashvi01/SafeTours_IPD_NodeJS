package expo.modules.safetoursrelay

import android.annotation.SuppressLint
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattServer
import android.bluetooth.BluetoothGattServerCallback
import android.bluetooth.BluetoothGattService
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.AdvertiseCallback
import android.bluetooth.le.AdvertiseData
import android.bluetooth.le.AdvertiseSettings
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.ParcelUuid
import android.util.Log
import java.util.UUID

/**
 * The Bluetooth Low Energy side. Every relay phone does all four jobs: announces itself (advertiser), listens for
 * others (filtered scan, so it keeps working with the screen off), accepts messages (GATT server) and delivers
 * them (GATT client, one connection at a time). No pairing. All callbacks are moved onto the engine's thread.
 */
@SuppressLint("MissingPermission") // checked before the service starts; every call is also guarded
class RelayBle(
  private val context: Context,
  private val handler: Handler,
  private val onPeer: (nodeId: String, score: Int, rssi: Int, device: BluetoothDevice) -> Unit,
  private val onMessage: (ByteArray) -> Unit,
) {
  private val manager = context.getSystemService(Context.BLUETOOTH_SERVICE) as BluetoothManager
  private var server: BluetoothGattServer? = null
  private val streams = HashMap<String, RelayFrames.Reassembler>()
  private var advertising = false
  private var scanning = false
  private var scanStartedAt = 0L
  private var scanUrgent = false
  private var advert: ByteArray = ByteArray(0)
  private var advertUrgent = false
  private var advertChangedAt = 0L

  var canAdvertise = true
    private set

  fun isOn(): Boolean = try {
    manager.adapter?.isEnabled == true
  } catch (e: SecurityException) {
    false
  }

  private fun guard(what: String, block: () -> Unit) {
    try {
      block()
    } catch (e: Exception) {
      Log.w(TAG, "$what failed: ${e.message}")
    }
  }

  // ── receiving ────────────────────────────────────────────────────────────────────────────────────
  private val serverCallback = object : BluetoothGattServerCallback() {
    override fun onCharacteristicWriteRequest(
      device: BluetoothDevice, requestId: Int, characteristic: BluetoothGattCharacteristic,
      preparedWrite: Boolean, responseNeeded: Boolean, offset: Int, value: ByteArray?,
    ) {
      val ok = characteristic.uuid == CHARACTERISTIC && !preparedWrite && offset == 0 && value != null
      if (ok) {
        val piece = value!!.copyOf()
        handler.post { streams.getOrPut(device.address) { RelayFrames.Reassembler() }.add(piece).forEach(onMessage) }
      }
      if (responseNeeded) guard("reply") { server?.sendResponse(device, requestId, if (ok) BluetoothGatt.GATT_SUCCESS else BluetoothGatt.GATT_FAILURE, 0, null) }
    }

    override fun onConnectionStateChange(device: BluetoothDevice, status: Int, newState: Int) {
      if (newState == BluetoothProfile.STATE_DISCONNECTED) handler.post { streams.remove(device.address) }
    }
  }

  private fun openServer() {
    if (server != null) return
    guard("server") {
      server = manager.openGattServer(context, serverCallback)
      val service = BluetoothGattService(SERVICE, BluetoothGattService.SERVICE_TYPE_PRIMARY)
      service.addCharacteristic(BluetoothGattCharacteristic(CHARACTERISTIC, BluetoothGattCharacteristic.PROPERTY_WRITE, BluetoothGattCharacteristic.PERMISSION_WRITE))
      server?.addService(service)
    }
  }

  // ── announcing ───────────────────────────────────────────────────────────────────────────────────
  private val advertiseCallback = object : AdvertiseCallback() {
    override fun onStartFailure(errorCode: Int) {
      Log.w(TAG, "advertising failed: $errorCode")
      handler.post { advertising = false }
    }
  }

  private fun advertise(data: ByteArray, urgent: Boolean) {
    val advertiser = manager.adapter?.bluetoothLeAdvertiser
    canAdvertise = advertiser != null
    if (advertiser == null) return
    guard("advertising") {
      if (advertising) advertiser.stopAdvertising(advertiseCallback)
      val settings = AdvertiseSettings.Builder()
        .setAdvertiseMode(if (urgent) AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY else AdvertiseSettings.ADVERTISE_MODE_BALANCED)
        .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_HIGH)
        .setConnectable(true)
        .setTimeout(0)
        .build()
      // 31 bytes each: the service id in the announcement, our few bytes in the scan response.
      val announcement = AdvertiseData.Builder().addServiceUuid(ParcelUuid(SERVICE)).build()
      val response = AdvertiseData.Builder().addManufacturerData(MANUFACTURER, data).build()
      advertiser.startAdvertising(settings, announcement, response, advertiseCallback)
      advertising = true
      advert = data
      advertUrgent = urgent
      advertChangedAt = System.currentTimeMillis()
    }
  }

  // ── listening ────────────────────────────────────────────────────────────────────────────────────
  private val scanCallback = object : ScanCallback() {
    override fun onScanResult(callbackType: Int, result: ScanResult) = seen(result)
    override fun onBatchScanResults(results: MutableList<ScanResult>) = results.forEach(::seen)
    override fun onScanFailed(errorCode: Int) {
      Log.w(TAG, "scan failed: $errorCode")
      handler.post { scanning = false }
    }
  }

  private fun seen(result: ScanResult) {
    val (nodeId, score) = RelayRules.decodeAdvert(result.scanRecord?.getManufacturerSpecificData(MANUFACTURER)) ?: return
    handler.post { onPeer(nodeId, score, result.rssi, result.device) }
  }

  private fun scan(urgent: Boolean) {
    val scanner = manager.adapter?.bluetoothLeScanner ?: return
    guard("scan") {
      if (scanning) scanner.stopScan(scanCallback)
      val filter = ScanFilter.Builder().setServiceUuid(ParcelUuid(SERVICE)).build()
      val settings = ScanSettings.Builder().setScanMode(if (urgent) ScanSettings.SCAN_MODE_LOW_LATENCY else ScanSettings.SCAN_MODE_BALANCED).build()
      scanner.startScan(listOf(filter), settings, scanCallback)
      scanning = true
      scanUrgent = urgent
      scanStartedAt = System.currentTimeMillis()
    }
  }

  /** Called on every engine tick: starts what is missing and changes speed, without restarting too often. */
  fun keepAlive(data: ByteArray, urgent: Boolean) {
    if (!isOn()) {
      stop()
      return
    }
    openServer()
    val now = System.currentTimeMillis()
    if (!advertising || (now - advertChangedAt > RESTART_GAP_MS && (!advert.contentEquals(data) || advertUrgent != urgent))) advertise(data, urgent)
    // Android blocks apps that restart scans too often, and quietly slows a scan left running for 30 minutes.
    if (!scanning || (now - scanStartedAt > RESTART_GAP_MS && scanUrgent != urgent) || now - scanStartedAt > SCAN_REFRESH_MS) scan(urgent)
  }

  fun stop() {
    guard("stop advertising") { if (advertising) manager.adapter?.bluetoothLeAdvertiser?.stopAdvertising(advertiseCallback) }
    guard("stop scan") { if (scanning) manager.adapter?.bluetoothLeScanner?.stopScan(scanCallback) }
    guard("close server") { server?.close() }
    advertising = false
    scanning = false
    server = null
    streams.clear()
  }

  // ── delivering ───────────────────────────────────────────────────────────────────────────────────
  /** Connects, writes every message, disconnects. `done` is called exactly once, on the engine thread. */
  fun send(device: BluetoothDevice, messages: List<ByteArray>, done: (Boolean) -> Unit) {
    var finished = false
    var gatt: BluetoothGatt? = null
    var queue: List<ByteArray> = emptyList()
    var next = 0
    var target: BluetoothGattCharacteristic? = null

    val finish = { ok: Boolean ->
      handler.post {
        if (!finished) {
          finished = true
          guard("disconnect") { gatt?.disconnect() }
          guard("close") { gatt?.close() }
          done(ok)
        }
      }
      Unit
    }

    fun write(g: BluetoothGatt) {
      if (next >= queue.size) return finish(true)
      val characteristic = target ?: return finish(false)
      val piece = queue[next]
      guard("write") {
        val started = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          g.writeCharacteristic(characteristic, piece, BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT) == 0 // success
        } else {
          @Suppress("DEPRECATION")
          run {
            characteristic.writeType = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
            characteristic.value = piece
            g.writeCharacteristic(characteristic)
          }
        }
        if (!started) finish(false)
      }
    }

    var chunk = 20
    val callback = object : BluetoothGattCallback() {
      override fun onConnectionStateChange(g: BluetoothGatt, status: Int, newState: Int) {
        if (status == BluetoothGatt.GATT_SUCCESS && newState == BluetoothProfile.STATE_CONNECTED) {
          guard("mtu") { if (!g.requestMtu(517)) g.discoverServices() }
        } else if (newState == BluetoothProfile.STATE_DISCONNECTED) finish(false)
      }

      override fun onMtuChanged(g: BluetoothGatt, mtu: Int, status: Int) {
        if (status == BluetoothGatt.GATT_SUCCESS) chunk = (mtu - 3).coerceIn(20, 500)
        guard("discover") { g.discoverServices() }
      }

      override fun onServicesDiscovered(g: BluetoothGatt, status: Int) {
        target = g.getService(SERVICE)?.getCharacteristic(CHARACTERISTIC)
        if (status != BluetoothGatt.GATT_SUCCESS || target == null) return finish(false)
        val stream = messages.fold(ByteArray(0)) { all, m -> all + RelayFrames.frame(m) }
        queue = RelayFrames.chunks(stream, chunk)
        write(g)
      }

      override fun onCharacteristicWrite(g: BluetoothGatt, characteristic: BluetoothGattCharacteristic, status: Int) {
        if (status != BluetoothGatt.GATT_SUCCESS) return finish(false)
        next += 1
        write(g)
      }
    }

    handler.postDelayed({ finish(false) }, SESSION_TIMEOUT_MS)
    try {
      gatt = device.connectGatt(context, false, callback, BluetoothDevice.TRANSPORT_LE)
      if (gatt == null) finish(false)
    } catch (e: Exception) {
      Log.w(TAG, "connect failed: ${e.message}")
      finish(false)
    }
  }

  companion object {
    private const val TAG = "SafeToursRelay"
    val SERVICE: UUID = UUID.fromString("5afe7001-70e5-4c1a-9b7d-0c1f5a2e8d11")
    val CHARACTERISTIC: UUID = UUID.fromString("5afe7002-70e5-4c1a-9b7d-0c1f5a2e8d11")
    private const val MANUFACTURER = 0xFFFF // the id reserved for testing
    private const val RESTART_GAP_MS = 10_000L
    private const val SCAN_REFRESH_MS = 25 * 60_000L
    private const val SESSION_TIMEOUT_MS = 20_000L
  }
}
