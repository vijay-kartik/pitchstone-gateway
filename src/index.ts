import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { pinoHttp } from "pino-http";
import { config } from "./config.js";
import { apiKeyAuth } from "./middleware/auth.js";
import { mountProxies, mountUpgrades } from "./proxy.js";
import { registerAgentRoute } from "./agent.js";
import { registerTransactionsRoutes } from "./transactions.js";

const app = express();

app.disable("x-powered-by");
app.use(helmet());
app.use(pinoHttp({ level: config.LOG_LEVEL }));

// Health check stays unauthenticated so Tailscale/monitoring can probe liveness
// without a key, but it reveals no upstream details.
app.get("/healthz", (_req, res) => {
  res.json({ status: "ok" });
});

app.use(
  rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: true,
    legacyHeaders: false,
  }),
);

app.use(apiKeyAuth);

registerAgentRoute(app);
registerTransactionsRoutes(app);
mountProxies(app);

app.use((_req, res) => {
  res.status(404).json({ error: "not found" });
});

// Express 5 forwards rejected async handler promises here automatically.
app.use((err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  req.log?.error({ err }, "unhandled request error");
  res.status(500).json({ error: "internal error" });
});

const server = app.listen(config.GATEWAY_PORT, config.GATEWAY_BIND, () => {
  console.log(`Gateway listening on http://${config.GATEWAY_BIND}:${config.GATEWAY_PORT}`);
});

mountUpgrades(server);
