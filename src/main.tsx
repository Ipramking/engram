import { StrictMode, Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import './index.css'
import App from './App.tsx'
import LoginPage from './pages/LoginPage.tsx'
import RegisterPage from './pages/RegisterPage.tsx'
import { AuthProvider } from './context/AuthContext.tsx'
import { ErrorBoundary } from './components/ErrorBoundary.tsx'

// Heavy pages load on demand so the landing page stays light.
const DocsPage = lazy(() => import('./pages/DocsPage.tsx'))
const DashboardPage = lazy(() => import('./pages/DashboardPage.tsx'))
const OAuthPage = lazy(() => import('./pages/OAuthPage.tsx'))
const SharePage = lazy(() => import('./pages/SharePage.tsx'))
const LegalPage = lazy(() => import('./pages/LegalPage.tsx'))
const ForgotPasswordPage = lazy(() => import('./pages/PasswordResetPages.tsx').then((m) => ({ default: m.ForgotPasswordPage })))
const ResetPasswordPage = lazy(() => import('./pages/PasswordResetPages.tsx').then((m) => ({ default: m.ResetPasswordPage })))

// Installable app (needed for the Android share target). Network-first, caches nothing.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}))
}

const Loading = () => <div className="min-h-dvh bg-bg" aria-busy="true" />

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthProvider>
      <BrowserRouter>
        <ErrorBoundary variant="screen">
          <Suspense fallback={<Loading />}>
            <Routes>
              <Route path="/" element={<App />} />
              <Route path="/docs" element={<DocsPage />} />
              <Route path="/setup" element={<DocsPage />} />
              {/* The old setup wizard and anonymous space links were retired: setup lives in the dashboard. */}
              <Route path="/setup/wizard" element={<Navigate to="/dashboard?tab=connect" replace />} />
              <Route path="/setup/token" element={<Navigate to="/dashboard?tab=keys" replace />} />
              <Route path="/login" element={<LoginPage />} />
              <Route path="/register" element={<RegisterPage />} />
              <Route path="/forgot-password" element={<ForgotPasswordPage />} />
              <Route path="/reset-password" element={<ResetPasswordPage />} />
              <Route path="/dashboard" element={<DashboardPage />} />
              <Route path="/oauth/authorize" element={<OAuthPage />} />
              <Route path="/share" element={<SharePage />} />
              <Route path="/privacy" element={<LegalPage doc="privacy" />} />
              <Route path="/terms" element={<LegalPage doc="terms" />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
        </ErrorBoundary>
      </BrowserRouter>
    </AuthProvider>
  </StrictMode>,
)
