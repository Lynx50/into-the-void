import {
  Router,
  type IRouter,
  type Request,
  type RequestHandler,
} from "express";
import {
  db,
  thoughtsTable,
  receivesTable,
  reactionsTable,
  anonymousUsersTable,
  dailyThoughtSelectionsTable,
} from "@workspace/db";
import {
  SubmitThoughtBody,
  ReceiveThoughtBody,
  GetMyThoughtsQueryParams,
  GetReceiveCountQueryParams,
  ReactToThoughtParams,
  ReactToThoughtBody,
} from "@workspace/api-zod";
import { eq, sql, ne, and, gte, lt, count, inArray } from "drizzle-orm";
import { isValidAnonymousUserId, resolveSessionUserId } from "../lib/session";
import { containment, getDeviceSessionSigningKey, strictSessions } from "../lib/device-session";
import {
  recentCutoff,
  SEED_USER_ID,
  selectReceiveCandidate,
} from "../lib/thought-selection";
import { getOrCreateDailyThought } from "../lib/daily-thought-service";
import {
  isBlockedContent,
  isObviousSubmissionJunk,
} from "../lib/content-safety";
import { buildPublicDailyThoughtResponse } from "../lib/daily-thought-selection";
import {
  sendReactionNotification,
  sendThoughtReachedNotification,
  type PositiveReactionType,
} from "../lib/reaction-notifications";

const router: IRouter = Router();

const DAILY_RECEIVE_LIMIT = 3;
const REPORT_HIDE_THRESHOLD = 3;
type RateLimitRule = {
  windowMs: number;
  max: number;
  message: string;
};

type RateLimitBucket = {
  count: number;
  resetAt: number;
};

const rateLimitBuckets = new Map<string, RateLimitBucket>();
let lastBucketPruneAt = 0;

async function ensureAnonymousUser(userId: string): Promise<void> {
  const [existing] = await db
    .select({ id: anonymousUsersTable.id })
    .from(anonymousUsersTable)
    .where(eq(anonymousUsersTable.id, userId))
    .limit(1);

  if (!existing) {
    await db.insert(anonymousUsersTable).values({
      id: userId,
      lastSeenAt: new Date(),
    });
    return;
  }

  await db
    .update(anonymousUsersTable)
    .set({ lastSeenAt: new Date() })
    .where(eq(anonymousUsersTable.id, userId));
}

function resolveAuthenticatedUserId(
  req: Request,
  suppliedUserId?: unknown,
): { ok: true; userId: string } | { ok: false; status: number; error: string } {
  const sessionUserId = resolveSessionUserId(req);
  const requestUserId =
    typeof suppliedUserId === "string" && suppliedUserId.trim()
      ? suppliedUserId.trim()
      : null;

  if (sessionUserId && requestUserId && sessionUserId !== requestUserId) {
    return {
      ok: false,
      status: 401,
      error: "Session does not match the supplied user.",
    };
  }

  const userId = sessionUserId ?? (strictSessions() ? null : requestUserId);

  if (!userId || !isValidAnonymousUserId(userId)) {
    return {
      ok: false,
      status: 401,
      error: "Anonymous session required.",
    };
  }

  return { ok: true, userId };
}

function getStartOfUtcDay(): Date {
  const now = new Date();
  return new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      0,
      0,
      0,
      0,
    ),
  );
}

function normalizeExcludedThoughtIds(ids: unknown): number[] {
  if (!Array.isArray(ids)) {
    return [];
  }

  return [
    ...new Set(
      ids
        .map((id) => Number(id))
        .filter((id) => Number.isInteger(id) && id > 0),
    ),
  ].slice(0, 500);
}

function getWriteRequestId(value: unknown): string | null | undefined {
  if (value === undefined) return null;
  if (typeof value === "string" && /^[a-f0-9]{32}$/.test(value)) return value;
  return undefined;
}

function isKeyedWrite(req: Request): boolean {
  return req.path.toLowerCase().replace(/\/+$/, "").endsWith("-once");
}

const requireSecureWrite: RequestHandler = (req, res, next) => {
  if (isKeyedWrite(req) && (!strictSessions() || !getDeviceSessionSigningKey())) {
    res.status(503).json({ error: "Secure writes are not available." });
    return;
  }
  next();
};

async function findReceiveCandidate(
  userId: string,
  excludedThoughtIds: number[],
) {
  const moderationStatus = sql<string>`COALESCE(
    to_jsonb(${thoughtsTable})->>'moderation_status',
    'active'
  )`;
  const {
    activeAndEligible,
    notReported,
    notReportedByUser,
    notAlreadySeen,
    notClientSeen,
  } = buildEligibleThoughtPredicates(userId, excludedThoughtIds);
  const selectShape = {
    id: thoughtsTable.id,
    userId: thoughtsTable.userId,
    content: thoughtsTable.content,
    mood: thoughtsTable.mood,
    feltThisCount: thoughtsTable.feltThisCount,
    madeThinkCount: thoughtsTable.madeThinkCount,
    createdAt: thoughtsTable.createdAt,
    moderationStatus,
  };

  const sharedConditions = [
    activeAndEligible,
    notReported,
    notReportedByUser,
    notAlreadySeen,
    notClientSeen,
  ] as const;
  const userConditions = [
    ne(thoughtsTable.userId, userId),
    ne(thoughtsTable.userId, SEED_USER_ID),
    ...sharedConditions,
  ] as const;

  const cutoff = recentCutoff();
  const [recentThoughts, establishedThoughts] = await Promise.all([
    db
      .select(selectShape)
      .from(thoughtsTable)
      .where(and(...userConditions, gte(thoughtsTable.createdAt, cutoff)))
      .orderBy(sql`RANDOM()`)
      .limit(24),
    db
      .select(selectShape)
      .from(thoughtsTable)
      .where(and(...userConditions, lt(thoughtsTable.createdAt, cutoff)))
      .orderBy(sql`RANDOM()`)
      .limit(24),
  ]);

  const userSelection = selectReceiveCandidate(
    recentThoughts,
    establishedThoughts,
    [],
  );
  if (userSelection) {
    return { ...userSelection.candidate, source: userSelection.source };
  }

  const fallbackSeeds = await db
    .select(selectShape)
    .from(thoughtsTable)
    .where(and(eq(thoughtsTable.userId, SEED_USER_ID), ...sharedConditions))
    .orderBy(sql`RANDOM()`)
    .limit(24);
  const seedSelection = selectReceiveCandidate([], [], fallbackSeeds);

  return seedSelection
    ? { ...seedSelection.candidate, source: seedSelection.source }
    : undefined;
}

async function getUserThoughtCounts(userId: string): Promise<{
  totalThoughts: number;
  thoughtsToday: number;
}> {
  const startOfDay = getStartOfUtcDay();

  const [[totalResult], [todayResult]] = await Promise.all([
    db
      .select({ count: count() })
      .from(thoughtsTable)
      .where(eq(thoughtsTable.userId, userId)),
    db
      .select({ count: count() })
      .from(thoughtsTable)
      .where(
        and(
          eq(thoughtsTable.userId, userId),
          gte(thoughtsTable.createdAt, startOfDay),
        ),
      ),
  ]);

  return {
    totalThoughts: Number(totalResult?.count ?? 0),
    thoughtsToday: Number(todayResult?.count ?? 0),
  };
}

async function recordThoughtReceived(
  userId: string,
  thoughtId: number,
  requestId: string | null,
): Promise<{ id: number } | "limit" | "locked" | "replay" | null> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`receive-quota:${userId}`}))`,
    );

    if (requestId) {
      const [previous] = await tx.select({ id: receivesTable.id }).from(receivesTable)
        .where(and(eq(receivesTable.userId, userId), eq(receivesTable.receiveRequestId, requestId))).limit(1);
      if (previous) return "replay";
    }

    const [existing] = await tx
      .select({ id: receivesTable.id })
      .from(receivesTable)
      .where(
        and(
          eq(receivesTable.userId, userId),
          eq(receivesTable.thoughtId, thoughtId),
        ),
      )
      .limit(1);
    if (existing) return null;

    const startedAt = getStartOfUtcDay();
    const [release] = await tx.select({ id: thoughtsTable.id }).from(thoughtsTable)
      .where(and(eq(thoughtsTable.userId, userId), gte(thoughtsTable.createdAt, startedAt))).limit(1);
    if (!release) return "locked";
    if (process.env.NODE_ENV !== "development") {
      const [usage] = await tx.select({ total: count() }).from(receivesTable)
        .where(and(eq(receivesTable.userId, userId), gte(receivesTable.receivedAt, startedAt)));
      if ((usage?.total ?? 0) >= DAILY_RECEIVE_LIMIT) return "limit";
    }
    const [received] = await tx
      .insert(receivesTable)
      .values({ userId, thoughtId, receivedAt: new Date(), receiveRequestId: requestId })
      .returning({ id: receivesTable.id });
    return received;
  });
}

async function getReceiveReplay(userId: string, requestId: string | null, claimId?: number) {
  if (!requestId) return undefined;
  const [receipt] = await db.select({ thoughtId: receivesTable.thoughtId, receivedAt: receivesTable.receivedAt })
    .from(receivesTable)
    .where(and(eq(receivesTable.userId, userId), eq(receivesTable.receiveRequestId, requestId))).limit(1);
  if (!receipt) return undefined;
  if (receipt.receivedAt < getStartOfUtcDay() || (claimId !== undefined && claimId !== receipt.thoughtId)) return null;
  const { activeAndEligible, notReported, notReportedByUser } = buildEligibleThoughtPredicates(userId);
  const [thought] = await db.select({
    id: thoughtsTable.id,
    userId: thoughtsTable.userId,
    content: thoughtsTable.content,
    mood: thoughtsTable.mood,
    feltThisCount: thoughtsTable.feltThisCount,
    madeThinkCount: thoughtsTable.madeThinkCount,
  }).from(thoughtsTable).where(and(
    eq(thoughtsTable.id, receipt.thoughtId), ne(thoughtsTable.userId, userId),
    activeAndEligible, notReported, notReportedByUser,
  )).limit(1);
  if (!thought) return null;
  const { userId: owner, ...safe } = thought;
  return {
    ...safe,
    receiveState: await getReceiveStateForReply(userId),
    source: owner === SEED_USER_ID ? "seed" : "user",
    reactionCount: safe.feltThisCount + safe.madeThinkCount,
    hasReactions: safe.feltThisCount + safe.madeThinkCount > 0,
  };
}

async function getReceiveStateForReply(userId: string) {
  const start = getStartOfUtcDay();
  const [usage] = await db.select({ total: count() }).from(receivesTable)
    .where(and(eq(receivesTable.userId, userId), gte(receivesTable.receivedAt, start)));
  return { dateUtc: start.toISOString().slice(0, 10), count: usage?.total ?? 0 };
}

function buildEligibleThoughtPredicates(
  userId: string,
  excludedThoughtIds: number[] = [],
) {
  const activeAndEligible = and(
    sql`COALESCE(
      to_jsonb(${thoughtsTable})->>'moderation_status',
      'active'
    ) = 'active'`,
    sql`LENGTH(BTRIM(${thoughtsTable.content})) > 0`,
    sql`LOWER(BTRIM(${thoughtsTable.content})) !~ '^(test(ing)?([[:space:][:punct:]]*[0-9]+)?|hello([[:space:]]+test([[:space:][:punct:]]*[0-9]+)?)?|hi|sample|asdf+|qwerty+|zxcv+)$'`,
  );
  const notReported = sql`(
    SELECT COUNT(*) FROM reactions
    WHERE reactions.thought_id = ${thoughtsTable.id}
      AND reactions.reaction_type LIKE 'report%'
  ) < ${REPORT_HIDE_THRESHOLD}`;

  const notReportedByUser = sql`${thoughtsTable.id} NOT IN (
    SELECT thought_id FROM reactions
    WHERE reactions.user_id = ${userId}
      AND reactions.reaction_type LIKE 'report%'
  )`;

  const notAlreadySeen = sql`${thoughtsTable.id} NOT IN (
    SELECT thought_id FROM receives WHERE user_id = ${userId}
  )`;

  const notClientSeen =
    excludedThoughtIds.length > 0
      ? sql`${thoughtsTable.id} NOT IN (${sql.join(
          excludedThoughtIds.map((id) => sql`${id}`),
          sql`,`,
        )})`
      : sql`TRUE`;

  return {
    activeAndEligible,
    notReported,
    notReportedByUser,
    notAlreadySeen,
    notClientSeen,
  };
}

function receivedAndAvailable(userId: string) {
  const { activeAndEligible, notReported, notReportedByUser } = buildEligibleThoughtPredicates(userId);
  return and(activeAndEligible, notReported, notReportedByUser, ne(thoughtsTable.userId, userId), sql`EXISTS (
    SELECT 1 FROM ${receivesTable}
    WHERE ${receivesTable.userId} = ${userId} AND ${receivesTable.thoughtId} = ${thoughtsTable.id}
  )`);
}

function pruneRateLimitBuckets(now = Date.now()): void {
  if (now - lastBucketPruneAt < 60_000) {
    return;
  }

  for (const [key, bucket] of rateLimitBuckets.entries()) {
    if (bucket.resetAt <= now) {
      rateLimitBuckets.delete(key);
    }
  }

  lastBucketPruneAt = now;
}

function getClientIp(req: Request): string {
  const forwardedFor = req.headers["x-forwarded-for"];
  const forwarded =
    typeof forwardedFor === "string"
      ? forwardedFor.split(",")[0]?.trim()
      : Array.isArray(forwardedFor)
        ? forwardedFor[0]
        : undefined;

  return forwarded || req.ip || "unknown";
}

function createRateLimitMiddleware(
  prefix: string,
  rule: RateLimitRule,
  getUserId?: (req: Request) => string | undefined,
): RequestHandler {
  return (req, res, next) => {
    const now = Date.now();
    pruneRateLimitBuckets(now);

    const strict = strictSessions();
    const userId = (strict ? resolveSessionUserId(req) : getUserId?.(req)) ?? "anonymous";
    const client = strict ? req.ip ?? req.socket.remoteAddress ?? "unknown" : getClientIp(req);
    const key = `${prefix}:${client}:${userId}`;

    const existing = rateLimitBuckets.get(key);
    if (!existing || existing.resetAt <= now) {
      if (strict && !existing && rateLimitBuckets.size >= 10_000) {
        res.status(429).json({ error: rule.message });
        return;
      }
      rateLimitBuckets.set(key, {
        count: 1,
        resetAt: now + rule.windowMs,
      });
      next();
      return;
    }

    existing.count += 1;
    rateLimitBuckets.set(key, existing);

    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((existing.resetAt - now) / 1000),
    );

    res.setHeader("Retry-After", String(retryAfterSeconds));

    if (existing.count > rule.max) {
      res.status(429).json({ error: rule.message });
      return;
    }

    next();
  };
}

const submitRateLimit = createRateLimitMiddleware(
  "submit-thought",
  {
    windowMs: 5 * 60_000,
    max: 12,
    message: "Too many thoughts released. Please wait a little and try again.",
  },
  (req) => (typeof req.body?.userId === "string" ? req.body.userId : undefined),
);

const receiveRateLimit = createRateLimitMiddleware(
  "receive-thought",
  {
    windowMs: 10 * 60_000,
    max: 30,
    message: "Too many receive attempts. Please slow down and try again soon.",
  },
  (req) => (typeof req.body?.userId === "string" ? req.body.userId : undefined),
);

const heldCountsRateLimit = createRateLimitMiddleware(
  "held-reaction-counts",
  { windowMs: 60_000, max: 30, message: "Please wait before refreshing reactions." },
  (req) => resolveSessionUserId(req) ?? undefined,
);

const reactRateLimit = createRateLimitMiddleware(
  "react-thought",
  {
    windowMs: 10 * 60_000,
    max: 60,
    message: "Too many reactions in a short time. Please slow down.",
  },
  (req) => (typeof req.body?.userId === "string" ? req.body.userId : undefined),
);

const reportRateLimit = createRateLimitMiddleware(
  "report-thought",
  {
    windowMs: 15 * 60_000,
    max: 20,
    message: "Too many reports in a short time. Please slow down.",
  },
  (req) => (typeof req.body?.userId === "string" ? req.body.userId : undefined),
);

router.post(["/thoughts", "/thoughts/release-once"], requireSecureWrite, submitRateLimit, async (req, res) => {
  const parsed = SubmitThoughtBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body" });
    return;
  }

  const auth = resolveAuthenticatedUserId(req, parsed.data.userId);
  if (!auth.ok) {
    res.status(auth.status).json({ error: auth.error });
    return;
  }

  const { userId } = auth;
  const { content, mood } = parsed.data;
  const requestId = isKeyedWrite(req) ? getWriteRequestId(req.body?.requestId) : null;
  if (requestId === undefined || (isKeyedWrite(req) && !requestId)) {
    res.status(400).json({ error: "Invalid release request ID." });
    return;
  }

  if (!content || content.trim().length === 0) {
    res.status(400).json({ error: "Content cannot be empty" });
    return;
  }

  if (isObviousSubmissionJunk(content)) {
    res
      .status(422)
      .json({ error: "This thought doesn't look ready to release." });
    return;
  }

  if (isBlockedContent(content)) {
    res.status(422).json({ error: "This thought can't be shared here." });
    return;
  }

  try {
    await ensureAnonymousUser(userId);

    const releasedFields = {
      id: thoughtsTable.id,
      userId: thoughtsTable.userId,
      content: thoughtsTable.content,
      mood: thoughtsTable.mood,
      feltThisCount: thoughtsTable.feltThisCount,
      madeThinkCount: thoughtsTable.madeThinkCount,
      createdAt: thoughtsTable.createdAt,
    };
    const insert = db
      .insert(thoughtsTable)
      .values({
        userId,
        content: content.trim(),
        mood: mood ?? null,
        releaseRequestId: requestId,
      });
    const [inserted] = await (requestId
      ? insert.onConflictDoNothing({ target: [thoughtsTable.userId, thoughtsTable.releaseRequestId] })
      : insert).returning(releasedFields);
    const [previous] = !inserted && requestId
      ? await db.select(releasedFields).from(thoughtsTable)
        .where(and(eq(thoughtsTable.userId, userId), eq(thoughtsTable.releaseRequestId, requestId))).limit(1)
      : [];
    const thought = inserted ?? previous;
    if (!thought || thought.content !== content.trim() || thought.mood !== (mood ?? null)) {
      res.status(409).json({ error: "This release request no longer matches the original." });
      return;
    }

    res.status(inserted ? 201 : 200).json({
      id: thought.id,
      userId: thought.userId,
      content: thought.content,
      mood: thought.mood,
      feltThisCount: thought.feltThisCount,
      madeThinkCount: thought.madeThinkCount,
      reactionCount: thought.feltThisCount + thought.madeThinkCount,
      hasReactions: thought.feltThisCount + thought.madeThinkCount > 0,
      createdAt: thought.createdAt.toISOString(),
    });
  } catch {
    // Database errors may include submitted text or private identifiers.
    console.error("POST /thoughts INSERT ERROR");
    res.status(500).json({ error: "Failed to save thought" });
  }
});

router.post(["/thoughts/receive", "/thoughts/receive-once"], requireSecureWrite, receiveRateLimit, async (req, res) => {
  const parsed = ReceiveThoughtBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body" });
    return;
  }

  const auth = resolveAuthenticatedUserId(req, parsed.data.userId);
  if (!auth.ok) {
    res.status(auth.status).json({ error: auth.error });
    return;
  }

  const { userId } = auth;
  const requestId = isKeyedWrite(req) ? getWriteRequestId(req.body?.requestId) : null;
  if (requestId === undefined || (isKeyedWrite(req) && !requestId)) {
    res.status(400).json({ error: "Invalid receive request ID." });
    return;
  }
  const excludedThoughtIds = normalizeExcludedThoughtIds(
    parsed.data.excludeThoughtIds,
  );

  try {
    await ensureAnonymousUser(userId);
    const replay = await getReceiveReplay(userId, requestId);
    if (replay !== undefined) {
      if (replay) res.json(replay);
      else res.status(410).json({ error: "That receive is no longer available." });
      return;
    }

    const { totalThoughts, thoughtsToday } = await getUserThoughtCounts(userId);

    if (totalThoughts === 0) {
      res.status(403).json({
        error: "Release one thought to wake the void today.",
      });
      return;
    }

    if (thoughtsToday === 0) {
      res.status(403).json({
        error: "Release one thought to wake the void today.",
      });
      return;
    }

    const startOfDay = getStartOfUtcDay();

    const [todayCountResult] = await db
      .select({ count: count() })
      .from(receivesTable)
      .where(
        and(
          eq(receivesTable.userId, userId),
          gte(receivesTable.receivedAt, startOfDay),
        ),
      );

    const todayCount = Number(todayCountResult?.count ?? 0);

    const isDev = process.env.NODE_ENV === "development";
    if (!isDev && todayCount >= DAILY_RECEIVE_LIMIT) {
      res.status(429).json({
        error: "Daily receive limit reached. Come back tomorrow.",
      });
      return;
    }

    const thought = await findReceiveCandidate(userId, excludedThoughtIds);

    if (!thought) {
      res.status(404).json({
        error: "The void is quiet right now. Try again soon.",
      });
      return;
    }

    const receive = await recordThoughtReceived(userId, thought.id, requestId);
    if (receive === "replay") {
      const repeated = await getReceiveReplay(userId, requestId);
      if (repeated) res.json(repeated);
      else res.status(410).json({ error: "That receive is no longer available." });
      return;
    }
    if (receive === "limit") {
      res.status(429).json({ error: "Daily receive limit reached. Come back tomorrow." });
      return;
    }
    if (receive === "locked") {
      res.status(403).json({ error: "Release one thought to wake the void today." });
      return;
    }
    if (!receive) {
      res.status(404).json({
        error: "The void is quiet right now. Try again soon.",
      });
      return;
    }

    void sendThoughtReachedNotification({
      receiveId: receive.id,
      thoughtOwnerId: thought.userId,
      recipientId: userId,
      isGenuineUserThought: thought.source === "user",
    }).catch(() => {
      // Receive success must never depend on optional push delivery.
    });

    res.json({
      id: thought.id,
      content: thought.content,
      mood: thought.mood,
      feltThisCount: thought.feltThisCount,
      madeThinkCount: thought.madeThinkCount,
      reactionCount: thought.feltThisCount + thought.madeThinkCount,
      hasReactions: thought.feltThisCount + thought.madeThinkCount > 0,
      source: thought.source,
      ...(requestId ? { receiveState: await getReceiveStateForReply(userId) } : {}),
    });
  } catch (err: any) {
    console.error("POST /thoughts/receive ERROR:", err);
    res.status(500).json({ error: "Failed to receive thought" });
  }
});

router.post("/thoughts/receive-preview", receiveRateLimit, async (req, res) => {
  const parsed = ReceiveThoughtBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body" });
    return;
  }

  const auth = resolveAuthenticatedUserId(req, parsed.data.userId);
  if (!auth.ok) {
    res.status(auth.status).json({ error: auth.error });
    return;
  }

  const { userId } = auth;
  const excludedThoughtIds = normalizeExcludedThoughtIds(
    parsed.data.excludeThoughtIds,
  );

  try {
    await ensureAnonymousUser(userId);

    const { totalThoughts } = await getUserThoughtCounts(userId);

    if (totalThoughts === 0) {
      res.status(403).json({
        error: "Release a thought first before you can receive one.",
      });
      return;
    }

    const thought = await findReceiveCandidate(userId, excludedThoughtIds);

    if (!thought) {
      res.status(404).json({
        error: "The void is quiet right now. Try again soon.",
      });
      return;
    }

    res.json({
      id: thought.id,
      content: thought.content,
      mood: thought.mood,
      feltThisCount: thought.feltThisCount,
      madeThinkCount: thought.madeThinkCount,
      reactionCount: thought.feltThisCount + thought.madeThinkCount,
      hasReactions: thought.feltThisCount + thought.madeThinkCount > 0,
      source: thought.source,
    });
  } catch (err: any) {
    console.error("POST /thoughts/receive-preview ERROR:", err);
    res.status(500).json({ error: "Failed to preview thought" });
  }
});

router.post(["/thoughts/receive-claim", "/thoughts/receive-claim-once"], requireSecureWrite, receiveRateLimit, async (req, res) => {
  const rawUserId = req.body?.userId;
  const thoughtId = Number(req.body?.thoughtId);

  if (
    typeof rawUserId !== "string" ||
    !rawUserId.trim() ||
    !Number.isInteger(thoughtId) ||
    thoughtId <= 0
  ) {
    res.status(400).json({ error: "Invalid request body" });
    return;
  }

  const auth = resolveAuthenticatedUserId(req, rawUserId);
  if (!auth.ok) {
    res.status(auth.status).json({ error: auth.error });
    return;
  }

  const { userId } = auth;
  const requestId = isKeyedWrite(req) ? getWriteRequestId(req.body?.requestId) : null;
  if (requestId === undefined || (isKeyedWrite(req) && !requestId)) {
    res.status(400).json({ error: "Invalid receive request ID." });
    return;
  }

  try {
    await ensureAnonymousUser(userId);
    const replay = await getReceiveReplay(userId, requestId, thoughtId);
    if (replay !== undefined) {
      if (replay) res.json(replay);
      else res.status(410).json({ error: "That receive is no longer available." });
      return;
    }

    const { totalThoughts, thoughtsToday } = await getUserThoughtCounts(userId);

    if (totalThoughts === 0) {
      res.status(403).json({
        error: "Release one thought to wake the void today.",
      });
      return;
    }

    if (thoughtsToday === 0) {
      res.status(403).json({
        error: "Release one thought to wake the void today.",
      });
      return;
    }

    const startOfDay = getStartOfUtcDay();
    const [todayCountResult] = await db
      .select({ count: count() })
      .from(receivesTable)
      .where(
        and(
          eq(receivesTable.userId, userId),
          gte(receivesTable.receivedAt, startOfDay),
        ),
      );

    const todayCount = Number(todayCountResult?.count ?? 0);
    const isDev = process.env.NODE_ENV === "development";
    if (!isDev && todayCount >= DAILY_RECEIVE_LIMIT) {
      res.status(429).json({
        error: "Daily receive limit reached. Come back tomorrow.",
      });
      return;
    }

    const [existingReceive] = await db
      .select({ thoughtId: receivesTable.thoughtId })
      .from(receivesTable)
      .where(
        and(
          eq(receivesTable.userId, userId),
          eq(receivesTable.thoughtId, thoughtId),
        ),
      )
      .limit(1);

    if (existingReceive) {
      res.status(409).json({ error: "Thought already received." });
      return;
    }

    const {
      activeAndEligible,
      notReported,
      notReportedByUser,
      notAlreadySeen,
    } = buildEligibleThoughtPredicates(userId);

    const [thought] = await db
      .select({
        id: thoughtsTable.id,
        userId: thoughtsTable.userId,
        content: thoughtsTable.content,
        mood: thoughtsTable.mood,
        feltThisCount: thoughtsTable.feltThisCount,
        madeThinkCount: thoughtsTable.madeThinkCount,
      })
      .from(thoughtsTable)
      .where(
        and(
          eq(thoughtsTable.id, thoughtId),
          ne(thoughtsTable.userId, userId),
          activeAndEligible,
          notReported,
          notReportedByUser,
          notAlreadySeen,
        ),
      )
      .limit(1);

    if (!thought) {
      res.status(404).json({
        error: "That thought is no longer available.",
      });
      return;
    }

    const receive = await recordThoughtReceived(userId, thought.id, requestId);
    if (receive === "replay") {
      const repeated = await getReceiveReplay(userId, requestId, thoughtId);
      if (repeated) res.json(repeated);
      else res.status(410).json({ error: "That receive is no longer available." });
      return;
    }
    if (receive === "limit") {
      res.status(429).json({ error: "Daily receive limit reached. Come back tomorrow." });
      return;
    }
    if (receive === "locked") {
      res.status(403).json({ error: "Release one thought to wake the void today." });
      return;
    }
    if (!receive) {
      res.status(409).json({ error: "Thought already received." });
      return;
    }

    void sendThoughtReachedNotification({
      receiveId: receive.id,
      thoughtOwnerId: thought.userId,
      recipientId: userId,
      isGenuineUserThought: thought.userId !== SEED_USER_ID,
    }).catch(() => {
      // Claim success must never depend on optional push delivery.
    });

    res.json({
      id: thought.id,
      content: thought.content,
      mood: thought.mood,
      feltThisCount: thought.feltThisCount,
      madeThinkCount: thought.madeThinkCount,
      reactionCount: thought.feltThisCount + thought.madeThinkCount,
      hasReactions: thought.feltThisCount + thought.madeThinkCount > 0,
      source: thought.userId === SEED_USER_ID ? "seed" : "user",
      ...(requestId ? { receiveState: await getReceiveStateForReply(userId) } : {}),
    });
  } catch (err: any) {
    console.error("POST /thoughts/receive-claim ERROR:", err);
    res.status(500).json({ error: "Failed to claim thought" });
  }
});

router.post("/thoughts/held-reaction-counts", heldCountsRateLimit, async (req, res) => {
  res.set("Cache-Control", "no-store");
  // Legacy session reissue must be hardened before this lookup is enabled in production.
  if (process.env.ENABLE_HELD_ORBIT_COUNTS !== "true" || !strictSessions() || !getDeviceSessionSigningKey()) {
    res.status(503).json({ error: "Reaction counts are unavailable" });
    return;
  }
  const userId = resolveSessionUserId(req);
  if (!userId) {
    res.status(401).json({ error: "An anonymous session is required" });
    return;
  }
  const ids: unknown = req.body?.thoughtIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > 40 || !ids.every(
    (id) => typeof id === "number" && Number.isInteger(id) && id > 0 && id <= 2147483647,
  )) {
    res.status(400).json({ error: "Invalid thought list" });
    return;
  }
  const { activeAndEligible, notReported, notReportedByUser } = buildEligibleThoughtPredicates(userId);
  try {
    const counts = await db.selectDistinct({
      thoughtId: thoughtsTable.id,
      feltThisCount: thoughtsTable.feltThisCount,
      madeThinkCount: thoughtsTable.madeThinkCount,
    }).from(thoughtsTable)
      .innerJoin(receivesTable, and(eq(receivesTable.thoughtId, thoughtsTable.id), eq(receivesTable.userId, userId)))
      .where(and(inArray(thoughtsTable.id, [...new Set<number>(ids)]),
        ne(thoughtsTable.userId, userId), ne(thoughtsTable.userId, SEED_USER_ID),
        activeAndEligible, notReported, notReportedByUser));
    res.json({ counts });
  } catch {
    res.status(500).json({ error: "Reaction counts are unavailable" });
  }
});

router.get("/thoughts/my", async (req, res) => {
  const parsed = GetMyThoughtsQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Missing userId" });
    return;
  }

  const auth = resolveAuthenticatedUserId(req, parsed.data.userId);
  if (!auth.ok) {
    res.status(auth.status).json({ error: auth.error });
    return;
  }

  const { userId } = auth;

  try {
    await ensureAnonymousUser(userId);

    const { activeAndEligible, notReported } = buildEligibleThoughtPredicates(userId);
    const thoughts = await db
      .select({
        id: thoughtsTable.id,
        userId: thoughtsTable.userId,
        content: thoughtsTable.content,
        mood: thoughtsTable.mood,
        feltThisCount: thoughtsTable.feltThisCount,
        madeThinkCount: thoughtsTable.madeThinkCount,
        createdAt: thoughtsTable.createdAt,
        canResurface: sql<boolean>`(${activeAndEligible} AND ${notReported})`,
        chosenAsThoughtOfDay: sql<boolean>`EXISTS (
          SELECT 1 FROM ${dailyThoughtSelectionsTable}
          WHERE ${dailyThoughtSelectionsTable.thoughtId} = ${thoughtsTable.id}
            AND ${dailyThoughtSelectionsTable.dateUtc} = CURRENT_DATE
        )`,
      })
      .from(thoughtsTable)
      .where(eq(thoughtsTable.userId, userId))
      .orderBy(sql`${thoughtsTable.createdAt} DESC`);

    res.json(
      thoughts.map((t) => ({
        id: t.id,
        userId: t.userId,
        content: t.content,
        mood: t.mood,
        feltThisCount: t.feltThisCount,
        madeThinkCount: t.madeThinkCount,
        reactionCount: t.feltThisCount + t.madeThinkCount,
        hasReactions: t.feltThisCount + t.madeThinkCount > 0,
        createdAt: t.createdAt.toISOString(),
        canResurface: t.canResurface,
        chosenAsThoughtOfDay: t.chosenAsThoughtOfDay,
      })),
    );
  } catch (err: any) {
    console.error("GET /thoughts/my ERROR:", err);
    res.status(500).json({ error: "Failed to load thoughts" });
  }
});

router.get("/thoughts/daily", async (req, res) => {
  const parsed = GetMyThoughtsQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Missing userId" });
    return;
  }

  const auth = resolveAuthenticatedUserId(req, parsed.data.userId);
  if (!auth.ok) {
    res.status(auth.status).json({ error: auth.error });
    return;
  }

  try {
    const dailyThought = await getOrCreateDailyThought();
    const dateUtc = new Date().toISOString().slice(0, 10);

    // Never expose the selected thought or author identifiers to clients.
    res.json(
      buildPublicDailyThoughtResponse(dailyThought, auth.userId, dateUtc),
    );
  } catch (err: any) {
    console.error("GET /thoughts/daily ERROR:", err);
    res.status(500).json({ error: "Failed to load Thought of the Day" });
  }
});

router.get("/thoughts/receive-count", async (req, res) => {
  const parsed = GetReceiveCountQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Missing userId" });
    return;
  }

  const auth = resolveAuthenticatedUserId(req, parsed.data.userId);
  if (!auth.ok) {
    res.status(auth.status).json({ error: auth.error });
    return;
  }

  const { userId } = auth;
  const startOfDay = getStartOfUtcDay();

  try {
    await ensureAnonymousUser(userId);
    const { thoughtsToday } = await getUserThoughtCounts(userId);

    const [result] = await db
      .select({ count: count() })
      .from(receivesTable)
      .where(
        and(
          eq(receivesTable.userId, userId),
          gte(receivesTable.receivedAt, startOfDay),
        ),
      );

    const usedCount = Number(result?.count ?? 0);

    res.json({
      count: usedCount,
      limit: DAILY_RECEIVE_LIMIT,
      remaining: Math.max(0, DAILY_RECEIVE_LIMIT - usedCount),
      unlockedToday: thoughtsToday > 0,
    });
  } catch (err: any) {
    console.error("GET /thoughts/receive-count ERROR:", err);
    res.status(500).json({ error: "Failed to load receive count" });
  }
});

router.post("/thoughts/:id/react", reactRateLimit, async (req, res) => {
  const paramsParsed = ReactToThoughtParams.safeParse({ id: req.params.id });
  if (!paramsParsed.success) {
    res.status(400).json({ error: "Invalid thought id" });
    return;
  }

  const bodyParsed = ReactToThoughtBody.safeParse(req.body);
  if (!bodyParsed.success) {
    res.status(400).json({ error: "Invalid reaction" });
    return;
  }

  const { id } = paramsParsed.data;
  const auth = resolveAuthenticatedUserId(req, bodyParsed.data.userId);
  if (!auth.ok) {
    res.status(auth.status).json({ error: auth.error });
    return;
  }

  const { userId } = auth;
  const { reactionType } = bodyParsed.data;

  try {
    await ensureAnonymousUser(userId);

    const result = await db.transaction(async (tx) => {
      const reactionLockKey = `${userId}:${id}:${reactionType}`;
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${reactionLockKey}))`,
      );

      const [thought] = await tx
        .select({
          id: thoughtsTable.id,
          userId: thoughtsTable.userId,
          content: thoughtsTable.content,
          mood: thoughtsTable.mood,
          feltThisCount: thoughtsTable.feltThisCount,
          madeThinkCount: thoughtsTable.madeThinkCount,
          createdAt: thoughtsTable.createdAt,
        })
        .from(thoughtsTable)
        .where(and(eq(thoughtsTable.id, id), containment() ? receivedAndAvailable(userId) : undefined));

      if (!thought) return null;

      const [existing] = await tx
        .select({ id: reactionsTable.id })
        .from(reactionsTable)
        .where(
          and(
            eq(reactionsTable.userId, userId),
            eq(reactionsTable.thoughtId, id),
            eq(reactionsTable.reactionType, reactionType),
          ),
        )
        .limit(1);

      if (existing) return { thought, reactionId: null };

      const [reaction] = await tx
        .insert(reactionsTable)
        .values({ userId, thoughtId: id, reactionType })
        .returning({ id: reactionsTable.id });

      const increment =
        reactionType === "felt_this"
          ? { feltThisCount: sql<number>`${thoughtsTable.feltThisCount} + 1` }
          : { madeThinkCount: sql<number>`${thoughtsTable.madeThinkCount} + 1` };

      const [updated] = await tx
        .update(thoughtsTable)
        .set(increment)
        .where(eq(thoughtsTable.id, id))
        .returning({
          id: thoughtsTable.id,
          userId: thoughtsTable.userId,
          content: thoughtsTable.content,
          mood: thoughtsTable.mood,
          feltThisCount: thoughtsTable.feltThisCount,
          madeThinkCount: thoughtsTable.madeThinkCount,
          createdAt: thoughtsTable.createdAt,
        });

      return { thought: updated, reactionId: reaction.id };
    });

    if (!result) {
      res.status(404).json({ error: "Thought not found" });
      return;
    }

    const updated = result.thought;

    if (result.reactionId && updated.userId !== userId) {
      void sendReactionNotification({
        reactionId: result.reactionId,
        reactionType: reactionType as PositiveReactionType,
        thoughtOwnerId: updated.userId,
        reactorId: userId,
      }).catch(() => {
        // Reaction success must never depend on optional push delivery.
      });
    }

    res.json({
      id: updated.id,
      ...(containment() ? {} : { userId: updated.userId }),
      content: updated.content,
      mood: updated.mood,
      feltThisCount: updated.feltThisCount,
      madeThinkCount: updated.madeThinkCount,
      reactionCount: updated.feltThisCount + updated.madeThinkCount,
      hasReactions: updated.feltThisCount + updated.madeThinkCount > 0,
      createdAt: updated.createdAt.toISOString(),
    });
  } catch (err: any) {
    console.error("POST /thoughts/:id/react ERROR:", err);
    res.status(500).json({ error: "Failed to react to thought" });
  }
});

const VALID_REPORT_CATEGORIES = [
  "harmful",
  "abusive",
  "inappropriate",
] as const;
type ReportCategory = (typeof VALID_REPORT_CATEGORIES)[number];

router.post("/thoughts/:id/report", reportRateLimit, async (req, res) => {
  const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(rawId ?? "", 10);
  if (!rawId || !/^\d+$/.test(rawId) || id < 1 || id > 2147483647) {
    res.status(400).json({ error: "Invalid thought id" });
    return;
  }

  const auth = resolveAuthenticatedUserId(req, req.body?.userId);
  if (!auth.ok) {
    res.status(auth.status).json({ error: auth.error });
    return;
  }
  const { userId } = auth;

  const rawCategory = req.body?.category;
  const category: ReportCategory = VALID_REPORT_CATEGORIES.includes(rawCategory)
    ? rawCategory
    : "inappropriate";
  const reactionType = `report:${category}`;

  try {
    await ensureAnonymousUser(userId);

    const [existing] = await db
      .select()
      .from(reactionsTable)
      .where(
        and(
          eq(reactionsTable.thoughtId, id),
          eq(reactionsTable.userId, userId),
          sql`${reactionsTable.reactionType} LIKE 'report%'`,
        ),
      )
      .limit(1);

    if (existing) {
      res.status(200).json({ reported: true });
      return;
    }

    const inserted = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`report:${userId}:${id}`}))`);
      const [prior] = await tx.select({ id: reactionsTable.id }).from(reactionsTable)
        .where(and(eq(reactionsTable.userId, userId), eq(reactionsTable.thoughtId, id),
          sql`${reactionsTable.reactionType} LIKE 'report%'`)).limit(1);
      if (prior) return "existing";
      if (containment()) {
        const [eligible] = await tx.select({ id: thoughtsTable.id }).from(thoughtsTable)
          .where(and(eq(thoughtsTable.id, id), receivedAndAvailable(userId))).limit(1);
        if (!eligible) return "unavailable";
      }
      await tx.insert(reactionsTable).values({ userId, thoughtId: id, reactionType });
      return "inserted";
    });
    if (inserted === "unavailable") {
      res.status(404).json({ error: "Thought not found" });
      return;
    }
    res.status(inserted === "existing" ? 200 : 201).json({ reported: true });
  } catch (err: any) {
    console.error("POST /thoughts/:id/report ERROR:", err);
    res.status(500).json({ error: "Failed to report thought" });
  }
});

export default router;
