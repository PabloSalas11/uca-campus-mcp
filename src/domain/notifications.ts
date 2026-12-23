import { postAjaxBatch } from "../core/moodleClient.js";
import { loadIdentity } from "../core/identity.js";
import type { Session } from "../core/session.js";
import { observeIdentity } from "./identity.js";

/**
 * Notificaciones del Campus Virtual: las mismas que Moodle manda por correo ("vía CV UCA"):
 * avisos de foros, "Vence el…", "Abre en…", confirmaciones de entrega, etc. Se leen del
 * endpoint AJAX de la campana de notificaciones, sin marcarlas como leídas.
 */

export interface CampusNotification {
  id: number;
  subject: string;
  /** Texto plano del aviso, sin el pie de Moodle. */
  text: string;
  url: string | null;
  /** Nombre de la actividad o del curso al que apunta, si Moodle lo da. */
  where: string | null;
  component: string;
  eventtype: string;
  timecreated: number;
  read: boolean;
}

interface RawNotification {
  id: number;
  subject?: string;
  shortenedsubject?: string;
  fullmessage?: string;
  smallmessage?: string;
  text?: string;
  contexturl?: string | null;
  contexturlname?: string | null;
  component?: string;
  eventtype?: string;
  timecreated: number;
  read?: boolean;
}

const htmlToText = (s: string) =>
  s
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");

/** Quita el pie que Moodle añade a los avisos ("Ver en contexto", "Darse de baja…", "-----"). */
function cleanBody(s: string): string {
  const text = htmlToText(s).replace(/\r/g, "");
  const cut = text.search(/\n\s*-{5,}|Ver este mensaje en su contexto|Ir a la actividad|¿Está leyendo esto en un dispositivo/i);
  return (cut > 0 ? text.slice(0, cut) : text)
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

export async function myUserId(session: Session): Promise<number> {
  const identity = loadIdentity() ?? (await observeIdentity(session));
  if (!identity) throw new Error("No se ha podido saber tu id de usuario del Campus.");
  return identity.moodleUserId;
}

/** Últimas notificaciones, de la más nueva a la más antigua. */
export async function getNotifications(session: Session, limit = 40): Promise<CampusNotification[]> {
  const useridto = await myUserId(session);
  const [data] = (await postAjaxBatch(session, [
    {
      methodname: "message_popup_get_popup_notifications",
      args: { useridto, newestfirst: 1, limit, offset: 0 },
    },
  ])) as [{ notifications?: RawNotification[] }];
  return (data?.notifications ?? []).map((n) => ({
    id: n.id,
    subject: htmlToText(n.subject ?? n.shortenedsubject ?? "").replace(/\s+/g, " ").trim(),
    text: cleanBody(n.fullmessage || n.text || n.smallmessage || ""),
    url: n.contexturl ?? null,
    where: n.contexturlname ? htmlToText(n.contexturlname).trim() : null,
    component: n.component ?? "",
    eventtype: n.eventtype ?? "",
    timecreated: n.timecreated,
    read: Boolean(n.read),
  }));
}

/** Tipos que el aviso de Telegram ya cubre por su cuenta (correo del curso, plazos de entrega). */
export function isCoveredElsewhere(n: CampusNotification): boolean {
  if (/mail/.test(n.component)) return true;
  if (n.component === "mod_assign" && /due|overdue|vence/i.test(`${n.eventtype} ${n.subject}`)) return true;
  return false;
}

export const isForumPost = (n: CampusNotification) => n.component === "mod_forum";
