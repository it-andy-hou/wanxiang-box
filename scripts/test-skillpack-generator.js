// 软件内生成流水线用例：假 AI 按阶段返回内容（由 test-skillpack.js 调用）
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SkillPackService } = require('../src/main/skillpack/service');
const { SkillGenerator } = require('../src/main/skillpack/generator');
const gp = require('../src/main/skillpack/genPrompts');

class MemoryDb {
    constructor() { this.data = {}; }
    getTable(t) { return this.data[t] || (this.data[t] = []); }
    async setTable(t, v) { this.data[t] = v; }
}

const GOOD = `自查：15/15 通过
\`\`\`\`text
<<<WXSKILL spec=1>>>
<<<FILE skill.yaml>>>
id: nginx-502
name: Nginx 502 排查
version: 1.0.0
mode: report
description: 排查 502
scripts:
  - { file: scripts/01_nginx.sh, title: Nginx 采集, timeout_sec: 30 }
<<<FILE scripts/01_nginx.sh>>>
#!/usr/bin/env bash
echo "=== 错误日志 ==="
tail -n 50 /var/log/nginx/error.log 2>/dev/null | sed 's/^##/# #/'
<<<FILE prompt.md>>>
关注 upstream 超时。
<<<END WXSKILL>>>
\`\`\`\``;

const BAD = GOOD.replace('tail -n 50', 'systemctl restart nginx\ntail -n 50');

function waitStage(gen, id, stages, timeout = 10000) {
    return new Promise((resolve, reject) => {
        const t0 = Date.now();
        const tick = () => {
            const s = gen.get(id);
            if (stages.includes(s.stage) && !s.step) return resolve(s);
            if (Date.now() - t0 > timeout) return reject(new Error(`等待阶段 ${stages} 超时，当前 ${s.stage}/${s.step} ${s.error}`));
            setTimeout(tick, 20);
        };
        tick();
    });
}

module.exports = async function ({ test, testAsync, assert }) {
    test('生成提示词：资产与文档一致', () => {
        const root = path.join(__dirname, '..');
        assert.strictEqual(fs.readFileSync(path.join(root, 'src/main/skillpack/assets/spec.md'), 'utf8'), fs.readFileSync(path.join(root, 'docs/skill-pack/技能包格式规范.md'), 'utf8'), 'assets/spec.md 与 docs 不一致，请复制同步');
        assert.strictEqual(fs.readFileSync(path.join(root, 'src/main/skillpack/assets/prompts.md'), 'utf8'), fs.readFileSync(path.join(root, 'docs/skill-pack/AI生成技能包提示词.md'), 'utf8'), 'assets/prompts.md 与 docs 不一致，请复制同步');
        const sys = gp.generateSystemPrompt();
        assert.ok(sys.includes('【阶段：提问】') && sys.includes('##EXPORT'));
        assert.ok(!gp.externalGeneratePrompt().includes('（在此粘贴'));
    });

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wxskill-gen-'));
    const db = new MemoryDb();
    const calls = [];
    let script = [];
    const ai = {
        async chat(messages, opts) {
            calls.push({ purpose: opts.purpose, last: messages[messages.length - 1].content, override: opts.settingsOverride });
            const next = script.shift();
            if (next === undefined) throw new Error('假 AI 没有更多回复');
            return { content: typeof next === 'function' ? next(messages) : next, usage: { prompt: 100, completion: 50, total: 150 } };
        }
    };
    const events = [];
    const svc = new SkillPackService({ db, dataDir: path.join(tmp, 'runs'), aiService: ai, emit: (c, e) => events.push(e) });
    const gen = new SkillGenerator({
        db, aiService: ai, skillService: svc, emit: (c, e) => events.push(e),
        getGenSettings: () => ({ generate: { model: 'strong-model' }, review: { model: 'review-model' }, reviewEnabled: true })
    });

    await testAsync('生成：提问 → 设计 → 生成（自动修复高危）→ 审查 → 草稿 → 发布', async () => {
        script = [
            '{"questions":[{"id":"q1","question":"Nginx 安装方式？","options":["yum","源码"],"default":"yum","why":"决定路径"}]}',
            '```json\n{"design":{"mode":"report","id":"nginx-502","name":"Nginx 502 排查","params":[],"scripts":[{"file":"scripts/01_nginx.sh","title":"Nginx 采集","collects":["错误日志"],"timeout_sec":30}],"sections":["错误日志"]}}\n```',
            BAD,
            GOOD,
            '{"verdict":"pass","issues":[{"severity":"low","file":"scripts/01_nginx.sh","line":3,"problem":"可以多取一些行","fix":"tail -n 200"}]}'
        ];
        const s0 = await gen.create({ requirement: '帮我建一个查 Nginx 502 的技能' });
        let s = await waitStage(gen, s0.id, ['asked']);
        assert.strictEqual(s.questions[0].default, 'yum');
        await gen.answer(s.id, { q1: '源码' });
        s = await waitStage(gen, s.id, ['designed']);
        assert.strictEqual(s.design.id, 'nginx-502');
        assert.ok(calls[1].last.includes('【阶段：设计】'));
        await gen.confirm(s.id);
        s = await waitStage(gen, s.id, ['ready', 'failed_validation']);
        assert.strictEqual(s.stage, 'ready', s.error);
        assert.strictEqual(s.card.auto_fix_rounds, 1);
        assert.strictEqual(s.card.review.verdict, 'pass');
        assert.deepStrictEqual(s.card.self_check, { passed: 15, total: 15, note: '通过' });
        assert.ok(calls.some(c => c.purpose === 'skill_fix' && c.last.includes('启停或修改服务')), '修复请求应包含校验问题');
        assert.strictEqual(calls.find(c => c.purpose === 'skill_review').override.model, 'review-model');
        assert.strictEqual(calls[0].override.model, 'strong-model');
        assert.ok(!svc.list().some(x => x.id === 'nginx-502'), '草稿不应出现在技能库');
        assert.ok(svc.list({ includeDrafts: true }).some(x => x.id === 'nginx-502' && x.status === 'draft'));
        const pub = await gen.publish(s.id);
        assert.strictEqual(pub.id, 'nginx-502');
        assert.ok(svc.list().some(x => x.id === 'nginx-502' && x.status === 'active'));
        assert.strictEqual(svc.get('nginx-502').origin.type, 'generate');
    });

    await testAsync('生成：输出被截断时自动继续', async () => {
        const cut = GOOD.indexOf('<<<FILE prompt.md>>>');
        script = [
            '{"questions":[]}',
            '{"design":{"mode":"report","id":"nginx-cont","name":"续写测试","scripts":[]}}',
            GOOD.slice(0, cut).replace('nginx-502', 'nginx-cont'),
            GOOD.slice(cut).replace(/\n````$/, '')
        ];
        const s0 = await gen.create({ requirement: '续写测试' });
        await waitStage(gen, s0.id, ['designed']);
        await gen.confirm(s0.id);
        const s = await waitStage(gen, s0.id, ['ready', 'failed_validation']);
        assert.strictEqual(s.stage, 'ready', s.error);
        assert.ok(calls.some(c => /被截断/.test(c.last)));
    });

    await testAsync('生成：自动修复 2 轮仍失败时给出换模型提示', async () => {
        script = ['{"questions":[]}', '{"design":{"mode":"report","id":"x-bad","name":"失败","scripts":[]}}', BAD, BAD, BAD];
        const s0 = await gen.create({ requirement: '一定失败' });
        await waitStage(gen, s0.id, ['designed']);
        await gen.confirm(s0.id);
        const s = await waitStage(gen, s0.id, ['failed_validation']);
        assert.ok(/换用更强的模型/.test(s.error), s.error);
        assert.ok(gen.externalHandoff(s.id).includes('启停或修改服务'));
    });

    await testAsync('让 AI 修改已有技能：发布时覆盖原技能并升级版本', async () => {
        script = [
            '{"design":{"mode":"report","id":"nginx-502","name":"Nginx 502 排查","scripts":[]}}',
            GOOD.replace('tail -n 50', 'tail -n 200'),
            '{"verdict":"pass","issues":[]}'
        ];
        const s0 = await gen.create({ kind: 'modify', skillId: 'nginx-502', requirement: '多取一些日志' });
        let s = await waitStage(gen, s0.id, ['designed']);
        await gen.confirm(s.id);
        s = await waitStage(gen, s.id, ['ready', 'failed_validation']);
        assert.strictEqual(s.stage, 'ready', s.error);
        assert.ok(/-draft-/.test(s.draft_id));
        await gen.publish(s.id);
        const p = svc.get('nginx-502');
        assert.strictEqual(p.version, '1.0.1');
        assert.ok(p.files['scripts/01_nginx.sh'].includes('tail -n 200'));
        assert.ok(!svc.list({ includeDrafts: true }).some(x => /-draft-/.test(x.id)), '草稿应在发布后删除');
    });

    fs.rmSync(tmp, { recursive: true, force: true });
};
