package me.baycounty.app

import android.content.Context
import android.content.SharedPreferences
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import me.baycounty.kit.AccountClient
import me.baycounty.kit.AccountMe
import me.baycounty.kit.AddressMatch
import me.baycounty.kit.NearbyFeed
import java.io.IOException
import java.security.GeneralSecurityException

/** The resident's BayCounty.me account on this phone (the iOS AccountManager): signs in with an emailed code, keeps
 *  the session token in Keystore-encrypted app-private storage that isn't backed up, and loads the saved home,
 *  choices and the "near my home" feed from https://baycounty.me/api/account. */
object Account {
    private const val LEGACY_PREFS = "account"
    private const val SECURE_PREFS = "account_secure"
    private const val KEY_TOKEN = "token"
    private val client = AccountClient(null)
    private var loaded = false

    var me by mutableStateOf<AccountMe?>(null); private set
    var feed by mutableStateOf<NearbyFeed?>(null); private set
    var error by mutableStateOf<String?>(null)
    var signedIn by mutableStateOf(false); private set

    private fun createEncryptedPrefs(ctx: Context): SharedPreferences {
        val masterKey = MasterKey.Builder(ctx)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        return EncryptedSharedPreferences.create(
            ctx,
            SECURE_PREFS,
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        )
    }

    private fun resetCorruptedSecurePrefs(ctx: Context) {
        runCatching { ctx.deleteSharedPreferences(SECURE_PREFS) }
        runCatching { ctx.getSharedPreferences(SECURE_PREFS, Context.MODE_PRIVATE).edit().clear().commit() }
    }

    private fun securePrefs(context: Context): SharedPreferences? {
        val ctx = context.applicationContext ?: context
        return try {
            createEncryptedPrefs(ctx)
        } catch (_: GeneralSecurityException) {
            resetCorruptedSecurePrefs(ctx)
            runCatching { createEncryptedPrefs(ctx) }.getOrNull()
        } catch (_: IOException) {
            resetCorruptedSecurePrefs(ctx)
            runCatching { createEncryptedPrefs(ctx) }.getOrNull()
        } catch (_: SecurityException) {
            resetCorruptedSecurePrefs(ctx)
            runCatching { createEncryptedPrefs(ctx) }.getOrNull()
        }
    }

    private fun readSecureToken(ctx: Context, prefs: SharedPreferences?): String? {
        if (prefs == null) return null
        return try {
            prefs.getString(KEY_TOKEN, null)
        } catch (_: GeneralSecurityException) {
            resetCorruptedSecurePrefs(ctx)
            null
        } catch (_: IOException) {
            resetCorruptedSecurePrefs(ctx)
            null
        } catch (_: SecurityException) {
            resetCorruptedSecurePrefs(ctx)
            null
        }
    }

    private fun clearLegacyPrefs(ctx: Context) {
        val legacy = ctx.getSharedPreferences(LEGACY_PREFS, Context.MODE_PRIVATE)
        if (legacy.contains(KEY_TOKEN) || legacy.all.isNotEmpty()) {
            legacy.edit().clear().commit()
        }
        runCatching { ctx.deleteSharedPreferences(LEGACY_PREFS) }
    }

    fun load(context: Context) {
        if (loaded) return
        val ctx = context.applicationContext ?: context
        val secure = securePrefs(ctx)
        var tok = readSecureToken(ctx, secure)
        val legacy = ctx.getSharedPreferences(LEGACY_PREFS, Context.MODE_PRIVATE)
        val legacyTok = legacy.getString(KEY_TOKEN, null)
        if (legacyTok != null) {
            if (tok == null && secure != null) {
                val saved = runCatching { secure.edit().putString(KEY_TOKEN, legacyTok).commit() }.getOrDefault(false)
                if (saved) tok = legacyTok
            }
            clearLegacyPrefs(ctx)
        } else if (legacy.all.isNotEmpty()) {
            clearLegacyPrefs(ctx)
        }
        client.token = tok
        signedIn = tok != null
        loaded = true
    }

    private fun saveToken(context: Context, t: String?) {
        val ctx = context.applicationContext ?: context
        val secure = securePrefs(ctx)
        if (t == null) {
            runCatching { secure?.edit()?.remove(KEY_TOKEN)?.apply() }
            clearLegacyPrefs(ctx)
        } else {
            val prefs = secure ?: throw IllegalStateException("Secure credential storage is unavailable on this device.")
            prefs.edit().putString(KEY_TOKEN, t).apply()
            clearLegacyPrefs(ctx)
        }
        client.token = t
        signedIn = t != null
    }

    suspend fun start(email: String): Boolean {
        error = null
        return try { client.start(email); true } catch (e: Exception) { error = e.message; false }
    }

    suspend fun verify(context: Context, email: String, code: String): Boolean {
        error = null
        return try {
            val m = client.verify(email, code)
            saveToken(context, m.token)
            me = m
            linkPhone(context)
            loadFeed(context)
            true
        } catch (e: Exception) { error = e.message; false }
    }

    suspend fun refresh(context: Context) {
        load(context)
        if (!signedIn || client.token == DEMO) return
        guard(context) { me = client.me(); loadFeed(context) }
        // Re-tie this phone each time the account loads, with Firebase's current token, so alerts never go to an old one.
        Push.resume(context) { old -> relinkPhone(context, old) }
    }

    private suspend fun relinkPhone(context: Context, old: String?) {
        if (old != null && old != Push.token) unlinkPhone(old)
        linkPhone(context)
    }

    suspend fun loadFeed(context: Context) {
        if (me?.home == null) { feed = null; return }
        guard(context) { feed = client.feed() }
    }

    suspend fun saveHome(context: Context, m: AddressMatch) = guard(context) {
        me = client.saveHome(m.display + (m.zip?.let { " $it" } ?: ""), m.point.y, m.point.x)
        loadFeed(context); linkPhone(context)
    }

    suspend fun removeHome(context: Context) = guard(context) { me = client.removeHome(); feed = null }

    suspend fun save(context: Context, p: AccountMe.Prefs) = guard(context) { me = client.save(p); loadFeed(context); linkPhone(context) }

    suspend fun saveFirstName(context: Context, name: String) = guard(context) { me = client.saveFirstName(name) }

    /** Ties this phone's alerts to the account so they follow the saved home and choices. */
    suspend fun linkPhone(context: Context) {
        Push.load(context)
        val t = Push.token ?: return
        if (!signedIn || !Push.enabled || client.token == DEMO) return
        val ver = runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull()
        Push.status = if (runCatching { client.linkDevice(t, ver) }.isSuccess) "Alerts are on for this phone." else "Couldn't reach BayCounty.me. Try again later."
    }

    suspend fun unlinkPhone(pushToken: String) {
        if (!signedIn || client.token == DEMO) return
        runCatching { client.unlinkDevice(pushToken) }
    }

    /** Alerts need a signed-in phone, so signing out also stops this phone's alerts. */
    suspend fun signOut(context: Context) {
        Push.load(context)
        client.logout(Push.token)
        Push.signedOut(context)
        clear(context)
    }

    suspend fun deleteAccount(context: Context) = guard(context) { client.deleteAccount(); Push.signedOut(context); clear(context) }

    private fun clear(context: Context) { saveToken(context, null); me = null; feed = null }

    private suspend fun guard(context: Context, block: suspend () -> Unit) {
        try { block() } catch (e: AccountClient.AccountError.SignedOut) {
            clear(context); error = "You were signed out. Sign in again."
        } catch (e: kotlinx.coroutines.CancellationException) { throw e } catch (e: Exception) { error = e.message ?: "Something went wrong. Try again." }
    }

    // Screenshots

    private const val DEMO = "demo"

    /** Screenshots show a saved feed for 825 Ohio Ave so the picture doesn't need an account or the live site. */
    fun loadDemo(feedJson: String) {
        feed = NearbyFeed.decode(feedJson)
        me = AccountMe.decode(DEMO_ME)
        client.token = DEMO; signedIn = true; loaded = true
    }

    private val DEMO_ME = """
        {"user":{"email":"resident@example.com"},
         "home":{"label":"Home","address":"825 Ohio Ave","city":"Lynn Haven","zip":"32444","lat":30.2449,"lon":-85.6483,"gov_id":"lh","zone":"D"},
         "prefs":{"weekly_email":true,"alert_email":["evacuation","water"],"push_topics":["weather","evacuation","shelters","water","agenda"],"radius_mi":1,"topics":["meetings","events","projects","notices","food","business"]},
         "devices":1,
         "choices":{"topics":{"meetings":"Public meetings","events":"Things to do","projects":"Building and road work near me","notices":"Public notices","food":"Restaurant inspections in my ZIP","business":"New businesses in my ZIP"},
                    "radius_mi":[0.25,0.5,1,2,5],
                    "push_topics":{"weather":"Weather warnings","evacuation":"Evacuation orders","shelters":"Shelter openings","water":"Boil-water notices","roads":"Full road closures","agenda":"Agenda items near my saved place"},
                    "alert_email":{"evacuation":"Evacuation orders","water":"Boil-water notices","weather":"Weather warnings","shelters":"Shelter openings"}}}
    """.trimIndent()
}
