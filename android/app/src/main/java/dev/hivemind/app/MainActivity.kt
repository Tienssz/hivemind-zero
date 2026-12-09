package dev.hivemind.app

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import android.text.InputType
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var swipeRefresh: SwipeRefreshLayout
    private lateinit var offlineOverlay: LinearLayout
    private lateinit var offlineDetail: TextView
    private lateinit var updateBanner: LinearLayout
    private lateinit var updateBannerText: TextView
    private lateinit var updateInstallBtn: Button

    private val io = Executors.newSingleThreadExecutor()
    private var activeBaseUrl: String = ""
    private var pendingApkUrl: String = ""
    private var pendingApkSha256: String = ""
    private var filePathCallback: ValueCallback<Array<Uri>>? = null

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val uris = WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
            filePathCallback?.onReceiveValue(uris)
            filePathCallback = null
        }

    inner class NativeBridge {
        @JavascriptInterface
        fun openSettings() {
            runOnUiThread { showServerSettingsDialog() }
        }

        @JavascriptInterface
        fun checkUpdate() {
            checkForUpdate(explicit = true)
        }

        @JavascriptInterface
        fun getVersionName(): String = BuildConfig.VERSION_NAME
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        webView = findViewById(R.id.webView)
        swipeRefresh = findViewById(R.id.swipeRefresh)
        offlineOverlay = findViewById(R.id.offlineOverlay)
        offlineDetail = findViewById(R.id.offlineDetail)
        updateBanner = findViewById(R.id.updateBanner)
        updateBannerText = findViewById(R.id.updateBannerText)
        updateInstallBtn = findViewById(R.id.updateInstallBtn)

        findViewById<Button>(R.id.retryBtn).setOnClickListener { resolveAndLoad() }
        findViewById<Button>(R.id.settingsBtn).setOnClickListener { showServerSettingsDialog() }
        updateInstallBtn.setOnClickListener { downloadAndInstallApk() }

        swipeRefresh.setColorSchemeColors(0xFF38BDF8.toInt())
        swipeRefresh.setProgressBackgroundColorSchemeColor(0xFF161921.toInt())
        swipeRefresh.setOnChildScrollUpCallback { _, _ -> webView.scrollY > 0 }
        swipeRefresh.setOnRefreshListener {
            if (activeBaseUrl.isEmpty()) {
                resolveAndLoad()
            } else {
                webView.reload()
            }
        }

        val settings = webView.settings
        settings.javaScriptEnabled = true
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.mediaPlaybackRequiresUserGesture = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
        webView.setBackgroundColor(0xFF090A0D.toInt())
        webView.addJavascriptInterface(NativeBridge(), "HivemindNative")

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView?,
                callback: ValueCallback<Array<Uri>>?,
                params: FileChooserParams?
            ): Boolean {
                filePathCallback?.onReceiveValue(null)
                filePathCallback = callback
                val intent = params?.createIntent() ?: return false
                return try {
                    fileChooserLauncher.launch(intent)
                    true
                } catch (_: Exception) {
                    filePathCallback = null
                    false
                }
            }
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val u = request?.url ?: return false
                val activeHost = runCatching { Uri.parse(activeBaseUrl).host }.getOrNull()
                if (u.host != null && u.host != activeHost) {
                    startActivity(Intent(Intent.ACTION_VIEW, u))
                    return true
                }
                return false
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                swipeRefresh.isRefreshing = false
                offlineOverlay.visibility = View.GONE
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                if (request?.isForMainFrame == true) {
                    swipeRefresh.isRefreshing = false
                    showOffline("Could not reach $activeBaseUrl (${error?.description ?: "offline"})")
                }
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    finish()
                }
            }
        })

        resolveAndLoad()
        handleIntentAction(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntentAction(intent)
    }

    private fun handleIntentAction(intent: Intent?) {
        when (intent?.action) {
            "dev.hivemind.app.ACTION_SETTINGS" -> showServerSettingsDialog()
            "dev.hivemind.app.ACTION_UPDATE" -> checkForUpdate(explicit = true)
        }
    }

    private fun showOffline(reason: String) {
        offlineDetail.text = reason
        offlineOverlay.visibility = View.VISIBLE
    }

    private fun probeUrl(base: String): Boolean {
        if (base.isBlank()) return false
        return try {
            val conn = (URL("$base/api/status").openConnection() as HttpURLConnection).apply {
                connectTimeout = 2200
                readTimeout = 2500
                requestMethod = "GET"
            }
            val code = conn.responseCode
            conn.disconnect()
            code in 200..399
        } catch (_: Exception) {
            false
        }
    }

    private fun resolveAndLoad() {
        val lan = ServerPrefs.getLanUrl(this)
        val remote = ServerPrefs.getRemoteUrl(this)
        offlineOverlay.visibility = View.GONE
        io.execute {
            val chosen = when {
                probeUrl(lan) -> lan
                remote.isNotBlank() && probeUrl(remote) -> remote
                else -> ""
            }
            runOnUiThread {
                if (chosen.isNotBlank()) {
                    activeBaseUrl = chosen
                    webView.loadUrl(chosen)
                    checkForUpdate(explicit = false)
                } else {
                    swipeRefresh.isRefreshing = false
                    activeBaseUrl = lan
                    showOffline("Tried $lan" + if (remote.isNotBlank()) " and $remote" else "")
                }
            }
        }
    }

    private fun checkForUpdate(explicit: Boolean) {
        val base = activeBaseUrl.ifBlank { ServerPrefs.getLanUrl(this) }
        io.execute {
            try {
                val conn = (URL("$base/api/releases/android/latest").openConnection() as HttpURLConnection).apply {
                    connectTimeout = 3000
                    readTimeout = 4000
                }
                if (conn.responseCode != 200) {
                    conn.disconnect()
                    if (explicit) runOnUiThread {
                        Toast.makeText(this, "No release info on server", Toast.LENGTH_SHORT).show()
                    }
                    return@execute
                }
                val body = conn.inputStream.bufferedReader().readText()
                conn.disconnect()
                val json = JSONObject(body)
                val remoteCode = json.optInt("version_code", 0)
                val remoteName = json.optString("version_name", "")
                val apkUrl = json.optString("download_path", "/app/hivemind-latest.apk")
                val sha = json.optString("sha256", "")
                runOnUiThread {
                    if (remoteCode > BuildConfig.VERSION_CODE && remoteName.isNotBlank()) {
                        pendingApkUrl = if (apkUrl.startsWith("http")) apkUrl else "$base$apkUrl"
                        pendingApkSha256 = sha
                        updateBannerText.text = "Hivemind v$remoteName ready (current v${BuildConfig.VERSION_NAME})"
                        updateBanner.visibility = View.VISIBLE
                    } else if (explicit) {
                        Toast.makeText(
                            this,
                            "Up to date (v${BuildConfig.VERSION_NAME})",
                            Toast.LENGTH_SHORT
                        ).show()
                    }
                }
            } catch (_: Exception) {
                if (explicit) {
                    runOnUiThread {
                        Toast.makeText(this, "Could not check updates", Toast.LENGTH_SHORT).show()
                    }
                }
            }
        }
    }

    private fun downloadAndInstallApk() {
        if (pendingApkUrl.isBlank()) return
        if (!packageManager.canRequestPackageInstalls()) {
            val intent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:$packageName")
            )
            startActivity(intent)
            Toast.makeText(this, "Allow Hivemind to install updates, then tap Install again", Toast.LENGTH_LONG).show()
            return
        }
        updateInstallBtn.isEnabled = false
        updateInstallBtn.text = "…"
        io.execute {
            try {
                val dir = File(cacheDir, "updates").apply { mkdirs() }
                val apkFile = File(dir, "hivemind-update.apk")
                val conn = (URL(pendingApkUrl).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 5000
                    readTimeout = 30000
                }
                val digest = MessageDigest.getInstance("SHA-256")
                conn.inputStream.use { input ->
                    FileOutputStream(apkFile).use { out ->
                        val buf = ByteArray(16384)
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            digest.update(buf, 0, n)
                            out.write(buf, 0, n)
                        }
                    }
                }
                conn.disconnect()
                val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
                if (pendingApkSha256.isNotBlank() && !actualSha.equals(pendingApkSha256, ignoreCase = true)) {
                    apkFile.delete()
                    throw IllegalStateException("APK SHA-256 verification failed")
                }
                val contentUri = FileProvider.getUriForFile(this, "${packageName}.fileprovider", apkFile)
                runOnUiThread {
                    updateInstallBtn.isEnabled = true
                    updateInstallBtn.text = "Install"
                    val install = Intent(Intent.ACTION_VIEW).apply {
                        setDataAndType(contentUri, "application/vnd.android.package-archive")
                        flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK
                    }
                    startActivity(install)
                }
            } catch (e: Exception) {
                runOnUiThread {
                    updateInstallBtn.isEnabled = true
                    updateInstallBtn.text = "Install"
                    Toast.makeText(this, "Update failed: ${e.message}", Toast.LENGTH_LONG).show()
                }
            }
        }
    }

    private fun showServerSettingsDialog() {
        val wrap = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 28, 48, 8)
        }
        val lanInput = EditText(this).apply {
            hint = "Primary LAN URL (e.g. http://192.168.1.100:8000)"
            inputType = InputType.TYPE_TEXT_VARIATION_URI
            setText(ServerPrefs.getLanUrl(this@MainActivity))
        }
        val remoteInput = EditText(this).apply {
            hint = "Remote / Tailscale URL (optional)"
            inputType = InputType.TYPE_TEXT_VARIATION_URI
            setText(ServerPrefs.getRemoteUrl(this@MainActivity))
        }
        val ver = TextView(this).apply {
            text = "App version v${BuildConfig.VERSION_NAME} (#${BuildConfig.VERSION_CODE})"
            setPadding(0, 16, 0, 0)
            textSize = 12f
        }
        wrap.addView(lanInput)
        wrap.addView(remoteInput)
        wrap.addView(ver)

        AlertDialog.Builder(this)
            .setTitle("Hivemind Server Settings")
            .setView(wrap)
            .setPositiveButton("Save & Connect") { _, _ ->
                ServerPrefs.save(this, lanInput.text.toString(), remoteInput.text.toString())
                resolveAndLoad()
            }
            .setNeutralButton("Check Update") { _, _ ->
                checkForUpdate(explicit = true)
            }
            .setNegativeButton("Cancel", null)
            .show()
    }
}
