package com.listeningmirror.companion.transport

import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL

/**
 * One JSON POST to the relay project, reusing connections.
 *
 * Battery: the previous code called disconnect() after every request, which
 * closes the socket, so each 20 s heartbeat and each 3 s control poll paid
 * a new TCP + TLS handshake (extra radio time and CPU). Here the response
 * body (or error body) is read to the end and closed instead, which returns
 * the connection to the platform's keep-alive pool. disconnect() is used
 * only after an exception, when the connection state is unknown. Same
 * requests, same headers, same timeouts.
 */
internal object RelayHttp {
    data class Response(val code: Int, val body: String?)

    fun postJson(path: String, json: String): Response {
        var conn: HttpURLConnection? = null
        try {
            conn = (URL(RelayConfig.PROJECT_URL + path).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 10_000
                readTimeout = 10_000
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
                setRequestProperty("apikey", RelayConfig.ANON_KEY)
                setRequestProperty("Authorization", "Bearer " + RelayConfig.ANON_KEY)
            }
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { it.write(json) }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }
            return Response(code, if (code in 200..299) body else null)
        } catch (e: Exception) {
            conn?.disconnect()
            throw e
        }
    }
}
