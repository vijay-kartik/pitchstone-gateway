import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Express, NextFunction, Request, Response } from "express";
import multer from "multer";
import { config } from "./config.js";

const MAX_FILES = 10;
const MAX_FILE_BYTES = 25 * 1024 * 1024;

// Mirrors OpenClaw's own /v1/chat/completions image_url limits (server-Cv5hzFG4.js:
// DEFAULT_OPENAI_MAX_IMAGE_PARTS, DEFAULT_OPENAI_MAX_TOTAL_IMAGE_BYTES,
// DEFAULT_INPUT_IMAGE_MAX_BYTES, DEFAULT_INPUT_IMAGE_MIMES) — checked here too so we
// fail fast with a clear error instead of a rejection from OpenClaw itself.
const MAX_IMAGE_PARTS = 8;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/heic",
  "image/heif",
]);

const uploadsRoot = path.join(config.OPENCLAW_WORKSPACE_DIR, "uploads");

const storage = multer.diskStorage({
  destination: (req, _file, cb) => {
    const uploadId = (req as Request & { uploadId: string }).uploadId;
    const dir = path.join(uploadsRoot, uploadId);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (_req, file, cb) => cb(null, file.originalname),
});

const upload = multer({
  storage,
  limits: { files: MAX_FILES, fileSize: MAX_FILE_BYTES },
});

function assignUploadId(req: Request, _res: Response, next: NextFunction): void {
  (req as Request & { uploadId: string }).uploadId = randomUUID();
  next();
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string } }>;
}

type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

async function callAgent(content: string | ContentPart[]): Promise<string> {
  const response = await fetch(`${config.OPENCLAW_GATEWAY_URL}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(config.OPENCLAW_GATEWAY_TOKEN
        ? { Authorization: `Bearer ${config.OPENCLAW_GATEWAY_TOKEN}` }
        : {}),
    },
    body: JSON.stringify({
      model: "openclaw/default",
      messages: [{ role: "user", content }],
    }),
    signal: AbortSignal.timeout(config.AGENT_REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`OpenClaw agent call failed: ${response.status} ${await response.text()}`);
  }

  const data = (await response.json()) as ChatCompletionResponse;
  return data.choices?.[0]?.message?.content ?? "";
}

function buildTextWithFileRefs(text: string, filePaths: string[]): string {
  if (filePaths.length === 0) return text;

  const fileList = filePaths.map((p) => `- ${p}`).join("\n");
  const intro = text || "The user sent these files without any additional message.";
  return `${intro}\n\nAttached files (read them from disk if relevant):\n${fileList}`;
}

/**
 * POST /agent — accepts multipart/form-data with an optional "text" field and
 * zero or more "files" uploads, hands them to OpenClaw's default agent, and
 * returns its reply.
 *
 * Images (jpeg/png/gif/webp/heic/heif) are sent as real OpenAI-style
 * `image_url` content parts (base64 data URIs) — OpenClaw's /v1/chat/completions
 * genuinely supports this and routes them into the agent's vision-capable
 * model (confirmed by reading OpenClaw's own source, dist/server-*.js).
 *
 * Non-image files are staged under the agent's own workspace instead, since
 * that endpoint's message parser only understands "text" and "image_url"
 * content parts — the agent reads those with its existing filesystem tools.
 */
export function registerAgentRoute(app: Express): void {
  app.post("/agent", assignUploadId, upload.array("files", MAX_FILES), async (req, res) => {
    const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    const uploadId = (req as Request & { uploadId: string }).uploadId;
    const uploadDir = path.join(uploadsRoot, uploadId);

    if (!text && files.length === 0) {
      res.status(400).json({ error: "provide a 'text' field, one or more 'files', or both" });
      return;
    }

    const imageFiles = files.filter((f) => IMAGE_MIMES.has(f.mimetype));
    const otherFiles = files.filter((f) => !IMAGE_MIMES.has(f.mimetype));

    if (imageFiles.length > MAX_IMAGE_PARTS) {
      res.status(400).json({ error: `too many images (${imageFiles.length}); limit ${MAX_IMAGE_PARTS}` });
      fs.rm(uploadDir, { recursive: true, force: true }, () => {});
      return;
    }

    try {
      const imageParts: ContentPart[] = [];
      let totalImageBytes = 0;

      for (const file of imageFiles) {
        totalImageBytes += file.size;
        if (file.size > MAX_IMAGE_BYTES || totalImageBytes > MAX_TOTAL_IMAGE_BYTES) {
          throw Object.assign(new Error("image size limit exceeded"), { status: 400 });
        }
        const data = await fs.promises.readFile(file.path);
        imageParts.push({
          type: "image_url",
          image_url: { url: `data:${file.mimetype};base64,${data.toString("base64")}` },
        });
      }

      let textContent = buildTextWithFileRefs(
        text,
        otherFiles.map((f) => f.path),
      );

      if (imageParts.length > 0) {
        // Without this, the model sometimes second-guesses itself into calling
        // an image-analysis tool instead of just using the image already in
        // its context — confirmed by direct testing against OpenClaw's own
        // /v1/chat/completions.
        textContent = `${textContent}\n\n(The attached image(s) are already visible to you in this message — analyze them directly, do not call any image-viewing/analysis tool.)`;
      }

      const content: string | ContentPart[] =
        imageParts.length > 0 ? [{ type: "text", text: textContent }, ...imageParts] : textContent;

      const reply = await callAgent(content);
      res.json({
        reply,
        filesReceived: files.map((f) => f.originalname),
      });
    } catch (err) {
      const status = (err as { status?: number }).status ?? 502;
      req.log?.error({ err }, "agent call failed");
      res.status(status).json({ error: "agent call failed", detail: (err as Error).message });
    } finally {
      fs.rm(uploadDir, { recursive: true, force: true }, () => {});
    }
  });
}
