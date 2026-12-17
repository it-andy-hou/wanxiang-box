// 单脚本执行引擎（runner.js）单元测试（使用 mock SSH 连接）
const assert = require('assert');
const { SkillRunner } = require('../src/main/skillpack/runner');

let passed = 0;
async function test(name, fn) {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
}

function makeMockSSH(handler) {
    return class MockNodeSSH {
        async connect() { this.connected = true; }
        dispose() { this.connected = false; }
        async execCommand(cmd, opts) { return handler(cmd, opts); }
    };
}

const sshService = { buildConnectConfig: h => h };

(async () => {
    await test('正常执行单个采集脚本并收集主机环境与输出', async () => {
        const uploaded = {};
        const NodeSSH = makeMockSSH(async (cmd, opts) => {
            if (cmd.includes('PRETTY_NAME')) return { code: 0, stdout: 'os=Ubuntu 22.04\nkernel=5.15\narch=x86_64\nuser=root\nuid=0\nbash=5.1\ncontainer=0\nhas_timeout=1\n', stderr: '' };
            if (cmd.includes('mkdir -m 700')) return { code: 0, stdout: 'ok\n', stderr: '' };
            if (cmd.includes('cat >')) { uploaded.script = opts.stdin; return { code: 0, stdout: '', stderr: '' }; }
            if (cmd.includes('wxskill')) {
                opts.onStdout && opts.onStdout(Buffer.from('=== 负载 ===\nload 0.5\n'));
                return { code: 0, stdout: '', stderr: '' };
            }
            return { code: 0, stdout: '', stderr: '' };
        });
        const runner = new SkillRunner({ sshService, NodeSSH });
        const res = await runner.runHost({
            host: { id: '1', hostname: 'web-1' },
            skill: { script: '#!/usr/bin/env bash\necho ok\n', timeout_sec: 30, sudo: false },
            runId: 'run_1'
        });
        assert.strictEqual(res.error, '');
        assert.strictEqual(res.env.os, 'Ubuntu 22.04');
        assert.strictEqual(res.env.is_root, true);
        assert.ok(uploaded.script.includes('echo ok'));
        assert.strictEqual(res.script.exit_code, 0);
        assert.ok(res.script.stdout.includes('load 0.5'));
    });

    await test('sudo 不可用时直接返回清晰提示', async () => {
        const NodeSSH = makeMockSSH(async (cmd) => {
            if (cmd.includes('PRETTY_NAME')) return { code: 0, stdout: 'os=CentOS\nuid=1000\nuser=ops\n', stderr: '' };
            if (cmd.includes('sudo -n true')) return { code: 0, stdout: 'no\n', stderr: '' };
            return { code: 0, stdout: '', stderr: '' };
        });
        const runner = new SkillRunner({ sshService, NodeSSH });
        const res = await runner.runHost({
            host: { id: '1', hostname: 'app-1' },
            skill: { script: '#!/usr/bin/env bash\nid\n', timeout_sec: 30, sudo: true },
            runId: 'run_2'
        });
        assert.strictEqual(res.env.sudo_ok, false);
        assert.ok(res.script.error.includes('sudo'));
    });

    await test('AbortSignal 停止执行时触发远端终止并标记 stopped', async () => {
        let killCalled = false;
        const NodeSSH = makeMockSSH(async (cmd, opts) => {
            if (cmd.includes('PRETTY_NAME')) return { code: 0, stdout: 'os=Ubuntu\nuid=0\n', stderr: '' };
            if (cmd.includes('mkdir -m 700')) return { code: 0, stdout: 'ok\n', stderr: '' };
            if (cmd.includes('cat >')) return { code: 0, stdout: '', stderr: '' };
            if (cmd.includes('kill -TERM')) { killCalled = true; return { code: 0, stdout: '', stderr: '' }; }
            if (cmd.includes('wxskill')) {
                opts.onStdout && opts.onStdout(Buffer.from('partial output\n'));
                await new Promise(r => setTimeout(r, 800));
                return { code: 143, stdout: '', stderr: '' };
            }
            return { code: 0, stdout: '', stderr: '' };
        });
        const runner = new SkillRunner({ sshService, NodeSSH });
        const ctrl = new AbortController();
        setTimeout(() => ctrl.abort(), 120);
        const res = await runner.runHost({
            host: { id: '1', hostname: 'app-1' },
            skill: { script: '#!/usr/bin/env bash\nsleep 10\n', timeout_sec: 30, sudo: false },
            runId: 'run_3',
            signal: ctrl.signal
        });
        assert.strictEqual(res.stopped, true);
        assert.strictEqual(killCalled, true);
        assert.ok(res.script.stdout.includes('partial output'));
    });

    console.log(`\n全部通过：${passed} 项`);
})().catch(e => { console.error(e); process.exit(1); });
