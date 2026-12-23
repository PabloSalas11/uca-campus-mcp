import { spawn } from "node:child_process";

/**
 * Modelo de lenguaje para las tareas cortas del aviso (clasificar correos y avisos, resumir tu fila
 * de notas). Por orden:
 *
 *  1. Ollama en el propio equipo (por defecto qwen3:4b), si responde.
 *  2. Claude Code (`claude -p`, modelo haiku), de reserva.
 *
 * UCA_AI elige: "auto" (por defecto, el orden de arriba), "ollama" (sólo local), "claude"
 * (sólo Claude) u "off" (ninguno; quien llama usa su plan B sin IA).
 * UCA_OLLAMA_URL (por defecto http://127.0.0.1:11434) y UCA_OLLAMA_MODEL (por defecto qwen3:4b).
 */

export type LlmBackend = "qwen" | "claude";

export interface LlmAnswer {
  text: string;
  by: LlmBackend;
}

export function aiMode(): "auto" | "ollama" | "claude" | "off" {
  // UCA_MAIL_AI=off se sigue respetando por compatibilidad.
  if (process.env.UCA_MAIL_AI?.trim().toLowerCase() === "off") return "off";
  const v = process.env.UCA_AI?.trim().toLowerCase();
  return v === "ollama" || v === "claude" || v === "off" ? v : "auto";
}

async function askOllama(prompt: string, json: boolean, timeoutMs: number): Promise<string> {
  const base = (process.env.UCA_OLLAMA_URL?.trim() || "http://127.0.0.1:11434").replace(/\/$/, "");
  const model = process.env.UCA_OLLAMA_MODEL?.trim() || "qwen3:4b";
  const res = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      model,
      stream: false,
      think: false,
      keep_alive: "30m",
      ...(json ? { format: "json" } : {}),
      options: { temperature: 0.2, num_ctx: 8192 },
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!res.ok) throw new Error(`ollama: HTTP ${res.status}`);
  const data = (await res.json()) as { message?: { content?: string } };
  // Por si el modelo devuelve su razonamiento entre <think> aunque se le pida que no.
  const text = (data.message?.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  if (!text) throw new Error("ollama: respuesta vacía");
  return text;
}

function askClaude(prompt: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "claude",
      ["-p", "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--model", "haiku"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("claude: tiempo agotado"));
    }, timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      code === 0 ? resolve(out.trim()) : reject(new Error(`claude salió con código ${code}: ${err.slice(0, 200)}`));
    });
    child.stdin.end(prompt);
  });
}

/**
 * Pregunta al modelo. Con `validate`, una respuesta que no la pase cuenta como fallo y se prueba
 * el siguiente (p. ej. un JSON mal formado de Qwen pasa a Claude). Lanza si ninguno sirve.
 */
export async function askLlm<T = string>(
  prompt: string,
  opts: { json?: boolean; timeoutMs?: number; validate?: (text: string) => T } = {},
): Promise<{ value: T; by: LlmBackend }> {
  const mode = aiMode();
  if (mode === "off") throw new Error("IA desactivada (UCA_AI=off)");
  const order: LlmBackend[] = mode === "ollama" ? ["qwen"] : mode === "claude" ? ["claude"] : ["qwen", "claude"];
  const validate = opts.validate ?? ((t: string) => t as unknown as T);
  let lastError: unknown;
  for (const backend of order) {
    try {
      const text =
        backend === "qwen"
          ? await askOllama(prompt, Boolean(opts.json), opts.timeoutMs ?? 60_000)
          : await askClaude(prompt, opts.timeoutMs ?? 120_000);
      return { value: validate(text), by: backend };
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Saca el primer objeto JSON de un texto. */
export function parseJsonObject<T>(text: string): T {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("sin JSON");
  return JSON.parse(text.slice(start, end + 1)) as T;
}
