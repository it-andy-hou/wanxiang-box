// 采集输出的解析、脱敏与截断，见规范第 5 节和需求文档 5.6。
// 纯函数，不依赖 Electron。

const crypto = require('crypto');

const CHECK_STATUSES = ['ok', 'warn', 'fail', 'unknown', 'skip'];
const STATUS_RANK = { fail: 4, warn: 3, unknown: 2, ok: 1, skip: 0 };
const SECTION_RE = /^===\s*(.*?)\s*===\s*$/;
const MARKER_RE = /^\s*\[(CRIT|WARN|INFO|SKIPPED|TIMEOUT|ERROR)\]/;

function sha1(s) {
    return crypto.createHash('sha1').update(String(s)).digest('hex');
}

/** 解析 key=value 序列，值可以用双引号包裹（\" 与 \\ 转义） */
function parseKv(text) {
    const out = {};
    const errors = [];
    let i = 0;
    const s = String(text || '');
    while (i < s.length) {
        while (i < s.length && /\s/.test(s[i])) i++;
        if (i >= s.length) break;
        const km = s.slice(i).match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
        if (!km) {
            errors.push(`无法解析「${s.slice(i, i + 30)}」`);
            break;
        }
        const key = km[1];
        i += km[0].length;
        let value = '';
        if (s[i] === '"') {
            i++;
            let closed = false;
            while (i < s.length) {
                const c = s[i];
                if (c === '\\' && i + 1 < s.length) { value += s[i + 1]; i += 2; continue; }
                if (c === '"') { closed = true; i++; break; }
                value += c;
                i++;
            }
            if (!closed) errors.push(`${key} 的引号没有闭合`);
        } else {
            while (i < s.length && !/\s/.test(s[i])) value += s[i++];
        }
        if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = value;
    }
    return { values: out, errors };
}

/**
 * 解析单个脚本的 stdout。
 * @returns {{
 *   sections: [{ title, text, crit, warn }],
 *   markers: { CRIT, WARN, INFO, SKIPPED, TIMEOUT, ERROR },
 *   checks: [{ id, status, value, unit, threshold, detail, line }],
 *   facts: [{ key, value }],
 *   exports: { KEY: value },
 *   parseErrors: [{ line, message, raw }],
 *   text: string   // 去掉 ##EXPORT 行后的文本（给 AI 和结果页）
 * }}
 */
function parseScriptOutput(stdout) {
    const lines = String(stdout || '').replace(/\r\n?/g, '\n').split('\n');
    const markers = { CRIT: 0, WARN: 0, INFO: 0, SKIPPED: 0, TIMEOUT: 0, ERROR: 0 };
    const checks = [];
    const facts = [];
    const exports = {};
    const parseErrors = [];
    const kept = [];
    const sections = [];
    let cur = { title: '', lines: [], crit: false, warn: false };

    const closeSection = () => {
        const text = cur.lines.join('\n').replace(/\n+$/, '');
        if (cur.title || text.trim()) sections.push({ title: cur.title, text, crit: cur.crit, warn: cur.warn });
    };

    lines.forEach((line, idx) => {
        const lineNo = idx + 1;
        if (line.startsWith('##EXPORT ')) {
            const { values, errors } = parseKv(line.slice(9));
            if (errors.length || !values.key) {
                parseErrors.push({ line: lineNo, message: `##EXPORT 解析失败：${errors.join('；') || '缺少 key'}`, raw: line });
            } else if (!/^[A-Z][A-Z0-9_]*$/.test(values.key) || values.key.startsWith('WX_')) {
                parseErrors.push({ line: lineNo, message: `##EXPORT 的 key「${values.key}」不合法`, raw: line });
            } else {
                exports[values.key] = String(values.value || '').slice(0, 1000);
            }
            return; // 不进入正文
        }
        if (line.startsWith('##CHECK ')) {
            const { values, errors } = parseKv(line.slice(8));
            if (errors.length) parseErrors.push({ line: lineNo, message: `##CHECK 解析失败：${errors.join('；')}`, raw: line });
            if (!values.id) parseErrors.push({ line: lineNo, message: '##CHECK 缺少 id', raw: line });
            else if (!CHECK_STATUSES.includes(values.status)) {
                parseErrors.push({ line: lineNo, message: `##CHECK ${values.id} 的 status「${values.status || ''}」不合法（应为 ${CHECK_STATUSES.join('/')}）`, raw: line });
                checks.push({ id: values.id, status: 'unknown', value: values.value || '', unit: values.unit || '', threshold: values.threshold || '', detail: `状态值不合法：${values.status || '空'}`, line: lineNo });
            } else {
                checks.push({
                    id: values.id,
                    status: values.status,
                    value: values.value === undefined ? '' : values.value,
                    unit: values.unit || '',
                    threshold: values.threshold || '',
                    detail: String(values.detail || '').slice(0, 300),
                    line: lineNo
                });
            }
        } else if (line.startsWith('##FACT ')) {
            const { values, errors } = parseKv(line.slice(7));
            if (errors.length || !values.key) parseErrors.push({ line: lineNo, message: `##FACT 解析失败：${errors.join('；') || '缺少 key'}`, raw: line });
            else facts.push({ key: values.key, value: String(values.value || '').slice(0, 500) });
        }

        const sm = line.match(SECTION_RE);
        if (sm) {
            closeSection();
            cur = { title: sm[1], lines: [], crit: false, warn: false };
            kept.push(line);
            return;
        }
        const mm = line.match(MARKER_RE);
        if (mm) {
            markers[mm[1]]++;
            if (mm[1] === 'CRIT') cur.crit = true;
            if (mm[1] === 'WARN') cur.warn = true;
        }
        if (line.startsWith('##CHECK ')) {
            const st = (parseKv(line.slice(8)).values.status || '');
            if (st === 'fail') cur.crit = true;
            if (st === 'warn') cur.warn = true;
        }
        cur.lines.push(line);
        kept.push(line);
    });
    closeSection();
    return { sections, markers, checks, facts, exports, parseErrors, text: kept.join('\n').replace(/\n+$/, '') };
}

/**
 * 汇总一台主机所有脚本的检查项，按清单声明校验。
 * 返回 { checks: [...按清单顺序 + 未声明项], problems: [string], status }
 */
function collectHostChecks(manifest, scriptResults) {
    const declared = new Map((manifest.checks || []).map(c => [c.id, c]));
    const seen = new Map();
    const problems = [];
    const extra = [];
    for (const sr of scriptResults) {
        for (const c of (sr.parsed && sr.parsed.checks) || []) {
            if (seen.has(c.id)) {
                problems.push(`检查项 ${c.id} 重复上报（${sr.file} 第 ${c.line} 行），只取第一条`);
                continue;
            }
            seen.set(c.id, { ...c, file: sr.file });
            if (!declared.has(c.id)) {
                problems.push(`检查项 ${c.id} 没有在 checks 中声明（${sr.file} 第 ${c.line} 行）`);
                extra.push(c.id);
            }
        }
    }
    const checks = [];
    for (const [id, def] of declared) {
        const got = seen.get(id);
        if (got) {
            checks.push({ id, name: def.name, category: def.category, unit: got.unit || def.unit, status: got.status, value: got.value, threshold: got.threshold, detail: got.detail, file: got.file });
        } else {
            problems.push(`检查项 ${id} 没有上报`);
            checks.push({ id, name: def.name, category: def.category, unit: def.unit, status: 'unknown', value: '', threshold: '', detail: '未上报', missing: true });
        }
    }
    for (const id of extra) {
        const got = seen.get(id);
        checks.push({ id, name: id, category: '未声明', unit: got.unit, status: got.status, value: got.value, threshold: got.threshold, detail: got.detail, file: got.file, undeclared: true });
    }
    return { checks, problems, status: worstStatus(checks.map(c => c.status)) };
}

function worstStatus(statuses) {
    let w = 'ok';
    for (const s of statuses) if ((STATUS_RANK[s] || 0) > (STATUS_RANK[w] || 0)) w = s;
    return statuses.length ? w : 'unknown';
}

// ---------------------------------------------------------------------------
// 脱敏
// ---------------------------------------------------------------------------

/** 把口令参数原文替换为 ***（保存原始输出前执行） */
function redactSecrets(text, secrets = []) {
    let s = String(text || '');
    const list = secrets.map(String).filter(v => v.length >= 4).sort((a, b) => b.length - a.length);
    for (const v of list) s = s.split(v).join('***');
    return s;
}

const IPV4_RE = /(?<![\d.])((?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3})(?![\d.])/g;
const KEEP_IPS = new Set(['127.0.0.1', '0.0.0.0', '255.255.255.255', '255.255.255.0']);

/**
 * IP 别名表：同一次运行中同一个 IP 始终映射到同一个别名。
 * toJSON() 后保存在本地，用于把 AI 报告中的别名还原。
 */
class IpAliasMap {
    constructor(data) {
        this.forward = new Map(Object.entries((data && data.forward) || {}));
        this.next = (data && data.next) || 1;
    }
    alias(ip) {
        if (!this.forward.has(ip)) this.forward.set(ip, `IP_${this.next++}`);
        return this.forward.get(ip);
    }
    restore(text) {
        if (!this.forward.size) return String(text || '');
        const back = new Map([...this.forward].map(([ip, a]) => [a, ip]));
        return String(text || '').replace(/\bIP_(\d+)\b/g, m => back.get(m) || m);
    }
    toJSON() {
        return { forward: Object.fromEntries(this.forward), next: this.next };
    }
}

/**
 * 发送给 AI 前的脱敏。mode: alias | mask | keep。
 * 私钥、password=/token= 类键值、Bearer、URL 中的口令、AWS Key 始终替换。
 */
function redactForAi(text, { mode = 'alias', aliasMap = null } = {}) {
    let s = String(text || '');
    s = s.replace(/-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
    s = s.replace(/\b(password|passwd|pwd|token|access_token|refresh_token|api[_-]?key|secret|client_secret|requirepass|masterauth)\b(["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1$2[REDACTED]');
    s = s.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/-]+=*/gi, '$1 [REDACTED]');
    s = s.replace(/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s/]+(@)/gi, '$1[REDACTED]$2');
    s = s.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]');
    if (mode === 'mask') {
        s = s.replace(IPV4_RE, ip => KEEP_IPS.has(ip) ? ip : '[IP]');
    } else if (mode === 'alias') {
        const map = aliasMap || new IpAliasMap();
        s = s.replace(IPV4_RE, ip => KEEP_IPS.has(ip) ? ip : map.alias(ip));
    }
    return s;
}

// ---------------------------------------------------------------------------
// 截断与组装
// ---------------------------------------------------------------------------

function clipMiddle(text, maxChars) {
    const s = String(text || '');
    if (s.length <= maxChars) return s;
    const marker = `\n...[已截断：原 ${s.length} 字符，保留首尾]...\n`;
    const side = Math.max(50, Math.floor((maxChars - marker.length) / 2));
    return s.slice(0, side) + marker + s.slice(-side);
}

/**
 * 按段落优先级把一组段落压缩到预算内（需求 5.6 第 4 步）：
 * ##CHECK/##FACT 行始终保留 → 含 [CRIT] 的段落 → 含 [WARN] 的段落 → 其余按原顺序。
 * 放不下的段落保留标题和「已截断」说明。返回 { text, truncated, dropped: [title] }
 */
function fitSections(sections, budget) {
    const render = s => (s.title ? `=== ${s.title} ===\n` : '') + s.text;
    const full = sections.map(render).join('\n\n');
    if (full.length <= budget) return { text: full, truncated: false, dropped: [] };

    const checkLines = [];
    for (const s of sections) {
        for (const l of s.text.split('\n')) if (/^##(CHECK|FACT) /.test(l)) checkLines.push(l);
    }
    const checksBlock = checkLines.length ? `=== 检查项结果（完整保留） ===\n${checkLines.join('\n')}` : '';
    let remaining = budget - checksBlock.length - 2;

    const order = sections.map((s, i) => ({ s, i, pri: s.crit ? 0 : s.warn ? 1 : 2 }))
        .sort((a, b) => a.pri - b.pri || a.i - b.i);
    const chosen = new Map();
    for (const { s, i } of order) {
        const body = checkLines.length ? s.text.split('\n').filter(l => !/^##(CHECK|FACT) /.test(l)).join('\n') : s.text;
        const piece = (s.title ? `=== ${s.title} ===\n` : '') + body;
        const stub = (s.title ? `=== ${s.title} ===\n` : '') + `[已截断：本段原 ${body.length} 字符]`;
        if (piece.length + 2 <= remaining) {
            chosen.set(i, piece);
            remaining -= piece.length + 2;
        } else if (remaining > stub.length + 400 && (s.crit || s.warn)) {
            const room = remaining - (s.title ? s.title.length + 8 : 0) - 2;
            chosen.set(i, (s.title ? `=== ${s.title} ===\n` : '') + clipMiddle(body, room));
            remaining = 0;
        } else {
            chosen.set(i, stub);
            remaining -= stub.length + 2;
        }
    }
    const dropped = [];
    const parts = sections.map((s, i) => {
        const p = chosen.get(i);
        if (/\[已截断/.test(p)) dropped.push(s.title || '(开头)');
        return p;
    });
    let text = (checksBlock ? checksBlock + '\n\n' : '') + parts.join('\n\n');
    if (text.length > budget) text = clipMiddle(text, budget);
    return { text, truncated: true, dropped };
}

/**
 * 组装一台主机给 AI 的输入文本（已脱敏）。
 * scriptResults: [{ file, title, exit_code, timed_out, error, parsed, stderr }]
 * 返回 { text, truncated, dropped }
 */
function buildHostInput(scriptResults, budget, redact) {
    return fitSections(buildHostSections(scriptResults, redact), budget);
}

/** 一台主机所有脚本的段落（已脱敏），每个脚本前加一个状态段 */
function buildHostSections(scriptResults, redact) {
    const sections = [];
    for (const sr of scriptResults) {
        const status = sr.error ? `执行失败：${sr.error}` : sr.timed_out ? `超时（${sr.timeout_sec}s），以下为超时前的输出` : `退出码 ${sr.exit_code}`;
        sections.push({ title: `脚本 ${sr.title}（${status}）`, text: '', crit: !!(sr.error || sr.timed_out), warn: false });
        for (const sec of (sr.parsed && sr.parsed.sections) || []) {
            sections.push({ title: sec.title, text: redact(sec.text), crit: sec.crit, warn: sec.warn });
        }
        const err = String(sr.stderr || '').trim();
        if (err) sections.push({ title: `${sr.title} 的 stderr`, text: redact(clipMiddle(err, 3000)), crit: false, warn: true });
    }
    return sections.map(s => ({ ...s, text: s.text || '' }));
}

/**
 * 合并分析：完全相同的段落只发送一次（需求 5.7.2）。
 * hosts: [{ name, sections: [{title, text, crit, warn}] }]（已脱敏）
 * 返回 { shared: [{ title, text, hosts: [name] }], perHost: [{ name, sections }] }
 */
function dedupeSections(hosts) {
    const counts = new Map();
    for (const h of hosts) {
        const seenInHost = new Set();
        for (const s of h.sections) {
            if (!s.text || s.text.length < 80) continue; // 很短的段落不值得去重
            const key = sha1(s.title + '\n' + s.text);
            if (seenInHost.has(key)) continue;
            seenInHost.add(key);
            if (!counts.has(key)) counts.set(key, { title: s.title, text: s.text, crit: s.crit, warn: s.warn, hosts: [] });
            counts.get(key).hosts.push(h.name);
        }
    }
    const shared = [...counts.values()].filter(v => v.hosts.length >= 2);
    const sharedKeys = new Map(shared.map((v, i) => [sha1(v.title + '\n' + v.text), i + 1]));
    const perHost = hosts.map(h => ({
        name: h.name,
        sections: h.sections.map(s => {
            const idx = sharedKeys.get(sha1(s.title + '\n' + s.text));
            return idx ? { title: s.title, text: `（与共同段落 #${idx} 相同）`, crit: false, warn: false } : s;
        })
    }));
    return { shared, perHost };
}

// ---------------------------------------------------------------------------
// AI 结果解析
// ---------------------------------------------------------------------------

const SEVERITIES = ['严重', '警告', '正常'];
const SEVERITY_CODE = { '严重': 'critical', '警告': 'warning', '正常': 'normal' };

/** 从逐台报告中提取严重级别：critical | warning | normal | unknown */
function extractSeverity(report) {
    const s = String(report || '');
    const m = s.match(/严重级别\s*[*_]*\s*[：:]\s*[*_]*\s*(严重|警告|正常)/);
    if (m) return SEVERITY_CODE[m[1]];
    const idx = s.search(/结论摘要/);
    if (idx >= 0) {
        const head = s.slice(idx, idx + 400);
        for (const lv of SEVERITIES) if (head.includes(lv)) return SEVERITY_CODE[lv];
    }
    return 'unknown';
}

/** 从合并报告的主机概况表中提取每台主机的严重级别：{ hostName: code } */
function extractHostSeverities(report, hostNames) {
    const result = {};
    const lines = String(report || '').split('\n');
    for (const line of lines) {
        if (!/^\s*\|/.test(line)) continue;
        const cells = line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.replace(/[*`]/g, '').trim());
        if (cells.length < 2) continue;
        const lv = cells.find(c => SEVERITIES.includes(c));
        if (!lv) continue;
        const host = hostNames.find(n => cells[0] === n) || hostNames.find(n => cells[0].includes(n));
        if (host && !result[host]) result[host] = SEVERITY_CODE[lv];
    }
    return result;
}

/** 宽松解析 JSON：去围栏、截取大括号 */
function parseJsonLoose(text) {
    const raw = String(text || '').trim();
    const candidates = [raw];
    const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) candidates.push(fence[1].trim());
    const a = raw.indexOf('{');
    const b = raw.lastIndexOf('}');
    if (a >= 0 && b > a) candidates.push(raw.slice(a, b + 1));
    for (const c of candidates) {
        try {
            const d = JSON.parse(c);
            if (d && typeof d === 'object') return d;
        } catch (e) { /* 下一个 */ }
    }
    return null;
}

/** 校验并清洗检查模式的 AI 解读 */
function normalizeCheckAnalysis(data, hostNames) {
    if (!data || typeof data !== 'object') return null;
    const str = (v, n = 4000) => String(v == null ? '' : v).slice(0, n);
    const list = v => (Array.isArray(v) ? v : []).map(x => str(x, 1000)).filter(Boolean).slice(0, 20);
    const names = new Set(hostNames);
    const pri = v => (['high', 'medium', 'low'].includes(v) ? v : 'medium');
    return {
        summary: str(data.summary),
        hosts: (Array.isArray(data.hosts) ? data.hosts : []).slice(0, 200).map(h => ({
            host: str(h && h.host, 200),
            known: names.has(str(h && h.host, 200)),
            analysis: str(h && h.analysis),
            recommendations: list(h && h.recommendations),
            priority: pri(h && h.priority)
        })).filter(h => h.host),
        common_issues: (Array.isArray(data.common_issues) ? data.common_issues : []).slice(0, 30).map(c => ({
            title: str(c && c.title, 200),
            hosts: (Array.isArray(c && c.hosts) ? c.hosts : []).map(x => str(x, 200)).slice(0, 200),
            analysis: str(c && c.analysis),
            recommendations: list(c && c.recommendations)
        })).filter(c => c.title || c.analysis)
    };
}

module.exports = {
    parseKv,
    parseScriptOutput,
    collectHostChecks,
    worstStatus,
    redactSecrets,
    redactForAi,
    IpAliasMap,
    clipMiddle,
    fitSections,
    buildHostInput,
    buildHostSections,
    dedupeSections,
    extractSeverity,
    extractHostSeverities,
    parseJsonLoose,
    normalizeCheckAnalysis,
    CHECK_STATUSES,
    STATUS_RANK
};
