package dev.hivemind.app

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors

class HivemindWidgetProvider : AppWidgetProvider() {

    private val io = Executors.newSingleThreadExecutor()

    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        val base = ServerPrefs.getLanUrl(context)
        val remote = ServerPrefs.getRemoteUrl(context)
        for (appWidgetId in ids) {
            io.execute {
                val views = RemoteViews(context.packageName, R.layout.widget_hivemind)
                val launch = PendingIntent.getActivity(
                    context,
                    0,
                    Intent(context, MainActivity::class.java),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
                views.setOnClickPendingIntent(R.id.widgetRoot, launch)
                try {
                    val active = fetchSummary(base) ?: if (remote.isNotBlank()) fetchSummary(remote) else null
                    if (active != null) {
                        views.setTextViewText(R.id.widgetPrimary, active.first)
                        views.setTextViewText(R.id.widgetSecondary, active.second)
                        views.setTextViewText(
                            R.id.widgetUpdated,
                            SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date())
                        )
                    } else {
                        views.setTextViewText(R.id.widgetPrimary, "Hivemind unreachable")
                        views.setTextViewText(R.id.widgetSecondary, "Tap to reconnect")
                    }
                } catch (_: Exception) {
                    views.setTextViewText(R.id.widgetPrimary, "Hivemind")
                    views.setTextViewText(R.id.widgetSecondary, "Tap to open")
                }
                manager.updateAppWidget(appWidgetId, views)
            }
        }
    }

    private fun fetchSummary(base: String): Pair<String, String>? {
        val stConn = (URL("$base/api/status").openConnection() as HttpURLConnection).apply {
            connectTimeout = 2000
            readTimeout = 2500
        }
        if (stConn.responseCode != 200) {
            stConn.disconnect()
            return null
        }
        val statusJson = JSONObject(stConn.inputStream.bufferedReader().readText())
        stConn.disconnect()
        val svcs = statusJson.optJSONArray("services")
        var ok = 0
        val total = svcs?.length() ?: 0
        if (svcs != null) {
            for (i in 0 until svcs.length()) {
                if (svcs.getJSONObject(i).optBoolean("ok", false)) ok++
            }
        }
        val watts = statusJson.optJSONObject("power")?.optDouble("watts", -1.0) ?: -1.0
        val wattLabel = if (watts >= 0) " · ${watts.toInt()}W" else ""

        var lightsOn = 0
        runCatching {
            val hConn = (URL("$base/api/household/hue").openConnection() as HttpURLConnection).apply {
                connectTimeout = 2000
                readTimeout = 2500
            }
            if (hConn.responseCode == 200) {
                val hue = JSONObject(hConn.inputStream.bufferedReader().readText())
                val rooms = hue.optJSONArray("rooms")
                if (rooms != null) {
                    for (i in 0 until rooms.length()) {
                        if (rooms.getJSONObject(i).optString("state") == "on") lightsOn++
                    }
                }
            }
            hConn.disconnect()
        }
        val primary = if (lightsOn > 0) "$lightsOn light rooms on" else "All rooms off"
        val secondary = "$ok/$total healthy$wattLabel"
        return primary to secondary
    }
}
