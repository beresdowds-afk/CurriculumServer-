package ng.curriculumserver.asam

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * Manages hardware-backed ECDSA P-256 device identities in AndroidKeyStore.
 * Private keys never leave the device keystore; only SPKI PEM public keys and
 * SHA256withECDSA signatures are transmitted to Curriculum Server ASAM APIs.
 * Never depends on IMEI, MAC address, or SIM serial numbers.
 */
class AsamDeviceKeystoreManager(
    private val keyAlias: String = DEFAULT_MOBILE_KEY_ALIAS,
) {
    companion object {
        const val ANDROID_KEYSTORE = "AndroidKeyStore"
        const val DEFAULT_MOBILE_KEY_ALIAS = "asam_teacher_mobile_ecdsa_p256"
        const val DEFAULT_TABLET_KEY_ALIAS = "asam_school_tablet_ecdsa_p256"
    }

    private fun loadKeyStore(): KeyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }

    fun ensureKeyPair(rotate: Boolean = false): String {
        val ks = loadKeyStore()
        if (rotate && ks.containsAlias(keyAlias)) {
            ks.deleteEntry(keyAlias)
        }
        if (!ks.containsAlias(keyAlias)) {
            val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, ANDROID_KEYSTORE)
            val spec = KeyGenParameterSpec.Builder(
                keyAlias,
                KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY,
            )
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .build()
            generator.initialize(spec)
            generator.generateKeyPair()
        }
        return exportPublicKeyPem()
    }

    fun exportPublicKeyPem(): String {
        val ks = loadKeyStore()
        val cert = ks.getCertificate(keyAlias)
            ?: throw IllegalStateException("ASAM device key alias '$keyAlias' is not initialized.")
        val spkiDer = cert.publicKey.encoded
        val base64 = Base64.encodeToString(spkiDer, Base64.NO_WRAP)
        val wrapped = base64.chunked(64).joinToString("\n")
        return "-----BEGIN PUBLIC KEY-----\n$wrapped\n-----END PUBLIC KEY-----"
    }

    fun signCanonicalPayload(canonicalPayload: String): String {
        val ks = loadKeyStore()
        val entry = ks.getEntry(keyAlias, null) as? KeyStore.PrivateKeyEntry
            ?: throw IllegalStateException("ASAM private key missing for alias '$keyAlias'.")
        val signature = Signature.getInstance("SHA256withECDSA")
        signature.initSign(entry.privateKey)
        signature.update(canonicalPayload.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(signature.sign(), Base64.NO_WRAP)
    }

    fun deleteKeyPair() {
        val ks = loadKeyStore()
        if (ks.containsAlias(keyAlias)) {
            ks.deleteEntry(keyAlias)
        }
    }
}
