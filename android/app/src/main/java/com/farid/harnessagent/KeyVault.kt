package com.farid.harnessagent

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * API keys encrypted with Android Keystore AES-256-GCM.
 * Ciphertext in private prefs; allowBackup=false in manifest.
 * Plaintext never logged, never shown after save (masked only).
 */
class KeyVault(context: Context) {
    private val prefs = context.getSharedPreferences("key_vault", Context.MODE_PRIVATE)

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build()
        )
        return gen.generateKey()
    }

    fun put(id: String, secret: String) {
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        cipher.updateAAD(id.toByteArray(Charsets.UTF_8))
        val iv = cipher.iv
        val ct = cipher.doFinal(secret.toByteArray(Charsets.UTF_8))
        val blob = byteArrayOf(1) + iv + ct
        prefs.edit().putString(id, Base64.encodeToString(blob, Base64.NO_WRAP)).commit()
    }

    fun get(id: String): String? {
        val stored = prefs.getString(id, null) ?: return null
        return try {
            val blob = Base64.decode(stored, Base64.NO_WRAP)
            if (blob.isEmpty() || blob[0] != 1.toByte()) return null
            val iv = blob.copyOfRange(1, 13)
            val ct = blob.copyOfRange(13, blob.size)
            val cipher = Cipher.getInstance(TRANSFORM)
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
            cipher.updateAAD(id.toByteArray(Charsets.UTF_8))
            String(cipher.doFinal(ct), Charsets.UTF_8)
        } catch (e: Exception) {
            // Key invalidated / tampered: wipe entry, force re-entry. No plaintext fallback.
            prefs.edit().remove(id).apply()
            null
        }
    }

    fun remove(id: String) = prefs.edit().remove(id).apply()
    fun has(id: String): Boolean = prefs.contains(id)

    companion object {
        private const val ALIAS = "harness_keys_v1"
        private const val TRANSFORM = "AES/GCM/NoPadding"
    }
}
