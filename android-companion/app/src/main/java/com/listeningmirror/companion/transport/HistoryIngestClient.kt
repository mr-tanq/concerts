package com.listeningmirror.companion.transport

import com.listeningmirror.companion.logic.sync.DeviceCredential
import com.listeningmirror.companion.logic.sync.FailureKind
import com.listeningmirror.companion.logic.sync.IngestApi
import com.listeningmirror.companion.logic.sync.SyncCodec
import com.listeningmirror.companion.logic.sync.UploadResult
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL

/**
 * LDE.4b: the Listening Vault's two device endpoints. Deliberately separate
 * from the relay and its HTTP helper: a different credential, a
 * different RPC, and nothing shared but the project address and the
 * publishable key, which grant nothing on their own. HTTPS only. Responses
 * are read to the end, so connections return to the keep-alive pool.
 * Nothing here logs request or response bodies.
 */
class HistoryIngestClient(
    private val baseUrl: String = RelayConfig.PROJECT_URL,
    private val apiKey: String = RelayConfig.ANON_KEY,
) : IngestApi {
    init { require(baseUrl.startsWith("https://")) { "HTTPS only" } }

    override fun upload(credential: DeviceCredential, requestJson: String): UploadResult = try {
        val r = post(UPLOAD_RPC, requestJson)
        SyncCodec.uploadResult(r.first, r.second)
    } catch (e: Exception) {
        UploadResult.Failed(FailureKind.TRANSIENT, "network_" + e.javaClass.simpleName.take(40))
    }

    /** Returns the new device id, or null and a short failure code. */
    fun pair(code: String, tokenSha256Hex: String): Pair<String?, String?> = try {
        val r = post(PAIR_RPC, SyncCodec.pairRequest(code, tokenSha256Hex))
        SyncCodec.pairResult(r.first, r.second)
    } catch (e: Exception) {
        null to "network_" + e.javaClass.simpleName.take(40)
    }

    private fun post(path: String, json: String): Pair<Int, String?> {
        var conn: HttpURLConnection? = null
        try {
            conn = (URL(baseUrl + path).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 15_000
                readTimeout = 30_000
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
                setRequestProperty("apikey", apiKey)
                setRequestProperty("Authorization", "Bearer $apiKey")
            }
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { it.write(json) }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            // Bounded read: an answer to 100 plays is a few KB.
            val body = stream?.bufferedReader(Charsets.UTF_8)?.use { r ->
                val buf = CharArray(8192); val sb = StringBuilder()
                while (true) { val n = r.read(buf); if (n < 0) break; if (sb.length < MAX_BODY) sb.append(buf, 0, n) }
                sb.toString()
            }
            return code to body
        } catch (e: Exception) {
            conn?.disconnect()
            throw e
        }
    }

    companion object {
        const val PAIR_RPC = "/rest/v1/rpc/lde_device_pair"
        const val UPLOAD_RPC = "/rest/v1/rpc/lde_device_upload"
        private const val MAX_BODY = 256 * 1024
    }
}
