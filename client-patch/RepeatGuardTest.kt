package com.mobileagent.agent

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 重复调用拦截的回归测试。
 *
 * 规则来自真实审计日志（716 条）：getenforce 49 次、adb 状态 40 次、
 * 同一 APK 下载 34 次、截图三步各 26 次。
 */
class RepeatGuardTest {

    @After
    fun tearDown() = RepeatGuard.reset()

    @Test
    fun `前两次放行，第三次拦截`() {
        val t = 1_000_000L
        assertNull(RepeatGuard.check("getenforce", "{}", t))
        assertNull(RepeatGuard.check("getenforce", "{}", t + 1000))
        val blocked = RepeatGuard.check("getenforce", "{}", t + 2000)
        assertNotNull(blocked)
        assertTrue(blocked!!.contains("重复调用已拦截"))
        assertTrue(blocked.contains("getenforce"))
    }

    @Test
    fun `参数不同不拦截`() {
        val t = 1_000_000L
        RepeatGuard.check("exec", "{\"command\":\"ls /sdcard\"}", t)
        RepeatGuard.check("exec", "{\"command\":\"ls /sdcard\"}", t + 100)
        // 换了命令 → 不同指纹 → 放行
        assertNull(RepeatGuard.check("exec", "{\"command\":\"ls /data\"}", t + 200))
        assertNull(RepeatGuard.check("exec", "{\"command\":\"ls /data\"}", t + 300))
    }

    @Test
    fun `参数空白差异视为相同`() {
        val t = 1_000_000L
        assertNull(RepeatGuard.check("exec", """{"command":"ls  /sdcard"}""", t))
        assertNull(RepeatGuard.check("exec", """{ "command" : "ls  /sdcard" }""", t + 10))
        assertNotNull(RepeatGuard.check("exec", """{"command":"ls /sdcard"}""", t + 20))
    }

    @Test
    fun `超过窗口后计数清零`() {
        val t = 1_000_000L
        RepeatGuard.check("getenforce", "{}", t)
        RepeatGuard.check("getenforce", "{}", t + 100)
        RepeatGuard.check("getenforce", "{}", t + 200) // 拦截
        // 过了窗口（120s）→ 重新计
        assertNull(RepeatGuard.check("getenforce", "{}", t + 200_000))
    }

    @Test
    fun `有副作用的工具永不拦截`() {
        val t = 1_000_000L
        for (tool in listOf("write_file", "tap", "sms_send", "app_control", "input_event")) {
            repeat(5) {
                assertNull("$tool 不应被去重", RepeatGuard.check(tool, "{\"a\":1}", t + it * 10L))
            }
        }
    }

    @Test
    fun `force 参数可强制重复`() {
        val t = 1_000_000L
        RepeatGuard.check("getenforce", "{}", t)
        RepeatGuard.check("getenforce", "{}", t + 10)
        assertNotNull(RepeatGuard.check("getenforce", "{}", t + 20))
        // 加 force → 放行
        assertNull(RepeatGuard.check("getenforce", "{\"force\":true}", t + 30))
    }

    @Test
    fun `拦截文案给出可执行指令`() {
        val t = 1_000_000L
        repeat(3) { RepeatGuard.check("screenshot", "{}", t + it * 10L) }
        val msg = RepeatGuard.check("screenshot", "{}", t + 100)!!
        assertTrue(msg.contains("换工具"))
        assertTrue(msg.contains("force"))
    }

    @Test
    fun `reset 清空状态`() {
        val t = 1_000_000L
        repeat(3) { RepeatGuard.check("getenforce", "{}", t + it * 10L) }
        assertNotNull(RepeatGuard.check("getenforce", "{}", t + 100))
        RepeatGuard.reset()
        assertNull(RepeatGuard.check("getenforce", "{}", t + 200))
        assertEquals(1, RepeatGuard.size())
    }

    @Test
    fun `缓存不会无限增长`() {
        val t = 1_000_000L
        // 全部在窗口内（新鲜），时间清理清不掉 → 走硬上限淘汰
        repeat(1000) { i ->
            RepeatGuard.check("exec", "{\"command\":\"cmd$i\"}", t + i)
        }
        assertTrue("缓存应被硬上限约束，实际 ${RepeatGuard.size()}", RepeatGuard.size() <= 401)
    }

    @Test
    fun `过期条目会被时间清理`() {
        val t = 1_000_000L
        repeat(500) { i -> RepeatGuard.check("exec", "{\"command\":\"old$i\"}", t + i) }
        // 3 分钟后（全部过期）再调一次，触发清理
        RepeatGuard.check("exec", "{\"command\":\"fresh\"}", t + 180_000)
        assertTrue("过期项应被清掉，实际 ${RepeatGuard.size()}", RepeatGuard.size() < 10)
    }
}
