import "dotenv/config";
import express from "express";
import path from "path";
import { timingSafeEqual } from "crypto";
import { fileURLToPath } from "url";
import { rateLimit, reportRateLimit } from "./rateLimit.ts";
import { cacheGet, cacheSet, cacheInvalidate, cacheKeyFor } from "./cache.ts";
import { fetchResourcesFromModel } from "./resourceFinder.ts";
import { tryConsumeGeminiCalls } from "./dailyBudget.ts";
import { addReport, getAllReports } from "./reports.ts";
import { isValidUSState, isValidCountyName } from "../shared/usStates.ts";
import type {
  FindResourcesRequest,
  FindResourcesResponse,
  ReportIssueRequest,
  ResourceCategory,
} from "../shared/types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const VALID_CATEGORIES: ResourceCategory[] = ["Housing", "Food", "Jobs", "UpSkill", "Volunteer", "HomeRepair", "Seniors", "Veterans", "Animals", "Business", "Other"];

if (!process.env.GEMINI_API_KEY) {
  // Fail loudly at startup rather than letting every request silently 500.
  console.error(
    "GEMINI_API_KEY is not set. Add it to a .env file in the project root (see .env.example). The server will start, but /api/resources will fail until it's set."
  );
}

const app = express();

// Cloud Run sits behind Google's front end, so the raw connection comes from
// Google, not the visitor. Trusting exactly one proxy hop makes req.ip the
// address Google's front end saw, which is the real visitor's. Anything a
// client puts in X-Forwarded-For itself is ignored. Cloud Run always sets
// K_SERVICE; elsewhere we don't trust the header at all, so it can't be faked.
if (process.env.K_SERVICE) {
  app.set("trust proxy", 1);
}

// Don't advertise the server framework in every response.
app.disable("x-powered-by");
// This app never reads query strings; the simple parser avoids the extended
// (qs) parser and its history of denial-of-service bugs.
app.set("query parser", "simple");
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});
app.use(express.json({ limit: "16kb" }));

app.post("/api/resources", rateLimit, async (req, res) => {
  const body = req.body as Partial<FindResourcesRequest>;
  const county = (body.county ?? "").trim();
  const state = (body.state ?? "").trim();
  const needs = Array.isArray(body.needs) ? body.needs : [];

  if (!isValidCountyName(county)) {
    res.status(400).json({ error: "Please enter a valid county name." });
    return;
  }
  if (!isValidUSState(state)) {
    res.status(400).json({ error: "Please choose a valid U.S. state." });
    return;
  }
  // De-duplicated so one request can't list the same category hundreds of
  // times and trigger that many parallel AI calls.
  const validNeeds = [...new Set(needs)].filter((n): n is ResourceCategory =>
    VALID_CATEGORIES.includes(n as ResourceCategory)
  );
  if (validNeeds.length === 0) {
    res.status(400).json({ error: "Please select at least one category." });
    return;
  }

  // Check the daily Gemini budget up front, for every category that isn't
  // already cached, so a request either fully runs or is refused cleanly.
  const uncached = validNeeds.filter((category) => !cacheGet(cacheKeyFor(county, state, category)));
  if (uncached.length > 0 && !tryConsumeGeminiCalls(uncached.length)) {
    console.warn(`Daily Gemini call limit reached; refused ${uncached.length} call(s).`);
    res.status(503).json({
      error:
        "Community Bridge has reached its daily search limit. Please try again tomorrow. If you need help now, call 211 to reach local services.",
    });
    return;
  }

  try {
    const perCategory = await Promise.all(
      validNeeds.map(async (category) => {
        const key = cacheKeyFor(county, state, category);
        const cached = cacheGet<{ results: any[]; sources: any[] }>(key);
        if (cached) {
          return { ...cached, servedFrom: "cache" as const };
        }
        const fresh = await fetchResourcesFromModel(county, state, [category]);
        cacheSet(key, fresh);
        return { ...fresh, servedFrom: "live" as const };
      })
    );

    const results = perCategory.flatMap((p) => p.results);
    const sources = dedupeSources(perCategory.flatMap((p) => p.sources));
    const servedFrom = perCategory.every((p) => p.servedFrom === "cache") ? "cache" : "live";

    const payload: FindResourcesResponse = {
      results,
      sources,
      servedFrom,
      fetchedAt: new Date().toISOString(),
    };
    res.json(payload);
  } catch (error) {
    console.error("Error finding resources:", error);
    res.status(502).json({ error: "We couldn't reach the search service. Please try again in a moment." });
  }
});

app.post("/api/report", reportRateLimit, async (req, res) => {
  const body = req.body as Partial<ReportIssueRequest>;
  const { name, website, county, state, reason } = body;

  if (!name || !website || !county || !state || !reason) {
    res.status(400).json({ error: "Missing required fields." });
    return;
  }

  try {
    await addReport({
      name: String(name).slice(0, 200),
      website: String(website).slice(0, 500),
      county: String(county).slice(0, 60),
      state: String(state).slice(0, 60),
      reason: String(reason).slice(0, 100),
      details: body.details ? String(body.details).slice(0, 1000) : undefined,
    });
  } catch (error) {
    // Without this, a failed disk write is an unhandled rejection, which
    // crashes the whole Node process.
    console.error("Error saving report:", error);
    res.status(500).json({ error: "Couldn't save that report. Please try again." });
    return;
  }

  // Force the next search for this county/state/category combo to skip the
  // cache, since we now know at least one entry there may be stale or bad.
  // We don't know the exact category here, so bust all of this county+state's
  // category caches to be safe.
  for (const category of VALID_CATEGORIES) {
    cacheInvalidate(cacheKeyFor(String(county), String(state), category));
  }

  res.json({ ok: true });
});

// Minimal, token-gated admin view of reports. Not a real auth system, just
// enough to keep this off by default until an ADMIN_TOKEN is configured.
app.get("/api/reports", async (req, res) => {
  const token = req.header("x-admin-token");
  if (!process.env.ADMIN_TOKEN || !tokensMatch(token, process.env.ADMIN_TOKEN)) {
    res.status(404).end();
    return;
  }
  try {
    res.json(await getAllReports());
  } catch (error) {
    console.error("Error reading reports:", error);
    res.status(500).json({ error: "Couldn't load reports." });
  }
});

// Constant-time comparison so response timing doesn't hint at the token.
function tokensMatch(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

if (process.env.NODE_ENV === "production") {
  const distPath = path.join(__dirname, "..", "dist");
  app.use(express.static(distPath));
  app.get("*", (_req, res) => {
    res.sendFile(path.join(distPath, "index.html"));
  });
}

// Catch-all error handler (malformed JSON, oversized bodies, anything thrown
// synchronously). Logs details server-side and returns a generic JSON message,
// so no stack traces or internals reach the browser even outside production.
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error("Unhandled request error:", err);
  const status = typeof err?.status === "number" && err.status >= 400 && err.status < 500 ? err.status : 500;
  res.status(status).json({ error: status === 500 ? "Something went wrong. Please try again." : "Invalid request." });
});

function dedupeSources<T extends { url: string }>(sources: T[]): T[] {
  const seen = new Set<string>();
  return sources.filter((s) => {
    if (seen.has(s.url)) return false;
    seen.add(s.url);
    return true;
  });
}

const PORT = Number(process.env.PORT) || 8787;
app.listen(PORT, () => {
  console.log(`Community Bridge API listening on http://localhost:${PORT}`);
});
