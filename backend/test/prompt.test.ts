import { describe, it, expect, beforeEach } from "vitest";
import { api, initDb, jsonOf, makeUser, resetDb } from "./helpers";
import { DEFAULT_BASE_RULES } from "../src/content";

/**
 * 系统提示词的"反低效"约束回归。
 *
 * 这些规则来自真实审计日志（716 条命令）：
 *  getenforce 调 49 次、adb 状态 40 次、同一 APK 下 34 次、
 *  截图拆成 screencap+rm+base64 三步各 26 次、单次扫内存 60s 被掐断。
 * 提示词必须显式禁止这些模式，否则模型会重犯。
 */
describe("系统提示词 · 工具调用纪律", () => {
  beforeEach(async () => { await initDb(); await resetDb(); });

  it("包含反重复规则", () => {
    expect(DEFAULT_BASE_RULES).toContain("同一轮只查一次状态");
    expect(DEFAULT_BASE_RULES).toMatch(/getenforce/);
  });

  it("包含超时规则", () => {
    expect(DEFAULT_BASE_RULES).toContain("timeout 20");
    expect(DEFAULT_BASE_RULES).toContain("长命令必须带 timeout");
  });

  it("包含优先用专用工具（截图）", () => {
    expect(DEFAULT_BASE_RULES).toContain("screenshot");
    expect(DEFAULT_BASE_RULES).toMatch(/不要自己 screencap/);
  });

  it("包含下载前检查本地", () => {
    expect(DEFAULT_BASE_RULES).toContain("下载前先检查本地");
    expect(DEFAULT_BASE_RULES).toContain("34 次");
  });

  it("包含禁止全盘 strings", () => {
    expect(DEFAULT_BASE_RULES).toContain("扫文件用定向路径");
    expect(DEFAULT_BASE_RULES).toMatch(/grep -r --include/);
  });

  it("包含失败换方法", () => {
    expect(DEFAULT_BASE_RULES).toContain("失败换方法");
    expect(DEFAULT_BASE_RULES).toContain("连续失败 2 次");
  });

  it("长度在客户端上限内（80000）", () => {
    expect(DEFAULT_BASE_RULES.length).toBeLessThan(80000);
    expect(DEFAULT_BASE_RULES.length).toBeGreaterThan(500);
  });

  it("下发的版本 >= 2（纪律章节生效）", async () => {
    const { token } = await makeUser();
    const b = await jsonOf<any>(await api("/api/kai/content/prompt_pack", { token }));
    expect(b.version).toBeGreaterThanOrEqual(2);
    expect(b.base_rules).toContain("工具调用纪律");
  });
});
