import { Header } from './components/layout/Header';
import { ApiKeySetup } from './components/auth/ApiKeySetup';
import { CatalogSidebar } from './components/config/CatalogSidebar';
import { MobileCatalogManager } from './components/config/MobileCatalogManager';
import { MobileCatalogSwitcher } from './components/config/MobileCatalogSwitcher';
import { InstallModal } from './components/modals/InstallModal';
import { NewCatalogModal } from './components/modals/NewCatalogModal';
import { ConfigMismatchModal } from './components/modals/ConfigMismatchModal';
import { ToastContainer } from './components/layout/Toast';
import { ConfigDropdown } from './components/config/ConfigDropdown';
import { MarketplaceBrowser } from './components/marketplace/MarketplaceBrowser';
import { useState, useEffect, useMemo, useCallback, useRef, lazy, Suspense } from 'react';
import { useIsMobile } from './hooks/useIsMobile';
import { useAppController } from './hooks/useAppController';
import { hasIncompleteCollectionSelection } from './utils/catalogValidation';
import { api } from './services/api';
import { logger } from './utils/logger';
import {
  Expand,
  Shrink,
  Download,
  Settings,
  Loader,
  Coffee,
  Heart,
  Store,
  Plus,
} from 'lucide-react';
import { DonateModal } from './components/modals/DonateModal';
import {
  FilterPanelSkeleton,
  CatalogListSkeleton,
  MobileBuilderSkeleton,
} from './components/layout/Skeleton';
import { PanelErrorBoundary } from './components/layout/PanelErrorBoundary';
import { CreditsBanner } from './components/layout/CreditsBanner';
import { AppProviders } from './context/AppContext';

import './styles/globals.css';
import './styles/layout.css';
import './styles/sidebar.css';
import './styles/editor.css';
import './styles/filters.css';
import './styles/forms.css';
import './styles/modals.css';
import './styles/modals_ext.css';
import './styles/preview.css';
import './styles/social.css';
import './styles/responsive.css';

const CatalogEditor = lazy(() =>
  import('./components/config/CatalogEditor').then((m) => ({ default: m.CatalogEditor }))
);

function App() {
  const {
    state,
    actions,
    data: { config, tmdb },
  } = useAppController();

  const {
    isSetup,
    pageLoading,
    showInstallModal,
    showNewCatalogModal,
    installData,
    toasts,
    isSaving,
    userConfigs,
    configsLoading,
  } = state;

  const [stats, setStats] = useState(null);
  const [isDonateModalOpen, setIsDonateModalOpen] = useState(false);
  const [isMarketplaceMode, setIsMarketplaceMode] = useState(false);
  const [isFocusMode, setIsFocusMode] = useState(false);
  const isMobile = useIsMobile(768);
  const [mobileCatalogsOpen, setMobileCatalogsOpen] = useState(false);
  const editorRef = useRef(null);
  const closeMobileCatalogs = useCallback(() => {
    setMobileCatalogsOpen(false);
    requestAnimationFrame(() =>
      document.querySelector('.mobile-catalog-picker')?.focus({ preventScroll: true })
    );
  }, []);

  const exitMarketplace = useCallback(() => setIsMarketplaceMode(false), []);
  const hasIncompleteCollection = hasIncompleteCollectionSelection(config.catalogs);

  // Selecting (or creating) a catalog should bring the editor forward. Wrap the
  // context's setActiveCatalog so any catalog selection exits marketplace mode
  // in the event handler (rather than reacting to it in an effect).
  const marketplaceAwareState = useMemo(
    () => ({
      ...state,
      setActiveCatalog: (catalog) => {
        if (catalog) exitMarketplace();
        state.setActiveCatalog(catalog);
        if (catalog && isMobile) {
          setMobileCatalogsOpen(false);
          requestAnimationFrame(() => editorRef.current?.scrollIntoView({ block: 'start' }));
        }
      },
    }),
    [state, exitMarketplace, isMobile]
  );

  useEffect(() => {
    let stale = false;
    api
      .getStats()
      .then((data) => {
        if (!stale) setStats(data);
      })
      .catch((err) => logger.warn('Stats fetch failed', err));
    return () => {
      stale = true;
    };
  }, []);

  if (pageLoading || !config.authChecked) {
    return (
      <div className={`app ${isMobile ? 'is-builder' : ''}`}>
        <Header stats={stats} />
        <main className="main">
          {isMobile ? (
            <div className="container">
              <MobileBuilderSkeleton />
            </div>
          ) : (
            <div className="loading loading--page">
              <div className="spinner" />
            </div>
          )}
        </main>
      </div>
    );
  }

  if (isSetup) {
    return (
      <div className="app">
        <Header stats={stats} />
        <ApiKeySetup
          recoveryConfigs={config.recoveryConfigs}
          sessionUnavailable={config.sessionUnavailable}
          onLogin={(userId, configs) => {
            state.setWantsToChangeKey(false);
            actions.handleLogin(userId, configs);
          }}
          isSessionExpired={state.isSessionExpired}
          returnUserId={config.userId}
        />
      </div>
    );
  }

  if (tmdb.loading) {
    return (
      <div className={`app ${isMobile ? 'is-builder' : ''}`}>
        <Header stats={stats} />
        <main className="main">
          {isMobile ? (
            <div className="container">
              <MobileBuilderSkeleton />
            </div>
          ) : (
            <div className="container">
              <div className="builder-toolbar">
                <div>
                  <div
                    className="skeleton-box"
                    style={{ width: 200, height: 24, borderRadius: 6, marginBottom: 8 }}
                  />
                  <div
                    className="skeleton-box"
                    style={{ width: 320, height: 14, borderRadius: 4 }}
                  />
                </div>
              </div>
              <div className="builder-layout">
                <aside className="sidebar">
                  <CatalogListSkeleton count={4} />
                </aside>
                <div className="editor-panel" style={{ padding: 24 }}>
                  <FilterPanelSkeleton />
                </div>
              </div>
            </div>
          )}
        </main>
      </div>
    );
  }

  const saveAction = config.catalogs.length > 0 && (
    <div className="save-button-wrapper">
      {config.isDirty && <span className="unsaved-indicator" title="Unsaved changes" />}
      <button
        className="btn btn-primary"
        onClick={actions.handleSave}
        disabled={isSaving || config.loading || configsLoading || hasIncompleteCollection}
        title={hasIncompleteCollection ? 'Select a collection or studio before saving' : undefined}
      >
        {isSaving ? <Loader size={18} className="animate-spin" /> : <Download size={18} />}
        {hasIncompleteCollection ? 'Select collection or studio' : 'Save & Install'}
      </button>
    </div>
  );

  return (
    <div
      className={`app is-builder ${isFocusMode ? 'focus-mode' : ''} ${isMarketplaceMode ? 'marketplace-mode' : ''}`}
    >
      <a href="#main-content" className="skip-to-content">
        Skip to content
      </a>
      <Header userId={config.userId} stats={stats} />

      <AppProviders state={marketplaceAwareState} actions={actions} config={config} tmdb={tmdb}>
        <main
          className={`main ${state.activeCatalog?.source && state.activeCatalog.source !== 'tmdb' ? `theme-${state.activeCatalog.source}` : ''}`}
          id="main-content"
        >
          <div className="container">
            <div className="builder-toolbar">
              <div className="builder-title-area">
                <h2>Catalog Builder</h2>
                <p className="text-secondary">Create and customize your Stremio catalogs</p>

                {tmdb.error && (
                  <div className="tmdb-error-banner" role="alert">
                    Failed to load TMDB data: {tmdb.error}
                    <button
                      className="btn btn-sm btn-secondary"
                      onClick={tmdb.refresh}
                      style={{ marginLeft: 8 }}
                    >
                      Retry
                    </button>
                  </div>
                )}

                {stats && (
                  <div className="mobile-stats-pill">
                    <span>
                      <strong>{stats.totalUsers.toLocaleString()}</strong> Users
                    </span>
                    <span className="divider">•</span>
                    <span>
                      <strong>{stats.totalCatalogs.toLocaleString()}</strong> Catalogs
                    </span>
                  </div>
                )}
              </div>

              {!isMobile && <CreditsBanner addonVariant={stats?.addonVariant ?? null} />}

              <div className="actions-toolbar">
                <button
                  className="btn btn-secondary"
                  onClick={() => setIsFocusMode(!isFocusMode)}
                  title={isFocusMode ? 'Exit focus mode' : 'Enter focus mode for more editor space'}
                  aria-label="Toggle focus mode"
                >
                  {isFocusMode ? <Shrink size={18} /> : <Expand size={18} />}
                </button>

                <button
                  className={`btn marketplace-toolbar-toggle ${isMarketplaceMode ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => setIsMarketplaceMode((m) => !m)}
                  title="Browse the catalog marketplace"
                  aria-label="Toggle catalog marketplace"
                  aria-pressed={isMarketplaceMode}
                >
                  <Store size={18} />
                  Marketplace
                </button>

                {userConfigs.length > 0 && (
                  <ConfigDropdown
                    configs={userConfigs}
                    currentUserId={config.userId}
                    currentCatalogs={config.catalogs}
                    currentConfigName={config.configName}
                    loading={configsLoading}
                    onSelectConfig={actions.handleSwitchConfig}
                    onDeleteConfig={actions.handleDeleteConfigFromDropdown}
                    onCreateNew={actions.handleCreateNewConfig}
                  />
                )}

                {saveAction}
              </div>
            </div>

            <div className="mobile-workspace-navigation" hidden={isMobile && mobileCatalogsOpen}>
              {isMobile && (
                <MobileCatalogSwitcher
                  catalogs={config.catalogs}
                  activeCatalog={state.activeCatalog}
                  isMarketplaceMode={isMarketplaceMode}
                  onSelect={marketplaceAwareState.setActiveCatalog}
                  onManage={() => {
                    setMobileCatalogsOpen(true);
                    requestAnimationFrame(() =>
                      document
                        .querySelector('.mobile-catalog-management')
                        ?.scrollIntoView({ block: 'start' })
                    );
                  }}
                />
              )}
              <button
                type="button"
                className="btn btn-secondary btn-icon"
                aria-label="New Catalog"
                title="New catalog"
                onClick={() => state.setShowNewCatalogModal(true)}
              >
                <Plus size={20} />
              </button>
              <button
                type="button"
                className={`btn btn-icon ${isMarketplaceMode ? 'btn-primary' : 'btn-secondary'}`}
                aria-label="Toggle catalog marketplace"
                title="Marketplace"
                aria-pressed={isMarketplaceMode}
                onClick={() => setIsMarketplaceMode((mode) => !mode)}
              >
                <Store size={20} />
              </button>
            </div>

            {isMobile && mobileCatalogsOpen && (
              <MobileCatalogManager onClose={closeMobileCatalogs}>
                <PanelErrorBoundary fallbackMessage="Catalog management encountered an error.">
                  <CatalogSidebar />
                </PanelErrorBoundary>
              </MobileCatalogManager>
            )}

            <div className="builder-layout" ref={editorRef} hidden={isMobile && mobileCatalogsOpen}>
              <PanelErrorBoundary fallbackMessage="The sidebar encountered an error.">
                {!isMobile && <CatalogSidebar />}
              </PanelErrorBoundary>

              <button
                className={`btn mobile-marketplace-toggle ${isMarketplaceMode ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setIsMarketplaceMode((m) => !m)}
                title="Browse the catalog marketplace"
                aria-label="Toggle catalog marketplace"
                aria-pressed={isMarketplaceMode}
              >
                <Store size={18} />
                Marketplace
              </button>

              <PanelErrorBoundary fallbackMessage="The editor encountered an error.">
                {isMarketplaceMode ? (
                  <MarketplaceBrowser
                    userId={config.userId}
                    refreshConfig={() => config.loadConfig(config.userId)}
                    apiKey={config.apiKey || null}
                  />
                ) : (
                  <Suspense
                    fallback={
                      <div className="editor-panel editor-loading">
                        <div className="spinner" />
                      </div>
                    }
                  >
                    <CatalogEditor
                      saveAction={saveAction}
                      hideMobileActions={isMobile && mobileCatalogsOpen}
                    />
                  </Suspense>
                )}
              </PanelErrorBoundary>
            </div>
            {isMobile && (
              <footer className="mobile-workspace-footer">
                <CreditsBanner addonVariant={stats?.addonVariant ?? null} />
                {stats?.addonVariant === 'nightly' && (
                  <a href="https://tmdb-discover-plus.elfhosted.com/">Switch to Stable</a>
                )}
              </footer>
            )}
          </div>
        </main>

        <NewCatalogModal
          isOpen={showNewCatalogModal}
          onClose={() => state.setShowNewCatalogModal(false)}
          onAdd={(catalog) => {
            exitMarketplace();
            setMobileCatalogsOpen(false);
            actions.handleAddCatalog(catalog);
            if (isMobile)
              requestAnimationFrame(() => editorRef.current?.scrollIntoView({ block: 'start' }));
          }}
          imdbEnabled={tmdb.imdbEnabled}
        />

        <InstallModal
          isOpen={showInstallModal}
          onClose={() => state.setShowInstallModal(false)}
          installUrl={installData?.installUrl}
          stremioUrl={installData?.stremioUrl}
          onDonateClick={() => setIsDonateModalOpen(true)}
        />

        <ConfigMismatchModal
          isOpen={state.showMismatchModal}
          onGoToOwn={actions.handleConfigMismatchGoToOwn}
          onLoginNew={actions.handleConfigMismatchLoginNew}
        />

        <DonateModal isOpen={isDonateModalOpen} onClose={() => setIsDonateModalOpen(false)} />

        <ToastContainer toasts={toasts} removeToast={actions.removeToast} />
      </AppProviders>
    </div>
  );
}

export default App;
