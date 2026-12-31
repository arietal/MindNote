package com.example.mindmap

import android.Manifest
import android.content.ContentProviderOperation
import android.content.ContentUris
import android.content.Context
import android.content.pm.PackageManager
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import android.provider.CalendarContract.Instances
import android.provider.CalendarContract.Reminders
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.AuthorizationResult
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.api.Scope
import com.google.android.gms.tasks.Tasks
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.TimeUnit

internal class CalendarIntegration(private val context: Context) {
    companion object {
        val systemPermissions = arrayOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR)
        private const val GOOGLE_SCOPE = "https://www.googleapis.com/auth/calendar.readonly"
        private const val MIN_DATE = -62135596800000L
        private const val MAX_DATE = 253402300799999L
        private const val UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
        private val eventKeyPattern = Regex("$UUID/$UUID")
        private val googleEventPath = Regex("/calendar/v3/calendars/(?:[A-Za-z0-9_.!~*'()-]|%[0-9a-fA-F]{2}){1,1800}/events")
    }

    private val resolver get() = context.contentResolver
    private val eventMarker get() = "mindnote://calendar/${context.packageName}/"
    @Volatile private var googleToken: String? = null

    fun googleAuthorizationRequest(): AuthorizationRequest = AuthorizationRequest.builder()
        .setRequestedScopes(listOf(Scope(GOOGLE_SCOPE))).setOptOutIncludingGrantedScopes(true).build()

    fun acceptGoogleAuthorization(result: AuthorizationResult): Boolean {
        googleToken = result.accessToken?.takeIf { GOOGLE_SCOPE in result.grantedScopes }
        return googleToken != null
    }

    fun googleRequest(path: String, readJson: (InputStream, Int) -> JSONObject): JSONObject {
        val endpoint = path.substringBefore('?')
        if (path.length > 16384 || '#' in path || path.any { it.isISOControl() } ||
            (endpoint != "/calendar/v3/users/me/calendarList" && !googleEventPath.matches(endpoint)) ||
            "%2e" in endpoint.lowercase() || "%2f" in endpoint.lowercase()) {
            throw IOException("Invalid Google Calendar request")
        }
        val token = googleToken ?: run {
            val result = runCatching {
                Tasks.await(Identity.getAuthorizationClient(context).authorize(googleAuthorizationRequest()), 20, TimeUnit.SECONDS)
            }.getOrNull()
            if (result == null || !acceptGoogleAuthorization(result)) throw IOException("Reconnect Google Calendar to refresh events.")
            googleToken ?: throw IOException("Google Calendar access was not granted.")
        }
        val connection = URL("https://www.googleapis.com$path").openConnection() as HttpURLConnection
        try {
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 15000
            connection.readTimeout = 25000
            connection.setRequestProperty("Authorization", "Bearer $token")
            val status = connection.responseCode
            if (status == 401) googleToken = null
            return if (status in 200..299) JSONObject().put("data", readJson(connection.inputStream, 4 * 1024 * 1024))
            else JSONObject().put("status", status).put("googleError", runCatching {
                connection.errorStream?.let { readJson(it, 32 * 1024).optJSONObject("error") }
            }.getOrNull() ?: JSONObject.NULL)
        } finally {
            connection.disconnect()
        }
    }

    fun hasSystemAccess(): Boolean = systemPermissions.all { context.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

    private fun requireSystemAccess() {
        if (!hasSystemAccess()) throw IOException("Allow calendar access in Android to sync events and reminders.")
    }

    fun systemCalendars(): JSONObject {
        requireSystemAccess()
        val calendars = JSONArray()
        val columns = arrayOf(Calendars._ID, Calendars.CALENDAR_DISPLAY_NAME, Calendars.ACCOUNT_NAME,
            Calendars.CALENDAR_ACCESS_LEVEL, Calendars.IS_PRIMARY)
        resolver.query(Calendars.CONTENT_URI, columns, null, null, Calendars.CALENDAR_DISPLAY_NAME)?.use { cursor ->
            while (cursor.moveToNext()) {
                val name = cursor.getString(1).orEmpty().ifBlank { "Android calendar" }
                val account = cursor.getString(2).orEmpty()
                calendars.put(JSONObject().put("id", cursor.getLong(0).toString())
                    .put("label", if (account.isBlank() || account == name) name else "$name · $account")
                    .put("writable", cursor.getInt(3) >= Calendars.CAL_ACCESS_CONTRIBUTOR)
                    .put("primary", cursor.getInt(4) == 1))
            }
        } ?: throw IOException("Could not read Android calendars.")
        return JSONObject().put("calendars", calendars)
    }

    fun systemEvents(request: JSONObject): JSONObject {
        requireSystemAccess()
        val start = request.getLong("start")
        val end = request.getLong("end")
        val requested = request.getJSONArray("ids")
        if (start !in MIN_DATE..MAX_DATE || end !in MIN_DATE..MAX_DATE || end - start !in 1L..(40L * 86400000L) ||
            requested.length() !in 1..250) throw IOException("Invalid calendar date range")
        val ids = Array(requested.length()) { index -> platformId(requested.getString(index)).toString() }
        val uri = Instances.CONTENT_URI.buildUpon().apply {
            ContentUris.appendId(this, start)
            ContentUris.appendId(this, end)
        }.build()
        val columns = arrayOf(Instances.EVENT_ID, Events.CALENDAR_ID, Instances.BEGIN, Instances.END, Events.ALL_DAY,
            Events.TITLE, Events.EVENT_LOCATION, Events.DESCRIPTION, Events.CUSTOM_APP_PACKAGE, Events.CUSTOM_APP_URI)
        val utcDate = SimpleDateFormat("yyyy-MM-dd", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }
        val events = JSONArray()
        resolver.query(uri, columns, "${Events.CALENDAR_ID} IN (${ids.joinToString(",") { "?" }})", ids, Instances.BEGIN)?.use { cursor ->
            while (cursor.moveToNext()) {
                if (events.length() >= 5000) throw IOException("This month has too many Android events. Choose fewer calendars.")
                val begin = cursor.getLong(2)
                val finish = cursor.getLong(3)
                if (finish <= begin) continue
                val day = cursor.getInt(4) == 1
                val linked = cursor.getString(9)?.takeIf { cursor.getString(8) == context.packageName && it.startsWith(eventMarker) }
                    ?.removePrefix(eventMarker)?.takeIf(eventKeyPattern::matches)
                val item = JSONObject().put("id", "${cursor.getLong(0)}:$begin").put("calendarId", cursor.getLong(1).toString())
                    .put("start", if (day) utcDate.format(Date(begin)) else begin)
                    .put("end", if (day) utcDate.format(Date(finish)) else finish).put("allDay", day)
                    .put("title", cursor.getString(5).orEmpty().take(200).ifBlank { "Busy" })
                    .put("location", cursor.getString(6).orEmpty().take(250)).put("notes", cursor.getString(7).orEmpty().take(4000))
                if (linked != null) item.put("link", linked).put("reminder", reminderFor(cursor.getLong(0)) ?: JSONObject.NULL)
                events.put(item)
            }
        } ?: throw IOException("Could not read Android calendar events.")
        return JSONObject().put("events", events)
    }

    private fun reminderFor(eventId: Long): Int? = resolver.query(Reminders.CONTENT_URI, arrayOf(Reminders.MINUTES),
        "${Reminders.EVENT_ID}=? AND ${Reminders.METHOD}=?", arrayOf(eventId.toString(), Reminders.METHOD_ALERT.toString()), null)
        ?.use { if (it.moveToFirst()) it.getInt(0).takeIf { value -> value >= 0 } else null }

    private fun platformId(value: String): Long = value.toLongOrNull()?.takeIf { it > 0 }
        ?: throw IOException("Invalid Android calendar")

    private data class LinkedEvent(val id: Long, val calendarId: Long)

    private fun linkedEvent(key: String): LinkedEvent? {
        if (!eventKeyPattern.matches(key)) throw IOException("Invalid event ID")
        val columns = arrayOf(Events._ID, Events.CALENDAR_ID)
        return resolver.query(Events.CONTENT_URI, columns, "${Events.CUSTOM_APP_PACKAGE}=? AND ${Events.CUSTOM_APP_URI}=? AND ${Events.DELETED}=0",
            arrayOf(context.packageName, eventMarker + key), null)?.use {
            if (!it.moveToFirst()) null else LinkedEvent(it.getLong(0), it.getLong(1))
        }
    }

    private fun requireWritable(calendarId: Long, reminder: Int?) {
        val uri = ContentUris.withAppendedId(Calendars.CONTENT_URI, calendarId)
        val columns = arrayOf(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.ALLOWED_REMINDERS, Calendars.MAX_REMINDERS)
        resolver.query(uri, columns, null, null, null)?.use {
            if (!it.moveToFirst() || it.getInt(0) < Calendars.CAL_ACCESS_CONTRIBUTOR) throw IOException("Choose a writable Android calendar.")
            val methods = it.getString(1).orEmpty()
            if (reminder != null && ((!it.isNull(2) && it.getInt(2) == 0) ||
                    (methods.isNotBlank() && Reminders.METHOD_ALERT.toString() !in methods.split(',')))) {
                throw IOException("This Android calendar does not support alert reminders.")
            }
            return
        }
        throw IOException("Android calendar is unavailable.")
    }

    fun saveSystemEvent(request: JSONObject): JSONObject {
        requireSystemAccess()
        val event = request.getJSONObject("event")
        val key = request.getString("key")
        val title = event.getString("title").trim().take(200)
        val start = request.getLong("start")
        val duration = event.getInt("duration")
        val reminder = if (event.isNull("reminder")) null else event.getInt("reminder")
        if (title.isEmpty() || start !in MIN_DATE..MAX_DATE || duration !in 1..10080 || (reminder != null && reminder !in 0..10080)) {
            throw IOException("Invalid event or reminder")
        }
        val calendarId = platformId(request.getString("calendarId"))
        requireWritable(calendarId, reminder)
        val previous = linkedEvent(key)
        val update = previous?.takeIf { it.calendarId == calendarId }
        if (previous != null && update == null) requireWritable(previous.calendarId, null)
        val edit = if (update == null) ContentProviderOperation.newInsert(Events.CONTENT_URI)
            else ContentProviderOperation.newUpdate(ContentUris.withAppendedId(Events.CONTENT_URI, update.id)).withExpectedCount(1)
        edit.withValue(Events.CALENDAR_ID, calendarId).withValue(Events.TITLE, title)
            .withValue(Events.DTSTART, start).withValue(Events.DTEND, start + duration * 60000L)
            .withValue(Events.EVENT_TIMEZONE, TimeZone.getTimeZone(request.optString("zone", "UTC")).id)
            .withValue(Events.EVENT_LOCATION, event.optString("location").take(250))
            .withValue(Events.DESCRIPTION, event.optString("notes").take(4000))
            .withValue(Events.CUSTOM_APP_PACKAGE, context.packageName).withValue(Events.CUSTOM_APP_URI, eventMarker + key)
            .withValue(Events.HAS_ALARM, if (reminder == null) 0 else 1)
        val operations = arrayListOf(edit.build())
        if (update != null) operations.add(ContentProviderOperation.newDelete(Reminders.CONTENT_URI)
            .withSelection("${Reminders.EVENT_ID}=?", arrayOf(update.id.toString())).build())
        if (reminder != null) {
            val alert = ContentProviderOperation.newInsert(Reminders.CONTENT_URI)
                .withValue(Reminders.MINUTES, reminder).withValue(Reminders.METHOD, Reminders.METHOD_ALERT)
            if (update == null) alert.withValueBackReference(Reminders.EVENT_ID, 0) else alert.withValue(Reminders.EVENT_ID, update.id)
            operations.add(alert.build())
        }
        if (update == null && previous != null) operations.add(ContentProviderOperation.newDelete(
            ContentUris.withAppendedId(Events.CONTENT_URI, previous.id)).withExpectedCount(1).build())
        resolver.applyBatch("com.android.calendar", operations)
        return JSONObject()
    }

    fun deleteSystemEvent(key: String): JSONObject {
        requireSystemAccess()
        val event = linkedEvent(key) ?: return JSONObject()
        requireWritable(event.calendarId, null)
        resolver.delete(ContentUris.withAppendedId(Events.CONTENT_URI, event.id), null, null)
        return JSONObject()
    }
}
