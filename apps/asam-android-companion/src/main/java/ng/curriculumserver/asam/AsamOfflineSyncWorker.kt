package ng.curriculumserver.asam

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject

data class QueuedAsamEvent(
    val eventId: String,
    val nonce: String,
    val eventType: String,
    val eventOccurredAt: String,
    val lat: Double,
    val lng: Double,
    val accuracyMeters: Double,
    val isMockLocationFlagged: Boolean,
)

/**
 * WorkManager worker that signs queued campus entry/exit transitions using AndroidKeyStore
 * ECDSA P-256 keys and delivers them idempotently to /api/v1/asam/events/signed when connectivity returns.
 */
class AsamOfflineSyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    companion object {
        private const val PREFS_NAME = "asam_offline_event_queue"
        private const val KEY_QUEUE = "events_json"
        private const val WORK_NAME = "asam_offline_sync"

        fun enqueueSignedEvent(context: Context, event: QueuedAsamEvent) {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val existing = JSONArray(prefs.getString(KEY_QUEUE, "[]") ?: "[]")
            existing.put(
                JSONObject().apply {
                    put("eventId", event.eventId)
                    put("nonce", event.nonce)
                    put("eventType", event.eventType)
                    put("eventOccurredAt", event.eventOccurredAt)
                    put("lat", event.lat)
                    put("lng", event.lng)
                    put("accuracyMeters", event.accuracyMeters)
                    put("isMockLocationFlagged", event.isMockLocationFlagged)
                },
            )
            prefs.edit().putString(KEY_QUEUE, existing.toString()).apply()
            scheduleFlush(context)
        }

        fun scheduleFlush(context: Context) {
            val request = OneTimeWorkRequestBuilder<AsamOfflineSyncWorker>()
                .setConstraints(
                    Constraints.Builder()
                        .setRequiredNetworkType(NetworkType.CONNECTED)
                        .build(),
                )
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(
                WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                request,
            )
        }
    }

    override suspend fun doWork(): Result {
        val prefs = applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val configPrefs = applicationContext.getSharedPreferences("asam_device_config", Context.MODE_PRIVATE)
        val baseUrl = configPrefs.getString("baseUrl", null) ?: return Result.success()
        val tenantId = configPrefs.getString("tenantId", null) ?: return Result.success()
        val schoolInstanceId = configPrefs.getString("schoolInstanceId", null) ?: return Result.success()
        val teacherId = configPrefs.getString("teacherId", null) ?: return Result.success()
        val deviceId = configPrefs.getString("mobileDeviceId", null) ?: return Result.success()

        val queue = JSONArray(prefs.getString(KEY_QUEUE, "[]") ?: "[]")
        if (queue.length() == 0) return Result.success()

        val keystore = AsamDeviceKeystoreManager()
        val http = OkHttpClient()
        val remaining = JSONArray()

        for (i in 0 until queue.length()) {
            val item = queue.getJSONObject(i)
            val eventId = item.getString("eventId")
            val nonce = item.getString("nonce")
            val occurredAt = item.getString("eventOccurredAt")
            val lat = item.getDouble("lat")
            val lng = item.getDouble("lng")

            val canonicalEnvelope = listOf(
                tenantId,
                schoolInstanceId,
                deviceId,
                occurredAt,
                nonce,
                eventId,
            ).joinToString("|")

            val payloadCanonical = listOf(
                eventId,
                nonce,
                deviceId,
                teacherId,
                item.getString("eventType"),
                occurredAt,
                String.format("%.6f", lat),
                String.format("%.6f", lng),
                "offline",
            ).joinToString("|")

            val envelopeSig = keystore.signCanonicalPayload(canonicalEnvelope)
            val payloadSig = keystore.signCanonicalPayload(payloadCanonical)

            val bodyJson = JSONObject().apply {
                put("tenantId", tenantId)
                put("schoolInstanceId", schoolInstanceId)
                put("deviceId", deviceId)
                put("teacherId", teacherId)
                put("timestampIso", occurredAt)
                put("nonce", nonce)
                put("signatureHex", envelopeSig)
                put("signatureAlgorithm", "ECDSA_P256")
                put("offlineCaptured", true)
                put(
                    "payload",
                    JSONObject().apply {
                        put("eventId", eventId)
                        put("nonce", nonce)
                        put("deviceId", deviceId)
                        put("teacherId", teacherId)
                        put("eventType", item.getString("eventType"))
                        put("eventOccurredAt", occurredAt)
                        put("coordinates", JSONObject().apply { put("lat", lat); put("lng", lng) })
                        put("accuracyMeters", item.getDouble("accuracyMeters"))
                        put("isMockLocationFlagged", item.getBoolean("isMockLocationFlagged"))
                        put("isOfflineQueued", true)
                        put("signatureAlgorithm", "ECDSA_P256")
                        put("signature", payloadSig)
                    },
                )
            }

            val req = Request.Builder()
                .url("${baseUrl.trimEnd('/')}/api/v1/asam/events/signed")
                .addHeader("x-tenant-id", tenantId)
                .addHeader("x-school-instance-id", schoolInstanceId)
                .addHeader("x-actor-id", teacherId)
                .addHeader("x-actor-role", "teacher")
                .addHeader("x-product-origin", "curriculum_flow_school_instance")
                .post(bodyJson.toString().toRequestBody("application/json".toMediaType()))
                .build()

            try {
                http.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful && resp.code != 409) {
                        remaining.put(item)
                    }
                }
            } catch (_: Exception) {
                remaining.put(item)
            }
        }

        prefs.edit().putString(KEY_QUEUE, remaining.toString()).apply()
        return if (remaining.length() > 0) Result.retry() else Result.success()
    }
}
