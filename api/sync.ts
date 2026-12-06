import { timingSafeEqual } from 'node:crypto';
import { waitUntil } from '@vercel/functions';
import { claimSyncRun, runFullSync } from '../server/sync.js';

function isAuthorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;

  const header = request.headers.get('authorization') ?? '';
  const expected = `Bearer ${secret}`;
  if (header.length !== expected.length) return false;

  return timingSafeEqual(Buffer.from(header), Buffer.from(expected));
}

function wantsSynchronousResponse(request: Request): boolean {
  try {
    const { searchParams } = new URL(request.url);
    return searchParams.get('sync') === '1' || searchParams.get('wait') === '1';
  } catch {
    return false;
  }
}

async function handleSync(request: Request): Promise<Response> {
  if (!process.env.CRON_SECRET) {
    return Response.json(
      { error: 'CRON_SECRET is not configured on the server' },
      { status: 500 },
    );
  }

  if (!isAuthorized(request)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const claim = await claimSyncRun();
    if (!claim.claimed) {
      return Response.json(
        {
          ok: true,
          status: 'already_running',
          activeRunId: claim.activeRunId,
          startedAt: claim.startedAt,
        },
        { status: 200 },
      );
    }

    if (wantsSynchronousResponse(request)) {
      const summary = await runFullSync({ runId: claim.runId });
      return Response.json({ ok: true, ...summary }, { status: 200 });
    }

    waitUntil(
      runFullSync({ runId: claim.runId })
        .then((summary) => {
          console.log('[api/sync] completed:', JSON.stringify(summary));
        })
        .catch((err) => {
          console.error(`[api/sync] run ${claim.runId} failed:`, err);
        }),
    );

    return Response.json(
      { ok: true, status: 'sync_started', runId: claim.runId },
      { status: 202 },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown sync error';
    console.error('[api/sync] failed:', err);
    return Response.json({ ok: false, error: message }, { status: 500 });
  }
}

export async function GET(request: Request): Promise<Response> {
  return handleSync(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleSync(request);
}