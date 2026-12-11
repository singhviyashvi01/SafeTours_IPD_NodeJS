package expo.modules.safetoursrelay

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec

fun b64(bytes: ByteArray): String = Base64.encodeToString(bytes, Base64.NO_WRAP)
fun unb64(text: String): ByteArray = try {
  Base64.decode(text, Base64.DEFAULT)
} catch (e: IllegalArgumentException) {
  ByteArray(0)
}

/** This phone's signing key. It is made inside the Android Keystore and never leaves it. */
object RelayDeviceKey {
  private const val ALIAS = "safetours_relay"

  private fun store(): KeyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

  fun publicKey(): String {
    val existing = store().getCertificate(ALIAS)
    if (existing != null) return b64(existing.publicKey.encoded)
    val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
    generator.initialize(
      KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY)
        .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
        .setDigests(KeyProperties.DIGEST_SHA256)
        .build()
    )
    return b64(generator.generateKeyPair().public.encoded)
  }

  fun sign(text: String): String {
    val key = store().getKey(ALIAS, null) as PrivateKey
    return Signature.getInstance("SHA256withECDSA").run {
      initSign(key)
      update(text.toByteArray(Charsets.UTF_8))
      b64(sign())
    }
  }
}

/** The identity the server signed for this phone, and the server's public key to check other phones with. */
data class RelayIdentity(val cred: String, val credSig: String, val serverKey: String) {
  private val json = JSONObject(cred)
  val uid: String = json.optString("uid")
  val authority: String = json.optString("auth")
  val expiresAt: Long = json.optLong("exp")
}

/** One thing this phone is carrying: an alert (kind "a") or a receipt (kind "r"). */
class RelayItem(
  val kind: String,
  val alertId: String,
  val type: String, // receipts: stored | sms | cancel
  val uid: String, // who signed it (empty for the server's own "stored")
  val authority: String, // alerts: the number the server put in the victim's identity
  val message: JSONObject, // what is sent on, without hops / via
  val at: Long,
  var hops: Int,
  var heldSince: Long,
  val own: Boolean = false,
) {
  val sentTo = HashSet<String>()
  var sprayed = 0
  var handedOn = 0
  var uploaded = false
  var uploadAttempts = 0
  var nextUploadAt = 0L
  var smsAttempts = 0
  var nextSmsAt = 0L

  val key: String get() = "$kind:$alertId:$type"
  val isAlert: Boolean get() = kind == "a"
  val body: JSONObject get() = JSONObject(message.getString("body"))

  fun wire(nodeId: String): ByteArray = JSONObject(message.toString()).put("k", kind).put("hops", hops).put("via", nodeId).toString().toByteArray(Charsets.UTF_8)

  fun toJson(): JSONObject = JSONObject()
    .put("kind", kind).put("alertId", alertId).put("type", type).put("uid", uid).put("authority", authority).put("message", message)
    .put("at", at).put("hops", hops).put("heldSince", heldSince).put("own", own).put("sentTo", JSONArray(sentTo.toList()))
    .put("sprayed", sprayed).put("handedOn", handedOn).put("uploaded", uploaded).put("uploadAttempts", uploadAttempts)
    .put("nextUploadAt", nextUploadAt).put("smsAttempts", smsAttempts).put("nextSmsAt", nextSmsAt)

  companion object {
    fun fromJson(o: JSONObject) = RelayItem(
      o.getString("kind"), o.getString("alertId"), o.optString("type"), o.optString("uid"), o.optString("authority"),
      o.getJSONObject("message"), o.getLong("at"), o.getInt("hops"), o.getLong("heldSince"), o.optBoolean("own"),
    ).apply {
      val sent = o.optJSONArray("sentTo") ?: JSONArray()
      for (i in 0 until sent.length()) sentTo.add(sent.getString(i))
      sprayed = o.optInt("sprayed")
      handedOn = o.optInt("handedOn")
      uploaded = o.optBoolean("uploaded")
      uploadAttempts = o.optInt("uploadAttempts")
      nextUploadAt = o.optLong("nextUploadAt")
      smsAttempts = o.optInt("smsAttempts")
      nextSmsAt = o.optLong("nextSmsAt")
    }
  }
}

/** Kept on disk, so a restarted phone or service still carries what it was given. */
class RelayStore(context: Context) {
  private val prefs = context.getSharedPreferences("safetours_relay", Context.MODE_PRIVATE)
  val items = LinkedHashMap<String, RelayItem>()

  init {
    try {
      val saved = JSONArray(prefs.getString("items", "[]"))
      for (i in 0 until saved.length()) RelayItem.fromJson(saved.getJSONObject(i)).let { items[it.key] = it }
    } catch (e: Exception) {
      // unreadable: start empty rather than crash the service
    }
  }

  var enabled: Boolean
    get() = prefs.getBoolean("enabled", false)
    set(value) = prefs.edit().putBoolean("enabled", value).apply()

  var apiUrl: String
    get() = prefs.getString("apiUrl", "") ?: ""
    set(value) = prefs.edit().putString("apiUrl", value).apply()

  var identity: RelayIdentity?
    get() = try {
      val cred = prefs.getString("cred", null)
      if (cred == null) null else RelayIdentity(cred, prefs.getString("credSig", "") ?: "", prefs.getString("serverKey", "") ?: "")
    } catch (e: Exception) {
      null
    }
    set(value) = prefs.edit().putString("cred", value?.cred).putString("credSig", value?.credSig).putString("serverKey", value?.serverKey).apply()

  fun save() {
    prefs.edit().putString("items", JSONArray(items.values.map { it.toJson() }).toString()).apply()
  }

  fun add(item: RelayItem) {
    items[item.key] = item
    while (items.size > RelayRules.MAX_ITEMS) {
      val victim = items.values.firstOrNull { !it.own } ?: break
      items.remove(victim.key)
    }
    save()
  }

  fun clear() {
    items.clear()
    prefs.edit().clear().apply()
  }
}
