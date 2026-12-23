import { execFile, spawn } from 'node:child_process';
export const HERMES_RESTART_COMMAND = 'hermes gateway restart --detach';
export const hermesGateway = {
    running: () => new Promise((resolve) => execFile('hermes', ['gateway', 'status'], { timeout: 20_000 }, (error, stdout) => resolve(!error && /Gateway is running/u.test(stdout)))),
    restart: () => new Promise((resolve) => {
        const child = spawn('hermes', ['gateway', 'restart', '--detach'], { stdio: 'inherit' });
        child.once('error', () => resolve(false));
        child.once('close', (code) => resolve(code === 0));
    }),
};
//# sourceMappingURL=hermesGateway.js.map