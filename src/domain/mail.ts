import * as cheerio from "cheerio";
import type { Session } from "../core/session.js";
import { getEnrolledCourses, getCourseState } from "./courses.js";
import { fetchAulaHtml } from "./fetch.js";
import { mapLimit } from "./concurrency.js";

/**
 * Correo interno del Campus Virtual de la UCA (módulo "Correo del curso", mod_mail). Cada
 * asignatura tiene su propio buzón como actividad del curso, así que para ver "la bandeja de
 * entrada" hay que recorrer el buzón de cada curso.
 *
 * Abrir un mensaje en Moodle lo marca como leído. Para no cambiarle nada al usuario, `readMail`
 * vuelve a marcarlo como no leído si lo estaba (opción `keepUnread`, activada por defecto).
 */

export interface MailSummary {
  id: number;
  courseId: number;
  courseName: string;
  /** Carpeta "Entrantes" de ese buzón (hace falta para volver a marcar como no leído). */
  folderId: number | null;
  from: string;
  subject: string;
  /** Fecha tal cual la escribe Moodle ("jueves, 3 de diciembre de 2026, 16:53"). */
  date: string;
  unread: boolean;
  url: string;
}

export interface MailMessage extends MailSummary {
  to: string | null;
  body: string;
  attachments: { name: string; url: string }[];
}

interface MailBox {
  courseId: number;
  courseName: string;
  cmid: number;
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim();

/** Buzones de correo de todos los cursos en curso. */
export async function getMailBoxes(session: Session): Promise<MailBox[]> {
  const courses = await getEnrolledCourses(session);
  const boxes = await mapLimit(courses, 3, async (course) => {
    try {
      const state = await getCourseState(session, course.id);
      return state.modules
        .filter((m) => m.module === "mail" && m.uservisible)
        .map((m) => ({ courseId: course.id, courseName: course.fullname, cmid: m.cmid }));
    } catch {
      return [] as MailBox[];
    }
  });
  return boxes.flat();
}

/** Mensajes de la carpeta de entrada de un buzón (primera página, la más reciente). */
export async function listMailBox(session: Session, box: MailBox): Promise<MailSummary[]> {
  const html = await fetchAulaHtml(session, `/mod/mail/view.php?id=${box.cmid}`);
  return parseMailBox(html, box, session.siteUrl);
}

/** Parsea la tabla de la carpeta de entrada (puro, para tests). */
export function parseMailBox(html: string, box: MailBox, siteUrl: string): MailSummary[] {
  const $ = cheerio.load(html);
  const folderMatch = /messages\.php\?f=(\d+)/.exec($('form[name="formmessages"]').attr("action") ?? "");
  const folderId = folderMatch ? Number(folderMatch[1]) : null;

  const out: MailSummary[] = [];
  $('form[name="formmessages"] table.generaltable tbody tr').each((_, tr) => {
    const row = $(tr);
    const id = Number(row.find('input[name="ch[]"]').attr("value"));
    if (!id) return;
    const link = row.find('a[href*="messages.php?m="]').first();
    out.push({
      id,
      courseId: box.courseId,
      courseName: box.courseName,
      folderId,
      from: clean(row.find("td.c2").text()),
      subject: clean(link.text() || row.find("td.c3").text()),
      date: clean(row.find("td.c4").text()),
      unread: row.find('[alt="No leído"]').length > 0 || row.find("td.c3 b").length > 0,
      url: link.attr("href") ?? `${siteUrl}/mod/mail/messages.php?m=${id}`,
    });
  });
  return out;
}

/** Bandeja de entrada de todos los cursos, de más reciente a más antiguo (según orden de Moodle). */
export async function listAllMail(session: Session): Promise<MailSummary[]> {
  const boxes = await getMailBoxes(session);
  const lists = await mapLimit(boxes, 3, async (box) => {
    try {
      return await listMailBox(session, box);
    } catch {
      return [] as MailSummary[];
    }
  });
  return lists.flat();
}

/** Contenido completo de un mensaje. Si estaba sin leer, lo deja otra vez sin leer. */
export async function readMail(
  session: Session,
  mail: Pick<MailSummary, "id" | "unread" | "folderId"> & Partial<MailSummary>,
  opts: { keepUnread?: boolean } = {},
): Promise<MailMessage> {
  const { keepUnread = true } = opts;
  const html = await fetchAulaHtml(session, `/mod/mail/messages.php?m=${mail.id}`);
  const parsed = parseMailMessage(html);

  if (keepUnread && mail.unread && mail.folderId) {
    await fetchAulaHtml(session, `/mod/mail/messages.php?f=${mail.folderId}`, 30_000, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ "ch[]": String(mail.id), markread: "noread", move: "-1" }).toString(),
    }).catch(() => {
      /* si no se puede, el mensaje se queda como leído: no es grave */
    });
  }

  return {
    id: mail.id,
    courseId: mail.courseId ?? 0,
    courseName: mail.courseName ?? "",
    folderId: mail.folderId,
    from: parsed.from ?? mail.from ?? "",
    to: parsed.to,
    subject: parsed.subject ?? mail.subject ?? "",
    date: parsed.date ?? mail.date ?? "",
    unread: mail.unread,
    url: `${session.siteUrl}/mod/mail/messages.php?m=${mail.id}`,
    body: parsed.body,
    attachments: parsed.attachments,
  };
}

/** Parsea la vista de un mensaje (puro, para tests). */
export function parseMailMessage(html: string): {
  from: string | null;
  to: string | null;
  subject: string | null;
  date: string | null;
  body: string;
  attachments: { name: string; url: string }[];
} {
  const $ = cheerio.load(html);

  // Cabecera del mensaje: filas de dos celdas "Etiqueta:" | valor.
  const fields = new Map<string, ReturnType<typeof $>>();
  $("form table tr").each((_, tr) => {
    const cells = $(tr).children("td");
    if (cells.length !== 2) return;
    const label = clean(cells.eq(0).text()).replace(/:$/, "").toLowerCase();
    if (label) fields.set(label, cells.eq(1));
  });
  const field = (name: string) => {
    const cell = fields.get(name);
    return cell ? clean(cell.text()) : null;
  };

  const attachments: { name: string; url: string }[] = [];
  fields
    .get("archivo")
    ?.find("a[href]")
    .each((_, a) => {
      attachments.push({ name: clean($(a).text()), url: $(a).attr("href") ?? "" });
    });

  const bodyEl = $(".text_to_html").first();
  bodyEl.find("br").replaceWith("\n");
  bodyEl.find("p").each((_, p) => {
    $(p).append("\n\n");
  });
  const body = bodyEl.text().replace(/\n{3,}/g, "\n\n").trim();
  return {
    from: field("de"),
    to: field("para"),
    subject: field("asunto"),
    date: field("fecha"),
    body,
    attachments,
  };
}
