import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

export class TimedOut extends Error {
  readonly phase: string;
  readonly seconds: number;
  readonly stderr: string;

  constructor(phase: string, seconds: number, stderr = "") {
    super(`Превышен лимит времени этапа ${phase} — ${seconds} с`);
    this.phase = phase;
    this.seconds = seconds;
    this.stderr = stderr;
  }

  result() {
    return {
      id: this.phase, ok: false, code: "TIMEOUT", phase: this.phase,
      timeoutSeconds: this.seconds, message: this.message,
    };
  }
}

// Родитель владеет каталогом, даже если дочерний процесс остановлен через SIGKILL.
export function temporaryDirectory() {
  const path = mkdtempSync(resolve(tmpdir(), "spec-validation-"));
  const close = () => {
    process.off("exit", close);
    rmSync(path, { force: true, recursive: true, maxRetries: 3 });
  };
  process.once("exit", close);
  return { path, close };
}

interface Options {
  phase: string;
  timeout?: number;
  env?: NodeJS.ProcessEnv;
  input?: string;
  stdout?: number;
  /** Возвращает true для служебной строки, которую не нужно хранить. */
  stderrLine?: (line: string) => boolean;
  request?: object;
}

interface Output {
  code: number;
  stdout: string;
  stderr: string;
  signal?: NodeJS.Signals;
  reply?: unknown;
}

const groups = process.platform !== "win32";

function terminate(child: ChildProcess): void {
  if (!child.pid) return;
  if (groups) {
    // В той же группе находится и запущенная проверкой Java.
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // Группа могла завершиться между срабатыванием таймера и отправкой сигнала.
    }
  }
  child.kill("SIGKILL");
}

/** stdout идёт в строку или сразу в файловый дескриптор. IPC отделён от вывода компилятора. */
export async function runNode(args: readonly string[], options: Options): Promise<Output> {
  const start = performance.now();
  const { phase, input, request, stderrLine } = options;
  const child = spawn(process.execPath, args, {
    detached: groups, windowsHide: true, env: { ...process.env, ...options.env },
    stdio: [input === undefined ? "ignore" : "pipe", options.stdout ?? (request ? "ignore" : "pipe"),
      "pipe", request ? "ipc" : "ignore"],
    serialization: "advanced",
  });
  const stop = () => terminate(child);
  process.prependOnceListener("exit", stop);
  let stdout = "", stderr = "", reply: unknown, pending = "";
  let longLine = false;
  let failure: Error | undefined;
  let seconds = options.timeout;
  let end = seconds ? start + seconds * 1000 : Infinity;
  let timer: NodeJS.Timeout | undefined;

  function schedule(): void {
    const remaining = end - performance.now();
    if (remaining <= 0) stop();
    // Лимит по числу точек входа TypeSpec может превысить диапазон setTimeout.
    else timer = setTimeout(schedule, Math.min(2_147_483_647, Math.ceil(remaining)));
  }

  function readStderr(chunk: string) {
    if (!stderrLine) { stderr += chunk; return; }
    let start = 0;
    for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
      const line = pending + chunk.slice(start, end);
      if (longLine || !stderrLine(line.replace(/\r$/, ""))) stderr += line + "\n";
      pending = "";
      longLine = false;
      start = end + 1;
    }
    pending += chunk.slice(start);
    if (pending.length > 4096) {
      stderr += pending;
      pending = "";
      longLine = true;
    }
  }

  try {
    const closed = new Promise<{code: number; signal: NodeJS.Signals | null}>((resolve) => {
      child.on("error", error => { failure = error; });
      child.once("close", (code, signal) => resolve({code:code ?? 1, signal}));
    });
    child.stdout?.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr?.setEncoding("utf8").on("data", readStderr);
    if (seconds) schedule();
    if (child.stdin) {
      child.stdin.on("error", error => { failure ??= error; });
      child.stdin.end(input);
    }
    if (request) {
      child.on("message", message => {
        // До обхода файлов стандартный лимит TypeSpec неизвестен. Явный 0 сохраняем.
        if (typeof message === "number") {
          if (seconds === undefined && Number.isFinite(message) && message > 0) {
            seconds = message;
            end = performance.now() + seconds * 1000;
            schedule();
          }
        } else reply = message;
      });
      try {
        child.send(request, error => { if (error) failure ??= error; });
      } catch (error) {
        stop();
        await closed;
        throw error;
      }
    }
    const {code, signal} = await closed;
    // Без конца строки служебная запись могла оборваться посередине JSON.
    stderr += pending;
    if (seconds && performance.now() >= end) throw new TimedOut(phase, seconds, stderr);
    if (failure) throw failure;
    return { code, stdout, stderr, reply, ...(signal && {signal}) };
  } finally {
    clearTimeout(timer);
    process.off("exit", stop);
  }
}
