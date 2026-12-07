// 技能包 IPC 注册（主进程）。所有处理函数返回 { success, data } 或 { success: false, message, issues?, riskKeys? }。

const fs = require('fs');
const path = require('path');

function wrap(fn) {
    return async (event, ...args) => {
        try {
            return { success: true, data: await fn(event, ...args) };
        } catch (e) {
            console.error('[skillpack]', e && e.message);
            return { success: false, message: e.message, issues: e.issues, riskKeys: e.riskKeys };
        }
    };
}

/**
 * @param {object} o { ipcMain, dialog, getWindow, service, generator, genPrompts }
 */
function registerSkillIpc({ ipcMain, dialog, getWindow, service, generator, genPrompts }) {
    const h = (name, fn) => ipcMain.handle(`skill:${name}`, wrap(fn));

    // ---- 技能库 ----
    h('list', (e, opts) => service.list(opts || {}));
    h('get', (e, id) => service.get(id));
    h('validate', (e, payload) => service.validate(payload || {}));
    h('save', (e, opts) => service.save(opts || {}));
    h('clone', (e, id) => service.clone(id));
    h('updateForm', (e, id, form) => service.updateForm(id, form || {}));
    h('updateFiles', (e, id, files, riskAck) => service.updateFiles(id, files, riskAck));
    h('remove', (e, id) => service.remove(id));
    h('restoreHidden', () => service.restoreHidden());
    h('setPinned', (e, id, pinned) => service.setPinned(id, pinned));
    h('pinnedMenu', () => service.pinnedMenu());
    h('savePreset', (e, id, preset) => service.savePreset(id, preset || {}));
    h('deletePreset', (e, id, presetId) => service.deletePreset(id, presetId));
    h('builtinDiff', (e, id) => service.builtinDiff(id));
    h('adoptBuiltin', (e, id) => service.adoptBuiltin(id));
    h('ignoreBuiltin', (e, id) => service.ignoreBuiltinUpdate(id));
    h('exportText', (e, id) => service.exportText(id));

    h('exportFiles', async (e, ids) => {
        const list = (ids || []).filter(Boolean);
        if (!list.length) throw new Error('请选择要导出的技能');
        const win = getWindow();
        if (list.length === 1) {
            const p = service.get(list[0]);
            const r = await dialog.showSaveDialog(win, { title: '导出技能', defaultPath: `${p.id}.wxskill`, filters: [{ name: '万象匣技能', extensions: ['wxskill'] }] });
            if (r.canceled || !r.filePath) return { canceled: true };
            fs.writeFileSync(r.filePath, service.exportText(p.id), 'utf8');
            return { count: 1, path: r.filePath };
        }
        const r = await dialog.showOpenDialog(win, { title: '选择导出目录', properties: ['openDirectory', 'createDirectory'] });
        if (r.canceled || !r.filePaths[0]) return { canceled: true };
        for (const id of list) fs.writeFileSync(path.join(r.filePaths[0], `${id}.wxskill`), service.exportText(id), 'utf8');
        return { count: list.length, path: r.filePaths[0] };
    });

    h('pickImportFiles', async () => {
        const r = await dialog.showOpenDialog(getWindow(), { title: '导入技能', properties: ['openFile', 'multiSelections'], filters: [{ name: '万象匣技能', extensions: ['wxskill', 'txt', 'md'] }] });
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
    h('preflight', (e, opts) => service.preflight(opts || {}));
    h('startRun', (e, opts) => service.startRun(opts || {}));
    h('stopRun', (e, runId) => service.stopRun(runId));
    h('getRun', (e, runId, opts) => service.getRun(runId, opts || {}));
    h('listRuns', (e, opts) => service.listRuns(opts || {}));
    h('compareRuns', (e, runId, baseRunId) => service.compareRuns(runId, baseRunId));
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

    // ---- 生成 ----
    h('externalPrompt', () => genPrompts.externalGeneratePrompt());
    h('externalModifyPrompt', (e, id, request) => genPrompts.modifyPrompt({ request, bundle: service.exportText(id), external: true }));
    h('externalFixPrompt', (e, { issues, env, text }) => genPrompts.fixPrompt({ issues, env, bundle: text, external: true }));
    h('gen:create', (e, opts) => generator.create(opts || {}));
    h('gen:get', (e, id) => generator.get(id));
    h('gen:list', () => generator.list());
    h('gen:answer', (e, id, answers) => generator.answer(id, answers || {}));
    h('gen:feedback', (e, id, text) => generator.feedback(id, text));
    h('gen:confirm', (e, id) => generator.confirm(id));
    h('gen:fixFromTrial', (e, id, payload) => generator.fixFromTrial(id, payload || {}));
    h('gen:publish', (e, id, opts) => generator.publish(id, opts || {}));
    h('gen:discard', (e, id) => generator.discard(id));
    h('gen:cancel', (e, id) => generator.cancel(id));
    h('gen:retry', (e, id) => generator.retry(id));
    h('gen:handoff', (e, id) => generator.externalHandoff(id));
}

module.exports = { registerSkillIpc };
