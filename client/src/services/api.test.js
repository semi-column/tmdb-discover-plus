import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../utils/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

let ApiService;
let api;

describe('ApiService', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubGlobal('localStorage', createStorage());
    vi.stubGlobal('sessionStorage', createStorage());
    const mod = await import('./api.js');
    ApiService = mod.api.constructor;
    api = new ApiService();
    globalThis.fetch = vi.fn();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllGlobals();
  });

  it.each(['saveConfig', 'updateConfig'])(
    '%s rejects invalid selections before sending a request',
    async (method) => {
      const config = {
        catalogs: [{ type: 'collection', filters: { listType: 'collection' } }],
      };
      const call =
        method === 'saveConfig' ? api.saveConfig(config) : api.updateConfig('user-id', config);
      await expect(call).rejects.toThrow('Select a valid collection or studio');
      expect(globalThis.fetch).not.toHaveBeenCalled();
    }
  );

  it('includes auth header when session token is set', async () => {
    api.setSessionToken('tok123');

    globalThis.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    });

    await api.request('/test');

    expect(globalThis.fetch).toHaveBeenCalledWith(
      '/api/test',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer tok123',
        }),
      })
    );
  });

  it('omits auth header when no session token exists', async () => {
    globalThis.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    });

    await api.request('/test');

    const headers = globalThis.fetch.mock.calls[0][1].headers;
    expect(headers.Authorization).toBeUndefined();
  });

  it('throws and clears session on 401', async () => {
    api.setSessionToken('bad-token');

    globalThis.fetch.mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ error: 'Unauthorized' }),
    });

    await expect(api.request('/protected')).rejects.toThrow('Session expired');
    expect(api.getSessionToken()).toBeNull();
  });

  it('parses error body on non-OK response', async () => {
    globalThis.fetch.mockResolvedValue({
      ok: false,
      status: 422,
      json: async () => ({ error: 'Validation failed', code: 'VALIDATION_ERROR' }),
    });

    try {
      await api.request('/bad');
      expect.fail('should have thrown');
    } catch (err) {
      expect(err.message).toBe('Validation failed');
      expect(err.code).toBe('VALIDATION_ERROR');
      expect(err.status).toBe(422);
    }
  });

  it('preserves the server request ID on an API error for log-to-trace linkage', async () => {
    globalThis.fetch.mockResolvedValue({
      ok: false,
      status: 422,
      json: async () => ({ error: 'Validation failed', requestId: 'request-linked' }),
    });
    await expect(api.request('/bad')).rejects.toMatchObject({
      status: 422,
      requestId: 'request-linked',
    });
  });

  it('persists token in localStorage when rememberMe is true', () => {
    api.setSessionToken('remember-me-tok', true);
    expect(localStorage.getItem('tmdb-session-token')).toBe('remember-me-tok');
    expect(sessionStorage.getItem('tmdb-session-token')).toBeNull();
  });

  it('persists token in sessionStorage when rememberMe is false', () => {
    api.setSessionToken('session-tok', false);
    expect(sessionStorage.getItem('tmdb-session-token')).toBe('session-tok');
    expect(localStorage.getItem('tmdb-session-token')).toBeNull();
  });

  it('clearSession removes token from both storages', () => {
    api.setSessionToken('tok');
    api.clearSession();
    expect(api.getSessionToken()).toBeNull();
    expect(localStorage.getItem('tmdb-session-token')).toBeNull();
    expect(sessionStorage.getItem('tmdb-session-token')).toBeNull();
  });

  it('login stores token and returns result', async () => {
    globalThis.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ token: 'new-jwt', userId: 'u1' }),
    });

    const result = await api.login('my-api-key', null, true);
    expect(result.token).toBe('new-jwt');
    expect(api.getSessionToken()).toBe('new-jwt');
  });

  it('retains the session and distinguishes temporary verification failures', async () => {
    api.setSessionToken('saved-token');
    vi.spyOn(api, '_isTokenExpired').mockReturnValue(false);
    vi.spyOn(api, 'request').mockRejectedValue({ status: 503, code: 'AUTH_UNAVAILABLE' });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await api.verifySession()).toEqual({ valid: false, unavailable: true });
    expect(api.getSessionToken()).toBe('saved-token');
    vi.restoreAllMocks();
  });

  it('keeps a token for retry when server-side logout fails', async () => {
    api.setSessionToken('saved-token');
    vi.spyOn(api, 'request').mockRejectedValueOnce(new Error('Redis unavailable'));

    await expect(api.logout()).rejects.toThrow('Redis unavailable');
    expect(api.getSessionToken()).toBe('saved-token');
    api.request.mockResolvedValueOnce({ success: true });
    await api.logout();
    expect(api.getSessionToken()).toBeNull();
  });

  it('keeps recovery details for an invalid-key login', async () => {
    const recoveryConfigs = [{ userId: 'old-config', catalogs: [{ name: 'Movies' }] }];
    const dispatchEvent = vi.spyOn(window, 'dispatchEvent');
    globalThis.fetch.mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({
        error: 'Invalid TMDB API key',
        code: 'INVALID_API_KEY',
        recoveryConfigs,
      }),
    });

    await expect(api.login('invalid-key')).rejects.toMatchObject({
      code: 'INVALID_API_KEY',
      recoveryConfigs,
    });
    expect(api.getSessionToken()).toBeNull();
    expect(dispatchEvent).not.toHaveBeenCalled();
  });

  it('calls kitsu preview endpoint', async () => {
    globalThis.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ metas: [] }),
    });

    await api.previewKitsuCatalog('anime', { categories: ['action'] });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      '/api/kitsu/preview',
      expect.objectContaining({
        method: 'POST',
      })
    );
  });
});

function createStorage() {
  const store = new Map();
  return {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  };
}
