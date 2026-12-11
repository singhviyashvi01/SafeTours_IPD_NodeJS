package expo.modules.safetoursrelay

import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject

/** What the app can ask of the relay. The relay itself runs in RelayEngine, without JavaScript. */
class SafeToursRelayModule : Module() {
  private val context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private fun onEngine(promise: Promise, block: (RelayEngine) -> Any?) {
    val engine = RelayEngine.get(context)
    engine.handler.post {
      try {
        promise.resolve(block(engine))
      } catch (e: Exception) {
        promise.reject("ERR_RELAY", e.message ?: "relay error", e)
      }
    }
  }

  override fun definition() = ModuleDefinition {
    Name("SafeToursRelay")

    AsyncFunction("publicKeyAsync") { return@AsyncFunction RelayDeviceKey.publicKey() }

    AsyncFunction("configureAsync") { apiUrl: String, cred: String, credSig: String, serverKey: String, promise: Promise ->
      onEngine(promise) { engine ->
        engine.store.apiUrl = apiUrl
        engine.store.identity = RelayIdentity(cred, credSig, serverKey)
        true
      }
    }

    // Switches the relay on (or makes sure it is still running). Resolves to null, or why it could not start.
    AsyncFunction("startAsync") { promise: Promise ->
      val ctx = context
      onEngine(promise) { engine ->
        if (engine.store.identity == null) "no_identity"
        else {
          engine.store.enabled = true
          RelayService.start(ctx)
        }
      }
    }

    AsyncFunction("stopAsync") { promise: Promise ->
      val ctx = context
      onEngine(promise) { engine ->
        engine.store.enabled = false
        RelayService.stop(ctx)
        true
      }
    }

    // Sign-out: forget the identity and everything carried.
    AsyncFunction("clearAsync") { promise: Promise ->
      val ctx = context
      onEngine(promise) { engine ->
        RelayService.stop(ctx)
        engine.store.clear()
        true
      }
    }

    // The user's own SOS. Resolves to "sent_to_relay", or why it is not being broadcast.
    AsyncFunction("sendAlertAsync") { alert: Map<String, Any?>, promise: Promise ->
      val ctx = context
      onEngine(promise) { engine ->
        val body = JSONObject()
        for (name in listOf("id", "at", "lat", "lng", "acc", "fix", "note", "kind")) {
          val value = alert[name] ?: continue
          // JavaScript numbers arrive as doubles; times must stay whole numbers
          body.put(name, if ((name == "at" || name == "fix") && value is Number) value.toLong() else value)
        }
        when {
          !engine.store.enabled -> "relay_off"
          !engine.createOwnAlert(body) -> "no_identity"
          else -> RelayService.start(ctx) ?: "sent_to_relay"
        }
      }
    }

    AsyncFunction("cancelAlertAsync") { id: String, promise: Promise ->
      onEngine(promise) { engine -> engine.cancelOwnAlert(id) }
    }

    AsyncFunction("statusAsync") { promise: Promise ->
      onEngine(promise) { engine -> engine.snapshot() }
    }
  }
}
