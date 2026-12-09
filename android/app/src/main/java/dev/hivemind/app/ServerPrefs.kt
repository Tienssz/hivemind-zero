package dev.hivemind.app

import android.content.Context

object ServerPrefs {
    private const val PREF_NAME = "hivemind_server"
    private const val KEY_LAN = "lan_url"
    private const val KEY_REMOTE = "remote_url"

    fun getLanUrl(context: Context): String {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        val raw = prefs.getString(KEY_LAN, null)?.trim()
        return if (!raw.isNullOrEmpty()) raw.trimEnd('/') else BuildConfig.DEFAULT_LAN_URL.trimEnd('/')
    }

    fun getRemoteUrl(context: Context): String {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        return prefs.getString(KEY_REMOTE, "")?.trim()?.trimEnd('/') ?: ""
    }

    fun save(context: Context, lanUrl: String, remoteUrl: String) {
        val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
        prefs.edit()
            .putString(KEY_LAN, lanUrl.trim().trimEnd('/'))
            .putString(KEY_REMOTE, remoteUrl.trim().trimEnd('/'))
            .apply()
    }
}
