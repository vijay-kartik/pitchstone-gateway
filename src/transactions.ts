import type { Express, Request } from "express";
import express from "express";
import { pool } from "./db.js";

const CURRENCY_SYMBOLS: Record<string, string> = {
  "₹": "INR",
  $: "USD",
  "€": "EUR",
  "£": "GBP",
};

function toDisplayString(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return JSON.stringify(value);
}

function parseAmount(value: unknown): { amount: number | null; inferredCurrency: string | null } {
  if (value == null) return { amount: null, inferredCurrency: null };
  const raw = typeof value === "number" ? String(value) : typeof value === "string" ? value : "";
  if (!raw) return { amount: null, inferredCurrency: null };

  const symbolMatch = Object.keys(CURRENCY_SYMBOLS).find((sym) => raw.includes(sym));
  const cleaned = raw.replace(/[^\d.-]/g, "");
  const parsed = Number.parseFloat(cleaned);

  return {
    amount: Number.isFinite(parsed) ? parsed : null,
    inferredCurrency: symbolMatch ? CURRENCY_SYMBOLS[symbolMatch] : null,
  };
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function firstDefined(body: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (body[key] !== undefined && body[key] !== null) return body[key];
  }
  return undefined;
}

/**
 * Best-effort mapping from the agent's freeform extracted JSON onto fixed
 * columns — field names/shapes vary by what the model actually returned, so
 * this tries common aliases and falls back to null rather than erroring.
 * The full original body is always kept in raw_json regardless, so nothing
 * is lost even when this mapping misses something.
 */
function mapToColumns(body: Record<string, unknown>) {
  const amountRaw = firstDefined(body, ["amount", "total", "value"]);
  const { amount, inferredCurrency } = parseAmount(amountRaw);
  const currency = firstDefined(body, ["currency"]);
  const dateRaw = firstDefined(body, ["date_time", "date", "datetime", "timestamp"]);

  return {
    amount,
    currency: typeof currency === "string" ? currency : inferredCurrency,
    transactionDate: parseDate(dateRaw),
    sender: toDisplayString(firstDefined(body, ["sender", "from"])),
    recipient: toDisplayString(firstDefined(body, ["recipient", "to"])),
    referenceId: toDisplayString(
      firstDefined(body, ["transaction_id", "reference_id", "transactionId", "id", "google_transaction_id"]),
    ),
    status: toDisplayString(firstDefined(body, ["status"])),
  };
}

export function registerTransactionsRoutes(app: Express): void {
  app.post("/transactions", express.json({ limit: "1mb" }), async (req: Request, res) => {
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.status(400).json({ error: "request body must be a JSON object" });
      return;
    }

    const cols = mapToColumns(body as Record<string, unknown>);

    const { rows } = await pool.query(
      `INSERT INTO transactions (amount, currency, transaction_date, sender, recipient, reference_id, status, raw_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        cols.amount,
        cols.currency,
        cols.transactionDate,
        cols.sender,
        cols.recipient,
        cols.referenceId,
        cols.status,
        JSON.stringify(body),
      ],
    );

    res.status(201).json(rows[0]);
  });

  app.get("/transactions", async (req, res) => {
    const limit = Math.min(Number.parseInt(String(req.query.limit ?? "50"), 10) || 50, 200);
    const { rows } = await pool.query(
      "SELECT * FROM transactions ORDER BY created_at DESC LIMIT $1",
      [limit],
    );
    res.json(rows);
  });

  app.get("/transactions/:id", async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) {
      res.status(400).json({ error: "id must be a number" });
      return;
    }
    const { rows } = await pool.query("SELECT * FROM transactions WHERE id = $1", [id]);
    if (rows.length === 0) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.json(rows[0]);
  });

  app.delete("/transactions/:id", async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) {
      res.status(400).json({ error: "id must be a number" });
      return;
    }
    const { rows } = await pool.query(
      "DELETE FROM transactions WHERE id = $1 RETURNING *",
      [id],
    );
    if (rows.length === 0) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.json({ deleted: rows[0] });
  });
}
