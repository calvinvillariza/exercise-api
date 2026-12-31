import { cache } from "./cache";
import { Inflight } from "./in-flight";
import { Result } from "./types/result";

const TTL_MS = 30_000;
const KEYS = {
  list: "salesforce_leads",
  used: "salesforce_demo_requests_today",
};

/** Goes up whenever leads change. A read that began before a change must not
 * be cached after it, or everyone would see the old list for 30s, right when
 * live updates told them to reload. */
let version = 0;

const get = (key: keyof typeof KEYS) => cache.get(KEYS[key]);

const invalidate = () => {
  version++;
  cache.invalidate(KEYS.list);
  cache.invalidate(KEYS.used);
};

/** Runs `fn` once for all concurrent callers and caches a success, unless
 * leads changed while it ran. */
const load = async <T, E>(
  key: keyof typeof KEYS,
  fn: () => Promise<Result<T, E>>,
): Promise<Result<T, E>> => {
  const startedAt = version;
  // The version is part of the key: don't join a read from before a change.
  const result = await Inflight.coalesce(`${KEYS[key]}:v${startedAt}`, fn);

  if (result.ok && version === startedAt)
    cache.set(KEYS[key], result.value, TTL_MS);
  return result;
};

export const LeadsCache = { get, load, invalidate };
