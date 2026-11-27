const { spawn } = require('child_process');

const makeCommand = ({ platform, parentPid }) => {
    if (platform === 'darwin') {
        return {
            command: 'caffeinate',
            args: ['-i', '-s', '-w', String(parentPid)]
        };
    }

    if (platform === 'linux') {
        return {
            command: 'systemd-inhibit',
            args: [
                '--what=sleep:idle',
                '--mode=block',
                '--who=BigBlueButton recorder',
                '--why=Recording is in progress',
                '--',
                'sh',
                '-c',
                'while kill -0 "$RECORDER_PARENT_PID" 2>/dev/null; do sleep 15; done'
            ],
            env: {
                ...process.env,
                RECORDER_PARENT_PID: String(parentPid)
            },
            detached: true
        };
    }

    if (platform === 'win32') {
        const script = [
            '$source = @"',
            'using System.Runtime.InteropServices;',
            'public static class RecorderPowerRequest {',
            '  [DllImport("kernel32.dll")]',
            '  public static extern uint SetThreadExecutionState(uint flags);',
            '}',
            '"@',
            'Add-Type -TypeDefinition $source',
            `$parentPid = ${Number(parentPid)}`,
            'while ($true) {',
            '  try { [void][System.Diagnostics.Process]::GetProcessById($parentPid) } catch { break }',
            '  [void][RecorderPowerRequest]::SetThreadExecutionState(0x80000001)',
            '  Start-Sleep -Seconds 30',
            '}'
        ].join('\n');

        return {
            command: 'powershell.exe',
            args: ['-NoProfile', '-NonInteractive', '-Command', script],
            windowsHide: true
        };
    }

    throw new Error(`Sleep prevention is not supported on ${platform}`);
};

class SleepPrevention {
    constructor({ platform = process.platform, parentPid = process.pid } = {}) {
        this.platform = platform;
        this.parentPid = parentPid;
        this.child = null;
        this.stopping = false;
    }

    async start() {
        if (this.child) return true;

        const { command, args, env, detached, windowsHide } = makeCommand({
            platform: this.platform,
            parentPid: this.parentPid
        });

        this.stopping = false;
        const child = spawn(command, args, {
            stdio: 'ignore',
            env,
            detached,
            windowsHide
        });
        this.child = child;

        await new Promise((resolve, reject) => {
            const onError = (error) => {
                child.removeListener('spawn', onSpawn);
                this.child = null;
                reject(error);
            };
            const onSpawn = () => {
                child.removeListener('error', onError);
                resolve();
            };

            child.once('error', onError);
            child.once('spawn', onSpawn);
        });

        child.once('error', (error) => {
            if (!this.stopping) {
                console.warn(`Sleep prevention stopped unexpectedly: ${error.message}`);
            }
            if (this.child === child) this.child = null;
        });
        child.once('exit', (code) => {
            if (!this.stopping && code !== 0) {
                console.warn(`Sleep prevention exited with code ${code}`);
            }
            if (this.child === child) this.child = null;
        });

        await new Promise((resolve) => setTimeout(resolve, 200));
        if (child.exitCode !== null || child.signalCode !== null) {
            const result = child.signalCode || `code ${child.exitCode}`;
            throw new Error(`The ${command} sleep-prevention process exited with ${result}`);
        }

        return true;
    }

    async stop() {
        const child = this.child;
        if (!child) return;

        this.stopping = true;
        this.child = null;

        await new Promise((resolve) => {
            const timeout = setTimeout(() => {
                try {
                    if (this.platform === 'linux' && child.pid) {
                        process.kill(-child.pid, 'SIGKILL');
                    } else {
                        child.kill('SIGKILL');
                    }
                } catch {
                    // The process may already have exited.
                }
                resolve();
            }, 2000);

            child.once('exit', () => {
                clearTimeout(timeout);
                resolve();
            });

            try {
                if (this.platform === 'linux' && child.pid) {
                    process.kill(-child.pid, 'SIGTERM');
                } else {
                    child.kill('SIGTERM');
                }
            } catch {
                clearTimeout(timeout);
                resolve();
            }
        });
    }
}

module.exports = SleepPrevention;
