package com.example.mindmap

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat

class MainActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private val PICK_FILE = 1001
    private val PERM_REQ = 1002

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        requestStoragePermission()

        webView = findViewById(R.id.webView)
        webView.settings.javaScriptEnabled = true
        webView.settings.domStorageEnabled = true
        webView.settings.setSupportZoom(false)
        webView.settings.builtInZoomControls = false
        webView.settings.displayZoomControls = false
        webView.settings.useWideViewPort = true
        webView.settings.loadWithOverviewMode = true
        webView.overScrollMode = android.view.View.OVER_SCROLL_NEVER
        webView.isVerticalScrollBarEnabled = false
        webView.isHorizontalScrollBarEnabled = false
        webView.webViewClient = WebViewClient()
        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(msg: ConsoleMessage): Boolean {
                android.util.Log.d("WebView", "${msg.messageLevel()} ${msg.sourceId()}:${msg.lineNumber()} ${msg.message()}")
                return true
            }
        }
        // Always start from the bundled asset; ignore any previously remembered file.
        webView.settings.cacheMode = android.webkit.WebSettings.LOAD_NO_CACHE
        webView.clearCache(true)
        getSharedPreferences("mindmap", MODE_PRIVATE).edit().remove("activeUri").apply()
        loadBundled()
    }

    private fun requestStoragePermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE), PERM_REQ)
            }
        }
    }

    private fun loadBundled() {
        webView.loadUrl("file:///android_asset/mindmap.html")
    }

    private fun loadMindmapHtml() {
        // Kept for permission callback: always return to the bundled app.
        loadBundled()
    }

    private fun findNewestMindmapUri(): android.net.Uri? {
        val downloads = android.os.Environment.getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_DOWNLOADS)
        if (!downloads.exists()) return null
        val files = downloads.listFiles { f -> f.name.startsWith("mindmap") && f.name.endsWith(".html") } ?: return null
        val newest = files.maxByOrNull { it.lastModified() } ?: return null
        return android.net.Uri.fromFile(newest)
    }

    private fun saveActiveUri(uri: android.net.Uri) {
        getSharedPreferences("mindmap", MODE_PRIVATE).edit().putString("activeUri", uri.toString()).apply()
    }

    private fun loadActiveUri(): android.net.Uri? {
        val s = getSharedPreferences("mindmap", MODE_PRIVATE).getString("activeUri", null) ?: return null
        return android.net.Uri.parse(s)
    }

    private fun loadFromUri(uri: android.net.Uri) {
        try {
            contentResolver.openInputStream(uri)?.use { stream ->
                val html = stream.bufferedReader().readText()
                webView.loadDataWithBaseURL("file:///android_asset/", html, "text/html", "UTF-8", null)
            }
        } catch (e: Exception) {
            android.util.Log.e("MindMap", "Failed to load from URI: ${e.message}")
            webView.loadUrl("file:///android_asset/mindmap.html")
        }
    }

    override fun onBackPressed() {
        openFilePicker()
    }

    private fun openFilePicker() {
        val intent = android.content.Intent(android.content.Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(android.content.Intent.CATEGORY_OPENABLE)
            type = "text/html"
        }
        startActivityForResult(intent, PICK_FILE)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: android.content.Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == PICK_FILE && resultCode == RESULT_OK) {
            data?.data?.let { uri ->
                contentResolver.takePersistableUriPermission(uri, android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION)
                loadFromUri(uri)
            }
        }
    }
    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == PERM_REQ && grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            loadMindmapHtml()
        }
    }
}
