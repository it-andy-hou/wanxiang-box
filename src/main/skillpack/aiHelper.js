// 轻量化 AI 辅助（替代原 5 步重型生成流水线）：
// 单次调用、~600 Token 系统提示词，15~20 秒直接产出「1 个只读脚本 + 1 段分析提示词」填入工作台。
// 支持 3 个高频动作：一句话生成/修改、根据已有脚本自动写提示词、按运行报错快速修复。

const { parseSkillText, validateSkill, normalizeTags, ensureShebang } = require('./format');
const { parseJsonLoose } = require('./output');

const AI_HELPER_TIMEOUT_MS = 180000;

const SYSTEM_GENERATE = `你是资深 Linux 运维和 SRE 专家，负责为「万象匣」编写轻量、开箱即用的只读诊断/巡检技能。
每个技能只包含 2 个核心部分：1 个只读 Bash 采集脚本 + 1 段 AI 分析提示词。

脚本必须遵守的 6 条底线：
1. 严格只读：禁止 rm/mv/修改配置/启停服务/kill 进程/安装软件/写非临时文件（如需临时文件用 mktemp 并 trap 清理）。
2. 零参数开箱即用：不要依赖外部环境变量或用户输入，自动发现目标进程/服务/日志路径，给合理默认值。
3. 兼容主流 Linux（Bash 4.2+，CentOS 7 / Rocky / Ubuntu / 容器）：不使用 set -e；可选命令（ss/iostat/jstack 等）用 command -v 检查，缺失时输出 [SKIPPED] 或降级；可能卡住的命令用 timeout 包裹。
4. 清晰分段与标记：用 \`=== 段落标题 ===\` 分段；发现明显异常输出 \`[CRIT] ...\` 或 \`[WARN] ...\`；控制输出量（tail/head/cut），单机总输出控制在 3 万字符内。
5. 隐私安全：不读私钥和 /etc/shadow，进程命令行和日志输出前脱敏口令/Token。
6. 采集有效指标：CPU/丢包等不要只看开机累计值，尽量短间隔采样或用 top -b -n 2 -d 1。

分析提示词写作要求：
- 用中文写领域判断要点：说明脚本输出各段看什么、什么阈值/现象算警告或严重、常见根因、以及处置注意事项（如果是巡检类，可要求 AI 在报告中列出各检查项的健康状态表）。
- 不要规定外层报告大纲（平台会自动附加统一报告结构和防注入规则）。

请直接输出一个 JSON 对象（不要加其他解释），字段如下：
{
  "name": "技能名称（简洁，≤24字）",
  "description": "一句话说明解决什么问题",
  "tags": ["标签1", "标签2"],
  "script": "#!/usr/bin/env bash\\n...",
  "prompt": "中文分析提示词正文..."
}`;

const SYSTEM_PROMPT_ONLY = `你是资深 Linux 运维和 SRE 专家。用户提供了一个只读采集 Bash 脚本，请你阅读脚本采集的内容，编写一份高质量、简洁实用的「AI 分析提示词」。

要求：
1. 紧扣脚本实际采集的数据，不要提及脚本未采集的指标。
2. 写明各段数据的判断要点、常见异常阈值（如磁盘 ≥85% 警告 / ≥95% 严重）、常见根因映射，以及处置时的安全注意事项。
3. 如果是巡检类脚本，可提醒 AI 在报告中用 Markdown 表格汇总各检查项状态（正常/警告/严重）。
4. 不要规定外层大纲标题或输出 JSON（平台会自动附加报告结构）。

请直接输出一个 JSON 对象：
{
  "name": "如原名称为空则建议一个简洁名称，否则沿用原名称",
  "description": "如原说明为空则生成一句话说明，否则沿用",
  "tags": ["2~3个标签"],
  "prompt": "中文分析提示词正文..."
}`;

class SkillAiHelper {
    constructor({ aiService, getGenSettings }) {
        this.aiService = aiService;
        this.getGenSettings = getGenSettings;
    }

    _chatOpts(purpose, scriptName) {
        const st = this.getGenSettings ? this.getGenSettings() : {};
        return {
            timeout: (st && st.timeoutMs) || AI_HELPER_TIMEOUT_MS,
            purpose,
            scriptName: scriptName || '技能辅助',
            settingsOverride: (st && st.generate) || null
        };
    }

    _parseSkillResponse(raw, fallback = {}) {
        const json = parseJsonLoose(raw);
        if (json && (json.script || json.prompt)) {
            return {
                name: String(json.name || fallback.name || '').trim(),
                description: String(json.description || fallback.description || '').trim(),
                tags: normalizeTags(json.tags && json.tags.length ? json.tags : fallback.tags),
                script: json.script ? ensureShebang(json.script) : ensureShebang(fallback.script || ''),
                prompt: String(json.prompt !== undefined ? json.prompt : (fallback.prompt || '')).trim(),
                note: String(json.note || '').trim()
            };
        }
        // 兜底：如果模型直接输出了 Markdown 代码块 + 文本
        const md = parseSkillText(raw);
        if (md.ok && (md.skill.script || md.skill.prompt)) {
            return {
                name: md.skill.name || fallback.name || '',
                description: md.skill.description || fallback.description || '',
                tags: md.skill.tags.length ? md.skill.tags : normalizeTags(fallback.tags),
                script: md.skill.script || ensureShebang(fallback.script || ''),
                prompt: md.skill.prompt || fallback.prompt || '',
                note: ''
            };
        }
        throw new Error('AI 返回的内容未能解析出脚本或提示词，请重试或换一个更强的模型');
    }

    /** 一句话新建技能，或基于当前内容按要求修改 */
    async generate({ requirement, current = null }) {
        const req = String(requirement || '').trim();
        if (!req) throw new Error('请输入想实现或修改的内容');
        const hasCurrent = current && (String(current.script || '').trim() || String(current.prompt || '').trim());
        const userMsg = hasCurrent
            ? `请根据以下修改要求，更新当前技能（保持只读安全、零参数、单脚本）：\n\n修改要求：${req}\n\n当前技能名称：${current.name || '未命名'}\n当前说明：${current.description || ''}\n当前标签：${(current.tags || []).join(', ')}\n\n当前脚本：\n\`\`\`bash\n${current.script || ''}\n\`\`\`\n\n当前分析提示词：\n${current.prompt || ''}\n\n请返回修改后的完整 JSON（包含 name/description/tags/script/prompt）。`
            : `请帮我创建一个技能，需求如下：\n${req}`;

        const res = await this.aiService.chat(
            [{ role: 'system', content: SYSTEM_GENERATE }, { role: 'user', content: userMsg }],
            this._chatOpts('skill_generate', (current && current.name) || req.slice(0, 30))
        );
        const skill = this._parseSkillResponse(res.content, current || {});
        const check = validateSkill({ ...skill, name: skill.name || '未命名技能' });
        return { skill, issues: check.issues, ok: check.ok, usage: res.usage || null };
    }

    /** 根据已粘贴/编写的采集脚本，自动生成分析提示词 */
    async generatePrompt({ name = '', description = '', tags = [], script = '' }) {
        if (!String(script || '').trim()) throw new Error('请先在左侧输入或粘贴采集脚本');
        const userMsg = `技能名称：${name || '（待建议）'}\n技能说明：${description || '（待建议）'}\n\n采集脚本：\n\`\`\`bash\n${script}\n\`\`\``;
        const res = await this.aiService.chat(
            [{ role: 'system', content: SYSTEM_PROMPT_ONLY }, { role: 'user', content: userMsg }],
            this._chatOpts('skill_generate', name || '生成提示词')
        );
        const json = parseJsonLoose(res.content);
        if (json && json.prompt) {
            return {
                name: name || String(json.name || '').trim(),
                description: description || String(json.description || '').trim(),
                tags: normalizeTags(tags && tags.length ? tags : json.tags),
                prompt: String(json.prompt).trim(),
                usage: res.usage || null
            };
        }
        return {
            name,
            description,
            tags: normalizeTags(tags),
            prompt: String(res.content || '').trim(),
            usage: res.usage || null
        };
    }

    /** 按试跑/运行报错或校验问题一键修复 */
    async fix({ skill, issuesText, envText = '' }) {
        if (!skill || !String(skill.script || '').trim()) throw new Error('缺少需要修复的脚本');
        const userMsg = `下面这个技能在校验或主机试跑时发现了问题，请直接修复脚本（必要时同步调整提示词），保持严格只读和零参数。

发现的问题：
${String(issuesText || '执行出错').trim()}
${envText ? `\n目标主机环境：\n${envText}` : ''}

当前技能名称：${skill.name || ''}
当前脚本：
\`\`\`bash
${skill.script}
\`\`\`

当前分析提示词：
${skill.prompt || ''}

请输出修复后的完整 JSON（包含 name/description/tags/script/prompt，可附带 note 一句话说明改了什么）。`;

        const res = await this.aiService.chat(
            [{ role: 'system', content: SYSTEM_GENERATE }, { role: 'user', content: userMsg }],
            this._chatOpts('skill_fix', skill.name || '修复技能')
        );
        const fixed = this._parseSkillResponse(res.content, skill);
        const check = validateSkill({ ...fixed, name: fixed.name || skill.name || '未命名技能' });
        return { skill: fixed, issues: check.issues, ok: check.ok, usage: res.usage || null };
    }
}

module.exports = { SkillAiHelper, SYSTEM_GENERATE, SYSTEM_PROMPT_ONLY };
