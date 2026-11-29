import fs from "fs";
import path from "path";
import { Request, Response } from "express";
import { mapResult } from "../helpers/result.helper";
import { Result } from "../types/result";
import { cache } from "../cache";
import { DB_Product } from "../db/product";
import { Inflight } from "../in-flight";
import { Order } from "../types/order";
import * as crypto from "crypto";
import { LoginService } from "../services/login.service";
import { URLSearchParams } from "url";
import { jwtVerify } from "jose";

const STORAGE_DIR = path.join(__dirname, "..", "..", "storage");

/**
 * Logs in the order 1, 4, 3, 2 — never 1, 2, 3, 4 — because of how the Node
 * event loop schedules work relative to the call stack:
 *
 * 1. "1" and "4" are plain synchronous statements, so they execute
 *    immediately as the function body runs, in source order, before the
 *    stack unwinds.
 * 2. `setTimeout(..., 0)` does not queue a callback for "0ms from now"; it
 *    hands the callback to libuv's timer subsystem, which will only surface
 *    it on a future iteration of the event loop's timers phase — at minimum
 *    one full loop tick away, regardless of the delay value.
 * 3. `Promise.resolve().then(...)` schedules its callback on the microtask
 *    queue, not the macrotask/timer queue. Microtasks are drained completely
 *    by the JS engine immediately after the current synchronous execution
 *    context finishes (i.e. once the call stack is empty) and BEFORE the
 *    event loop is allowed to advance to any other phase, including timers.
 * 4. So the runtime order is: run synchronous code to completion (1, 4) ->
 *    drain the microtask queue (3) -> proceed to the timers phase on a later
 *    loop iteration (2). Microtasks always win the race against a 0ms timer
 *    because they're not competing for the same queue — they're checked at
 *    an earlier point in the loop, every single tick.
 */
const getNodeEventLoop = async (req: Request, res: Response) => {
  // Record the order as well as logging it, so a client can see what the
  // server actually ran, not just the terminal.
  const order: string[] = [];
  const log = (step: string) => {
    console.log(step);
    order.push(step);
  };

  log("1");

  setTimeout(() => {
    log("2");
    // Respond from the timer: it runs last, so all four steps are recorded.
    res.status(200).json({ order });
  }, 0);

  Promise.resolve().then(() => log("3"));

  log("4");
};

/**
 * Deliberately naive primality check — O(n) trial division instead of the
 * standard O(sqrt(n)) (looping only up to `Math.sqrt(n)` and skipping even
 * numbers past 2). This is intentional: it maximizes CPU time spent per call
 * so the caller can reliably block the event loop for demonstration purposes.
 */
const isPrimeSync = (n: number): boolean => {
  if (n < 2) return false;
  for (let i = 2; i < n; i++) {
    if (n % i === 0) return false;
  }
  return true;
};

/**
 * This handler runs entirely synchronously and blocks the event loop for
 * the full duration of the computation — here's the technical reason why:
 *
 * 1. Node runs all JS on a single main thread. There is no background
 *    thread executing this for-loop; the same thread that would otherwise
 *    be polling epoll/IOCP for other requests' I/O, running timers, or
 *    draining microtask queues is instead stuck evaluating isPrimeSync in
 *    a tight synchronous loop.
 * 2. Because none of this code performs I/O (no `await`, no callback-based
 *    API), there is no point where control is ever yielded back to the
 *    event loop. The call stack stays non-empty from the first `isPrimeSync`
 *    call until the entire `for (let i = 2; i <= limit; i++)` loop finishes.
 * 3. Consequently, every other in-flight request on this Node process —
 *    including ones that only need to do trivial synchronous work — must
 *    wait, since the event loop can't service any other phase (timers,
 *    I/O callbacks, microtasks) until this handler returns control by
 *    calling `res.status(200).json(results)`.
 * 4. This is the practical cost of CPU-bound work in Node: it doesn't
 *    parallelize across requests the way I/O-bound work does. Fixing it
 *    would require moving the computation off the main thread (e.g. a
 *    worker_thread) or yielding periodically (e.g. chunking the loop with
 *    `setImmediate`) so the event loop gets a chance to run other phases.
 */
const getCpuHeavy = (req: Request, res: Response) => {
  const limit = Number(req.query.limit) || 200000;

  const start = Date.now();
  const primes: number[] = [];
  for (let i = 2; i <= limit; i++) {
    if (isPrimeSync(i)) primes.push(i);
  }
  const durationMs = Date.now() - start;
  const results = { limit, count: primes.length, durationMs };

  console.log(results);

  res.status(200).json(results);
};

/**
 * Validates `req.query.input` as a plausible age (a number in [0, 150]) and
 * responds with a `Result<{ input: number }, string>` JSON body:
 * - `{ ok: false, error }` when the input isn't a number or falls outside
 *   the valid range.
 * - `{ ok: true, value: { input } }` otherwise, with the validated number
 *   wrapped via `mapResult` rather than returned bare.
 *
 * Always responds with HTTP 200 — validation failure is communicated through
 * the `ok` flag in the body, not the status code.
 */
const genericConstrain = (req: Request, res: Response) => {
  const n = Number(req.query.input);

  const result: Result<number, string> = isNaN(n)
    ? { ok: false, error: `"${req.query.input}" is not a number` }
    : n < 0 || n > 150
      ? { ok: false, error: `${n} is not a plausible age` }
      : { ok: true, value: n };

  return res.status(200).json(mapResult(result, (value) => ({ input: value })));
};

/**
 * Copies a file the naive way: reads the entire file into a single in-memory
 * Buffer, then writes that whole Buffer back out.
 *
 * `fs.readFileSync`/`fs.writeFileSync` issue their syscalls directly on the
 * main thread — unlike the async fs APIs, they are NOT offloaded to libuv's
 * threadpool. That makes this synchronous and event-loop-blocking for the
 * entire duration of both the read and the write, exactly like `isPrimeSync`
 * above. Memory use also scales with file size: the whole file must fit in
 * the process's heap as one Buffer before a single byte is written out,
 * which caps out entirely for files larger than available memory (or
 * Node's ~2GB Buffer size limit on 32-bit builds).
 */
const copyBuffered = (inputPath: string, outputPath: string): number => {
  const start = Date.now();
  const data = fs.readFileSync(inputPath);
  fs.writeFileSync(outputPath, data);
  return Date.now() - start;
};

/**
 * Copies a file via streams: `.pipe()` reads fixed-size chunks
 * (default `highWaterMark` of 64KB) from a readable stream and writes each
 * chunk to a writable stream as it arrives.
 *
 * This stays non-blocking because the underlying `fs` stream implementation
 * uses the async fs APIs, whose actual disk I/O is offloaded to libuv's
 * threadpool; only the small, fast "chunk is ready" callback runs on the
 * main thread, so the event loop is free to service other requests between
 * chunks. Memory use is bounded by the chunk size, not the file size — a
 * 10GB file costs the same handful of KB in memory as a 10MB one.
 * `.pipe()` also applies backpressure automatically: if the writable side
 * falls behind, it pauses the readable side until the write buffer drains,
 * so a slow destination can't cause unbounded memory growth.
 */
const copyStreamed = (
  inputPath: string,
  outputPath: string,
): Promise<number> => {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const readStream = fs.createReadStream(inputPath);
    const writeStream = fs.createWriteStream(outputPath);

    readStream.on("error", reject);
    writeStream.on("error", reject);
    writeStream.on("finish", () => resolve(Date.now() - start));

    readStream.pipe(writeStream);
  });
};

/**
 * Copies `storage/big-file.txt` twice — once with `copyBuffered`, once with
 * `copyStreamed` — and returns how long each approach took, so the
 * event-loop-blocking cost of the naive buffered approach can be observed
 * directly against the non-blocking streamed approach.
 */
const getFileIo = async (req: Request, res: Response) => {
  const inputPath = path.join(STORAGE_DIR, "big-file.txt");

  if (!fs.existsSync(inputPath)) {
    return res
      .status(404)
      .json({ ok: false, error: `${inputPath} does not exist` });
  }

  const bufferedDurationMs = copyBuffered(
    inputPath,
    path.join(STORAGE_DIR, "big-file.buffered-copy.txt"),
  );
  const streamedDurationMs = await copyStreamed(
    inputPath,
    path.join(STORAGE_DIR, "big-file.streamed-copy.txt"),
  );

  const results = { bufferedDurationMs, streamedDurationMs };

  console.log(results);

  res.status(200).json(results);
};

/**
 * Demonstrates cache-aside (lazy-loading) caching: the handler itself decides
 * when to populate the cache, rather than the cache sitting transparently in
 * front of every read.
 *
 * 1. On each request, `cache.get` is checked first for `product_<id>`. A hit
 *    returns immediately with `source: "cache"` — no DB call, no simulated
 *    `DB_LATENCY_MS` (2000ms) delay from `DB_Product.getProductById`.
 * 2. On a miss, the product is fetched from the DB (paying the full
 *    latency), then written into the cache with a 10s TTL via `cache.set`
 *    before the response is sent with `source: "db"`.
 * 3. Because the cache is a plain in-memory `Map` (see `../cache`), it is
 *    process-local: it will not be shared across multiple app instances, and
 *    it is wiped on restart.
 * 4. The DB fetch on a miss is wrapped in `Inflight.coalesce` (see
 *    `../in-flight`), keyed on `cache_key`. If several requests miss the
 *    cache for the same product before the first DB call resolves, they all
 *    share that one in-flight call instead of each issuing their own —
 *    without this, a burst of concurrent requests for a not-yet-cached
 *    product would each pay the full `DB_LATENCY_MS` and hit the DB
 *    redundantly.
 *
 * Compare the `durationMs` logged on a cache hit vs. a miss to see the
 * latency the cache is saving.
 */
const getProduct = async (req: Request, res: Response) => {
  const id = +req.params.id;
  const start = Date.now();
  const cache_key = `product_${id}`;

  const cached = cache.get(cache_key);

  if (cached) {
    console.log(`[CACHE HIT]  product ${id} served in ${Date.now() - start}ms`);
    return res.json({ source: "cache", ...cached });
  }

  const product = await Inflight.coalesce(cache_key, () =>
    DB_Product.getProductById(id),
  );

  if (!product) return res.status(404).json({ error: "not found" });

  cache.set(cache_key, product, 10_000);
  console.log(
    `[CACHE MISS] product ${id} fetched from DB in ${Date.now() - start}ms, now cached`,
  );

  return res.status(200).json({
    source: "db",
    ...product,
  });
};

/**
 * Demonstrates cache invalidation on write: this is the "write-through
 * invalidate" half of the cache-aside pattern used by `getProduct` above.
 *
 * The DB is updated directly via `DB_Product.updateDirectly`, then
 * `cache.invalidate` deletes the now-stale `product_<id>` entry so the next
 * `getProduct` call is forced to miss and re-fetch fresh data from the DB
 * rather than serving the old cached value for up to its remaining TTL.
 *
 * Skipping this invalidation step is a classic cause of stale-read bugs:
 * without it, a client could keep seeing pre-update data for up to 10s (the
 * TTL set in `getProduct`) after a successful write.
 */
const updateProduct = async (req: Request, res: Response) => {
  const id = +req.params.id;
  const updated = await DB_Product.updateDirectly(id, req.body);

  cache.invalidate(`product_${id}`);

  console.log(`[WRITE] product ${id} updated via the app's API`);

  res.status(200).json(updated);
};

/**
 * Exposes the entire in-memory cache store for inspection (see
 * `cache.debugDump` in `../cache`), returning every key's cached value
 * alongside `msRemaining` — how long until that entry's TTL expires.
 *
 * Useful for observing the cache-aside behavior in `getProduct`/
 * `updateProduct` directly: e.g. confirm a `product_<id>` entry appears
 * after a cache miss, and disappears immediately after an update.
 * Debug-only — a real API would never expose its full cache contents.
 */
const debugCache = async (req: Request, res: Response) => {
  res.status(200).json(cache.debugDump());
};

/**
 * Demonstrates why a discriminated union (`Order`, in `../types/order`) is
 * safer than a flat interface with optional fields (`IOrder`, in
 * `../interfaces/IOrder`) for modeling a value whose shape depends on its
 * own state.
 *
 * `Order` is `{ status: "pending"; id } | { status: "shipped"; id;
 * trackingNumber }` — `trackingNumber` only exists on the `"shipped"` member.
 * Switching on `order.status` lets TypeScript narrow the union per branch:
 * in the `"pending"` case `order.trackingNumber` is a compile error (the
 * property isn't there), and in the `"shipped"` case `order.trackingNumber`
 * is a plain, definitely-defined `string` — no `!`, no optional chaining.
 *
 * `IOrder` instead models the same data as `{ id; status; trackingNumber?:
 * string }`. That compiles for both statuses, but it means
 * `trackingNumber` is `string | undefined` everywhere, even in code that
 * "knows" the order has shipped. The commented-out line below is what that
 * forces in practice: a developer reaches for the `!` non-null assertion to
 * silence the compiler instead of checking `status` first. TypeScript can't
 * verify that promise — if it's ever wrong (e.g. a shipped order was
 * created without a tracking number), the `!` turns what would've been a
 * caught-at-compile-time bug into a runtime `undefined` bug.
 */
const typeDiscriminatedUnion = async (req: Request, res: Response) => {
  const order: Order = req.body;

  let message = "";

  /** We MUST narrow on `status` before trackingNumber is even visible to us —
   * TypeScript will not let us access `order.trackingNumber` in the "pending"
   * branch, because that property doesn't exist on that branch of the union.
   */
  switch (order.status) {
    case "pending":
      message = `Order #${order.id} has not shipped yet — no label to print.`;
      break;
    case "shipped":
      /** Inside this branch, TS KNOWS order.trackingNumber is a real string.
       * No `!`, no optional chaining, no runtime risk — just a normal property.
       */
      message = `Shipping label for order #${order.id}: tracking ${order.trackingNumber.toUpperCase()}`;
      break;
  }

  /** Using IOrder
   * TypeScript's strict null checks WILL warn here, because trackingNumber
   * is `string | undefined`. This is realistic: a developer confident that
   * "shipped orders always have tracking" silences the warning with `!`
   * (the non-null assertion) instead of actually checking `status` first.
   * That `!` is a promise to the compiler: "trust me, this is never undefined."
   * The type system has no way to verify that promise is true.
   */
  // const message = `Shipping label for order #${order.id}: tracking ${order.trackingNumber!.toUpperCase()}`;

  console.log("Attempting to print a shipping label for a pending order...");
  console.log(message);

  res.status(200).json({
    message,
  });
};

/** Step 1: User LOGIN */
const login = async (req: Request, res: Response) => {
  const state = LoginService.base64Url(crypto.randomBytes(16));
  const nonce = LoginService.base64Url(crypto.randomBytes(16));
  const codeVerifier = LoginService.base64Url(crypto.randomBytes(32));
  const codeChallenge = crypto
    .createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");

  LoginService.pendingLogins.set(state, {
    codeVerifier,
    nonce,
    createdAt: Date.now(),
  });

  const authUrl = new URL(`${LoginService.IDP_ISSUER}/authorize`);

  authUrl.searchParams.set("client_id", LoginService.CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", LoginService.REDIRECT_URI);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("nonce", nonce);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("scope", "openid profile");

  console.log(`[SP] Redirect to IdP for login. state=${state}`);

  res.redirect(authUrl.toString());
};

/** Step 2: IdP redirects the browser back here with a code */
const loginCallback = async (req: Request, res: Response) => {
  const { code, state } = req.query;

  const pending = LoginService.pendingLogins.get(state);

  if (!pending) {
    return res
      .status(400)
      .send(
        "Unknown or expired state - possible CSRF, or you refreshed this page.",
      );
  }

  /** single-use, just like the auth code itself */
  LoginService.pendingLogins.delete(state);

  console.log("[SP] Callback received. Exchanging code tokens...");

  const tokenRes = await fetch(`${LoginService.IDP_BASE_URL}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code as string,
      redirect_uri: LoginService.REDIRECT_URI,
      client_id: LoginService.CLIENT_ID,
      code_verifier: pending.codeVerifier, // proves WE started this flow
    }),
  });

  if (!tokenRes.ok) {
    const err = await tokenRes.json();
    return res
      .status(400)
      .send(`Token exchange failed: ${JSON.stringify(err)}`);
  }

  const tokens = await tokenRes.json();

  /** --- Validate the ID token ourselves - never trust it blindly --- */
  const { payload: idTokenClaims } = await jwtVerify(
    tokens.id_token,
    LoginService.JWKS,
    {
      issuer: LoginService.IDP_ISSUER,
      audience: LoginService.CLIENT_ID,
    },
  );

  if (idTokenClaims.nonce !== pending.nonce) {
    return res
      .status(400)
      .send("Nonce mismatch - possible replay attack. Rejecting lgoin.");
  }

  console.log(`[SP] ID token verified. Logged in as: ${idTokenClaims.email}`);

  /** --- Create our own session, store tokens server-side --- */
  const sessionId = LoginService.base64Url(crypto.randomBytes(24));

  LoginService.sessions.set(sessionId, {
    accessToken: tokens.access_token,
    user: {
      sub: idTokenClaims.sub,
      name: idTokenClaims.name,
      email: idTokenClaims.email,
    },
  });

  /** httpOnly cookie — matches the lesson from the localStorage/cookie security
   * question earlier: the access token itself never touches browser JS.
   */
  res.cookie("session_id", sessionId, { httpOnly: true, sameSite: "lax" });
  res.redirect("/api/exercise/profile");
};

/** Step 3: a protected page that calls the resource API on the User's behalf */
const getProfile = async (req: Request, res: Response) => {
  const sessionId = req.cookies.session_id;
  const session = LoginService.sessions.get(sessionId);

  if (!session)
    return res.status(401).send("Not logged in. Go to /login first.");

  const apiRes = await fetch(`${LoginService.RESOURCE_API}/me`, {
    headers: {
      Authorization: `Bearer ${session.accessToken}`,
    },
  });

  if (!apiRes.ok)
    return res
      .status(apiRes.status)
      .send(`Resource API rejected our access token: ${await apiRes.text()}`);

  const apiData = await apiRes.json();

  /** `session.user`/`apiData` came from the IdP/resource API, not from this
   * request, but they're still attacker-influenced (a hostile IdP or a
   * compromised resource API could inject markup) — escape before
   * interpolating into HTML to avoid a reflected-XSS-via-trusted-source bug.
   */
  const escapeHtml = (value: unknown) =>
    String(value).replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c]!,
    );

  res.send(`
    <!doctype html>
    <html>
      <head><title>Profile</title></head>
      <body>
        <h1>Welcome, ${escapeHtml(session.user.name)}</h1>
        <p>Email: ${escapeHtml(session.user.email)}</p>
        <p>Subject: ${escapeHtml(session.user.sub)}</p>
        <h2>Resource API data</h2>
        <pre>${escapeHtml(JSON.stringify(apiData, null, 2))}</pre>

        <p><a href="/api/exercise/logout">Log out</a></p>
      </body>
    </html>
  `);
};

const logout = async (req: Request, res: Response) => {
  LoginService.sessions.delete(req.cookies.session_id);
  res.clearCookie("session_id");
  res.send('Logged out. <a href="/api/exercise/login">Login in again</a>');
};

export const ExerciseController = {
  getNodeEventLoop,
  getCpuHeavy,
  genericConstrain,
  getFileIo,
  getProduct,
  updateProduct,
  debugCache,
  typeDiscriminatedUnion,
  login,
  getProfile,
  logout,
  loginCallback,
};
