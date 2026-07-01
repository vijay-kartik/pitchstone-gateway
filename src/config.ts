import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import { z } from "zod";

// Resolve .env relative to this file rather than process.cwd() — launchd
// runs this without a working directory set to the project root.
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(projectRoot, ".env"), quiet: true });

const envSchema = z.object({
  GATEWAY_PORT: z.coerce.number().int().positive().default(8080),
  GATEWAY_BIND: z.string().default("127.0.0.1"),
  GATEWAY_API_KEYS: z
    .string()
    .default("")
    .transform((value) =>
      value
        .split(",")
        .map((key) => key.trim())
        .filter(Boolean),
    ),
  OPENCLAW_GATEWAY_URL: z.string().url().default("http://127.0.0.1:18789"),
  OPENCLAW_GATEWAY_TOKEN: z.string().default(""),
  // Where uploaded files are staged so the OpenClaw agent can read them with
  // its own filesystem tools — must be a path the agent process can access.
  OPENCLAW_WORKSPACE_DIR: z.string().default(path.join(os.homedir(), ".openclaw", "workspace")),
  // How long the gateway waits for OpenClaw's /v1/chat/completions response
  // before giving up — must stay ahead of OpenClaw's own agent-turn timeout
  // (agents.defaults.timeoutSeconds), or the gateway would cut the request
  // before OpenClaw itself does.
  AGENT_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(900_000),
  DATABASE_URL: z.string().default("postgresql://127.0.0.1:5432/pitchstone_gateway"),
  LOG_LEVEL: z.string().default("info"),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment configuration:", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const config = parsed.data;

if (config.GATEWAY_API_KEYS.length === 0) {
  console.warn(
    "WARNING: GATEWAY_API_KEYS is empty — every request will be rejected. " +
      "Set it in .env before exposing this gateway beyond localhost.",
  );
}

if (!config.OPENCLAW_GATEWAY_TOKEN) {
  console.warn(
    "WARNING: OPENCLAW_GATEWAY_TOKEN is unset — requests proxied to OpenClaw will likely be rejected by it.",
  );
}
