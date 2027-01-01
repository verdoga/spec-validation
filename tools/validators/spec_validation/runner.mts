/** Проверки без собственного CLI выполняем в отдельном процессе с внешним таймером. */
import type { Result } from "./cli.mjs";
import type { PlannedCheck } from "./plan.mjs";
import { runNode, temporaryDirectory, TimedOut } from "./process.mjs";
import { progressText, ValidationInterrupted } from "@spec-validation/contracts/src/validation-progress.mjs";

type LocalCheck = Exclude<PlannedCheck, ["contracts", unknown]>;
interface Request {
  root: string;
  check: LocalCheck;
  timeout?: number;
}

export function failure(id: string, error: unknown): Result {
  if (error instanceof TimedOut) return error.result();
  const message = error instanceof Error ? error.message || error.name : String(error);
  if (error instanceof ValidationInterrupted) {
    const {progress} = error;
    return {id, ok:false, code:"FAILURE", activePhase:progress.phase, progress, message:message + "\n" + progressText(progress)};
  }
  return { id, ok: false, message };
}

async function perform({ root, check, timeout }: Request): Promise<Result[]> {
  const [id, options] = check;
  if (id === "typespec") {
    const typespec = await import("./checks/typespec.mjs");
    return typespec.check(root, options, timeout, (seconds: number) => process.send?.(seconds));
  }
  const message = id === "structurizr"
    ? await (await import("./checks/structurizr.mjs")).check(root, options, timeout)
    : await (await import("./checks/links.mjs")).check(root, options, timeout);
  return [{ id, ok: true, message }];
}

if (import.meta.main && process.send) {
  // Запрос формируется только родителем из уже проверенного плана.
  process.once("message", async message => {
    const request = message as Request;
    const results = await perform(request).catch(error => [failure(request.check[0], error)]);
    process.send?.(results);
  });
}

function isResult(value: unknown): value is Result {
  return !!value && typeof value === "object" && "id" in value && typeof value.id === "string" &&
    "ok" in value && typeof value.ok === "boolean" && "message" in value && typeof value.message === "string";
}

export async function runIsolated(root: string, check: LocalCheck, timeout?: number): Promise<Result[]> {
  const temp = temporaryDirectory();
  try {
    const { code, stderr, reply } = await runNode([import.meta.filename], {
      phase: check[0], timeout, request: { root, check, timeout } satisfies Request,
      env: { TMPDIR: temp.path, TMP: temp.path, TEMP: temp.path },
    });
    if (code || !Array.isArray(reply) || !reply.length || !reply.every(isResult)) {
      throw new Error(stderr.trim() || `Не получен результат ${check[0]}. Node.js завершился с кодом ${code}`);
    }
    return reply;
  } finally {
    temp.close();
  }
}
