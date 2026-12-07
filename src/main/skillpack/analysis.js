// 技能运行结果的 AI 分析编排（需求文档 5.7）：组装输入 → 调用模型 → 解析结果。
// 不直接读写数据库，由 SkillPackService 负责持久化。

const crypto = require('crypto');
const out = require('./output');
const { buildReportMessages, buildCheckMessages } = require('./prompts');

const ANALYSIS_TIMEOUT_MS = 240000;
const AI_CONCURRENCY = 3;
const MERGED_MAX_HOSTS = 10;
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
 * hostResults: [{ host_id, host_name, env, error, scripts: [{ ..., stdout, stderr }] }]
 * 为每个脚本补充 parsed，返回同结构
 */
function attachParsed(hostResults) {
    return hostResults.map(h => ({
        ...h,
        scripts: (h.scripts || []).map(s => ({ ...s, parsed: s.parsed || out.parseScriptOutput(s.stdout) }))
    }));
}

/**
 * 报告模式分析。
 * @returns {Promise<[{ id, scope, host_id?, content, severity, severities?, messages, usage, model, error }]>}
 */
async function analyzeReport({ aiService, manifest, promptMd, params, hostResults, scope, aliasMap, chatOptions = {} }) {
    const redact = t => out.redactForAi(t, { mode: manifest.ai.redact_ip, aliasMap });
    const hosts = attachParsed(hostResults);
    const usable = hosts.filter(h => !h.error);
    const analyses = [];

    const call = async (messages, meta) => {
        const a = { id: newId('ana'), kind: 'report', ...meta, messages, created_at: new Date().toISOString() };
        try {
            const res = await aiService.chat(messages, { timeout: ANALYSIS_TIMEOUT_MS, purpose: 'skill_analysis', scriptName: manifest.name, ...chatOptions });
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

    if (scope === 'merged' && hosts.length > 1) {
        if (hosts.length > MERGED_MAX_HOSTS) throw new Error(`合并分析最多支持 ${MERGED_MAX_HOSTS} 台主机`);
        const perHostSections = usable.map(h => ({ name: h.host_name, sections: out.buildHostSections(h.scripts, redact) }));
        const { shared, perHost } = out.dedupeSections(perHostSections);
        const budget = manifest.ai.merged_max_input_chars;
        // 共同段落最多占用 40% 预算，按原顺序放入放得下的段落；放不下的段落在各主机中恢复原文后参与截断
        let sharedUsed = 0;
        const sharedKept = [];
        for (const s of shared) {
            const len = s.title.length + s.text.length + 60;
            if (sharedUsed + len > Math.floor(budget * SHARED_BUDGET_RATIO)) break;
            sharedKept.push(s);
            sharedUsed += len;
        }
        const perBudget = Math.max(3000, Math.min(manifest.ai.max_input_chars, Math.floor((budget - sharedUsed) / Math.max(1, usable.length))));
        const inputs = hosts.map(h => {
            if (h.error) return { name: h.host_name, env: h.env, failed: h.error };
            const ph = perHost.find(p => p.name === h.host_name);
            // 被去重但没放进共同段落预算的段落，恢复原文
            const sections = ph.sections.map((s, i) => {
                const m = /^（与共同段落 #(\d+) 相同）$/.exec(s.text);
                if (!m) return s;
                const idx = Number(m[1]) - 1;
                const keptIdx = sharedKept.indexOf(shared[idx]);
                return keptIdx >= 0 ? { ...s, text: `（与共同段落 #${keptIdx + 1} 相同）` } : perHostSections.find(p => p.name === h.host_name).sections[i];
            });
            const fit = out.fitSections(sections, perBudget);
            return { name: h.host_name, env: h.env, text: fit.text, truncated: fit.truncated };
        });
        const messages = buildReportMessages({ manifest, promptMd, params, scope: 'merged', hosts: inputs, shared: sharedKept });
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
        const fit = out.buildHostInput(h.scripts, manifest.ai.max_input_chars, redact);
        const messages = buildReportMessages({ manifest, promptMd, params, scope: 'per_host', hosts: [{ name: h.host_name, env: h.env, text: fit.text }] });
        const a = await call(messages, { scope: 'per_host', host_id: h.host_id, host_name: h.host_name });
        a.input_truncated = fit.truncated;
        if (a.status === 'success') a.severity = out.extractSeverity(a.content);
        return a;
    });
    analyses.push(...results);
    return analyses;
}

/**
 * 检查模式分析：只发送异常主机，异常项完全相同的主机合并为一组，按预算分批。
 * hostChecks: { host_id: { checks, status } }
 */
async function analyzeChecks({ aiService, manifest, promptMd, params, hostResults, hostChecks, aliasMap, chatOptions = {} }) {
    const redact = t => out.redactForAi(t, { mode: manifest.ai.redact_ip, aliasMap });
    const hosts = attachParsed(hostResults).filter(h => !h.error);
    const send = manifest.ai.send;
    if (send === 'never') return [];
    const candidates = hosts.filter(h => {
        const st = hostChecks[h.host_id] && hostChecks[h.host_id].status;
        return send === 'always' || st === 'warn' || st === 'fail';
    });
    if (!candidates.length) return [];

    const groups = new Map();
    for (const h of candidates) {
        const hc = hostChecks[h.host_id] || { checks: [] };
        const abnormal = hc.checks.filter(c => c.status === 'warn' || c.status === 'fail' || (send === 'always' && c.status === 'unknown'));
        const key = JSON.stringify(abnormal.map(c => [c.id, c.status, c.value, c.detail]));
        if (!groups.has(key)) groups.set(key, { names: [], hostIds: [], env: h.env, abnormal: abnormal.map(c => ({ ...c, detail: redact(c.detail || '') })), first: h });
        const g = groups.get(key);
        g.names.push(h.host_name);
        g.hostIds.push(h.host_id);
    }
    const list = [...groups.values()];
    const perGroupBudget = Math.max(2000, Math.min(manifest.ai.max_input_chars, Math.floor(manifest.ai.merged_max_input_chars / Math.max(1, list.length))));
    for (const g of list) {
        // 补充输出只保留含异常标记的段落，减少噪音
        const sections = out.buildHostSections(g.first.scripts, redact).filter(s => s.crit || s.warn);
        g.text = sections.length ? out.fitSections(sections, perGroupBudget).text : '';
    }

    const batches = [];
    let cur = [];
    let size = 0;
    for (const g of list) {
        const len = g.text.length + g.abnormal.length * 200 + 200;
        if (cur.length && size + len > manifest.ai.merged_max_input_chars) { batches.push(cur); cur = []; size = 0; }
        cur.push(g);
        size += len;
    }
    if (cur.length) batches.push(cur);

    const analyses = await pool(batches, AI_CONCURRENCY, async (batch, bi) => {
        const messages = buildCheckMessages({ manifest, promptMd, params, groups: batch });
        const a = { id: newId('ana'), kind: 'check', scope: 'check', batch: bi + 1, batches: batches.length, host_names: batch.flatMap(g => g.names), messages, created_at: new Date().toISOString() };
        try {
            const res = await aiService.chat(messages, { timeout: ANALYSIS_TIMEOUT_MS, purpose: 'skill_analysis', scriptName: manifest.name, ...chatOptions });
            const restored = aliasMap ? aliasMap.restore(res.content) : res.content;
            const data = out.normalizeCheckAnalysis(out.parseJsonLoose(restored), a.host_names);
            a.usage = res.usage || null;
            a.log_id = res.logId;
            if (data) { a.status = 'success'; a.data = data; }
            else { a.status = 'parse_error'; a.error = 'AI 返回的内容不是有效的 JSON'; }
            a.content = restored;
        } catch (e) {
            a.status = 'failed';
            a.error = e.message;
            a.content = '';
        }
        return a;
    });
    return analyses;
}

module.exports = { analyzeReport, analyzeChecks, attachParsed, MERGED_MAX_HOSTS, ANALYSIS_TIMEOUT_MS };
