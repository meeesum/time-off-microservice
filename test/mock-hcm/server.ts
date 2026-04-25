import express, { Express, Request, Response } from 'express';
import { AddressInfo } from 'net';
import http from 'http';

interface BalanceKey {
  externalEmployeeId: string;
  externalLocationId: string;
  leaveType: string;
}

interface BalanceState {
  balanceDays: number;
}

export interface MockHcmStartOptions {
  /** If true, accept all submissions without validating balance/employee. */
  silent?: boolean;
  /** Pre-seed balances. */
  seed?: Array<BalanceKey & BalanceState>;
  /** URL to POST inbound /hcm/balances webhook to (the time-off service). */
  webhookUrl?: string;
  /** Shared secret to send in `x-hcm-secret` header. */
  webhookSecret?: string;
}

export interface MockHcmHandle {
  port: number;
  url: string;
  app: Express;
  server: http.Server;
  /** Force the next N HCM submit calls to respond 503. */
  failNext(n: number): void;
  /** Set silent mode at runtime. */
  setSilent(silent: boolean): void;
  /** Set/replace a balance entry. */
  setBalance(key: BalanceKey, balance: number): void;
  /** Read the current balance map (for assertions). */
  snapshot(): Array<BalanceKey & BalanceState>;
  /** Webhook hits the controller's /hcm/balances; returns the HTTP status. */
  pushAnniversaryBonus(args: BalanceKey & { addDays: number }): Promise<number>;
  /** Stop the server. */
  close(): Promise<void>;
}

function balanceKey(k: BalanceKey): string {
  return `${k.externalEmployeeId}|${k.externalLocationId}|${k.leaveType}`;
}

export async function startMockHcm(
  opts: MockHcmStartOptions = {},
): Promise<MockHcmHandle> {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  let silent = !!opts.silent;
  let failCount = 0;
  const balances = new Map<string, BalanceState>();
  const idempotencyCache = new Map<string, { status: number; body: unknown }>();

  for (const seed of opts.seed ?? []) {
    balances.set(balanceKey(seed), { balanceDays: seed.balanceDays });
  }

  app.post('/hcm/time-off', (req: Request, res: Response) => {
    const idem = req.header('Idempotency-Key');
    if (idem && idempotencyCache.has(idem)) {
      const cached = idempotencyCache.get(idem)!;
      return res.status(cached.status).json(cached.body);
    }
    if (failCount > 0) {
      failCount -= 1;
      return res.status(503).json({ error: 'simulated downtime' });
    }

    const { externalEmployeeId, externalLocationId, leaveType, days } =
      req.body ?? {};

    if (!silent) {
      // Validate
      if (!externalEmployeeId || !externalLocationId || !leaveType || typeof days !== 'number') {
        const body = { status: 'REJECTED', reason: 'invalid payload' };
        if (idem) idempotencyCache.set(idem, { status: 400, body });
        return res.status(400).json(body);
      }
      const key = balanceKey({ externalEmployeeId, externalLocationId, leaveType });
      const bal = balances.get(key);
      if (!bal) {
        const body = { status: 'REJECTED', reason: 'no balance for combo' };
        if (idem) idempotencyCache.set(idem, { status: 400, body });
        return res.status(400).json(body);
      }
      if (bal.balanceDays < days) {
        const body = { status: 'REJECTED', reason: 'insufficient balance in HCM' };
        if (idem) idempotencyCache.set(idem, { status: 400, body });
        return res.status(400).json(body);
      }
      bal.balanceDays -= days;
    } else {
      // Silent mode: accept everything, do not deduct.
    }
    const body = {
      status: 'APPROVED',
      hcmReference: `HCM-${idem ?? Math.random().toString(36).slice(2, 10)}`,
    };
    if (idem) idempotencyCache.set(idem, { status: 200, body });
    return res.status(200).json(body);
  });

  app.post('/hcm/time-off/:ref/cancel', (req: Request, res: Response) => {
    return res.status(200).json({ ok: true, ref: req.params.ref });
  });

  // ----- control plane -----
  app.post('/control/fail-next', (req: Request, res: Response) => {
    const n = Number(req.body?.n ?? 1);
    failCount = n;
    return res.json({ failCount });
  });

  app.post('/control/silent', (req: Request, res: Response) => {
    silent = !!req.body?.silent;
    return res.json({ silent });
  });

  app.post('/control/anniversary-bonus', async (req: Request, res: Response) => {
    const { externalEmployeeId, externalLocationId, leaveType, addDays } = req.body ?? {};
    const k = balanceKey({ externalEmployeeId, externalLocationId, leaveType });
    const bal = balances.get(k) ?? { balanceDays: 0 };
    bal.balanceDays += Number(addDays);
    balances.set(k, bal);
    let webhookStatus: number | null = null;
    if (opts.webhookUrl && req.body?.employeeId !== undefined && req.body?.locationId !== undefined) {
      webhookStatus = await postWebhook(opts.webhookUrl, opts.webhookSecret ?? '', [
        {
          employeeId: Number(req.body.employeeId),
          locationId: Number(req.body.locationId),
          leaveType,
          balanceDays: bal.balanceDays,
          updatedAt: new Date().toISOString(),
        },
      ]);
    }
    return res.json({ ok: true, balance: bal.balanceDays, webhookStatus });
  });

  app.post('/control/set-balance', (req: Request, res: Response) => {
    const { externalEmployeeId, externalLocationId, leaveType, balanceDays } = req.body ?? {};
    const k = balanceKey({ externalEmployeeId, externalLocationId, leaveType });
    balances.set(k, { balanceDays: Number(balanceDays) });
    return res.json({ ok: true });
  });

  app.get('/control/snapshot', (_req: Request, res: Response) => {
    const out = [...balances.entries()].map(([k, v]) => {
      const [externalEmployeeId, externalLocationId, leaveType] = k.split('|');
      return { externalEmployeeId, externalLocationId, leaveType, balanceDays: v.balanceDays };
    });
    return res.json(out);
  });

  app.get('/healthz', (_req, res) => res.json({ ok: true }));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    app,
    server,
    failNext(n: number) {
      failCount = n;
    },
    setSilent(s: boolean) {
      silent = s;
    },
    setBalance(k: BalanceKey, b: number) {
      balances.set(balanceKey(k), { balanceDays: b });
    },
    snapshot() {
      return [...balances.entries()].map(([k, v]) => {
        const [externalEmployeeId, externalLocationId, leaveType] = k.split('|');
        return { externalEmployeeId, externalLocationId, leaveType, balanceDays: v.balanceDays };
      });
    },
    async pushAnniversaryBonus(args) {
      const k = balanceKey(args);
      const bal = balances.get(k) ?? { balanceDays: 0 };
      bal.balanceDays += args.addDays;
      balances.set(k, bal);
      if (!opts.webhookUrl) return 0;
      return postWebhook(opts.webhookUrl, opts.webhookSecret ?? '', [
        {
          employeeId: 0,
          locationId: 0,
          leaveType: args.leaveType,
          balanceDays: bal.balanceDays,
          updatedAt: new Date().toISOString(),
        },
      ]);
    },
    async close() {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

async function postWebhook(
  url: string,
  secret: string,
  rows: unknown[],
): Promise<number> {
  return new Promise((resolve) => {
    const u = new URL(url);
    const data = JSON.stringify(rows);
    const req = http.request(
      {
        host: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(data),
          'x-hcm-secret': secret,
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', () => resolve(0));
    req.write(data);
    req.end();
  });
}

// Allow standalone run for SMOKE testing: `npx ts-node test/mock-hcm/server.ts 4001`
if (require.main === module) {
  const port = Number(process.argv[2] ?? 4001);
  startMockHcm({}).then(async (h) => {
    h.server.close();
    const app = h.app;
    const s = http.createServer(app);
    s.listen(port, () => {
      // eslint-disable-next-line no-console
      console.log(`MockHCM listening on :${port}`);
    });
  });
}
