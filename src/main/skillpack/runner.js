// 技能包执行引擎：在一台主机上按顺序执行技能包脚本（需求文档 5.5.3）。
// 与普通脚本执行的区别：
// - 不使用 bash -x，避免跟踪输出污染采集结果；
// - 参数、WX_* 变量、前面脚本的 ##EXPORT 值通过 SSH 通道的 stdin 逐行传入并 export，
//   不拼进命令字符串，口令不会出现在远端 ps 中，也不写进远端文件；
// - 平台设置 LC_ALL=C 和标准 PATH；
// - 超时或停止时终止远端进程组，保留超时前的输出。

const { StringDecoder } = require('string_decoder');
const crypto = require('crypto');
const { parseScriptOutput, redactSecrets } = require('./output');

const MAX_STREAM_CHARS = 2 * 1024 * 1024; // 单个脚本 stdout/stderr 的保存上限
const STD_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const SAFE_CMD_RE = /^[A-Za-z0-9._+-]{1,64}$/;

/** 单引号转义，用于拼接平台自己生成的、内容可控的 shell 片段 */
function shq(s) {
    return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// 远端包装脚本：从 stdin 读取 KEY=VALUE 行（空行结束）并 export，然后执行采集脚本。
// $1 = 采集脚本路径，$2 = pid 文件路径
const WRAPPER = [
    'echo $$ > "$2"',
    'PATH="' + STD_PATH + ':$PATH"; LC_ALL=C; export PATH LC_ALL',
    'while IFS= read -r __wx_l; do [ -z "$__wx_l" ] && break; export "$__wx_l"; done',
    'unset __wx_l',
    'exec bash "$1" </dev/null'
].join('\n');

// sudo 场景：sudo -E 可能被 sudoers 禁止（env_reset），因此在 sudo 内部再从 stdin 读取变量。
const SUDO_WRAPPER = [
    'echo $$ > "$2"',
    'exec sudo -n sh -c \'PATH="' + STD_PATH + ':$PATH"; LC_ALL=C; export PATH LC_ALL; while IFS= read -r __wx_l; do [ -z "$__wx_l" ] && break; export "$__wx_l"; done; unset __wx_l; exec bash "$0" </dev/null\' "$1"'
].join('\n');

const PROBE = (commands) => [
    'echo "os=$(awk -F= \'/^PRETTY_NAME=/{gsub(/"/,"",$2); print $2; exit}\' /etc/os-release 2>/dev/null)"',
    'echo "kernel=$(uname -r 2>/dev/null)"',
    'echo "arch=$(uname -m 2>/dev/null)"',
    'echo "user=$(id -un 2>/dev/null)"',
    'echo "uid=$(id -u 2>/dev/null)"',
    'echo "bash=$(bash -c \'echo $BASH_VERSION\' 2>/dev/null)"',
    'if [ -f /.dockerenv ] || [ -f /run/.containerenv ] || grep -qE "docker|kubepods|containerd|lxc" /proc/1/cgroup 2>/dev/null; then echo container=1; else echo container=0; fi',
    'command -v timeout >/dev/null 2>&1 && echo has_timeout=1 || echo has_timeout=0',
    ...(commands.length ? [`for c in ${commands.map(shq).join(' ')}; do command -v "$c" >/dev/null 2>&1 || echo "missing=$c"; done`] : [])
].join('\n');

function parseProbe(text) {
    const env = { missing_commands: [] };
    for (const line of String(text || '').split('\n')) {
        const i = line.indexOf('=');
        if (i <= 0) continue;
        const k = line.slice(0, i).trim();
        const v = line.slice(i + 1).trim();
        if (k === 'missing') env.missing_commands.push(v);
        else env[k] = v;
    }
    env.is_root = env.uid === '0';
    env.container = env.container === '1';
    env.has_timeout = env.has_timeout === '1';
    return env;
}

class Accumulator {
    constructor(limit) {
        this.limit = limit;
        this.decoder = new StringDecoder('utf8');
        this.text = '';
        this.truncated = false;
        this.bytes = 0;
    }
    push(chunk) {
        this.bytes += chunk.length;
        if (this.truncated) return;
        this.text += this.decoder.write(chunk);
        if (this.text.length > this.limit) {
            this.text = this.text.slice(0, this.limit) + `\n[平台截断：输出超过 ${Math.round(this.limit / 1024 / 1024)} MB，后续内容未保存]`;
            this.truncated = true;
        }
    }
    end() {
        if (!this.truncated) this.text += this.decoder.end();
        return this.text;
    }
}

class SkillRunner {
    /**
     * @param {object} deps { sshService, NodeSSH }
     */
    constructor({ sshService, NodeSSH }) {
        this.sshService = sshService;
        this.NodeSSH = NodeSSH;
    }

    async _exec(conn, command, { timeout = 30000, stdin } = {}) {
        let timer;
        try {
            return await Promise.race([
                conn.execCommand(command, { stdin, noTrim: true }),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`命令超时（${Math.round(timeout / 1000)}s）`)), timeout); })
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    async _killRemote(conn, pidPath, useSudo) {
        const k = useSudo ? 'sudo -n kill' : 'kill';
        const cmd = [
            `PID=$(cat ${shq(pidPath)} 2>/dev/null)`,
            'if [ -n "$PID" ]; then',
            `  ${k} -TERM -- -"$PID" 2>/dev/null || { pkill -TERM -P "$PID" 2>/dev/null; ${k} -TERM "$PID" 2>/dev/null; }`,
            '  for i in 1 2; do kill -0 "$PID" 2>/dev/null || break; sleep 1; done',
            `  ${k} -KILL -- -"$PID" 2>/dev/null || { pkill -KILL -P "$PID" 2>/dev/null; ${k} -KILL "$PID" 2>/dev/null; }`,
            'fi'
        ].join('\n');
        try { await this._exec(conn, cmd, { timeout: 10000 }); } catch (e) { /* 连接可能已断开 */ }
    }

    /**
     * 在一台主机上执行技能包。
     * @param {object} o
     *   host: 主机记录（含凭据）
     *   manifest, files
     *   values: 参数值（含口令）
     *   runId
     *   signal: AbortSignal（停止）
     *   onEvent(evt): 进度事件 { type: 'connect'|'probe'|'script_start'|'script_output'|'script_end'|'done', ... }
     * @returns {Promise<{ env, scripts: [...], exports, error, stopped }>}
     */
    async runHost({ host, manifest, files, values = {}, runId, signal, onEvent = () => {} }) {
        const result = { env: null, scripts: [], exports: {}, error: '', stopped: false, started_at: new Date().toISOString() };
        const secretValues = (manifest.params || []).filter(p => p.type === 'secret').map(p => values[p.key]).filter(Boolean);
        const scrub = t => redactSecrets(t, secretValues);
        const conn = new this.NodeSSH();
        let connected = false;
        let currentKill = null;

        const onAbort = () => { result.stopped = true; if (currentKill) currentKill(); };
        if (signal) {
            if (signal.aborted) result.stopped = true;
            else signal.addEventListener('abort', onAbort, { once: true });
        }

        const remoteDir = `/tmp/.wxskill_${String(runId).replace(/[^A-Za-z0-9_-]/g, '')}_${crypto.randomBytes(4).toString('hex')}`;
        try {
            if (result.stopped) throw new Error('已停止');
            onEvent({ type: 'connect' });
            await conn.connect(this.sshService.buildConnectConfig(host, { readyTimeout: 15000 }));
            connected = true;
            if (conn.connection) conn.connection.on('error', () => { /* 连接中断由执行结果反映，避免未处理异常 */ });

            const commands = (manifest.applies_to.commands || []).filter(c => SAFE_CMD_RE.test(c));
            const probe = await this._exec(conn, PROBE(commands), { timeout: 20000 });
            result.env = parseProbe(probe.stdout);
            if (manifest.scripts.some(s => s.sudo)) {
                const s = await this._exec(conn, 'sudo -n true 2>/dev/null && echo ok || echo no', { timeout: 10000 });
                result.env.sudo_ok = /ok/.test(s.stdout);
            }
            onEvent({ type: 'probe', env: result.env });

            const mk = await this._exec(conn, `umask 077; mkdir -m 700 ${shq(remoteDir)} && echo ok`, { timeout: 10000 });
            if (!/ok/.test(mk.stdout)) throw new Error(`无法创建远端临时目录：${(mk.stderr || '').trim().slice(0, 200)}`);

            for (let idx = 0; idx < manifest.scripts.length; idx++) {
                const s = manifest.scripts[idx];
                const sr = { file: s.file, title: s.title, timeout_sec: s.timeout_sec, sudo: !!s.sudo, exit_code: null, timed_out: false, stopped: false, error: '', duration_ms: 0, stdout: '', stderr: '', stdout_truncated: false, stdout_bytes: 0 };
                result.scripts.push(sr);
                if (result.stopped) { sr.stopped = true; sr.error = '已停止'; continue; }
                if (s.sudo && result.env.sudo_ok === false) {
                    sr.error = 'sudo 需要密码或当前账号没有 sudo 权限（平台使用 sudo -n 执行）';
                    onEvent({ type: 'script_end', index: idx, script: sr });
                    continue;
                }
                onEvent({ type: 'script_start', index: idx, file: s.file, title: s.title });

                const scriptPath = `${remoteDir}/${idx + 1}.sh`;
                const pidPath = `${remoteDir}/${idx + 1}.pid`;
                const t0 = Date.now();
                try {
                    await this._exec(conn, `umask 077; cat > ${shq(scriptPath)}`, { timeout: 20000, stdin: files[s.file] });

                    const env = {
                        WX_SKILL_ID: manifest.id,
                        WX_SKILL_VERSION: manifest.version,
                        WX_RUN_ID: String(runId),
                        WX_HOST_NAME: String(host.hostname || host.name || host.ip || ''),
                        WX_SCRIPT_TIMEOUT: String(s.timeout_sec),
                        WX_MAX_OUTPUT_CHARS: String(manifest.ai.max_input_chars)
                    };
                    for (const p of manifest.params || []) env[p.key] = values[p.key] === undefined ? '' : String(values[p.key]);
                    for (const [k, v] of Object.entries(result.exports)) if (!(k in env)) env[k] = v;
                    const stdin = Object.entries(env)
                        .filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !/[\n\r\0]/.test(v))
                        .map(([k, v]) => `${k}=${v}`).join('\n') + '\n\n';

                    const wrapper = s.sudo ? SUDO_WRAPPER : WRAPPER;
                    // sh -c 的 $0 为 "wxskill"，$1、$2 为脚本路径和 pid 文件（SUDO_WRAPPER 中的 "$0" 指内层 sh -c 的脚本路径）
                    const command = `sh -c ${shq(wrapper)} wxskill ${shq(scriptPath)} ${shq(pidPath)}`;

                    const out = new Accumulator(MAX_STREAM_CHARS);
                    const err = new Accumulator(256 * 1024);
                    let lastEmit = 0;
                    const execPromise = conn.execCommand(command, {
                        stdin,
                        noTrim: true,
                        onStdout: chunk => {
                            out.push(chunk);
                            const now = Date.now();
                            if (now - lastEmit > 500) {
                                lastEmit = now;
                                onEvent({ type: 'script_output', index: idx, bytes: out.bytes, tail: scrub(out.text.slice(-400)) });
                            }
                        },
                        onStderr: chunk => err.push(chunk)
                    });

                    let killed = false;
                    const kill = async (reason) => {
                        if (killed) return;
                        killed = true;
                        if (reason === 'timeout') sr.timed_out = true; else sr.stopped = true;
                        await this._killRemote(conn, pidPath, !!s.sudo);
                    };
                    currentKill = () => kill('stop');
                    let timer;
                    const timeoutPromise = new Promise(resolve => {
                        timer = setTimeout(() => resolve('timeout'), s.timeout_sec * 1000);
                    });
                    const first = await Promise.race([execPromise.then(() => 'done', e => { throw e; }), timeoutPromise]);
                    clearTimeout(timer);
                    let execRes = null;
                    if (first === 'timeout') {
                        await kill('timeout');
                    }
                    // 等待通道关闭以拿到退出码；终止后仍未关闭则放弃（输出已经在累加器中）
                    execRes = await Promise.race([execPromise.catch(() => null), new Promise(r => setTimeout(() => r(null), first === 'timeout' || sr.stopped ? 6000 : 3600 * 1000))]);
                    currentKill = null;
                    sr.exit_code = execRes && typeof execRes.code === 'number' ? execRes.code : null;
                    sr.stdout = scrub(out.end());
                    sr.stderr = scrub(err.end());
                    sr.stdout_truncated = out.truncated;
                    sr.stdout_bytes = out.bytes;
                    if (sr.timed_out) sr.stdout += `\n[TIMEOUT] 脚本超过 ${s.timeout_sec} 秒被平台终止，以上为超时前的输出`;
                    if (sr.stopped && !sr.timed_out) sr.error = '已停止';
                } catch (e) {
                    sr.error = e.message || String(e);
                }
                sr.duration_ms = Date.now() - t0;
                const parsed = parseScriptOutput(sr.stdout);
                Object.assign(result.exports, parsed.exports);
                onEvent({ type: 'script_end', index: idx, script: { ...sr, stdout: undefined, stderr: undefined } });
            }
        } catch (e) {
            result.error = this.sshService.parseErrorMessage ? (this.sshService.parseErrorMessage(e) || e.message) : e.message;
            if (result.stopped && !connected) result.error = '已停止';
        } finally {
            if (signal) signal.removeEventListener('abort', onAbort);
            if (connected) {
                try { await this._exec(conn, `rm -rf ${shq(remoteDir)}`, { timeout: 10000 }); } catch (e) { /* 忽略 */ }
                try { conn.dispose(); } catch (e) { /* 忽略 */ }
            }
            result.finished_at = new Date().toISOString();
            onEvent({ type: 'done', error: result.error, stopped: result.stopped });
        }
        return result;
    }
}

module.exports = { SkillRunner, WRAPPER, SUDO_WRAPPER, PROBE, parseProbe, shq };
