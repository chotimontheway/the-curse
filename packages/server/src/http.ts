import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { RoundRunner } from './runner.ts';
import { readMessageHash, verifySessionGrant, normalizeAddress } from '@curse/protocol';
import type { SessionGrant, Sig } from '@curse/protocol';
import type { ChainAdapter } from './chain.ts';
import type { RpcProvider } from 'starknet';

export interface AppContext {
  chain: ChainAdapter;
  provider: RpcProvider | null;
  runners: Map<string, RoundRunner>;
  info: Record<string, unknown>;
  staticDir: string | null;
  // Starknet: finds or creates the runner of a round the server has not
  // listed yet (a room just created from the web). Throttled by the caller.
  findRunner?: (id: string) => Promise<RoundRunner | null>;
  // GET /api/health: liveness and Fate's state. Never secrets.
  health?: () => unknown;
  dev: {
    join(roundId: string, player: string): number;
    buy(roundId: string, player: string, kind: string, qty: number): unknown;
    antidote(roundId: string, player: string, amount: number): void;
    newRound(): Promise<string>;
    // Creates a room and seats the creator as player 0 (fee paid).
    createRoom(o: { player: string; entryFee: string; minPlayers: number; maxPlayers: number; startInSeconds?: number }): Promise<string>;
  } | null;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, msg: string) {
    super(msg);
    this.status = status;
  }
}

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  const text = JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(text);
};

async function readBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 64 * 1024) throw new HttpError(413, 'body too large');
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.json': 'application/json',
};

export function createServer(ctx: AppContext): http.Server {
  const runner = async (id: string) => {
    const r = ctx.runners.get(id) ?? (ctx.findRunner ? await ctx.findRunner(id).catch(() => null) : null);
    if (!r) throw new HttpError(404, 'no such round');
    return r;
  };
  // Read requests are signed by the session key: proves the caller owns the
  // player's session without a wallet popup.
  const authRead = (r: RoundRunner, body: any) => {
    const ts = Number(body.ts);
    if (!body.player || !Array.isArray(body.sig) || !Number.isFinite(ts)) throw new HttpError(400, 'missing auth');
    if (Math.abs(Date.now() - ts) > 120_000) throw new HttpError(401, 'auth expired, check your clock');
    if (!r.verifyRead(body.player, readMessageHash(r.roundId, ts), body.sig as Sig)) throw new HttpError(401, 'bad session signature');
    return normalizeAddress(body.player);
  };

  return http.createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type');
    res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
    if (req.method === 'OPTIONS') return res.end();
    const url = new URL(req.url ?? '/', 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);
    try {
      if (parts[0] !== 'api') return serveStatic(ctx, url.pathname, res);

      if (req.method === 'GET' && parts[1] === 'info') return json(res, 200, ctx.info);
      if (req.method === 'GET' && parts[1] === 'health' && parts.length === 2) return json(res, 200, ctx.health ? ctx.health() : { ok: true, chainId: ctx.chain.chainId });

      if (req.method === 'GET' && parts[1] === 'rounds' && parts.length === 2) {
        const list = [...ctx.runners.values()].map((r) => {
          const snap = r.publicSnapshot();
          return {
            id: r.roundId,
            phase: r.phase,
            players: snap.chain?.players.length ?? 0,
            minPlayers: snap.chain?.minPlayers,
            maxPlayers: snap.chain?.maxPlayers,
            startTime: snap.chain?.startTime,
            pool: snap.chain?.pool,
            survivors: snap.game?.survivors ?? null,
            epoch: snap.game?.epoch ?? null,
            entryFee: snap.chain?.entryFee, // wei string
            creator: snap.chain?.creator,
            // Who sits in a gathering room, so the lobby never offers Join to a seated wallet.
            seated: r.phase === 'lobby' ? (snap.chain?.players ?? []) : undefined,
          };
        });
        return json(res, 200, list.sort((a, b) => Number(b.id) - Number(a.id)));
      }

      if (parts[1] === 'rounds' && parts[2]) {
        const r = await runner(parts[2]);
        const sub = parts[3];
        if (req.method === 'GET' && !sub) return json(res, 200, r.publicSnapshot());
        if (req.method === 'GET' && sub === 'stream') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
          const send = (snap: unknown) => res.write(`event: public\ndata: ${JSON.stringify(snap)}\n\n`);
          send(r.publicSnapshot());
          r.on('public', send);
          const ping = setInterval(() => res.write(': ping\n\n'), 20000);
          req.on('close', () => {
            clearInterval(ping);
            r.off('public', send);
          });
          return;
        }
        if (req.method === 'GET' && sub === 'bundle') {
          if (!r.bundle) throw new HttpError(404, 'the reveal bundle is published when the round ends');
          return json(res, 200, r.bundle);
        }
        if (req.method === 'POST' && sub === 'session') {
          const body = (await readBody(req)) as SessionGrant;
          if (!body.player || !body.sessionPublicKey || !Array.isArray(body.signature)) throw new HttpError(400, 'bad session request');
          if (r.indexOf(body.player) < 0) await r.refreshChain();
          if (r.indexOf(body.player) < 0) throw new HttpError(403, 'this wallet has not joined the round');
          const ok = await verifySessionGrant(body, r.roundId, ctx.chain.chainId, ctx.provider);
          if (!ok) throw new HttpError(401, 'wallet signature rejected');
          r.setSession(body.player, body.sessionPublicKey, body.expires);
          return json(res, 200, { ok: true });
        }
        if (req.method === 'POST' && sub === 'me') {
          const body = await readBody(req);
          const player = authRead(r, body);
          const snap = r.privateSnapshot(player);
          const [prices, onchain] = await Promise.all([ctx.chain.prices(r.roundId, player).catch(() => null), ctx.chain.playerChain(r.roundId, player).catch(() => null)]);
          return json(res, 200, { ...snap, prices, onchain });
        }
        if (req.method === 'POST' && sub === 'action') {
          const body = await readBody(req);
          const out = r.submitSigned(String(body.player ?? ''), Number(body.epoch), Number(body.nonce), body.action as unknown, body.sig as Sig);
          return json(res, 200, out);
        }
      }

      if (parts[1] === 'dev') {
        if (!ctx.dev) throw new HttpError(404, 'dev routes exist only in local mode');
        const body = req.method === 'POST' ? await readBody(req) : {};
        if (parts[2] === 'new-round' && req.method === 'POST') return json(res, 200, { id: await ctx.dev.newRound() });
        if (parts[2] === 'create-room' && req.method === 'POST') {
          if (!body.player) throw new HttpError(400, 'missing player');
          if (typeof body.entryFee !== 'string' && typeof body.entryFee !== 'number') throw new HttpError(400, 'entryFee must be a STRK string');
          const minPlayers = Number(body.minPlayers);
          const maxPlayers = Number(body.maxPlayers);
          if (!Number.isInteger(minPlayers) || !Number.isInteger(maxPlayers)) throw new HttpError(400, 'minPlayers and maxPlayers must be integers');
          const startInSeconds = body.startInSeconds === undefined || body.startInSeconds === null ? undefined : Number(body.startInSeconds);
          if (startInSeconds !== undefined && (!Number.isInteger(startInSeconds) || startInSeconds < 0)) throw new HttpError(400, 'startInSeconds must be a whole number of seconds');
          const id = await ctx.dev.createRoom({ player: normalizeAddress(String(body.player)), entryFee: String(body.entryFee), minPlayers, maxPlayers, startInSeconds });
          return json(res, 200, { id, roundId: id, index: 0 });
        }
        const r = await runner(String(body.roundId));
        if (parts[2] === 'join') return json(res, 200, { index: ctx.dev.join(r.roundId, normalizeAddress(body.player)) });
        const player = authRead(r, body);
        if (parts[2] === 'buy') return json(res, 200, ctx.dev.buy(r.roundId, player, String(body.kind), Number(body.qty)));
        if (parts[2] === 'antidote') {
          ctx.dev.antidote(r.roundId, player, Number(body.amount));
          return json(res, 200, { ok: true });
        }
      }
      throw new HttpError(404, 'not found');
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 400;
      json(res, status, { error: (err as Error).message });
    }
  });
}

function serveStatic(ctx: AppContext, pathname: string, res: http.ServerResponse) {
  if (!ctx.staticDir) {
    res.writeHead(404);
    return res.end('web app not built');
  }
  const safe = path.normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
  let file = path.join(ctx.staticDir, safe);
  if (!file.startsWith(ctx.staticDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(ctx.staticDir, 'index.html');
  // Hashed build assets never change; the page itself must always be fresh.
  const hashed = /[\\/]assets[\\/]/.test(file);
  res.writeHead(200, {
    'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
    'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  fs.createReadStream(file).pipe(res);
}
