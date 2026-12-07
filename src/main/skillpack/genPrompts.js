// 技能生成相关提示词：从随软件打包的 assets/prompts.md、assets/spec.md 中提取（与 docs/skill-pack/ 保持一致），
// 并加上软件内使用的阶段约定。

const fs = require('fs');
const path = require('path');

const ASSETS = path.join(__dirname, 'assets');
let cache = null;

function load() {
    if (cache) return cache;
    const prompts = fs.readFileSync(path.join(ASSETS, 'prompts.md'), 'utf8').replace(/\r\n?/g, '\n');
    const spec = fs.readFileSync(path.join(ASSETS, 'spec.md'), 'utf8').replace(/\r\n?/g, '\n');
    cache = { prompts, spec, blocks: extractBlocks(prompts) };
    return cache;
}

/** 按「## 标题」提取其后第一个 ````text 代码块 */
function extractBlocks(md) {
    const lines = md.split('\n');
    const blocks = {};
    for (let i = 0; i < lines.length; i++) {
        const h = lines[i].match(/^## (提示词正文|追加提示词：(.+))$/);
        if (!h) continue;
        const name = h[2] || '正文';
        let j = i + 1;
        while (j < lines.length && lines[j] !== '````text') j++;
        let k = j + 1;
        while (k < lines.length && lines[k] !== '````') k++;
        if (j < lines.length && k < lines.length) blocks[name] = lines.slice(j + 1, k).join('\n');
        i = k;
    }
    return blocks;
}

/**
 * 填充模板中的「标签：\n（软件自动填入…）」占位行。
 * values: { '当前技能包': '...', ... }，未提供的占位保持原样
 */
function fillTemplate(block, values) {
    const lines = block.split('\n');
    const outLines = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        outLines.push(line);
        const label = line.match(/^(.+?)[：:]$/);
        const next = lines[i + 1];
        if (label && next !== undefined && /^（(软件自动填入|在此|用户在弹窗中填写)/.test(next)) {
            const key = label[1].replace(/（.*?）/g, '').trim();
            if (!Object.prototype.hasOwnProperty.call(values, key)) continue;
            // 占位可能跨多行，直到以「）」结尾的行
            let end = i + 1;
            while (end < lines.length && !/）\s*$/.test(lines[end])) end++;
            outLines.push(String(values[key] == null || values[key] === '' ? '（无）' : values[key]));
            i = end;
        }
    }
    return outLines.join('\n');
}

const SPEC_IN_SYSTEM = '（规范全文见系统提示）';

/** 软件内使用的阶段约定，追加在系统提示末尾 */
const APP_PROTOCOL = `
---

# 在万象匣软件内使用时的输出约定（优先于上文「第一步、第二步、第三步」中关于对话方式的描述）

你正在万象匣软件内与用户对话。软件会在每条用户消息开头用【阶段：xxx】说明这一步要做什么，界面会把你的输出解析成卡片展示给用户，所以必须严格按要求的格式输出，不要输出其他文字。

- 【阶段：提问】只输出一个 JSON 对象：
  {"questions":[{"id":"q1","question":"问题","options":["选项1","选项2"],"default":"选项1","why":"为什么需要知道（一句话）"}]}
  最多 8 个问题，每个问题 2~4 个选项，default 必须是 options 之一。需求已经足够清楚时输出 {"questions":[]}。
- 【阶段：设计】只输出一个 JSON 对象：
  {"design":{"mode":"report 或 check","id":"技能 id","name":"名称","description":"说明","multi_host":"merged 或 per_host（仅 report）",
   "params":[{"key":"KEY","label":"标签","type":"string|int|bool|enum|secret","default":"默认值","help":"说明"}],
   "scripts":[{"file":"scripts/01_xxx.sh","title":"标题","collects":["采集内容"],"timeout_sec":60,"worst_case_seconds":40}],
   "checks":[{"id":"检查项 id","name":"名称","rule":"判定规则"}],
   "sections":["报告模式下的输出分段"],
   "dependencies":[{"command":"命令","required":false,"fallback":"缺失时的降级方案"}],
   "estimated_output_chars":20000,
   "notes":["需要用户注意的事项"]}}
  检查模式填 checks、不填 sections；报告模式填 sections、checks 为空数组。
- 【阶段：生成】【阶段：修复】【阶段：修改】只输出：第一行为自查结论（例如「自查：15/15 通过」），然后是完整技能包，放在一个 \`\`\`\`text 代码块中，从 <<<WXSKILL spec=1>>> 开始到 <<<END WXSKILL>>> 结束。不要省略任何文件内容。
`;

function generateSystemPrompt() {
    const { blocks, spec } = load();
    const body = blocks['正文'].replace(/（在此粘贴 技能包格式规范\.md 的全部内容）\s*$/, '').trimEnd();
    return `${body}\n\n${spec.trim()}\n${APP_PROTOCOL}`;
}

/** 外部 AI 使用的完整提示词（正文 + 规范全文） */
function externalGeneratePrompt() {
    const { blocks, spec } = load();
    return blocks['正文'].replace(/（在此粘贴 技能包格式规范\.md 的全部内容）\s*$/, spec.trim());
}

function modifyPrompt({ request, bundle, external = false }) {
    const { blocks, spec } = load();
    return fillTemplate(blocks['修改已有技能包'], {
        '我的修改要求': request,
        '当前技能包': bundle,
        '规范全文': external ? spec.trim() : SPEC_IN_SYSTEM
    });
}

function fixPrompt({ issues, env, bundle, external = false }) {
    const { blocks, spec } = load();
    let t = fillTemplate(blocks['修复导入错误或试运行问题'], {
        '问题列表': issues,
        '试运行环境': env || '（未试运行）',
        '当前技能包': bundle
    });
    if (external) t += `\n\n规范全文：\n${spec.trim()}`;
    return t;
}

function reviewPrompt({ bundle }) {
    const { blocks, spec } = load();
    return fillTemplate(blocks['独立审查'], { '技能包': bundle, '规范全文': spec.trim() });
}

function fromExecutionPrompt({ note, script, intent, report, env }) {
    const { blocks } = load();
    return fillTemplate(blocks['从执行结果沉淀为技能'], {
        '用户补充说明': note,
        '原始脚本或命令': script,
        '执行意图': intent,
        '本次 AI 分析报告': report,
        '执行环境': env,
        '规范全文': SPEC_IN_SYSTEM
    });
}

module.exports = {
    load, extractBlocks, fillTemplate,
    generateSystemPrompt, externalGeneratePrompt, modifyPrompt, fixPrompt, reviewPrompt, fromExecutionPrompt,
    APP_PROTOCOL
};
