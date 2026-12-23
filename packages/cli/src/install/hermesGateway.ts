import { execFile, spawn } from 'node:child_process';

/** The background process that answers a person's chats in Hermes Agent. */
export interface HermesGateway {
  running(): Promise<boolean>;
  /** Hermes names any live chats and asks before it interrupts them. */
  restart(): Promise<boolean>;
}
export const HERMES_RESTART_COMMAND = 'hermes gateway restart --detach';

export const hermesGateway: HermesGateway = {
  running: () =>
    new Promise((resolve) =>
      execFile('hermes', ['gateway', 'status'], { timeout: 20_000 }, (error, stdout) =>
        resolve(!error && /Gateway is running/u.test(stdout))
      )
    ),
  restart: () =>
    new Promise((resolve) => {
      const child = spawn('hermes', ['gateway', 'restart', '--detach'], { stdio: 'inherit' });
      child.once('error', () => resolve(false));
      child.once('close', (code) => resolve(code === 0));
    }),
};
