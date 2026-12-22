import * as cheerio from "cheerio";
import { CHROME_USER_AGENT } from "../core/config.js";
import { SessionExpiredError } from "../core/errors.js";
import { fetchCampus } from "../core/http.js";
import type { Session } from "../core/session.js";
import { getCourseState, getEnrolledCourses } from "./courses.js";
import { getAssignDetail } from "./assign.js";
import { mapLimit } from "./concurrency.js";
import { parseCourseName } from "../core/coursename.js";
import { relativeAccessToSeconds } from "../core/dates.js";
import { withCache } from "../core/cache.js";
import { postAjax } from "../core/moodleClient.js";

export interface Participant {
  userId: number;
  name: string;
  /** Rol tal cual lo muestra Moodle (Estudiante, Docente…). */
  role: string | null;
  group: string | null;
  lastAccess: string | null;
  courseId: number;
  /** Correo institucional; sólo se rellena si se pide (requiere abrir el perfil). */
  email?: string | null;
}

export interface ProfileCourse {
  /** id real del curso de ESA persona (puede diferir del mío: otra sección). */
  courseId: number;
  /** Asignatura limpia (sin prefijo ni grupo). */
  subject: string;
  /** Grupo/sección (GA → Grupo A). */
  group: string | null;
  fullname: string;
}

export interface PersonProfile {
  userId: number;
  name: string;
  email: string | null;
  timezone: string | null;
  /** Rol en el curso de contexto: "Estudiante", "Profesor"… (útil para detectar docentes). */
  role: string | null;
  /** Fecha absoluta de último acceso al curso de contexto (texto tal cual: "13 de julio…"). */
  lastAccessAt: string | null;
  /** TODOS los cursos que esa persona lleva (según su perfil), con su course id y grupo reales. */
  courses: ProfileCourse[];
}

function headers(session: Session): Record<string, string> {
  return {
    Cookie: `MoodleSession=${session.moodleSession}`,
    "User-Agent": CHROME_USER_AGENT,
  };
}

async function getHtml(session: Session, url: string): Promise<string> {
  const res = await fetchCampus(url, { headers: headers(session) }, 45_000);
  if (res.status === 302 || res.status === 303) throw new SessionExpiredError();
  const html = await res.text();
  if (/\/login\//.test(res.url) && /loginform/i.test(html)) throw new SessionExpiredError();
  return html;
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim();

const EMAIL_RE = /[\w.+-]+@[\w.-]+\.\w{2,}/;

/**
 * Extrae el correo del perfil. Moodle lo ofusca percent-encoding los caracteres del mailto
 * (anti-spam), p. ej. "%79%67...@%75ns%61.pe", así que hay que decodificarlo.
 */
function extractEmail($: cheerio.CheerioAPI): string | null {
  const mailto = $('a[href^="mailto:"]').first().attr("href");
  if (mailto) {
    const raw = mailto.slice("mailto:".length);
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      /* si no es percent-encoding válido, se usa tal cual */
    }
    const m = EMAIL_RE.exec(decoded);
    if (m) return m[0];
  }
  const body = $(".userprofile, #region-main").text();
  return EMAIL_RE.exec(body)?.[0] ?? null;
}

/**
 * Lista los participantes visibles de un curso. Ojo: si el curso usa "grupos separados", Moodle
 * sólo muestra a los del propio grupo del usuario (es lo mismo que ve en la web).
 */
/** Parsea las filas de participantes de una página del listado. */
function parseParticipantRows(html: string, courseId: number): Participant[] {
  const $ = cheerio.load(html);
  const people: Participant[] = [];
  // El web service de la tabla dinámica devuelve un fragmento cuyo <table> puede no
  // llevar id="participants"; si el selector estricto no encuentra nada, se cae a
  // cualquier <tr> (las filas sin enlace de perfil se descartan igual más abajo).
  const strict = $("table#participants tbody tr");
  const rows = strict.length ? strict : $("tr");
  rows.each((_, tr) => {
    const cells = $(tr).find("th,td");
    // La primera celda es el checkbox; el nombre (con enlace al perfil) va en la segunda.
    // Moodle rellena la tabla con filas vacías hasta `perpage`, por eso se exige el enlace.
    const nameCell = cells.length > 1 ? $(cells[1]) : $(cells[0]);
    const link = nameCell.find('a[href*="user/view.php"]').first();
    const href = link.attr("href") ?? "";
    const userId = Number(/id=(\d+)/.exec(href)?.[1] ?? 0);
    const name = clean(link.text()) || clean(nameCell.text());
    if (!userId || !name) return;
    people.push({
      userId,
      name,
      role: clean($(cells[2]).text()) || null,
      group: clean($(cells[3]).text()) || null,
      lastAccess: clean($(cells[4]).text()) || null,
      courseId,
    });
  });
  return people;
}

/** Total de participantes que declara la página ("N participantes encontrados"). */
function parseDeclaredTotal(html: string): number | null {
  const m = /(\d+)\s+participantes?\s+encontrad/i.exec(cheerio.load(html)("body").text());
  return m ? Number(m[1]) : null;
}

const PER_PAGE = 100;

export interface ParticipantsOptions {
  /** Resuelve el correo de cada participante (abre su perfil; más lento). */
  withEmail?: boolean;
  concurrency?: number;
  /** Reporte de progreso (páginas cargadas, correos resueltos) para una carga visual. */
  onProgress?: (info: { phase: string; done: number; total: number; label?: string }) => void;
}

/**
 * Lista TODOS los participantes visibles de un curso, recorriendo la paginación de Moodle
 * (`page=0,1,2…`) hasta agotarla — no sólo la primera página. Ojo: si el curso usa "grupos
 * separados", Moodle sólo muestra a los del propio grupo del usuario (es lo mismo que ve en la web).
 */
export async function listCourseParticipants(
  session: Session,
  courseId: number,
  opts: ParticipantsOptions = {},
): Promise<Participant[]> {
  const { withEmail = false, concurrency = 8, onProgress } = opts;

  // El listado base (roster) se cachea; los correos se resuelven aparte (usan la caché de perfiles).
  const people = await withCache("participants", [session.siteUrl, courseId], () =>
    fetchParticipantsRoster(session, courseId, onProgress),
  );
  if (!withEmail) return people;

  let done = 0;
  return mapLimit(people, concurrency, async (p) => {
    const prof = await getPersonProfile(session, p.userId, courseId, p.name).catch(() => null);
    onProgress?.({ phase: "correos", done: ++done, total: people.length, label: p.name });
    return { ...p, email: prof?.email ?? null };
  });
}

/** Recorre la paginación del listado de participantes y devuelve el roster (sin correos). */
/**
 * Trae el listado COMPLETO vía el web service de la tabla dinámica de Moodle 4.x.
 *
 * Existe porque `/user/index.php` puede venir con un filtro de grupo YA APLICADO (lo
 * deja configurado el docente del curso): la página se renderiza mostrando sólo tu
 * grupo, y en la web hay que pulsar "Limpiar filtros" para ver a todo el mundo. Medido
 * en un curso real: la página devolvía 4 participantes y sin el filtro son 50 — el
 * docente estaba entre los 46 ocultos.
 *
 * Aquí se replica exactamente la petición que hace ese botón, enviando sólo el filtro
 * `courseid`. Ojo con la forma de los argumentos, que no es la obvia: `filters` es un
 * objeto indexado por nombre (no un array) y `pagenumber`/`pagesize` van en minúscula y
 * como strings; cualquier otra variante devuelve "invalidparameter".
 */
async function fetchParticipantsViaDynamicTable(
  session: Session,
  courseId: number,
): Promise<Participant[]> {
  const data = (await postAjax(session, "core_table_get_dynamic_table_content", {
    component: "core_user",
    handler: "participants",
    uniqueid: `user-index-participants-${courseId}`,
    sortdata: [{ sortby: "lastname", sortorder: 4 }],
    jointype: 2,
    filters: { courseid: { name: "courseid", jointype: 1, values: [courseId] } },
    firstinitial: "",
    lastinitial: "",
    pagenumber: "1",
    pagesize: "1000",
    hiddencolumns: [],
    resetpreferences: false,
  })) as { html?: string } | null;

  return parseParticipantRows(data?.html ?? "", courseId);
}

async function fetchParticipantsRoster(
  session: Session,
  courseId: number,
  onProgress?: ParticipantsOptions["onProgress"],
): Promise<Participant[]> {
  // Primero el web service: es una sola petición y, sobre todo, no arrastra el filtro
  // de grupo que recorta la página HTML. Si falla (versión de Moodle distinta, servicio
  // deshabilitado), se sigue con el recorrido clásico de páginas.
  try {
    const viaWs = await fetchParticipantsViaDynamicTable(session, courseId);
    if (viaWs.length) {
      onProgress?.({ phase: "páginas", done: 1, total: 1, label: `${viaWs.length} participantes` });
      return viaWs;
    }
  } catch {
    /* sin web service: seguimos con el HTML paginado */
  }

  const byUser = new Map<number, Participant>();
  let declaredTotal: number | null = null;

  for (let page = 0; page < 50; page++) {
    const html = await getHtml(
      session,
      `${session.siteUrl}/user/index.php?id=${courseId}&page=${page}&perpage=${PER_PAGE}`,
    );
    if (page === 0) declaredTotal = parseDeclaredTotal(html);
    const rows = parseParticipantRows(html, courseId);
    const before = byUser.size;
    for (const p of rows) if (!byUser.has(p.userId)) byUser.set(p.userId, p);
    onProgress?.({
      phase: "páginas",
      done: page + 1,
      total: declaredTotal ? Math.ceil(declaredTotal / PER_PAGE) : page + 1,
      label: `${byUser.size} participantes`,
    });
    if (byUser.size === before || rows.length < PER_PAGE) break;
    if (declaredTotal != null && byUser.size >= declaredTotal) break;
  }
  return [...byUser.values()];
}

/**
 * Perfil de una persona: correo institucional, zona horaria y cursos compartidos. Moodle oculta
 * el correo en el listado pero lo muestra en el perfil cuando la política del sitio lo permite.
 */
export async function getPersonProfile(
  session: Session,
  userId: number,
  courseId?: number,
  fallbackName?: string,
): Promise<PersonProfile> {
  return withCache("profile", [session.siteUrl, userId, courseId ?? 0], () =>
    fetchPersonProfile(session, userId, courseId, fallbackName),
  );
}

async function fetchPersonProfile(
  session: Session,
  userId: number,
  courseId?: number,
  fallbackName?: string,
): Promise<PersonProfile> {
  const url = `${session.siteUrl}/user/view.php?id=${userId}${courseId ? `&course=${courseId}` : ""}`;
  const html = await getHtml(session, url);
  // Moodle responde 404 con "Usuario no válido" cuando el id no existe o no comparte el curso de
  // contexto — sin esto, el parser podía confundir la página de error con un perfil real (el h1
  // caía en el nombre del sitio, "OTI - Plataforma Virtual de Aprendizaje").
  if (/usuario no v[aá]lido|invalid user/i.test(html)) {
    throw new Error(`userId=${userId} no es válido en el curso ${courseId ?? "(sin contexto)"}.`);
  }
  const $ = cheerio.load(html);

  // En contexto de curso el <h1> es el NOMBRE DEL CURSO, no de la persona. El nombre real está
  // en el alt de la foto de perfil o en el <title> tras "Información personal:".
  const looksLikeCourse = (t: string) => /^\d{2}[A-Z]\s+[A-ZÁÉÍÓÚÑ]/.test(t);
  const heading = clean($(".page-header-headings h1").first().text());
  const picAlt = clean($(".page-context-header img[alt]").attr("alt") ?? "");
  const titleName = clean(
    /informaci[oó]n personal:\s*([^|]+)/i.exec($("title").text())?.[1] ?? "",
  );
  const name =
    fallbackName ||
    picAlt ||
    titleName ||
    (heading && !looksLikeCourse(heading) ? heading : "") ||
    `usuario ${userId}`;

  const email = extractEmail($);

  const profileText = $(".userprofile, #region-main").text();
  // Cortar en la siguiente mayúscula para no arrastrar el texto pegado ("America/LimaDetalles").
  const timezone = /(?:America|Europe|Asia)\/[A-Z][a-z_]+|UTC[+-]?\d*/.exec(profileText)?.[0] ?? null;

  // Rol en el curso de contexto. Se busca el nodo cuyo texto empieza por "Roles" (evita otros
  // "Roles" sueltos del layout) y se quita ese prefijo: "RolesProfesor" → "Profesor".
  let role: string | null = null;
  $(".node_category, .contentnode").each((_, e) => {
    if (role) return;
    const t = clean($(e).text());
    const m = /^Roles\s*([A-Za-zÁÉÍÓÚáéíóúÑñ][A-Za-zÁÉÍÓÚáéíóúÑñ ,]*?)(?:Miscel|Detalles|Actividad|$)/i.exec(t);
    if (m && m[1].trim()) role = clean(m[1]);
  });

  // Último acceso al curso, fecha ABSOLUTA (más precisa que el relativo del listado).
  const lastAccessAt =
    clean(
      /[uú]ltimo acceso al curso[^A-Za-z0-9]*([a-záéíóú]+,?\s*\d{1,2}\s+de\s+[a-záéíóú]+\s+de\s+\d{4}[^()]*)/i.exec(
        profileText,
      )?.[1] ?? "",
    ) || null;

  return {
    userId,
    name,
    email,
    timezone,
    role,
    lastAccessAt,
    courses: extractProfileCourses($),
  };
}

/**
 * Extrae los cursos REALES de la persona del nodo "Perfiles de curso". Cada curso es un enlace
 * `user/view.php?id=<userId>&course=<COURSE_ID>` cuyo texto es el nombre completo con su grupo.
 * El course id sale del propio enlace — así se identifica el curso exacto (y su sección), sin
 * confundirlo con un curso mío de nombre parecido pero otro grupo.
 */
function extractProfileCourses($: cheerio.CheerioAPI): ProfileCourse[] {
  const node = $(".node_category, .contentnode")
    .filter((_, e) => /perfiles de curso|course profiles/i.test($(e).text()))
    .first();
  const scope = node.length ? node : $(".userprofile");
  const out: ProfileCourse[] = [];
  const seen = new Set<number>();
  scope.find('a[href*="user/view.php"]').each((_, a) => {
    const href = $(a).attr("href") ?? "";
    const courseId = Number(/[?&]course=(\d+)/.exec(href)?.[1] ?? 0);
    const fullname = clean($(a).text());
    if (!courseId || seen.has(courseId) || fullname.length < 6) return;
    seen.add(courseId);
    const parsed = parseCourseName(fullname);
    out.push({ courseId, subject: parsed.subject, group: parsed.group, fullname });
  });
  return out;
}

/**
 * Perfil de cualquier persona (docente incluido) dado SÓLO su userId, sin que el llamador tenga
 * que averiguar manualmente un curso de contexto. Prueba, en orden, los cursos en los que TÚ
 * estás matriculado (información propia, no una enumeración de terceros) hasta encontrar uno
 * que la persona también curse/dicte; con ese contexto Moodle revela su nombre, correo, rol y
 * todos sus cursos reales. Se detiene en el primer curso que funciona (normalmente el 1.º o 2.º,
 * ya que casi siempre lo buscas porque comparte un curso contigo).
 */
export async function getPersonProfileAuto(
  session: Session,
  userId: number,
): Promise<PersonProfile> {
  const myCourses = await getEnrolledCourses(session);
  let lastAttempt: PersonProfile | null = null;

  for (const c of myCourses) {
    const prof = await getPersonProfile(session, userId, c.id).catch(() => null);
    if (!prof) continue;
    lastAttempt = prof;
    // Éxito claro: la persona tiene rol o cursos listados en ese contexto.
    if (prof.role || prof.courses.length > 0) return prof;
  }

  if (lastAttempt) return lastAttempt;
  throw new Error(
    `No se pudo resolver el perfil de userId=${userId}: no comparte ninguno de tus cursos, ` +
      `o no tienes ningún curso en común desde el que Moodle lo muestre. Si conoces un curso que ` +
      `compartan, indícalo con --course <id>.`,
  );
}

export interface BatchProfileOptions {
  concurrency?: number;
  courseId?: number;
  onProgress?: (info: { phase: string; done: number; total: number; label?: string }) => void;
}

/**
 * Resuelve múltiples perfiles en lote con concurrencia acotada. Omite silenciosamente los IDs
 * inválidos (Moodle responde "usuario no válido"). Cada perfil se cachea individualmente.
 */
export async function getBatchPersonProfiles(
  session: Session,
  userIds: number[],
  opts: BatchProfileOptions = {},
): Promise<PersonProfile[]> {
  const { concurrency = 4, courseId, onProgress } = opts;
  let done = 0;
  const results = await mapLimit(userIds, concurrency, async (id) => {
    try {
      const prof = courseId
        ? await getPersonProfile(session, id, courseId)
        : await getPersonProfileAuto(session, id);
      onProgress?.({ phase: "perfiles", done: ++done, total: userIds.length, label: String(id) });
      return prof;
    } catch {
      onProgress?.({ phase: "perfiles", done: ++done, total: userIds.length, label: `${id} (omitido)` });
      return null;
    }
  });
  return results.filter((p): p is PersonProfile => p !== null);
}

export interface MyProfile {
  userId: number | null;
  name: string;
  email: string | null;
}

/** Perfil del propio usuario (para `whoami`): nombre, correo e id, desde `user/profile.php`. */
export async function getMyProfile(session: Session): Promise<MyProfile> {
  const html = await getHtml(session, `${session.siteUrl}/user/profile.php`);
  const $ = cheerio.load(html);
  const name =
    clean($(".page-header-headings h1").first().text()) ||
    clean(/informaci[oó]n personal:\s*([^|]+)/i.exec($("title").text())?.[1] ?? "") ||
    "(desconocido)";
  const email = extractEmail($);
  const editHref = $('a[href*="user/edit.php"], a[href*="user/editadvanced.php"]').attr("href") ?? "";
  const userId = Number(/id=(\d+)/.exec(editHref)?.[1] ?? 0) || null;
  return { userId, name, email };
}

/**
 * Docentes de un curso. En este Moodle los profesores no aparecen en la lista de participantes
 * del alumno, así que se combinan dos fuentes: los "contactos" que expone la API de cursos y el
 * rol detectado en el listado (por si algún curso sí los muestra).
 */
/**
 * ¿Este rol de Moodle corresponde a un docente?
 *
 * Medido contra los cursos reales de esta instalación, los únicos roles que aparecen
 * son "Estudiante", "Profesor" y "Sin roles" — pero se aceptan variantes ("Profesor sin
 * permiso de edición", "Docente", "Teacher") porque el rol es texto libre que cada
 * sede/semestre puede escribir distinto.
 */
export function isTeacherRole(role: string | null | undefined): boolean {
  return /docente|profesor|teacher/i.test(role ?? "");
}

/**
 * Resuelve los docentes de VARIOS cursos a la vez, usando sólo el listado de
 * participantes.
 *
 * Es la versión barata de `getCourseTeachers`: omite a propósito la fuente de "quién
 * calificó las tareas", que abre hasta 12 tareas por curso y es demasiado cara para un
 * listado. Con la caché de participantes (TTL 6 h) esto cuesta ~2 s la primera vez y
 * prácticamente nada después.
 *
 * Devuelve un Map para que el llamador no tenga que volver a cruzar por id.
 */
export async function getTeachersByCourse(
  session: Session,
  courseIds: number[],
  opts: { concurrency?: number; deep?: boolean } = {},
): Promise<Map<number, string[]>> {
  const { concurrency = 6, deep = false } = opts;
  const entries = await mapLimit(courseIds, concurrency, async (courseId) => {
    const participants = await listCourseParticipants(session, courseId).catch(
      () => [] as Participant[],
    );
    const names = participants.filter((p) => isTeacherRole(p.role)).map((p) => p.name);
    return [courseId, [...new Set(names)]] as [number, string[]];
  });
  const result = new Map(entries);

  // Rescate de los cursos con "grupos separados": ahí Moodle oculta al docente del
  // listado de participantes, pero `getCourseTeachers` lo encuentra mirando quién
  // calificó las tareas. Cuesta ~3 s por curso, por eso es opcional.
  const missing = [...result].filter(([, names]) => names.length === 0).map(([id]) => id);
  if (deep && missing.length && shouldPayForDeepLookup(missing.length, courseIds.length)) {
    await mapLimit(missing, 3, async (courseId) => {
      const names = await getCourseTeachers(session, courseId).catch(() => [] as string[]);
      if (names.length) result.set(courseId, names);
    });
  }
  return result;
}

/**
 * ¿Vale la pena pagar la búsqueda cara para los cursos que quedaron sin docente?
 *
 * Contexto para decidir: la vía barata (participantes) es instantánea con caché tibia y
 * ~2 s en frío para todos los cursos juntos. La vía cara abre hasta 12 tareas por curso
 * para ver quién las calificó: ~3 s POR CURSO, en serie con concurrencia 3.
 *
 * En los cursos medidos aquí, 1 de 8 necesitaba el rescate (~3 s extra, aceptable). Pero
 * si un semestre usa "grupos separados" en casi todo, serían 8 cursos × 3 s ≈ 24 s de
 * espera en un comando que la gente espera instantáneo.
 *
 * TODO(tú): define la política. Algunas ideas, pero la decisión es tuya:
 *   - Siempre que falte alguno (cobertura máxima, riesgo de comandos lentos).
 *   - Sólo si faltan pocos en términos absolutos (p. ej. ≤ 2).
 *   - Sólo si es una minoría del total (p. ej. menos de la mitad), asumiendo que si
 *     faltan casi todos es que algo más está mal y no vale la pena insistir.
 *
 * @param missingCount cuántos cursos quedaron sin docente por la vía barata
 * @param totalCourses total de cursos consultados
 * @returns true si se debe intentar la búsqueda cara
 */
export function shouldPayForDeepLookup(missingCount: number, totalCourses: number): boolean {
  // TODO(tú): implementar. Por ahora, conservador: nunca paga de más.
  return false;
}

export async function getCourseTeachers(
  session: Session,
  courseId: number,
): Promise<string[]> {
  const [courses, participants] = await Promise.all([
    getEnrolledCourses(session).catch(() => []),
    listCourseParticipants(session, courseId).catch(() => [] as Participant[]),
  ]);
  const fromApi = courses.find((c) => c.id === courseId)?.contacts ?? [];
  const fromList = participants.filter((p) => isTeacherRole(p.role)).map((p) => p.name);

  // Tercera fuente (la que suele funcionar aquí): quién calificó las tareas del curso.
  let fromGrading: string[] = [];
  try {
    const state = await getCourseState(session, courseId);
    const assigns = state.modules.filter((m) => m.module === "assign" && m.url).slice(0, 12);
    const details = await mapLimit(assigns, 5, (m) =>
      getAssignDetail(session, m.url!).catch(() => null),
    );
    fromGrading = details
      .map((d) => d?.gradedBy)
      .filter((n): n is string => Boolean(n && n.length > 3));
  } catch {
    /* si falla, nos quedamos con las otras fuentes */
  }

  return [...new Set([...fromApi, ...fromList, ...fromGrading])];
}

export interface PersonCourse {
  /** Course id real de ESA persona (puede ser una sección distinta a la tuya). */
  courseId: number;
  subject: string;
  group: string | null;
  /** true si TÚ llevas exactamente ese curso (mismo course id). */
  shared: boolean;
  /** Último acceso a ESE curso (sólo disponible para los cursos que compartes). */
  lastAccess?: string | null;
}

export interface PersonMatch {
  userId: number;
  name: string;
  email: string | null;
  /** Rol detectado en su perfil ("Estudiante"/"Profesor"). */
  role: string | null;
  /** Acceso MÁS RECIENTE entre todos los cursos que comparten (no el más antiguo). */
  lastAccess: string | null;
  /** Segundos transcurridos desde ese acceso más reciente (Infinity si nunca). */
  lastSeenAgoSeconds: number;
  /** TODOS los cursos que la persona lleva (de su perfil), con flag `shared` por cada uno. */
  courses: PersonCourse[];
  /** Cuántos de esos cursos compartes con ella. */
  sharedCount: number;
}

/** Normaliza para comparar ignorando mayúsculas y acentos. */
const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

export interface FindPeopleOptions {
  concurrency?: number;
  /** Reporte de progreso: fase y avance, para mostrar una carga visual en el CLI. */
  onProgress?: (info: { phase: string; done: number; total: number; label?: string }) => void;
}

/**
 * Busca personas entre los participantes de TODOS tus cursos, por nombre o por correo. Para cada
 * coincidencia abre su PERFIL y extrae sus cursos reales (course id + grupo). Marca cuáles
 * compartes contigo por **course id exacto** — así nunca confunde tu sección con la suya (p. ej.
 * "Derecho GA" de la persona vs tu "Derecho GD"). Muestra qué cursos lleva y cuáles contigo.
 */
export async function findPeople(
  session: Session,
  query: string,
  opts: FindPeopleOptions = {},
): Promise<PersonMatch[]> {
  const { concurrency = 4, onProgress } = opts;
  const looksLikeEmail = /@/.test(query);
  const q = fold(query);

  const myCourses = await getEnrolledCourses(session);
  const myCourseIds = new Set(myCourses.map((c) => c.id));

  // 1) Localizar candidatos escaneando tus listas de participantes (con nombre + un curso de contexto).
  let scanned = 0;
  const perCourse = await mapLimit(myCourses, concurrency, async (c) => {
    const list = await listCourseParticipants(session, c.id).catch(() => [] as Participant[]);
    onProgress?.({ phase: "cursos", done: ++scanned, total: myCourses.length, label: c.fullname });
    return list.map((p) => ({ p, contextCourseId: c.id }));
  });

  // Agrupar por persona conservando el último acceso de CADA curso donde aparece.
  const byUser = new Map<
    number,
    { p: Participant; contextCourseId: number; access: Map<number, string | null> }
  >();
  for (const { p, contextCourseId } of perCourse.flat()) {
    const existing = byUser.get(p.userId);
    if (existing) {
      existing.access.set(contextCourseId, p.lastAccess);
    } else {
      byUser.set(p.userId, {
        p,
        contextCourseId,
        access: new Map([[contextCourseId, p.lastAccess]]),
      });
    }
  }

  const candidates = [...byUser.values()];
  const pool = looksLikeEmail
    ? candidates
    : candidates.filter(({ p }) => fold(p.name).includes(q));

  // 2) Para cada candidato, abrir su perfil y extraer sus cursos reales (id + grupo).
  let done = 0;
  const enriched = await mapLimit(pool, concurrency, async ({ p, contextCourseId, access }) => {
    const prof = await getPersonProfile(session, p.userId, contextCourseId, p.name).catch(() => null);
    onProgress?.({ phase: "perfiles", done: ++done, total: pool.length, label: p.name });

    const courses: PersonCourse[] = (prof?.courses ?? []).map((pc) => ({
      courseId: pc.courseId,
      subject: pc.subject,
      group: pc.group,
      shared: myCourseIds.has(pc.courseId),
      lastAccess: access.get(pc.courseId) ?? null,
    }));
    // Si el perfil no expuso cursos, al menos deja constancia del curso donde lo encontraste.
    if (courses.length === 0) {
      const c = myCourses.find((x) => x.id === contextCourseId);
      if (c) {
        const parsed = parseCourseName(c.fullname);
        courses.push({
          courseId: c.id,
          subject: parsed.subject,
          group: parsed.group,
          shared: true,
          lastAccess: access.get(c.id) ?? null,
        });
      }
    }
    courses.sort((a, b) => Number(b.shared) - Number(a.shared));

    // Último acceso MÁS RECIENTE entre todos los cursos compartidos (no el más antiguo).
    let bestSeconds = Infinity;
    let bestText: string | null = null;
    for (const text of access.values()) {
      const secs = relativeAccessToSeconds(text);
      if (secs < bestSeconds) {
        bestSeconds = secs;
        bestText = text;
      }
    }

    return {
      userId: p.userId,
      name: prof?.name || p.name,
      email: prof?.email ?? null,
      role: prof?.role ?? null,
      lastAccess: bestText,
      lastSeenAgoSeconds: bestSeconds,
      courses,
      sharedCount: courses.filter((x) => x.shared).length,
    } satisfies PersonMatch;
  });

  return enriched.filter((p) => fold(p.name).includes(q) || (p.email ?? "").toLowerCase().includes(q));
}
