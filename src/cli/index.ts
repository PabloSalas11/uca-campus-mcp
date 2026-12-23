#!/usr/bin/env node
import { Command } from "commander";
import { writeFile } from "node:fs/promises";
import { withSession } from "../core/auth.js";
import { loginWithPlaywright } from "../core/login.js";
import { currentContext, markContextUsed, resolveContext, setDefaultContext } from "../core/context.js";
import { formatSemesterLabel, normalizeSemester } from "../core/semester.js";
import { isExpired, isValid, loadSession } from "../core/session.js";
import { getEnrolledCourses } from "../domain/courses.js";
import { getAllTasks, getCourseTasks, getUpcomingTasks } from "../domain/tasks.js";
import {
  downloadFile,
  listCourseMaterials,
  pullCourseFiles,
} from "../domain/resources.js";
import {
  convertLocalPdfToMarkdown,
  readResourceAsMarkdown,
  studyCourseMaterials,
} from "../domain/documents.js";
import { getAllGrades, getCourseGrades, type CourseGrades } from "../domain/grades.js";
import { getAssignDetail } from "../domain/assign.js";
import {
  findPeople,
  getCourseTeachers,
  getTeachersByCourse,
  getMyProfile,
  getPersonProfile,
  getPersonProfileAuto,
  listCourseParticipants,
} from "../domain/people.js";
import { fetchAulaPage } from "../domain/fetch.js";
import { checkChanges } from "../domain/watch.js";
import { cacheInfo, clearCache, setCacheEnabled, setCacheRefresh } from "../core/cache.js";
import { formatDate, relativeDue } from "./format.js";
import { parseCourseName } from "../core/coursename.js";
import { humanizeAgo } from "../core/dates.js";
import { formatTaskLine } from "./format.js";
import { banner, c, mark, progressBar, rule, statusLine, table } from "./ui.js";
import { MCP_SERVER_PATH, runSetup } from "./setup.js";
import { registerAulaCommands } from "./aula.js";
import { registerNotifyCommands } from "./notify.js";
import { registerSemesterCommands } from "./semester.js";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Versión leída del package.json del propio paquete (evita que se desincronice). */
function pkgVersion(): string {
  try {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
    return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const fmtDate = (e: number | null | undefined) =>
  e == null ? "—" : new Date(e * 1000).toLocaleString("es-PE");

const log = (msg: string) => process.stderr.write(msg + "\n");
const out = (msg = "") => process.stdout.write(msg + "\n");

const program = new Command();
program
  .name("ucacv")
  .description("CLI del Campus Virtual de la Universidad de Cádiz (Moodle): tareas, notas, cursos y materiales.")
  .version(pkgVersion())
  .option("--refresh", "Ignora la caché y trae datos frescos (reescribe la caché).")
  .option("--no-cache", "Desactiva la caché para este comando.")
  .option(
    "-s, --semester <id>",
    "Curso académico sobre el que operar (26-27, 2026-27). Por defecto, el activo.",
  )
  // El contexto de curso académico se fija ANTES de que corra ningún subcomando: a partir de aquí,
  // cualquier módulo que toque disco (sesión, caché, cursos, notas) resuelve sus rutas dentro
  // del período correcto sin que haya que pasárselo por parámetro. Ver core/context.ts.
  .hook("preAction", (thisCommand) => {
    const o = thisCommand.opts();
    if (o.cache === false) setCacheEnabled(false);
    if (o.refresh) setCacheRefresh(true);
    // Un --semester ilegible se rechaza en vez de ignorarse. La resolución del contexto lo
    // descarta en silencio a propósito —una tool MCP puede recibir cualquier cosa de un modelo—,
    // pero aquí lo escribió una persona: caer al curso académico activo ante un typo como "2026C" le
    // mostraría datos de otro período con toda naturalidad.
    if (o.semester && !normalizeSemester(o.semester)) {
      log(
        `${mark.err()} "${o.semester}" no es un curso académico válido. Se espera 26-27, 2026-27 o 2026II.`,
      );
      process.exit(1);
    }
    setDefaultContext(resolveContext(o.semester));
  });

const cache = program.command("cache").description("Gestiona la caché local (perfiles, cursos…).");
cache
  .command("clear")
  .description("Borra toda la caché.")
  .action(async () => {
    const n = await clearCache();
    out(`${mark.ok()} Caché borrada (${n} entrada(s)).`);
  });
cache
  .command("info")
  .description("Muestra el tamaño de la caché.")
  .action(async () => {
    const i = await cacheInfo();
    out(`${mark.info()} ${i.entries} entrada(s) · ${(i.bytes / 1024).toFixed(1)} KB`);
    out(`  ${c.dim(i.dir)}`);
  });

program
  .command("setup")
  .description("Configura el MCP en tus agentes (Claude Code, Antigravity, OpenCode…) e instala la skill.")
  .action(() => {
    const ctx = currentContext();
    out(banner("Configuración de ucacv", `curso académico ${formatSemesterLabel(ctx.id)}`));
    const results = runSetup(ctx.id);
    for (const r of results) {
      const icon = r.status === "ok" ? mark.ok() : r.status === "skip" ? c.gray("[-]") : mark.err();
      out(`  ${icon} ${r.label.padEnd(20)} ${c.dim(r.detail)}`);
    }
    const ok = results.filter((r) => r.status === "ok").length;
    out(`\n${mark.info()} ${ok} destino(s) configurado(s). Servidor MCP:`);
    out(`  ${c.gray(MCP_SERVER_PATH)}`);
    out(`\n${mark.arrow()} Siguiente paso: ${c.cyan("ucacv login")} y luego ${c.cyan("ucacv tasks --all")}`);
    out(c.dim("  Reinicia tus agentes para que carguen el servidor MCP."));
  });

program
  .command("login")
  .description("Inicia sesión con tu usuario de la UCA y guarda la sesión de Moodle.")
  .option(
    "-t, --terminal",
    "Sin ventana: pide usuario y contraseña aquí (para servidores sin pantalla). La contraseña no se guarda.",
  )
  .action(async (opts: { terminal?: boolean }) => {
    const noDisplay = process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
    if (opts.terminal || noDisplay) {
      if (!opts.terminal) log(c.dim("No hay pantalla: el login se hará sin ventana."));
      const credentials = await askCredentials();
      const session = await loginWithPlaywright({ headless: true, onStatus: log, credentials });
      markContextUsed();
      out(`${mark.ok()} Sesión guardada para ${c.cyan(formatSemesterLabel(currentContext().id))}.`);
      void session;
      return;
    }
    const session = await loginWithPlaywright({ headless: false, onStatus: log });
    markContextUsed();
    out(`${mark.ok()} Sesión guardada para ${c.cyan(formatSemesterLabel(currentContext().id))}.`);
    void session;
  });

program
  .command("keepalive")
  .description(
    "Mantiene viva la sesión: una petición ligera al Moodle y, si caducó, la renueva en segundo plano " +
      "con el SSO. Pensado para ejecutarse cada pocos minutos (systemd timer o cron).",
  )
  .action(async () => {
    const { postAjax } = await import("../core/moodleClient.js");
    await withSession((s) => postAjax(s, "core_session_touch", {}), { mode: "headless-only" });
    out(`${mark.ok()} Sesión viva (${formatSemesterLabel(currentContext().id)}) · ${new Date().toLocaleString("es-ES")}`);
  });

/** Pide usuario y contraseña de la UCA por la terminal, sin mostrar la contraseña. */
async function askCredentials(): Promise<{ username: string; password: string }> {
  const { createInterface } = await import("node:readline");
  const ask = (question: string, hidden: boolean) =>
    new Promise<string>((resolve) => {
      const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
      if (hidden) {
        const write = (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput;
        (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (str: string) => {
          if (str.startsWith(question)) write.call(rl, question);
        };
      }
      rl.question(question, (answer) => {
        rl.close();
        if (hidden) process.stderr.write("\n");
        resolve(answer.trim());
      });
    });
  const username = await ask("Usuario de la UCA: ", false);
  const password = await ask("Contraseña (no se muestra ni se guarda): ", true);
  if (!username || !password) throw new Error("Hacen falta usuario y contraseña.");
  return { username, password };
}

program
  .command("status")
  .description("Muestra el estado de la sesión y el curso académico.")
  .action(async () => {
    const ctx = currentContext();
    const s = await loadSession();
    out(banner("Campus Virtual", `curso académico ${formatSemesterLabel(ctx.id)}`));
    if (!s) {
      out(`${mark.warn()} Sin sesión para ${formatSemesterLabel(ctx.id)}. Ejecuta ${c.cyan("ucacv login")}.`);
      out(`  ${c.dim("otros cursos académicos:")} ${c.cyan("ucacv semester list")}`);
      return;
    }
    const estado = isValid(s)
      ? c.green("válida")
      : isExpired(s)
        ? c.yellow("caducada")
        : c.red("incompleta");
    out(`${mark.info()} sitio:     ${s.siteUrl}`);
    out(`${mark.info()} capturada: ${new Date(s.capturedAt).toLocaleString("es-PE")}`);
    out(`${mark.info()} estado:    ${estado}`);
  });

program
  .command("whoami")
  .description("Muestra tu propio perfil (nombre, correo, id) y el estado de la sesión.")
  .action(async () => {
    await withSession(
      async (session) => {
        const me = await getMyProfile(session);
        out(banner("Yo", me.name));
        out(`  ${c.dim("correo:")}   ${me.email ? c.cyan(me.email) : c.gray("—")}`);
        out(`  ${c.dim("id:")}       ${me.userId ?? "—"}`);
        out(`  ${c.dim("sitio:")}    ${session.siteUrl}`);
        out(`  ${c.dim("curso académico:")} ${formatSemesterLabel(currentContext().id)}`);
      },
      { login: { onStatus: log } },
    );
  });

program
  .command("watch")
  .description("Detecta qué cambió desde la última revisión: tareas nuevas/ocultas, notas, entregas.")
  .option("--no-save", "No actualizar la línea base (sólo mostrar cambios).")
  .option("--json", "Salida en JSON.")
  .action(async (opts) => {
    // Para detectar cambios reales hay que mirar datos frescos, no la caché.
    setCacheRefresh(true);
    await withSession(
      async (session) => {
        const status = statusLine();
        status.set("revisando tareas y notas…");
        const { changes, previousAt } = await checkChanges(session, { save: opts.save });
        status.done();
        if (opts.json) return out(JSON.stringify({ changes, previousAt }, null, 2));

        out(banner("Novedades", previousAt ? `desde ${formatDate(Math.floor(previousAt / 1000))}` : "primera revisión"));
        if (!previousAt) {
          out(`${mark.info()} Línea base guardada. Vuelve a correr ${c.cyan("ucacv watch")} más tarde para ver novedades.`);
          return;
        }
        if (!changes || !changes.hasChanges) {
          out(`${mark.ok()} Sin novedades desde la última revisión.`);
          return;
        }
        if (changes.newTasks.length) {
          out(`\n${rule("tareas nuevas")}`);
          for (const t of changes.newTasks) {
            const flag = t.hidden ? c.yellow("OCULTA") : c.dim("timeline");
            const pend = t.submission === "not-submitted" ? c.boldRed(" · SIN ENTREGAR") : "";
            out(`  ${c.boldGreen("+")} ${t.name} ${c.gray("[")}${flag}${c.gray("]")}${pend}`);
            out(`    ${c.dim(t.courseName)}  ${t.dueDate ? c.dim(`entrega ${formatDate(t.dueDate)} (${relativeDue(t.dueDate)})`) : ""}`);
          }
        }
        if (changes.newGrades.length) {
          out(`\n${rule("notas publicadas")}`);
          for (const g of changes.newGrades) out(`  ${c.cyan("★")} ${g.item}: ${c.bold(g.grade ?? "")}  ${c.dim(g.courseName)}`);
        }
        if (changes.gradeChanges.length) {
          out(`\n${rule("notas modificadas")}`);
          for (const g of changes.gradeChanges) out(`  ${c.cyan("~")} ${g.grade.item}: ${g.from} → ${c.bold(g.to ?? "")}  ${c.dim(g.grade.courseName)}`);
        }
        if (changes.submissionChanges.length) {
          out(`\n${rule("cambios de entrega")}`);
          for (const s of changes.submissionChanges) out(`  ${c.blue("»")} ${s.task.name}: ${s.from} → ${s.to}`);
        }
        if (changes.dueDateChanges.length) {
          out(`\n${rule("fechas cambiadas")}`);
          for (const d of changes.dueDateChanges) out(`  ${c.yellow("!")} ${d.task.name}: ${formatDate(d.from)} → ${c.bold(formatDate(d.to))}`);
        }
      },
      { login: { onStatus: log } },
    );
  });

program
  .command("tasks")
  .description("Lista tus tareas. Por defecto las próximas del timeline.")
  .option("--all", "Barre todos los cursos para incluir tareas ocultas.")
  .option("--hidden", "Muestra sólo las tareas ocultas (implica --all).")
  .option("--fast", "No scrapear el estado de entrega (más rápido).")
  .option("--json", "Salida en JSON.")
  .action(async (opts) => {
    await withSession(
      async (session) => {
        if (opts.all || opts.hidden) {
          const { tasks, scanErrors } = await getAllTasks(session, { enrich: !opts.fast });
          const list = opts.hidden ? tasks.filter((t) => t.hidden) : tasks;
          if (opts.json) return out(JSON.stringify({ tasks: list, scanErrors }, null, 2));
          const pending = list.filter((t) => t.submission === "not-submitted");
          out(banner("Tareas", `${list.length} en total${opts.hidden ? " · ocultas" : ""}`));
          if (pending.length) out(`${mark.err()} ${c.boldRed(`${pending.length} SIN ENTREGAR`)} ${c.dim("(orden por urgencia)")}`);
          else if (list.every((t) => t.submission === "unknown")) out(`${mark.info()} ${c.dim("estado no consultado (--fast)")}`);
          else out(`${mark.ok()} nada pendiente por entregar.`);
          out();
          for (const t of list) out(formatTaskLine(t) + "\n");
          if (scanErrors.length) {
            log(c.yellow(`\n${scanErrors.length} curso(s) no se pudieron barrer:`));
            for (const e of scanErrors) log(`  ${mark.bullet()} ${e.courseName}: ${e.reason}`);
          }
        } else {
          const list = await getUpcomingTasks(session);
          if (opts.json) return out(JSON.stringify(list, null, 2));
          out(banner("Tareas próximas", `${list.length} en el timeline`));
          out();
          for (const t of list) out(formatTaskLine(t) + "\n");
          log(c.dim(`Sugerencia: ${c.cyan("ucacv tasks --all")} incluye las tareas ocultas.`));
        }
      },
      { mode: "interactive", login: { onStatus: log } },
    );
  });

program
  .command("task <cmid>")
  .description("Detalle completo de una tarea: consigna, fechas, adjuntos y estado de entrega.")
  .option("--json", "Salida en JSON.")
  .action(async (cmid, opts) => {
    await withSession(
      async (session) => {
        const url = `${session.siteUrl}/mod/assign/view.php?id=${cmid}`;
        const d = await getAssignDetail(session, url);
        if (opts.json) return out(JSON.stringify(d, null, 2));
        out(banner("Detalle de tarea", `cmid ${cmid}`));
        out(`  ${c.dim("estado:")}   ${d.submission === "not-submitted" ? c.boldRed("SIN ENTREGAR") : c.green(d.submission)}`);
        out(`  ${c.dim("apertura:")} ${fmtDate(d.openDate)}`);
        out(`  ${c.dim("cierre:")}   ${c.bold(fmtDate(d.closeDate))}`);
        if (d.grade) out(`  ${c.dim("nota:")}     ${d.grade}${d.gradedBy ? c.dim(` (por ${d.gradedBy})`) : ""}`);
        if (d.timeRemaining) out(`  ${c.dim("resta:")}    ${d.timeRemaining}`);
        if (d.dateConflict) {
          out("");
          out(`${mark.err()} ${c.boldRed("CONFLICTO DE FECHAS")}`);
          out(`  La consigna menciona: ${d.datesInDescription.map((x) => c.yellow(x.text)).join(", ")}`);
          out(`  pero Moodle cierra el ${c.bold(fmtDate(d.closeDate))}. ${c.dim("Confirma con el docente.")}`);
        }
        if (d.description) {
          out("\n" + rule("consigna"));
          out("  " + d.description.slice(0, 1200));
        }
        if (d.attachments.length) {
          out("\n" + rule("adjuntos de la consigna"));
          for (const a of d.attachments) out(`  ${mark.bullet()} ${a.filename}\n    ${c.gray(a.url)}`);
        }
      },
      { login: { onStatus: log } },
    );
  });

program
  .command("people <courseId>")
  .description("Participantes del curso, con su correo (recorre todas las páginas).")
  .option("--no-email", "No resolver los correos (más rápido).")
  .option("--json", "Salida en JSON.")
  .action(async (courseId, opts) => {
    await withSession(
      async (session) => {
        const withEmail = opts.email !== false; // commander: --no-email ⇒ opts.email === false
        const status = statusLine();
        const ppl = await listCourseParticipants(session, Number(courseId), {
          withEmail,
          onProgress: ({ phase, done, total, label }) =>
            status.set(`${phase} ${done}/${total} ${c.dim((label ?? "").slice(0, 34))}`),
        });
        status.done();
        if (opts.json) return out(JSON.stringify(ppl, null, 2));
        out(banner("Participantes", `${ppl.length} · curso ${courseId}`));
        out(
          table(
            [
              { header: "nombre" },
              { header: "rol", color: c.dim },
              { header: "grupo", color: c.dim },
              { header: "último acceso", color: c.dim },
              ...(withEmail ? [{ header: "correo", color: c.cyan }] : []),
            ],
            ppl.map((p) => [
              p.name,
              p.role ?? "—",
              p.group ?? "—",
              p.lastAccess ?? "—",
              ...(withEmail ? [p.email ?? "—"] : []),
            ]),
          ),
        );
      },
      { login: { onStatus: log } },
    );
  });

program
  .command("person <query>")
  .description("Busca una persona en tus cursos por nombre o correo.")
  .option("--json", "Salida en JSON.")
  .action(async (query, opts) => {
    await withSession(
      async (session) => {
        const status = statusLine();
        const found = await findPeople(session, query, {
          onProgress: ({ phase, done, total, label }) =>
            status.set(`${phase} ${done}/${total} ${c.dim((label ?? "").slice(0, 38))}`),
        });
        status.done();
        if (opts.json) return out(JSON.stringify(found, null, 2));
        out(banner("Personas", `"${query}" · ${found.length} resultado(s)`));
        for (const p of found) {
          out(`\n${mark.arrow()} ${c.bold(p.name)}`);
          out(`  ${c.dim("correo:")}        ${p.email ? c.cyan(p.email) : c.gray("no visible")}`);
          out(
            `  ${c.dim("visto:")}         ${p.lastAccess ?? c.gray("—")}` +
              ` ${c.dim(`(${humanizeAgo(p.lastSeenAgoSeconds)}, lo más reciente)`)}`,
          );
          out(
            `  ${c.dim("cursos:")}        ${c.bold(String(p.courses.length))} en total · ` +
              `${c.green(String(p.sharedCount))} contigo`,
          );
          for (const cr of p.courses) {
            const grp = cr.group ? c.dim(` · ${cr.group}`) : "";
            const flag = cr.shared ? c.green("✓ contigo") : c.gray("· su curso");
            const acc = cr.shared && cr.lastAccess ? c.dim(`  visto ${cr.lastAccess}`) : "";
            out(`    ${cr.shared ? c.green("●") : c.gray("○")} ${cr.subject}${grp}  ${flag}${acc}`);
          }
        }
      },
      { login: { onStatus: log } },
    );
  });

program
  .command("profile [userId]")
  .description(
    "Perfil de un usuario por id: nombre, correo, rol y cursos (sirve para docentes).",
  )
  .option("--course <id>", "Curso de contexto conocido (salta la búsqueda automática).")
  .option("--json", "Salida en JSON.")
  .action(async (userId, opts) => {
    // --- Single userId (existente) ---
    if (!userId) {
      log(`${mark.err()} Especifica un userId.`);
      return;
    }
    await withSession(
      async (session) => {
        let prof;
        if (opts.course) {
          prof = await getPersonProfile(session, Number(userId), Number(opts.course));
        } else {
          const status = statusLine();
          status.set("buscando un curso en común…");
          try {
            prof = await getPersonProfileAuto(session, Number(userId));
          } finally {
            status.done();
          }
        }
        if (opts.json) return out(JSON.stringify(prof, null, 2));
        out(banner("Perfil", prof.name));
        out(`  ${c.dim("id:")}     ${prof.userId}`);
        out(`  ${c.dim("correo:")} ${prof.email ? c.cyan(prof.email) : c.gray("no visible")}`);
        if (prof.role) {
          const isTeacher = /profesor|docente|teacher/i.test(prof.role);
          out(`  ${c.dim("rol:")}    ${isTeacher ? c.boldYellow(prof.role) : prof.role}`);
        }
        out(`  ${c.dim("zona:")}   ${prof.timezone ?? "—"}`);
        if (prof.lastAccessAt) out(`  ${c.dim("visto:")}  ${prof.lastAccessAt}`);
        out(`  ${c.dim("cursos:")} ${c.bold(String(prof.courses.length))}`);
        for (const cr of prof.courses) {
          out(`    ${mark.bullet()} ${cr.subject}${cr.group ? c.dim(` · ${cr.group}`) : ""} ${c.gray(`(id ${cr.courseId})`)}`);
        }
        if (!prof.courses.length) {
          log(c.dim("  (sin cursos visibles; prueba --course <id de un curso que compartas>)"));
        }
      },
      { login: { onStatus: log } },
    );
  });

program
  .command("fetch <url>")
  .description("Descarga cualquier página del aula con tu sesión (explorar por URL, cambiar ids…).")
  .option("--format <f>", "text | html | links", "text")
  .option("--max <n>", "Máximo de caracteres.", "20000")
  .action(async (url, opts) => {
    await withSession(
      async (session) => {
        const r = await fetchAulaPage(session, url, opts.format, Number(opts.max));
        log(c.dim(`# ${r.finalUrl} (${r.status})`));
        if (opts.format === "links" && r.links) {
          for (const l of r.links) out(`${c.cyan(l.href)}  ${c.dim(l.text)}`);
        } else {
          out(r.content);
        }
      },
      { login: { onStatus: log } },
    );
  });

program
  .command("teachers <courseId>")
  .description("Docentes del curso (deducidos de contactos y de quién califica).")
  .action(async (courseId) => {
    await withSession(
      async (session) => {
        const t = await getCourseTeachers(session, Number(courseId));
        out(banner("Docentes", `curso ${courseId}`));
        if (!t.length) out(`${mark.warn()} No se pudo identificar docentes (el aula no los expone).`);
        for (const n of t) out(`  ${mark.bullet()} ${n}`);
      },
      { login: { onStatus: log } },
    );
  });

program
  .command("grades [courseId]")
  .description("Muestra tus calificaciones. Sin curso: resumen de todos; con curso: detalle.")
  .option("--json", "Salida en JSON.")
  .action(async (courseId, opts) => {
    await withSession(
      async (session) => {
        if (courseId) {
          const g = await getCourseGrades(session, Number(courseId));
          if (opts.json) return out(JSON.stringify(g, null, 2));
          renderCourseGrades(g);
        } else {
          const all = await getAllGrades(session);
          if (opts.json) return out(JSON.stringify(all, null, 2));
          renderGradesSummary(all);
        }
      },
      { login: { onStatus: log } },
    );
  });

program
  .command("courses")
  .description("Lista tus cursos matriculados.")
  .option("--json", "Salida en JSON.")
  .action(async (opts) => {
    await withSession(
      async (session) => {
        const courses = await getEnrolledCourses(session);

        // `contacts` (del web service de Moodle) llega vacío en esta instalación, así
        // que la columna "docente(s)" salía siempre "—". Los docentes SÍ están en el
        // listado de participantes, con rol "Profesor": esa es la fuente real.
        const status = statusLine();
        status.set("resolviendo docentes…");
        const teachers = await getTeachersByCourse(
          session,
          courses.map((cr) => cr.id),
          { deep: true },
        ).catch(() => new Map<number, string[]>());
        status.done();

        const withTeachers = courses.map((cr) => ({
          ...cr,
          teachers: cr.contacts.length ? cr.contacts : (teachers.get(cr.id) ?? []),
        }));

        if (opts.json) return out(JSON.stringify(withTeachers, null, 2));
        out(banner("Cursos", `${courses.length} matriculados`));
        out(
          table(
            [
              { header: "id", align: "right", color: c.dim },
              { header: "curso" },
              { header: "grupo", color: c.dim },
              { header: "docente(s)", color: c.dim },
            ],
            withTeachers.map((cr) => {
              const parsed = parseCourseName(cr.fullname);
              return [
                String(cr.id),
                parsed.subject,
                parsed.group ?? "—",
                cr.teachers.join(", ") || "—",
              ];
            }),
          ),
        );
        // "Grupos separados": Moodle sólo muestra participantes de tu propio grupo, así
        // que en esos cursos el docente no aparece por más que se parsee bien.
        if (withTeachers.some((cr) => cr.teachers.length === 0)) {
          out(
            c.dim(
              `\n  Algún curso sin docente: suele ser por "grupos separados" (Moodle te oculta` +
                ` a quien no está en tu grupo). Prueba \`ucacv teachers <id>\`, que además mira` +
                ` quién calificó las tareas.`,
            ),
          );
        }
      },
      { login: { onStatus: log } },
    );
  });

const course = program.command("course").description("Operaciones sobre un curso.");

course
  .command("tasks <courseId>")
  .description("Tareas de un curso (incluye ocultas).")
  .option("--fast", "No scrapear el estado de entrega.")
  .option("--json", "Salida en JSON.")
  .action(async (courseId, opts) => {
    await withSession(
      async (session) => {
        const list = await getCourseTasks(session, Number(courseId), "", { enrich: !opts.fast });
        if (opts.json) return out(JSON.stringify(list, null, 2));
        out(banner("Tareas del curso", `${list.length} · curso ${courseId}`));
        out();
        for (const t of list) out(formatTaskLine(t) + "\n");
      },
      { login: { onStatus: log } },
    );
  });

program
  .command("materials <courseId>")
  .description("Lista los materiales de un curso, agrupados por unidad/sección.")
  .option("--section <texto>", "Filtra por unidad/sección (subcadena).")
  .option("--json", "Salida en JSON.")
  .action(async (courseId, opts) => {
    await withSession(
      async (session) => {
        const mats = await listCourseMaterials(session, Number(courseId), { section: opts.section });
        if (opts.json) return out(JSON.stringify(mats, null, 2));
        out(banner("Materiales", `${mats.length} archivo(s) · curso ${courseId}`));
        const bySection = new Map<string, typeof mats>();
        for (const m of mats) {
          const key = m.section || "(sin sección)";
          (bySection.get(key) ?? bySection.set(key, []).get(key)!).push(m);
        }
        for (const [section, items] of bySection) {
          out("\n" + rule(section));
          for (const m of items) {
            const tag = m.folder ? c.dim(`[${m.folder}] `) : "";
            out(`  ${mark.bullet()} ${tag}${m.filename}`);
            out(`    ${c.gray(m.url)}`);
          }
        }
      },
      { login: { onStatus: log } },
    );
  });

program
  .command("study <courseId>")
  .description("Descarga los materiales de un curso y convierte los PDFs a Markdown para estudiar.")
  .option("--dest <dir>", "Directorio destino.", "./materiales")
  .option("--section <texto>", "Sólo una unidad/sección (subcadena).")
  .action(async (courseId, opts) => {
    await withSession(
      async (session) => {
        const dest = `${opts.dest}/curso-${courseId}`;
        out(banner("Preparar para estudiar", `curso ${courseId}${opts.section ? ` · ${opts.section}` : ""}`));
        const bar = progressBar(1, "  descargando");
        const items = await studyCourseMaterials(session, Number(courseId), dest, {
          section: opts.section,
          onProgress: (done, total, name) => bar.update(done, name.slice(0, 30)),
        });
        bar.done();
        const md = items.filter((i) => i.kind === "markdown").length;
        const files = items.filter((i) => i.kind === "file").length;
        const errs = items.filter((i) => i.kind === "error").length;
        out(`${mark.ok()} ${c.bold(String(md))} PDF→Markdown · ${files} otros · ${errs ? c.red(`${errs} error(es)`) : "0 errores"}`);
        out(`  ${c.dim("destino:")} ${dest}`);
      },
      { login: { onStatus: log } },
    );
  });

program
  .command("read <url>")
  .description("Lee un recurso (PDF/texto) y muestra su contenido como Markdown para analizar.")
  .option("--out <file>", "Guarda el Markdown en un archivo en vez de imprimirlo.")
  .option("--max <n>", "Máximo de caracteres.", "24000")
  .action(async (url, opts) => {
    await withSession(
      async (session) => {
        const r = await readResourceAsMarkdown(session, url, Number(opts.max));
        if (r.markdown == null) return log(`${mark.warn()} ${r.note}`);
        if (opts.out) {
          await writeFile(opts.out, r.markdown, "utf8");
          out(`${mark.ok()} ${r.filename} (${r.kind}, ${r.pages ?? "?"} pág) → ${opts.out}`);
        } else {
          log(c.dim(`# ${r.filename} (${r.kind}${r.pages ? `, ${r.pages} pág` : ""})\n`));
          out(r.markdown);
        }
      },
      { login: { onStatus: log } },
    );
  });

program
  .command("md <pdfPath>")
  .description("Convierte un PDF local a Markdown.")
  .option("--out <file>", "Guarda el Markdown en un archivo.")
  .option("--max <n>", "Máximo de caracteres (0 = sin límite).", "0")
  .action(async (pdfPath, opts) => {
    const r = await convertLocalPdfToMarkdown(pdfPath, opts.out, Number(opts.max));
    if (r.savedTo) out(`${mark.ok()} ${r.pages} pág, ${r.totalChars} chars → ${r.savedTo}`);
    else out(r.markdown);
  });

program
  .command("download <url> <dest>")
  .description("Descarga un archivo por su URL a la ruta destino.")
  .action(async (url, dest) => {
    await withSession(
      async (session) => {
        const r = await downloadFile(session, url, dest);
        out(`${mark.ok()} ${r.bytes} bytes → ${r.path}`);
      },
      { login: { onStatus: log } },
    );
  });

program
  .command("pull <courseId>")
  .description("Descarga todos los materiales de un curso (expande carpetas).")
  .option("--dest <dir>", "Directorio destino.", "./descargas")
  .option("--section <texto>", "Sólo una unidad/sección (subcadena).")
  .action(async (courseId, opts) => {
    await withSession(
      async (session) => {
        out(banner("Descargar materiales", `curso ${courseId}`));
        const bar = progressBar(1, "  descargando");
        const results = await pullCourseFiles(session, Number(courseId), opts.dest, {
          section: opts.section,
          onProgress: (done, total, name) => bar.update(done, name.slice(0, 30)),
        });
        bar.done();
        out(`${mark.ok()} ${c.bold(String(results.length))} archivo(s) → ${opts.dest}`);
      },
      { login: { onStatus: log } },
    );
  });

// --- Renderers de notas ---

function gradeColor(grade: string | null, range: string | null): (s: string) => string {
  if (!grade) return c.gray;
  const val = parseFloat(grade.replace(",", "."));
  const max = range ? parseFloat((range.split(/[–-]/)[1] ?? "20").replace(",", ".")) : 20;
  if (isNaN(val)) return c.reset;
  const ratio = val / (max || 20);
  return ratio >= 0.7 ? c.green : ratio >= 0.55 ? c.yellow : c.boldRed;
}

function renderCourseGrades(g: CourseGrades): void {
  out(banner("Calificaciones", g.courseName || `curso ${g.courseId}`));
  const rows = g.items
    .filter((i) => !i.isTotal)
    .map((i) => [
      i.name,
      gradeColor(i.grade, i.range)(i.grade ?? "—"),
      c.dim(i.range ?? "—"),
      c.dim(i.percentage ?? "—"),
    ]);
  out(
    table(
      [
        { header: "ítem" },
        { header: "nota", align: "right" },
        { header: "rango", align: "right" },
        { header: "%", align: "right" },
      ],
      rows,
    ),
  );
  if (g.total) out(`\n  ${c.bold("Total del curso:")} ${gradeColor(g.total, "0-20")(g.total)} ${c.dim(g.totalPercentage ?? "")}`);
}

function renderGradesSummary(all: CourseGrades[]): void {
  out(banner("Resumen de calificaciones", `${all.length} cursos`));
  const rows = all.map((g) => {
    const pend = g.items.filter((i) => !i.isTotal && !i.grade).length;
    return [
      g.courseName.slice(0, 42),
      g.total ? gradeColor(g.total, "0-20")(g.total) : c.gray("—"),
      pend ? c.yellow(`${pend} pend.`) : c.green("al día"),
    ];
  });
  out(
    table(
      [{ header: "curso" }, { header: "total", align: "right" }, { header: "por calificar" }],
      rows,
    ),
  );
  log(c.dim(`\nDetalle de un curso: ${c.cyan("ucacv grades <courseId>")}`));
}

registerSemesterCommands(program);
registerAulaCommands(program);
registerNotifyCommands(program);


program
  .parseAsync(process.argv)
  .catch((err) => {
    log(`${mark.err()} ${err?.message ?? err}`);
    process.exitCode = 1;
  });
