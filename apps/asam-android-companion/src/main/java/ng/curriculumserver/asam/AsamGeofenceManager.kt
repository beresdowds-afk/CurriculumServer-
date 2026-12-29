package ng.curriculumserver.asam

import android.Manifest
import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import com.google.android.gms.location.Geofence
import com.google.android.gms.location.GeofencingClient
import com.google.android.gms.location.GeofencingEvent
import com.google.android.gms.location.GeofencingRequest
import com.google.android.gms.location.LocationServices
import java.time.Instant
import java.util.UUID

data class CampusGeofenceSpec(
    val campusId: String,
    val centerLat: Double,
    val centerLng: Double,
    val boundingRadiusMeters: Float,
)

/**
 * Registers OS-level event-driven geofence transitions (ENTER / EXIT only — zero continuous GPS polling).
 * Precise multi-vertex polygon verification is always performed server-side by Curriculum Server.
 */
class AsamGeofenceManager(private val context: Context) {
    private val geofencingClient: GeofencingClient = LocationServices.getGeofencingClient(context)

    fun hasBackgroundGeofencePermissions(): Boolean {
        val fine = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED
        val bg = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_BACKGROUND_LOCATION) ==
                PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
        return fine && bg
    }

    private fun pendingIntent(): PendingIntent {
        val intent = Intent(context, AsamGeofenceBroadcastReceiver::class.java)
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        return PendingIntent.getBroadcast(context, 4108, intent, flags)
    }

    @SuppressLint("MissingPermission")
    fun registerCampusGeofences(
        campuses: List<CampusGeofenceSpec>,
        onSuccess: () -> Unit,
        onError: (Exception) -> Unit,
    ) {
        if (!hasBackgroundGeofencePermissions()) {
            onError(SecurityException("Foreground and background location permissions must be granted before monitoring."))
            return
        }
        val geofences = campuses.map { campus ->
            Geofence.Builder()
                .setRequestId(campus.campusId)
                .setCircularRegion(campus.centerLat, campus.centerLng, campus.boundingRadiusMeters.coerceAtLeast(100f))
                .setExpirationDuration(Geofence.NEVER_EXPIRE)
                .setTransitionTypes(Geofence.GEOFENCE_TRANSITION_ENTER or Geofence.GEOFENCE_TRANSITION_EXIT)
                .build()
        }
        val request = GeofencingRequest.Builder()
            .setInitialTrigger(GeofencingRequest.INITIAL_TRIGGER_ENTER)
            .addGeofences(geofences)
            .build()

        geofencingClient.addGeofences(request, pendingIntent())
            .addOnSuccessListener { onSuccess() }
            .addOnFailureListener { e -> onError(e) }
    }

    fun removeAllGeofences() {
        geofencingClient.removeGeofences(pendingIntent())
    }
}

class AsamGeofenceBroadcastReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val event = GeofencingEvent.fromIntent(intent) ?: return
        if (event.hasError()) return

        val eventType = when (event.geofenceTransition) {
            Geofence.GEOFENCE_TRANSITION_ENTER -> "GEO_ENTRY"
            Geofence.GEOFENCE_TRANSITION_EXIT -> "GEO_EXIT"
            else -> return
        }

        val loc = event.triggeringLocation ?: return
        val isMock = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) loc.isMock else loc.isFromMockProvider
        val queued = QueuedAsamEvent(
            eventId = "and_${UUID.randomUUID()}",
            nonce = UUID.randomUUID().toString().replace("-", ""),
            eventType = eventType,
            eventOccurredAt = Instant.ofEpochMilli(loc.time).toString(),
            lat = loc.latitude,
            lng = loc.longitude,
            accuracyMeters = loc.accuracy.toDouble(),
            isMockLocationFlagged = isMock,
        )
        AsamOfflineSyncWorker.enqueueSignedEvent(context, queued)
    }
}

class AsamBootReRegisterReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED) {
            // Re-schedule pending offline queue flush after device reboot
            AsamOfflineSyncWorker.scheduleFlush(context)
        }
    }
}
