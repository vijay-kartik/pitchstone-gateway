import type { Server } from "node:http";
import type { Socket } from "node:net";
import type { Express } from "express";
import { createProxyMiddleware } from "http-proxy-middleware";
import { isValidApiKey } from "./middleware/auth.js";
import { routes } from "./routes.js";

interface MountedRoute {
  prefix: string;
  upgrade: (req: import("node:http").IncomingMessage, socket: Socket, head: Buffer) => void;
}

const mountedRoutes: MountedRoute[] = [];

export function mountProxies(app: Express): void {
  for (const route of routes) {
    const handler = createProxyMiddleware({
      target: route.target,
      changeOrigin: true,
      pathRewrite: { [`^${route.prefix}`]: "" },
      on: {
        proxyReq: (proxyReq) => {
          const extraHeaders = route.injectHeaders?.() ?? {};
          for (const [key, value] of Object.entries(extraHeaders)) {
            proxyReq.setHeader(key, value);
          }
        },
      },
    });

    app.use(route.prefix, handler);

    if (handler.upgrade) {
      mountedRoutes.push({ prefix: route.prefix, upgrade: handler.upgrade });
    }
  }
}

/**
 * WebSocket upgrade requests are handled directly on the raw http.Server and
 * never pass through Express middleware, so apiKeyAuth() never sees them.
 * OpenClaw's control plane (dashboard, device pairing, live sessions) is
 * WebSocket-based, so this has to re-check auth before proxying the upgrade.
 */
export function mountUpgrades(server: Server): void {
  server.on("upgrade", (req, socket, head) => {
    const match = mountedRoutes.find((route) => req.url?.startsWith(route.prefix));

    if (!match || !isValidApiKey(req.headers)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    match.upgrade(req, socket as Socket, head);
  });
}
