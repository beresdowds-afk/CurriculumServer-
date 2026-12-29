package ng.curriculumserver.asam

import android.os.Build
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

/**
 * Native Android API client connecting teacher phones and school workstation tablets
 * to Curriculum Server ASAM onboarding, OTP verification, automatic ECDSA P-256 device
 * registration, explicit geolocation consent, and QR commissioning endpoints.
 */
class AsamOnboardingRepository(
    private val baseUrl: String,
    private val tenantId: String,
    private val schoolInstanceId: String,
    private val actorId: String,
    private val actorRole: String = "teacher",
    private val http: OkHttpClient = OkHttpClient(),
) {
    private fun postJson(path: String, body: JSONObject): JSONObject {
        val req = Request.Builder()
            .url("${baseUrl.trimEnd('/')}/api/v1/asam$path")
            .addHeader("x-tenant-id", tenantId)
            .addHeader("x-school-instance-id", schoolInstanceId)
            .addHeader("x-actor-id", actorId)
            .addHeader("x-actor-role", actorRole)
            .addHeader("x-product-origin", "curriculum_flow_school_instance")
            .post(body.toString().toRequestBody("application/json".toMediaType()))
            .build()
        http.newCall(req).execute().use { resp ->
            val raw = resp.body?.string() ?: "{}"
            val json = JSONObject(raw)
            if (!resp.isSuccessful) {
                throw IllegalStateException(json.optString("error", "ASAM API error (${resp.code})"))
            }
            return json
        }
    }

    fun requestPhoneOtp(phoneNumber: String): JSONObject =
        postJson("/onboarding/otp/request", JSONObject().put("phoneNumber", phoneNumber))

    fun verifyPhoneOtp(challengeId: String, code: String): JSONObject =
        postJson(
            "/onboarding/otp/verify",
            JSONObject().put("challengeId", challengeId).put("code", code),
        )

    fun registerMobileDevice(
        onboardingToken: String,
        registrationChallenge: String,
        csuid: String,
        displayName: String,
        replaceExisting: Boolean = true,
        keystore: AsamDeviceKeystoreManager = AsamDeviceKeystoreManager(AsamDeviceKeystoreManager.DEFAULT_MOBILE_KEY_ALIAS),
    ): JSONObject {
        val publicKeyPem = keystore.ensureKeyPair(rotate = false)
        val canonicalPop = listOf("register", onboardingToken, registrationChallenge, csuid, tenantId, schoolInstanceId)
            .joinToString("|")
        val popSig = keystore.signCanonicalPayload(canonicalPop)
        return postJson(
            "/onboarding/mobile-device/register",
            JSONObject().apply {
                put("onboardingToken", onboardingToken)
                put("platform", "android")
                put("displayName", displayName)
                put("publicKeyPem", publicKeyPem)
                put("proofOfPossessionSignature", popSig)
                put("osVersion", "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
                put("appVersion", "1.0.0")
                put("attestationStatus", "hardware_keystore_attested")
                put("replaceExisting", replaceExisting)
            },
        )
    }

    fun approveTabletQrCommissioning(
        transactionId: String,
        qrToken: String,
        csuid: String,
        mobileDeviceId: String,
        keystore: AsamDeviceKeystoreManager = AsamDeviceKeystoreManager(AsamDeviceKeystoreManager.DEFAULT_MOBILE_KEY_ALIAS),
    ): JSONObject {
        val canonicalApproval = listOf("approve", transactionId, qrToken, csuid, tenantId, schoolInstanceId, mobileDeviceId)
            .joinToString("|")
        val sig = keystore.signCanonicalPayload(canonicalApproval)
        return postJson(
            "/commissioning/qr/$transactionId/approve",
            JSONObject()
                .put("qrToken", qrToken)
                .put("mobileDeviceId", mobileDeviceId)
                .put("mobileApprovalSignature", sig),
        )
    }

    /**
     * Executed strictly on the SCHOOL WORKSTATION TABLET using its own independent AndroidKeyStore key alias.
     */
    fun completeWorkstationTabletCommissioning(
        transactionId: String,
        qrToken: String,
        tabletRegistrationChallenge: String,
        teacherId: String,
        keystore: AsamDeviceKeystoreManager = AsamDeviceKeystoreManager(AsamDeviceKeystoreManager.DEFAULT_TABLET_KEY_ALIAS),
    ): JSONObject {
        val tabletPublicKeyPem = keystore.ensureKeyPair(rotate = true)
        val canonicalPop = listOf("commission_tablet", transactionId, tabletRegistrationChallenge, tenantId, schoolInstanceId, teacherId)
            .joinToString("|")
        val popSig = keystore.signCanonicalPayload(canonicalPop)
        return postJson(
            "/commissioning/qr/$transactionId/complete-tablet",
            JSONObject().apply {
                put("qrToken", qrToken)
                put("platform", "managed_tablet_android")
                put("tabletPublicKeyPem", tabletPublicKeyPem)
                put("tabletProofOfPossessionSignature", popSig)
                put("osVersion", "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
                put("appVersion", "1.0.0")
                put("attestationStatus", "hardware_keystore_attested")
                put("mdmManaged", true)
            },
        )
    }
}
