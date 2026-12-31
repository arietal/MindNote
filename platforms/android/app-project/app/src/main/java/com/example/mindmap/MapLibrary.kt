package com.example.mindmap

import android.util.AtomicFile
import org.json.JSONArray
import org.json.JSONObject
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream

/** Stores catalog metadata and each map's JMM archive together in a single atomic record. */
internal class MapLibrary(private val directory: File) {
    companion object {
        private val lock = Any()
        private val uuid = Regex("[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
        private const val MaxMetadataBytes = 128 * 1024
    }

    private val folders = AtomicFile(File(directory, "folders.json"))

    private fun mapFile(id: String): AtomicFile {
        require(uuid.matches(id))
        return AtomicFile(File(directory, "$id.map"))
    }

    private fun driveBases(id: String): List<AtomicFile> {
        require(uuid.matches(id))
        return listOf(AtomicFile(File(directory, "$id.drive-base")), AtomicFile(File(directory, "$id.drive-next")))
    }

    private fun matchesDriveBase(saved: JSONObject, requested: JSONObject): Boolean =
        saved.optString("account") == requested.optString("account") &&
            saved.optString("id") == requested.optString("id") &&
            (!requested.has("version") || saved.optString("version") == requested.optString("version"))

    fun readDriveBase(id: String, binding: JSONObject, copy: (InputStream) -> Unit): Boolean = synchronized(lock) {
        driveBases(id).any { file ->
            val stream = try { DataInputStream(file.openRead()) } catch (_: FileNotFoundException) { return@any false }
            stream.use { input ->
                if (!matchesDriveBase(metadata(input), binding)) return@use false
                copy(input)
                true
            }
        }
    }

    fun writeDriveBase(id: String, binding: JSONObject, preserve: JSONObject?, write: (OutputStream) -> Unit) = synchronized(lock) {
        val files = driveBases(id)
        val keepFirst = preserve != null && try {
            DataInputStream(files[0].openRead()).use { matchesDriveBase(metadata(it), preserve) }
        } catch (_: FileNotFoundException) { false }
        writeRecord(files[if (keepFirst) 1 else 0], binding, write)
    }

    private fun metadata(input: DataInputStream): JSONObject {
        val size = input.readInt()
        if (size !in 1..MaxMetadataBytes) throw IOException("Invalid map library record")
        return JSONObject(ByteArray(size).also { input.readFully(it) }.decodeToString())
    }

    private fun readFolders(): JSONArray =
        try { JSONArray(folders.readFully().decodeToString()) }
        catch (_: FileNotFoundException) { JSONArray() }

    fun catalog(): JSONObject = synchronized(lock) {
        val maps = JSONArray()
        directory.listFiles { file -> file.name.endsWith(".map") && uuid.matches(file.name.removeSuffix(".map")) }
            ?.forEach { file ->
                try {
                    DataInputStream(AtomicFile(file).openRead()).use { maps.put(metadata(it)) }
                } catch (error: Exception) {
                    android.util.Log.w("MindNote", "Could not read a map library record", error)
                }
            }
        JSONObject().put("maps", maps).put("folders", readFolders())
    }

    fun read(id: String, copy: (InputStream) -> Unit) = synchronized(lock) {
        DataInputStream(mapFile(id).openRead()).use {
            metadata(it)
            copy(it)
        }
    }

    fun updatedAt(id: String): Long = synchronized(lock) {
        try { DataInputStream(mapFile(id).openRead()).use { metadata(it).optLong("updatedAt") } }
        catch (_: FileNotFoundException) { 0L }
    }

    fun save(id: String, changes: JSONObject, writeMap: ((OutputStream) -> Unit)?): JSONObject = synchronized(lock) {
        val file = mapFile(id)
        val previous = try { DataInputStream(file.openRead()) } catch (_: FileNotFoundException) { null }
        previous.use { input ->
            if (input == null && writeMap == null) throw IOException("Map was not found")
            val entry = input?.let(::metadata) ?: JSONObject().put("id", id)
            val drive = entry.optJSONObject("drive")
            if (input != null && writeMap != null && !changes.has("drive") && drive != null &&
                entry.optString("store") == "drive" && entry.optString("revision") == drive.optString("revision")) {
                writeDriveBase(id, drive, null) { input.copyTo(it) }
            }
            for (key in listOf("name", "folderId", "tags", "updatedAt", "thumbnail", "store", "revision", "drive")) {
                if (changes.has(key)) entry.put(key, changes.get(key))
            }
            writeRecord(file, entry) { record ->
                if (writeMap != null) writeMap(record) else input!!.copyTo(record)
            }
            if (changes.optString("store") == "local") driveBases(id).forEach { it.delete() }
            entry
        }
    }

    private fun writeRecord(file: AtomicFile, entry: JSONObject, write: (OutputStream) -> Unit) {
        val header = entry.toString().encodeToByteArray()
        if (header.size > MaxMetadataBytes) throw IOException("Map details are too large")
        atomicWrite(file) { output ->
            val record = DataOutputStream(output)
            record.writeInt(header.size)
            record.write(header)
            write(record)
        }
    }

    fun addFolder(folder: JSONObject) = synchronized(lock) {
        require(uuid.matches(folder.getString("id")))
        val list = readFolders()
        list.put(folder)
        atomicWrite(folders) { it.write(list.toString().encodeToByteArray()) }
    }

    private fun atomicWrite(file: AtomicFile, write: (OutputStream) -> Unit) {
        val output = file.startWrite()
        try {
            write(output)
            file.finishWrite(output)
        } catch (error: Exception) {
            file.failWrite(output)
            throw error
        }
    }
}
