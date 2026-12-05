package com.mobileagent.agent

import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap

/**
 * 重复工具调用检测（2026-12-05）。
 *
 * 为什么需要：真实审计日志（716 条命令）显示模型会反复做同一件事——
 * getenforce 调 49 次、adb 端口状态 40 次、同一个 APK 下载 34 次、
 * 截图拆成 screencap+rm+base64 各 26 次。提示词已经写了"不要重复"，
 * 但提示词是软约束，这里做硬拦截。
 *
 * 策略（分级，不是一律拒绝）：
 *  - 第 1 次：放行
 *  - 第 2 次（同指纹，窗口内）：放行，但**在结果前插一条提醒**，让模型知道刚查过
 *  - 第 3 次及以上：**不再执行**，直接返回"已拦截"提示，逼它换方法
 *
 * 指纹 = 工具名 + 规范化后的参数。窗口默认 120 秒（一次任务内的合理复用期）。
 *
 * 例外（永不拦截）：
 *  - 有副作用的工具（写文件、发消息、点击、安装…）——重复调用可能是用户真的要执行两次
 *  - 显式声明可并发的工具里，参数含时间/序号变化的（由指纹自然区分）
 *  - 参数里带 `force`/`repeat`/`again` 的调用（模型主动声明"我知道在重复"）
 */
object RepeatGuard {

    /** 同指纹允许执行的最大次数（第 3 次起拦截）。 */
    private const val MAX_EXECUTIONS = 2

    /** 窗口：超过这个时间，计数清零（认为是新一轮任务）。 */
    private const val WINDOW_MS = 120_000L

    /** 硬上限：条目超过这个数就按最旧淘汰（防长会话内存增长）。 */
    private const val MAX_ENTRIES = 400

    private data class Entry(var count: Int, var firstAt: Long, var lastAt: Long)

    private val cache = ConcurrentHashMap<String, Entry>()

    /**
     * 有副作用 / 不该去重的工具名前缀或全名。
     * 这些即使参数完全相同也放行（用户可能真的要执行两次：再点一下、再发一条）。
     */
    private val NEVER_DEDUPE = setOf(
        // 输入与交互
        "tap", "swipe", "input", "input_event", "keyevent", "text_input",
        "click", "press", "open_app", "start_app", "app_control",
        // 写入与删除
        "write_file", "storage_write", "storage_delete", "storage_move", "storage_copy",
        "storage_mkdir", "storage_touch", "file_ops", "edit", "write", "delete",
        // 通讯
        "sms_send", "call_phone", "call_end", "open_dialer", "clipboard_set",
        "notifications_act", "overlay_show", "vibrate",
        // 系统变更
        "set_prop", "settings_edit", "adb_service", "install_apk",
        // 会话控制
        "ask_user", "confirm_route", "spawn_agent", "spawn_agents", "todo_write",
    )

    /** 参数里出现这些键，说明模型主动要求重复，放行。 */
    private val FORCE_KEYS = listOf("\"force\"", "\"repeat\"", "\"again\"", "\"retry\"")

    private fun fingerprint(tool: String, argsJson: String): String {
        // 规范化：去空白、去 JSON 键顺序差异（简单按字符排序键不现实，退化为紧凑化）
        val norm = argsJson
            .replace(Regex("\\s+"), " ")
            .replace(Regex("\\s*([{}\\[\\],:])\\s*"), "$1")
            .trim()
        val md = MessageDigest.getInstance("SHA-256")
        md.update(tool.toByteArray())
        md.update(0)
        md.update(norm.toByteArray())
        return md.digest().joinToString("") { "%02x".format(it) }.take(32)
    }

    private fun isNeverDeduped(tool: String): Boolean =
        NEVER_DEDUPE.contains(tool) || NEVER_DEDUPE.any { tool.startsWith("$it.") }

    /**
     * 判定一次调用。
     *
     * @return null = 放行；非 null = 需要注入给模型的提示（此时调用方应**不执行**）
     */
    fun check(tool: String, argsJson: String, now: Long = System.currentTimeMillis()): String? {
        if (isNeverDeduped(tool)) return null
        if (FORCE_KEYS.any { argsJson.contains(it, ignoreCase = true) }) return null

        val fp = fingerprint(tool, argsJson)
        // 清理：先按时间清过期；仍超硬上限则淘汰最旧的
        if (cache.size > MAX_ENTRIES) {
            cache.entries.removeIf { now - it.value.lastAt > WINDOW_MS }
            if (cache.size > MAX_ENTRIES) {
                val drop = cache.size - MAX_ENTRIES
                cache.entries.sortedBy { it.value.lastAt }.take(drop)
                    .forEach { cache.remove(it.key) }
            }
        }

        val e = cache[fp]
        if (e == null || now - e.lastAt > WINDOW_MS) {
            cache[fp] = Entry(1, now, now)
            return null
        }

        e.count++
        e.lastAt = now
        if (e.count <= MAX_EXECUTIONS) {
            // 第 2 次：允许，但要提示（在结果后由调用方追加）
            return null
        }

        // 第 3 次起：拦截
        val sec = ((now - e.firstAt) / 1000).coerceAtLeast(0)
        return buildString {
            append("⚠️ 重复调用已拦截：`").append(tool).append("` 在 ").append(sec).append(" 秒内已用完全相同的参数执行过 ")
            append(MAX_EXECUTIONS).append(" 次。\n")
            append("上一次的结果就在上下文里，直接用它。\n")
            append("如果结果不对，说明这个方法无效 —— 换工具、换参数或换思路，不要原样重试。\n")
            append("确实需要再执行一次时，在参数里加 \"force\": true。")
        }
    }

    /** 第 2 次调用后，给模型一条"你刚查过"的轻提醒（由调用方拼到结果末尾）。 */
    fun duplicateHint(tool: String, argsJson: String, now: Long = System.currentTimeMillis()): String? {
        if (isNeverDeduped(tool)) return null
        val fp = fingerprint(tool, argsJson)
        val e = cache[fp] ?: return null
        if (now - e.lastAt > WINDOW_MS) return null
        if (e.count < 2) return null
        return "\n\n[提示] 这条命令在本轮已经执行过一次，结果相同。后续复用这次的结果即可，不要重复调用。"
    }

    /** 新一轮任务开始时清空（会话切换 / 用户发新消息）。 */
    fun reset() {
        cache.clear()
    }

    /** 仅测试用：当前缓存大小。 */
    fun size(): Int = cache.size
}
