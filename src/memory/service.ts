import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export interface AMemorixServiceOptions {
  rootDir: string;
  grpcPort?: number;
  httpPort?: number;
  fetchImpl?: typeof fetch;
}

export interface AMemorixServiceStatus {
  installed: boolean;
  running: boolean;
  serverListening: boolean;
  gatewayHealthy: boolean;
  serverPid: number | null;
  gatewayPid: number | null;
  grpcPort: number;
  httpPort: number;
  stateDir: string;
}

interface PidRecord {
  processId: number;
  executable: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function readPidRecord(pidPath: string): PidRecord | null {
  try {
    const raw = JSON.parse(fs.readFileSync(pidPath, 'utf8')) as Partial<PidRecord>;
    const processId = Number(raw?.processId);
    const executable = typeof raw?.executable === 'string' ? raw.executable : '';
    if (!Number.isInteger(processId) || processId <= 0 || !executable) return null;
    return { processId, executable };
  } catch {
    return null;
  }
}

function writePidRecord(pidPath: string, record: PidRecord): void {
  fs.writeFileSync(pidPath, JSON.stringify(record), 'utf8');
}

function killPidTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {}
}

function probeTcpPort(port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

export class AMemorixServiceManager {
  readonly stateDir: string;
  readonly configPath: string;
  readonly logsDir: string;
  readonly pythonExe: string;
  readonly gatewayExe: string;
  readonly serverPidPath: string;
  readonly gatewayPidPath: string;
  readonly grpcPort: number;
  readonly httpPort: number;
  private readonly fetchImpl: typeof fetch;
  private pendingOp: Promise<AMemorixServiceStatus> | null = null;

  constructor(options: AMemorixServiceOptions) {
    this.stateDir = path.join(options.rootDir, 'state', 'a-memorix');
    this.configPath = path.join(this.stateDir, 'config.toml');
    this.logsDir = path.join(this.stateDir, 'logs');
    this.pythonExe = path.join(
      this.stateDir,
      'venv',
      process.platform === 'win32' ? 'Scripts' : 'bin',
      process.platform === 'win32' ? 'python.exe' : 'python',
    );
    this.gatewayExe = path.join(
      this.stateDir,
      'bin',
      process.platform === 'win32' ? 'a-memorix-gateway.exe' : 'a-memorix-gateway',
    );
    this.serverPidPath = path.join(this.stateDir, 'server.pid.json');
    this.gatewayPidPath = path.join(this.stateDir, 'gateway.pid.json');
    this.grpcPort = options.grpcPort ?? 50051;
    this.httpPort = options.httpPort ?? 8080;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  isInstalled(): boolean {
    return fs.existsSync(this.configPath) && fs.existsSync(this.pythonExe) && fs.existsSync(this.gatewayExe);
  }

  private getOwnedPid(pidPath: string, expectedExe: string): number | null {
    const rec = readPidRecord(pidPath);
    if (!rec) return null;
    const sameExe =
      process.platform === 'win32'
        ? rec.executable.toLowerCase() === expectedExe.toLowerCase()
        : rec.executable === expectedExe;
    if (!sameExe) return null;
    return isPidAlive(rec.processId) ? rec.processId : null;
  }

  private async probeGatewayHealth(timeoutMs = 2000): Promise<boolean> {
    try {
      const res = await this.fetchImpl(`http://127.0.0.1:${this.httpPort}/healthz`, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
      });
      return res.status === 200;
    } catch {
      return false;
    }
  }

  async getStatus(): Promise<AMemorixServiceStatus> {
    const installed = this.isInstalled();
    const [serverListening, gatewayHealthy] = await Promise.all([
      probeTcpPort(this.grpcPort),
      this.probeGatewayHealth(),
    ]);
    return {
      installed,
      running: serverListening && gatewayHealthy,
      serverListening,
      gatewayHealthy,
      serverPid: this.getOwnedPid(this.serverPidPath, this.pythonExe),
      gatewayPid: this.getOwnedPid(this.gatewayPidPath, this.gatewayExe),
      grpcPort: this.grpcPort,
      httpPort: this.httpPort,
      stateDir: this.stateDir,
    };
  }

  private runSerialized(fn: () => Promise<AMemorixServiceStatus>): Promise<AMemorixServiceStatus> {
    if (this.pendingOp) return this.pendingOp;
    const op = fn().finally(() => {
      if (this.pendingOp === op) this.pendingOp = null;
    });
    this.pendingOp = op;
    return op;
  }

  private async spawnManaged(params: {
    name: 'server' | 'gateway';
    exe: string;
    args: string[];
    port: number;
    pidPath: string;
    readyCheck?: () => Promise<boolean>;
    waitMs?: number;
  }): Promise<void> {
    if (this.getOwnedPid(params.pidPath, params.exe) !== null) return;
    if (await probeTcpPort(params.port)) {
      throw new Error(`端口 ${params.port} 已被外部进程占用，未强行接管`);
    }
    fs.mkdirSync(this.logsDir, { recursive: true });
    const outFd = fs.openSync(path.join(this.logsDir, `${params.name}.log`), 'a');
    const errFd = fs.openSync(path.join(this.logsDir, `${params.name}.error.log`), 'a');
    let childPid = 0;
    try {
      const child = spawn(params.exe, params.args, {
        cwd: this.stateDir,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', outFd, errFd],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      });
      child.unref();
      childPid = child.pid ?? 0;
    } finally {
      try { fs.closeSync(outFd); } catch {}
      try { fs.closeSync(errFd); } catch {}
    }
    if (!childPid) throw new Error(`无法启动本地 A_Memorix ${params.name}`);
    writePidRecord(params.pidPath, { processId: childPid, executable: params.exe });

    const deadline = Date.now() + (params.waitMs ?? 20_000);
    while (Date.now() < deadline) {
      await sleep(350);
      const ready = params.readyCheck ? await params.readyCheck() : await probeTcpPort(params.port);
      if (ready) return;
      if (!isPidAlive(childPid)) break;
    }
    throw new Error(`本地 A_Memorix ${params.name} 未能就绪（端口 ${params.port}），请查看 state/a-memorix/logs/`);
  }

  private stopManaged(pidPath: string, expectedExe: string): void {
    const pid = this.getOwnedPid(pidPath, expectedExe);
    if (pid !== null) killPidTree(pid);
    try { fs.rmSync(pidPath, { force: true }); } catch {}
  }

  start(): Promise<AMemorixServiceStatus> {
    return this.runSerialized(async () => {
      if (!this.isInstalled()) {
        throw new Error('本地 A_Memorix 套件尚未安装到 state/a-memorix');
      }
      await this.spawnManaged({
        name: 'server',
        exe: this.pythonExe,
        args: ['-B', '-c', 'import sys; from a_memorix.cli import main; sys.exit(main())', '--config', this.configPath, 'serve'],
        port: this.grpcPort,
        pidPath: this.serverPidPath,
        waitMs: 25_000,
      });
      await this.spawnManaged({
        name: 'gateway',
        exe: this.gatewayExe,
        args: ['-listen', `127.0.0.1:${this.httpPort}`, '-grpc-target', `127.0.0.1:${this.grpcPort}`],
        port: this.httpPort,
        pidPath: this.gatewayPidPath,
        readyCheck: () => this.probeGatewayHealth(1000),
        waitMs: 15_000,
      });
      return this.getStatus();
    });
  }

  stop(): Promise<AMemorixServiceStatus> {
    return this.runSerialized(async () => {
      this.stopManaged(this.gatewayPidPath, this.gatewayExe);
      this.stopManaged(this.serverPidPath, this.pythonExe);
      for (let i = 0; i < 12; i++) {
        const [s, g] = await Promise.all([probeTcpPort(this.grpcPort, 300), probeTcpPort(this.httpPort, 300)]);
        if (!s && !g) break;
        await sleep(250);
      }
      return this.getStatus();
    });
  }

  async restart(): Promise<AMemorixServiceStatus> {
    await this.stop();
    return this.start();
  }

  async ensureRunning(): Promise<AMemorixServiceStatus> {
    const st = await this.getStatus();
    if (st.running) return st;
    return this.start();
  }
}
