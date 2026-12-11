import expo.modules.safetoursrelay.RelayFrames
import expo.modules.safetoursrelay.RelayRules
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.Base64

/**
 * Checks the relay rules on a laptop, without a phone (run by scripts: see backend/src/services/relay/kotlinCheck.js).
 * Outside android/ on purpose, so the app build never sees it.
 */
private var failures = 0
private var passed = 0

private fun check(name: String, ok: Boolean) {
  if (ok) passed++ else {
    failures++
    println("FAIL: $name")
  }
}

private class Phone(val id: String, val score: Int) {
  var hops = -1
  var heldSince = 0L
  var sprayed = 0
  val sentTo = HashSet<String>()
}

/** Phones in a line, each hearing only its neighbours. Returns the time the best-connected one got the alert. */
private fun chain(scores: List<Int>, limitMs: Long = 600_000L): Pair<Long?, Int> {
  val phones = scores.mapIndexed { i, s -> Phone("n$i", s) }
  phones[0].hops = 0
  var now = 0L
  while (now <= limitMs) {
    for (i in phones.indices) {
      val me = phones[i]
      if (me.hops < 0) continue
      val near = listOf(i - 1, i + 1).filter { it in phones.indices }.map { RelayRules.Peer(phones[it].id, phones[it].score, -60, now) }
      val choice = RelayRules.choosePeer(true, me.hops, i == 0, false, me.sentTo, me.sprayed, me.heldSince, me.score, near, emptyMap(), now) ?: continue
      val other = phones.first { it.id == choice.peer.nodeId }
      me.sentTo.add(other.id)
      if (choice.spray) me.sprayed++
      if (other.hops < 0) {
        other.hops = me.hops + 1
        other.heldSince = now
        other.sentTo.add(me.id)
      }
    }
    if (phones.last().hops >= 0) return now to phones.last().hops
    now += 1_000L
  }
  return null to -1
}

fun main(args: Array<String>) {
  // score
  check("no way out scores 0", RelayRules.uplinkScore(false, 0) == 0)
  check("internet and full signal scores 100", RelayRules.uplinkScore(true, 4) == 100)
  check("more bars score more", RelayRules.uplinkScore(false, 3) > RelayRules.uplinkScore(false, 1))

  // choosing
  val peers = listOf(RelayRules.Peer("weak", 0, -40, 0), RelayRules.Peer("good", 60, -80, 0))
  val pick = RelayRules.choosePeer(true, 0, true, false, emptySet(), 0, 0, 0, peers, emptyMap(), 0)
  check("a clearly better phone gets it at once, even if farther", pick?.peer?.nodeId == "good" && !pick.spray)
  val onlyWeak = listOf(RelayRules.Peer("weak", 0, -40, 0))
  check("an equal phone does not get it at once", RelayRules.choosePeer(true, 1, false, false, emptySet(), 0, 0, 0, onlyWeak, emptyMap(), 0) == null)
  val later = listOf(RelayRules.Peer("weak", 0, -40, 25_000))
  check("after waiting it does, as a spare copy", RelayRules.choosePeer(true, 1, false, false, emptySet(), 0, 0, 0, later, emptyMap(), 25_000)?.spray == true)
  check("spare copies are limited", RelayRules.choosePeer(true, 1, false, false, emptySet(), RelayRules.MAX_SPRAY, 0, 0, later, emptyMap(), 25_000) == null)
  check("never beyond the hop limit", RelayRules.choosePeer(true, RelayRules.MAX_HOPS, false, false, emptySet(), 0, 0, 0, peers, emptyMap(), 0) == null)
  check("a finished alert stops", RelayRules.choosePeer(true, 1, false, true, emptySet(), 0, 0, 0, peers, emptyMap(), 0) == null)
  check("a receipt goes to anyone", RelayRules.choosePeer(false, 1, false, true, emptySet(), 0, 0, 90, onlyWeak, emptyMap(), 0) != null)
  check("never twice to the same phone", RelayRules.choosePeer(true, 0, true, false, setOf("good", "weak"), 0, 0, 0, peers, emptyMap(), 0) == null)
  check("a failed phone is left alone for a while", RelayRules.choosePeer(true, 0, true, false, emptySet(), 0, 0, 0, peers, mapOf("good" to 5_000L), 0) == null)
  check("a phone not heard lately is ignored", RelayRules.choosePeer(true, 0, true, false, emptySet(), 0, 0, 0, peers, emptyMap(), 60_000) == null)

  // multi-hop A -> B -> C -> D
  val uphill = chain(listOf(0, 20, 40, 90))
  check("uphill chain arrives at once over 3 hops", uphill.first == 0L && uphill.second == 3)
  val dead = chain(listOf(0, 0, 0, 90))
  check("through a dead zone it still arrives, after the patience time", dead.second == 3 && dead.first!! in 5_000L..60_000L)
  println("simulated chain times (ms): uphill=${uphill.first} dead-zone=${dead.first}")
  check("too long a chain stops at the hop limit", chain(List(10) { 0 }).first == null)

  // stopping, timing
  check("stored and texted: done", RelayRules.isDone(true, true, true, false))
  check("stored only, with an authority: not done", !RelayRules.isDone(true, false, true, false))
  check("texted only: not done", !RelayRules.isDone(false, true, true, false))
  check("cancelled: done", RelayRules.isDone(false, false, true, true))
  check("better phone texts sooner", RelayRules.smsDelayMs(90, 0.99) < RelayRules.smsDelayMs(20, 0.0))
  check("backoff grows and is capped", RelayRules.backoffMs(1) == 5_000L && RelayRules.backoffMs(2) == 15_000L && RelayRules.backoffMs(20) == 300_000L)
  check("old and future alerts expire", RelayRules.isExpired(0, 7 * 3_600_000L) && RelayRules.isExpired(3_600_000L, 0))

  // authority text
  val sms = RelayRules.authoritySms("Asha\nRao", "9000000001", 19.07612, 72.87771, 12.4, 1_796_983_200_000L, "twisted ankle", 3)
  check("sms has who, where, accuracy and hops", listOf("Asha Rao", "ph 9000000001", "q=19.07612,72.87771", "+/-12m", "\"twisted ankle\"", "3 phone(s)").all { it in sms })
  check("sms without a fix says so", "Location unavailable." in RelayRules.authoritySms("", "", null, null, null, 0, "", 1))
  check("sms fits two segments", sms.length <= 306)

  // advert and framing
  val advert = RelayRules.encodeAdvert(byteArrayOf(1, 2, 3, 4), 70)
  check("advert round trip", RelayRules.decodeAdvert(advert) == ("01020304" to 70))
  check("foreign advert ignored", RelayRules.decodeAdvert(byteArrayOf(9, 9, 9, 9, 9, 9, 9, 9)) == null)
  val messages = listOf(ByteArray(900) { (it % 100).toByte() }, "hello".toByteArray())
  val stream = messages.fold(ByteArray(0)) { all, m -> all + RelayFrames.frame(m) }
  for (size in listOf(20, 182, 500)) {
    val r = RelayFrames.Reassembler()
    val got = RelayFrames.chunks(stream, size).flatMap { r.add(it) }
    check("framing at $size bytes", got.size == 2 && got[0].contentEquals(messages[0]) && got[1].contentEquals(messages[1]))
  }
  check("nonsense length is dropped", RelayFrames.Reassembler().add(byteArrayOf(127, 0, 0, 0, 1)).isEmpty())

  // signatures between Node and Java: args = publicKey, text, signature (all base64) from Node
  val d = Base64.getDecoder()
  check("Java accepts Node's signature", RelayRules.verify(d.decode(args[0]), d.decode(args[1]), d.decode(args[2])))
  check("Java rejects a changed text", !RelayRules.verify(d.decode(args[0]), d.decode(args[1]) + 1, d.decode(args[2])))
  val pair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
  val text = "{\"id\":\"alert-0001\"}"
  val signature = Signature.getInstance("SHA256withECDSA").run {
    initSign(pair.private)
    update(text.toByteArray())
    sign()
  }
  val e = Base64.getEncoder()
  println("JAVA ${e.encodeToString(pair.public.encoded)} ${e.encodeToString(text.toByteArray())} ${e.encodeToString(signature)}")

  println("kotlin checks: $passed passed, $failures failed")
  if (failures > 0) kotlin.system.exitProcess(1)
}
