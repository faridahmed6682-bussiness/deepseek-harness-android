package com.farid.harnessagent

/** Pure logic (unit-testable, no Android/org.json). */
data class Lane(
    val id: String,
    val name: String,
    val baseUrl: String,
    val model: String,
    val priority: Int,
    val enabled: Boolean,
    val cooldownUntil: Long = 0L,
)

object LaneLogic {
    /** Presets for free/card-free OpenAI-compatible lanes. User adds own key. */
    val PRESETS = listOf(
        Triple("Groq", "https://api.groq.com/openai/v1", "llama-3.3-70b-versatile"),
        Triple("OpenRouter", "https://openrouter.ai/api/v1", "meta-llama/llama-3.3-70b-instruct:free"),
        Triple("Gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "gemini-2.5-flash"),
        Triple("Cerebras", "https://api.cerebras.ai/v1", "llama-3.3-70b"),
        Triple("Mistral", "https://api.mistral.ai/v1", "mistral-small-latest"),
    )

    fun isValidBaseUrl(url: String): Boolean {
        val u = url.trim()
        if (!u.startsWith("https://")) return false
        if (u.contains('@') || u.any { it.isWhitespace() }) return false
        val authority = u.removePrefix("https://").substringBefore('/')
        if (authority.contains(':') && !authority.endsWith(":443")) return false
        val host = authority.substringBefore(':')
        if (host.isEmpty() || host == "localhost") return false
        if (host.all { it.isDigit() || it == '.' }) return false // raw IP not allowed
        return host.contains('.')
    }

    fun maskKey(key: String): String =
        if (key.length <= 4) "****" else "****" + key.takeLast(4)

    fun activeLanes(lanes: List<Lane>, now: Long): List<Lane> =
        lanes.filter { it.enabled && it.cooldownUntil <= now }.sortedBy { it.priority }

    /** Bengali message for an HTTP status from a provider. */
    fun errorBn(status: Int): String = when (status) {
        401, 403 -> "API key ভুল বা অনুমতি নেই"
        404 -> "মডেল পাওয়া যায়নি"
        429 -> "রেট লিমিট — কিছুক্ষণ অপেক্ষা করুন"
        in 500..599 -> "প্রোভাইডারের সার্ভারে সমস্যা"
        else -> "ত্রুটি $status"
    }

    fun cooldownFor(status: Int, now: Long): Long = when (status) {
        429 -> now + 60_000
        401, 403, 404 -> now + 24 * 3600_000L
        else -> now + 30_000
    }
}
