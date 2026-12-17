// 轻量化 AI 辅助（aiHelper.js）单元测试
const assert = require('assert');
const { SkillAiHelper } = require('../src/main/skillpack/aiHelper');

let passed = 0;
async function test(name, fn) {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
}

(async () => {
    await test('一句话生成技能（JSON 响应）', async () => {
        const helper = new SkillAiHelper({
            aiService: {
                async chat() {
                    return {
                        content: JSON.stringify({
                            name: 'Nginx 502 排查',
                            description: '检查 Nginx worker 与错误日志',
                            tags: ['Nginx', '故障排查'],
                            script: '#!/usr/bin/env bash\necho "=== 错误日志 ==="\ntail -n 50 /var/log/nginx/error.log\n',
                            prompt: '关注 upstream timed out 与 connection refused'
                        }),
                        usage: { total: 300 }
                    };
                }
            }
        });
        const res = await helper.generate({ requirement: '排查 Nginx 502' });
        assert.strictEqual(res.ok, true);
        assert.strictEqual(res.skill.name, 'Nginx 502 排查');
        assert.ok(res.skill.script.includes('error.log'));
        assert.ok(res.skill.prompt.includes('upstream timed out'));
    });

    await test('模型返回 Markdown 时也能宽松兜底解析', async () => {
        const helper = new SkillAiHelper({
            aiService: {
                async chat() {
                    return {
                        content: '# 磁盘排查\n> 快速检查磁盘\n```bash\ndf -h\n```\n## 分析提示词\n磁盘超 90% 报警\n'
                    };
                }
            }
        });
        const res = await helper.generate({ requirement: '磁盘排查' });
        assert.strictEqual(res.ok, true);
        assert.strictEqual(res.skill.name, '磁盘排查');
        assert.ok(res.skill.script.includes('df -h'));
        assert.ok(res.skill.prompt.includes('90%'));
    });

    await test('根据已有脚本自动生成提示词', async () => {
        const helper = new SkillAiHelper({
            aiService: {
                async chat() {
                    return {
                        content: JSON.stringify({
                            name: 'Redis 内存检查',
                            description: '查看 Redis 内存与淘汰策略',
                            tags: ['Redis'],
                            prompt: '重点关注 used_memory 和 evicted_keys'
                        })
                    };
                }
            }
        });
        const res = await helper.generatePrompt({ script: '#!/usr/bin/env bash\nredis-cli info memory\n' });
        assert.strictEqual(res.name, 'Redis 内存检查');
        assert.ok(res.prompt.includes('evicted_keys'));
    });

    await test('按运行报错修复脚本', async () => {
        const helper = new SkillAiHelper({
            aiService: {
                async chat() {
                    return {
                        content: JSON.stringify({
                            name: '测试技能',
                            script: '#!/usr/bin/env bash\nif command -v ss >/dev/null 2>&1; then ss -s; fi\n',
                            prompt: '分析连接数',
                            note: '为 ss 命令补充了存在性检查'
                        })
                    };
                }
            }
        });
        const res = await helper.fix({
            skill: { name: '测试技能', script: '#!/usr/bin/env bash\nss -s\n', prompt: '分析连接数' },
            issuesText: 'ss: command not found'
        });
        assert.strictEqual(res.ok, true);
        assert.ok(res.skill.script.includes('command -v ss'));
        assert.strictEqual(res.skill.note, '为 ss 命令补充了存在性检查');
    });

    console.log(`\n全部通过：${passed} 项`);
})().catch(e => { console.error(e); process.exit(1); });
