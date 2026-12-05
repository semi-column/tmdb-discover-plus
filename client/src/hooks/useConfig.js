import { useState, useCallback, useEffect } from 'react';
import { api } from '../services/api';
import { logger } from '../utils/logger';

const defaultPreferences = {
  showAdultContent: false,
  defaultLanguage: 'en',
  artwork: {},
  disableImdbSearch: true,
  disableAnilistSearch: true,
  disableMalSearch: true,
  disableKitsuSearch: true,
  disableSimklSearch: true,
};

export function useConfig(initialUserId = null) {
  const [userId, setUserId] = useState(initialUserId);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (initialUserId && initialUserId !== userId && !loading) {
      setUserId(initialUserId);
    }
  }, [initialUserId, loading, userId]);
  const [apiKey, setApiKeyState] = useState('');
  const [catalogs, setCatalogs] = useState([]);
  const [configName, setConfigName] = useState('');
  const [preferences, setPreferences] = useState(defaultPreferences);
  const [error, setError] = useState(null);
  const [recoveryConfigs, setRecoveryConfigs] = useState(null);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [authChecked, setAuthChecked] = useState(false);
  const [sessionUnavailable, setSessionUnavailable] = useState(false);
  const [isDirty, setIsDirty] = useState(false);

  const setApiKey = useCallback((key) => {
    setApiKeyState(key);
  }, []);

  const markAsSaved = useCallback(() => {
    setIsDirty(false);
  }, []);

  useEffect(() => {
    const handleBeforeUnload = (e) => {
      if (isDirty) {
        e.preventDefault();
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty]);

  useEffect(() => {
    const checkAuth = async () => {
      const sessionResult = await api.verifySession();
      if (sessionResult.unavailable) {
        setSessionUnavailable(true);
        setAuthChecked(true);
        return;
      }
      if (sessionResult.recoveryConfigs?.length) {
        setRecoveryConfigs(sessionResult.recoveryConfigs);
      }
      if (sessionResult.valid) {
        setIsAuthenticated(true);
        setRecoveryConfigs(null);
        if (!initialUserId) {
          setUserId(sessionResult.userId);
        }
        setAuthChecked(true);
        return;
      }

      const legacyKey = api.getLegacyApiKey();
      if (legacyKey) {
        try {
          const loginResult = await api.login(legacyKey, initialUserId);
          if (loginResult.token) {
            setIsAuthenticated(true);
            setRecoveryConfigs(null);
            setUserId(loginResult.userId);
          }
          api.clearLegacyApiKey();
        } catch (e) {
          if (e.recoveryConfigs?.length) setRecoveryConfigs(e.recoveryConfigs);
          logger.warn('Legacy key migration failed', e);
          api.clearLegacyApiKey();
        }
      }

      setAuthChecked(true);
    };

    checkAuth();
  }, [initialUserId]);

  const login = useCallback(
    async (key, rememberMe = true) => {
      setLoading(true);
      setError(null);
      try {
        const result = await api.login(key, userId, rememberMe);
        setIsAuthenticated(true);
        setRecoveryConfigs(null);
        setUserId(result.userId);
        setApiKeyState('');
        return result;
      } catch (err) {
        setError(err.message);
        if (err.recoveryConfigs?.length) setRecoveryConfigs(err.recoveryConfigs);
        throw err;
      } finally {
        setLoading(false);
      }
    },
    [userId]
  );

  const logout = useCallback(async () => {
    await api.logout();
    setIsAuthenticated(false);
    setUserId(null);
    setCatalogs([]);
    setConfigName('');
    setPreferences(defaultPreferences);
    setRecoveryConfigs(null);
    setIsDirty(false);
  }, []);

  const applyConfig = useCallback((configData) => {
    setUserId(configData.userId);
    const convertedCatalogs = (configData.catalogs || []).map((cat) => {
      if (
        cat.source === 'trakt' ||
        cat.wasConvertedFromTrakt ||
        Object.keys(cat.filters || {}).some((k) => k.startsWith('trakt'))
      ) {
        return {
          ...cat,
          source: 'tmdb',
          wasConvertedFromTrakt: true,
        };
      }
      return cat;
    });
    setCatalogs(convertedCatalogs);
    setConfigName(configData.configName || '');
    setPreferences({
      ...defaultPreferences,
      ...(configData.preferences || {}),
    });
    setIsDirty(false);
  }, []);

  const loadConfig = useCallback(
    async (id) => {
      setLoading(true);
      setError(null);
      setCatalogs([]);
      setConfigName('');
      try {
        const config = await api.getConfig(id);
        applyConfig(config);
        return config;
      } catch (err) {
        setError(err.message);
        throw err;
      } finally {
        setLoading(false);
      }
    },
    [applyConfig]
  );

  const saveConfig = useCallback(
    async (newApiKey) => {
      setLoading(true);
      setError(null);
      try {
        const result = await api.saveConfig({
          userId,
          tmdbApiKey: newApiKey || apiKey,
          configName,
          catalogs,
          preferences,
        });
        setUserId(result.userId);
        markAsSaved();
        return result;
      } catch (err) {
        setError(err.message);
        throw err;
      } finally {
        setLoading(false);
      }
    },
    [userId, apiKey, configName, catalogs, preferences, markAsSaved]
  );

  const updateConfig = useCallback(async () => {
    if (!userId) return;
    setLoading(true);
    setError(null);
    try {
      const result = await api.updateConfig(userId, {
        tmdbApiKey: apiKey,
        configName,
        catalogs,
        preferences,
      });
      markAsSaved();
      return result;
    } catch (err) {
      setError(err.message);
      throw err;
    } finally {
      setLoading(false);
    }
  }, [userId, apiKey, configName, catalogs, preferences, markAsSaved]);

  const addCatalog = useCallback((catalog) => {
    setCatalogs((prev) => [...prev, { ...catalog, _id: crypto.randomUUID() }]);
    setIsDirty(true);
  }, []);

  const updateCatalog = useCallback((catalogId, updates) => {
    setCatalogs((prev) =>
      prev.map((c) => (c._id === catalogId || c.id === catalogId ? { ...c, ...updates } : c))
    );
    setIsDirty(true);
  }, []);

  const removeCatalog = useCallback((catalogId) => {
    setCatalogs((prev) => prev.filter((c) => c._id !== catalogId && c.id !== catalogId));
    setIsDirty(true);
  }, []);

  const setCatalogsAndDirty = useCallback((value) => {
    setCatalogs(value);
    setIsDirty(true);
  }, []);

  const setConfigNameAndDirty = useCallback((value) => {
    setConfigName(value);
    setIsDirty(true);
  }, []);

  const setPreferencesAndDirty = useCallback((value) => {
    setPreferences(value);
    setIsDirty(true);
  }, []);

  return {
    userId,
    setUserId,
    apiKey,
    setApiKey,
    catalogs,
    setCatalogs: setCatalogsAndDirty,
    configName,
    setConfigName: setConfigNameAndDirty,
    preferences,
    setPreferences: setPreferencesAndDirty,
    loading,
    error,
    recoveryConfigs,
    setRecoveryConfigs,
    isDirty,
    isAuthenticated,
    authChecked,
    sessionUnavailable,
    markAsSaved,
    login,
    logout,
    applyConfig,
    loadConfig,
    saveConfig,
    updateConfig,
    addCatalog,
    updateCatalog,
    removeCatalog,
  };
}
