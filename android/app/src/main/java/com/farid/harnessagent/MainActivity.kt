package com.farid.harnessagent

import android.app.Activity
import android.app.AlertDialog
import android.graphics.Color
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.ViewGroup
import android.widget.*
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import kotlin.concurrent.thread

/**
 * Harness Agent — Bengali UI.
 * Chat: direct mode (phone -> provider) or agent mode (phone -> plugin server).
 * API lanes: user adds base URL + key + model; keys in Keystore vault.
 */
class MainActivity : Activity() {
    private lateinit var vault: KeyVault
    private lateinit var prefs: android.content.SharedPreferences
    private var lanes: MutableList<Lane> = mutableListOf()
    private val history = mutableListOf<Pair<String, String>>() // role, content

    private lateinit var root: LinearLayout
    private lateinit var chatView: TextView
    private lateinit var chatScroll: ScrollView
    private lateinit var input: EditText
    private lateinit var status: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        vault = KeyVault(this)
        prefs = getSharedPreferences("harness", MODE_PRIVATE)
        loadLanes()
        showChat()
    }

    // ---------- storage ----------
    private fun loadLanes() {
        lanes.clear()
        val raw = prefs.getString("lanes", "[]") ?: "[]"
        val arr = try { JSONArray(raw) } catch (e: Exception) { JSONArray() }
        for (i in 0 until arr.length()) {
            val o = arr.getJSONObject(i)
            lanes.add(Lane(o.getString("id"), o.getString("name"), o.getString("baseUrl"),
                o.getString("model"), o.optInt("priority", i), o.optBoolean("enabled", true),
                o.optLong("cooldownUntil", 0)))
        }
    }

    private fun saveLanes() {
        val arr = JSONArray()
        lanes.forEach { l ->
            arr.put(JSONObject().put("id", l.id).put("name", l.name).put("baseUrl", l.baseUrl)
                .put("model", l.model).put("priority", l.priority).put("enabled", l.enabled)
                .put("cooldownUntil", l.cooldownUntil))
        }
        prefs.edit().putString("lanes", arr.toString()).apply()
    }

    // ---------- UI helpers ----------
    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()
    private fun btn(text: String, onClick: () -> Unit) = Button(this).apply {
        this.text = text; setOnClickListener { onClick() }
    }
    private fun label(text: String, size: Float = 16f) = TextView(this).apply {
        this.text = text; textSize = size; setPadding(dp(8), dp(6), dp(8), dp(6))
    }
    private fun field(hint: String, value: String = "", password: Boolean = false) = EditText(this).apply {
        this.hint = hint; setText(value)
        setTextColor(Color.WHITE); setHintTextColor(Color.parseColor("#8AA393"))
        if (password) inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
    }
    private fun screen(title: String): LinearLayout {
        root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#0B1410"))
            setPadding(dp(12), dp(36), dp(12), dp(24))
        }
        val head = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        head.addView(label(title, 20f).apply { setTextColor(Color.WHITE); layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f) })
        head.addView(btn("চ্যাট") { showChat() })
        head.addView(btn("লেন") { showLanes() })
        head.addView(btn("সেটিংস") { showSettings() })
        root.addView(head)
        setContentView(root)
        return root
    }

    // ---------- chat ----------
    private fun showChat() {
        val root = screen("Harness Agent")
        status = label(if (lanes.isEmpty()) "আগে ‘লেন’ থেকে API যোগ করুন" else "প্রস্তুত", 13f)
            .apply { setTextColor(Color.parseColor("#9FD8B4")) }
        root.addView(status)
        chatView = label("", 16f).apply { setTextColor(Color.WHITE) }
        chatScroll = ScrollView(this).apply {
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f)
            addView(chatView)
        }
        root.addView(chatScroll)
        renderHistory()
        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        input = field("বার্তা লিখুন…").apply {
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        row.addView(input)
        row.addView(btn("পাঠান") { send() })
        root.addView(row)
    }

    private fun renderHistory() {
        chatView.text = history.joinToString("\n\n") { (role, content) ->
            (if (role == "user") "আপনি: " else "এজেন্ট: ") + content
        }
        chatScroll.post { chatScroll.fullScroll(ScrollView.FOCUS_DOWN) }
    }

    @Volatile private var sending = false
    private fun send() {
        if (sending) { toast("আগের উত্তর আসছে…"); return }
        val text = input.text.toString().trim()
        if (text.isEmpty()) return
        if (lanes.none { it.enabled && vault.has(it.id) }) {
            toast("আগে লেনে API key যোগ করুন"); return
        }
        sending = true
        input.setText("")
        history.add("user" to text)
        history.add("assistant" to "…")
        renderHistory()
        val serverUrl = prefs.getString("serverUrl", "") ?: ""
        thread {
            try {
                if (serverUrl.isNotBlank()) agentChat(serverUrl) else directChat()
            } catch (e: Exception) {
                runOnUiThread {
                    history[history.lastIndex] = "assistant" to "ত্রুটি: ${e.message}"
                    renderHistory()
                }
            } finally { sending = false }
        }
    }

    private fun appendDelta(delta: String) {
        runOnUiThread {
            val cur = history.last().second
            history[history.lastIndex] = "assistant" to (if (cur == "…") delta else cur + delta)
            renderHistory()
        }
    }

    private fun setStatus(s: String) = runOnUiThread { status.text = s }

    /** Direct mode: phone -> provider, lane rotation before first token. */
    private fun directChat() {
        val active = LaneLogic.activeLanes(lanes, System.currentTimeMillis())
            .filter { vault.get(it.id) != null }
        var lastError = ""
        for (lane in active) {
            var emitted = false
            try {
                setStatus("${lane.name} • ${lane.model}")
                streamProvider(lane) { delta -> emitted = true; appendDelta(delta) }
                setStatus("প্রস্তুত")
                return
            } catch (e: HttpError) {
                lastError = LaneLogic.errorBn(e.status)
                updateCooldown(lane.id, LaneLogic.cooldownFor(e.status, System.currentTimeMillis()))
                if (emitted) throw Exception(lastError)
            } catch (e: Exception) {
                lastError = e.message ?: "ত্রুটি"
                if (emitted) throw e
            }
        }
        throw Exception("সব লেন ব্যর্থ: $lastError")
    }

    private fun updateCooldown(id: String, until: Long) {
        lanes = lanes.map { if (it.id == id) it.copy(cooldownUntil = until) else it }.toMutableList()
        saveLanes()
    }

    private class HttpError(val status: Int) : Exception("HTTP $status")

    private fun streamProvider(lane: Lane, onDelta: (String) -> Unit) {
        val key = vault.get(lane.id) ?: throw Exception("key নেই")
        val url = URL(lane.baseUrl.trimEnd('/') + "/chat/completions")
        val conn = (url.openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            instanceFollowRedirects = false
            connectTimeout = 20_000; readTimeout = 120_000
            setRequestProperty("content-type", "application/json")
            setRequestProperty("authorization", "Bearer $key")
            doOutput = true
        }
        val msgs = JSONArray()
        msgs.put(JSONObject().put("role", "system")
            .put("content", "তুমি সহায়ক এজেন্ট। বাংলায় উত্তর দাও।"))
        history.dropLast(1).takeLast(30).forEach { (role, content) ->
            msgs.put(JSONObject().put("role", role).put("content", content))
        }
        val body = JSONObject().put("model", lane.model).put("stream", true).put("messages", msgs)
        conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
        if (conn.responseCode !in 200..299) throw HttpError(conn.responseCode)
        BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).useLines { lines ->
            for (line in lines) {
                val t = line.trim()
                if (!t.startsWith("data:")) continue
                val data = t.removePrefix("data:").trim()
                if (data == "[DONE]") break
                try {
                    val delta = JSONObject(data).optJSONArray("choices")
                        ?.optJSONObject(0)?.optJSONObject("delta")?.optString("content", "") ?: ""
                    if (delta.isNotEmpty()) onDelta(delta)
                } catch (_: Exception) { /* skip bad chunk */ }
            }
        }
    }

    /** Agent mode: phone -> plugin server (tools, loop). Keys sent per-request over TLS. */
    private fun agentChat(serverUrl: String) {
        setStatus("সার্ভারে পাঠানো হচ্ছে…")
        val conn = (URL(serverUrl.trimEnd('/') + "/chat").openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            instanceFollowRedirects = false
            connectTimeout = 90_000; readTimeout = 180_000
            setRequestProperty("content-type", "application/json")
            val token = vault.get("server_token")
            if (!token.isNullOrBlank()) setRequestProperty("authorization", "Bearer $token")
            doOutput = true
        }
        val laneArr = JSONArray()
        lanes.filter { it.enabled }.forEach { l ->
            val key = vault.get(l.id) ?: return@forEach
            laneArr.put(JSONObject().put("id", l.id).put("name", l.name).put("baseUrl", l.baseUrl)
                .put("apiKey", key).put("model", l.model).put("priority", l.priority)
                .put("enabled", true).put("cooldownUntil", l.cooldownUntil))
        }
        val msgs = JSONArray()
        msgs.put(JSONObject().put("role", "system").put("content", "তুমি সহায়ক এজেন্ট। বাংলায় উত্তর দাও।"))
        history.dropLast(1).takeLast(30).forEach { (role, content) ->
            msgs.put(JSONObject().put("role", role).put("content", content))
        }
        val body = JSONObject().put("messages", msgs).put("lanes", laneArr)
        conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
        if (conn.responseCode !in 200..299) throw HttpError(conn.responseCode)
        var event = ""
        BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).useLines { lines ->
            for (line in lines) {
                when {
                    line.startsWith("event:") -> event = line.removePrefix("event:").trim()
                    line.startsWith("data:") -> {
                        val data = JSONObject(line.removePrefix("data:").trim())
                        when (event) {
                            "delta" -> appendDelta(data.optString("text"))
                            "lane" -> setStatus("${data.optString("laneName")} • ${data.optString("model")}")
                            "tool_call" -> appendDelta("\n[টুল: ${data.optString("name")}]\n")
                            "lane_health" -> {
                                val until = data.optLong("cooldownUntil", 0)
                                if (until > 0) updateCooldown(data.optString("laneId"), until)
                            }
                            "error" -> appendDelta("\nত্রুটি: ${data.optString("message")}")
                        }
                    }
                }
            }
        }
        setStatus("প্রস্তুত")
    }

    // ---------- lanes ----------
    private fun showLanes() {
        val root = screen("API লেন")
        val scroll = ScrollView(this).apply {
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f)
        }
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        scroll.addView(col)
        root.addView(scroll)
        if (lanes.isEmpty()) col.addView(label("কোনো লেন নেই। নিচে যোগ করুন।").apply { setTextColor(Color.WHITE) })
        lanes.forEach { lane ->
            val key = vault.get(lane.id)
            col.addView(label("${lane.name} • ${lane.model}\n${lane.baseUrl}\nkey: ${if (key == null) "নেই" else LaneLogic.maskKey(key)}" +
                if (lane.cooldownUntil > System.currentTimeMillis()) "\n⏳ cooldown চলছে" else "")
                .apply { setTextColor(Color.WHITE) })
            val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
            row.addView(btn(if (lane.enabled) "বন্ধ করুন" else "চালু করুন") {
                lanes = lanes.map { if (it.id == lane.id) it.copy(enabled = !it.enabled) else it }.toMutableList()
                saveLanes(); showLanes()
            })
            row.addView(btn("টেস্ট") { testLane(lane) })
            row.addView(btn("মুছুন") {
                AlertDialog.Builder(this).setTitle("লেন মুছবেন?")
                    .setMessage(lane.name)
                    .setPositiveButton("মুছুন") { _, _ ->
                        vault.remove(lane.id)
                        lanes.removeAll { it.id == lane.id }
                        saveLanes(); showLanes()
                    }
                    .setNegativeButton("না", null).show()
            })
            col.addView(row)
        }
        root.addView(btn("➕ নতুন লেন যোগ করুন") { showAddLane() })
    }

    private fun testLane(lane: Lane) {
        toast("টেস্ট চলছে…")
        thread {
            try {
                val key = vault.get(lane.id) ?: throw Exception("key নেই")
                val conn = (URL(lane.baseUrl.trimEnd('/') + "/models").openConnection() as HttpURLConnection).apply {
                    instanceFollowRedirects = false
                    connectTimeout = 20_000; readTimeout = 20_000
                    setRequestProperty("authorization", "Bearer $key")
                }
                val code = conn.responseCode
                runOnUiThread { toast(if (code in 200..299) "✅ ${lane.name} ঠিক আছে" else "❌ ${LaneLogic.errorBn(code)}") }
            } catch (e: Exception) {
                runOnUiThread { toast("❌ ${e.message}") }
            }
        }
    }

    private fun showAddLane() {
        val root = screen("নতুন লেন")
        val presetSpinner = Spinner(this)
        val names = LaneLogic.PRESETS.map { it.first } + "Custom"
        presetSpinner.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, names)
        val nameF = field("নাম (যেমন Groq)")
        val urlF = field("Base URL (https://…/v1)")
        val modelF = field("Model")
        val keyF = field("API key", password = true)
        presetSpinner.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(p: AdapterView<*>?, v: android.view.View?, pos: Int, id: Long) {
                if (pos < LaneLogic.PRESETS.size) {
                    val (n, u, m) = LaneLogic.PRESETS[pos]
                    nameF.setText(n); urlF.setText(u); modelF.setText(m)
                }
            }
            override fun onNothingSelected(p: AdapterView<*>?) {}
        }
        root.addView(label("প্রোভাইডার বাছুন, তারপর নিজের API key বসান। key ফোনেই এনক্রিপ্ট করে রাখা হয়।")
            .apply { setTextColor(Color.WHITE) })
        root.addView(presetSpinner)
        root.addView(nameF); root.addView(urlF); root.addView(modelF); root.addView(keyF)
        root.addView(btn("সেভ করুন") {
            val name = nameF.text.toString().trim()
            val url = urlF.text.toString().trim()
            val model = modelF.text.toString().trim()
            val key = keyF.text.toString().trim()
            when {
                name.isEmpty() || model.isEmpty() || key.isEmpty() -> toast("সব ঘর পূরণ করুন")
                !LaneLogic.isValidBaseUrl(url) -> toast("Base URL https:// দিয়ে সঠিক হতে হবে")
                else -> {
                    val id = UUID.randomUUID().toString()
                    vault.put(id, key)
                    lanes.add(Lane(id, name, url.trimEnd('/'), model, lanes.size, true))
                    saveLanes()
                    toast("✅ লেন যোগ হয়েছে")
                    showLanes()
                }
            }
        })
    }

    // ---------- settings ----------
    private fun showSettings() {
        val root = screen("সেটিংস")
        root.addView(label("Plugin সার্ভার (ঐচ্ছিক)। খালি রাখলে সরাসরি প্রোভাইডারে চ্যাট যাবে। সার্ভার দিলে টুলসহ এজেন্ট মোড চলবে — তখন সব লেনের key ওই সার্ভারে যাবে, শুধু নিজের সার্ভারই দিন।")
            .apply { setTextColor(Color.WHITE) })
        val urlF = field("সার্ভার URL (https://…)", prefs.getString("serverUrl", "") ?: "")
        val tokenF = field("সার্ভার টোকেন", password = true)
        root.addView(urlF); root.addView(tokenF)
        root.addView(btn("সেভ করুন") {
            val url = urlF.text.toString().trim()
            if (url.isNotEmpty() && !LaneLogic.isValidBaseUrl(url)) { toast("URL সঠিক নয়"); return@btn }
            prefs.edit().putString("serverUrl", url.trimEnd('/')).apply()
            val token = tokenF.text.toString().trim()
            if (token.isNotEmpty()) vault.put("server_token", token)
            toast("✅ সেভ হয়েছে")
        })
        root.addView(label("সংস্করণ: Harness Agent v1.0\nPlugin সিস্টেম: TypeScript/Cordis-স্টাইল, সার্ভারে চলে।")
            .apply { setTextColor(Color.parseColor("#9FD8B4")) })
    }

    private fun toast(s: String) = Toast.makeText(this, s, Toast.LENGTH_LONG).show()
}
