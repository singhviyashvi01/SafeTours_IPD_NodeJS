package expo.modules.safetoursrelay

import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.bluetooth.BluetoothDevice
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import org.json.JSONObject
import java.security.SecureRandom
import java.util.concurrent.Executors

/**
 * The relay itself. It lives in native code on its own thread, so it keeps working while the screen is locked and
 * the JavaScript side is asleep. Everything it knows is touched only on that thread.
 *
 * Each tick: forget old items, announce itself, hand items to neighbours (RelayRules.choosePeer), upload what the
 * server has not seen, and, on a relay phone with mobile signal, text the authority.
 */
class RelayEngine private constructor(private val context: Context) {
  private val thread = HandlerThread("safetours-relay").apply { start() }
  val handler = Handler(thread.looper)
  private val network = Executors.newSingleThreadExecutor()
  val store = RelayStore(context)
  private val uplink = RelayUplink(context, handler)
  private val ble = RelayBle(context, handler, ::onPeer, ::onMessage)

  private val nodeId = ByteArray(4).also { SecureRandom().nextBytes(it) } // new on every start: not trackable
  private val nodeName = RelayRules.hex(nodeId)
  private val peers = HashMap<String, RelayRules.Peer>()
  private val devices = HashMap<String, BluetoothDevice>()
  private val blocked = HashMap<String, Long>()
  private val busy = HashSet<String>() // uploads and texts in flight
  private var sending = false
  private var wakeLock: PowerManager.WakeLock? = null

  var running = false
    private set
  var score = 0
    private set

  private val tick = object : Runnable {
    override fun run() {
      if (!running) return
      var urgent = false
      try {
        urgent = step(System.currentTimeMillis())
      } catch (e: Exception) {
        android.util.Log.w("SafeToursRelay", "tick failed: ${e.message}")
      }
      handler.postDelayed(this, if (urgent) 1_000L else 3_000L)
    }
  }

  fun start() = handler.post {
    if (!running) {
      running = true
      tick.run()
    }
  }

  fun stop() = handler.post {
    running = false
    handler.removeCallbacks(tick)
    ble.stop()
    peers.clear()
    devices.clear()
    holdAwake(false)
  }

  // ── state of an alert ────────────────────────────────────────────────────────────────────────────
  private fun receipt(id: String, type: String) = store.items.values.firstOrNull { !it.isAlert && it.alertId == id && it.type == type }
  private fun stored(id: String) = receipt(id, "stored") != null
  private fun texted(id: String) = receipt(id, "sms") != null
  private fun cancelled(alert: RelayItem) = store.items.values.any { !it.isAlert && it.type == "cancel" && it.alertId == alert.alertId && it.uid == alert.uid }
  private fun done(alert: RelayItem) = RelayRules.isDone(stored(alert.alertId), texted(alert.alertId), alert.authority.isNotEmpty(), cancelled(alert))
  private fun silent(alert: RelayItem) = alert.body.optString("kind") == "duress"

  private fun step(now: Long): Boolean {
    if (store.items.values.removeAll { RelayRules.isExpired(it.at, now) }) store.save()
    peers.values.removeAll { now - it.seenAt > RelayRules.PEER_FRESH_MS }
    score = RelayRules.uplinkScore(uplink.internet(), uplink.cellLevel())
    val urgent = store.items.values.any { it.isAlert && now - it.heldSince < URGENT_MS && !done(it) }
    ble.keepAlive(RelayRules.encodeAdvert(nodeId, score), urgent)
    holdAwake(urgent)
    if (!sending && ble.isOn()) deliver(now)
    upload(now)
    textAuthority(now)
    return urgent
  }

  // ── handing over ─────────────────────────────────────────────────────────────────────────────────
  private fun choose(item: RelayItem, candidates: Collection<RelayRules.Peer>, now: Long) = RelayRules.choosePeer(
    item.isAlert, item.hops, item.own, item.isAlert && done(item), item.sentTo, item.sprayed, item.heldSince, score, candidates, blocked, now,
  )

  private fun deliver(now: Long) {
    val order = store.items.values.sortedWith(compareBy({ !it.isAlert }, { !it.own }, { it.heldSince }))
    val first = order.asSequence().mapNotNull { choose(it, peers.values, now) }.firstOrNull() ?: return
    val peer = first.peer
    val device = devices[peer.nodeId] ?: return
    // everything this neighbour should get goes in the one connection
    val batch = order.mapNotNull { item -> choose(item, listOf(peer), now)?.let { item to it.spray } }
    if (batch.isEmpty()) return
    sending = true
    ble.send(device, batch.map { it.first.wire(nodeName) }) { ok ->
      sending = false
      if (!ok) blocked[peer.nodeId] = System.currentTimeMillis() + RelayRules.RETRY_PEER_MS
      else {
        batch.forEach { (item, spray) ->
          item.sentTo.add(peer.nodeId)
          if (item.isAlert) {
            item.handedOn += 1
            if (spray) item.sprayed += 1
            if (item.own && item.handedOn == 1 && !silent(item)) tell("Your SOS was passed to a nearby phone", "It is looking for a connection. You will be told when it gets through.")
          }
        }
        store.save()
      }
    }
  }

  private fun onPeer(id: String, peerScore: Int, rssi: Int, device: BluetoothDevice) {
    if (id == nodeName) return
    peers[id] = RelayRules.Peer(id, peerScore, rssi, System.currentTimeMillis())
    devices[id] = device
  }

  private fun onMessage(raw: ByteArray) {
    val identity = store.identity ?: return
    val item = RelayMessages.open(raw, identity.serverKey, System.currentTimeMillis()) ?: return
    val via = try {
      JSONObject(String(raw, Charsets.UTF_8)).optString("via")
    } catch (e: Exception) {
      ""
    }
    accept(item, via)
    if (running) handler.post { step(System.currentTimeMillis()) } // react at once, not at the next tick
  }

  private fun accept(item: RelayItem, via: String) {
    val existing = store.items[item.key]
    if (existing != null) {
      if (via.isNotEmpty() && existing.sentTo.add(via)) store.save()
      return
    }
    if (item.isAlert) {
      val hourAgo = System.currentTimeMillis() - 3_600_000L
      if (store.items.values.count { it.isAlert && it.uid == item.uid && it.heldSince > hourAgo } >= RelayRules.MAX_ALERTS_PER_USER_HOUR) return
    }
    if (via.isNotEmpty()) item.sentTo.add(via)
    store.add(item)

    val mine = if (item.isAlert) null else store.items.values.firstOrNull { it.isAlert && it.own && it.alertId == item.alertId }
    if (mine != null && !silent(mine)) {
      if (item.type == "stored") tell("Your SOS reached SafeTours", "It is saved on the server.")
      if (item.type == "sms") tell("Your SOS was texted to the authority", "A nearby phone with signal sent it. This means sent, not yet answered.")
    }
  }

  // ── uploading ────────────────────────────────────────────────────────────────────────────────────
  private fun upload(now: Long) {
    val base = store.apiUrl.trimEnd('/')
    if (base.isEmpty() || !uplink.anyNetwork()) return
    val due = store.items.values.filter {
      !it.uploaded && now >= it.nextUploadAt && it.key !in busy &&
        (if (it.isAlert) !it.own && !cancelled(it) && !stored(it.alertId) else it.type == "sms" || it.type == "cancel")
    }
    due.forEach { item ->
      busy.add(item.key)
      val url = "$base/relay/${if (item.isAlert) "alerts" else "receipts"}"
      val body = JSONObject(item.message.toString()).put("hops", item.hops)
      network.execute {
        val (status, text) = uplink.post(url, body)
        handler.post {
          busy.remove(item.key)
          when {
            status == 200 -> {
              item.uploaded = true
              if (item.isAlert) keepStoredReceipt(text)
            }
            status in 400..499 && status != 429 && status != 404 -> item.uploaded = true // refused: asking again cannot help
            else -> {
              item.uploadAttempts += 1
              item.nextUploadAt = System.currentTimeMillis() + RelayRules.backoffMs(item.uploadAttempts)
            }
          }
          store.save()
        }
      }
    }
  }

  /** The server's signed "I have it", which travels back towards the person who asked for help. */
  private fun keepStoredReceipt(response: String) {
    val identity = store.identity ?: return
    try {
      val receipt = JSONObject(response).getJSONObject("data").getJSONObject("receipt").put("k", "r")
      RelayMessages.open(receipt.toString().toByteArray(Charsets.UTF_8), identity.serverKey, System.currentTimeMillis())?.let { accept(it, "") }
    } catch (e: Exception) {
      android.util.Log.w("SafeToursRelay", "unexpected server reply")
    }
  }

  // ── texting the authority (relay phones only; the victim's own phone keeps to their contacts) ─────
  private fun textAuthority(now: Long) {
    val identity = store.identity ?: return
    val signal = uplink.cellLevel()
    if (signal <= 0 || !uplink.canText()) return
    val due = store.items.values.filter {
      it.isAlert && !it.own && it.authority.isNotEmpty() && it.smsAttempts < MAX_SMS_ATTEMPTS && "sms:${it.alertId}" !in busy &&
        !texted(it.alertId) && !cancelled(it)
    }
    due.forEach { alert ->
      if (alert.nextSmsAt == 0L) {
        alert.nextSmsAt = now + RelayRules.smsDelayMs(score, Math.random())
        store.save()
      } else if (now >= alert.nextSmsAt) {
        val body = alert.body
        val victim = JSONObject(alert.message.getString("cred"))
        val message = RelayRules.authoritySms(
          victim.optString("name"), victim.optString("phone"),
          if (body.isNull("lat")) null else body.optDouble("lat"), if (body.isNull("lng")) null else body.optDouble("lng"),
          if (body.isNull("acc")) null else body.optDouble("acc"), alert.at, body.optString("note"), alert.hops,
        )
        busy.add("sms:${alert.alertId}")
        alert.smsAttempts += 1 // counted before sending, so a restart cannot send for ever
        alert.nextSmsAt = now + SMS_RETRY_MS
        store.save()
        uplink.text(alert.authority, message) { ok ->
          busy.remove("sms:${alert.alertId}")
          if (ok) accept(RelayMessages.ownReceipt(identity, alert.alertId, "sms", alert.hops, System.currentTimeMillis()), "")
        }
      }
    }
  }

  // ── from the app (call on the engine thread) ─────────────────────────────────────────────────────
  fun createOwnAlert(body: JSONObject): Boolean {
    val identity = store.identity ?: return false
    val now = System.currentTimeMillis()
    val key = "a:${body.getString("id")}:"
    if (!store.items.containsKey(key)) store.add(RelayMessages.ownAlert(identity, body, now))
    if (running) step(now)
    return true
  }

  fun cancelOwnAlert(id: String): Boolean {
    val identity = store.identity ?: return false
    if (store.items.values.none { it.isAlert && it.own && it.alertId == id }) return false
    accept(RelayMessages.ownReceipt(identity, id, "cancel", 0, System.currentTimeMillis()), "")
    return true
  }

  fun snapshot(): Map<String, Any?> {
    val identity = store.identity
    val now = System.currentTimeMillis()
    return mapOf(
      "enabled" to store.enabled,
      "running" to running,
      "hasIdentity" to (identity != null),
      "expiresAt" to (identity?.expiresAt ?: 0L).toDouble(),
      "authorityNumber" to (identity?.authority ?: ""),
      "bluetoothOn" to ble.isOn(),
      "canAdvertise" to ble.canAdvertise,
      "canText" to uplink.canText(),
      "score" to score,
      "peers" to peers.values.count { now - it.seenAt <= RelayRules.PEER_FRESH_MS },
      "carrying" to store.items.values.count { it.isAlert && !it.own },
      "own" to store.items.values.filter { it.isAlert && it.own && !silent(it) }.sortedByDescending { it.at }.map {
        mapOf(
          "id" to it.alertId, "at" to it.at.toDouble(), "handedOn" to it.handedOn, "stored" to stored(it.alertId),
          "authorityTexted" to texted(it.alertId), "cancelled" to cancelled(it), "hasAuthority" to it.authority.isNotEmpty(),
        )
      },
    )
  }

  // ── small things ─────────────────────────────────────────────────────────────────────────────────
  @SuppressLint("WakelockTimeout")
  private fun holdAwake(on: Boolean) {
    try {
      val lock = wakeLock ?: (context.getSystemService(Context.POWER_SERVICE) as PowerManager)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "safetours:relay").apply { setReferenceCounted(false) }.also { wakeLock = it }
      if (on && !lock.isHeld) lock.acquire(10 * 60_000L)
      else if (!on && lock.isHeld) lock.release()
    } catch (e: Exception) {
      android.util.Log.w("SafeToursRelay", "wake lock: ${e.message}")
    }
  }

  private fun tell(title: String, text: String) {
    try {
      val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        manager.createNotificationChannel(NotificationChannel(RESULT_CHANNEL, "SOS relay results", NotificationManager.IMPORTANCE_HIGH))
      }
      val open = context.packageManager.getLaunchIntentForPackage(context.packageName)
        ?.let { PendingIntent.getActivity(context, 0, it, PendingIntent.FLAG_IMMUTABLE) }
      manager.notify(
        title.hashCode(),
        NotificationCompat.Builder(context, RESULT_CHANNEL).setSmallIcon(context.applicationInfo.icon).setContentTitle(title)
          .setContentText(text).setStyle(NotificationCompat.BigTextStyle().bigText(text)).setContentIntent(open).setAutoCancel(true)
          .setPriority(NotificationCompat.PRIORITY_HIGH).build(),
      )
    } catch (e: Exception) {
      android.util.Log.w("SafeToursRelay", "notification: ${e.message}")
    }
  }

  companion object {
    private const val RESULT_CHANNEL = "safetours-relay-result"
    private const val URGENT_MS = 30 * 60_000L
    private const val MAX_SMS_ATTEMPTS = 3
    private const val SMS_RETRY_MS = 45_000L

    @SuppressLint("StaticFieldLeak") // holds the application context only
    @Volatile
    private var instance: RelayEngine? = null

    fun get(context: Context): RelayEngine = instance ?: synchronized(this) {
      instance ?: RelayEngine(context.applicationContext).also { instance = it }
    }
  }
}
