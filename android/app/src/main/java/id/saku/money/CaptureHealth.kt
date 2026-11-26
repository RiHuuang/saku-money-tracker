package id.saku.money

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context

// Timestamps and counts only, kept on the phone and never uploaded: enough to tell whether the reader is running
// and why it stopped. Nothing here records notification content or apps the user didn't choose.
object CaptureHealth {
    private const val PREFS = "saku_capture_health"
    // ApplicationExitInfo.REASON_MEMORY_LIMITER was added in API 37.2, after our compile SDK.
    private const val REASON_MEMORY_LIMITER = 17

    data class Snapshot(
        val connectedAt: Long, val disconnectedAt: Long, val lastAdmittedAt: Long,
        val redactedCount: Int, val expiredCount: Int, val inboxResetAt: Long, val everGranted: Boolean, val appInfoShownAt: Long,
    )

    private fun prefs(context: Context) = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private fun stamp(context: Context, key: String, value: Long = System.currentTimeMillis()) { prefs(context).edit().putLong(key, value).apply() }
    private fun bump(context: Context, key: String, by: Int = 1) = synchronized(this) { prefs(context).let { it.edit().putInt(key, it.getInt(key, 0) + by).apply() } }

    fun connected(context: Context) = stamp(context, "connectedAt")
    fun disconnected(context: Context) = stamp(context, "disconnectedAt")
    fun admitted(context: Context) = stamp(context, "lastAdmittedAt")
    fun redacted(context: Context) = bump(context, "redactedCount")
    fun expired(context: Context, count: Int) = bump(context, "expiredCount", count)
    fun inboxReset(context: Context, at: Long) = stamp(context, "inboxResetAt", at)
    fun acknowledgeReset(context: Context) { prefs(context).edit().remove("inboxResetAt").apply() }
    fun granted(context: Context) { if (!prefs(context).getBoolean("everGranted", false)) prefs(context).edit().putBoolean("everGranted", true).apply() }
    fun appInfoShown(context: Context) = stamp(context, "appInfoShownAt")

    // The rescan on reconnect only takes alerts posted after this build first ran. Older ones may already be in the
    // inbox or the ledger under the previous ID scheme, which kept no record of handled rows.
    fun rescanSince(context: Context): Long = synchronized(this) {
        prefs(context).getLong("rescanSince", 0).takeIf { it > 0 } ?: System.currentTimeMillis().also { prefs(context).edit().putLong("rescanSince", it).commit() }
    }

    fun snapshot(context: Context) = prefs(context).let {
        Snapshot(it.getLong("connectedAt", 0), it.getLong("disconnectedAt", 0), it.getLong("lastAdmittedAt", 0),
            it.getInt("redactedCount", 0), it.getInt("expiredCount", 0), it.getLong("inboxResetAt", 0), it.getBoolean("everGranted", false), it.getLong("appInfoShownAt", 0))
    }

    // Exits the phone caused, as opposed to the user, an app update, or Saku itself. HyperOS's cleaner reports
    // REASON_OTHER with "OneKeyClean". Recognize the memory limiter's early description as well as its reason code.
    fun isSystemKill(reason: Int, description: String?): Boolean = when (reason) {
        ApplicationExitInfo.REASON_LOW_MEMORY, ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE,
        ApplicationExitInfo.REASON_FREEZER, REASON_MEMORY_LIMITER -> true
        ApplicationExitInfo.REASON_OTHER, ApplicationExitInfo.REASON_SIGNALED, ApplicationExitInfo.REASON_UNKNOWN ->
            description != null && Regex("""(?i)OneKeyClean|MemoryLimiter|lmk|kill.*(?:clean|memory|background)""").containsMatchIn(description)
        else -> false
    }

    fun killLabel(reason: Int, description: String?): String = when {
        description != null && description.contains("OneKeyClean", ignoreCase = true) -> "cleaner"
        reason == REASON_MEMORY_LIMITER || description?.contains("MemoryLimiter", ignoreCase = true) == true -> "memory_limit"
        reason == ApplicationExitInfo.REASON_LOW_MEMORY -> "low_memory"
        reason == ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "battery"
        reason == ApplicationExitInfo.REASON_FREEZER -> "frozen"
        else -> "system"
    }

    // Newest phone-caused exit among the last 16 the system keeps, read locally on demand.
    fun lastSystemKill(context: Context): Pair<Long, String>? = runCatching {
        context.getSystemService(ActivityManager::class.java).getHistoricalProcessExitReasons(context.packageName, 0, 16)
            .filter { isSystemKill(it.reason, it.description) }
            .maxByOrNull { it.timestamp }
            ?.let { it.timestamp to killLabel(it.reason, it.description) }
    }.getOrNull()

    // Tells the next exit record that the listener was running, which helps tell a kill from a normal stop.
    fun markRunning(context: Context) {
        runCatching { context.getSystemService(ActivityManager::class.java).setProcessStateSummary("listener".toByteArray()) }
    }
}
