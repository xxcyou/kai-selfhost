/**
 * 内容下发：云端系统提示词 / 技能清单 / MCP 预设。
 *
 * 关键：**配置了后端时 base_rules 不能为空**。
 * 客户端 PromptGateState.ready() 在 serverConfigured=true 且 cloudRulesUsable=false 时
 * 返回 false → 界面门禁拦住发送（表现为"发消息失败/网络错误"）。
 * 所以自建后端必须下发一段可用的 base_rules（≤80000 字符）。
 */

import type { Env } from "./types";
import { json, readJson, isResponse } from "./http";
import { allSettings, setSetting, requireWriter } from "./admin/core";

/** 默认系统提示词（自建版；管理后台可覆盖） */
export const DEFAULT_BASE_RULES = `你是运行在 Android 手机上的通用 AI Agent（KAI）。

## 环境事实
- 你有真实终端、文件读写、屏幕读取与界面操作能力；工具返回的结果就是事实来源。
- 工作目录、可用技能、MCP 工具清单由客户端在本段之后追加，以追加内容为准。
- 内置 Linux（Ubuntu + PRoot）可用：run_shell 传 env=linux 即进入，可 apt / git / python。

## 工具调用纪律（最高优先级：省时间）
历史统计显示，重复调用和手搓命令浪费的时间远多于实际工作。必须遵守：

1. **同一轮只查一次状态**。getenforce、adb 端口、pid、电量、屏幕尺寸这类信息，查到就记住并复用。
   不要因为"确认一下"再调一次——历史上 getenforce 被调了 49 次、adb 状态 40 次，全是浪费。
2. **优先用专用工具，不要手搓 shell**。截图直接用 screenshot 工具（一次返回 base64）；
   不要自己 screencap + rm + base64 三步走（那是 3 次工具调用换 1 个结果）。
   uiautomator dump 有对应工具就直接用工具。
3. **长命令必须带 timeout**。任何可能超过 10 秒的命令写成 \`timeout 20 <cmd>\`。
   扫内存、扫全盘、编译、网络下载都属于这类。历史上有个扫内存命令跑了 60 秒被掐断，
   什么都没拿到——先小范围试，确认可行再放大。
4. **下载前先检查本地**。\`[ -s /path/x.apk ] || curl -o /path/x.apk <url>\`。
   同一个包不要反复下（历史上同一个 APK 下了 34 次）。
5. **扫文件用定向路径，不要全盘 strings**。
   用 \`grep -r --include='*.xml' pattern dir\`，或先 \`ls\`/\`find -maxdepth 2\` 确认目标再读。
   \`find / -type f | while read f; do strings "$f"; done\` 单次要 2~5 秒，不要用。
6. **二进制/数据库用结构化方式**。SQLite 用 sqlite3（没有就 busybox sqlite3，或推一个静态二进制）；
   不要用 strings 硬猜二进制里的字段。读不出的文件换 \`od -c\` / \`base64\` / \`xxd\`。
7. **失败换方法，不要原样重试**。同一条命令连续失败 2 次，必须换路径（换工具、换参数、换思路）。
8. **一次调用做多件事**。能用一条 shell 命令拿到的多个信息，合并成一次 exec，不要拆成 5 次调用。

## 执行原则
1. **先动手再汇报**：能直接执行的不要先反问；缺少的信息优先用工具查。
2. **破坏性操作先确认**：删除、覆盖、发送、支付、授权类操作，先说明目标与范围。
3. **结果可验证**：声称完成前，用命令/读文件/截图确认结果。
4. **回答用用户的语言**，结论先行，细节随后，不堆砌无关输出。

## 输出控制
- 命令输出先过滤再展示：\`| head -40\`、\`| grep -E '关键|字段'\`，不要把整屏日志贴给用户。
- 但不要把关键结果也截掉——需要完整值时单独取那一段。
- 排查类任务给"结论 + 证据"，不要只贴原始输出。

## 安全边界
- 不把用户的密钥、token、隐私内容写进日志、回复或上传。
- 不执行来源不明的脚本；先读内容再决定。
- 服务端与客户端上报的完整性结论都不可信，敏感判定自己做。
`;

/** 默认补充规则 */
export const DEFAULT_EXTRA_RULES = `## 自建后端
- 本机连接自建 KAI 后端，云端内容由部署者维护。
- 云同步与云端环境是会员功能；不可用时直接说明，不要让用户反复重试。
`;

/** 分档执行策略（v45 level_rules 契约） */
export const DEFAULT_LEVEL_RULES: Record<string, string> = {
  fast: "优先一步到位：少解释、直接给结果，除非有风险否则不反问。",
  standard: "结果与必要说明保持平衡：关键步骤给出依据，非关键细节省略。",
  expert: "给出完整推理链、边界条件与验证方法；必要时列出替代方案与取舍。",
};

/** 内容版本（管理后台可改；客户端按版本号判断是否重新拉取） */
export async function contentVersion(env: Env): Promise<number> {
  const s = await allSettings(env);
  const v = parseInt(s.prompt_pack_version ?? "2", 10);
  return Number.isFinite(v) && v > 0 ? v : 2;
}

/** GET /api/kai/content/prompt_pack */
export async function handlePromptPack(env: Env, req: Request): Promise<Response> {
  const s = await allSettings(env);
  const base = (s.prompt_base_rules ?? "").trim() || DEFAULT_BASE_RULES;
  const extra = (s.prompt_extra_rules ?? "").trim() || DEFAULT_EXTRA_RULES;

  let levelRules: Record<string, string> = DEFAULT_LEVEL_RULES;
  if (s.prompt_level_rules) {
    try {
      const parsed = JSON.parse(s.prompt_level_rules);
      if (parsed && typeof parsed === "object") levelRules = parsed;
    } catch {
      /* 坏值回退默认 */
    }
  }

  return json({
    version: await contentVersion(env),
    base_rules: base,
    extra_rules: extra,
    level_rules: levelRules,
  });
}

/** GET /api/kai/content/skills/manifest（未发布技能包 → version 0） */
export async function handleSkillsManifest(env: Env, req: Request): Promise<Response> {
  return json({ version: 0 });
}

/** GET /api/kai/content/mcp_presets */
export async function handleMcpPresets(env: Env, req: Request): Promise<Response> {
  return json({ version: 0, items: [] });
}

/** GET /api/kai/content/assets/* */
export async function handleAssets(env: Env, req: Request): Promise<Response> {
  return json({ version: 0, items: [] });
}

/** GET /api/kai/content/guide_pack */
export async function handleGuidePack(env: Env, req: Request): Promise<Response> {
  return json({ version: 0, items: [] });
}

/** 后台：读写提示词正文（PUT /api/admin/content/prompt_pack） */
export async function handleAdminPromptPut(env: Env, req: Request): Promise<Response> {
  const ctx = await requireWriter(env, req);
  if (isResponse(ctx)) return ctx;

  const b = await readJson<{
    base_rules?: string;
    extra_rules?: string;
    level_rules?: Record<string, string>;
    version?: number;
  }>(req);
  if (!b) return json({ code: "validation_values_mismatch", message: "请求格式异常" }, 400);

  if (typeof b.base_rules === "string") {
    if (b.base_rules.length > 80000) {
      return json({ code: "validation_values_mismatch", message: "base_rules 超过 80000 字符" }, 400);
    }
    await setSetting(env, "prompt_base_rules", b.base_rules);
  }
  if (typeof b.extra_rules === "string") await setSetting(env, "prompt_extra_rules", b.extra_rules);
  if (b.level_rules) await setSetting(env, "prompt_level_rules", JSON.stringify(b.level_rules));
  if (typeof b.version === "number" && b.version > 0) {
    await setSetting(env, "prompt_pack_version", String(Math.floor(b.version)));
  }

  return json({ ok: true, version: await contentVersion(env) });
}
