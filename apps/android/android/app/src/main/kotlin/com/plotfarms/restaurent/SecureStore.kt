package com.plotfarms.restaurent

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Encrypted text values by name: "session" (login and settings) and "offline"
 * (orders that wait for the internet). The AES key lives in the
 * Android Keystore and never leaves the phone.
 */
class SecureStore(context: Context) {
    private val prefs = context.getSharedPreferences("plotfarms_secure", Context.MODE_PRIVATE)

    private fun key(): SecretKey {
        val store = KeyStore.getInstance(PROVIDER).apply { load(null) }
        (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER).run {
            init(
                KeyGenParameterSpec.Builder(
                    ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .build(),
            )
            generateKey()
        }
    }

    fun write(name: String, value: String) {
        val cipher = Cipher.getInstance(TRANSFORM).apply { init(Cipher.ENCRYPT_MODE, key()) }
        val sealed = cipher.iv + cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        val saved = prefs.edit().putString(name, Base64.encodeToString(sealed, Base64.NO_WRAP)).commit()
        if (!saved) throw IOException("not saved")
    }

    /** Null when nothing is saved or it can no longer be read (log in again). */
    fun read(name: String): String? {
        val sealed = prefs.getString(name, null) ?: return null
        return try {
            val raw = Base64.decode(sealed, Base64.NO_WRAP)
            val cipher = Cipher.getInstance(TRANSFORM)
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, raw, 0, IV_BYTES))
            String(cipher.doFinal(raw, IV_BYTES, raw.size - IV_BYTES), Charsets.UTF_8)
        } catch (e: GeneralSecurityException) {
            clear(name)
            null
        } catch (e: IllegalArgumentException) {
            clear(name)
            null
        }
    }

    fun clear(name: String) {
        prefs.edit().remove(name).commit()
    }

    private companion object {
        const val PROVIDER = "AndroidKeyStore"
        const val ALIAS = "plotfarms_session"
        const val TRANSFORM = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
    }
}
