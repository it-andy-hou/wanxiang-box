// 技能包执行引擎用例：用本机 sh 模拟 SSH 连接（由 test-skillpack.js 调用）
// 模拟方式：每次 execCommand 以 detached 方式启动 sh -c（与 sshd 一样成为进程组组长），stdin 原样写入。
const { spawn } = require('child_process');
const { SkillRunner } = require('../src/main/skillpack/runner');
const { parseManifest } = require('../src/main/skillpack/manifest');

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
            if (stdin != null) p.stdin.end(stdin); else p.stdin.end();
        });
    }
    dispose() {}
}

const sshService = { buildConnectConfig: () => ({}), parseErrorMessage: e => e.message };

function pack(yamlText, scripts) {
    const files = { 'prompt.md': 'x\n', ...scripts };
    const { manifest, issues } = parseManifest(yamlText, files);
    const errs = issues.filter(i => i.level === 'error');
    if (errs.length) throw new Error(JSON.stringify(errs));
    return { manifest, files };
}

module.exports = async function ({ testAsync, assert }) {
    const runner = new SkillRunner({ sshService, NodeSSH: LocalConn });

    await testAsync('执行：参数、WX 变量、##EXPORT 传值、口令脱敏、缺失命令探测', async () => {
        const { manifest, files } = pack(`id: run-test
name: 执行测试
mode: report
applies_to: { os: [linux], commands: [sh, definitely-not-a-cmd-xyz] }
params:
  - { key: KW, label: 关键字, type: string }
  - { key: PW, label: 口令, type: secret }
scripts:
  - { file: scripts/01.sh, title: 一, timeout_sec: 20 }
  - { file: scripts/02.sh, title: 二, timeout_sec: 20 }
`, {
            'scripts/01.sh': '#!/usr/bin/env bash\necho "KW=[$KW]"\necho "LC=$LC_ALL"\necho "SKILL=$WX_SKILL_ID $WX_SCRIPT_TIMEOUT"\necho "pw=$PW"\necho "##EXPORT key=TARGET_PID value=4321"\n',
            'scripts/02.sh': '#!/usr/bin/env bash\necho "got=$TARGET_PID"\nexit 3\n'
        });
        const tricky = `a b "c" '$HOME' \`id\` $(whoami) ; rm -rf /`;
        const events = [];
        const r = await runner.runHost({ host: { hostname: 'local' }, manifest, files, values: { KW: tricky, PW: 'S3cretPass' }, runId: 'r1', onEvent: e => events.push(e.type) });
        assert.strictEqual(r.error, '', r.error);
        const [s1, s2] = r.scripts;
        assert.ok(s1.stdout.includes(`KW=[${tricky}]`), s1.stdout);
        assert.ok(s1.stdout.includes('LC=C'));
        assert.ok(s1.stdout.includes('SKILL=run-test 20'));
        assert.ok(s1.stdout.includes('pw=***') && !s1.stdout.includes('S3cretPass'), s1.stdout);
        assert.strictEqual(s1.exit_code, 0);
        assert.ok(s2.stdout.includes('got=4321'), s2.stdout);
        assert.strictEqual(s2.exit_code, 3);
        assert.deepStrictEqual(r.env.missing_commands, ['definitely-not-a-cmd-xyz']);
        assert.ok(events.includes('script_start') && events.includes('done'));
    });

    await testAsync('执行：超时终止进程组并保留超时前输出', async () => {
        const { manifest, files } = pack(`id: run-timeout
name: 超时
mode: report
scripts:
  - { file: scripts/01.sh, title: 慢, timeout_sec: 2 }
  - { file: scripts/02.sh, title: 后续, timeout_sec: 5 }
`, {
            'scripts/01.sh': '#!/usr/bin/env bash\necho before\nsleep 30\necho after\n',
            'scripts/02.sh': '#!/usr/bin/env bash\necho next-ok\n'
        });
        const t0 = Date.now();
        const r = await runner.runHost({ host: {}, manifest, files, runId: 'r2' });
        const took = Date.now() - t0;
        assert.ok(took < 15000, `耗时 ${took}ms`);
        assert.strictEqual(r.scripts[0].timed_out, true);
        assert.ok(r.scripts[0].stdout.includes('before') && !r.scripts[0].stdout.includes('after'), r.scripts[0].stdout);
        assert.ok(/\[TIMEOUT\]/.test(r.scripts[0].stdout));
        assert.ok(r.scripts[1].stdout.includes('next-ok'), '超时后后续脚本应继续执行');
    });

    await testAsync('执行：停止后剩余脚本不再执行', async () => {
        const { manifest, files } = pack(`id: run-stop
name: 停止
mode: report
scripts:
  - { file: scripts/01.sh, title: 慢, timeout_sec: 30 }
  - { file: scripts/02.sh, title: 后续, timeout_sec: 5 }
`, {
            'scripts/01.sh': '#!/usr/bin/env bash\necho start\nsleep 20\n',
            'scripts/02.sh': '#!/usr/bin/env bash\necho should-not-run\n'
        });
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 1500);
        const t0 = Date.now();
        const r = await runner.runHost({ host: {}, manifest, files, runId: 'r3', signal: ac.signal });
        assert.ok(Date.now() - t0 < 12000);
        assert.ok(r.stopped);
        assert.ok(r.scripts[0].stopped);
        assert.ok(r.scripts[0].stdout.includes('start'));
        assert.strictEqual(r.scripts[1].stopped, true);
        assert.ok(!r.scripts[1].stdout.includes('should-not-run'));
    });
};
