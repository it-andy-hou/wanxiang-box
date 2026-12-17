// 远程终端：命令输入框（输入缓冲区、语法/拼写/风险检查、逐行发送到一个或多个会话）
// 设计说明见 docs/requirements/远程终端模块.md 第 16 节
//
// 关键点：
// - 逐行发送"行内容 + 回车"，不走 bracketed paste，远端每行都会执行；行间按设置间隔
// - 检查只在本地进行：语法错误发送前确认，拼写等提示只显示；风险复用 riskAnalyzer
// - 与快捷命令栏互不影响；历史与终端补全共用（每行单独记录，不过滤敏感信息）

(function () {
    const isMac = typeof process !== 'undefined' && process.platform === 'darwin';

    const DRAFT_KEY = 'terminal.commandInputDraft';
    const VISIBLE_KEY = 'terminal.commandInputVisible';
    const COLLAPSED_KEY = 'terminal.commandInputCollapsed';
    const HEIGHT_KEY = 'terminal.commandInputHeight';     // 拖动设定的输入区高度（px），未设定时随内容伸缩
    const MAX_HEIGHT_RATIO = 0.6;                          // 输入区最高占终端页面高度的比例
    const CONTENT_MAX = 10000;
    const MIN_ROWS = 2;
    const MAX_ROWS = 10;
    const CHECK_DELAY_MS = 200;
    const ISSUES_SHOWN = 3;
    const HISTORY_MIN = 2;
    const HISTORY_MAX = 500;

    // ============================================================
    // 检查（纯函数，供 scripts/test-terminal-command-input.js 测试）
    // ============================================================

    // 命令位置上常见的拼写错误 -> 正确写法
    const TYPOS = {
        sl: 'ls', 'ls-l': 'ls -l', 'ls-la': 'ls -la', 'cd..': 'cd ..',
        gerp: 'grep', grpe: 'grep', gpre: 'grep', rgep: 'grep',
        suod: 'sudo', sduo: 'sudo', sudu: 'sudo',
        systemclt: 'systemctl', sytemctl: 'systemctl', systenctl: 'systemctl', systmctl: 'systemctl', systemct: 'systemctl',
        dokcer: 'docker', docekr: 'docker', dcoker: 'docker', doker: 'docker',
        gti: 'git', igt: 'git',
        kubeclt: 'kubectl', kubctl: 'kubectl',
        pyhton: 'python', pytohn: 'python', pyhton3: 'python3',
        ifocnfig: 'ifconfig', ifcofnig: 'ifconfig',
        tial: 'tail', tali: 'tail',
        claer: 'clear', clera: 'clear', cler: 'clear',
        eixt: 'exit', exti: 'exit',
        vmi: 'vim', ivm: 'vim',
        mkdri: 'mkdir', mkidr: 'mkdir',
        chmdo: 'chmod', chomd: 'chmod', chonw: 'chown', chwon: 'chown',
        mroe: 'more', lses: 'less',
        cta: 'cat', tpo: 'top', hotp: 'htop',
        netsat: 'netstat', nestat: 'netstat',
        servcie: 'service', serivce: 'service',
        ehco: 'echo', ecoh: 'echo',
        wegt: 'wget', crul: 'curl', culr: 'curl',
        sssh: 'ssh', scpp: 'scp',
        histroy: 'history', hsitory: 'history',
        journalclt: 'journalctl', jounralctl: 'journalctl',
        yu: 'yum', atp: 'apt', 'apt-gt': 'apt-get'
    };
    // 这些命令后面的词仍是命令（sudo systemclt …）
    const PREFIX_COMMANDS = new Set(['sudo', 'nohup', 'time', 'exec', 'command', 'builtin', 'nice', 'xargs', 'env', 'stdbuf', 'watch']);
    // 引号外出现时通常是从文档复制带来的中文标点
    const CJK_PUNCT = new Set(['“', '”', '‘', '’', '；', '｜', '（', '）', '＞', '＜', '＆', '\u3000']);
    // 行首提示符：$ ls、[root@host ~]# ls、root@host:~$ ls
    const PROMPT_PREFIX_RE = /^\s*(?:\[[^\]\n]*@[^\]\n]*\]\s*[$#]|[\w.-]+@[\w.-]+:\S*\s*[$#]|\$)\s+\S/;
    const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
    const BLOCK_OPEN = { if: 'fi', for: 'done', while: 'done', until: 'done', select: 'done', case: 'esac' };
    const BLOCK_CLOSE = new Set(['fi', 'done', 'esac']);
    const SEP_CHARS = new Set([' ', '\t', '\n', ';', '&', '|', '(', ')', '<', '>']);

    /** 换行符统一为 \n，去掉首尾空行（中间空行保留，保证 here-doc 内容不变） */
    function normalizeText(text) {
        const lines = String(text || '').replace(/\r\n|\r/g, '\n').split('\n');
        while (lines.length && !lines[0].trim()) lines.shift();
        while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
        return lines.join('\n');
    }

    function splitLines(text) {
        const t = normalizeText(text);
        return t ? t.split('\n') : [];
    }

    /**
     * 本地检查一段 shell 文本。
     * 返回 [{ level: 'error'|'warn', line, message }]，按行号排序；error 发送前需确认，warn 只提示。
     * 这是近似的词法分析，目标是覆盖常见错误且不误报，不追求完整的 shell 语法。
     */
    function checkCommand(rawText) {
        const text = normalizeText(rawText);
        const issues = [];
        if (!text) return issues;
        const add = (level, line, message) => issues.push({ level, line, message });
        const warnedLines = { punct: new Set() };

        const n = text.length;
        let i = 0;
        let line = 1;
        let lineStart = true;      // 处于逻辑行开头（用于提示符检查）
        let cmdPos = true;         // 下一个词处于命令位置
        let skipNext = false;      // 下一个词是重定向目标
        let afterPrefix = false;   // 上一个命令词是 sudo 等前缀
        let word = '';
        let wordQuoted = false;    // 词中含引号/转义/替换，不作为关键字
        let wordLine = 1;
        const blocks = [];         // { kw, expect, line, caseMode?, depth? }
        const parens = [];         // { ch: '(' | '$(' | '{' | '${', line, saved? }
        const heredocs = [];       // 本行登记、下一行开始的 here-doc { delim, strip, line }

        const caseTop = () => {
            for (let k = blocks.length - 1; k >= 0; k--) if (blocks[k].kw === 'case') return blocks[k];
            return null;
        };
        const inCasePattern = () => {
            const c = caseTop();
            return !!(c && c === blocks[blocks.length - 1] && c.caseMode === 'pattern' && c.depth === parens.length);
        };

        function closeBlock(kw, ln) {
            const top = blocks[blocks.length - 1];
            if (top && top.expect === kw) { blocks.pop(); return; }
            const idx = blocks.map(b => b.expect).lastIndexOf(kw);
            if (idx < 0) { add('error', ln, `多余的 ${kw}，前面没有对应的开始`); return; }
            for (let k = blocks.length - 1; k > idx; k--) add('error', blocks[k].line, `${blocks[k].kw} 缺少 ${blocks[k].expect}`);
            blocks.length = idx;
        }

        function endWord() {
            if (!word) return;
            const w = word;
            const quoted = wordQuoted;
            const ln = wordLine;
            word = '';
            wordQuoted = false;
            if (skipNext) { skipNext = false; return; }

            const c = caseTop();
            if (c && c === blocks[blocks.length - 1] && c.depth === parens.length) {
                if (c.caseMode === 'word') {
                    if (w === 'in' && !quoted) c.caseMode = 'pattern';
                    return;
                }
                if (c.caseMode === 'pattern') {
                    if (w === 'esac' && !quoted) { blocks.pop(); cmdPos = false; }
                    return;                                 // 模式词不是命令
                }
            }
            if (!cmdPos) return;
            const wasPrefix = afterPrefix;
            afterPrefix = false;
            if (quoted) { cmdPos = false; return; }
            if (ASSIGN_RE.test(w)) return;                  // A=1 cmd：下一个词仍是命令
            if (wasPrefix && w.startsWith('-')) { afterPrefix = true; return; }   // sudo -E cmd
            if (Object.prototype.hasOwnProperty.call(BLOCK_OPEN, w)) {
                const b = { kw: w, expect: BLOCK_OPEN[w], line: ln };
                if (w === 'case') { b.caseMode = 'word'; b.depth = parens.length; }
                blocks.push(b);
                cmdPos = w === 'if' || w === 'while' || w === 'until';
                return;
            }
            if (BLOCK_CLOSE.has(w)) { closeBlock(w, ln); cmdPos = false; return; }
            if (w === 'then' || w === 'else' || w === 'elif' || w === 'do' || w === '!') return;
            if (w === '{') { parens.push({ ch: '{', line: ln }); return; }
            if (w === '}') {
                if (parens.length && parens[parens.length - 1].ch === '{') parens.pop();
                cmdPos = false;
                return;
            }
            if (w === 'function') { cmdPos = false; return; }
            if (PREFIX_COMMANDS.has(w)) { afterPrefix = true; return; }
            if (Object.prototype.hasOwnProperty.call(TYPOS, w)) add('warn', ln, `「${w}」可能是「${TYPOS[w]}」的拼写错误`);
            cmdPos = false;
        }

        function wordChar(ch) {
            if (!word) wordLine = line;
            word += ch;
        }

        /** 读取 here-doc 结束标记（去掉引号与转义） */
        function readHeredocDelim() {
            while (i < n && (text[i] === ' ' || text[i] === '\t')) i++;
            let d = '';
            let q = null;
            while (i < n) {
                const ch = text[i];
                if (q) {
                    if (ch === q) q = null; else d += ch;
                    i++;
                    continue;
                }
                if (ch === "'" || ch === '"') { q = ch; i++; continue; }
                if (ch === '\\' && i + 1 < n) { d += text[i + 1]; i += 2; continue; }
                if (SEP_CHARS.has(ch)) break;
                d += ch;
                i++;
            }
            return d;
        }

        /** 在一个换行之后：消耗本行登记的 here-doc 正文，返回是否到达文本末尾 */
        function consumeHeredocs() {
            while (heredocs.length) {
                const h = heredocs.shift();
                let found = false;
                while (i < n) {
                    let end = text.indexOf('\n', i);
                    if (end < 0) end = n;
                    let body = text.slice(i, end);
                    if (h.strip) body = body.replace(/^\t+/, '');
                    i = end < n ? end + 1 : n;
                    if (end < n) line++;
                    if (body === h.delim) { found = true; break; }
                }
                if (!found) add('error', h.line, `here-doc 缺少结束标记 ${h.delim}`);
            }
        }

        function newline() {
            endWord();
            line++;
            lineStart = true;
            cmdPos = true;
            skipNext = false;
            afterPrefix = false;
            consumeHeredocs();
        }

        while (i < n) {
            const ch = text[i];

            if (lineStart) {
                lineStart = false;
                let end = text.indexOf('\n', i);
                if (end < 0) end = n;
                if (PROMPT_PREFIX_RE.test(text.slice(i, end))) add('warn', line, '行首带有提示符（如 $ 或 [root@host ~]#），可能是从文档复制带来的');
            }

            // 单引号：原样到下一个 '
            if (ch === "'" || (ch === '$' && text[i + 1] === "'")) {
                const ansi = ch === '$';
                const startLine = line;
                i += ansi ? 2 : 1;
                if (!word) wordLine = line;
                word += 'q';
                wordQuoted = true;
                let closed = false;
                while (i < n) {
                    const c2 = text[i];
                    if (ansi && c2 === '\\' && i + 1 < n) { if (text[i + 1] === '\n') line++; i += 2; continue; }
                    if (c2 === '\n') line++;
                    i++;
                    if (c2 === "'") { closed = true; break; }
                }
                if (!closed) add('error', startLine, '单引号未闭合');
                continue;
            }
            // 双引号 / 反引号
            if (ch === '"' || ch === '`') {
                const startLine = line;
                i++;
                if (!word) wordLine = line;
                word += 'q';
                wordQuoted = true;
                let closed = false;
                while (i < n) {
                    const c2 = text[i];
                    if (c2 === '\\' && i + 1 < n) { if (text[i + 1] === '\n') line++; i += 2; continue; }
                    if (c2 === '\n') line++;
                    i++;
                    if (c2 === ch) { closed = true; break; }
                }
                if (!closed) add('error', startLine, ch === '"' ? '双引号未闭合' : '反引号未闭合');
                continue;
            }
            // 转义：\ 换行为续行
            if (ch === '\\') {
                if (i + 1 >= n) { add('error', line, '最后一行以 \\ 结尾，续行后没有内容'); i++; continue; }
                if (text[i + 1] === '\n') { endWord(); line++; i += 2; continue; }
                if (!word) wordLine = line;
                word += text[i + 1];
                wordQuoted = true;
                i += 2;
                continue;
            }
            // 注释：词首的 #
            if (ch === '#' && !word) {
                while (i < n && text[i] !== '\n') i++;
                continue;
            }
            if (ch === '\n') { i++; newline(); continue; }
            if (CJK_PUNCT.has(ch) && !warnedLines.punct.has(line)) {
                warnedLines.punct.add(line);
                add('warn', line, `含中文标点「${ch === '\u3000' ? '全角空格' : ch}」，shell 不会把它当作符号`);
            }
            if (ch === ' ' || ch === '\t') { endWord(); i++; continue; }

            if (ch === ';') {
                endWord();
                const c = caseTop();
                if (text[i + 1] === ';' || (text[i + 1] === '&')) {
                    i += text[i + 1] === ';' && text[i + 2] === '&' ? 3 : 2;
                    if (c && c === blocks[blocks.length - 1] && c.caseMode === 'body') c.caseMode = 'pattern';
                } else {
                    i++;
                }
                cmdPos = true;
                afterPrefix = false;
                continue;
            }
            if (ch === '&' || ch === '|') {
                endWord();
                i += (text[i + 1] === ch || (ch === '|' && text[i + 1] === '&')) ? 2 : 1;
                if (ch === '&' && text[i] === '>') { i++; if (text[i] === '>') i++; skipNext = true; continue; }
                cmdPos = true;
                afterPrefix = false;
                continue;
            }
            if (ch === '(') {
                if (word.endsWith('$')) {
                    // $( 或 $((：命令替换，结束后恢复外层词
                    parens.push({ ch: '$(', line, saved: { word: word.slice(0, -1), cmdPos, skipNext, afterPrefix, wordLine } });
                    word = '';
                    wordQuoted = false;
                    cmdPos = true;
                    skipNext = false;
                    afterPrefix = false;
                    i++;
                    continue;
                }
                endWord();
                i++;
                if (inCasePattern()) continue;               // case 模式 (a|b)
                parens.push({ ch: '(', line });
                cmdPos = true;
                continue;
            }
            if (ch === ')') {
                endWord();
                i++;
                if (inCasePattern()) {
                    caseTop().caseMode = 'body';
                    cmdPos = true;
                    continue;
                }
                const top = parens[parens.length - 1];
                if (top && (top.ch === '(' || top.ch === '$(')) {
                    parens.pop();
                    if (top.ch === '$(') {
                        word = top.saved.word + 's';
                        wordQuoted = true;
                        wordLine = top.saved.wordLine;
                        cmdPos = top.saved.cmdPos;
                        skipNext = top.saved.skipNext;
                        afterPrefix = top.saved.afterPrefix;
                        continue;
                    }
                }
                cmdPos = false;
                continue;
            }
            if (ch === '<' || ch === '>') {
                endWord();
                if (ch === '<' && text[i + 1] === '<' && text[i + 2] === '<') { i += 3; skipNext = true; continue; }
                if (ch === '<' && text[i + 1] === '<') {
                    i += 2;
                    let strip = false;
                    if (text[i] === '-') { strip = true; i++; }
                    const delim = readHeredocDelim();
                    if (delim) heredocs.push({ delim, strip, line });
                    else add('error', line, '<< 后缺少 here-doc 结束标记');
                    continue;
                }
                if (text[i + 1] === '(') {                    // 进程替换 <( ) / >( )
                    parens.push({ ch: '(', line });
                    i += 2;
                    cmdPos = true;
                    continue;
                }
                i++;
                if (text[i] === ch || text[i] === '&' || text[i] === '|' || (ch === '<' && text[i] === '>')) i++;
                skipNext = true;
                continue;
            }
            // 普通字符；${ … } 计入括号
            if (ch === '{' && word.endsWith('$')) {
                parens.push({ ch: '${', line });
                wordChar(ch);
                i++;
                continue;
            }
            if (ch === '}' && parens.length && parens[parens.length - 1].ch === '${') {
                parens.pop();
                wordChar(ch);
                i++;
                continue;
            }
            wordChar(ch);
            i++;
        }
        endWord();
        consumeHeredocs();
        for (const h of heredocs) add('error', h.line, `here-doc 缺少结束标记 ${h.delim}`);

        const PAREN_TEXT = { '(': '(', '$(': '$(', '{': '{', '${': '${' };
        for (const p of parens) add('error', p.line, `${PAREN_TEXT[p.ch]} 未闭合`);
        for (const b of blocks) add('error', b.line, `${b.kw} 缺少 ${b.expect}`);

        // Tab：逐行发送时远端会当作补全键
        const lines = text.split('\n');
        const tabLine = lines.findIndex(l => l.includes('\t'));
        if (tabLine >= 0) add('warn', tabLine + 1, '含 Tab 字符，发送时远端会把它当作补全键');

        issues.sort((a, b) => a.line - b.line || (a.level === b.level ? 0 : a.level === 'error' ? -1 : 1));
        return issues;
    }

    /** 输入框发出的一行是否进入历史（不过滤敏感信息，见 16.7） */
    function historyLine(line) {
        const cmd = String(line || '').trim();
        if (cmd.length < HISTORY_MIN || cmd.length > HISTORY_MAX) return null;
        // eslint-disable-next-line no-control-regex
        if (/[\x00-\x1f\x7f]/.test(cmd)) return null;
        return cmd;
    }

    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const esc = (str) => String(str == null ? '' : str)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

    // ============================================================
    // 输入框控制器
    // ============================================================

    class TerminalCommandInput {
        constructor(page, el) {
            this.page = page;
            this.el = el;
            this.mode = 'current';           // current | all | pick（不跨重启保存）
            this.picked = new Set();         // pick 模式下勾选的 TerminalView
            this.job = null;                 // 发送中的任务
            this.visible = true;
            this.hist = null;                // ↑ 浏览历史时的状态 { list, pos, draft }
            this.collapsed = false;
            this.manualHeight = null;        // 拖动设定的高度，null 表示随内容伸缩
        }

        init() {
            const sendKey = isMac ? '⌘+Enter' : 'Ctrl+Enter';
            this.el.innerHTML = `
                <div class="terminal-ci-toolbar">
                    <button type="button" class="terminal-ci-btn" data-act="clear" title="清空输入框">清空</button>
                    <span class="terminal-ci-sep"></span>
                    <label class="terminal-ci-label" for="terminalCiTarget">发送给：</label>
                    <select class="terminal-ci-target" id="terminalCiTarget">
                        <option value="current">当前会话</option>
                        <option value="all">所有已连接会话</option>
                        <option value="pick">选择会话…</option>
                    </select>
                    <button type="button" class="terminal-ci-badge" data-act="pick" title=""></button>
                    <span class="terminal-ci-spacer"></span>
                    <span class="terminal-ci-progress" style="display:none">
                        <span class="terminal-ci-progress-text"></span>
                        <button type="button" class="terminal-ci-btn" data-act="stop">停止</button>
                    </span>
                    <span class="terminal-ci-hint">${esc(sendKey)} 执行</span>
                    <button type="button" class="terminal-ci-btn terminal-ci-collapse" data-act="collapse"></button>
                </div>
                <div class="terminal-ci-resizer" title="拖动调整高度，双击恢复自动高度"></div>
                <textarea class="terminal-ci-text" rows="${MIN_ROWS}" spellcheck="false" autocomplete="off"
                    maxlength="${CONTENT_MAX}" placeholder="输入命令，Enter 换行，${esc(sendKey)} 执行命令"></textarea>
                <div class="terminal-ci-issues" style="display:none"></div>
            `;
            this.textEl = this.el.querySelector('.terminal-ci-text');
            this.targetSel = this.el.querySelector('.terminal-ci-target');
            this.badgeEl = this.el.querySelector('.terminal-ci-badge');
            this.issuesEl = this.el.querySelector('.terminal-ci-issues');
            this.progressEl = this.el.querySelector('.terminal-ci-progress');

            this.visible = Utils.storage.get(VISIBLE_KEY, true) !== false;
            this.collapsed = Utils.storage.get(COLLAPSED_KEY, false) === true;
            const h = Number(Utils.storage.get(HEIGHT_KEY, null));
            this.manualHeight = Number.isFinite(h) && h > 0 ? h : null;
            this.hintEl = this.el.querySelector('.terminal-ci-hint');
            this.hintText = this.hintEl.textContent;
            this.collapseBtn = this.el.querySelector('[data-act="collapse"]');
            this.collapseBtn.addEventListener('click', () => this.setCollapsed(!this.collapsed));
            // 收起时点击工具栏空白处展开
            this.el.querySelector('.terminal-ci-toolbar').addEventListener('click', (e) => {
                if (!this.collapsed) return;
                if (e.target.closest('button, select, label')) return;
                this.setCollapsed(false);
            });
            this._bindResizer(this.el.querySelector('.terminal-ci-resizer'));
            this.textEl.value = String(Utils.storage.get(DRAFT_KEY, '') || '').slice(0, CONTENT_MAX);

            this.el.querySelector('[data-act="clear"]').addEventListener('click', () => {
                this._setText('');
                this.textEl.focus();
            });
            this.el.querySelector('[data-act="stop"]').addEventListener('click', () => this.stop());
            this.badgeEl.addEventListener('click', () => { if (this.mode === 'pick') this._openPicker(); });
            this.targetSel.addEventListener('change', () => {
                this.mode = this.targetSel.value;
                if (this.mode === 'pick') this._openPicker();
                else this._closePicker();
                this.refreshState();
            });

            this.textEl.addEventListener('input', () => {
                this.hist = null;
                this._onTextChanged();
            });
            this.textEl.addEventListener('keydown', (e) => this._onKey(e));
            this.textEl.addEventListener('focus', () => this.page.setTerminalFocused(true));
            this.textEl.addEventListener('blur', () => {
                this.page.setTerminalFocused(false);
                this._saveDraft(true);
            });
            window.addEventListener('beforeunload', () => this._saveDraft(true));
            window.addEventListener('resize', () => this.layout());

            this._applyVisible();
            this._applyCollapsed();
            this._autoSize();
            this._runCheck();
            this.refreshState();
        }

        // ---------------- 折叠 / 高度 ----------------

        setCollapsed(collapsed) {
            this.collapsed = !!collapsed;
            Utils.storage.set(COLLAPSED_KEY, this.collapsed);
            if (this.collapsed) this._closePicker();
            this._applyCollapsed();
            if (this.collapsed) {
                const v = this.page.activeReadyView();
                if (v) v.focus();
            } else {
                this.layout();
                this.textEl.focus();
            }
        }

        _applyCollapsed() {
            this.el.classList.toggle('is-collapsed', this.collapsed);
            this.collapseBtn.innerHTML = this.collapsed
                ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg>'
                : '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
            this.collapseBtn.title = this.collapsed ? '展开输入区' : '收起输入区';
            this._renderHint();
        }

        /** 收起时提示草稿行数，避免忘了框里还有内容 */
        _renderHint() {
            if (!this.hintEl) return;
            if (!this.collapsed) {
                this.hintEl.textContent = this.hintText;
                return;
            }
            const n = splitLines(this.textEl.value).length;
            this.hintEl.textContent = n ? `输入区已收起 · 草稿 ${n} 行` : '输入区已收起';
        }

        _heightBounds() {
            const style = getComputedStyle(this.textEl);
            const lh = parseFloat(style.lineHeight) || 18;
            const pad = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0)
                + (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
            const page = this.el.closest('.terminal-page');
            const pageH = page ? page.clientHeight : window.innerHeight;
            const min = Math.ceil(lh * MIN_ROWS + pad);
            return { lh, pad, min, max: Math.max(min, Math.floor(pageH * MAX_HEIGHT_RATIO)) };
        }

        _bindResizer(handle) {
            handle.addEventListener('mousedown', (e) => {
                if (e.button !== 0 || this.collapsed) return;
                e.preventDefault();
                const startY = e.clientY;
                const startH = this.textEl.getBoundingClientRect().height;
                const { min, max } = this._heightBounds();
                document.body.classList.add('terminal-ci-resizing');
                const onMove = (ev) => {
                    this.manualHeight = Math.round(Math.max(min, Math.min(max, startH + (startY - ev.clientY))));
                    this._autoSize();
                };
                const onUp = () => {
                    document.removeEventListener('mousemove', onMove);
                    document.removeEventListener('mouseup', onUp);
                    document.body.classList.remove('terminal-ci-resizing');
                    Utils.storage.set(HEIGHT_KEY, this.manualHeight);
                };
                document.addEventListener('mousemove', onMove);
                document.addEventListener('mouseup', onUp);
            });
            handle.addEventListener('dblclick', () => {
                this.manualHeight = null;
                Utils.storage.remove(HEIGHT_KEY);
                this._autoSize();
            });
        }

        // ---------------- 显示 ----------------

        toggle() {
            this.visible = !this.visible;
            Utils.storage.set(VISIBLE_KEY, this.visible);
            this._applyVisible();
            this.layout();
            if (this.visible) this.textEl.focus();
            else if (this.page.activeReadyView()) this.page.activeReadyView().focus();
        }

        _applyVisible() {
            this.el.style.display = this.visible ? '' : 'none';
            const btn = document.getElementById('terminalCmdInputBtn');
            if (btn) btn.classList.toggle('active', this.visible);
        }

        focus() {
            if (this.visible) this.textEl.focus();
        }

        /** 页面或输入框从隐藏变为显示后重新计算高度（隐藏时测不到内容高度） */
        layout() {
            if (this.textEl) this._autoSize();
        }

        _autoSize() {
            const t = this.textEl;
            if (!t.offsetParent) return;
            const { lh, pad, min, max } = this._heightBounds();
            let h;
            if (this.manualHeight) {
                // 拖动设定的高度；窗口变小时按当前上限收缩
                h = Math.max(min, Math.min(max, this.manualHeight));
            } else {
                t.style.height = 'auto';
                h = Math.max(min, Math.min(t.scrollHeight + (parseFloat(getComputedStyle(t).borderTopWidth) || 0) * 2, lh * MAX_ROWS + pad, max));
            }
            t.style.height = `${Math.ceil(h)}px`;
            t.style.overflowY = t.scrollHeight > t.clientHeight + 1 ? 'auto' : 'hidden';
        }

        _setText(value, { caretEnd = true } = {}) {
            this.textEl.value = value;
            if (caretEnd) this.textEl.selectionStart = this.textEl.selectionEnd = value.length;
            this._onTextChanged();
        }

        _onTextChanged() {
            this._autoSize();
            if (this.collapsed) this._renderHint();
            this._saveDraft(false);
            clearTimeout(this._checkTimer);
            this._checkTimer = setTimeout(() => this._runCheck(), CHECK_DELAY_MS);
        }

        _saveDraft(now) {
            clearTimeout(this._draftTimer);
            const save = () => Utils.storage.set(DRAFT_KEY, this.textEl.value);
            if (now) save();
            else this._draftTimer = setTimeout(save, 500);
        }

        // ---------------- 检查结果 ----------------

        _analyze(text) {
            const issues = checkCommand(text);
            const risk = window.RiskAnalyzer ? window.RiskAnalyzer.analyzeRisk(normalizeText(text)) : { level: 'normal', findings: [] };
            return { issues, risk };
        }

        _runCheck() {
            const { issues, risk } = this._analyze(this.textEl.value);
            const items = [];
            for (const f of (risk.findings || [])) {
                if (f.level === 'high' || f.level === 'medium') {
                    items.push({ level: f.level === 'high' ? 'high' : 'medium', line: f.line, message: `${f.level === 'high' ? '高危' : '中危'}：${f.message}` });
                }
            }
            for (const it of issues) items.push(it);
            const order = { high: 0, error: 1, medium: 2, warn: 3 };
            items.sort((a, b) => order[a.level] - order[b.level] || a.line - b.line);
            this.issuesEl.textContent = '';
            if (!items.length) {
                this.issuesEl.style.display = 'none';
                return;
            }
            for (const it of items.slice(0, ISSUES_SHOWN)) {
                const row = document.createElement('div');
                row.className = `terminal-ci-issue level-${it.level}`;
                row.textContent = `第 ${it.line} 行：${it.message}`;
                this.issuesEl.appendChild(row);
            }
            if (items.length > ISSUES_SHOWN) {
                const more = document.createElement('div');
                more.className = 'terminal-ci-issue level-more';
                more.textContent = `… 另有 ${items.length - ISSUES_SHOWN} 项`;
                this.issuesEl.appendChild(more);
            }
            this.issuesEl.style.display = '';
        }

        // ---------------- 按键 ----------------

        _onKey(e) {
            if (e.isComposing || e.keyCode === 229) return;       // 输入法组字中
            const mod = isMac ? e.metaKey : e.ctrlKey;
            if (e.key === 'Enter' && mod && !e.shiftKey && !e.altKey) {
                e.preventDefault();
                this.send();
                return;
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                const v = this.page.activeReadyView();
                if (v) v.focus();
                return;
            }
            if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
                const t = this.textEl;
                if (t.selectionStart !== t.selectionEnd) return;
                const value = t.value;
                const pos = t.selectionStart;
                if (e.key === 'ArrowUp' && value.lastIndexOf('\n', pos - 1) < 0) {
                    if (this._historyStep(1)) e.preventDefault();
                } else if (e.key === 'ArrowDown' && value.indexOf('\n', pos) < 0) {
                    if (this._historyStep(-1)) e.preventDefault();
                }
            }
        }

        /** dir=1 更早，dir=-1 更新；返回是否处理 */
        _historyStep(dir) {
            const H = window.TerminalAutocomplete && window.TerminalAutocomplete.history;
            if (!this.hist) {
                if (dir < 0 || !H) return false;
                const list = H.recent(1000);
                if (!list.length) return false;
                this.hist = { list, pos: -1, draft: this.textEl.value };
            }
            const h = this.hist;
            const next = h.pos + dir;
            if (next >= h.list.length) return true;              // 已是最早一条
            if (next < 0) {
                const draft = h.draft;
                this.hist = null;
                this._setText(draft);
                return true;
            }
            h.pos = next;
            this._setText(h.list[next]);
            this.hist = h;                                       // _setText 不经过 input 事件，状态保留
            return true;
        }

        // ---------------- 目标 ----------------

        _views() {
            return this.page.views || [];
        }

        _isBroadcast() {
            return this.mode !== 'current';
        }

        /** 按当前模式得到候选目标（未过滤连接状态） */
        _candidates() {
            if (this.mode === 'all') return this._views().slice();
            if (this.mode === 'pick') return this._views().filter(v => this.picked.has(v));
            const v = this.page.pickerOpen ? null : this.page.active;
            return v ? [v] : [];
        }

        onViewRemoved(view) {
            this.picked.delete(view);
        }

        refreshState() {
            if (!this.badgeEl) return;
            for (const v of Array.from(this.picked)) if (!this._views().includes(v)) this.picked.delete(v);
            const cands = this._candidates();
            const ready = cands.filter(v => v.state === 'ready').length;
            let text;
            if (this.mode === 'current') {
                text = ready ? '1 个会话已连接' : '当前会话未连接';
            } else if (this.mode === 'all') {
                text = `广播 · ${ready} 个会话已连接`;
            } else {
                text = cands.length ? `广播 · 已选 ${cands.length} 个，${ready} 个已连接` : '未选择会话，点击选择';
            }
            this.badgeEl.textContent = text;
            this.badgeEl.title = this.mode === 'pick' ? '点击修改选择' : cands.map(v => v.label).join('\n');
            this.badgeEl.classList.toggle('is-empty', ready === 0);
            this.badgeEl.classList.toggle('is-clickable', this.mode === 'pick');
            this.el.classList.toggle('is-broadcast', this._isBroadcast());
            if (this.targetSel.value !== this.mode) this.targetSel.value = this.mode;
        }

        _openPicker() {
            this._closePicker();
            const pop = document.createElement('div');
            pop.className = 'terminal-ci-picker';
            const views = this._views();
            if (!views.length) {
                pop.innerHTML = '<div class="terminal-ci-picker-empty">暂无终端标签</div>';
            } else {
                pop.innerHTML = `
                    <div class="terminal-ci-picker-head">
                        <span>选择接收命令的会话</span>
                        <button type="button" data-act="all">全选已连接</button>
                        <button type="button" data-act="none">清空</button>
                    </div>
                    <div class="terminal-ci-picker-list"></div>`;
                const list = pop.querySelector('.terminal-ci-picker-list');
                views.forEach((v, idx) => {
                    const row = document.createElement('label');
                    row.className = `terminal-ci-picker-item${v.state === 'ready' ? '' : ' is-offline'}`;
                    row.innerHTML = '<input type="checkbox"><span class="name"></span><span class="sub"></span>';
                    const cb = row.querySelector('input');
                    cb.checked = this.picked.has(v);
                    cb.dataset.idx = String(idx);
                    row.querySelector('.name').textContent = this.page._tabTitle ? this.page._tabTitle(v) : v.label;
                    row.querySelector('.sub').textContent = `${v.label}${v.state === 'ready' ? '' : ' · 未连接'}`;
                    cb.addEventListener('change', () => {
                        cb.checked ? this.picked.add(v) : this.picked.delete(v);
                        this.refreshState();
                    });
                    list.appendChild(row);
                });
                pop.querySelector('[data-act="all"]').addEventListener('click', () => {
                    views.forEach(v => { if (v.state === 'ready') this.picked.add(v); });
                    list.querySelectorAll('input').forEach(cb => { cb.checked = this.picked.has(views[+cb.dataset.idx]); });
                    this.refreshState();
                });
                pop.querySelector('[data-act="none"]').addEventListener('click', () => {
                    this.picked.clear();
                    list.querySelectorAll('input').forEach(cb => { cb.checked = false; });
                    this.refreshState();
                });
            }
            this.el.appendChild(pop);
            const onDown = (e) => {
                if (pop.contains(e.target) || e.target === this.badgeEl || e.target === this.targetSel) return;
                this._closePicker();
            };
            const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); this._closePicker(); this.textEl.focus(); } };
            setTimeout(() => document.addEventListener('mousedown', onDown, true), 0);
            document.addEventListener('keydown', onKey, true);
            this._picker = { el: pop, cleanup: () => {
                document.removeEventListener('mousedown', onDown, true);
                document.removeEventListener('keydown', onKey, true);
            } };
        }

        _closePicker() {
            if (!this._picker) return;
            this._picker.cleanup();
            this._picker.el.remove();
            this._picker = null;
        }

        // ---------------- 发送 ----------------

        async send() {
            if (this.job) {
                Utils.notify.warning('上一次发送尚未结束，可点击「停止」');
                return;
            }
            const lines = splitLines(this.textEl.value);
            if (!lines.length) return;

            const cands = this._candidates();
            if (!cands.length) {
                Utils.notify.warning(this.mode === 'pick' ? '请先选择接收命令的会话' : '当前没有打开的终端');
                if (this.mode === 'pick') this._openPicker();
                return;
            }
            const skipped = [];
            const targets = [];
            for (const v of cands) {
                if (v.state !== 'ready') skipped.push({ view: v, reason: '未连接' });
                else if (isAltScreen(v)) skipped.push({ view: v, reason: '全屏程序运行中' });
                else targets.push(v);
            }
            if (!targets.length) {
                const reasons = Array.from(new Set(skipped.map(s => s.reason))).join('、');
                Utils.notify.warning(this.mode === 'current' ? `当前会话${reasons}，未发送` : `没有可发送的会话（${reasons}）`);
                return;
            }

            const text = lines.join('\n');
            const { issues, risk } = this._analyze(text);
            const pendingInput = targets.filter(v => v.ac && v.ac.currentInput && v.ac.currentInput());
            const ok = await this._confirm({ lines, targets, skipped, issues, risk, pendingInput });
            if (!ok) {
                this.textEl.focus();
                return;
            }

            // 发送：先清空输入框（确认取消时保留）
            this.hist = null;
            this._setText('');
            this._recordHistory(lines, targets);
            await this._run(targets, lines, skipped);
            this.textEl.focus();
        }

        _recordHistory(lines, targets) {
            const H = window.TerminalAutocomplete && window.TerminalAutocomplete.history;
            const active = this.page.active;
            const hostView = targets.includes(active) ? active : targets[0];
            const hostId = hostView && hostView.host ? hostView.host.id : null;
            const seen = new Set();
            for (const l of lines) {
                const cmd = historyLine(l);
                if (!cmd || seen.has(cmd)) continue;
                seen.add(cmd);
                if (H) H.add(cmd, hostId);
                this.page.onHistoryRecorded(cmd, hostId);
            }
        }

        async _run(targets, lines, skipped) {
            const interval = Math.max(0, Number(this.page.settings && this.page.settings.inputLineInterval) || 0);
            const job = { stopped: false, sent: 0, total: lines.length };
            this.job = job;
            this._renderProgress();
            const results = await Promise.all(targets.map(v => this._sendTo(v, lines, interval, job)));
            this.job = null;
            this._renderProgress();

            const broken = [];
            results.forEach((r, k) => { if (r !== 'done' && r !== 'stopped') broken.push({ view: targets[k], reason: r }); });
            const okCount = results.filter(r => r === 'done').length;
            const parts = [];
            if (job.stopped) parts.push(`已停止（已发送 ${job.sent}/${lines.length} 行）`);
            else if (targets.length > 1 || this._isBroadcast()) parts.push(`已发送到 ${okCount} 个会话`);
            if (broken.length) parts.push(`${broken.length} 个会话中途停止：${listText(broken)}`);
            if (skipped.length) parts.push(`跳过 ${skipped.length} 个：${listText(skipped)}`);
            if (!parts.length) return;
            const msg = parts.join('；');
            if (broken.length || job.stopped) Utils.notify.warning(msg);
            else if (skipped.length) Utils.notify.info(msg);
            else Utils.notify.success(msg);
        }

        /** 向一个会话逐行发送；返回 'done' | 'stopped' | 中途停止原因 */
        async _sendTo(view, lines, interval, job) {
            if (view.ac) view.ac.resetLine();
            for (let k = 0; k < lines.length; k++) {
                if (job.stopped) return 'stopped';
                if (view.disposed || view.state !== 'ready') return '连接断开';
                if (k > 0 && isAltScreen(view)) return '进入全屏程序';
                view.sendInput(`${lines[k]}\r`);
                if (k + 1 > job.sent) {
                    job.sent = k + 1;
                    this._renderProgress();
                }
                if (k < lines.length - 1 && interval > 0) await sleep(interval);
            }
            return 'done';
        }

        stop() {
            if (this.job) this.job.stopped = true;
        }

        _renderProgress() {
            const job = this.job;
            const show = !!(job && job.total > 1);
            this.progressEl.style.display = show ? '' : 'none';
            if (show) this.progressEl.querySelector('.terminal-ci-progress-text').textContent = `发送中 ${job.sent}/${job.total}`;
        }

        // ---------------- 确认 ----------------

        /** 按 16.5 的规则决定是否确认；返回是否继续发送 */
        async _confirm({ lines, targets, skipped, issues, risk, pendingInput }) {
            const broadcast = this._isBroadcast();
            const errors = issues.filter(x => x.level === 'error');
            const high = risk.level === 'high';
            const riskShown = high || risk.level === 'medium';
            const strong = broadcast && high && targets.length > 1;
            const need = high || (broadcast && riskShown) || errors.length > 0 || pendingInput.length > 0;
            if (!need) return true;

            const body = document.createElement('div');
            body.className = 'terminal-paste terminal-ci-confirm';
            const tip = document.createElement('p');
            tip.className = 'terminal-paste-tip';
            tip.textContent = targets.length === 1 && !broadcast
                ? `即将向 ${targets[0].label} 逐行发送 ${lines.length} 行，每一行都会被执行。`
                : `即将向 ${targets.length} 个会话逐行发送 ${lines.length} 行，每一行都会被执行。`;
            body.appendChild(tip);

            const box = (cls, title, rows) => {
                const el = document.createElement('div');
                el.className = `terminal-paste-risk ${cls}`;
                const head = document.createElement('div');
                head.className = 'terminal-paste-risk-head';
                head.innerHTML = `${Utils.icon('alert-triangle', 14)} <span></span>`;
                head.querySelector('span').textContent = title;
                el.appendChild(head);
                for (const r of rows) {
                    const item = document.createElement('div');
                    item.className = 'terminal-paste-risk-item';
                    item.textContent = r;
                    el.appendChild(item);
                }
                body.appendChild(el);
            };
            if (riskShown) {
                box(`level-${risk.level}`, high ? '检测到高危操作，请确认后再发送' : '检测到中危操作',
                    risk.findings.slice(0, 6).map(f => `第 ${f.line} 行：${f.message}  ${f.snippet}`));
            }
            if (errors.length) {
                box('level-medium', '检测到可能的语法错误，逐行发送时远端可能停在续行状态',
                    errors.slice(0, 6).map(x => `第 ${x.line} 行：${x.message}`));
            }
            if (pendingInput.length) {
                box('level-medium', '以下会话的命令行上已有未执行的内容，发送的命令会接在后面',
                    pendingInput.slice(0, 6).map(v => `${v.label}：${v.ac.currentInput().slice(0, 80)}`));
            }
            if (broadcast) {
                const label = document.createElement('div');
                label.className = 'terminal-ci-confirm-label';
                label.textContent = `目标会话（${targets.length} 个）`;
                body.appendChild(label);
                const list = document.createElement('ul');
                list.className = 'terminal-ci-confirm-targets';
                for (const v of targets.slice(0, 50)) {
                    const li = document.createElement('li');
                    const sys = v.host && (v.host.systemName || v.host.system_name);
                    li.textContent = sys ? `${v.label}  ·  ${sys}` : v.label;
                    list.appendChild(li);
                }
                if (targets.length > 50) {
                    const li = document.createElement('li');
                    li.textContent = `… 共 ${targets.length} 个`;
                    list.appendChild(li);
                }
                body.appendChild(list);
                if (skipped.length) {
                    const s = document.createElement('div');
                    s.className = 'terminal-ci-confirm-skip';
                    s.textContent = `将跳过 ${skipped.length} 个：${listText(skipped)}`;
                    body.appendChild(s);
                }
            }

            const pre = document.createElement('pre');
            pre.className = 'terminal-paste-preview';
            let preview = lines.slice(0, 40).join('\n');
            const cut = lines.length > 40 || preview.length > 4000;
            if (preview.length > 4000) preview = preview.slice(0, 4000);
            pre.textContent = cut ? `${preview}\n…` : preview;
            body.appendChild(pre);

            let strongInput = null;
            if (strong) {
                const wrap = document.createElement('div');
                wrap.className = 'form-group terminal-ci-confirm-strong';
                wrap.innerHTML = `<label class="form-label">高危命令将发送到 ${targets.length} 个会话，请输入会话数量 <b>${targets.length}</b> 以确认</label>
                    <input class="form-control" type="text" autocomplete="off" spellcheck="false">`;
                strongInput = wrap.querySelector('input');
                body.appendChild(wrap);
            }

            const KEEP_OPEN = window.TerminalPage.KEEP_OPEN;
            const confirmValue = () => {
                if (strongInput && strongInput.value.trim() !== String(targets.length)) {
                    Utils.notify.error(`请输入 ${targets.length} 以确认发送`);
                    strongInput.focus();
                    return KEEP_OPEN;
                }
                return true;
            };
            const danger = high || errors.length > 0;
            const { done } = window.TerminalPage.openDialog({
                title: broadcast ? '确认发送到多个会话' : '确认发送',
                body,
                width: '640px',
                buttons: [
                    { text: '取消', cls: 'btn-secondary', value: false, primary: danger && !strong },
                    { text: '发送', cls: danger ? 'btn-danger' : 'btn-primary', value: confirmValue, primary: !danger }
                ],
                onOpen: ({ primaryBtn }) => {
                    if (strongInput) {
                        strongInput.addEventListener('keydown', (e) => {
                            if (e.key === 'Enter') {
                                e.preventDefault();
                                body.closest('.modal').querySelector('.modal-footer .btn:last-child').click();
                            }
                        });
                        strongInput.focus();
                    } else if (primaryBtn) {
                        primaryBtn.focus();
                    }
                }
            });
            return (await done) === true;
        }
    }

    /** [{ view, reason }] -> "a（未连接）、b（未连接） 等 N 个" */
    function listText(items, max = 5) {
        const s = items.slice(0, max).map(x => `${x.view.label}（${x.reason}）`).join('、');
        return items.length > max ? `${s} 等 ${items.length} 个` : s;
    }

    function isAltScreen(view) {
        return !!(view.term && view.term.buffer.active.type === 'alternate');
    }

    const api = { TerminalCommandInput, checkCommand, splitLines, normalizeText, historyLine, TYPOS };
    if (typeof window !== 'undefined') window.TerminalCommandInput = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
