// 极简技能库 IPC 注册（主进程）。

const fs = require('fs');
const path = require('path');

function wrap(fn) {
    return async (event, ...args) => {
        try {
            return { success: true, data: await fn(event, ...args) };
        } catch (e) {
            console.error('[skill]', e && e.message);
            return { success: false, message: e.message, issues: e.issues, riskKeys: e.riskKeys };
        }
    };
}

function registerSkillIpc({ ipcMain, dialog, getWindow, service, aiHelper }) {
    const h = (name, fn) => ipcMain.handle(`skill:${name}`, wrap(fn));

    // ---- 技能库 ----
    h('list', (e, opts) => service.list(opts || {}));
    h('get', (e, id) => service.get(id));
    h('validate', (e, payload) => service.validate(payload || {}));
    h('save', (e, payload) => service.save(payload || {}));
    h('clone', (e, id) => service.clone(id));
    h('resetBuiltin', (e, id) => service.resetBuiltin(id));
    h('remove', (e, id) => service.remove(id));
    h('restoreHidden', () => service.restoreHidden());
    h('setPinned', (e, id, pinned) => service.setPinned(id, pinned));
    h('pinnedMenu', () => service.pinnedMenu());
    h('exportText', (e, id) => service.exportText(id));

    h('exportFiles', async (e, ids) => {
        const list = (ids || []).filter(Boolean);
        if (!list.length) throw new Error('请选择要导出的技能');
        const win = getWindow();
        if (list.length === 1) {
            const p = service.get(list[0]);
            const r = await dialog.showSaveDialog(win, {
                title: '导出技能',
                defaultPath: `${p.id}.md`,
                filters: [{ name: 'Markdown 技能文件', extensions: ['md'] }]
            });
            if (r.canceled || !r.filePath) return { canceled: true };
            fs.writeFileSync(r.filePath, service.exportText(p.id), 'utf8');
            return { count: 1, path: r.filePath };
        }
        const r = await dialog.showOpenDialog(win, { title: '选择导出目录', properties: ['openDirectory', 'createDirectory'] });
        if (r.canceled || !r.filePaths[0]) return { canceled: true };
        for (const id of list) fs.writeFileSync(path.join(r.filePaths[0], `${id}.md`), service.exportText(id), 'utf8');
        return { count: list.length, path: r.filePaths[0] };
    });

    h('pickImportFiles', async () => {
        const r = await dialog.showOpenDialog(getWindow(), {
            title: '导入技能',
            properties: ['openFile', 'multiSelections'],
            filters: [{ name: '技能文件（.md / .wxskill / .json）', extensions: ['md', 'wxskill', 'txt', 'json', 'sh'] }]
        });
        if (r.canceled) return [];
        return r.filePaths.slice(0, 50).map(p => {
            const st = fs.statSync(p);
            if (st.size > 2 * 1024 * 1024) return { path: p, name: path.basename(p), error: '文件超过 2 MB' };
            return { path: p, name: path.basename(p), text: fs.readFileSync(p, 'utf8') };
        });
    });

    h('readDroppedFile', (e, filePath) => {
        const st = fs.statSync(filePath);
        if (!st.isFile()) throw new Error('不是文件');
        if (st.size > 2 * 1024 * 1024) throw new Error('文件超过 2 MB');
        return { name: path.basename(filePath), text: fs.readFileSync(filePath, 'utf8') };
    });

    // ---- 运行 ----
    h('startRun', (e, opts) => service.startRun(opts || {}));
    h('stopRun', (e, runId) => service.stopRun(runId));
    h('getRun', (e, runId) => service.getRun(runId));
    h('listRuns', (e, opts) => service.listRuns(opts || {}));
    h('reanalyze', (e, runId, opts) => service.reanalyze(runId, opts || {}));
    h('chat', (e, runId, analysisId, question) => service.chat(runId, analysisId, question));
    h('setRunKeep', (e, runId, keep) => service.setRunKeep(runId, keep));
    h('deleteRun', (e, runId) => service.deleteRun(runId));
    h('saveTextFile', async (e, { defaultName, content, ext = 'md' }) => {
        const r = await dialog.showSaveDialog(getWindow(), { title: '导出', defaultPath: defaultName, filters: [{ name: ext.toUpperCase(), extensions: [ext] }] });
        if (r.canceled || !r.filePath) return { canceled: true };
        fs.writeFileSync(r.filePath, String(content || ''), 'utf8');
        return { path: r.filePath };
    });

    // ---- 轻量化 AI 辅助 ----
    h('ai:generate', (e, payload) => aiHelper.generate(payload || {}));
    h('ai:generatePrompt', (e, payload) => aiHelper.generatePrompt(payload || {}));
    h('ai:fix', (e, payload) => aiHelper.fix(payload || {}));
}

module.exports = { registerSkillIpc };
