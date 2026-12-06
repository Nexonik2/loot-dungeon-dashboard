import { API_ENDPOINTS, CONTRACTS, LOOT_DUNGEON, getActivePools } from './config.js';
import { getDb } from './db.js';

type BeastStatus =
  | 'staked'
  | 'sold_regular'
  | 'sold_power_form'
  | 'held_power_form'
  | 'held_regular'
  | 'superseded';

interface TransformationResponse {
  dungeon: string;
  cap: number;
  maxPeriod: number;
  totals: {
    claimed: number;
    held: number;
    staked: number;
    unsafeStaked: number;
    mega?: number;
    taken: number;
    evolved?: number;
  };
  species: unknown[];
}

interface RawBeast {
  tokenId: string;
  beastId: number;
  name: string;
  type: string;
  tier: number;
  prefixName?: string | null;
  suffixName?: string | null;
  level: number;
  health: number;
  power: number;
  projectedRank?: number | null;
  adventurersKilled?: number;
  visualEffects?: number;
  cardGrade?: number | null;
  cardCondition?: Record<string, unknown> | null;
  mintedAtBlock: number;
  mintedAtMinute: number;
}

interface BeastsPageResponse {
  items: RawBeast[];
  total: number;
  nextCursor: string | null;
}

interface RawPoolEvent {
  block: number;
  tx: number;
  time: number;
  kind: string;
  spotPrice: string;
  delta?: string | null;
  fee?: string | null;
  protocolFee?: string | null;
  amount?: string | null;
  nftCount?: number | null;
  transactionHash?: string | null;
}

export interface SyncSummary {
  runId: number;
  skipped?: boolean;
  durationMs: number;
  snapshotCaptured: boolean;
  beastsSynced: number;
  beastsUpserted: number;
  stakedCount: number;
  vaultCount: number;
  statusChanges: number;
  poolEventsUpserted: number;
  activePools: number;
}

export type ClaimSyncRunResult =
  | { claimed: true; runId: number }
  | { claimed: false; activeRunId: number; startedAt: string };

const REQUEST_TIMEOUT_MS = 20_000;
const FETCH_MAX_RETRIES = 3;
const FETCH_RETRY_BASE_MS = 1_000;
const PAGE_LIMIT = 100;
const MAX_PAGES = 400;
const BATCH_SIZE = 500;
const SYNC_LOCK_KEY = 18107570;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1_000, 10_000);
  }
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(0, dateMs - Date.now()), 10_000);
  }
  return null;
}

function stableJson(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return value;
    }
  }
  const canonicalize = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(canonicalize);
    if (node && typeof node === 'object') {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(node as Record<string, unknown>).sort()) {
        sorted[key] = canonicalize((node as Record<string, unknown>)[key]);
      }
      return sorted;
    }
    return node;
  };
  return JSON.stringify(canonicalize(parsed));
}

async function fetchJson<T>(url: string): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= FETCH_MAX_RETRIES; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        const err = new Error(`HTTP ${res.status} for ${url}: ${body.slice(0, 200)}`);

        if (attempt < FETCH_MAX_RETRIES && isRetryableStatus(res.status)) {
          const retryAfter = parseRetryAfterMs(res.headers.get('retry-after'));
          const delayMs =
            retryAfter ??
            FETCH_RETRY_BASE_MS * 2 ** attempt + Math.floor(Math.random() * 300);
          console.warn(
            `[sync] retrying (${attempt + 1}/${FETCH_MAX_RETRIES}) after HTTP ${res.status} in ${delayMs}ms: ${url}`,
          );
          lastError = err;
          await sleep(delayMs);
          continue;
        }
        throw err;
      }

      return (await res.json()) as T;
    } catch (err) {
      lastError = err;
      const isHttpNonRetryable =
        err instanceof Error && /^HTTP 4\d\d /.test(err.message) && !/^HTTP (408|425|429) /.test(err.message);
      if (attempt < FETCH_MAX_RETRIES && !isHttpNonRetryable) {
        const delayMs = FETCH_RETRY_BASE_MS * 2 ** attempt + Math.floor(Math.random() * 300);
        const reason = err instanceof Error ? err.message : String(err);
        console.warn(
          `[sync] retrying (${attempt + 1}/${FETCH_MAX_RETRIES}) in ${delayMs}ms for ${url}: ${reason}`,
        );
        await sleep(delayMs);
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`Failed to fetch ${url}`);
}

async function fetchAllBeastPages(extraParams: Record<string, string> = {}): Promise<RawBeast[]> {
  const results: RawBeast[] = [];
  let cursor: string | null = null;
  const seenCursors = new Set<string>();

  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams({
      beast_id_gte: String(LOOT_DUNGEON.beastIdMin),
      beast_id_lte: String(LOOT_DUNGEON.beastIdMax),
      genesis: 'false',
      limit: String(PAGE_LIMIT),
      ...extraParams,
    });
    if (cursor) {
      params.set('cursor', cursor);
    }

    const url = `${API_ENDPOINTS.collectablesBase}/collections/beasts/tokens?${params.toString()}`;
    const data = await fetchJson<BeastsPageResponse>(url);

    if (Array.isArray(data.items) && data.items.length > 0) {
      results.push(...data.items);
    }

    if (!data.nextCursor || seenCursors.has(data.nextCursor) || data.items.length === 0) {
      break;
    }
    seenCursors.add(data.nextCursor);
    cursor = data.nextCursor;
  }

  return results;
}

function isPowerFormVfx(visualEffects: number): boolean {
  return (visualEffects & LOOT_DUNGEON.powerFormVisualEffects) !== 0;
}

function classifyBeast(
  tokenId: string,
  visualEffects: number,
  stakedIds: Set<string>,
  vaultIds: Set<string>,
): BeastStatus {
  if (stakedIds.has(tokenId)) return 'staked';

  const isPowerForm = isPowerFormVfx(visualEffects);
  if (vaultIds.has(tokenId)) {
    return isPowerForm ? 'sold_power_form' : 'sold_regular';
  }
  return isPowerForm ? 'held_power_form' : 'held_regular';
}

function chunk<T>(arr: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

async function syncTransformationSnapshot() {
  const sql = getDb();
  const url = `${API_ENDPOINTS.v2Base}/loot/transformation?dungeon=${CONTRACTS.dungeon}`;
  const data = await fetchJson<TransformationResponse>(url);

  await sql`
    INSERT INTO transformation_snapshots (
      dungeon_address,
      cap,
      max_period,
      claimed,
      held,
      staked,
      unsafe_staked,
      taken,
      power_form_count,
      evolved_count,
      totals_json,
      species_json
    )
    VALUES (
      ${data.dungeon.toLowerCase()},
      ${data.cap},
      ${data.maxPeriod},
      ${data.totals.claimed ?? 0},
      ${data.totals.held ?? 0},
      ${data.totals.staked ?? 0},
      ${data.totals.unsafeStaked ?? 0},
      ${data.totals.taken ?? 0},
      ${data.totals.mega ?? data.totals.evolved ?? 0},
      ${data.totals.evolved ?? data.totals.mega ?? 0},
      ${JSON.stringify(data.totals)}::jsonb,
      ${JSON.stringify(data.species)}::jsonb
    )
  `;
}

async function syncPoolEvents(): Promise<{ upserted: number; activePools: number }> {
  const activePools = getActivePools();
  if (activePools.length === 0) {
    return { upserted: 0, activePools: 0 };
  }

  const sql = getDb();
  const poolByAddress = new Map(activePools.map((p) => [p.address, p]));
  const pairsParam = activePools.map((p) => p.address).join(',');
  const url = `${API_ENDPOINTS.collectablesBase}/pools/history?pairs=${pairsParam}`;

  const [raw, existingRows] = await Promise.all([
    fetchJson<Record<string, unknown>>(url),
    sql`
      SELECT
        pool_address,
        transaction_hash,
        tx,
        tier,
        form,
        spot_price_wei::text AS spot_price_wei,
        amount_wei::text AS amount_wei,
        nft_count
      FROM pool_events
    `,
  ]);
  const existingEvents = new Map<string, string>();
  for (const r of existingRows) {
    const key = `${String(r.pool_address).toLowerCase()}|${String(r.transaction_hash).toLowerCase()}|${Number(r.tx)}`;
    const sig = `${Number(r.tier)}|${String(r.form)}|${String(r.spot_price_wei)}|${r.amount_wei === null ? '' : String(r.amount_wei)}|${r.nft_count === null ? '' : Number(r.nft_count)}`;
    existingEvents.set(key, sig);
  }

  const pairsObj = (
    raw && typeof raw === 'object' && 'pairs' in raw && raw.pairs && typeof raw.pairs === 'object'
      ? raw.pairs
      : raw
  ) as Record<string, RawPoolEvent[]>;

  const rows: Array<{
    poolAddress: string;
    txHash: string;
    tx: number;
    tier: number;
    form: string;
    block: number;
    eventTime: number;
    kind: string;
    spotPriceWei: string;
    delta: string | null;
    amountWei: string | null;
    nftCount: number | null;
    protocolFeeWei: string | null;
    feeWei: string | null;
  }> = [];

  for (const [addrKey, events] of Object.entries(pairsObj)) {
    const pool = poolByAddress.get(addrKey.toLowerCase());
    if (!pool || !Array.isArray(events)) continue;

    for (const ev of events) {
      const txHash = ev.transactionHash ? ev.transactionHash.toLowerCase() : 'seed';
      const amountWei = ev.amount ?? null;
      const nftCount = ev.nftCount ?? null;
      const key = `${pool.address}|${txHash}|${ev.tx}`;
      const sig = `${pool.tier}|${pool.form}|${ev.spotPrice}|${amountWei ?? ''}|${nftCount ?? ''}`;
      if (existingEvents.get(key) === sig) continue;

      rows.push({
        poolAddress: pool.address,
        // Seed events have transactionHash: null; normalize to 'seed' for non-null PK
        txHash,
        tx: ev.tx,
        tier: pool.tier,
        form: pool.form,
        block: ev.block,
        eventTime: ev.time,
        kind: ev.kind,
        spotPriceWei: ev.spotPrice,
        delta: ev.delta ?? null,
        amountWei,
        nftCount,
        protocolFeeWei: ev.protocolFee ?? null,
        feeWei: ev.fee ?? null,
      });
    }
  }

  for (const batch of chunk(rows, BATCH_SIZE)) {
    await sql.query(
      `
      INSERT INTO pool_events (
        pool_address, transaction_hash, tx, tier, form, block, event_time,
        kind, spot_price_wei, delta, amount_wei, nft_count, protocol_fee_wei, fee_wei
      )
      SELECT *
      FROM UNNEST(
        $1::text[], $2::text[], $3::int[], $4::smallint[], $5::text[],
        $6::bigint[], $7::bigint[], $8::text[], $9::numeric[], $10::numeric[],
        $11::numeric[], $12::int[], $13::numeric[], $14::numeric[]
      )
      ON CONFLICT (pool_address, transaction_hash, tx)
      DO UPDATE SET
        tier = EXCLUDED.tier,
        form = EXCLUDED.form,
        spot_price_wei = EXCLUDED.spot_price_wei,
        amount_wei = EXCLUDED.amount_wei,
        nft_count = EXCLUDED.nft_count
      `,
      [
        batch.map((r) => r.poolAddress),
        batch.map((r) => r.txHash),
        batch.map((r) => r.tx),
        batch.map((r) => r.tier),
        batch.map((r) => r.form),
        batch.map((r) => r.block),
        batch.map((r) => r.eventTime),
        batch.map((r) => r.kind),
        batch.map((r) => r.spotPriceWei),
        batch.map((r) => r.delta),
        batch.map((r) => r.amountWei),
        batch.map((r) => r.nftCount),
        batch.map((r) => r.protocolFeeWei),
        batch.map((r) => r.feeWei),
      ],
    );
  }

  return { upserted: rows.length, activePools: activePools.length };
}

async function syncBeastsAndStatuses() {
  const sql = getDb();

  // Fetch full Loot Dungeon catalog + both ownership passes concurrently
  const [allBeasts, stakedBeasts, vaultBeasts, existingRows] = await Promise.all([
    fetchAllBeastPages({ sort: 'minted_at_block', order: 'desc' }),
    fetchAllBeastPages({ owner: CONTRACTS.dungeon }),
    fetchAllBeastPages({ owner: CONTRACTS.buybackVault }),
    sql`
      SELECT
        token_id,
        level,
        health,
        power,
        projected_rank,
        adventurers_killed,
        visual_effects,
        card_grade,
        card_condition,
        status
      FROM beasts
    `,
  ]);

  const stakedIds = new Set(stakedBeasts.map((b) => String(b.tokenId)));
  const vaultIds = new Set(vaultBeasts.map((b) => String(b.tokenId)));
  const existingBeasts = new Map<
    string,
    {
      status: string;
      sig: string;
    }
  >(
    existingRows.map((r) => {
      const status = String(r.status);
      const sig = [
        Number(r.level),
        Number(r.health),
        Number(r.power),
        r.projected_rank === null ? '' : Number(r.projected_rank),
        Number(r.adventurers_killed),
        Number(r.visual_effects),
        r.card_grade === null ? '' : Number(r.card_grade),
        stableJson(r.card_condition) ?? '',
        status,
      ].join('|');
      return [String(r.token_id), { status, sig }];
    }),
  );

  // Deduplicate by tokenId in case pagination shifts while mints happen mid-sync
  const byTokenId = new Map<string, RawBeast>();
  for (const b of allBeasts) {
    byTokenId.set(String(b.tokenId), b);
  }

  const normalized = Array.from(byTokenId.values()).map((b) => {
    const tokenId = String(b.tokenId);
    const visualEffects = b.visualEffects ?? 0;
    const status = classifyBeast(tokenId, visualEffects, stakedIds, vaultIds);
    return {
      tokenId,
      beastId: b.beastId,
      name: b.name,
      type: b.type,
      tier: b.tier,
      prefixName: b.prefixName ?? null,
      suffixName: b.suffixName ?? null,
      level: b.level,
      health: b.health,
      power: b.power,
      projectedRank: b.projectedRank ?? null,
      adventurersKilled: b.adventurersKilled ?? 0,
      visualEffects,
      cardGrade: b.cardGrade ?? null,
      cardConditionText: stableJson(b.cardCondition),
      mintedAtBlock: b.mintedAtBlock,
      mintedAtMinute: b.mintedAtMinute,
      status,
    };
  });

  const regularCandidates = new Map<string, typeof normalized>();
  for (const b of normalized) {
    if (b.status !== 'held_regular') continue;
    const key = `${b.beastId}|${b.prefixName ?? ''}|${b.suffixName ?? ''}|${b.visualEffects}`;
    const list = regularCandidates.get(key) ?? [];
    list.push(b);
    regularCandidates.set(key, list);
  }

  for (const pf of normalized) {
    if (!isPowerFormVfx(pf.visualEffects)) continue;
    const baseVfx = pf.visualEffects & ~LOOT_DUNGEON.powerFormVisualEffects;
    const key = `${pf.beastId}|${pf.prefixName ?? ''}|${pf.suffixName ?? ''}|${baseVfx}`;
    const list = regularCandidates.get(key);
    if (!list || list.length === 0) continue;

    // Prefer exact card_condition fingerprint match, else oldest token minted at/before conversion
    let matchIdx = list.findIndex(
      (c) =>
        c.status === 'held_regular' &&
        c.cardConditionText !== null &&
        c.cardConditionText === pf.cardConditionText,
    );
    if (matchIdx === -1) {
      let bestBlock = Number.POSITIVE_INFINITY;
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (
          c.status === 'held_regular' &&
          c.mintedAtBlock <= pf.mintedAtBlock &&
          c.mintedAtBlock < bestBlock
        ) {
          bestBlock = c.mintedAtBlock;
          matchIdx = i;
        }
      }
    }
    if (matchIdx !== -1) {
      list[matchIdx].status = 'superseded';
    }
  }

  const statusChanges: Array<{ tokenId: string; oldStatus: string; newStatus: string }> = [];
  const toUpsert: typeof normalized = [];

  for (const b of normalized) {
    const prev = existingBeasts.get(b.tokenId);
    if (prev && prev.status !== b.status) {
      statusChanges.push({
        tokenId: b.tokenId,
        oldStatus: prev.status,
        newStatus: b.status,
      });
    }

    const sig = [
      b.level,
      b.health,
      b.power,
      b.projectedRank ?? '',
      b.adventurersKilled,
      b.visualEffects,
      b.cardGrade ?? '',
      b.cardConditionText ?? '',
      b.status,
    ].join('|');

    if (!prev || prev.sig !== sig) {
      toUpsert.push(b);
    }
  }

  for (const batch of chunk(toUpsert, BATCH_SIZE)) {
    await sql.query(
      `
      INSERT INTO beasts (
        token_id, beast_id, name, type, tier, prefix_name, suffix_name,
        level, health, power, projected_rank, adventurers_killed,
        visual_effects, card_grade, card_condition,
        minted_at_block, minted_at_minute, status, updated_at
      )
      SELECT
        t.token_id, t.beast_id, t.name, t.type, t.tier, t.prefix_name, t.suffix_name,
        t.level, t.health, t.power, t.projected_rank, t.adventurers_killed,
        t.visual_effects, t.card_grade, t.card_condition_text::jsonb,
        t.minted_at_block, t.minted_at_minute, t.status, NOW()
      FROM UNNEST(
        $1::text[], $2::int[], $3::text[], $4::text[], $5::smallint[],
        $6::text[], $7::text[], $8::int[], $9::int[], $10::int[],
        $11::int[], $12::int[], $13::int[], $14::smallint[], $15::text[],
        $16::bigint[], $17::bigint[], $18::text[]
      ) AS t(
        token_id, beast_id, name, type, tier, prefix_name, suffix_name,
        level, health, power, projected_rank, adventurers_killed,
        visual_effects, card_grade, card_condition_text,
        minted_at_block, minted_at_minute, status
      )
      ON CONFLICT (token_id)
      DO UPDATE SET
        level = EXCLUDED.level,
        health = EXCLUDED.health,
        power = EXCLUDED.power,
        projected_rank = EXCLUDED.projected_rank,
        adventurers_killed = EXCLUDED.adventurers_killed,
        visual_effects = EXCLUDED.visual_effects,
        card_grade = EXCLUDED.card_grade,
        card_condition = EXCLUDED.card_condition,
        status = EXCLUDED.status,
        updated_at = NOW()
      `,
      [
        batch.map((b) => b.tokenId),
        batch.map((b) => b.beastId),
        batch.map((b) => b.name),
        batch.map((b) => b.type),
        batch.map((b) => b.tier),
        batch.map((b) => b.prefixName),
        batch.map((b) => b.suffixName),
        batch.map((b) => b.level),
        batch.map((b) => b.health),
        batch.map((b) => b.power),
        batch.map((b) => b.projectedRank),
        batch.map((b) => b.adventurersKilled),
        batch.map((b) => b.visualEffects),
        batch.map((b) => b.cardGrade),
        batch.map((b) => b.cardConditionText),
        batch.map((b) => b.mintedAtBlock),
        batch.map((b) => b.mintedAtMinute),
        batch.map((b) => b.status),
      ],
    );
  }

  for (const batch of chunk(statusChanges, BATCH_SIZE)) {
    await sql.query(
      `
      INSERT INTO beast_status_changes (token_id, old_status, new_status)
      SELECT *
      FROM UNNEST($1::text[], $2::text[], $3::text[])
      `,
      [
        batch.map((c) => c.tokenId),
        batch.map((c) => c.oldStatus),
        batch.map((c) => c.newStatus),
      ],
    );
  }

  return {
    beastsSynced: normalized.length,
    beastsUpserted: toUpsert.length,
    stakedCount: stakedIds.size,
    vaultCount: vaultIds.size,
    statusChanges: statusChanges.length,
  };
}

export async function claimSyncRun(): Promise<ClaimSyncRunResult> {
  const sql = getDb();

  const [, , activeRows, insertedRows] = await sql.transaction((txn) => [
    txn`SELECT pg_advisory_xact_lock(${SYNC_LOCK_KEY})`,
    txn`
      UPDATE sync_runs
      SET
        finished_at = NOW(),
        status = 'error',
        error_message = 'Marked stale: previous sync did not finish within 6 minutes'
      WHERE status = 'running'
        AND started_at < NOW() - INTERVAL '6 minutes'
    `,
    txn`
      SELECT id, started_at
      FROM sync_runs
      WHERE status = 'running'
      ORDER BY started_at DESC
      LIMIT 1
    `,
    txn`
      INSERT INTO sync_runs (status)
      SELECT 'running'
      WHERE NOT EXISTS (
        SELECT 1 FROM sync_runs WHERE status = 'running'
      )
      RETURNING id
    `,
  ]);

  if (insertedRows.length > 0) {
    return { claimed: true, runId: Number(insertedRows[0].id) };
  }

  const active = activeRows[0];
  return {
    claimed: false,
    activeRunId: active ? Number(active.id) : -1,
    startedAt: active?.started_at ? String(active.started_at) : new Date().toISOString(),
  };
}

export async function runFullSync(options?: { runId?: number }): Promise<SyncSummary> {
  const startedAt = Date.now();
  const sql = getDb();

  let runId = options?.runId;
  if (runId === undefined) {
    const claim = await claimSyncRun();
    if (!claim.claimed) {
      return {
        runId: claim.activeRunId,
        skipped: true,
        durationMs: Date.now() - startedAt,
        snapshotCaptured: false,
        beastsSynced: 0,
        beastsUpserted: 0,
        stakedCount: 0,
        vaultCount: 0,
        statusChanges: 0,
        poolEventsUpserted: 0,
        activePools: 0,
      };
    }
    runId = claim.runId;
  }

  try {
    // Capture perishable snapshot first, then sync pools & beasts
    await syncTransformationSnapshot();
    const [poolStats, beastStats] = await Promise.all([
      syncPoolEvents(),
      syncBeastsAndStatuses(),
    ]);

    await sql`
      UPDATE sync_runs
      SET
        finished_at = NOW(),
        status = 'ok',
        beasts_synced = ${beastStats.beastsSynced},
        status_changes = ${beastStats.statusChanges},
        pool_events_upserted = ${poolStats.upserted}
      WHERE id = ${runId}
    `;

    return {
      runId,
      durationMs: Date.now() - startedAt,
      snapshotCaptured: true,
      beastsSynced: beastStats.beastsSynced,
      beastsUpserted: beastStats.beastsUpserted,
      stakedCount: beastStats.stakedCount,
      vaultCount: beastStats.vaultCount,
      statusChanges: beastStats.statusChanges,
      poolEventsUpserted: poolStats.upserted,
      activePools: poolStats.activePools,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await sql`
      UPDATE sync_runs
      SET
        finished_at = NOW(),
        status = 'error',
        error_message = ${message.slice(0, 1000)}
      WHERE id = ${runId}
    `;
    throw err;
  }
}