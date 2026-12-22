import type { Command } from "commander";
import { withSession } from "../core/auth.js";
import {
  addDashboardBlock,
  getDashboardState,
  listAddableBlocks,
  removeDashboardBlock,
} from "../domain/dashboard.js";
import { banner, c, mark, statusLine, table } from "./ui.js";

const out = (msg = "") => process.stdout.write(msg + "\n");
const log = (msg: string) => process.stderr.write(msg + "\n");

export function registerAulaCommands(program: Command): void {
  const dash = program
    .command("dashboard")
    .description("Bloques del Dashboard: qué información renderiza el aula en /my/.");

  dash
    .command("list", { isDefault: true })
    .alias("ls")
    .description("Bloques puestos ahora mismo y cuáles se pueden añadir.")
    .option("--json", "Salida en JSON.")
    .option("--disponibles", "Consultar también el catálogo de bloques añadibles.")
    .action(async (opts: { json?: boolean; disponibles?: boolean }) => {
      await withSession(
        async (session) => {
          const state = await getDashboardState(session);
          const addable = opts.disponibles ? await listAddableBlocks(session) : null;
          if (opts.json) {
            out(JSON.stringify({ ...state, addable }, null, 2));
            return;
          }
          out(banner("Dashboard", `${state.blocks.length} bloques`));
          out(
            table(
              [{ header: "Bloque" }, { header: "Título", color: c.dim }, { header: "inst.", color: c.dim }],
              state.blocks.map((b) => [b.name, b.title || "—", String(b.instanceId)]),
            ),
          );
          if (addable) {
            out(`\n${c.dim("añadibles:")}`);
            out(
              table(
                [{ header: "Bloque" }, { header: "Título", color: c.dim }],
                addable.map((b) => [b.name, b.title || "—"]),
              ),
            );
            out(`\n${mark.arrow()} ${c.cyan("ucacv dashboard add <bloque>")}`);
          } else {
            out(`\n${mark.arrow()} ${c.cyan("ucacv dashboard list --disponibles")} para ver qué más se puede añadir.`);
          }
        },
        { login: { onStatus: log } },
      );
    });

  dash
    .command("add <bloque>")
    .description("Añade un bloque al Dashboard (p.ej. online_users, completion_progress).")
    .action(async (bloque: string) => {
      await withSession(
        async (session) => {
          const r = await addDashboardBlock(session, bloque);
          out(`${r.changed ? mark.ok() : mark.warn()} ${r.reason}`);
          out(c.dim(`  bloques: ${r.blocks.map((b) => b.name).join(", ")}`));
        },
        { login: { onStatus: log } },
      );
    });

  dash
    .command("remove <bloque>")
    .alias("rm")
    .description("Quita un bloque del Dashboard.")
    .action(async (bloque: string) => {
      await withSession(
        async (session) => {
          const r = await removeDashboardBlock(session, bloque);
          out(`${r.changed ? mark.ok() : mark.warn()} ${r.reason}`);
          out(c.dim(`  bloques: ${r.blocks.map((b) => b.name).join(", ")}`));
        },
        { login: { onStatus: log } },
      );
    });
}
