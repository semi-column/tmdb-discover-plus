import { describe, it, expect, beforeAll } from 'vitest';
import express from 'express';
import request from 'supertest';

process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'plain-env-password-123';
process.env.ADMIN_PASSWORD_HASH = '';
process.env.REDIS_URL = '';
process.env.CACHE_DRIVER = 'memory';
process.env.TRUST_CLOUDFLARE_HEADERS = '';

const H = { 'X-Admin-Request': '1' };
let app: express.Express;

beforeAll(async () => {
  const { adminRouter } = await import('../../src/routes/admin.ts');
  app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
});

const login = (password: string, cfIp?: string) => {
  const req = request(app).post('/api/admin/login').set(H);
  if (cfIp) req.set('CF-Connecting-IP', cfIp);
  return req.send({ username: 'admin', password });
};

describe('admin with plain ADMIN_PASSWORD', () => {
  it('signs in and can generate a TOTP secret without storing it', async () => {
    const res = await login('plain-env-password-123');
    expect(res.status).toBe(200);
    const cookie = (res.headers['set-cookie'][0] as string).split(';')[0];

    const security = await request(app).get('/api/admin/security').set(H).set('Cookie', cookie);
    expect(security.body).toMatchObject({ credentialSource: 'password', totpEnabled: false });

    const totp = await request(app).post('/api/admin/security/totp').set(H).set('Cookie', cookie);
    expect(totp.body.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(totp.body.otpauthUrl).toContain(totp.body.secret);
  });

  it('ignores a spoofed CF-Connecting-IP when Cloudflare is not trusted', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await login('wrong-password', `198.51.100.${i}`)).status).toBe(401);
    }
    // Rotating the header must not reset the lockout: all attempts share the real socket IP.
    expect((await login('plain-env-password-123', '198.51.100.200')).status).toBe(429);
  });
});

it('pages log history, validates cursors and no longer exposes temporary debug controls', async () => {
  const { initObservability, stopObservability, getHistory } =
    await import('../../src/services/observability/index.ts');
  const { issueSession, ADMIN_COOKIE } = await import('../../src/services/admin/auth.ts');
  await initObservability();
  try {
    const now = Date.now();
    await getHistory()!.insertLogs(
      Array.from({ length: 501 }, (_, index) => ({
        ts: now,
        level: 'debug' as const,
        context: 'paging-test',
        message: `log-${index}`,
        data: null,
        requestId: '',
        instance: 'test',
        route: '',
      }))
    );
    const headers = { ...H, Cookie: `${ADMIN_COOKIE}=${issueSession().token}` };
    const first = await request(app)
      .get('/api/admin/logs')
      .set(headers)
      .query({ range: '1h', context: 'paging-test', limit: 500 });
    expect(first.status).toBe(200);
    expect(first.body.rows).toHaveLength(500);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const older = await request(app).get('/api/admin/logs').set(headers).query({
      range: 'custom',
      from: first.body.range.from,
      to: first.body.range.to,
      context: 'paging-test',
      cursor: first.body.nextCursor,
      limit: 500,
    });
    expect(older.status).toBe(200);
    expect(older.body.rows).toHaveLength(1);
    expect(older.body.nextCursor).toBeNull();
    for (const query of [
      { cursor: 'not-a-cursor' },
      { cursor: `${new Date(now).toISOString()}|9999999999999999999` },
      { direction: 'invalid' },
      { limit: 501 },
    ])
      expect((await request(app).get('/api/admin/logs').set(headers).query(query)).status).toBe(
        400
      );
    expect((await request(app).get('/api/admin/logging').set(headers)).status).toBe(404);
    expect(
      (await request(app).patch('/api/admin/logging').set(headers).send({ debugEnabled: false }))
        .status
    ).toBe(404);
  } finally {
    await stopObservability();
  }
});

describe('admin configuration validation', () => {
  it('reports a too-short password and stays disabled', async () => {
    vi.resetModules();
    process.env.ADMIN_PASSWORD = 'short';
    const auth = await import('../../src/services/admin/auth.ts');
    expect(auth.isAdminEnabled()).toBe(false);
    expect(auth.adminConfigProblem()).toMatch(/at least 16/);
    process.env.ADMIN_PASSWORD = 'plain-env-password-123';
  });
});
