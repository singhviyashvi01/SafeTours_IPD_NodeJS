package expo.modules.safetoursrelay

import java.nio.ByteBuffer
import java.security.KeyFactory
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * The relay's decision rules. Plain Kotlin with no Android imports, so they can be tested on a laptop
 * (modules/safetours-relay/test/RelayCoreCheck.kt).
 *
 * Forwarding is "gradient first, spray as a last resort":
 *  - every phone announces how good its own way out is (0..100: internet, mobile signal);
 *  - an alert is handed at once to a neighbour that is clearly BETTER placed;
 *  - if none appears for a while, a few copies are handed to other neighbours anyway, because one of them may
 *    walk into coverage (otherwise the alert would be stuck in a dead zone for ever);
 *  - receipts ("stored", "authority texted", "cancelled") go to every neighbour and tell phones to stop.
 */
object RelayRules {
  const val MAX_HOPS = 6
  const val BETTER_MARGIN = 10
  const val PATIENCE_MS = 20_000L
  const val ORIGIN_PATIENCE_MS = 5_000L // the person asking for help does not wait as long
  const val MAX_SPRAY = 4
  const val PEER_FRESH_MS = 30_000L
  const val RETRY_PEER_MS = 8_000L
  const val TTL_MS = 6 * 3_600_000L
  const val MAX_FUTURE_MS = 10 * 60_000L
  const val MAX_ITEMS = 40
  const val MAX_ALERTS_PER_USER_HOUR = 5

  /** cellLevel: 0 = no mobile service, 1..4 = signal bars. */
  fun uplinkScore(internet: Boolean, cellLevel: Int): Int {
    val cell = if (cellLevel <= 0) 0 else 20 + cellLevel.coerceAtMost(4) * 30 / 4
    return (if (internet) 50 else 0) + cell
  }

  data class Peer(val nodeId: String, val score: Int, val rssi: Int, val seenAt: Long)

  data class Choice(val peer: Peer, val spray: Boolean)

  /**
   * Which neighbour should get this item now, if any.
   * @param done an alert that is already fully delivered or cancelled is not passed on any more
   * @param blocked neighbours that failed recently: nodeId -> not before
   */
  fun choosePeer(
    isAlert: Boolean, hops: Int, own: Boolean, done: Boolean, sentTo: Set<String>, sprayed: Int, heldSince: Long,
    myScore: Int, peers: Collection<Peer>, blocked: Map<String, Long>, now: Long,
  ): Choice? {
    if ((isAlert && done) || hops >= MAX_HOPS) return null
    val open = peers.filter { now - it.seenAt <= PEER_FRESH_MS && it.nodeId !in sentTo && now >= (blocked[it.nodeId] ?: 0L) }
    val order = compareBy<Peer>({ it.score }, { it.rssi })
    if (!isAlert) return open.maxWithOrNull(order)?.let { Choice(it, false) }
    open.filter { it.score >= myScore + BETTER_MARGIN }.maxWithOrNull(order)?.let { return Choice(it, false) }
    val patience = if (own) ORIGIN_PATIENCE_MS else PATIENCE_MS
    if (now - heldSince < patience || sprayed >= MAX_SPRAY) return null
    return open.maxWithOrNull(order)?.let { Choice(it, true) }
  }

  /** Several phones with signal hear the same alert: the best placed one waits least and the others cancel. */
  fun smsDelayMs(score: Int, random: Double): Long = (100 - score.coerceIn(0, 100)) * 60L + (random * 2500).toLong()

  fun backoffMs(attempt: Int): Long = (5_000L * Math.pow(3.0, (attempt - 1).coerceAtLeast(0).toDouble()).toLong()).coerceAtMost(300_000L)

  fun isDone(stored: Boolean, authorityTexted: Boolean, hasAuthority: Boolean, cancelled: Boolean): Boolean =
    cancelled || (stored && (authorityTexted || !hasAuthority))

  fun isExpired(at: Long, now: Long): Boolean = now - at > TTL_MS || at - now > MAX_FUTURE_MS

  /** The text a relay phone sends to the authority. Only the victim's own details: never their contacts. */
  fun authoritySms(name: String, phone: String, lat: Double?, lng: Double?, accuracy: Double?, at: Long, note: String, hops: Int): String {
    val clean = { s: String, max: Int -> s.replace(Regex("\\s+"), " ").trim().take(max) }
    val time = SimpleDateFormat("d MMM HH:mm", Locale.US).apply { timeZone = TimeZone.getTimeZone("Asia/Kolkata") }.format(Date(at))
    val who = clean(name, 30).ifEmpty { "A SafeTours user" } + (if (phone.isNotBlank()) ", ph ${clean(phone, 16)}," else "")
    val where = if (lat != null && lng != null) {
      "Loc: https://maps.google.com/?q=${String.format(Locale.US, "%.5f,%.5f", lat, lng)}" + (if (accuracy != null) " (+/-${Math.round(accuracy)}m)" else "")
    } else "Location unavailable."
    val extra = clean(note, 60).let { if (it.isEmpty()) "" else " \"$it\"" }
    return "SafeTours SOS: $who needs help.$extra $where at $time IST. Passed on by $hops phone(s)."
  }

  // ── announcement: 'S','T', version, 4-byte random node id, score ─────────────────────────────────
  fun encodeAdvert(nodeId: ByteArray, score: Int): ByteArray = byteArrayOf(0x53, 0x54, 1) + nodeId.copyOf(4) + byteArrayOf(score.coerceIn(0, 100).toByte())

  fun decodeAdvert(data: ByteArray?): Pair<String, Int>? {
    if (data == null || data.size < 8 || data[0] != 0x53.toByte() || data[1] != 0x54.toByte() || data[2] != 1.toByte()) return null
    return hex(data.copyOfRange(3, 7)) to data[7].toInt().coerceIn(0, 100)
  }

  fun hex(bytes: ByteArray): String = bytes.joinToString("") { String.format("%02x", it.toInt() and 0xff) }

  // ── signatures (ECDSA P-256 / SHA-256, DER; matches the Node server) ─────────────────────────────
  fun verify(publicKeySpki: ByteArray, data: ByteArray, signature: ByteArray): Boolean = try {
    val key = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(publicKeySpki))
    Signature.getInstance("SHA256withECDSA").run {
      initVerify(key)
      update(data)
      verify(signature)
    }
  } catch (e: Exception) {
    false
  }
}

/** A message crosses Bluetooth as [4-byte length][bytes], cut into pieces that fit one write. */
object RelayFrames {
  const val MAX_MESSAGE = 8_192

  fun frame(payload: ByteArray): ByteArray = ByteBuffer.allocate(4 + payload.size).putInt(payload.size).put(payload).array()

  fun chunks(data: ByteArray, size: Int): List<ByteArray> = (0 until data.size step size).map { data.copyOfRange(it, minOf(it + size, data.size)) }

  class Reassembler {
    private var buffer = ByteArray(0)

    /** Adds one piece; returns the messages completed by it. Nonsense lengths reset the stream. */
    fun add(piece: ByteArray): List<ByteArray> {
      buffer += piece
      val out = ArrayList<ByteArray>()
      while (buffer.size >= 4) {
        val length = ByteBuffer.wrap(buffer, 0, 4).int
        if (length <= 0 || length > MAX_MESSAGE) {
          buffer = ByteArray(0)
          break
        }
        if (buffer.size < 4 + length) break
        out.add(buffer.copyOfRange(4, 4 + length))
        buffer = buffer.copyOfRange(4 + length, buffer.size)
      }
      return out
    }
  }
}
