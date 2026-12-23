import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

/**
 * Modo HTTP (Streamable HTTP) para usar el MCP como conector remoto, por ejemplo desde un
 * servidor propio publicado con Tailscale Funnel.
 *
 * Seguridad: escucha SÓLO en 127.0.0.1 (lo publica el proxy, p. ej. `tailscale funnel`) y sólo
 * responde en la ruta /mcp/<UCA_HTTP_TOKEN>. Quien conozca esa URL puede leer tu Campus Virtual:
 * trátala como una contraseña y cámbiala si se filtra. El token debe tener al menos 32 caracteres.
 */
export async function startHttpServer(buildServer: () => McpServer, port: number): Promise<void> {
  const token = process.env.UCA_HTTP_TOKEN?.trim() ?? "";
  if (token.length < 32) {
    throw new Error("UCA_HTTP_TOKEN debe tener al menos 32 caracteres (genera uno con `openssl rand -hex 32`).");
  }
  const expected = Buffer.from(`/mcp/${token}`);
  const sessions = new Map<string, StreamableHTTPServerTransport>();

  const authorized = (req: IncomingMessage): boolean => {
    const path = Buffer.from((req.url ?? "").split("?")[0]);
    return path.length === expected.length && timingSafeEqual(path, expected);
  };

  const readJson = (req: IncomingMessage): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > 4 * 1024 * 1024) {
          reject(new Error("Petición demasiado grande"));
          req.destroy();
        } else chunks.push(c);
      });
      req.on("end", () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined);
        } catch (err) {
          reject(err);
        }
      });
      req.on("error", reject);
    });

  const fail = (res: ServerResponse, status: number, message: string) => {
    if (res.headersSent) return;
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
  };

  const http = createServer(async (req, res) => {
    try {
      if (!authorized(req)) {
        res.writeHead(404).end();
        return;
      }
      const sessionId = req.headers["mcp-session-id"];
      const existing = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;

      if (req.method === "POST") {
        const body = await readJson(req);
        if (existing) {
          await existing.handleRequest(req, res, body);
          return;
        }
        if (!sessionId && isInitializeRequest(body)) {
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (id) => {
              sessions.set(id, transport);
            },
          });
          transport.onclose = () => {
            if (transport.sessionId) sessions.delete(transport.sessionId);
          };
          await buildServer().connect(transport);
          await transport.handleRequest(req, res, body);
          return;
        }
        // Sesión desconocida (p. ej. tras reiniciar el servicio): 404 hace que el cliente
        // abra una sesión nueva por su cuenta, como pide la especificación de MCP.
        fail(res, sessionId ? 404 : 400, "Sesión MCP no válida o caducada");
        return;
      }

      if ((req.method === "GET" || req.method === "DELETE") && existing) {
        await existing.handleRequest(req, res);
        return;
      }
      fail(res, sessionId ? 404 : 400, "Sesión MCP no válida o caducada");
    } catch (err) {
      process.stderr.write(`HTTP: ${(err as Error).message}\n`);
      fail(res, 500, "Error interno");
    }
  });

  await new Promise<void>((resolve) => http.listen(port, "127.0.0.1", resolve));
  process.stderr.write(`uca-campus-mcp escuchando en http://127.0.0.1:${port}/mcp/<token>\n`);
}
