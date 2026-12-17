// 极简技能格式（v2）：每个技能 = 1 个只读脚本 + 1 段分析提示词。
// 负责 Markdown 导入导出、字段规范化、只读安全校验，以及旧版 .wxskill / 旧数据库记录的平滑迁移。

const crypto = require('crypto');
const yaml = require('js-yaml');
const { lintScript, bashSyntaxCheck } = require('./lint');

const DEFAULT_TIMEOUT_SEC = 120;
const MAX_TIMEOUT_SEC = 600;
const MAX_SCRIPT_CHARS = 200 * 1024;
const MAX_PROMPT_CHARS = 50 * 1024;

function normalizeNewlines(text) {
    return String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function slugify(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}

function generateId(name) {
    const base = slugify(name);
    const suffix = crypto.randomBytes(2).toString('hex');
    return `${base && base.length >= 3 ? base : 'skill'}-${suffix}`.slice(0, 64);
}

function ensureShebang(script) {
    const s = normalizeNewlines(script).trim();
    if (!s) return '';
    if (/^#!/.test(s)) return s + '\n';
    return '#!/usr/bin/env bash\n' + s + '\n';
}

function clampTimeout(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_SEC;
    return Math.max(5, Math.min(MAX_TIMEOUT_SEC, Math.round(n)));
}

function normalizeTags(tags) {
    const arr = Array.isArray(tags) ? tags : String(tags || '').split(/[,，、\s]+/);
    return [...new Set(arr.map(t => String(t || '').trim()).filter(Boolean))].slice(0, 10);
}

/** 序列化为人类可读的单文件 Markdown（方便查看、编辑和直接复制分享） */
function serializeSkillMd(skill) {
    const name = String(skill.name || '未命名技能').trim();
    const desc = String(skill.description || '').trim();
    const tags = normalizeTags(skill.tags);
    const timeout = clampTimeout(skill.timeout_sec);
    const sudo = !!skill.sudo;
    const script = ensureShebang(skill.script || '').replace(/\n+$/, '');
    const prompt = normalizeNewlines(skill.prompt || '').trim();

    const lines = [`# ${name}`];
    if (desc) lines.push('', `> ${desc.replace(/\n+/g, ' ')}`);
    const meta = [];
    if (skill.id) meta.push(`- ID：${skill.id}`);
    if (tags.length) meta.push(`- 标签：${tags.join(', ')}`);
    if (timeout !== DEFAULT_TIMEOUT_SEC) meta.push(`- 超时：${timeout}`);
    if (sudo) meta.push(`- sudo：是`);
    if (meta.length) lines.push('', ...meta);

    lines.push('', '## 采集脚本', '', '```bash', script, '```');
    lines.push('', '## 分析提示词', '', prompt || '请结合以上采集输出，总结异常现象、分析可能根因，并给出安全的只读核查命令和处置建议。');
    return lines.join('\n') + '\n';
}

/** 解析旧版 <<<WXSKILL spec=1>>> 文本，平滑降维为单脚本 + 提示词 */
function parseLegacyWxskill(raw) {
    const text = normalizeNewlines(raw);
    const start = text.indexOf('<<<WXSKILL');
    const body = start >= 0 ? text.slice(start) : text;
    const files = {};
    let cur = null;
    let buf = [];
    for (const line of body.split('\n')) {
        const trimmed = line.trim();
        if (/^<<<WXSKILL\b/.test(trimmed)) continue;
        if (/^<<<END WXSKILL>>>$/.test(trimmed)) break;
        const fm = trimmed.match(/^<<<FILE\s+(.+?)>>>$/);
        if (fm) {
            if (cur) files[cur] = buf.join('\n').trim();
            cur = fm[1].trim();
            buf = [];
            continue;
        }
        if (cur) buf.push(line);
    }
    if (cur) files[cur] = buf.join('\n').trim();

    let meta = {};
    try { meta = yaml.load(files['skill.yaml'] || '', { schema: yaml.JSON_SCHEMA }) || {}; } catch (e) { /* 忽略 */ }
    const scriptEntries = Array.isArray(meta.scripts) && meta.scripts.length
        ? meta.scripts.map(s => (typeof s === 'string' ? { file: s } : s))
        : Object.keys(files).filter(f => f.startsWith('scripts/')).sort().map(f => ({ file: f }));

    const mergedScript = mergeLegacyScripts(scriptEntries, files);
    const promptKey = (meta.ai && meta.ai.prompt) || 'prompt.md';
    const maxTimeout = scriptEntries.reduce((sum, s) => sum + (Number(s.timeout_sec) || 60), 0);

    return {
        id: meta.id ? String(meta.id).trim() : '',
        name: meta.name ? String(meta.name).trim() : '',
        description: meta.description ? String(meta.description).trim() : '',
        tags: normalizeTags(meta.tags),
        script: mergedScript,
        prompt: normalizeNewlines(files[promptKey] || '').trim(),
        timeout_sec: clampTimeout(maxTimeout || DEFAULT_TIMEOUT_SEC),
        sudo: scriptEntries.some(s => !!s.sudo)
    };
}

/** 合并旧版多脚本为单个可执行脚本（去掉后续脚本重复的 shebang 和 exit） */
function mergeLegacyScripts(scriptEntries, files) {
    const parts = [];
    scriptEntries.forEach((entry, idx) => {
        const content = normalizeNewlines(files[entry.file] || '').trim();
        if (!content) return;
        let cleaned = content;
        if (idx > 0) cleaned = cleaned.replace(/^#!.*\n?/, '');
        if (scriptEntries.length > 1) {
            // 多脚本合并时去掉末尾的 exit，避免前一个脚本提前退出导致后面不执行
            cleaned = cleaned.replace(/\n\s*exit\s+[^\n]*\s*$/, '');
        }
        if (entry.title && scriptEntries.length > 1) {
            parts.push(`# ---- ${entry.title} ----\n${cleaned}`);
        } else {
            parts.push(cleaned);
        }
    });
    return ensureShebang(parts.join('\n\n'));
}

/** 解析 Markdown（或 JSON / 旧 .wxskill）文本为技能对象 */
function parseSkillText(raw) {
    const text = normalizeNewlines(raw).trim();
    if (!text) return { ok: false, error: '内容为空' };

    // 1. 兼容旧版 .wxskill
    if (/<<<WXSKILL\b/.test(text)) {
        const s = parseLegacyWxskill(text);
        return { ok: true, skill: s, legacy: true };
    }

    // 2. 兼容 JSON
    if (text.startsWith('{') && text.endsWith('}')) {
        try {
            const obj = JSON.parse(text);
            if (obj && typeof obj === 'object') {
                return {
                    ok: true,
                    skill: {
                        id: String(obj.id || '').trim(),
                        name: String(obj.name || '').trim(),
                        description: String(obj.description || '').trim(),
                        tags: normalizeTags(obj.tags),
                        script: ensureShebang(obj.script || ''),
                        prompt: normalizeNewlines(obj.prompt || '').trim(),
                        timeout_sec: clampTimeout(obj.timeout_sec),
                        sudo: !!obj.sudo
                    }
                };
            }
        } catch (e) { /* 继续按 Markdown 解析 */ }
    }

    // 3. 标准 Markdown 格式
    const skill = { id: '', name: '', description: '', tags: [], script: '', prompt: '', timeout_sec: DEFAULT_TIMEOUT_SEC, sudo: false };

    // 提取第一个 bash/sh/shell 代码块作为采集脚本
    const fenceRe = /```(?:bash|sh|shell)?[ \t]*\n([\s\S]*?)```/i;
    const fm = text.match(fenceRe);
    if (fm) {
        skill.script = ensureShebang(fm[1]);
    }

    const beforeCode = fm ? text.slice(0, fm.index) : text;
    const afterCode = fm ? text.slice(fm.index + fm[0].length) : '';

    // 标题、说明、元信息
    const headLines = beforeCode.split('\n');
    const descParts = [];
    for (const rawLine of headLines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (/^##\s+/.test(line)) break; // 到了 "## 采集脚本" 等二级标题就停止扫描头部
        if (!skill.name && /^#\s+(.+)/.test(line)) {
            skill.name = line.replace(/^#\s+/, '').trim();
            continue;
        }
        if (/^>\s*/.test(line)) {
            descParts.push(line.replace(/^>\s*/, '').trim());
            continue;
        }
        const metaMatch = line.match(/^[-*]\s*(ID|id|标签|tags?|超时|timeout(?:_sec)?|sudo)\s*[：:]\s*(.+)$/i);
        if (metaMatch) {
            const k = metaMatch[1].toLowerCase();
            const v = metaMatch[2].trim();
            if (k === 'id') skill.id = slugify(v);
            else if (k === '标签' || k === 'tag' || k === 'tags') skill.tags = normalizeTags(v);
            else if (k === '超时' || k.startsWith('timeout')) skill.timeout_sec = clampTimeout(parseInt(v, 10));
            else if (k === 'sudo') skill.sudo = /^(true|yes|1|是|需要)$/i.test(v);
            continue;
        }
        if (!descParts.length && !/^```/.test(line)) {
            descParts.push(line);
        }
    }
    skill.description = descParts.join(' ').trim();

    // 提示词：优先取 "## 分析提示词"（或 "## 提示词" / "## Prompt"）之后的内容，否则取代码块后的全部文本
    const promptHeadingRe = /^##\s*(?:AI\s*)?(?:分析提示词|提示词|分析重点|Prompt)\s*$/im;
    const pm = afterCode.match(promptHeadingRe);
    if (pm) {
        skill.prompt = afterCode.slice(pm.index + pm[0].length).trim();
    } else {
        skill.prompt = afterCode.trim();
    }

    if (!skill.script && /^#!\s*\//.test(text)) {
        // 如果用户直接粘贴了一个纯 Shell 脚本，也友好兜底
        skill.script = ensureShebang(text);
        skill.name = '';
        skill.description = '';
        skill.prompt = '';
    }

    return { ok: true, skill };
}

/** 中危项的稳定标识，用于记录用户已确认的项（脚本内容变化后需重新确认） */
function riskKey(issue, script) {
    const line = String(String(script || '').split('\n')[issue.line - 1] || '').trim();
    return `${issue.rule}|${line}`;
}

/**
 * 校验并规范化技能数据。
 * @param {object} input { id?, name, description?, tags?, script, prompt?, timeout_sec?, sudo? }
 * @param {object} opts { syntaxCheck?: boolean }
 */
function validateSkill(input = {}, opts = {}) {
    const issues = [];
    const name = String(input.name || '').trim();
    const description = String(input.description || '').trim();
    const tags = normalizeTags(input.tags);
    const script = ensureShebang(input.script || '');
    const prompt = normalizeNewlines(input.prompt || '').trim();
    const timeout_sec = clampTimeout(input.timeout_sec);
    const sudo = !!input.sudo;
    const id = input.id && /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(String(input.id).trim())
        ? String(input.id).trim()
        : generateId(name || 'skill');

    if (!name) issues.push({ level: 'error', file: '技能信息', line: 0, rule: 'NAME', message: '请填写技能名称' });
    else if (name.length > 50) issues.push({ level: 'warning', file: '技能信息', line: 0, rule: 'NAME', message: '名称超过 50 字符，列表中可能显示不全' });

    if (!script.trim()) {
        issues.push({ level: 'error', file: '采集脚本', line: 0, rule: 'SCRIPT', message: '请填写采集脚本' });
    } else if (script.length > MAX_SCRIPT_CHARS) {
        issues.push({ level: 'error', file: '采集脚本', line: 0, rule: 'SCRIPT_SIZE', message: '采集脚本超过 200 KB 限制' });
    } else {
        issues.push(...lintScript('采集脚本', script));
        if (opts.syntaxCheck !== false) {
            const syn = bashSyntaxCheck('采集脚本', script);
            if (syn) issues.push(...syn);
        }
    }

    if (prompt.length > MAX_PROMPT_CHARS) {
        issues.push({ level: 'error', file: '分析提示词', line: 0, rule: 'PROMPT_SIZE', message: '分析提示词超过 50 KB 限制' });
    } else if (!prompt) {
        issues.push({ level: 'warning', file: '分析提示词', line: 0, rule: 'PROMPT_EMPTY', message: '还没有填写分析提示词，运行时将使用通用分析指令' });
    }

    const summary = { errors: 0, risk_high: 0, risk_medium: 0, warnings: 0 };
    for (const i of issues) {
        if (i.level === 'error') summary.errors++;
        else if (i.level === 'risk_high') summary.risk_high++;
        else if (i.level === 'risk_medium') summary.risk_medium++;
        else summary.warnings++;
    }

    const riskKeys = issues
        .filter(i => i.level === 'risk_medium')
        .map(i => ({ key: riskKey(i, script), issue: i }));

    return {
        ok: summary.errors === 0 && summary.risk_high === 0,
        needsRiskAck: riskKeys.length > 0,
        skill: { id, name, description, tags, script, prompt, timeout_sec, sudo },
        issues,
        riskKeys,
        summary
    };
}

/** 将旧版数据库记录（files + manifest）平滑转换为极简 v2 记录 */
function migrateLegacyRecord(rec) {
    if (!rec || typeof rec !== 'object') return null;
    if (typeof rec.script === 'string' && !rec.files) {
        // 已经是 v2 结构
        return {
            id: rec.id,
            name: rec.name || '未命名技能',
            description: rec.description || '',
            tags: normalizeTags(rec.tags),
            script: ensureShebang(rec.script),
            prompt: normalizeNewlines(rec.prompt || '').trim(),
            timeout_sec: clampTimeout(rec.timeout_sec),
            sudo: !!rec.sudo,
            source: rec.source || 'local',
            modified: !!rec.modified,
            pinned: !!rec.pinned,
            hidden: !!rec.hidden,
            last_hosts: Array.isArray(rec.last_hosts) ? rec.last_hosts : [],
            last_run: rec.last_run || null,
            risk_ack: Array.isArray(rec.risk_ack) ? rec.risk_ack : [],
            content_hash: rec.content_hash || '',
            created_at: rec.created_at || new Date().toISOString(),
            updated_at: rec.updated_at || new Date().toISOString()
        };
    }

    // 旧版 v1 结构：{ files, manifest, mode, ... }
    if (rec.status === 'draft') return null; // 废弃旧草稿
    const files = rec.files || {};
    const m = rec.manifest || {};
    const scriptEntries = Array.isArray(m.scripts) && m.scripts.length
        ? m.scripts
        : Object.keys(files).filter(f => f.startsWith('scripts/')).sort().map(f => ({ file: f }));
    const script = mergeLegacyScripts(scriptEntries, files);
    const promptKey = (m.ai && m.ai.prompt) || 'prompt.md';
    const prompt = normalizeNewlines(files[promptKey] || '').trim();
    const maxTimeout = scriptEntries.reduce((sum, s) => sum + (Number(s.timeout_sec) || 60), 0);

    return {
        id: rec.id || generateId(rec.name),
        name: rec.name || m.name || '未命名技能',
        description: rec.description || m.description || '',
        tags: normalizeTags(rec.tags || m.tags),
        script,
        prompt,
        timeout_sec: clampTimeout(maxTimeout || DEFAULT_TIMEOUT_SEC),
        sudo: scriptEntries.some(s => !!s.sudo),
        source: rec.source === 'builtin' ? 'builtin' : (rec.source === 'imported' ? 'imported' : 'local'),
        modified: false,
        pinned: !!rec.pinned,
        hidden: !!rec.hidden,
        last_hosts: Array.isArray(rec.last_hosts) ? rec.last_hosts : [],
        last_run: rec.last_run || null,
        risk_ack: [],
        content_hash: '',
        created_at: rec.created_at || new Date().toISOString(),
        updated_at: rec.updated_at || new Date().toISOString()
    };
}

module.exports = {
    DEFAULT_TIMEOUT_SEC,
    MAX_TIMEOUT_SEC,
    normalizeNewlines,
    slugify,
    generateId,
    ensureShebang,
    clampTimeout,
    normalizeTags,
    serializeSkillMd,
    parseSkillText,
    parseLegacyWxskill,
    validateSkill,
    riskKey,
    migrateLegacyRecord
};
