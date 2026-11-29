import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/** Optional extra route: returns true when it handled the request. */
export type RouteHandler = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;

export interface AppOptions {
  routes?: readonly RouteHandler[];
}

export function createApp(options: AppOptions = {}): Server {
  const routes = options.routes ?? [];
  return createServer((req, res) => {
    void (async () => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      for (const route of routes) {
        if (await route(req, res)) return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    });
  });
}
