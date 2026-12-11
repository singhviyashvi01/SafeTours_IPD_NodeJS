package expo.modules.safetoursrelay

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/** Keeps the relay alive with the screen locked. Android requires the permanent notification. */
class RelayService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val engine = RelayEngine.get(this)
    try {
      val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE else 0
      ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(), type)
    } catch (e: Exception) {
      android.util.Log.w("SafeToursRelay", "cannot run in the foreground: ${e.message}")
      stopSelf()
      return START_NOT_STICKY
    }
    if (!engine.store.enabled || missingPermission(this) != null) {
      stopSelf()
      return START_NOT_STICKY
    }
    engine.start()
    return START_STICKY // Android restarts it if it was killed for memory
  }

  override fun onDestroy() {
    RelayEngine.get(this).stop()
    super.onDestroy()
  }

  private fun notification(): android.app.Notification {
    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      manager.createNotificationChannel(NotificationChannel(CHANNEL, "Safety relay", NotificationManager.IMPORTANCE_LOW))
    }
    val open = packageManager.getLaunchIntentForPackage(packageName)?.let { PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE) }
    return NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(applicationInfo.icon)
      .setContentTitle("Safety relay on")
      .setContentText("This phone can pass on nearby SOS alerts by Bluetooth.")
      .setContentIntent(open)
      .setOngoing(true)
      .build()
  }

  companion object {
    private const val CHANNEL = "safetours-relay"
    private const val NOTIFICATION_ID = 8801

    fun missingPermission(context: Context): String? {
      val needed = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        listOf(Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT, Manifest.permission.BLUETOOTH_ADVERTISE)
      } else listOf(Manifest.permission.ACCESS_FINE_LOCATION)
      return needed.firstOrNull { ContextCompat.checkSelfPermission(context, it) != PackageManager.PERMISSION_GRANTED }
    }

    /** Null when it started, else why not. Android may refuse to start it while the app is in the background. */
    fun start(context: Context): String? {
      if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE)) return "no_ble"
      if (missingPermission(context) != null) return "no_permission"
      return try {
        ContextCompat.startForegroundService(context, Intent(context, RelayService::class.java))
        null
      } catch (e: Exception) {
        "background_start_blocked"
      }
    }

    fun stop(context: Context) {
      context.stopService(Intent(context, RelayService::class.java))
    }
  }
}
