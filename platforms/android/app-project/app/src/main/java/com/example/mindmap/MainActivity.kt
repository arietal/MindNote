package com.example.mindmap

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Rect
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import android.util.AtomicFile
import android.util.Base64
import android.view.PixelCopy
import android.view.View
import android.webkit.ConsoleMessage
import android.webkit.MimeTypeMap
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.AuthorizationResult
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.api.Scope
import com.google.android.gms.tasks.Tasks
import org.json.JSONObject
import org.json.JSONTokener
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt

class MainActivity : AppCompatActivity() {
    private companion object {
        const val BUNDLED_URL = "file:///android_asset/mindmap.html"
        const val RESTORE_APP_HTML = "com.example.mindmap.RESTORE_APP_HTML"
        const val MAX_APP_HTML_BYTES = 8 * 1024 * 1024
        const val PENDING_EXPORT = "pendingExport"
        const val PENDING_JMM = "pendingJmm"
        const val PICKED_JMM = "pickedJmm"
        const val PENDING_ATTACHMENT_EDIT = "pendingAttachmentEdit"
        const val PENDING_PHOTO = "pendingPhoto"
        const val JMM_LAYOUT_PREFS = "jmm_layout"
        const val RECOVERY_INTERVAL_MS = 750L
        const val RECOVERY_HTML_API = "window.MindMap.restoreNativeRecovery"
        const val LIBRARY_HTML_API = "window.MindMap.enableNativeMapLibrary"
        val APP_HTML_SCHEMA = Regex("""(?m)^[ \t]*const[ \t]+SCHEMA_VERSION[ \t]*=[ \t]*(\d+)[ \t]*;""")
        const val JMM_MIME = "application/vnd.mindmap.jmm"
        const val MAX_JMM_BYTES = 64 * 1024 * 1024
        const val MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024
        const val TRANSFER_CHUNK_BYTES = 256 * 1024
        const val ATTACHMENT_PREVIEW_CACHE = "attachment-previews"
        const val ATTACHMENT_EDIT_CACHE = "attachment-edits"
        const val IMAGE_CAPTURE_CACHE = "image-captures"
        const val DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file"
        const val EDIT_GRANTS = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
        val DOCUMENT_UUID = Regex("[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
        val recoveryLock = Any()
    }

    private enum class ExportDestination { SAVE, SHARE, SHARE_JMM, VIEW, EDIT, PREVIEW }

    private data class AttachmentEdit(
        val file: File,
        val filename: String,
        val mimeType: String,
        val originalDigest: ByteArray
    )

    private lateinit var webView: WebView
    private val appHtmlUpdatesEnabled: Boolean
        get() = applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0
    private val appHtmlOverride by lazy {
        // Each APK version starts with its bundled editor until an override is loaded for it.
        val version = PackageInfoCompat.getLongVersionCode(packageManager.getPackageInfo(packageName, 0))
        AtomicFile(File(noBackupFilesDir, "mindmap-$version.html"))
    }
    private val bundledAppSchema by lazy {
        assets.open("mindmap.html").bufferedReader().useLines { lines ->
            lines.firstNotNullOfOrNull(::appHtmlSchema)
        }
    }
    private val recoveryFile by lazy { AtomicFile(File(noBackupFilesDir, "working-map.jmm")) }
    private val mapLibrary by lazy { MapLibrary(File(noBackupFilesDir, "map-library")) }
    private val libraryPrefs by lazy { getSharedPreferences("map_library", MODE_PRIVATE) }
    private val recoveryHandler = Handler(Looper.getMainLooper())
    private val recoveryTask = Runnable { checkpointWorkingMap() }
    private var recoveryPage = 0
    private var restoringPage = -1
    private var recoveryAvailable = false
    private var activityResumed = false
    private var recoveryWriting = false
    private var recoveryAfterWrite = false
    private var pendingExport: File? = null
    private var pendingJmm: Uri? = null
    private var pendingJmmFromPicker = false
    private var handlingLibraryRequest = false
    @Volatile private var driveAccessToken: String? = null
    private var authorizingDrive = false
    private val calendars by lazy { CalendarIntegration(this) }
    private var authorizingCalendar = false
    private var preparingExport = false
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var pickingJmm = false
    private var importingJmm = false
    private var importingAttachment = false
    private var pendingPhoto: File? = null
    private var bundledPageReady = false
    private var attachmentEdit: AttachmentEdit? = null
    private var attachmentEditorClosed = false
    private var applyingAttachmentEdit = false

    private val driveConsent = registerForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { reply ->
        if (reply.resultCode != RESULT_OK) finishDriveAuthorization()
        else runCatching { Identity.getAuthorizationClient(this).getAuthorizationResultFromIntent(reply.data) }
            .onSuccess(::acceptDriveAuthorization)
            .onFailure { finishDriveAuthorization("Google Drive authorization could not be completed.") }
    }

    private val googleCalendarConsent = registerForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { reply ->
        if (reply.resultCode != RESULT_OK) finishCalendarAuthorization("google", false)
        else runCatching { Identity.getAuthorizationClient(this).getAuthorizationResultFromIntent(reply.data) }
            .onSuccess(::acceptCalendarAuthorization)
            .onFailure { finishCalendarAuthorization("google", false, "Google Calendar authorization could not be completed.") }
    }

    private val systemCalendarConsent = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        val granted = calendars.hasSystemAccess()
        finishCalendarAuthorization("system", granted, if (granted) null else "Allow calendar access in Android to sync events and reminders.")
    }

    private val createExport = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val snapshot = pendingExport ?: return@registerForActivityResult
        pendingExport = null
        val uri = result.data?.data?.takeIf { result.resultCode == RESULT_OK }
        if (uri == null) {
            snapshot.delete()
            return@registerForActivityResult
        }
        Thread {
            val result = runCatching {
                val output = contentResolver.openOutputStream(uri, "wt")
                    ?: throw IOException("Could not open destination")
                output.use { out -> snapshot.inputStream().use { it.copyTo(out) } }
            }
            snapshot.delete()
            if (result.isFailure) showMapMessage("Could not save the file")
        }.start()
    }

    private val openDocument = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        completeFileOpen(uri)
    }

    private val openJmmDocument = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        pickingJmm = false
        if (uri != null) {
            pendingJmm = uri
            pendingJmmFromPicker = true
            importPendingJmm()
        }
    }

    private val openAttachmentDocument = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (importingAttachment) {
            if (uri == null) finishAttachmentImport() else importAttachment(uri)
        }
    }

    private val takeImagePhoto = registerForActivityResult(ActivityResultContracts.TakePicture()) { captured ->
        val file = pendingPhoto ?: return@registerForActivityResult
        pendingPhoto = null
        if (captured && importingAttachment && file.length() > 0) {
            importCapturedImage(file, "Photo.jpg")
        } else {
            file.delete()
            if (importingAttachment) finishAttachmentImport(if (captured) "The camera returned an empty photo" else null)
            else if (captured) Toast.makeText(this, "MindNote reopened during capture. Take the photo again to attach it.", Toast.LENGTH_LONG).show()
        }
    }

    private val attachmentEditor = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        // Editors can write back to the granted URI and still return RESULT_CANCELED.
        attachmentEditorClosed = true
        applyAttachmentEdit()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        pendingExport = savedInstanceState?.getString(PENDING_EXPORT)?.let { File(cacheDir, it) }
        pendingJmm = savedInstanceState?.getString(PENDING_JMM)?.let(Uri::parse)
        pendingJmmFromPicker = savedInstanceState?.getBoolean(PICKED_JMM) == true
        pendingPhoto = savedInstanceState?.getString(PENDING_PHOTO)?.let { File(File(cacheDir, IMAGE_CAPTURE_CACHE), it) }
        savedInstanceState?.getBundle(PENDING_ATTACHMENT_EDIT)?.let { state ->
            val file = File(File(cacheDir, ATTACHMENT_EDIT_CACHE), state.getString("file").orEmpty())
            val filename = state.getString("filename")
            val mimeType = state.getString("mimeType")
            val digest = state.getByteArray("digest")
            if (file.isFile && filename != null && mimeType != null && digest != null) {
                attachmentEdit = AttachmentEdit(file, filename, mimeType, digest)
                attachmentEditorClosed = state.getBoolean("editorClosed")
            }
        }
        setContentView(R.layout.activity_main)

        webView = findViewById(R.id.webView)
        webView.settings.javaScriptEnabled = true
        webView.settings.domStorageEnabled = true
        webView.settings.allowFileAccess = false
        webView.settings.setSupportZoom(false)
        webView.settings.builtInZoomControls = false
        webView.settings.displayZoomControls = false
        webView.settings.useWideViewPort = true
        webView.settings.loadWithOverviewMode = true
        webView.overScrollMode = android.view.View.OVER_SCROLL_NEVER
        webView.isVerticalScrollBarEnabled = false
        webView.isHorizontalScrollBarEnabled = false
        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String) {
                if (url.substringBefore('#') == BUNDLED_URL && restoringPage != recoveryPage) restoreWorkingMap(view)
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (request.url.scheme != "mindnote") return false
                if (request.isForMainFrame && view.url?.substringBefore('#') == BUNDLED_URL) {
                    val command = request.url.schemeSpecificPart
                    if (command == "open-jmm") {
                        pickJmm(view)
                    } else if (command == "map-library") {
                        handleMapLibraryRequest(view)
                    } else if (command == "drive-connect" || command == "drive-resume") {
                        authorizeDrive(command == "drive-connect")
                    } else if (command == "calendar-google-connect") {
                        authorizeCalendar()
                    } else if (command == "calendar-system-connect") {
                        if (calendars.hasSystemAccess()) finishCalendarAuthorization("system", true)
                        else systemCalendarConsent.launch(CalendarIntegration.systemPermissions)
                    } else if (command == "paste-text") {
                        readClipboardText(view)
                    } else if (command == "paste-content") {
                        pasteClipboardContent(view)
                    } else if (command == "save-jmm") {
                        prepareExport(view, "window.MindMap.prepareNativeJmm()")
                    } else if (command == "share-jmm") {
                        prepareExport(view, "window.MindMap.prepareNativeSharedJmm()", ExportDestination.SHARE_JMM)
                    } else if (command == "pick-attachment" || command == "pick-pdf-attachment") {
                        pickAttachment(if (command == "pick-pdf-attachment") "application/pdf" else "*/*")
                    } else if (command == "pick-image-attachment") {
                        pickAttachment("image/*")
                    } else if (command == "capture-image-photo") {
                        captureImagePhoto()
                    } else if (command == "capture-image-screenshot") {
                        captureImageScreenshot(view)
                    } else if (command != null) {
                        val parts = command.split('/', limit = 4)
                        val action = parts[0]
                        val destination = when (action) {
                            "save-attachment", "save-image-export" -> ExportDestination.SAVE
                            "share-file" -> ExportDestination.SHARE
                            "open-attachment" -> ExportDestination.VIEW
                            "preview-pdf" -> ExportDestination.PREVIEW
                            "edit-attachment" -> ExportDestination.EDIT
                            else -> null
                        }
                        val id = parts.getOrNull(1)?.toLongOrNull()?.takeIf { it >= 0 }
                        val inlineId = parts.getOrNull(2)?.takeIf { DOCUMENT_UUID.matches(it) }
                        val previewRequest = parts.getOrNull(2)?.toLongOrNull()?.takeIf { it > 0 }
                        val validTarget = when (action) {
                            "preview-pdf" -> parts.size == 3 && previewRequest != null
                            "save-image-export", "share-file" -> parts.size == 2
                            else -> parts.size == 2 || (parts.size == 3 && inlineId != null)
                        }
                        if (id != null && destination != null && validTarget) {
                            val prepare = when (action) {
                                "edit-attachment" -> "prepareNativeAttachmentEdit"
                                "save-image-export", "share-file" -> "prepareNativeImageExport"
                                else -> "prepareNativeAttachment"
                            }
                            val target = if (inlineId == null) "$id" else "$id, ${JSONObject.quote(inlineId)}"
                            prepareExport(view, "window.MindMap.$prepare($target)", destination,
                                if (destination == ExportDestination.PREVIEW) previewRequest else null)
                        }
                    }
                }
                return true
            }
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams
            ): Boolean {
                if (view.url?.substringBefore('#') != BUNDLED_URL) return false
                val types = fileChooserParams.acceptTypes.flatMap { it.split(',') }.map { it.trim().lowercase() }
                if (fileCallback != null || pickingJmm || importingJmm || importingAttachment || preparingExport || attachmentEdit != null) {
                    filePathCallback.onReceiveValue(null)
                    return true
                }
                fileCallback = filePathCallback
                val acceptedMimeTypes = types.filter { '/' in it }.distinct().ifEmpty { listOf("*/*") }
                pickFile(acceptedMimeTypes.toTypedArray())
                return true
            }

            override fun onConsoleMessage(msg: ConsoleMessage): Boolean {
                android.util.Log.d("WebView", "${msg.messageLevel()} ${msg.sourceId()}:${msg.lineNumber()} ${msg.message()}")
                return true
            }
        }
        webView.settings.cacheMode = android.webkit.WebSettings.LOAD_NO_CACHE
        webView.clearCache(true)
        getSharedPreferences("mindmap", MODE_PRIVATE).edit().remove("activeUri").apply()
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (bundledPageReady && webView.url?.substringBefore('#') == BUNDLED_URL) {
                    webView.evaluateJavascript("document.getElementById('tbBack').click()", null)
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                    isEnabled = true
                }
            }
        })
        loadAppHtml()
        if (savedInstanceState == null) {
            receiveJmmIntent(intent)
            handleRestoreAppHtml(intent)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        receiveJmmIntent(intent)
        handleRestoreAppHtml(intent)
    }

    private fun receiveJmmIntent(intent: Intent?) {
        if (intent?.action != Intent.ACTION_VIEW) return
        val uri = intent.data ?: return
        if (uri.scheme != "content" || uri.authority == "$packageName.attachments" ||
            checkUriPermission(uri, android.os.Process.myPid(), android.os.Process.myUid(),
                Intent.FLAG_GRANT_READ_URI_PERMISSION) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            showMapMessage("MindNote needs permission to read this JMM file")
            return
        }
        pendingJmm = uri
        pendingJmmFromPicker = false
        importPendingJmm()
    }

    private fun appHtmlSchema(html: String): Int? =
        APP_HTML_SCHEMA.find(html)?.groupValues?.get(1)?.toIntOrNull()

    private fun appHtmlCompatibilityError(html: String): String? {
        if (!html.contains(RECOVERY_HTML_API) || !html.contains(LIBRARY_HTML_API)) {
            return "Select a MindNote HTML version that supports the map library."
        }
        val schema = appHtmlSchema(html)
        val bundled = bundledAppSchema
        if (schema == null || bundled == null) return "Could not verify the JMM format for this app HTML."
        if (schema < bundled) return "This app HTML cannot open the JMM format supported by the bundled editor."
        return null
    }

    private fun loadAppHtml() {
        bundledPageReady = false
        recoveryAvailable = false
        recoveryPage++
        recoveryHandler.removeCallbacks(recoveryTask)
        webView.visibility = View.INVISIBLE
        val override = if (appHtmlUpdatesEnabled) {
            try {
                appHtmlOverride.readFully().decodeToString(throwOnInvalidSequence = true)
            } catch (_: java.io.FileNotFoundException) {
                null
            } catch (e: IOException) {
                android.util.Log.w("MindNote", "Could not read the app HTML override", e)
                showMapMessage("Could not read the loaded app HTML. Using the bundled copy.")
                null
            }
        } else null
        val incompatibility = override?.let(::appHtmlCompatibilityError)
        if (override == null || incompatibility != null) {
            if (incompatibility != null) showMapMessage("$incompatibility Using the bundled editor.")
            webView.loadUrl(BUNDLED_URL)
        } else {
            webView.loadDataWithBaseURL(BUNDLED_URL, override, "text/html", "UTF-8", BUNDLED_URL)
        }
    }

    private fun handleRestoreAppHtml(intent: Intent?) {
        if (!appHtmlUpdatesEnabled || intent?.action != RESTORE_APP_HTML) return
        if (!appHtmlOverride.baseFile.exists()) {
            showMapMessage("MindNote is using the bundled app HTML")
            return
        }
        AlertDialog.Builder(this)
            .setTitle("Restore bundled app HTML?")
            .setMessage("MindNote will reload. Save any open map before switching versions.")
            .setNegativeButton("Cancel", null)
            .setPositiveButton("Restore") { _, _ ->
                saveJmmLayout(webView) {
                    if (!isFinishing && !isDestroyed) {
                        appHtmlOverride.delete()
                        loadAppHtml()
                    }
                }
            }
            .show()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        pendingExport?.let { outState.putString(PENDING_EXPORT, it.name) }
        pendingJmm?.let { outState.putString(PENDING_JMM, it.toString()) }
        pendingPhoto?.let { outState.putString(PENDING_PHOTO, it.name) }
        outState.putBoolean(PICKED_JMM, pendingJmmFromPicker)
        attachmentEdit?.let { draft ->
            outState.putBundle(PENDING_ATTACHMENT_EDIT, Bundle().apply {
                putString("file", draft.file.name)
                putString("filename", draft.filename)
                putString("mimeType", draft.mimeType)
                putByteArray("digest", draft.originalDigest)
                putBoolean("editorClosed", attachmentEditorClosed)
            })
        }
    }

    override fun onResume() {
        super.onResume()
        activityResumed = true
        scheduleMapCheckpoint()
    }

    override fun onPause() {
        activityResumed = false
        recoveryHandler.removeCallbacks(recoveryTask)
        if (::webView.isInitialized) {
            checkpointWorkingMap(followCurrentWrite = true)
            saveJmmLayout(webView)
        }
        super.onPause()
    }

    private fun restoreWorkingMap(view: WebView) {
        val page = recoveryPage
        restoringPage = page
        Thread {
            var supported = false
            val active = libraryPrefs.getString("active", null)?.let(::documentId)
            val session = libraryPrefs.getString("session", null)?.let(::documentId)
            val sessionArgument = session?.let(JSONObject::quote) ?: "null"
            var restored = false
            var restoredLibrary = false
            try {
                supported = evaluateBundledJavascript(view, "typeof window.MindMap?.restoreNativeRecovery === 'function'", page) == "true"
                if (supported) synchronized(recoveryLock) {
                    val input = try { recoveryFile.openRead() } catch (_: FileNotFoundException) { null }
                    if (input != null) input.use {
                        evaluateBundledJavascript(view, "window.MindMap.beginNativeJmm()", page)
                        transferToEditor(view, it, MAX_JMM_BYTES, "Working map exceeds the size limit", "appendNativeJmmChunk", page)
                        val expected = active?.let(JSONObject::quote) ?: "null"
                        val latest = active?.let(mapLibrary::updatedAt) ?: 0L
                        restored = evaluateBundledJavascript(view,
                            "window.MindMap.restoreNativeRecovery($expected, $sessionArgument, $latest)", page) == "true"
                        if (!restored && active == null) throw IOException("Invalid working map checkpoint")
                    }
                }
            } catch (e: Exception) {
                android.util.Log.w("MindNote", "Could not restore the working map", e)
                if (supported) runOnUiThread {
                    if (!isDestroyed && page == recoveryPage) {
                        view.evaluateJavascript("window.MindMap.clearNativeJmm()", null)
                        showMapMessage("Could not restore the previous working map")
                    }
                }
            }
            if (!restored && active != null) {
                try {
                    evaluateBundledJavascript(view, "window.MindMap.beginNativeJmm()", page)
                    mapLibrary.read(active) {
                        transferToEditor(view, it, MAX_JMM_BYTES, "JMM file exceeds the size limit", "appendNativeJmmChunk", page)
                    }
                    val metadata = JSONObject(evaluateBundledJavascript(view, "window.MindMap.stageNativeJmm('')", page))
                    if (metadata.optString("documentId") != active) throw IOException("Invalid library map")
                    val result = JSONObject(evaluateBundledJavascript(view,
                        "window.MindMap.openNativeJmm(${storedJmmLayout(active)})", page))
                    if (!result.optBoolean("opened")) throw IOException(result.optString("error"))
                    restored = true
                    restoredLibrary = true
                } catch (e: Exception) {
                    android.util.Log.w("MindNote", "Could not restore the library map", e)
                    showMapMessage("Could not reopen the last library map")
                }
            }
            runOnUiThread {
                if (isFinishing || isDestroyed || page != recoveryPage) return@runOnUiThread
                val id = if (restored && active != null) JSONObject.quote(active) else "null"
                val capabilities = """
                    window.MindMap?.enableNativeImageCapture?.();
                    window.MindMap?.enableNativeMapLibrary?.($id, $sessionArgument, true, true, true, true, $restoredLibrary);
                """.trimIndent()
                view.evaluateJavascript(capabilities) {
                    if (isFinishing || isDestroyed || page != recoveryPage) return@evaluateJavascript
                    bundledPageReady = true
                    recoveryAvailable = supported
                    view.evaluateJavascript("window.MindMap?.enableNativeDrive?.();window.MindMap?.enableNativeCalendars?.()", null)
                    view.visibility = View.VISIBLE
                    applyAttachmentEdit()
                    importPendingJmm()
                    if (activityResumed) checkpointWorkingMap()
                }
            }
        }.start()
    }

    private fun readClipboardText(view: WebView) {
        val text = if (view.hasWindowFocus()) runCatching {
            getSystemService(ClipboardManager::class.java)?.primaryClip
                ?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text?.toString()
        }.getOrNull() else null
        val payload = text?.let(JSONObject::quote) ?: "null"
        view.evaluateJavascript("window.MindMap.finishNativeClipboardRead($payload)", null)
    }

    private fun pasteClipboardContent(view: WebView) {
        if (importingAttachment) return
        if (preparingExport || attachmentEdit != null || pickingJmm || importingJmm || fileCallback != null) {
            finishAttachmentImport("Wait for the current file operation to finish")
            return
        }
        val item = if (view.hasWindowFocus()) runCatching {
            getSystemService(ClipboardManager::class.java)?.primaryClip
                ?.takeIf { it.itemCount > 0 }?.getItemAt(0)
        }.getOrNull() else null
        val uri = item?.uri?.takeIf { it.scheme == "content" }
        if (uri != null) {
            importingAttachment = true
            importAttachment(uri)
        } else {
            val payload = item?.text?.toString()?.let(JSONObject::quote) ?: "null"
            view.evaluateJavascript("window.MindMap.finishNativeObjectPaste($payload)", null)
        }
    }

    private fun scheduleMapCheckpoint(delay: Long = RECOVERY_INTERVAL_MS) {
        recoveryHandler.removeCallbacks(recoveryTask)
        if (activityResumed && recoveryAvailable) recoveryHandler.postDelayed(recoveryTask, delay)
    }

    private fun checkpointWorkingMap(followCurrentWrite: Boolean = false) {
        if (!bundledPageReady || !recoveryAvailable || isFinishing || isDestroyed ||
            webView.url?.substringBefore('#') != BUNDLED_URL) return
        if (recoveryWriting) {
            recoveryAfterWrite = recoveryAfterWrite || followCurrentWrite
            return
        }
        recoveryHandler.removeCallbacks(recoveryTask)
        recoveryWriting = true
        val view = webView
        val page = recoveryPage
        // A typical map fits in the first chunk. Start capturing before onPause returns
        // so that persisting a small checkpoint requires no further calls into the WebView.
        view.evaluateJavascript("""(() => {
            try {
                const size = window.MindMap.prepareNativeRecovery();
                return { size, firstChunk: size ? window.MindMap.readNativeRecoveryChunk(0) : null };
            } catch (error) { return { error: String(error) }; }
        })()""".trimIndent()) { result ->
            if (isDestroyed || page != recoveryPage) {
                completeMapCheckpoint(page, saved = false, failed = false)
                return@evaluateJavascript
            }
            val payload = runCatching { JSONObject(result) }.getOrNull()
            val size = payload?.optLong("size", -1L) ?: -1L
            if (size == 0L) {
                completeMapCheckpoint(page, saved = false, failed = false)
                return@evaluateJavascript
            }
            if (size !in 1L..MAX_JMM_BYTES.toLong() || payload?.isNull("firstChunk") != false) {
                android.util.Log.w("MindNote", "Could not prepare recovery: ${payload?.optString("error") ?: "invalid checkpoint"}")
                completeMapCheckpoint(page, saved = false, failed = true)
                return@evaluateJavascript
            }
            val firstChunk = payload.getString("firstChunk")
            Thread {
                val saved = runCatching {
                    synchronized(recoveryLock) {
                        val output = recoveryFile.startWrite()
                        try {
                            writeEditorFile(view, output, size, "readNativeRecoveryChunk", page, firstChunk)
                            recoveryFile.finishWrite(output)
                        } catch (e: Exception) {
                            recoveryFile.failWrite(output)
                            throw e
                        }
                    }
                }.onFailure { android.util.Log.w("MindNote", "Could not checkpoint the working map", it) }.isSuccess
                runOnUiThread {
                    completeMapCheckpoint(page, saved, failed = !saved)
                }
            }.start()
        }
    }

    private fun completeMapCheckpoint(page: Int, saved: Boolean, failed: Boolean) {
        recoveryWriting = false
        if (isFinishing || isDestroyed) return
        if ((saved || failed) && page == recoveryPage && webView.url?.substringBefore('#') == BUNDLED_URL) {
            webView.evaluateJavascript("window.MindMap.finishNativeRecovery($saved)", null)
        }
        val repeat = recoveryAfterWrite
        recoveryAfterWrite = false
        if (repeat) checkpointWorkingMap() else scheduleMapCheckpoint(if (failed) 5000L else RECOVERY_INTERVAL_MS)
    }

    private fun documentId(value: String): String? =
        value.takeIf(DOCUMENT_UUID::matches)?.lowercase()

    private fun driveAuthorizationRequest(): AuthorizationRequest =
        AuthorizationRequest.builder().setRequestedScopes(listOf(Scope(DRIVE_SCOPE)))
            .setOptOutIncludingGrantedScopes(true).build()

    private fun authorizeDrive(interactive: Boolean) {
        if (authorizingDrive) return
        authorizingDrive = true
        Identity.getAuthorizationClient(this).authorize(driveAuthorizationRequest())
            .addOnSuccessListener(this) { result ->
                val consent = result.pendingIntent
                if (consent == null) acceptDriveAuthorization(result)
                else if (!interactive) finishDriveAuthorization()
                else runCatching { driveConsent.launch(IntentSenderRequest.Builder(consent.intentSender).build()) }
                    .onFailure { finishDriveAuthorization("Could not open Google Drive consent.") }
            }
            .addOnFailureListener(this) {
                finishDriveAuthorization(if (interactive)
                    "Google Drive could not connect. Check the Google account and this build’s OAuth registration." else null)
            }
    }

    private fun acceptDriveAuthorization(result: AuthorizationResult) {
        val token = result.accessToken?.takeIf { DRIVE_SCOPE in result.grantedScopes }
        driveAccessToken = token
        finishDriveAuthorization(if (token == null) "Google Drive access was not granted." else null, token != null)
    }

    private fun finishDriveAuthorization(error: String? = null, authorized: Boolean = false) {
        authorizingDrive = false
        val result = JSONObject().put("authorized", authorized)
        if (error != null) result.put("error", error)
        if (bundledPageReady && !isDestroyed && webView.url?.substringBefore('#') == BUNDLED_URL) {
            webView.evaluateJavascript("window.MindMap?.finishDriveAuthorization?.($result)", null)
        }
    }

    private fun authorizeCalendar() {
        if (authorizingCalendar) return
        authorizingCalendar = true
        Identity.getAuthorizationClient(this).authorize(calendars.googleAuthorizationRequest())
            .addOnSuccessListener(this) { result ->
                val consent = result.pendingIntent
                if (consent == null) acceptCalendarAuthorization(result)
                else runCatching { googleCalendarConsent.launch(IntentSenderRequest.Builder(consent.intentSender).build()) }
                    .onFailure { finishCalendarAuthorization("google", false, "Could not open Google Calendar consent.") }
            }
            .addOnFailureListener(this) { finishCalendarAuthorization("google", false,
                "Google Calendar could not connect. Check the Google account and this build’s OAuth registration.") }
    }

    private fun acceptCalendarAuthorization(result: AuthorizationResult) {
        val granted = calendars.acceptGoogleAuthorization(result)
        finishCalendarAuthorization("google", granted, if (granted) null else "Google Calendar access was not granted.")
    }

    private fun finishCalendarAuthorization(provider: String, authorized: Boolean, error: String? = null) {
        if (provider == "google") authorizingCalendar = false
        val result = JSONObject().put("provider", provider).put("authorized", authorized).put("error", error)
        if (bundledPageReady && !isDestroyed && webView.url?.substringBefore('#') == BUNDLED_URL) {
            webView.evaluateJavascript("window.MindMap?.finishCalendarAuthorization?.($result)", null)
        }
    }

    private fun driveRequest(view: WebView, request: JSONObject, page: Int): String {
        val token = driveAccessToken ?: run {
            val authorization = runCatching {
                Tasks.await(Identity.getAuthorizationClient(this).authorize(driveAuthorizationRequest()), 20, TimeUnit.SECONDS)
            }.getOrNull()
            authorization?.accessToken?.takeIf { DRIVE_SCOPE in authorization.grantedScopes }
                ?.also { driveAccessToken = it } ?: return JSONObject().put("driveStatus", 401).toString()
        }
        val path = request.getString("path")
        val endpoint = path.substringBefore('?')
        val method = request.getString("method")
        val size = request.optLong("size")
        val download = request.optBoolean("download")
        val file = Regex("/drive/v3/files/[A-Za-z0-9_-]{1,256}").matches(endpoint)
        val allowed = when (method) {
            "GET" -> size == 0L && (file || endpoint in setOf("/drive/v3/files", "/drive/v3/about"))
            "POST" -> !download && endpoint in setOf("/drive/v3/files", "/upload/drive/v3/files")
            "PATCH" -> !download && file
            else -> false
        }
        if (!allowed || path.length > 16384 || size !in 0L..(MAX_JMM_BYTES + 65536L)) throw IOException("Invalid Drive request")
        val connection = URL("https://www.googleapis.com$path").openConnection() as HttpURLConnection
        try {
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 20000
            connection.readTimeout = 60000
            connection.requestMethod = method
            connection.setRequestProperty("Authorization", "Bearer $token")
            if (size > 0) {
                val type = request.getString("contentType")
                if (type != "application/json" && !Regex("multipart/related; boundary=mindnote-[a-f0-9-]{36}").matches(type)) {
                    throw IOException("Invalid Drive upload type")
                }
                connection.setRequestProperty("Content-Type", type)
                connection.doOutput = true
                connection.setFixedLengthStreamingMode(size)
                connection.outputStream.buffered().use { writeEditorFile(view, it, size, "readNativeLibraryChunk", page) }
            }
            val status = connection.responseCode
            if (status == 401) driveAccessToken = null
            if (status !in 200..299) {
                val error = runCatching {
                    connection.errorStream?.let { readGoogleJson(it, 32 * 1024).optJSONObject("error") }
                }.getOrNull()
                return JSONObject().put("driveStatus", status).put("driveError", error ?: JSONObject.NULL).toString()
            }
            val result = JSONObject()
            if (download) transferToEditor(view, connection.inputStream, MAX_JMM_BYTES, "Drive JMM exceeds the size limit.",
                "appendNativeLibraryChunk", page)
            else result.put("data", readGoogleJson(connection.inputStream, 4 * 1024 * 1024))
            return result.toString()
        } finally {
            connection.disconnect()
        }
    }

    private fun readGoogleJson(stream: InputStream, limit: Int): JSONObject = stream.use { input ->
        val data = ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        while (true) {
            val count = input.read(buffer)
            if (count < 0) break
            if (data.size() + count > limit) throw IOException("Google response is too large")
            data.write(buffer, 0, count)
        }
        JSONObject(data.toString("UTF-8"))
    }

    private fun storedJmmLayout(id: String): String {
        val layout = getSharedPreferences(JMM_LAYOUT_PREFS, MODE_PRIVATE).getString(id, null)
        return if (layout != null) "JSON.parse(${JSONObject.quote(layout)})" else "null"
    }

    private fun handleMapLibraryRequest(view: WebView) {
        if (!bundledPageReady || handlingLibraryRequest) return
        handlingLibraryRequest = true
        val page = recoveryPage
        val attachmentPending = attachmentEdit != null
        Thread {
            val response = try {
                val request = JSONObject(evaluateBundledJavascript(view, "window.MindMap.getNativeMapLibraryRequest()", page))
                val id = documentId(request.optString("id"))
                fun mapId() = id ?: throw IOException("Invalid map ID")
                when (request.getString("action")) {
                    "list" -> mapLibrary.catalog().toString()
                    "drive-http" -> driveRequest(view, request, page)
                    "calendar-google-http" -> calendars.googleRequest(request.getString("path"), ::readGoogleJson).toString()
                    "calendar-system-list" -> calendars.systemCalendars().toString()
                    "calendar-system-events" -> calendars.systemEvents(request).toString()
                    "calendar-system-save" -> calendars.saveSystemEvent(request).toString()
                    "calendar-system-delete" -> calendars.deleteSystemEvent(request.getString("key")).toString()
                    "read" -> {
                        val key = mapId()
                        mapLibrary.read(key) {
                            transferToEditor(view, it, MAX_JMM_BYTES, "JMM file exceeds the size limit",
                                "appendNativeLibraryChunk", page)
                        }
                        "({layout: ${storedJmmLayout(key)}})"
                    }
                    "read-drive-base" -> {
                        val found = mapLibrary.readDriveBase(mapId(), request.getJSONObject("binding")) {
                            transferToEditor(view, it, MAX_JMM_BYTES, "JMM file exceeds the size limit",
                                "appendNativeLibraryChunk", page)
                        }
                        JSONObject().put("found", found).toString()
                    }
                    "write-drive-base" -> {
                        val size = request.getLong("size")
                        if (size !in 1L..MAX_JMM_BYTES.toLong()) throw IOException("Invalid Drive base size")
                        mapLibrary.writeDriveBase(mapId(), request.getJSONObject("binding"), request.optJSONObject("preserve")) {
                            writeEditorFile(view, it, size, "readNativeLibraryChunk", page)
                        }
                        "{}"
                    }
                    "save" -> {
                        val size = request.optLong("size")
                        if (size !in 0L..MAX_JMM_BYTES.toLong()) throw IOException("JMM file exceeds the size limit")
                        val writer: ((OutputStream) -> Unit)? = if (size == 0L) null else { output ->
                            writeEditorFile(view, output, size, "readNativeLibraryChunk", page)
                        }
                        mapLibrary.save(mapId(), request.getJSONObject("changes"), writer).toString()
                    }
                    "folder" -> {
                        mapLibrary.addFolder(request.getJSONObject("folder"))
                        "{}"
                    }
                    "activate" -> {
                        if (attachmentPending) throw IOException("Close the attachment editor and let MindNote apply its changes before switching maps.")
                        val session = documentId(request.getString("session")) ?: throw IOException("Invalid map session")
                        storeJmmLayout(evaluateBundledJavascript(view, "window.MindMap.rememberJmmLayout()", page))
                        if (!libraryPrefs.edit().putString("active", mapId()).putString("session", session).commit()) {
                            throw IOException("Could not remember the active map")
                        }
                        "{}"
                    }
                    else -> throw IOException("Unknown map library action")
                }
            } catch (error: Exception) {
                JSONObject().put("error", error.message ?: "Map library operation failed").toString()
            }
            runOnUiThread {
                handlingLibraryRequest = false
                if (!isDestroyed && page == recoveryPage && view.url?.substringBefore('#') == BUNDLED_URL) {
                    view.evaluateJavascript("window.MindMap.finishNativeMapLibraryRequest($response)", null)
                }
            }
        }.start()
    }

    private fun saveJmmLayout(view: WebView, finished: () -> Unit = {}) {
        if (view.url?.substringBefore('#') != BUNDLED_URL) {
            finished()
            return
        }
        view.evaluateJavascript("window.MindMap?.rememberJmmLayout?.()") { result ->
            storeJmmLayout(result)
            finished()
        }
    }

    private fun storeJmmLayout(result: String?) {
        runCatching {
            if (result == null || result == "null") return
            val snapshot = JSONObject(result)
            val id = documentId(snapshot.getString("documentId")) ?: return
            val layout = snapshot.getJSONObject("layout")
            getSharedPreferences(JMM_LAYOUT_PREFS, MODE_PRIVATE).edit()
                .putString(id, layout.toString()).apply()
        }.onFailure { android.util.Log.w("MindNote", "Could not store JMM layout", it) }
    }

    private fun pickJmm(view: WebView) {
        if (pickingJmm || importingJmm || importingAttachment || fileCallback != null) return
        if (preparingExport || attachmentEditInProgress()) return
        pickingJmm = true
        saveJmmLayout(view) {
            if (!isFinishing && !isDestroyed) {
                try {
                    // Providers may use a generic, ZIP or vendor MIME type for the same file.
                    // MindNote checks the contents after selection.
                    openJmmDocument.launch(arrayOf("*/*"))
                } catch (e: ActivityNotFoundException) {
                    pickingJmm = false
                    showMapMessage("No document picker is available")
                }
            }
        }
    }

    private fun pickFile(types: Array<String>) {
        try {
            openDocument.launch(types)
        } catch (e: ActivityNotFoundException) {
            completeFileOpen(null)
            showMapMessage("No document picker is available")
        }
    }

    private fun completeFileOpen(uri: Uri?) {
        val callback = fileCallback ?: return
        fileCallback = null
        val canOpen = !isFinishing && !isDestroyed && webView.url?.substringBefore('#') == BUNDLED_URL
        callback.onReceiveValue(if (canOpen && uri != null) arrayOf(uri) else null)
    }

    private fun displayName(uri: Uri): String? = contentResolver.query(
        uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null
    )?.use { cursor ->
        if (cursor.moveToFirst()) cursor.getString(0) else null
    }

    private fun pickAttachment(mimeType: String) {
        if (!beginAttachmentImport()) return
        try {
            openAttachmentDocument.launch(arrayOf(mimeType))
        } catch (e: ActivityNotFoundException) {
            finishAttachmentImport("No document picker is available")
        }
    }

    private fun beginAttachmentImport(): Boolean {
        if (importingAttachment) return false
        if (preparingExport || attachmentEdit != null || pickingJmm || importingJmm || fileCallback != null) {
            finishAttachmentImport("Wait for the current file operation to finish")
            return false
        }
        importingAttachment = true
        return true
    }

    private fun newImageCapture(prefix: String, suffix: String): File {
        val dir = File(cacheDir, IMAGE_CAPTURE_CACHE)
        if (!dir.isDirectory && !dir.mkdirs()) throw IOException("Could not create the image capture folder")
        return File.createTempFile(prefix, suffix, dir)
    }

    private fun captureImagePhoto() {
        if (!beginAttachmentImport()) return
        try {
            val file = newImageCapture("photo-", ".jpg")
            pendingPhoto = file
            takeImagePhoto.launch(attachmentUri(file, "Photo.jpg"))
        } catch (e: Exception) {
            pendingPhoto?.delete()
            pendingPhoto = null
            finishAttachmentImport(if (e is ActivityNotFoundException) "No camera app is available" else "Could not open the camera")
        }
    }

    private fun captureImageScreenshot(view: WebView) {
        if (!beginAttachmentImport()) return
        if (view.width <= 0 || view.height <= 0) {
            finishAttachmentImport("The MindNote view is not ready to capture")
            return
        }
        val scale = minOf(1f, 4096f / maxOf(view.width, view.height))
        val bitmap = Bitmap.createBitmap(maxOf(1, (view.width * scale).roundToInt()),
            maxOf(1, (view.height * scale).roundToInt()), Bitmap.Config.ARGB_8888)
        fun captureDrawnView() {
            try {
                val canvas = Canvas(bitmap)
                canvas.scale(scale, scale)
                view.draw(canvas)
                saveImageScreenshot(bitmap)
            } catch (e: Exception) {
                bitmap.recycle()
                finishAttachmentImport("Could not capture the MindNote view")
            }
        }
        if (Build.VERSION.SDK_INT >= 26) {
            val location = IntArray(2)
            view.getLocationInWindow(location)
            val area = Rect(location[0], location[1], location[0] + view.width, location[1] + view.height)
            try {
                PixelCopy.request(window, area, bitmap, { result ->
                    if (result == PixelCopy.SUCCESS) saveImageScreenshot(bitmap) else captureDrawnView()
                }, recoveryHandler)
            } catch (e: IllegalArgumentException) {
                captureDrawnView()
            }
        } else captureDrawnView()
    }

    private fun saveImageScreenshot(bitmap: Bitmap) {
        Thread {
            var file: File? = null
            try {
                file = newImageCapture("screenshot-", ".png")
                file.outputStream().use { output ->
                    if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, output)) throw IOException("Could not encode screenshot")
                }
                importCapturedImage(file, "Screenshot.png")
            } catch (e: Exception) {
                file?.delete()
                runOnUiThread { finishAttachmentImport("Could not save the captured screenshot") }
            } finally {
                bitmap.recycle()
            }
        }.start()
    }

    private fun importCapturedImage(file: File, filename: String) {
        importAttachment(attachmentUri(file, filename), file)
    }

    private fun finishAttachmentImport(message: String? = null) {
        importingAttachment = false
        if (!isDestroyed && webView.url?.substringBefore('#') == BUNDLED_URL) {
            webView.evaluateJavascript("window.MindMap.clearNativeAttachment()", null)
            message?.let(::showMapMessage)
        }
    }

    private fun importAttachment(uri: Uri, temporaryFile: File? = null) {
        val view = webView
        Thread {
            try {
                val filename = runCatching { displayName(uri) }.getOrNull() ?: "Attachment"
                val providerType = runCatching { contentResolver.getType(uri) }.getOrNull()
                val extension = filename.substringAfterLast('.', "").lowercase()
                val mimeType = providerType?.takeUnless { it == "application/octet-stream" || '*' in it }
                    ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension)
                    ?: "application/octet-stream"
                transferPickedFile(view, uri, MAX_ATTACHMENT_BYTES, "Attachments can be up to 32 MiB", "appendNativeAttachmentChunk")
                val result = JSONObject(evaluateBundledJavascript(view,
                    "window.MindMap.finishNativeAttachment(${JSONObject.quote(filename)}, ${JSONObject.quote(mimeType)})"))
                if (!result.optBoolean("attached")) throw IOException(result.optString("error", "Could not add the attachment"))
                runOnUiThread { finishAttachmentImport() }
            } catch (e: Exception) {
                android.util.Log.w("MindNote", "Could not attach the selected file", e)
                val message = if (e is IOException) e.message else null
                runOnUiThread { finishAttachmentImport("Could not attach file: ${message ?: "Could not read the selected document"}") }
            } finally {
                temporaryFile?.delete()
            }
        }.start()
    }

    private fun transferPickedFile(view: WebView, uri: Uri, maxBytes: Int, sizeError: String, appendChunk: String) {
        val input = contentResolver.openInputStream(uri) ?: throw IOException("Could not read the file")
        transferToEditor(view, input, maxBytes, sizeError, appendChunk)
    }

    private fun transferToEditor(view: WebView, input: InputStream, maxBytes: Int, sizeError: String,
                                 appendChunk: String, page: Int? = null) {
        input.buffered().use { stream ->
            val buffer = ByteArray(TRANSFER_CHUNK_BYTES)
            var size = 0L
            var count = stream.read(buffer)
            while (count != -1) {
                size += count
                if (size > maxBytes) throw IOException(sizeError)
                val encoded = Base64.encodeToString(buffer, 0, count, Base64.NO_WRAP)
                val received = evaluateBundledJavascript(view, "window.MindMap.$appendChunk(${JSONObject.quote(encoded)})", page)
                if (received.toLongOrNull() != size) throw IOException("Incomplete file data")
                count = stream.read(buffer)
            }
        }
    }

    private fun offerAppHtmlUpdate(uri: Uri, filename: String) {
        if (!appHtmlUpdatesEnabled) {
            showMapMessage("This file is app HTML. Select a JMM map instead.")
            return
        }
        val bytes = try {
            val input = contentResolver.openInputStream(uri) ?: throw IOException("Could not read the file")
            val data = input.use { stream ->
                val output = ByteArrayOutputStream()
                val buffer = ByteArray(TRANSFER_CHUNK_BYTES)
                while (true) {
                    val count = stream.read(buffer)
                    if (count == -1) break
                    if (output.size() + count > MAX_APP_HTML_BYTES) throw IOException("App HTML can be up to 8 MiB")
                    output.write(buffer, 0, count)
                }
                output.toByteArray()
            }
            val html = data.decodeToString(throwOnInvalidSequence = true).removePrefix("\uFEFF").trimStart()
            if (!html.startsWith("<!DOCTYPE html>", ignoreCase = true) ||
                !html.contains("id=\"tbBack\"") || !html.contains("window.MindMap.prepareNativeJmm")) {
                throw IOException("Select the MindNote mindmap.html file")
            }
            appHtmlCompatibilityError(html)?.let { throw IOException(it) }
            data
        } catch (e: Exception) {
            showMapMessage("Could not load app HTML: ${e.message ?: "Could not read the selected file"}")
            return
        }
        runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            AlertDialog.Builder(this)
                .setTitle("Load app HTML?")
                .setMessage("$filename will run as MindNote. Only load a file you trust. MindNote will reload, so save any open map first.")
                .setNegativeButton("Cancel", null)
                .setPositiveButton("Load") { _, _ -> installAppHtml(bytes) }
                .show()
        }
    }

    private fun installAppHtml(bytes: ByteArray) {
        importingJmm = true
        Thread {
            val result = runCatching {
                val output = appHtmlOverride.startWrite()
                try {
                    output.write(bytes)
                    appHtmlOverride.finishWrite(output)
                } catch (e: IOException) {
                    appHtmlOverride.failWrite(output)
                    throw e
                }
            }
            runOnUiThread {
                importingJmm = false
                if (isFinishing || isDestroyed) return@runOnUiThread
                result.onSuccess { loadAppHtml() }
                    .onFailure { showMapMessage("Could not store the selected app HTML") }
            }
        }.start()
    }

    private fun importPendingJmm() {
        val uri = pendingJmm ?: return
        if (!bundledPageReady || importingJmm || attachmentEdit != null || isFinishing || isDestroyed) return
        importingJmm = true
        val fromPicker = pendingJmmFromPicker
        pendingJmm = null
        val view = webView
        Thread {
            try {
                val filename = runCatching { displayName(uri) }.getOrNull() ?: "Untitled.jmm"
                if (fromPicker && filename.substringAfterLast('.', "").lowercase() in listOf("html", "htm")) {
                    offerAppHtmlUpdate(uri, filename)
                    return@Thread
                }
                if (!fromPicker && !filename.endsWith(".jmm", ignoreCase = true) && contentResolver.getType(uri) != JMM_MIME) {
                    throw IOException("Select a JMM map")
                }
                evaluateBundledJavascript(view, "window.MindMap.beginNativeJmm()")
                transferPickedFile(view, uri, MAX_JMM_BYTES, "JMM file exceeds the size limit", "appendNativeJmmChunk")
                val metadata = JSONObject(evaluateBundledJavascript(view,
                    "window.MindMap.stageNativeJmm(${JSONObject.quote(filename)})"))
                if (metadata.has("error")) throw IOException(metadata.getString("error"))
                val id = documentId(metadata.optString("documentId"))
                val layout = id?.let(::storedJmmLayout) ?: "null"
                if (evaluateBundledJavascript(view, "window.MindMap.importNativeLibraryMap($layout)") != "true") {
                    throw IOException("Could not import the map")
                }
            } catch (e: Exception) {
                runOnUiThread {
                    if (!isDestroyed && view.url?.substringBefore('#') == BUNDLED_URL) {
                        view.evaluateJavascript("window.MindMap.clearNativeJmm()", null)
                        view.evaluateJavascript("window.MindMap.mapLibraryImportFailed(${JSONObject.quote(e.message ?: "Unknown error")})", null)
                        showMapMessage("Could not import JMM: ${e.message ?: "Unknown error"}")
                    }
                }
            } finally {
                runOnUiThread {
                    importingJmm = false
                    importPendingJmm()
                }
            }
        }.start()
    }

    private fun evaluateBundledJavascript(view: WebView, script: String, page: Int? = null): String {
        val result = CompletableFuture<String>()
        runOnUiThread {
            if (isFinishing || isDestroyed || view.url?.substringBefore('#') != BUNDLED_URL ||
                (page != null && page != recoveryPage)) {
                result.completeExceptionally(IOException("The editor is unavailable"))
            } else {
                view.evaluateJavascript(script) { result.complete(it) }
            }
        }
        return result.get(30, TimeUnit.SECONDS)
    }

    private fun writeEditorFile(view: WebView, output: OutputStream, size: Long, readChunk: String,
                                page: Int? = null, firstChunk: String? = null) {
        var offset = 0L
        while (offset < size) {
            val encoded = if (offset == 0L && firstChunk != null) firstChunk else {
                val result = evaluateBundledJavascript(view, "window.MindMap.$readChunk($offset)", page)
                JSONTokener(result).nextValue() as? String ?: throw IOException("Missing file data")
            }
            val bytes = Base64.decode(encoded, Base64.NO_WRAP)
            if (bytes.size.toLong() != minOf(TRANSFER_CHUNK_BYTES.toLong(), size - offset)) {
                throw IOException("Incomplete file data")
            }
            output.write(bytes)
            offset += bytes.size
        }
    }

    private fun newAttachmentCopy(filename: String, destination: ExportDestination): File {
        val directory = File(cacheDir, if (destination == ExportDestination.EDIT) ATTACHMENT_EDIT_CACHE else ATTACHMENT_PREVIEW_CACHE)
        if (!directory.isDirectory && !directory.mkdirs()) throw IOException("Could not prepare the attachment cache")
        val cutoff = System.currentTimeMillis() - TimeUnit.DAYS.toMillis(1)
        directory.listFiles()?.forEach { copy ->
            if (copy.isFile && copy.lastModified() < cutoff) copy.delete()
        }
        val extension = filename.substringAfterLast('.', "").lowercase()
        val suffix = if (extension.matches(Regex("[a-z0-9]{1,10}"))) ".$extension" else ".bin"
        return File.createTempFile("attachment-", suffix, directory)
    }

    private fun attachmentUri(file: File, filename: String): Uri =
        FileProvider.getUriForFile(this, "$packageName.attachments", file, filename)

    private fun attachmentIntent(action: String, uri: Uri, filename: String, mimeType: String, grants: Int): Intent =
        Intent(action).apply {
            setDataAndType(uri, if (mimeType == "application/octet-stream") contentResolver.getType(uri) ?: mimeType else mimeType)
            clipData = ClipData.newRawUri(filename, uri)
            addFlags(grants)
        }

    private fun openAttachment(file: File, filename: String, mimeType: String) {
        try {
            val uri = attachmentUri(file, filename)
            startActivity(attachmentIntent(Intent.ACTION_VIEW, uri, filename, mimeType, Intent.FLAG_GRANT_READ_URI_PERMISSION))
        } catch (e: ActivityNotFoundException) {
            file.delete()
            showMapMessage("No app can open this attachment. You can still save it.")
        } catch (e: RuntimeException) {
            file.delete()
            android.util.Log.w("MindNote", "Could not hand the attachment to a viewer", e)
            showMapMessage("Could not open the attachment")
        }
    }

    private fun shareExport(file: File, filename: String, mimeType: String) {
        try {
            val uri = attachmentUri(file, filename)
            val intent = Intent(Intent.ACTION_SEND).apply {
                type = mimeType
                putExtra(Intent.EXTRA_STREAM, uri)
                clipData = ClipData.newRawUri(filename, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            val title = if (mimeType == JMM_MIME) "Share JMM archive" else "Share $filename"
            startActivity(Intent.createChooser(intent, title))
        } catch (e: RuntimeException) {
            file.delete()
            showMapMessage("Could not share this file. You can still save it.")
        }
    }

    private fun attachmentEditInProgress(): Boolean {
        if (attachmentEdit == null) return false
        showMapMessage(if (attachmentEditorClosed) "MindNote is applying the edited attachment" else "Close the attachment in your editor to return its edits to MindNote")
        return true
    }

    private fun attachmentDigest(file: File): ByteArray {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(TRANSFER_CHUNK_BYTES)
            var remaining = MAX_ATTACHMENT_BYTES
            while (true) {
                val count = input.read(buffer)
                if (count == -1) break
                remaining -= count
                if (remaining < 0) throw IOException("Attachments can be up to 32 MiB")
                digest.update(buffer, 0, count)
            }
        }
        return digest.digest()
    }

    private fun clearAttachmentEdit() {
        attachmentEdit = null
        attachmentEditorClosed = false
        applyingAttachmentEdit = false
        if (!isDestroyed && webView.url?.substringBefore('#') == BUNDLED_URL) {
            webView.evaluateJavascript("window.MindMap.clearNativeAttachmentEdit()", null)
        }
        importPendingJmm()
    }

    private fun openAttachmentEditor(edit: AttachmentEdit) {
        attachmentEdit = edit
        attachmentEditorClosed = false
        try {
            val uri = attachmentUri(edit.file, edit.filename)
            attachmentEditor.launch(attachmentIntent(Intent.ACTION_EDIT, uri, edit.filename, edit.mimeType, EDIT_GRANTS))
        } catch (e: RuntimeException) {
            clearAttachmentEdit()
            edit.file.delete()
            if (e !is ActivityNotFoundException) android.util.Log.w("MindNote", "Could not launch the attachment editor", e)
            showMapMessage(if (e is ActivityNotFoundException) "No installed app can edit this attachment" else "Could not open the attachment for editing")
        }
    }

    private fun applyAttachmentEdit() {
        val edit = attachmentEdit ?: return
        if (!attachmentEditorClosed || !bundledPageReady || applyingAttachmentEdit || isFinishing || isDestroyed) return
        applyingAttachmentEdit = true
        Thread {
            try {
                val uri = attachmentUri(edit.file, edit.filename)
                revokeUriPermission(uri, EDIT_GRANTS)
                val changed = !attachmentDigest(edit.file).contentEquals(edit.originalDigest)
                if (changed) {
                    transferToEditor(webView, edit.file.inputStream(), MAX_ATTACHMENT_BYTES,
                        "Attachments can be up to 32 MiB", "appendNativeAttachmentEditChunk")
                    val result = JSONObject(evaluateBundledJavascript(webView, "window.MindMap.finishNativeAttachmentEdit()"))
                    if (result.has("error")) throw IOException(result.getString("error"))
                    if (!result.optBoolean("updated")) throw IOException("The attachment could not be updated")
                }
                runOnUiThread {
                    if (isDestroyed) return@runOnUiThread
                    clearAttachmentEdit()
                    edit.file.delete()
                    showMapMessage(if (changed) "Attachment updated. Save the JMM to keep the changes." else "No changes were saved to the attachment")
                }
            } catch (e: Exception) {
                android.util.Log.w("MindNote", "Could not apply the edited attachment", e)
                runOnUiThread {
                    if (isDestroyed) return@runOnUiThread
                    clearAttachmentEdit()
                    if (edit.file.isFile) offerEditedCopy(edit)
                    else showMapMessage("The edited attachment is unavailable")
                }
            }
        }.start()
    }

    private fun offerEditedCopy(edit: AttachmentEdit) {
        if (isFinishing) return
        AlertDialog.Builder(this)
            .setTitle("Could not update the map attachment")
            .setMessage("Save a separate copy to keep your edits.")
            .setPositiveButton("Save a copy") { _, _ ->
                if (preparingExport || pendingExport != null) return@setPositiveButton
                preparingExport = true
                Thread {
                    var snapshot: File? = null
                    val copy = runCatching {
                        File.createTempFile("mindnote-", ".part", cacheDir).also { file ->
                            snapshot = file
                            edit.file.copyTo(file, overwrite = true)
                        }
                    }
                    if (copy.isFailure) snapshot?.delete()
                    runOnUiThread {
                        preparingExport = false
                        copy.onSuccess { file ->
                            if (isFinishing || isDestroyed) file.delete() else launchSaveExport(file, edit.filename, edit.mimeType)
                        }.onFailure { showMapMessage("Could not prepare the edited copy") }
                    }
                }.start()
            }
            .setNegativeButton("Close", null)
            .show()
    }

    private fun launchSaveExport(file: File, filename: String, mimeType: String) {
        pendingExport = file
        try {
            createExport.launch(Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = mimeType
                putExtra(Intent.EXTRA_TITLE, filename)
            })
        } catch (e: ActivityNotFoundException) {
            pendingExport = null
            file.delete()
            showMapMessage("No document picker is available")
        }
    }

    private fun sendPdfPreview(view: WebView, request: Long, jpeg: String?) {
        if (!isDestroyed && view.url?.substringBefore('#') == BUNDLED_URL) {
            val result = jpeg?.let { JSONObject.quote(it) } ?: "null"
            view.evaluateJavascript("window.MindMap.finishPdfPreview($request, $result)", null)
        }
    }

    private fun pdfThumbnail(file: File): String {
        val descriptor = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
        val renderer = try {
            PdfRenderer(descriptor)
        } catch (e: Exception) {
            descriptor.close()
            throw e
        }
        renderer.use { pdf ->
            if (pdf.pageCount < 1) throw IOException("The PDF has no pages")
            pdf.openPage(0).use { page ->
                val scale = 640.0 / maxOf(page.width, page.height)
                val width = (page.width * scale).roundToInt().coerceAtLeast(1)
                val height = (page.height * scale).roundToInt().coerceAtLeast(1)
                val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
                try {
                    bitmap.eraseColor(Color.WHITE)
                    page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                    val buffer = ByteArrayOutputStream()
                    if (!bitmap.compress(Bitmap.CompressFormat.JPEG, 80, buffer)) throw IOException("Could not draw the PDF")
                    return Base64.encodeToString(buffer.toByteArray(), Base64.NO_WRAP)
                } finally {
                    bitmap.recycle()
                }
            }
        }
    }

    private fun prepareExport(view: WebView, script: String, destination: ExportDestination = ExportDestination.SAVE, previewRequest: Long? = null) {
        if (preparingExport || pendingExport != null || pickingJmm || importingJmm || importingAttachment ||
                fileCallback != null || attachmentEditInProgress()) {
            if (previewRequest != null) sendPdfPreview(view, previewRequest, null)
            return
        }
        preparingExport = true
        Thread {
            var snapshot: File? = null
            try {
                val payload = JSONObject(evaluateBundledJavascript(view, script))
                val filename = payload.getString("filename")
                val mimeType = payload.getString("mimeType")
                if (destination == ExportDestination.SHARE_JMM && mimeType != JMM_MIME) throw IOException("The file is not a JMM archive")
                if (destination == ExportDestination.SHARE && mimeType !in setOf(
                        "application/pdf", "application/zip", "text/html", "text/plain", "text/markdown", "application/x-tex"
                    )) throw IOException("Unsupported export type")
                if (previewRequest != null && mimeType != "application/pdf") throw IOException("The attachment is not a PDF")
                val size = payload.getLong("size")
                if (size !in 0L..MAX_JMM_BYTES.toLong()) throw IOException("File exceeds the size limit")
                val file = if (destination == ExportDestination.SAVE) File.createTempFile("mindnote-", ".part", cacheDir)
                    else newAttachmentCopy(filename, destination)
                snapshot = file
                file.outputStream().buffered().use { output ->
                    writeEditorFile(view, output, size, "readNativeExportChunk")
                }
                evaluateBundledJavascript(view, "window.MindMap.clearNativeExport()")
                val edit = if (destination == ExportDestination.EDIT) AttachmentEdit(file, filename, mimeType, attachmentDigest(file)) else null
                val thumbnail = if (previewRequest != null) pdfThumbnail(file) else null
                runOnUiThread {
                    preparingExport = false
                    if (isFinishing || isDestroyed || view.url?.substringBefore('#') != BUNDLED_URL) {
                        file.delete()
                        return@runOnUiThread
                    }
                    when {
                        previewRequest != null -> {
                            file.delete()
                            sendPdfPreview(view, previewRequest, thumbnail)
                        }
                        edit != null -> openAttachmentEditor(edit)
                        destination == ExportDestination.VIEW -> openAttachment(file, filename, mimeType)
                        destination == ExportDestination.SHARE || destination == ExportDestination.SHARE_JMM ->
                            shareExport(file, filename, mimeType)
                        else -> launchSaveExport(file, filename, mimeType)
                    }
                }
            } catch (e: Exception) {
                snapshot?.delete()
                runOnUiThread {
                    preparingExport = false
                    if (!isDestroyed && view.url?.substringBefore('#') == BUNDLED_URL) {
                        view.evaluateJavascript("window.MindMap.clearNativeExport()", null)
                        if (destination == ExportDestination.EDIT) clearAttachmentEdit()
                    }
                    android.util.Log.w("MindNote", "Could not prepare export", e)
                    if (previewRequest != null) sendPdfPreview(view, previewRequest, null)
                    else showMapMessage(when (destination) {
                        ExportDestination.SAVE -> "Could not prepare the file"
                        ExportDestination.SHARE, ExportDestination.SHARE_JMM -> "Could not share this file"
                        else -> "Could not open the attachment"
                    })
                }
            }
        }.start()
    }

    override fun onDestroy() {
        recoveryHandler.removeCallbacks(recoveryTask)
        completeFileOpen(null)
        super.onDestroy()
    }

    private fun showMapMessage(message: String) {
        runOnUiThread {
            if (!isDestroyed) Toast.makeText(this, message, Toast.LENGTH_LONG).show()
        }
    }

}
