// 远程终端：按键栏（控制键、导航键、F1-F12、Vim、tmux）
// 远程桌面、触控板等不方便按组合键的场景下点击发送。按键直接写入终端，不经过粘贴确认。
// 设计说明见 docs/requirements/远程终端模块.md 第 17 节

(function () {
    const VISIBLE_KEY = 'terminal.keyBarVisible';
    const SECTION_KEY = 'terminal.keyBarSection';

    const ESC = '\x1b';
    const ctrl = (ch) => String.fromCharCode(ch.toUpperCase().charCodeAt(0) & 0x1f);
    // 方向键、Home/End：普通模式发 CSI 序列，应用模式（vim、less 等）发 SS3 序列
    const cursor = (c) => ({ appCursor }) => (appCursor ? `${ESC}O${c}` : `${ESC}[${c}`);
    // Vim 命令先发 Esc 回到普通模式；冒号命令不带回车，由用户确认后按回车执行
    const vim = (s) => ESC + s;
    const TMUX = ctrl('b');

    const SECTIONS = [
        {
            id: 'ctrl',
            name: '控制键',
            keys: [
                { label: 'Ctrl+C', hint: '中断', desc: '中断当前命令', data: ctrl('c') },
                { label: 'Ctrl+D', hint: '退出', desc: '结束输入 / 退出当前 shell', data: ctrl('d') },
                { label: 'Ctrl+Z', hint: '挂起', desc: '挂起到后台（fg 恢复）', data: ctrl('z') },
                { label: 'Ctrl+L', hint: '清屏', desc: '清屏', data: ctrl('l') },
                { label: 'Ctrl+R', hint: '搜历史', desc: '反向搜索历史命令', data: ctrl('r') },
                { label: 'Ctrl+A', hint: '行首', desc: '光标移到行首（也是 screen 前缀键）', data: ctrl('a') },
                { label: 'Ctrl+E', hint: '行尾', desc: '光标移到行尾', data: ctrl('e') },
                { label: 'Ctrl+U', hint: '删至行首', desc: '删除光标前的内容', data: ctrl('u') },
                { label: 'Ctrl+K', hint: '删至行尾', desc: '删除光标后的内容', data: ctrl('k') },
                { label: 'Ctrl+W', hint: '删词', desc: '删除光标前一个词', data: ctrl('w') },
                { label: 'Ctrl+\\', hint: '强制退出', desc: '发送 SIGQUIT，Ctrl+C 无效时使用', data: '\x1c' },
                { label: 'Ctrl+Q', hint: '解冻', desc: '误按 Ctrl+S 导致终端无响应时，用它恢复输出', data: ctrl('q') }
            ]
        },
        {
            id: 'nav',
            name: '导航键',
            keys: [
                { label: 'Esc', desc: 'Esc', data: ESC },
                { label: 'Tab', desc: 'Tab 补全', data: '\t' },
                { label: '↑', desc: '上一条历史 / 上移', data: cursor('A') },
                { label: '↓', desc: '下一条历史 / 下移', data: cursor('B') },
                { label: '←', desc: '左移', data: cursor('D') },
                { label: '→', desc: '右移', data: cursor('C') },
                { label: 'Home', desc: '行首', data: cursor('H') },
                { label: 'End', desc: '行尾', data: cursor('F') },
                { label: 'PgUp', desc: '上翻页', data: `${ESC}[5~` },
                { label: 'PgDn', desc: '下翻页', data: `${ESC}[6~` },
                { label: 'Del', desc: '删除光标处字符', data: `${ESC}[3~` }
            ]
        },
        {
            id: 'fn',
            name: 'F1-F12',
            keys: [
                ['F1', `${ESC}OP`, '帮助（htop、mc）'], ['F2', `${ESC}OQ`, ''], ['F3', `${ESC}OR`, '搜索（htop）'], ['F4', `${ESC}OS`, '过滤（htop）'],
                ['F5', `${ESC}[15~`, '树形视图（htop）'], ['F6', `${ESC}[17~`, '排序（htop）'], ['F7', `${ESC}[18~`, ''], ['F8', `${ESC}[19~`, ''],
                ['F9', `${ESC}[20~`, '结束进程（htop）'], ['F10', `${ESC}[21~`, '退出（htop、mc）'], ['F11', `${ESC}[23~`, ''], ['F12', `${ESC}[24~`, '']
            ].map(([label, data, desc]) => ({ label, data, desc: desc || label }))
        },
        {
            id: 'vim',
            name: 'Vim',
            keys: [
                { label: 'Esc', hint: '普通模式', desc: '退出插入模式', data: ESC },
                { label: ':w', hint: '保存', desc: '保存（发送后按回车执行）', data: vim(':w') },
                { label: ':wq', hint: '保存退出', desc: '保存并退出（发送后按回车执行）', data: vim(':wq') },
                { label: ':q!', hint: '不保存退出', desc: '放弃修改并退出（发送后按回车执行）', data: vim(':q!') },
                { label: ':set nu', hint: '行号', desc: '显示行号（发送后按回车执行）', data: vim(':set nu') },
                { label: ':set paste', hint: '粘贴模式', desc: '粘贴前开启，避免自动缩进错乱（发送后按回车执行）', data: vim(':set paste') },
                { label: '/', hint: '搜索', desc: '向下搜索，输入关键词后回车；n 下一个，N 上一个', data: vim('/') },
                { label: 'n', hint: '下一个', desc: '跳到下一个搜索结果', data: vim('n') },
                { label: 'gg', hint: '文件首', desc: '跳到第一行', data: vim('gg') },
                { label: 'G', hint: '文件尾', desc: '跳到最后一行', data: vim('G') },
                { label: 'dd', hint: '删除行', desc: '删除当前行', data: vim('dd') },
                { label: 'u', hint: '撤销', desc: '撤销', data: vim('u') },
                { label: 'Ctrl+R', hint: '重做', desc: '重做', data: ESC + ctrl('r') }
            ]
        },
        {
            id: 'tmux',
            name: 'tmux',
            keys: [
                { label: 'Ctrl+B', hint: '前缀', desc: 'tmux 前缀键，之后再按命令键', data: TMUX },
                { label: 'd', hint: '脱离会话', desc: '脱离会话，程序继续运行（tmux attach 恢复）', data: `${TMUX}d` },
                { label: 'c', hint: '新窗口', desc: '新建窗口', data: `${TMUX}c` },
                { label: 'n', hint: '下个窗口', desc: '切换到下一个窗口', data: `${TMUX}n` },
                { label: 'p', hint: '上个窗口', desc: '切换到上一个窗口', data: `${TMUX}p` },
                { label: '"', hint: '上下分屏', desc: '上下分割窗格', data: `${TMUX}"` },
                { label: '%', hint: '左右分屏', desc: '左右分割窗格', data: `${TMUX}%` },
                { label: 'o', hint: '切换窗格', desc: '切换到下一个窗格', data: `${TMUX}o` },
                { label: '[', hint: '滚动模式', desc: '进入复制/滚动模式，q 退出', data: `${TMUX}[` }
            ]
        }
    ];

    class TerminalKeyBar {
        constructor(page, el) {
            this.page = page;
            this.el = el;
            this.visible = false;
            this.sectionId = SECTIONS[0].id;
        }

        init() {
            this.visible = Utils.storage.get(VISIBLE_KEY, true) !== false;
            const saved = Utils.storage.get(SECTION_KEY, null);
            if (SECTIONS.some(s => s.id === saved)) this.sectionId = saved;

            this.el.innerHTML = `
                <select class="terminal-qb-group" title="切换按键分组"></select>
                <div class="terminal-qb-list"></div>
            `;
            this.sectionSel = this.el.querySelector('.terminal-qb-group');
            this.listEl = this.el.querySelector('.terminal-qb-list');
            for (const s of SECTIONS) {
                const opt = document.createElement('option');
                opt.value = s.id;
                opt.textContent = s.name;
                this.sectionSel.appendChild(opt);
            }
            this.sectionSel.value = this.sectionId;
            this.sectionSel.addEventListener('change', () => {
                this.sectionId = this.sectionSel.value;
                Utils.storage.set(SECTION_KEY, this.sectionId);
                this._renderButtons();
                this._refocus();
            });
            // 按钮不抢终端焦点
            this.listEl.addEventListener('mousedown', (e) => {
                if (e.target.closest('.terminal-qb-btn')) e.preventDefault();
            });
            this.listEl.addEventListener('click', (e) => {
                const btn = e.target.closest('.terminal-qb-btn');
                if (btn) this.send(Number(btn.dataset.index));
            });
            this.listEl.addEventListener('wheel', (e) => {
                if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                    this.listEl.scrollLeft += e.deltaY;
                    e.preventDefault();
                }
            }, { passive: false });

            this._renderButtons();
            this._applyVisible();
        }

        toggle() {
            this.visible = !this.visible;
            Utils.storage.set(VISIBLE_KEY, this.visible);
            this._applyVisible();
            this._refocus();
        }

        _applyVisible() {
            this.el.style.display = this.visible ? '' : 'none';
            const btn = document.getElementById('terminalKeyBarBtn');
            if (btn) btn.classList.toggle('active', this.visible);
        }

        _refocus() {
            const v = this.page.activeReadyView();
            if (v) v.focus();
        }

        _section() {
            return SECTIONS.find(s => s.id === this.sectionId) || SECTIONS[0];
        }

        _renderButtons() {
            this.listEl.textContent = '';
            this._section().keys.forEach((k, i) => {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'terminal-qb-btn terminal-kb-btn';
                btn.dataset.index = String(i);
                btn.title = k.desc;
                const label = document.createElement('span');
                label.className = 'terminal-kb-label';
                label.textContent = k.label;
                btn.appendChild(label);
                if (k.hint) {
                    const hint = document.createElement('span');
                    hint.className = 'terminal-kb-hint';
                    hint.textContent = k.hint;
                    btn.appendChild(hint);
                }
                this.listEl.appendChild(btn);
            });
            this.refreshState();
        }

        /** 当前标签未连接时按钮置灰 */
        refreshState() {
            if (!this.listEl) return;
            const ready = !!this.page.activeReadyView();
            this.listEl.querySelectorAll('.terminal-qb-btn').forEach(b => { b.disabled = !ready; });
        }

        send(index) {
            const key = this._section().keys[index];
            const view = this.page.activeReadyView();
            if (!key) return;
            if (!view) {
                Utils.notify.warning('当前没有已连接的终端');
                return;
            }
            view.sendKey(key.data);
            view.focus();
        }
    }

    window.TerminalKeyBar = TerminalKeyBar;
})();
