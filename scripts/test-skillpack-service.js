// 极简技能服务（service.js）端到端测试：内置同步、老数据迁移、内置直接修改与恢复默认、运行/重分析/追问
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { SkillPackService } = require('../src/main/skillpack/service');

let passed = 0;
async function test(name, fn) {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
}

function makeDb(initial = {}) {
    const tables = JSON.parse(JSON.stringify(initial));
    return {
        getTable: name => (tables[name] ? JSON.parse(JSON.stringify(tables[name])) : []),
        setTable: async (name, list) => { tables[name] = JSON.parse(JSON.stringify(list)); },
        _raw: tables
    };
}

(async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wxskill-test-'));
    const builtinDir = path.join(__dirname, '..', 'src', 'main', 'skillpack', 'builtin');

    const mockRunner = {
        async runHost({ host }) {
            return {
                env: { os: 'Ubuntu 22.04', kernel: '5.15', is_root: true, container: false },
                script: {
                    timeout_sec: 60, sudo: false, exit_code: 0, timed_out: false, stopped: false, error: '', duration_ms: 120,
                    stdout: `=== 负载 ===\n[WARN] ${host.hostname} load 3.2\n=== 内存 ===\nAvail 10%\n`,
                    stderr: '', stdout_truncated: false, stdout_bytes: 50
                },
                error: '', stopped: false, started_at: new Date().toISOString(), finished_at: new Date().toISOString()
            };
        }
    };

    let aiCalls = 0;
    const mockAi = {
        async chat(messages) {
            aiCalls++;
            const userMsg = messages[messages.length - 1].content;
            if (userMsg.includes('怎么看')) return { content: '建议执行 `uptime` 复核。', usage: { total: 50 } };
            return {
                content: '## 结论摘要\n**严重级别：警告**\n负载偏高。\n## 关键证据\nload 3.2\n',
                usage: { total: 120 }
            };
        }
    };

    const db = makeDb({
        skill_packs: [
            // 模拟旧版 v1 数据结构（files + manifest）
            {
                id: 'old-custom',
                name: '老版本自定义技能',
                mode: 'report',
                source: 'local',
                status: 'active',
                files: {
                    'skill.yaml': 'spec_version: 1\nid: old-custom\nname: 老版本自定义技能\nmode: report\n',
                    'scripts/01.sh': '#!/usr/bin/env bash\necho part1\n',
                    'scripts/02.sh': '#!/usr/bin/env bash\necho part2\n',
                    'prompt.md': '老提示词'
                },
                manifest: {
                    id: 'old-custom', name: '老版本自定义技能',
                    scripts: [{ file: 'scripts/01.sh', title: '一', timeout_sec: 30 }, { file: 'scripts/02.sh', title: '二', timeout_sec: 40 }],
                    ai: { prompt: 'prompt.md' }
                }
            },
            { id: 'old-draft', name: '旧草稿', status: 'draft', files: {}, manifest: {} }
        ]
    });

    const svc = new SkillPackService({
        db,
        dataDir: tmpDir,
        builtinDir,
        runner: mockRunner,
        aiService: mockAi,
        loadHost: async id => ({ id, hostname: `host-${id}` }),
        emit: () => {}
    });

    await test('启动同步内置技能 + 自动迁移旧版数据库记录', async () => {
        const r = await svc.syncBuiltins();
        assert.strictEqual(r.migrated, 1);
        assert.ok(r.added.includes('linux-rca'));
        assert.ok(r.added.includes('linux-basic-inspection'));
        assert.ok(r.added.includes('java-app-troubleshoot'));

        const old = svc.get('old-custom');
        assert.ok(old.script.includes('echo part1'));
        assert.ok(old.script.includes('echo part2'));
        assert.strictEqual(old.prompt, '老提示词');
        assert.throws(() => svc.get('old-draft')); // 旧草稿自动清理
    });

    await test('允许直接修改内置技能，修改后标 modified=true，可一键恢复默认', async () => {
        const before = svc.get('linux-rca');
        assert.strictEqual(before.modified, false);

        const edited = await svc.save({ ...before, prompt: '我自定义的分析重点' });
        assert.strictEqual(edited.modified, true);
        assert.strictEqual(edited.prompt, '我自定义的分析重点');

        // 再次同步内置时，不会覆盖用户的自定义修改
        await svc.syncBuiltins();
        assert.strictEqual(svc.get('linux-rca').prompt, '我自定义的分析重点');

        // 恢复默认
        const restored = await svc.resetBuiltin('linux-rca');
        assert.strictEqual(restored.modified, false);
        assert.strictEqual(restored.prompt, before.prompt);
    });

    await test('新建技能、置顶、复制、导出 .md、删除', async () => {
        const created = await svc.save({
            name: '检查磁盘',
            description: '快速看磁盘占用',
            tags: ['磁盘'],
            script: '#!/usr/bin/env bash\ndf -h\n',
            prompt: '超过 85% 警告'
        });
        await svc.setPinned(created.id, true);
        assert.strictEqual(svc.pinnedMenu().some(x => x.id === created.id), true);

        const exported = svc.exportText(created.id);
        assert.ok(exported.includes('# 检查磁盘'));
        assert.ok(exported.includes('df -h'));

        const cloned = await svc.clone(created.id);
        assert.ok(cloned.name.includes('副本'));
        await svc.remove(cloned.id);
        assert.throws(() => svc.get(cloned.id));
    });

    await test('运行技能（带补充说明）、获取结果、重新分析与追问', async () => {
        const { runId } = await svc.startRun({
            skillId: 'linux-rca',
            hostIds: ['1'],
            note: '刚才 14:20 发版后负载升高',
            aiEnabled: true
        });
        // 等待异步执行结束
        for (let i = 0; i < 40; i++) {
            const r = svc.getRun(runId);
            if (r.status === 'done') break;
            await new Promise(ok => setTimeout(ok, 25));
        }
        const run = svc.getRun(runId);
        assert.strictEqual(run.status, 'done');
        assert.strictEqual(run.note, '刚才 14:20 发版后负载升高');
        assert.strictEqual(run.hosts[0].severity, 'warning');
        assert.strictEqual(run.ai.analyses.length, 1);

        // 不重跑主机重新分析
        const re = await svc.reanalyze(runId, { useLatestPrompt: true, note: '补充：排查内存' });
        assert.strictEqual(re.ai.analyses.length, 2);

        // 追问
        const chatRes = await svc.chat(runId, re.ai.analyses[1].id, '怎么看负载来源？');
        assert.ok(chatRes.answer.includes('uptime'));
        assert.strictEqual(chatRes.chat.length, 2);
        assert.ok(aiCalls >= 3);
    });

    await test('工作台未保存技能直接试跑（overrideSkill）', async () => {
        const { runId } = await svc.startRun({
            hostIds: ['1'],
            trial: true,
            aiEnabled: false,
            overrideSkill: {
                name: '未保存试跑',
                script: '#!/usr/bin/env bash\necho test\n',
                prompt: ''
            }
        });
        for (let i = 0; i < 40; i++) {
            const r = svc.getRun(runId);
            if (r.status === 'done') break;
            await new Promise(ok => setTimeout(ok, 25));
        }
        const run = svc.getRun(runId);
        assert.strictEqual(run.trigger, 'trial');
        assert.strictEqual(run.status, 'done');
    });

    fs.rmSync(tmpDir, { recursive: true, force: true });
    console.log(`\n全部通过：${passed} 项`);
})().catch(e => { console.error(e); process.exit(1); });
