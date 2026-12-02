// A hard ceiling on live Gemini calls per day (UTC), so a burst of traffic or
// a scripted abuser can't run up an unbounded bill. Cached results don't count.
//
// In-memory, like the cache and rate limiter: the count resets if the server
// restarts, and each Cloud Run instance keeps its own count. With N instances
// the real ceiling is N times this number, so keep max instances low (or move
// this counter to Redis/Firestore) if that matters.

const DEFAULT_DAILY_LIMIT = 500;

function configuredLimit(): number {
  const raw = Number(process.env.DAILY_GEMINI_CALL_LIMIT);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_DAILY_LIMIT;
}

let currentDay = "";
let callsToday = 0;

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

// Reserves `count` calls from today's budget, all or nothing. Returns false
// (and reserves nothing) if that would go over the limit.
export function tryConsumeGeminiCalls(count: number): boolean {
  const day = todayUtc();
  if (day !== currentDay) {
    currentDay = day;
    callsToday = 0;
  }
  if (callsToday + count > configuredLimit()) return false;
  callsToday += count;
  return true;
}
