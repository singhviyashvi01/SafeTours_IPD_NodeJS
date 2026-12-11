package expo.modules.safetoursrelay

import android.Manifest
import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Handler
import android.provider.Settings
import android.telephony.SmsManager
import android.telephony.SubscriptionManager
import android.telephony.TelephonyManager
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID

/** The phone's own ways out: how good they are, uploading to the server, and texting. */
class RelayUplink(private val context: Context, private val handler: Handler) {

  private fun capabilities(): NetworkCapabilities? = try {
    val manager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    manager.getNetworkCapabilities(manager.activeNetwork)
  } catch (e: Exception) {
    null
  }

  /** Android checked that the internet really answers. */
  fun internet(): Boolean = capabilities()?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true

  /** Some network is there: worth trying the upload (a test server on the same Wi-Fi counts). */
  fun anyNetwork(): Boolean = capabilities()?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true

  /** 0 = cannot text; 1..4 = signal bars. */
  @Suppress("DEPRECATION")
  fun cellLevel(): Int = try {
    val telephony = context.getSystemService(Context.TELEPHONY_SERVICE) as TelephonyManager
    when {
      !context.packageManager.hasSystemFeature(PackageManager.FEATURE_TELEPHONY) -> 0
      Settings.Global.getInt(context.contentResolver, Settings.Global.AIRPLANE_MODE_ON, 0) != 0 -> 0
      telephony.simState != TelephonyManager.SIM_STATE_READY -> 0
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.P -> telephony.signalStrength?.level ?: 0
      else -> if (telephony.networkOperator.isNullOrEmpty()) 0 else 2
    }
  } catch (e: Exception) {
    0
  }

  fun canText(): Boolean = ContextCompat.checkSelfPermission(context, Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED

  /** Runs on the caller's (network) thread. Returns the HTTP status (0 = unreachable) and the body. */
  fun post(url: String, body: JSONObject): Pair<Int, String> {
    var connection: HttpURLConnection? = null
    return try {
      connection = (URL(url).openConnection() as HttpURLConnection).apply {
        requestMethod = "POST"
        connectTimeout = 15_000
        readTimeout = 15_000
        doOutput = true
        setRequestProperty("Content-Type", "application/json")
      }
      connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
      val status = connection.responseCode
      val text = (if (status < 400) connection.inputStream else connection.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
      status to text
    } catch (e: Exception) {
      0 to ""
    } finally {
      connection?.disconnect()
    }
  }

  /** True only when the radio confirmed every part; `done` runs once on the engine thread. */
  @Suppress("DEPRECATION")
  fun text(number: String, message: String, done: (Boolean) -> Unit) {
    if (!canText()) return done(false)
    var finished = false
    var receiver: BroadcastReceiver? = null
    val finish = { ok: Boolean ->
      if (!finished) {
        finished = true
        try {
          receiver?.let { context.unregisterReceiver(it) }
        } catch (e: Exception) {
          // already gone
        }
        done(ok)
      }
    }
    try {
      val subscription = SubscriptionManager.getDefaultSmsSubscriptionId()
      val chosen = subscription != SubscriptionManager.INVALID_SUBSCRIPTION_ID
      val sms = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        context.getSystemService(SmsManager::class.java).let { if (chosen) it.createForSubscriptionId(subscription) else it }
      } else if (chosen) SmsManager.getSmsManagerForSubscriptionId(subscription) else SmsManager.getDefault()

      val parts = sms.divideMessage(message)
      val action = "expo.modules.safetoursrelay.SENT." + UUID.randomUUID()
      var remaining = parts.size
      var failed = false
      val sent = object : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
          if (resultCode != Activity.RESULT_OK) failed = true
          remaining -= 1
          if (remaining == 0) finish(!failed)
        }
      }
      receiver = sent
      ContextCompat.registerReceiver(context, sent, IntentFilter(action), null, handler, ContextCompat.RECEIVER_NOT_EXPORTED)
      handler.postDelayed({ finish(false) }, 30_000)
      val intents = ArrayList(parts.indices.map { PendingIntent.getBroadcast(context, it, Intent(action).setPackage(context.packageName), PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_IMMUTABLE) })
      sms.sendMultipartTextMessage(number, null, parts, intents, null)
    } catch (e: Exception) {
      finish(false)
    }
  }
}
