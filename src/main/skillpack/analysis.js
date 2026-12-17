// 技能运行结果的 AI 分析编排：脱敏 → 组装输入（多机自动去重）→ 调用大模型 → 还原 IP 别名并提取严重级别。

const crypto = require('crypto');
const out = require('./output');
const { buildReportMessages } = require('./prompts');

const ANALYSIS_TIMEOUT_MS = 240000;
const AI_CONCURRENCY = 3;
const MERGED_MAX_HOSTS = 10;
const SINGLE_INPUT_BUDGET = 40000;
const MERGED_INPUT_BUDGET = 90000;
const SHARED_BUDGET_RATIO = 0.4;

async function pool(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            results[i] = await fn(items[i], i);
        }
    });
    await Promise.all(workers);
    return results;
}

function newId(prefix) {
    return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * 报告分析（≤10 台多机自动合并，单机或 >10 台逐台分析）。
 * hostResults: [{ host_id, host_name, env, error, script: { exit_code, timed_out, error, stdout, stderr, timeout_sec } }]
 */
async function analyzeReport({ aiService, skill, note = '', hostResults = [], scope, aliasMap, chatOptions = {} }) {
    const redact = t => out.redactForAi(t, { mode: 'alias', aliasMap });
    const hosts = hostResults.map(h => ({
        ...h,
        script: h.script ? { ...h.script, parsed: h.script.parsed || out.parseScriptOutput(h.script.stdout) } : null
    }));
    const usable = hosts.filter(h => !h.error && h.script);
    const analyses = [];

    const call = async (messages, meta) => {
        const a = { id: newId('ana'), kind: 'report', ...meta, messages, created_at: new Date().toISOString() };
        try {
            const res = await aiService.chat(messages, { timeout: ANALYSIS_TIMEOUT_MS, purpose: 'skill_analysis', scriptName: skill.name, ...chatOptions });
            a.content = aliasMap ? aliasMap.restore(res.content) : res.content;
            a.usage = res.usage || null;
            a.log_id = res.logId;
            a.status = 'success';
        } catch (e) {
            a.status = 'failed';
            a.error = e.message;
            a.content = '';
        }
        return a;
    };

    const effectiveScope = scope || (hosts.length > 1 && hosts.length <= MERGED_MAX_HOSTS ? 'merged' : 'per_host');

    if (effectiveScope === 'merged' && hosts.length > 1) {
        if (hosts.length > MERGED_MAX_HOSTS) throw new Error(`合并分析最多支持 ${MERGED_MAX_HOSTS} 台主机`);
        const perHostSections = usable.map(h => ({ name: h.host_name, sections: out.buildHostSections(h.script, redact) }));
        const { shared, perHost } = out.dedupeSections(perHostSections);
        let sharedUsed = 0;
        const sharedKept = [];
        for (const s of shared) {
            const len = s.title.length + s.text.length + 60;
            if (sharedUsed + len > Math.floor(MERGED_INPUT_BUDGET * SHARED_BUDGET_RATIO)) break;
            sharedKept.push(s);
            sharedUsed += len;
        }
        const perBudget = Math.max(3000, Math.min(SINGLE_INPUT_BUDGET, Math.floor((MERGED_INPUT_BUDGET - sharedUsed) / Math.max(1, usable.length))));
        const inputs = hosts.map(h => {
            if (h.error || !h.script) return { name: h.host_name, env: h.env, failed: h.error || '采集失败' };
            const ph = perHost.find(p => p.name === h.host_name);
            const orig = perHostSections.find(p => p.name === h.host_name);
            const sections = ph.sections.map((s, i) => {
                const m = /^（与共同段落 #(\d+) 相同）$/.exec(s.text);
                if (!m) return s;
                const idx = Number(m[1]) - 1;
                const keptIdx = sharedKept.indexOf(shared[idx]);
                return keptIdx >= 0 ? { ...s, text: `（与共同段落 #${keptIdx + 1} 相同）` } : orig.sections[i];
            });
            const fit = out.fitSections(sections, perBudget);
            return { name: h.host_name, env: h.env, text: fit.text, truncated: fit.truncated };
        });
        const messages = buildReportMessages({ skill, note, scope: 'merged', hosts: inputs, shared: sharedKept });
        const a = await call(messages, { scope: 'merged' });
        if (a.status === 'success') {
            a.severities = out.extractHostSeverities(a.content, hosts.map(h => h.host_name));
            a.severity = out.extractSeverity(a.content);
        }
        a.input_truncated = inputs.some(i => i.truncated);
        analyses.push(a);
        return analyses;
    }

    const results = await pool(usable, AI_CONCURRENCY, async (h) => {
        const fit = out.buildHostInput(h.script, SINGLE_INPUT_BUDGET, redact);
        const messages = buildReportMessages({ skill, note, scope: 'per_host', hosts: [{ name: h.host_name, env: h.env, text: fit.text }] });
        const a = await call(messages, { scope: 'per_host', host_id: h.host_id, host_name: h.host_name });
        a.input_truncated = fit.truncated;
        if (a.status === 'success') a.severity = out.extractSeverity(a.content);
        return a;
    });
    analyses.push(...results);
    return analyses;
}

module.exports = {
    analyzeReport,
    MERGED_MAX_HOSTS,
    SINGLE_INPUT_BUDGET,
    MERGED_INPUT_BUDGET,
    ANALYSIS_TIMEOUT_MS
};
