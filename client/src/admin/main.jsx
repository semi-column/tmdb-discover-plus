import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../styles/globals.css';
import './admin.css';
import { AdminApp } from './AdminApp.jsx';
import { ErrorBoundary } from '../components/layout/ErrorBoundary';
import { installGlobalErrorLogging } from '../utils/logger';

installGlobalErrorLogging();

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <ErrorBoundary>
      <AdminApp />
    </ErrorBoundary>
  </StrictMode>
);
