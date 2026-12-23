import type { Command } from "commander";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { withSession } from "../core/auth.js";
import { setCacheRefresh } from "../core/cache.js";
import { currentContext } from "../core/context.js";
import { SessionExpiredError } from "../core/errors.js";
import { formatSemesterLabel } from "../core/semester.js";
import { checkChanges, type Changes, type Snapshot } from "../domain/watch.js";
import { listAllMail, readMail } from "../domain/mail.js";
import { triageMail } from "../domain/mailTriage.js";
import { myGradesInPdf } from "../domain/myGradesPdf.js";
import { fetchResourceBuffer } from "../domain/resources.js";
import { looksLikePdf } from "../domain/documents.js";
import { loadIdentity } from "../core/identity.js";
import { observeIdentity } from "../domain/identity.js";
import { courseAcronym, getForumPostAttachments, getNotifications, isCoveredElsewhere, isForumPost, type CampusNotification } from "../domain/notifications.js";
import type { MailMessage } from "../domain/mail.js";
import type { Session } from "../core/session.js";
import { formatDate, relativeDue } from "./format.js";
import { parseCourseName } from "../core/coursename.js";
import { mark } from "./ui.js";

/**
 * Avisos por Telegram: revisa el Campus y manda un mensaje SOLO cuando hay algo que contar
 * (tarea nueva, nota publicada o cambiada, fecha cambiada, entrega cerca de vencer sin entregar,
 * sesión caducada). Pensado para ejecutarse cada hora con el temporizador de systemd.
 *
 * Configuración (variables de entorno, p. ej. en ~/.config/uca-campus/telegram.env, chmod 600):
 *   UCA_TELEGRAM_TOKEN    token del bot (de @BotFather)
 *   UCA_TELEGRAM_CHAT_ID  tu chat con el bot (lo da `ucacv notify --chat-id`)
 *
 * El bot sólo ENVÍA mensajes a ese chat: no lee ni responde a nadie, así que no expone nada.
 * Usa su propia línea base (notify-snapshot.json), separada de la de `ucacv watch` y del MCP,
 * para que revisar a mano no se "coma" los avisos.
 */

const out = (msg: string): void => {
  process.stdout.write(msg + "\n");
};

/** Avisos de entrega: horas antes del vencimiento. */
const REMINDER_HOURS = [48, 24, 3];

function telegramConfig(): { token: string; chatId: string | null } {
  const token = process.env.UCA_TELEGRAM_TOKEN?.trim() ?? "";
  if (!token) throw new Error("Falta UCA_TELEGRAM_TOKEN (el token de tu bot de Telegram, de @BotFather).");
  return { token, chatId: process.env.UCA_TELEGRAM_CHAT_ID?.trim() || null };
}

async function telegram(token: string, method: string, body?: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as { ok: boolean; result?: unknown; description?: string };
  if (!json.ok) throw new Error(`Telegram: ${json.description ?? res.status}`);
  return json.result;
}

async function send(text: string): Promise<void> {
  const { token, chatId } = telegramConfig();
  if (!chatId) throw new Error("Falta UCA_TELEGRAM_CHAT_ID. Escribe a tu bot y ejecuta `ucacv notify --chat-id`.");
  // Telegram limita a 4096 caracteres por mensaje.
  for (let i = 0; i < text.length; i += 4000) {
    await telegram(token, "sendMessage", {
      chat_id: chatId,
      text: text.slice(i, i + 4000),
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
  }
}

/** Archivos que se mandan después del texto de los avisos. */
interface PendingFile {
  name: string;
  buffer: Buffer;
  contentType: string | null;
  caption: string;
}
const pendingFiles: PendingFile[] = [];
const MAX_FILES_PER_RUN = 10;
const MAX_FILE_BYTES = 20 * 1024 * 1024;

/** Descarga adjuntos del Campus y los deja en cola para mandarlos por Telegram. */
async function queueAttachments(
  session: Session,
  files: { name: string; url: string }[],
  caption: string,
): Promise<void> {
  for (const f of files) {
    if (pendingFiles.length >= MAX_FILES_PER_RUN) return;
    try {
      const got = await fetchResourceBuffer(session, f.url, MAX_FILE_BYTES);
      pendingFiles.push({ name: got.filename || f.name, buffer: got.buffer, contentType: got.contentType ?? null, caption });
    } catch {
      /* si no se puede bajar, queda el enlace en el texto */
    }
  }
}

async function sendFiles(): Promise<void> {
  const { token, chatId } = telegramConfig();
  if (!chatId) return;
  for (const f of pendingFiles.splice(0)) {
    const form = new FormData();
    form.append("chat_id", chatId);
    form.append("caption", f.caption.slice(0, 1000));
    form.append("parse_mode", "HTML");
    form.append("document", new Blob([new Uint8Array(f.buffer)], { type: f.contentType ?? "application/octet-stream" }), f.name);
    const res = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, { method: "POST", body: form });
    const json = (await res.json()) as { ok: boolean; description?: string };
    if (!json.ok) process.stderr.write(`Telegram (archivo ${f.name}): ${json.description ?? res.status}\n`);
  }
}

const link = (url: string, text: string) => `<a href="${url.replace(/"/g, "&quot;")}">${text}</a>`;
const linkLines = (urls: string[]) => urls.map((u) => `🔗 ${link(u, esc(u.length > 60 ? u.slice(0, 57) + "…" : u))}`).join("\n");

/** Siglas de la asignatura (SSI, PCTR…) a partir de su nombre completo. */
const short = (name: string) => (name ? courseAcronym(parseCourseName(name).subject || name) : name);

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Mensaje con las novedades; vacío si no hay nada que contar. */
function formatChanges(changes: Changes): string[] {
  const lines: string[] = [];
  for (const t of changes.newTasks) {
    const due = t.dueDate ? ` · vence ${formatDate(t.dueDate)} (${relativeDue(t.dueDate)})` : "";
    lines.push(`📌 <b>Tarea nueva</b>: ${esc(t.name)}\n<i>${esc(short(t.courseName))}</i>${due}`);
  }
  for (const g of changes.newGrades) {
    lines.push(`📝 <b>Nota publicada</b>: ${esc(g.item)} → <b>${esc(g.grade ?? "")}</b>\n<i>${esc(short(g.courseName))}</i>`);
  }
  for (const g of changes.gradeChanges) {
    lines.push(`✏️ <b>Nota cambiada</b>: ${esc(g.grade.item)}: ${esc(g.from ?? "")} → <b>${esc(g.to ?? "")}</b>\n<i>${esc(short(g.grade.courseName))}</i>`);
  }
  for (const d of changes.dueDateChanges) {
    lines.push(`📅 <b>Fecha cambiada</b>: ${esc(d.task.name)}: ${formatDate(d.from)} → <b>${formatDate(d.to)}</b>\n<i>${esc(short(d.task.courseName))}</i>`);
  }
  return lines;
}

interface NotifyState {
  /** Avisos de entrega ya enviados: "<clave tarea>:<horas>". */
  reminders: string[];
  /** Último aviso de sesión caducada (ms), para no repetirlo cada hora. */
  expiredAlertAt?: number;
  /** Ids de correos del Campus ya vistos. Ausente = aún no se ha tomado la línea base del correo. */
  seenMail?: number[];
  /** Ids de notificaciones del Campus ya vistas (avisos de foros, etc.). Ausente = sin línea base. */
  seenNotices?: number[];
}

function statePaths() {
  const dir = currentContext().paths.dir;
  return { dir, snapshot: join(dir, "notify-snapshot.json"), state: join(dir, "notify-state.json") };
}

async function loadState(): Promise<NotifyState> {
  try {
    return JSON.parse(await readFile(statePaths().state, "utf8")) as NotifyState;
  } catch {
    return { reminders: [] };
  }
}

async function saveState(state: NotifyState): Promise<void> {
  const p = statePaths();
  await mkdir(p.dir, { recursive: true });
  await writeFile(p.state, JSON.stringify(state), "utf8");
}

/** Recordatorios de entregas SIN ENTREGAR que vencen pronto, una vez por umbral. */
function dueReminders(snapshot: Snapshot, state: NotifyState): string[] {
  const now = Date.now() / 1000;
  const lines: string[] = [];
  for (const [key, t] of Object.entries(snapshot.tasks)) {
    if (t.submission !== "not-submitted" || !t.dueDate || t.dueDate < now) continue;
    const hoursLeft = (t.dueDate - now) / 3600;
    // El umbral más pequeño ya alcanzado; los mayores se dan por avisados.
    const reached = REMINDER_HOURS.filter((h) => hoursLeft <= h);
    if (!reached.length) continue;
    const threshold = Math.min(...reached);
    const id = `${key}:${threshold}`;
    if (state.reminders.includes(id)) continue;
    for (const h of reached) if (!state.reminders.includes(`${key}:${h}`)) state.reminders.push(`${key}:${h}`);
    lines.push(`⏰ <b>Entrega pendiente</b>: ${esc(t.name)}\n<i>${esc(short(t.courseName))}</i> · vence ${formatDate(t.dueDate)} (${relativeDue(t.dueDate)}) · <b>SIN ENTREGAR</b>`);
  }
  // Que la lista no crezca sin fin: sólo se guardan claves de tareas que siguen existiendo.
  state.reminders = state.reminders.filter((r) => r.split(":").slice(0, -1).join(":") in snapshot.tasks);
  return lines;
}

/** Busca tu fila en los PDF adjuntos de un correo. */
async function myGradesFromAttachments(
  session: Session,
  attachments: { name: string; url: string }[],
): Promise<string[]> {
  const pdfs = attachments.filter((a) => /\.pdf($|\?)/i.test(a.name) || /\.pdf($|\?)/i.test(a.url));
  if (!pdfs.length) return [];
  const identity = loadIdentity() ?? (await observeIdentity(session).catch(() => null));
  const me = { name: identity?.name ?? null, id: process.env.UCA_ID ?? null };
  const lines: string[] = [];
  for (const pdf of pdfs) {
    try {
      const file = await fetchResourceBuffer(session, pdf.url, 20 * 1024 * 1024);
      if (!looksLikePdf(file.buffer, file.contentType)) continue;
      const result = await myGradesInPdf(file.buffer, me, { title: pdf.name });
      if (result.found && result.summary) lines.push(`<i>${esc(pdf.name)}</i>: ${esc(result.summary)}`);
    } catch {
      /* un adjunto ilegible no tumba el aviso */
    }
  }
  return lines;
}

/**
 * Correos nuevos del Campus: los abre (dejándolos sin leer), los clasifica y los resume. Los que
 * le afectan van destacados con su resumen; el resto, en una línea. La primera vez sólo guarda
 * los que ya había, para no avisar de correos antiguos.
 */
async function newMailLines(session: Session, state: NotifyState): Promise<string[]> {
  if (process.env.UCA_NOTIFY_MAIL?.trim().toLowerCase() === "off") return [];
  const inbox = await listAllMail(session);
  if (!state.seenMail) {
    state.seenMail = inbox.map((m) => m.id);
    return [];
  }
  const seen = new Set(state.seenMail);
  const fresh = inbox.filter((m) => !seen.has(m.id));
  const important: string[] = [];
  const other: string[] = [];
  for (const summary of fresh) {
    try {
      const mail = await readMail(session, summary, { keepUnread: true });
      const triage = await triageMail(mail);
      const head = `<b>${esc(mail.subject)}</b>\n<i>${esc(short(mail.courseName))} · ${esc(mail.from)}</i>`;
      const files = mail.attachments.length ? `\n📎 ${esc(mail.attachments.map((a) => a.name).join(", "))}` : "";
      const open = mail.url ? `\n${link(mail.url, "Abrir en el Campus")}` : "";
      const bodyLinks = linkLines((mail.body.match(/https?:\/\/[^\s<>"'\])]+/g) ?? []).map((u) => u.replace(/[.,;:]+$/, "")).slice(0, 3));
      if (mail.attachments.length) await queueAttachments(session, mail.attachments, `📎 ${esc(mail.subject)}`);
      const grades = await myGradesFromAttachments(session, mail.attachments);
      if (grades.length) {
        important.push(`📝 <b>Tus notas</b> en ${head}\n${grades.join("\n")}${open}`);
        continue;
      }
      if (triage.important) {
        important.push(`🔴 <b>Correo importante</b>: ${head}\n${esc(triage.summary)}${files}${bodyLinks ? "\n" + bodyLinks : ""}${open}`);
      } else {
        other.push(`• ${mail.url ? link(mail.url, esc(mail.subject)) : esc(mail.subject)} <i>(${esc(short(mail.courseName))})</i>${files}`);
      }
    } catch {
      other.push(`• ${esc(summary.subject)} <i>(${esc(short(summary.courseName))})</i>`);
    }
    seen.add(summary.id);
  }
  // Sólo se recuerdan ids que siguen en la bandeja (evita que la lista crezca sin fin).
  const current = new Set(inbox.map((m) => m.id));
  state.seenMail = [...seen].filter((id) => current.has(id));
  if (other.length && process.env.UCA_MAIL_ONLY_IMPORTANT?.trim() !== "1") {
    important.push(`📨 <b>Otros correos</b> (sin nada urgente):\n${other.join("\n")}`);
  }
  return important;
}

/** Un aviso del Campus listo para Telegram (y sus adjuntos en cola). */
async function formatNotice(session: Session, n: CampusNotification): Promise<{ important: boolean; line: string }> {
  const place = n.course ?? n.where;
  const where = place ? ` <i>(${esc(place)})</i>` : "";
  const title = n.url ? link(n.url, esc(n.subject)) : esc(n.subject);
  if (!isForumPost(n)) {
    return { important: false, line: `• ${title}${where}` };
  }
  let files: { name: string; url: string }[] = [];
  if (n.url) files = await getForumPostAttachments(session, n.url).catch(() => []);
  if (files.length) await queueAttachments(session, files, `📎 ${esc(n.subject)}${where}`);
  const extra = [
    files.length ? `📎 ${esc(files.map((f) => f.name).join(", "))}` : "",
    linkLines(n.links.filter((u) => !files.some((f) => u.startsWith(f.url)))),
  ].filter(Boolean).join("\n");
  const asMail: MailMessage = {
    id: n.id, courseId: 0, courseName: n.course ?? n.where ?? "", folderId: null, from: "", subject: n.subject,
    date: "", unread: !n.read, url: n.url ?? "", to: null, body: n.text, attachments: [],
  };
  const triage = await triageMail(asMail);
  if (triage.important) return { important: true, line: `📢 <b>Aviso</b>: <b>${title}</b>${where}\n${esc(triage.summary)}${extra ? "\n" + extra : ""}` };
  return { important: false, line: `• ${title}${where}${extra ? "\n  " + extra.replace(/\n/g, "\n  ") : ""}` };
}

/**
 * Notificaciones del Campus (lo que llega al correo "vía CV UCA"): avisos de foros resumidos y
 * clasificados como los correos; el resto, en una lista corta. Se omite lo que ya cubren los
 * otros avisos (correo del curso, plazos de entrega).
 */
async function newNoticeLines(session: Session, state: NotifyState): Promise<string[]> {
  if (process.env.UCA_NOTIFY_NOTICES?.trim().toLowerCase() === "off") return [];
  const notices = await getNotifications(session);
  if (!state.seenNotices) {
    state.seenNotices = notices.map((n) => n.id);
    return [];
  }
  const seen = new Set(state.seenNotices);
  const fresh = notices.filter((n) => !seen.has(n.id)).reverse();
  const important: string[] = [];
  const other: string[] = [];
  for (const n of fresh) {
    seen.add(n.id);
    if (isCoveredElsewhere(n)) continue;
    const r = await formatNotice(session, n);
    (r.important ? important : other).push(r.line);
  }
  const current = new Set(notices.map((n) => n.id));
  state.seenNotices = [...seen].filter((id) => current.has(id));
  if (other.length && process.env.UCA_MAIL_ONLY_IMPORTANT?.trim() !== "1") {
    important.push(`🔔 <b>Otros avisos del Campus</b>:\n${other.join("\n")}`);
  }
  return important;
}

export function registerNotifyCommands(program: Command): void {
  program
    .command("avisos")
    .description("Últimas notificaciones del Campus (avisos de foros, plazos, cuestionarios…).")
    .option("-n, --limit <n>", "Cuántas mostrar", "15")
    .option("--enviar <num>", "Manda a Telegram el aviso número <num> de la lista (1 = el más reciente), con sus adjuntos, para probar.")
    .action(async (opts: { limit: string; enviar?: string }) => {
      if (opts.enviar) {
        const idx = Number(opts.enviar) - 1;
        const line = await withSession(async (s) => {
          const all = await getNotifications(s, Math.max(idx + 1, 15));
          const n = all[idx];
          if (!n) throw new Error(`No hay aviso número ${opts.enviar}.`);
          return (await formatNotice(s, n)).line;
        }, { mode: "headless-only" });
        await send(line);
        await sendFiles();
        return out(`${mark.ok()} Aviso enviado a Telegram.`);
      }
      const list = await withSession((s) => getNotifications(s, Number(opts.limit) || 15), { mode: "headless-only" });
      if (!list.length) return out(`${mark.ok()} No hay notificaciones.`);
      for (const n of list) {
        out(`${String(list.indexOf(n) + 1).padStart(2)}. ${n.read ? " " : "●"} ${formatDate(n.timecreated)}  ${n.course ? n.course + ": " : ""}${n.subject}  [${n.component}${n.eventtype ? "/" + n.eventtype : ""}]`);
      }
    });

  program
    .command("notify")
    .description(
      "Avisos por Telegram: manda un mensaje sólo si hay tareas, notas o correos nuevos, o entregas a punto de vencer.",
    )
    .option("--chat-id", "Muestra el id de tu chat con el bot (escríbele algo antes).")
    .option("--test", "Envía un mensaje de prueba.")
    .action(async (opts: { chatId?: boolean; test?: boolean }) => {
      if (opts.chatId) {
        const { token } = telegramConfig();
        const updates = (await telegram(token, "getUpdates")) as {
          message?: { chat: { id: number; first_name?: string; username?: string } };
        }[];
        const chats = new Map<number, string>();
        for (const u of updates) if (u.message) chats.set(u.message.chat.id, u.message.chat.username ?? u.message.chat.first_name ?? "");
        if (!chats.size) return out(`${mark.warn()} No hay mensajes. Escribe /start a tu bot en Telegram y vuelve a ejecutarlo.`);
        for (const [id, name] of chats) out(`${mark.ok()} UCA_TELEGRAM_CHAT_ID=${id}  (${name})`);
        return;
      }
      if (opts.test) {
        await send(`✅ Avisos del Campus Virtual activados (${formatSemesterLabel(currentContext().id)}).`);
        return out(`${mark.ok()} Mensaje de prueba enviado.`);
      }

      setCacheRefresh(true);
      const state = await loadState();
      try {
        const { changes, previousAt, snapshot, mailLines } = await withSession(
          async (s) => {
            const result = await checkChanges(s, { file: statePaths().snapshot });
            const mailLines = await newMailLines(s, state);
            const noticeLines = await newNoticeLines(s, state).catch((err: Error) => {
              if (err instanceof SessionExpiredError) throw err;
              process.stderr.write(`Notificaciones del Campus no disponibles: ${err.message}\n`);
              return [] as string[];
            });
            return { ...result, mailLines: [...noticeLines, ...mailLines] };
          },
          { mode: "headless-only" },
        );
        const lines = [...mailLines, ...(changes ? formatChanges(changes) : []), ...dueReminders(snapshot, state)];
        delete state.expiredAlertAt;
        await saveState(state);
        if (!previousAt) {
          await send(`👋 Empiezo a vigilar tu Campus Virtual (${formatSemesterLabel(currentContext().id)}). Te avisaré de tareas y notas nuevas y de entregas a punto de vencer.`);
          return out(`${mark.ok()} Línea base guardada.`);
        }
        if (!lines.length) return out(`${mark.ok()} Sin novedades.`);
        await send(lines.join("\n\n"));
        await sendFiles();
        out(`${mark.ok()} ${lines.length} aviso(s) enviado(s).`);
      } catch (err) {
        if (err instanceof SessionExpiredError) {
          const day = 24 * 3600 * 1000;
          if (!state.expiredAlertAt || Date.now() - state.expiredAlertAt > day) {
            await send("⚠️ La sesión del Campus Virtual ha caducado y no se ha podido renovar sola. Entra por SSH al servidor y ejecuta <code>ucacv login</code>.");
            state.expiredAlertAt = Date.now();
            await saveState(state);
          }
        }
        throw err;
      }
    });
}
