package id.saku.money

import android.app.ActivityManager
import android.content.Intent
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.util.Log
import android.view.accessibility.AccessibilityNodeInfo
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import com.getcapacitor.BridgeWebViewClient
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.After
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Hardware eligibility only; this does not certify the reader or Deep sleep UI. */
@RunWith(AndroidJUnit4::class)
class HardwareEligibilityInstrumentedTest {
    private val changedSetupFlags = mutableListOf<String>()
    private fun shell(command: String) = InstrumentationRegistry.getInstrumentation().uiAutomation
        .executeShellCommand(command).use { descriptor ->
            android.os.ParcelFileDescriptor.AutoCloseInputStream(descriptor).bufferedReader().use { it.readText() }.trim()
        }

    @After
    fun restoreLabSetupFlags() {
        changedSetupFlags.forEach {
            shell("settings put $it 0")
            assertEquals("Lab setup flag was not restored", "0", shell("settings get $it"))
        }
    }

    private fun ensureLabSetupComplete() {
        for (flag in listOf("secure user_setup_complete", "global device_provisioned")) {
            if (shell("settings get $flag") == "0") {
                changedSetupFlags.add(flag)
                shell("settings put $flag 1")
                assertEquals("Lab setup precondition unavailable", "1", shell("settings get $flag"))
            }
        }
    }

    private fun nodes(root: AccessibilityNodeInfo?): List<AccessibilityNodeInfo> =
        if (root == null) emptyList() else listOf(root) + (0 until root.childCount).flatMap { nodes(root.getChild(it)) }

    private val automation get() = InstrumentationRegistry.getInstrumentation().uiAutomation

    private fun findLabel(label: String): AccessibilityNodeInfo? = nodes(automation.rootInActiveWindow).firstOrNull {
        it.text?.toString() == label || it.contentDescription?.toString() == label
    }

    private fun waitForLabel(label: String): AccessibilityNodeInfo {
        val deadline = SystemClock.elapsedRealtime() + 15_000
        while (SystemClock.elapsedRealtime() < deadline) {
            findLabel(label)?.let { return it }
            SystemClock.sleep(250)
        }
        val labels = nodes(automation.rootInActiveWindow).mapNotNull { it.text?.toString() }.distinct()
        Log.i("SakuSamsungOrder", JSONObject().put("missing", label).put("labels", JSONArray(labels)).toString())
        error("Native Settings label missing: $label")
    }

    private fun click(node: AccessibilityNodeInfo) {
        var clickable = node
        while (!clickable.isClickable && clickable.parent != null) clickable = clickable.parent
        assertTrue("Cannot click $node", clickable.performAction(AccessibilityNodeInfo.ACTION_CLICK))
    }

    private fun openSleepList(context: Context, type: Int, title: String) {
        context.startActivity(Intent("com.samsung.android.sm.ACTION_OPEN_CHECKABLE_LISTACTIVITY")
            .setPackage("com.samsung.android.lool").putExtra("activity_type", type).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        waitForLabel(title)
    }

    private fun addStageToSleepList(title: String) {
        click(waitForLabel("Add apps"))
        var stage = findLabel("Saku Stage")
        repeat(12) {
            if (stage != null) return@repeat
            // Samsung's picker does not consistently expose a working accessibility scroll action.
            val bounds = android.graphics.Rect().also { automation.rootInActiveWindow.getBoundsInScreen(it) }
            shell("input swipe ${bounds.centerX()} ${bounds.top + bounds.height() * 4 / 5} ${bounds.centerX()} ${bounds.top + bounds.height() * 2 / 5} 450")
            SystemClock.sleep(350)
            stage = findLabel("Saku Stage")
        }
        if (stage == null) {
            val labels = nodes(automation.rootInActiveWindow).mapNotNull { it.text?.toString() }.distinct()
            Log.i("SakuSamsungOrder", JSONObject().put("pickerLastLabels", JSONArray(labels)).toString())
        }
        click(stage ?: error("Stage missing from $title picker"))
        click(waitForLabel("Add"))
        waitForLabel(title)
        waitForLabel("Saku Stage")
    }

    @Test
    fun verifySamsungIndonesianBatteryLabel() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        assertEquals("id.saku.money.stage", context.packageName)
        assertEquals("samsung", Build.MANUFACTURER.lowercase())
        assertTrue(Build.VERSION.SDK_INT >= 35)
        // Test Lab can leave OEM setup incomplete; Samsung then closes Settings.
        // Change only these disposable-device preconditions and restore them afterward.
        ensureLabSetupComplete()
        context.startActivity(Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.parse("package:${context.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        var battery: AccessibilityNodeInfo? = null
        val deadline = SystemClock.elapsedRealtime() + 15_000
        while (battery == null && SystemClock.elapsedRealtime() < deadline) {
            battery = nodes(instrumentation.uiAutomation.rootInActiveWindow).firstOrNull { it.text?.toString() == "Baterai" }
            if (battery == null) SystemClock.sleep(250)
        }
        val initial = nodes(instrumentation.uiAutomation.rootInActiveWindow).mapNotNull { it.text?.toString() }.distinct()
        Log.i("SakuSamsungLocale", JSONObject().put("model", Build.MODEL)
            .put("sdk", Build.VERSION.SDK_INT).put("initialLabels", JSONArray(initial)).toString())
        assertTrue("Native Baterai entry missing", battery != null)
        var clickable = battery!!
        while (!clickable.isClickable && clickable.parent != null) clickable = clickable.parent
        assertTrue("Cannot open native battery screen", clickable.performAction(AccessibilityNodeInfo.ACTION_CLICK))
        SystemClock.sleep(1500)
        val labels = nodes(instrumentation.uiAutomation.rootInActiveWindow).mapNotNull { it.text?.toString() }.distinct()
        Log.i("SakuSamsungLocale", JSONObject().put("model", Build.MODEL)
            .put("batteryLabels", JSONArray(labels)).put("ledgerOpened", false).toString())
        assertTrue("Saku's Indonesian Unrestricted label does not match the native screen", labels.contains("Tidak dibatasi"))
    }

    @Test
    fun reportRealHardwareWithoutOpeningLedger() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        assertEquals("id.saku.money.stage", context.packageName)
        val properties = instrumentation.uiAutomation.executeShellCommand("getprop").use { descriptor ->
            android.os.ParcelFileDescriptor.AutoCloseInputStream(descriptor).bufferedReader().use { it.readText() }
        }
        fun property(name: String) = properties.lineSequence()
            .firstOrNull { it.startsWith("[$name]: [") }?.substringAfter(": [")?.removeSuffix("]") ?: ""
        val lowRam = (context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager).isLowRamDevice
        assertEquals(property("ro.config.low_ram") == "true", lowRam)
        Log.i("SakuHardwareEligibility", JSONObject().apply {
            put("manufacturer", Build.MANUFACTURER)
            put("model", Build.MODEL)
            put("sdk", Build.VERSION.SDK_INT)
            put("lowRam", lowRam)
            put("lowRamProperty", property("ro.config.low_ram"))
            put("oneUiVersion", property("ro.build.version.oneui"))
            put("firebaseTestLab", property("firebase.test.lab"))
            put("ledgerOpened", false)
        }.toString())
    }

    @Test
    fun verifyAndroidGoReaderHidden() = verifyReaderVisibility(true)

    @Test
    fun verifyRegularDeviceReaderVisible() = verifyReaderVisibility(false)

    private fun verifyReaderVisibility(lowRam: Boolean) {
        withOfflineSettings(lowRam) { _, evaluate, waitFor, requests ->
            evaluate("window.sakuGoNativeStatus = null; Capacitor.nativePromise('NotificationCapture','status',{}).then(status => window.sakuGoNativeStatus=status); true")
            waitFor("window.sakuGoNativeStatus?.lowRam === $lowRam")
            SystemClock.sleep(2000)
            val hidden = evaluate("!document.querySelector('.notification-access-section') && !document.querySelector('.settings-content').innerText.includes('Read bank notifications')")
            assertEquals("Reader visibility must match actual hardware eligibility", lowRam.toString(), hidden)
            Log.i("SakuGoReader", JSONObject().put("model", Build.MODEL).put("sdk", Build.VERSION.SDK_INT)
                .put("lowRam", lowRam).put("settingsRendered", true).put("readerChunkLoaded", true)
                .put("readerCardHidden", lowRam).put("requestsIntercepted", JSONArray(requests.toList()))
                .put("realCredentials", false).put("workspaceTransactions", 0).toString())
        }
    }

    private fun withOfflineSettings(lowRam: Boolean, exercise: (MainActivity, (String) -> String, (String) -> Unit, Collection<String>) -> Unit) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        assertEquals("id.saku.money.stage", context.packageName)
        assertEquals(lowRam, context.getSystemService(ActivityManager::class.java).isLowRamDevice)
        assertEquals(lowRam, shell("getprop ro.config.low_ram") == "true")

        val user = JSONObject("""{"id":"offline-hardware-ui","name":"Hardware verification","email":"hardware@example.invalid","hasAvatar":false,"agreementVersion":"2026-10-26"}""")
        val state = JSONObject().put("user", user).put("revision", 0).put("dirty", false)
        val empty = JSONObject("""{"version":3,"demo":false,"name":"Hardware verification","accounts":["Cash","BCA","Mandiri"],"pockets":[],"transactions":[],"creditCards":[],"recurring":[],"favorites":[],"pocketTransfers":[],"existingInstallments":[],"checkedDays":[],"merchantRules":[]}""")
        val prefs = context.getSharedPreferences("CapacitorStorage", Context.MODE_PRIVATE)
        assertTrue(SecureSessionStore.load(context) == null)
        val activity = instrumentation.startActivitySync(Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as MainActivity
        val webView = activity.bridge.webView
        val requests = java.util.concurrent.ConcurrentLinkedQueue<String>()

        fun evaluate(script: String): String {
            val done = CountDownLatch(1)
            var answer = ""
            instrumentation.runOnMainSync {
                webView.evaluateJavascript(script) { answer = it; done.countDown() }
            }
            assertTrue("WebView did not answer", done.await(10, TimeUnit.SECONDS))
            return answer
        }
        fun waitFor(script: String) {
            val deadline = SystemClock.elapsedRealtime() + 40_000
            while (SystemClock.elapsedRealtime() < deadline) {
                if (evaluate(script) == "true") return
                SystemClock.sleep(250)
            }
            error("WebView condition timed out: $script")
        }

        try {
            // The empty workspace exists solely for Settings navigation. All nonlocal HTTP requests are intercepted.
            instrumentation.runOnMainSync {
                webView.webViewClient = object : BridgeWebViewClient(activity.bridge) {
                    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                        if (request.url.host == "localhost") return super.shouldInterceptRequest(view, request)
                        requests.add("${request.method} ${request.url.host}${request.url.path}")
                        val headers = mapOf("Access-Control-Allow-Origin" to "https://localhost",
                            "Access-Control-Allow-Methods" to "GET,OPTIONS",
                            "Access-Control-Allow-Headers" to "authorization,content-type,x-saku-user-id,x-saku-app-build,x-saku-version",
                            "Access-Control-Expose-Headers" to "x-saku-revision,x-saku-encoding",
                            "x-saku-revision" to "0", "x-saku-encoding" to "identity")
                        val response = when {
                            request.url.host != "stage.sakumoney.my.id" -> null
                            request.method == "OPTIONS" -> JSONObject()
                            request.method == "GET" && request.url.path == "/v1/me" -> JSONObject().put("user", user)
                                .put("sync", JSONObject().put("revision", 0).put("spreadsheetUrl", "").put("sheetPending", false))
                            request.method == "GET" && request.url.path == "/v2/sync" -> empty
                            else -> null
                        }
                        return WebResourceResponse("application/json", "UTF-8", if (response == null) 403 else 200,
                            if (response == null) "Blocked" else "OK", headers,
                            (response?.toString() ?: "{}").byteInputStream())
                    }
                }
                webView.setNetworkAvailable(false)
                prefs.edit().putString("saku-language-v1", "en").putString("saku-cloud-state-v1", state.toString()).commit()
                SecureSessionStore.save(context, SessionTokens("offline-hardware-not-a-real-token", "offline-hardware-not-a-real-token"))
                webView.reload()
            }
            waitFor("Boolean(document.querySelector('.settings-link'))")
            evaluate("document.querySelector('.settings-link').click()")
            waitFor("Boolean(document.querySelector('.settings-content .account-list')) && performance.getEntriesByType('resource').some(entry => entry.name.includes('/NotificationAccess-'))")
            exercise(activity, ::evaluate, ::waitFor, requests)
        } finally {
            instrumentation.runOnMainSync { activity.finish() }
            SecureSessionStore.clear(context)
            prefs.edit().remove("saku-cloud-state-v1").remove("saku-language-v1").commit()
        }
    }

    @Test
    fun verifySamsungNeverSleepingOrder() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val power = context.getSystemService(android.os.PowerManager::class.java)
        assertEquals("id.saku.money.stage", context.packageName)
        assertEquals("samsung", Build.MANUFACTURER.lowercase())
        assertTrue((shell("getprop ro.build.version.oneui").toIntOrNull() ?: 0) >= 70000)
        assertTrue(SecureSessionStore.load(context) == null)
        ensureLabSetupComplete()

        context.startActivity(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        SystemClock.sleep(1500)
        assertTrue("Fresh Stage app should start as battery optimized", !power.isIgnoringBatteryOptimizations(context.packageName))
        openSleepList(context, 2, "Never auto sleeping apps")
        addStageToSleepList("Never auto sleeping apps")
        val afterListExempt = power.isIgnoringBatteryOptimizations(context.packageName)
        Log.i("SakuSamsungOrder", JSONObject().put("stageAddedToNeverAutoSleeping", true)
            .put("batteryExemptAfterAdding", afterListExempt).toString())

        context.startActivity(Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        click(waitForLabel("Battery"))
        val unrestricted = waitForLabel("Unrestricted")
        if (!afterListExempt) click(unrestricted)
        SystemClock.sleep(1500)
        assertTrue(power.isIgnoringBatteryOptimizations(context.packageName))
        openSleepList(context, 2, "Never auto sleeping apps")
        SystemClock.sleep(1000)
        val stillInList = findLabel("Saku Stage") != null
        Log.i("SakuSamsungOrder", JSONObject().put("model", Build.MODEL).put("oneUi", shell("getprop ro.build.version.oneui"))
            .put("neverSleepingAddedFirst", true).put("batteryExempt", true).put("stillInNeverSleepingList", stillInList)
            .put("ledgerOpened", false).toString())
    }

    @Test
    fun verifySamsungAlertDuringDeepSleep() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        assertEquals("id.saku.money.stage", context.packageName)
        assertEquals("samsung", Build.MANUFACTURER.lowercase())
        assertTrue((shell("getprop ro.build.version.oneui").toIntOrNull() ?: 0) >= 70000)
        ensureLabSetupComplete()
        val listener = "${context.packageName}/id.saku.money.SakuNotificationListener"
        val activityManager = context.getSystemService(ActivityManager::class.java)
        val power = context.getSystemService(android.os.PowerManager::class.java)
        try {
            NotificationCapture.setApp(context, NotificationCapture.DEBUG_SHELL, "Mandiri")
            fun grantListener() {
                val output = shell("cmd notification allow_listener $listener")
                val deadline = SystemClock.elapsedRealtime() + 15_000
                while (SystemClock.elapsedRealtime() < deadline) {
                    if (androidx.core.app.NotificationManagerCompat.getEnabledListenerPackages(context).contains(context.packageName)) return
                    SystemClock.sleep(250)
                }
                val nativeGrant = context.getSystemService(android.app.NotificationManager::class.java)
                    .isNotificationListenerAccessGranted(android.content.ComponentName.unflattenFromString(listener)!!)
                Log.i("SakuSamsungDeepSleep", JSONObject().put("nativeListenerGranted", nativeGrant).put("shellResult", output).toString())
                error("Listener grant did not become visible to Saku")
            }
            grantListener()
            withOfflineSettings(false) { _, evaluate, waitFor, requests ->
                fun reopen() {
                    context.startActivity(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
                    waitFor("Boolean(document.querySelector('.settings-content .account-list'))")
                }
                fun clickReaderAction(label: String) {
                    assertEquals("true", evaluate("""(() => { const button = [...document.querySelectorAll('.notification-access-section button')].find(b => b.textContent.trim() === '$label'); if (!button) return false; button.click(); return true; })()"""))
                }
                waitFor("Boolean(document.querySelector('.notification-access-status.health-on'))")
                openSleepList(context, 1, "Deep sleeping apps")
                addStageToSleepList("Deep sleeping apps")
                assertTrue("Stage must actually be background restricted", activityManager.isBackgroundRestricted)
                // Genuine December 2025 public Mandiri row, wrapped by the debug notification transport.
                shell("cmd notification post -t 'Public statement row while asleep' saku-deep-sleep-public 'Dana masuk Rp283.013.200 dari BOPTN Mahasiswa.'")
                assertTrue("Android must actually post the alert", shell("cmd notification list").contains("saku-deep-sleep-public"))
                Log.i("SakuSamsungDeepSleep", JSONObject().put("deepSleepingListed", true).put("backgroundRestricted", true)
                    .put("publicAlertPostedWhileAsleep", true).toString())
                reopen()
                waitFor("Boolean(document.querySelector('.notification-access-status.health-check'))")
                clickReaderAction("Fix")
                waitForLabel("Battery")
                Log.i("SakuSamsungDeepSleep", JSONObject().put("checkVisible", true).put("fixOpenedAppInfo", true).toString())
                // One UI 7 only permits Never auto sleeping membership before Unrestricted.
                openSleepList(context, 2, "Never auto sleeping apps")
                addStageToSleepList("Never auto sleeping apps")
                context.startActivity(Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                click(waitForLabel("Battery"))
                click(waitForLabel("Unrestricted"))
                SystemClock.sleep(1500)
                assertTrue(power.isIgnoringBatteryOptimizations(context.packageName))
                openSleepList(context, 2, "Never auto sleeping apps")
                assertTrue(findLabel("Saku Stage") != null)
                if (!androidx.core.app.NotificationManagerCompat.getEnabledListenerPackages(context).contains(context.packageName)) {
                    grantListener()
                    SakuNotificationListener.rebind(context)
                }
                reopen()
                waitFor("Boolean(document.querySelector('.notification-access-status.health-on'))")
                // A second real public row tests notification capture after the recovery.
                shell("cmd notification post -t 'Public statement row after recovery' saku-deep-sleep-recovered 'Dana masuk Rp48.578.200 dari BOPTN Pengabdian.'")
                evaluate("window.sakuRecoveredInbox = null; true")
                waitFor("""(() => { Capacitor.nativePromise('NotificationCapture','inbox',{}).then(value => window.sakuRecoveredInbox=value); return Boolean(window.sakuRecoveredInbox?.items?.some(row => row.amount===48578200 && row.direction==='income' && row.rawMerchant==='BOPTN Pengabdian' && row.account==='Mandiri')); })()""")
                Log.i("SakuSamsungDeepSleep", JSONObject().put("model", Build.MODEL).put("oneUi", shell("getprop ro.build.version.oneui"))
                    .put("batteryExempt", true).put("neverSleepingMembership", true).put("readerOn", true)
                    .put("publicRecoveryRowMatched", true).put("workspaceTransactions", 0).put("requestsIntercepted", JSONArray(requests.toList())).toString())
            }
        } finally {
            shell("cmd notification disallow_listener $listener")
            NotificationInbox.clear(context)
            NotificationCapture.clear(context)
        }
    }
}
