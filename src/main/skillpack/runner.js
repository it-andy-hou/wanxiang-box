// 技能执行引擎（单脚本）：干净执行采集脚本（无 bash -x、强制 LC_ALL=C 与标准 PATH、超时终止进程组并保留已有输出）。

const { StringDecoder } = require('string_decoder');
const crypto = require('crypto');

const MAX_STREAM_CHARS = 2 * 1024 * 1024;
const STD_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

function shq(s) {
    return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// $1 = 采集脚本路径，$2 = pid 文件路径
const WRAPPER = [
    'echo $$ > "$2"',
    'PATH="' + STD_PATH + ':$PATH"; LC_ALL=C; export PATH LC_ALL',
    'exec bash "$1" </dev/null'
].join('\n');

const SUDO_WRAPPER = [
    'echo $$ > "$2"',
    'exec sudo -n sh -c \'PATH="' + STD_PATH + ':$PATH"; LC_ALL=C; export PATH LC_ALL; exec bash "$0" </dev/null\' "$1"'
].join('\n');

const PROBE = [
    'echo "os=$(awk -F= \'/^PRETTY_NAME=/{gsub(/"/,"",$2); print $2; exit}\' /etc/os-release 2>/dev/null)"',
    'echo "kernel=$(uname -r 2>/dev/null)"',
    'echo "arch=$(uname -m 2>/dev/null)"',
    'echo "user=$(id -un 2>/dev/null)"',
    'echo "uid=$(id -u 2>/dev/null)"',
    'echo "bash=$(bash -c \'echo $BASH_VERSION\' 2>/dev/null)"',
    'if [ -f /.dockerenv ] || [ -f /run/.containerenv ] || grep -qE "docker|kubepods|containerd|lxc" /proc/1/cgroup 2>/dev/null; then echo container=1; else echo container=0; fi',
    'command -v timeout >/dev/null 2>&1 && echo has_timeout=1 || echo has_timeout=0'
].join('\n');

function parseProbe(text) {
    const env = {};
    for (const line of String(text || '').split('\n')) {
        const i = line.indexOf('=');
        if (i <= 0) continue;
        env[line.slice(0, i).trim()] = line.slice(i + 1).trim();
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
     * 在一台主机上执行单个技能脚本。
     * @returns {Promise<{ env, script: {...}, error, stopped, started_at, finished_at }>}
     */
    async runHost({ host, skill, runId, signal, onEvent = () => {} }) {
        const timeoutSec = Math.max(5, Math.min(600, Number(skill.timeout_sec) || 120));
        const useSudo = !!skill.sudo;
        const sr = {
            timeout_sec: timeoutSec,
            sudo: useSudo,
            exit_code: null,
            timed_out: false,
            stopped: false,
            error: '',
            duration_ms: 0,
            stdout: '',
            stderr: '',
            stdout_truncated: false,
            stdout_bytes: 0
        };
        const result = { env: null, script: sr, error: '', stopped: false, started_at: new Date().toISOString() };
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
            if (conn.connection) conn.connection.on('error', () => { /* 连接中断由结果反映 */ });

            const probe = await this._exec(conn, PROBE, { timeout: 20000 });
            result.env = parseProbe(probe.stdout);
            if (useSudo) {
                const s = await this._exec(conn, 'sudo -n true 2>/dev/null && echo ok || echo no', { timeout: 10000 });
                result.env.sudo_ok = /ok/.test(s.stdout);
            }
            onEvent({ type: 'probe', env: result.env });

            if (useSudo && result.env.sudo_ok === false) {
                sr.error = 'sudo 需要密码或当前账号没有免密 sudo 权限';
                return result;
            }

            const mk = await this._exec(conn, `umask 077; mkdir -m 700 ${shq(remoteDir)} && echo ok`, { timeout: 10000 });
            if (!/ok/.test(mk.stdout)) throw new Error(`无法创建远端临时目录：${(mk.stderr || '').trim().slice(0, 200)}`);

            const scriptPath = `${remoteDir}/run.sh`;
            const pidPath = `${remoteDir}/run.pid`;
            onEvent({ type: 'script_start' });
            const t0 = Date.now();
            try {
                await this._exec(conn, `umask 077; cat > ${shq(scriptPath)}`, { timeout: 20000, stdin: skill.script });

                const wrapper = useSudo ? SUDO_WRAPPER : WRAPPER;
                const command = `sh -c ${shq(wrapper)} wxskill ${shq(scriptPath)} ${shq(pidPath)}`;

                const out = new Accumulator(MAX_STREAM_CHARS);
                const err = new Accumulator(256 * 1024);
                let lastEmit = 0;
                const execPromise = conn.execCommand(command, {
                    noTrim: true,
                    onStdout: chunk => {
                        out.push(chunk);
                        const now = Date.now();
                        if (now - lastEmit > 500) {
                            lastEmit = now;
                            onEvent({ type: 'script_output', bytes: out.bytes, tail: out.text.slice(-400) });
                        }
                    },
                    onStderr: chunk => err.push(chunk)
                });

                let killed = false;
                const kill = async (reason) => {
                    if (killed) return;
                    killed = true;
                    if (reason === 'timeout') sr.timed_out = true; else sr.stopped = true;
                    await this._killRemote(conn, pidPath, useSudo);
                };
                currentKill = () => kill('stop');

                let timer;
                const timeoutPromise = new Promise(resolve => {
                    timer = setTimeout(() => resolve('timeout'), timeoutSec * 1000);
                });
                const first = await Promise.race([execPromise.then(() => 'done', e => { throw e; }), timeoutPromise]);
                clearTimeout(timer);
                if (first === 'timeout') await kill('timeout');

                let closeTimer;
                const execRes = await Promise.race([
                    execPromise.catch(() => null),
                    new Promise(r => { closeTimer = setTimeout(() => r(null), first === 'timeout' || sr.stopped ? 6000 : 3600 * 1000); })
                ]).finally(() => clearTimeout(closeTimer));
                currentKill = null;

                sr.exit_code = execRes && typeof execRes.code === 'number' ? execRes.code : null;
                sr.stdout = out.end();
                sr.stderr = err.end();
                sr.stdout_truncated = out.truncated;
                sr.stdout_bytes = out.bytes;
                if (sr.timed_out) sr.stdout += `\n[TIMEOUT] 脚本超过 ${timeoutSec} 秒被平台终止，以上为超时前的输出`;
                if (sr.stopped && !sr.timed_out) sr.error = '已停止';
            } catch (e) {
                sr.error = e.message || String(e);
            }
            sr.duration_ms = Date.now() - t0;
            onEvent({ type: 'script_end', script: { ...sr, stdout: undefined, stderr: undefined } });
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
