// 技能包服务用例：内存数据库 + 本机 sh 模拟 SSH + 假 AI（由 test-skillpack.js 调用）
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { SkillPackService } = require('../src/main/skillpack/service');
const { serializeBundle } = require('../src/main/skillpack/bundle');

class MemoryDb {
    constructor() { this.data = {}; }
    getTable(t) { return this.data[t] || (this.data[t] = []); }
    async setTable(t, v) { this.data[t] = v; }
}

class LocalConn {
    constructor() { this.connection = { on() {} }; }
    async connect() {}
    execCommand(command, { stdin, onStdout, onStderr } = {}) {
        return new Promise((resolve, reject) => {
            const p = spawn('sh', ['-c', command], { detached: true });
            let stdout = '', stderr = '';
            p.stdout.on('data', c => { stdout += c; onStdout && onStdout(c); });
            p.stderr.on('data', c => { stderr += c; onStderr && onStderr(c); });
            p.on('error', reject);
            p.on('close', code => resolve({ code, stdout, stderr }));
            p.stdin.end(stdin == null ? '' : stdin);
        });
    }
    dispose() {}
}

function fakeAi(replies) {
    const calls = [];
    return {
        calls,
        async chat(messages, opts) {
            calls.push({ messages, opts });
            const r = typeof replies === 'function' ? replies(messages, calls.length) : replies;
            return { content: r, usage: { prompt: 10, completion: 5, total: 15 }, logId: 'log' + calls.length };
        }
    };
}

function waitFor(events, type, runId, timeout = 30000) {
    return new Promise((resolve, reject) => {
        const t0 = Date.now();
        const tick = () => {
            if (events.some(e => e.type === type && e.runId === runId)) return resolve();
            if (Date.now() - t0 > timeout) return reject(new Error(`等待事件 ${type} 超时`));
            setTimeout(tick, 50);
        };
        tick();
    });
}

const CHECK_PACK = {
    'skill.yaml': `id: svc-check
name: 服务测试巡检
version: 1.0.0
mode: check
description: 测试
params:
  - { key: LIMIT, label: 阈值, type: int, default: "80" }
  - { key: TOKEN, label: 口令, type: secret }
scripts:
  - { file: scripts/01.sh, title: 检查, timeout_sec: 20 }
checks:
  - { id: disk.max, name: 最高磁盘, unit: "%" }
  - { id: mem.free, name: 可用内存 }
`,
    'scripts/01.sh': `#!/usr/bin/env bash
v=\${FAKE_VALUE:-50}
echo "=== 磁盘 ==="
echo "来源 10.0.0.8"
env | grep "^TOKEN="
if [ "$WX_HOST_NAME" = "h2" ]; then
  echo "##CHECK id=disk.max status=fail value=95 threshold=$LIMIT detail=\\"/ 已满\\""
  echo "[CRIT] 磁盘满"
else
  echo "##CHECK id=disk.max status=ok value=40 threshold=$LIMIT"
fi
echo "##CHECK id=mem.free status=ok value=60"
`,
    'prompt.md': '巡检 {{param.LIMIT}}\n'
};

const REPORT_PACK = {
    'skill.yaml': `id: svc-report
name: 服务测试排查
version: 1.0.0
mode: report
description: 测试
scripts:
  - { file: scripts/01.sh, title: 采集, timeout_sec: 20 }
ai: { multi_host: merged }
`,
    'scripts/01.sh': `#!/usr/bin/env bash
echo "=== 内核参数 ==="
for i in 1 2 3 4 5 6 7 8; do echo "net.core.somaxconn = 4096 line $i"; done
echo "=== 负载 ==="
echo "host $WX_HOST_NAME peer 192.168.1.20"
`,
    'prompt.md': '排查\n'
};

module.exports = async function ({ test, testAsync, assert }) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wxskill-svc-'));
    const builtinDir = path.join(tmp, 'builtin');
    fs.mkdirSync(builtinDir);
    fs.writeFileSync(path.join(builtinDir, 'svc-check.wxskill'), serializeBundle(CHECK_PACK));
    const events = [];
    const hosts = { 1: { id: 1, hostname: 'h1', ip: '10.0.0.1' }, 2: { id: 2, hostname: 'h2', ip: '10.0.0.2' }, 3: { id: 3, hostname: 'h3', ip: '10.0.0.3' } };
    const db = new MemoryDb();
    let ai = fakeAi('{"summary":"磁盘满","hosts":[{"host":"h2","priority":"high","analysis":"IP_1 写满","recommendations":["清理"]}],"common_issues":[]}');
    const svc = new SkillPackService({
        db, dataDir: path.join(tmp, 'runs'), builtinDir,
        sshService: { buildConnectConfig: () => ({}), parseErrorMessage: e => e.message },
        NodeSSH: LocalConn,
        get aiService() { return ai; },
        loadHost: async id => hosts[id],
        encryptSecret: v => 'enc:' + Buffer.from(v).toString('base64'),
        decryptSecret: v => ({ ok: true, value: Buffer.from(String(v).slice(4), 'base64').toString() }),
        emit: (ch, e) => events.push(e),
        getConcurrency: () => 2
    });

    await testAsync('服务：同步内置技能', async () => {
        const r = await svc.syncBuiltins();
        assert.deepStrictEqual(r.added, ['svc-check']);
        assert.strictEqual(svc.list().length, 1);
        const again = await svc.syncBuiltins();
        assert.deepStrictEqual(again.added, []);
    });

    await testAsync('服务：内置不能直接修改，复制后表单编辑自动升版本', async () => {
        await assert.rejects(() => svc.updateForm('svc-check', { name: 'x' }), /内置/);
        const c = await svc.clone('svc-check');
        assert.ok(/^svc-check-my/.test(c.id), c.id);
        assert.ok(/（我的）$/.test(c.name), c.name);
        const r = await svc.updateForm(c.id, { description: '改过的说明', params: [{ key: 'LIMIT', default: '90' }], prompt: '新的分析重点\n' });
        assert.strictEqual(r.version, '1.0.1');
        const full = svc.get(c.id);
        assert.strictEqual(full.manifest.params[0].default, '90');
        assert.strictEqual(full.files['prompt.md'], '新的分析重点\n');
        assert.deepStrictEqual(full.based_on.id, 'svc-check');
        await svc.remove(c.id);
    });

    await testAsync('服务：预设中的口令加密保存、读取时不回显', async () => {
        const pre = await svc.savePreset('svc-check', { name: '生产', values: { LIMIT: '70', TOKEN: 'abcd1234' }, is_default: true });
        const raw = db.getTable('skill_packs').find(p => p.id === 'svc-check').presets[0];
        assert.ok(raw.values.TOKEN.startsWith('enc:'));
        const got = svc.get('svc-check').presets[0];
        assert.strictEqual(got.values.TOKEN, '__SAVED__');
        assert.strictEqual(got.id, pre.id);
    });

    let checkRunId;
    await testAsync('服务：检查模式运行、口令不落盘、只把异常主机发给 AI', async () => {
        const presetId = svc.get('svc-check').presets[0].id;
        const { runId } = await svc.startRun({ skillId: 'svc-check', hostIds: [1, 2], presetId, values: { TOKEN: '__SAVED__' } });
        checkRunId = runId;
        await waitFor(events, 'run_done', runId);
        const run = svc.getRun(runId);
        assert.strictEqual(run.status, 'done');
        assert.strictEqual(run.hosts[0].check_status, 'ok');
        assert.strictEqual(run.hosts[1].check_status, 'fail');
        assert.strictEqual(run.params.TOKEN, '（已填写）');
        assert.strictEqual(run.params.LIMIT, '70');
        const stdout = run.hosts[0].scripts[0].stdout;
        assert.ok(stdout.includes('TOKEN=***') && !stdout.includes('abcd1234'), stdout);
        const runDirText = fs.readdirSync(path.join(tmp, 'runs', runId), { recursive: true })
            .map(f => path.join(tmp, 'runs', runId, f)).filter(f => fs.statSync(f).isFile()).map(f => fs.readFileSync(f, 'utf8')).join('\n');
        assert.ok(!runDirText.includes('abcd1234'), '运行目录中出现了口令原文');
        assert.strictEqual(ai.calls.length, 1);
        const sent = ai.calls[0].messages.map(m => m.content).join('\n');
        assert.ok(sent.includes('h2') && !sent.includes('第 2 组'), '只应发送异常主机 h2');
        assert.ok(!sent.includes('10.0.0.8') && sent.includes('IP_1'), 'IP 应替换为别名');
        assert.ok(!sent.includes('abcd1234'));
        const a = run.ai.analyses[0];
        assert.strictEqual(a.status, 'success');
        assert.ok(a.data.hosts[0].analysis.includes('10.0.0.8'), '结果页应还原真实 IP');
        assert.strictEqual(svc.get('svc-check').last_params.TOKEN, undefined, '上次参数不应保存口令');
    });

    await testAsync('服务：与上次运行对比', async () => {
        const { runId } = await svc.startRun({ skillId: 'svc-check', hostIds: [1, 2], values: { LIMIT: '80' } });
        await waitFor(events, 'run_done', runId);
        const cmp = svc.compareRuns(runId);
        assert.strictEqual(cmp.base.id, checkRunId);
        const disk2 = cmp.items.find(i => i.host_id === '2' && i.check_id === 'disk.max');
        assert.strictEqual(disk2.change, 'persistent');
    });

    await testAsync('服务：报告模式合并分析只调用一次 AI，严重级别回填，相同段落去重', async () => {
        await svc.save({ files: REPORT_PACK });
        ai = fakeAi('## 结论摘要\n**严重级别：警告**\n...\n## 主机概况\n| 主机 | 严重级别 | 主要问题 |\n|---|---|---|\n| h1 | 正常 | 无 |\n| h2 | 警告 | 负载 |\n| h3 | 严重 | 连接 IP_1 |\n');
        const { runId } = await svc.startRun({ skillId: 'svc-report', hostIds: [1, 2, 3] });
        await waitFor(events, 'run_done', runId);
        const run = svc.getRun(runId);
        assert.strictEqual(ai.calls.length, 1);
        const user = ai.calls[0].messages[1].content;
        assert.strictEqual((user.match(/net\.core\.somaxconn = 4096 line 1/g) || []).length, 1, '相同段落应只出现一次');
        assert.deepStrictEqual(run.hosts.map(h => h.severity), ['normal', 'warning', 'critical']);
        assert.ok(run.ai.analyses[0].content.includes('192.168.1.20'), '别名应还原');
    });

    await testAsync('服务：重新分析与追问', async () => {
        const runId = svc.listRuns({ skillId: 'svc-report' })[0].id;
        ai = fakeAi('## 结论摘要\n**严重级别：正常**\n');
        await svc.reanalyze(runId);
        await new Promise(r => setTimeout(r, 300));
        let run = svc.getRun(runId);
        assert.strictEqual(run.ai.analyses.length, 2);
        assert.strictEqual(run.ai.analyses[1].generation, 2);
        ai = fakeAi('IP_1 是数据库');
        const r = await svc.chat(runId, run.ai.analyses[1].id, '192.168.1.20 是什么？');
        assert.strictEqual(r.answer, '192.168.1.20 是数据库');
        const q = ai.calls[0].messages[ai.calls[0].messages.length - 1].content;
        assert.ok(q.includes('IP_1') && !q.includes('192.168.1.20'), q);
    });

    await testAsync('服务：入库前重新校验、中危项必须确认', async () => {
        await assert.rejects(() => svc.save({ files: { ...REPORT_PACK, 'skill.yaml': REPORT_PACK['skill.yaml'].replace('svc-report', 'bad-one'), 'scripts/01.sh': '#!/bin/bash\nsystemctl restart nginx\n' } }), /校验未通过/);
        const medium = { ...REPORT_PACK, 'skill.yaml': REPORT_PACK['skill.yaml'].replace('svc-report', 'mid-one'), 'scripts/01.sh': '#!/bin/bash\njmap -histo 1\n' };
        await assert.rejects(() => svc.save({ files: medium }), /中危/);
        const v = svc.validate({ files: medium });
        await svc.save({ files: medium, riskAck: v.riskKeys.map(k => k.key) });
        assert.ok(svc.get('mid-one'));
    });

    await testAsync('服务：内置技能升级提示与采用新版', async () => {
        const c = await svc.clone('svc-check');
        await svc.updateForm(c.id, { description: '本地改过' });
        const v2 = { ...CHECK_PACK, 'skill.yaml': CHECK_PACK['skill.yaml'].replace('version: 1.0.0', 'version: 1.1.0').replace('description: 测试', 'description: 新版') };
        fs.writeFileSync(path.join(builtinDir, 'svc-check.wxskill'), serializeBundle(v2));
        const r = await svc.syncBuiltins();
        assert.deepStrictEqual(r.updated, ['svc-check']);
        const s = svc.list().find(x => x.id === c.id);
        assert.deepStrictEqual(s.builtin_update, { builtin_id: 'svc-check', from: '1.0.0', to: '1.1.0' });
        const adopted = await svc.adoptBuiltin(c.id);
        const after = svc.get(c.id);
        assert.strictEqual(after.description, '新版');
        assert.strictEqual(after.builtin_update, null);
        assert.ok(svc.get(adopted.backup_id).description === '本地改过', '本地修改版应作为副本保留');
    });

    test('服务：保留策略清理超出次数的原始输出', () => {
        const runs = db.getTable('skill_runs');
        const base = runs[0];
        for (let i = 0; i < 35; i++) {
            const r = JSON.parse(JSON.stringify(base));
            r.id = `run_fake_${i}`;
            r.created_at = new Date(Date.now() - (40 - i) * 60000).toISOString();
            fs.mkdirSync(path.join(tmp, 'runs', r.id), { recursive: true });
            fs.writeFileSync(path.join(tmp, 'runs', r.id, 'x'), 'x');
            runs.push(r);
        }
        runs.find(r => r.id === 'run_fake_0').keep = true;
        svc.applyRetention();
        const after = db.getTable('skill_runs').filter(r => r.skill_id === base.skill_id);
        assert.ok(after.filter(r => !r.files_purged).length <= 31);
        assert.ok(!after.find(r => r.id === 'run_fake_0').files_purged, '标记保留的运行不应清理');
        assert.ok(!fs.existsSync(path.join(tmp, 'runs', 'run_fake_1')));
    });

    fs.rmSync(tmp, { recursive: true, force: true });
};
