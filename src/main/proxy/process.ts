// Runs the bundled, unmodified core as a child process. Only this file and controller.ts talk to it.
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { appendFile } from 'node:fs/promises';
import { t } from '../../shared/i18n/index.ts';
import type { Controller } from './controller.ts';
import { spawnTied } from './tied.ts';

export class CoreProcess extends EventEmitter {
  private child: ChildProcess | null = null;

  constructor(
    private binary: string,
    private home: string,
    private configFile: string,
    private logFile: string,
  ) {
    super();
  }

  get running(): boolean {
    return this.child !== null;
  }

  /**
   * Starts the core and resolves once its config is applied (the controller can answer before
   * that, so readiness is the proxy group existing); rejects if it never gets there.
   */
  async start(controller: Controller): Promise<void> {
    const child = spawnTied(this.binary, ['-d', this.home, '-f', this.configFile]);
    this.child = child;
    const log = (b: Buffer) => void appendFile(this.logFile, b).catch(() => undefined);
    child.stdout!.on('data', log);
    child.stderr!.on('data', log);
    child.on('error', (err) => void appendFile(this.logFile, `spawn error: ${err.message}\n`).catch(() => undefined));
    child.on('exit', () => {
      if (this.child !== child) return;
      this.child = null;
      this.emit('exit');
    });
    for (let i = 0; i < 100 && this.child === child; i++) {
      if (await controller.selected().then(() => this.child === child, () => false)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    this.stop();
    throw new Error(t('core.notStarted'));
  }

  /** The core's own verdict on a config file, without running it; rejects with its reason. */
  check(configFile: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawnTied(this.binary, ['-d', this.home, '-t', '-f', configFile]);
      let output = '';
      const collect = (b: Buffer) => void (output += b);
      child.stdout!.on('data', collect);
      child.stderr!.on('data', collect);
      const kill = setTimeout(() => child.kill('SIGKILL'), 10_000);
      child.on('error', reject);
      child.on('close', (code, signal) => {
        clearTimeout(kill);
        if (code === 0) return resolve();
        const reason = signal ? 'timeout' : /level=error msg="(.*)"/.exec(output)?.[1] ?? output.trim().split('\n').pop()!;
        reject(new Error(t('core.configRejected', { error: reason })));
      });
    });
  }

  /** SIGTERM, then SIGKILL if it lingers. Resolves when the process is gone. */
  stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
      child.once('exit', () => (clearTimeout(kill), resolve()));
      child.kill('SIGTERM');
    });
  }
}
