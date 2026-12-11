package expo.modules.safetoursrelay

import org.json.JSONObject

/**
 * Turns what arrived over Bluetooth into an item to carry, or null. Nothing unsigned is ever carried, texted or
 * uploaded. Server side of the same format: backend/src/services/relay/relayProtocol.js.
 */
object RelayMessages {
  private val ID = Regex("^[A-Za-z0-9-]{8,64}$")

  private class Signed(val body: JSONObject, val uid: String, val authority: String)

  /** Signed by a phone whose identity the server issued. */
  private fun openByDevice(message: JSONObject, serverKey: ByteArray): Signed? {
    val cred = message.optString("cred")
    val body = message.optString("body")
    if (!RelayRules.verify(serverKey, cred.toByteArray(Charsets.UTF_8), unb64(message.optString("credSig")))) return null
    val identity = JSONObject(cred)
    if (!RelayRules.verify(unb64(identity.optString("key")), body.toByteArray(Charsets.UTF_8), unb64(message.optString("sig")))) return null
    val content = JSONObject(body)
    if (content.optLong("at") > identity.optLong("exp")) return null
    return Signed(content, identity.optString("uid"), identity.optString("auth"))
  }

  private fun copy(message: JSONObject, vararg keys: String) = JSONObject().apply { keys.forEach { if (message.has(it)) put(it, message.getString(it)) } }

  fun open(raw: ByteArray, serverKey: String, now: Long): RelayItem? = try {
    val message = JSONObject(String(raw, Charsets.UTF_8))
    val key = unb64(serverKey)
    val hops = message.optInt("hops").coerceIn(0, RelayRules.MAX_HOPS) + 1
    if (message.optString("k") == "a") {
      val signed = openByDevice(message, key)
      val id = signed?.body?.optString("id") ?: ""
      val at = signed?.body?.optLong("at") ?: 0L
      if (signed == null || !ID.matches(id) || RelayRules.isExpired(at, now)) null
      else RelayItem("a", id, "", signed.uid, signed.authority, copy(message, "body", "sig", "cred", "credSig"), at, hops, now)
    } else {
      val body = JSONObject(message.getString("body"))
      val type = body.optString("type")
      val id = body.optString("id")
      val at = body.optLong("at")
      var uid = ""
      val genuine = when (type) {
        "stored" -> RelayRules.verify(key, message.getString("body").toByteArray(Charsets.UTF_8), unb64(message.optString("sig")))
        "sms", "cancel" -> openByDevice(message, key)?.also { uid = it.uid } != null
        else -> false
      }
      if (!genuine || !ID.matches(id) || RelayRules.isExpired(at, now)) null
      else RelayItem("r", id, type, uid, "", copy(message, "body", "sig", "cred", "credSig"), at, hops, now)
    }
  } catch (e: Exception) {
    null
  }

  /** The user's own SOS, signed by this phone. */
  fun ownAlert(identity: RelayIdentity, body: JSONObject, now: Long): RelayItem {
    val text = body.toString()
    val message = JSONObject().put("body", text).put("sig", RelayDeviceKey.sign(text)).put("cred", identity.cred).put("credSig", identity.credSig)
    return RelayItem("a", body.getString("id"), "", identity.uid, identity.authority, message, body.getLong("at"), 0, now, own = true)
  }

  /** A receipt made by this phone: "I texted the authority" or "I cancelled". */
  fun ownReceipt(identity: RelayIdentity, id: String, type: String, hops: Int, now: Long): RelayItem {
    val text = JSONObject().put("id", id).put("type", type).put("at", now).put("hops", hops).toString()
    val message = JSONObject().put("body", text).put("sig", RelayDeviceKey.sign(text)).put("cred", identity.cred).put("credSig", identity.credSig)
    return RelayItem("r", id, type, identity.uid, "", message, now, 0, now, own = true)
  }
}
