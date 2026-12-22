/**
 * Curso académico como VALUE OBJECT. Todo lo que sabe el proyecto sobre "qué es un período" vive
 * aquí y es puro: sin red, sin disco, sin variables de entorno.
 *
 * En la Universidad de Cádiz el Campus Virtual monta un Moodle DISTINTO por curso académico, cada
 * uno en su propio host: https://av03-25-26.uca.es/moodle, https://av03-26-27.uca.es/moodle…
 * Cada uno tiene su cookie, su sesskey y sus cursos, así que el curso académico es una dimensión
 * de aislamiento y no un simple filtro de consulta.
 *
 * El identificador canónico es el mismo que usa el host: "26-27" (curso 2026-2027).
 *
 * Nota de nombres: el resto del código habla de "semestre" porque el proyecto original (Campus Virtual-MCP,
 * para la UNSA) trabajaba por semestres. Aquí un "semestre" es siempre un curso académico.
 */

/** Identificador canónico, siempre en la forma "26-27". */
export type SemesterId = string;

export interface SemesterParts {
  /** Año natural en que empieza el curso (2026 para el curso 2026-27). */
  startYear: number;
}

/**
 * Acepta las variantes que la gente escribe de verdad —"26-27", "2026-27", "2026/2027",
 * "2026-2027", "26/27", "2026"— y devuelve las partes canónicas. Un año suelto se toma como el
 * año en que EMPIEZA el curso.
 */
export function parseSemester(raw: string | null | undefined): SemesterParts | null {
  if (!raw) return null;
  const v = String(raw).trim();
  let m = /^(\d{2}|\d{4})\s*[-_/ ]\s*(\d{2}|\d{4})$/.exec(v);
  if (m) {
    const a = toFullYear(Number(m[1]));
    const b = toFullYear(Number(m[2]));
    if (b !== a + 1) return null;
    return valid(a);
  }
  m = /^(\d{4})$/.exec(v);
  if (m) return valid(Number(m[1]));
  return null;
}

function toFullYear(n: number): number {
  return n < 100 ? 2000 + n : n;
}

function valid(startYear: number): SemesterParts | null {
  return startYear >= 2000 && startYear <= 2098 ? { startYear } : null;
}

const two = (n: number) => String(n % 100).padStart(2, "0");

/** Normaliza a la forma canónica "26-27", o null si no es un curso reconocible. */
export function normalizeSemester(raw: string | null | undefined): SemesterId | null {
  const parts = parseSemester(raw);
  return parts ? formatSemesterId(parts) : null;
}

export function formatSemesterId({ startYear }: SemesterParts): SemesterId {
  return `${two(startYear)}-${two(startYear + 1)}`;
}

/** Etiqueta legible para la interfaz ("2026-27"). Nunca se usa como clave ni como ruta. */
export function formatSemesterLabel(id: SemesterId): string {
  const p = parseSemester(id);
  return p ? `${p.startYear}-${two(p.startYear + 1)}` : id;
}

export function isSemesterId(value: unknown): value is SemesterId {
  return typeof value === "string" && normalizeSemester(value) === value;
}

/** Orden cronológico: negativo si `a` es anterior. */
export function compareSemesters(a: SemesterId, b: SemesterId): number {
  const pa = parseSemester(a);
  const pb = parseSemester(b);
  if (!pa || !pb) return a.localeCompare(b);
  return pa.startYear - pb.startYear;
}

/** Ordena de más antiguo a más reciente (copia; no muta la entrada). */
export function sortSemesters(ids: SemesterId[]): SemesterId[] {
  return [...ids].sort(compareSemesters);
}

/** El más reciente de una lista, o null si está vacía. */
export function latestSemester(ids: SemesterId[]): SemesterId | null {
  return sortSemesters(ids).at(-1) ?? null;
}

export function nextSemester(id: SemesterId): SemesterId {
  const p = parseSemester(id);
  return p ? formatSemesterId({ startYear: p.startYear + 1 }) : id;
}

export function prevSemester(id: SemesterId): SemesterId {
  const p = parseSemester(id);
  return p ? formatSemesterId({ startYear: p.startYear - 1 }) : id;
}

/** Todos los cursos entre dos extremos, inclusive. */
export function semesterRange(from: SemesterId, to: SemesterId): SemesterId[] {
  const start = normalizeSemester(from);
  const end = normalizeSemester(to);
  if (!start || !end) return [];
  const [lo, hi] = compareSemesters(start, end) <= 0 ? [start, end] : [end, start];
  const out: SemesterId[] = [];
  let cur = lo;
  for (let i = 0; i < 100 && compareSemesters(cur, hi) <= 0; i++) {
    out.push(cur);
    cur = nextSemester(cur);
  }
  return out;
}

/**
 * Mes (1-12) en que la UCA abre el Moodle del curso nuevo. Es una constante de calendario
 * institucional: si cambia, se ajusta aquí y todo lo demás se recoloca solo.
 */
export const ACADEMIC_YEAR_START_MONTH = 9; // septiembre

/** Curso académico que le corresponde a una fecha (de septiembre a agosto). */
export function inferSemesterFromDate(date: Date = new Date()): SemesterId {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  return formatSemesterId({ startYear: month >= ACADEMIC_YEAR_START_MONTH ? year : year - 1 });
}

/**
 * Extrae el curso académico de cualquier URL del Campus ("https://av03-26-27.uca.es/moodle/my" →
 * "26-27"). Es la fuente MÁS fiable: la escribe el propio servidor tras el login.
 */
export function semesterFromUrl(url: string | null | undefined): SemesterId | null {
  if (!url) return null;
  const m = /^https?:\/\/[a-z0-9]+-(\d{2})-(\d{2})\.uca\.es(?:[/:]|$)/i.exec(url);
  return m ? normalizeSemester(`${m[1]}-${m[2]}`) : null;
}
