// 采集输出的解析、脱敏、按段截断与报告解析（纯函数，不依赖 Electron）。

const crypto = require('crypto');

const SECTION_RE = /^===\s*(.*?)\s*===\s*$/;
const MARKER_RE = /^\s*\[(CRIT|WARN|INFO|SKIPPED|TIMEOUT|ERROR)\]/;

function sha1(s) {
    return crypto.createHash('sha1').update(String(s)).digest('hex');
}

/**
 * 解析脚本的 stdout：按 `=== 标题 ===` 分段并统计标记。
 * 即使脚本没写分段标题，也会作为单段完整保留。
 */
function parseScriptOutput(stdout) {
    const lines = String(stdout || '').replace(/\r\n?/g, '\n').split('\n');
    const markers = { CRIT: 0, WARN: 0, INFO: 0, SKIPPED: 0, TIMEOUT: 0, ERROR: 0 };
    const sections = [];
    let cur = { title: '', lines: [], crit: false, warn: false };

    const closeSection = () => {
        const text = cur.lines.join('\n').replace(/\n+$/, '');
        if (cur.title || text.trim()) sections.push({ title: cur.title, text, crit: cur.crit, warn: cur.warn });
    };

    for (const line of lines) {
        const sm = line.match(SECTION_RE);
        if (sm) {
            closeSection();
            cur = { title: sm[1], lines: [], crit: false, warn: false };
            continue;
        }
        const mm = line.match(MARKER_RE);
        if (mm) {
            markers[mm[1]]++;
            if (mm[1] === 'CRIT') cur.crit = true;
            if (mm[1] === 'WARN' || mm[1] === 'ERROR' || mm[1] === 'TIMEOUT') cur.warn = true;
        }
        cur.lines.push(line);
    }
    closeSection();
    return { sections, markers, text: lines.join('\n').replace(/\n+$/, '') };
}

// ---------------------------------------------------------------------------
// 脱敏与 IP 别名映射
// ---------------------------------------------------------------------------

const IPV4_RE = /(?<![\d.])((?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3})(?![\d.])/g;
const KEEP_IPS = new Set(['127.0.0.1', '0.0.0.0', '255.255.255.255', '255.255.255.0']);

/**
 * IP 别名表：同一次运行中同一个 IP 始终映射到同一个别名（IP_1 / IP_2），
 * AI 分析完成后再还原成真实 IP。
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

/** 发送给 AI 前的脱敏：私钥、password=/token=、Bearer、URL 口令、AWS Key 及 IP 别名 */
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
// 截断与多机去重
// ---------------------------------------------------------------------------

function clipMiddle(text, maxChars) {
    const s = String(text || '');
    if (s.length <= maxChars) return s;
    const marker = `\n...[已截断：原 ${s.length} 字符，保留首尾]...\n`;
    const side = Math.max(50, Math.floor((maxChars - marker.length) / 2));
    return s.slice(0, side) + marker + s.slice(-side);
}

/** 按段落优先级压缩到预算内：[CRIT] > [WARN] > 其余按原顺序 */
function fitSections(sections, budget) {
    const render = s => (s.title ? `=== ${s.title} ===\n` : '') + s.text;
    const full = sections.map(render).join('\n\n');
    if (full.length <= budget) return { text: full, truncated: false, dropped: [] };

    let remaining = budget;
    const order = sections.map((s, i) => ({ s, i, pri: s.crit ? 0 : s.warn ? 1 : 2 }))
        .sort((a, b) => a.pri - b.pri || a.i - b.i);
    const chosen = new Map();
    for (const { s, i } of order) {
        const piece = (s.title ? `=== ${s.title} ===\n` : '') + s.text;
        const stub = (s.title ? `=== ${s.title} ===\n` : '') + `[已截断：本段原 ${s.text.length} 字符]`;
        if (piece.length + 2 <= remaining) {
            chosen.set(i, piece);
            remaining -= piece.length + 2;
        } else if (remaining > stub.length + 400 && (s.crit || s.warn)) {
            const room = remaining - (s.title ? s.title.length + 8 : 0) - 2;
            chosen.set(i, (s.title ? `=== ${s.title} ===\n` : '') + clipMiddle(s.text, room));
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
    let text = parts.join('\n\n');
    if (text.length > budget) text = clipMiddle(text, budget);
    return { text, truncated: true, dropped };
}

/** 组装单台主机的段落（已脱敏） */
function buildHostSections(sr, redact) {
    if (!sr) return [];
    const sections = [];
    const status = sr.error ? `执行失败：${sr.error}` : sr.timed_out ? `超时（${sr.timeout_sec}s），以下为超时前的输出` : `退出码 ${sr.exit_code}`;
    sections.push({ title: `执行状态（${status}）`, text: '', crit: !!(sr.error || sr.timed_out), warn: false });
    const parsed = sr.parsed || parseScriptOutput(sr.stdout);
    for (const sec of parsed.sections || []) {
        sections.push({ title: sec.title, text: redact(sec.text), crit: sec.crit, warn: sec.warn });
    }
    const err = String(sr.stderr || '').trim();
    if (err) sections.push({ title: 'stderr 错误输出', text: redact(clipMiddle(err, 3000)), crit: false, warn: true });
    return sections.map(s => ({ ...s, text: s.text || '' }));
}

function buildHostInput(sr, budget, redact) {
    return fitSections(buildHostSections(sr, redact), budget);
}

/** 合并分析去重：多台主机完全相同的段落只发一次 */
function dedupeSections(hosts) {
    const counts = new Map();
    for (const h of hosts) {
        const seenInHost = new Set();
        for (const s of h.sections) {
            if (!s.text || s.text.length < 80) continue;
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
// AI 报告解析
// ---------------------------------------------------------------------------

const SEVERITIES = ['严重', '警告', '正常'];
const SEVERITY_CODE = { '严重': 'critical', '警告': 'warning', '正常': 'normal' };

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

module.exports = {
    parseScriptOutput,
    redactForAi,
    IpAliasMap,
    clipMiddle,
    fitSections,
    buildHostInput,
    buildHostSections,
    dedupeSections,
    extractSeverity,
    extractHostSeverities,
    parseJsonLoose
};
