import { useCallback, useEffect, useMemo, useState } from 'react';
import { Lock, LogOut } from 'lucide-react';
import { AdminAuthModal } from './components/AdminAuthModal';
import { AndroidIcon } from './components/AndroidIcon';
import { ApkList } from './components/ApkList';
import { FeaturedBuildCard } from './components/FeaturedBuildCard';
import { UploadPanel } from './components/UploadPanel';
import type { ApkItem, AuthStatus } from './types/apk';

export default function App() {
  const [apks, setApks] = useState<ApkItem[]>([]);
  const [loadingApks, setLoadingApks] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('apk');
  });

  const [token, setToken] = useState<string | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatus>({
    configured: true,
    needsSetup: false,
    authenticated: false,
  });
  const [authModalOpen, setAuthModalOpen] = useState(false);

  const fetchApks = useCallback(async (authToken: string | null) => {
    setLoadError(null);
    try {
      const headers: HeadersInit = authToken
        ? { Authorization: `Bearer ${authToken}` }
        : {};
      const res = await fetch('/api/apks', { headers });
      if (!res.ok) throw new Error('Failed to load builds');
      const data = (await res.json()) as { apks?: ApkItem[] };
      const list = Array.isArray(data.apks) ? data.apks : [];
      setApks(list);

      setSelectedId((prev) => {
        if (prev && list.some((item) => item.id === prev)) return prev;
        return list[0]?.id ?? null;
      });
    } catch {
      setLoadError('Unable to load uploaded APK list. Please refresh.');
    } finally {
      setLoadingApks(false);
    }
  }, []);

  const fetchAuthStatus = useCallback(async (currentToken: string | null) => {
    try {
      const headers: HeadersInit = currentToken
        ? { Authorization: `Bearer ${currentToken}` }
        : {};
      const res = await fetch('/api/auth/status', { headers });
      if (!res.ok) return;
      const data = (await res.json()) as AuthStatus;
      setAuthStatus(data);
      if (!data.authenticated && currentToken) {
        setToken(null);
      }
    } catch {
      // ignore transient network check error
    }
  }, []);

  useEffect(() => {
    fetchApks(null);
    fetchAuthStatus(null);
  }, [fetchApks, fetchAuthStatus]);

  const selectedApk = useMemo(() => {
    if (apks.length === 0) return null;
    if (selectedId) {
      const match = apks.find((item) => item.id === selectedId);
      if (match) return match;
    }
    return apks[0];
  }, [apks, selectedId]);

  const handleSelectApk = (id: string) => {
    setSelectedId(id);
    const url = new URL(window.location.href);
    url.searchParams.set('apk', id);
    window.history.replaceState(null, '', url.toString());
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleUploaded = (newApk: ApkItem) => {
    setApks((prev) => [newApk, ...prev]);
    setSelectedId(newApk.id);
    const url = new URL(window.location.href);
    url.searchParams.set('apk', newApk.id);
    window.history.replaceState(null, '', url.toString());
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleUpdateLogo = async (id: string, file: File) => {
    if (!token) {
      setAuthModalOpen(true);
      return;
    }

    const allowed = ['image/png', 'image/jpeg', 'image/webp'];
    if (!allowed.includes(file.type)) {
      setLoadError('App logo must be a PNG, JPG, or WebP image.');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setLoadError('App logo must be smaller than 2 MB.');
      return;
    }

    const formData = new FormData();
    formData.append('logo', file);

    const res = await fetch(`/api/apks/${encodeURIComponent(id)}/logo`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });

    if (res.status === 401) {
      handleSessionExpired();
      return;
    }

    const data = (await res.json().catch(() => ({}))) as { apk?: ApkItem; error?: string };
    if (!res.ok || !data.apk) {
      setLoadError(data.error || 'Failed to update app logo.');
      return;
    }

    setLoadError(null);
    setApks((prev) => prev.map((item) => (item.id === id ? data.apk! : item)));
  };

  const handleTogglePublic = async (id: string, nextPublic: boolean) => {
    if (!token) {
      setAuthModalOpen(true);
      return;
    }

    const res = await fetch(`/api/apks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ isPublic: nextPublic }),
    });

    if (res.status === 401) {
      handleSessionExpired();
      return;
    }

    const data = (await res.json().catch(() => ({}))) as { apk?: ApkItem; error?: string };
    if (!res.ok || !data.apk) {
      setLoadError(data.error || 'Failed to update visibility.');
      return;
    }

    setLoadError(null);
    setApks((prev) => prev.map((item) => (item.id === id ? data.apk! : item)));
  };

  const handleDeleteApk = async (id: string) => {
    if (!token) {
      setAuthModalOpen(true);
      return;
    }

    const res = await fetch(`/api/apks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (res.status === 401) {
      handleSessionExpired();
      return;
    }

    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      setLoadError(data.error || 'Failed to delete APK.');
      return;
    }

    setApks((prev) => {
      const next = prev.filter((item) => item.id !== id);
      if (selectedId === id) {
        const nextId = next[0]?.id ?? null;
        setSelectedId(nextId);
        const url = new URL(window.location.href);
        if (nextId) {
          url.searchParams.set('apk', nextId);
        } else {
          url.searchParams.delete('apk');
        }
        window.history.replaceState(null, '', url.toString());
      }
      return next;
    });
  };

  const handleAuthenticated = (newToken: string) => {
    setToken(newToken);
    setAuthStatus({ configured: true, needsSetup: false, authenticated: true });
    fetchApks(newToken);
  };

  const handleLogout = async () => {
    const activeToken = token;
    setToken(null);
    setAuthStatus((prev) => ({ ...prev, authenticated: false }));
    if (activeToken) {
      try {
        await fetch('/api/auth/logout', {
          method: 'POST',
          headers: { Authorization: `Bearer ${activeToken}` },
        });
      } catch {
        // ignore logout network failure
      }
    }
    fetchApks(null);
  };

  const handleSessionExpired = () => {
    setToken(null);
    setAuthStatus((prev) => ({ ...prev, authenticated: false }));
    setAuthModalOpen(true);
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#0A0D0C] text-[#F2F7F4]">
      <header className="sticky top-0 z-30 border-b border-[#1E2622] bg-[#0A0D0C]/90 backdrop-blur-md">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-8">
          <a
            href="/"
            className="inline-flex items-center gap-2.5 text-lg font-bold tracking-tight text-[#F2F7F4] whitespace-nowrap shrink-0"
          >
            <AndroidIcon className="w-6 h-6 text-[#3DDC84] shrink-0" />
            <span>APKDrop</span>
          </a>

          <nav
            aria-label="Primary navigation"
            className="hidden md:flex items-center gap-6 text-sm font-medium text-[#A2B3AA]"
          >
            <a
              href="#builds"
              className="hover:text-[#F2F7F4] hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0"
            >
              Builds
            </a>
            <a
              href="#upload"
              className="hover:text-[#F2F7F4] hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0"
            >
              Upload
            </a>
            <a
              href="#guide"
              className="hover:text-[#F2F7F4] hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0"
            >
              Install Guide
            </a>
          </nav>

          <div className="shrink-0">
            {authStatus.authenticated ? (
              <button
                type="button"
                onClick={handleLogout}
                className="inline-flex items-center gap-2 min-h-[44px] px-4 py-2 rounded-xl bg-[#16221B] hover:bg-[#1E2E25] border border-[#294033] text-xs font-semibold text-[#3DDC84] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
                Lock Admin
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setAuthModalOpen(true)}
                className="inline-flex items-center gap-2 min-h-[44px] px-4 py-2 rounded-xl bg-[#161C19] hover:bg-[#1E2622] border border-[#28322D] text-xs font-semibold text-[#F2F7F4] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Lock className="w-3.5 h-3.5 text-[#3DDC84]" aria-hidden="true" />
                {authStatus.needsSetup ? 'Set Admin Password' : 'Admin Unlock'}
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8 space-y-6">
        {loadError && (
          <div
            role="alert"
            className="rounded-xl bg-red-950/50 border border-red-800/60 px-4 py-3 text-sm text-red-200 flex items-center justify-between gap-4"
          >
            <span>{loadError}</span>
            <button
              type="button"
              onClick={() => fetchApks(token)}
              className="min-h-[36px] px-3 rounded-lg bg-red-900/50 hover:bg-red-900 text-xs font-medium text-white whitespace-nowrap shrink-0 cursor-pointer"
            >
              Retry
            </button>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <div className="lg:col-span-7 space-y-6">
            <FeaturedBuildCard
              apk={selectedApk}
              loading={loadingApks}
              isAdmin={authStatus.authenticated}
              onUpdateLogo={handleUpdateLogo}
              onTogglePublic={handleTogglePublic}
            />

            <UploadPanel
              isAuthenticated={authStatus.authenticated}
              needsSetup={authStatus.needsSetup}
              token={token}
              onRequestUnlock={() => setAuthModalOpen(true)}
              onSessionExpired={handleSessionExpired}
              onUploaded={handleUploaded}
            />
          </div>

          <div className="lg:col-span-5">
            <ApkList
              apks={apks}
              selectedId={selectedApk?.id ?? null}
              isAdmin={authStatus.authenticated}
              onSelect={handleSelectApk}
              onDelete={handleDeleteApk}
            />
          </div>
        </div>

        <section
          id="guide"
          aria-labelledby="guide-heading"
          className="rounded-2xl bg-[#121715] border border-[#222B27] p-5 sm:p-6"
        >
          <h2 id="guide-heading" className="text-base font-semibold text-[#F2F7F4] mb-4">
            Installing an APK on Android
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-5 text-sm">
            <div>
              <p className="font-medium text-[#3DDC84] mb-1">01. Download or Scan</p>
              <p className="text-[#9FB0A7] leading-relaxed">
                Open the share link on your Android phone or scan the QR code with your camera, then tap Download APK.
              </p>
            </div>
            <div>
              <p className="font-medium text-[#3DDC84] mb-1">02. Allow Browser Installs</p>
              <p className="text-[#9FB0A7] leading-relaxed">
                If Android prompts for permission, open Settings and enable Install unknown apps for your browser.
              </p>
            </div>
            <div>
              <p className="font-medium text-[#3DDC84] mb-1">03. Verify & Install</p>
              <p className="text-[#9FB0A7] leading-relaxed">
                Open the downloaded .apk notification and tap Install. You can match the SHA-256 hash above anytime.
              </p>
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t border-[#1A211E] py-6">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-[#6E8076]">
          <span>APKDrop · Direct Android Package Distribution</span>
          <span>Max upload size 200 MB · Only .apk packages</span>
        </div>
      </footer>

      <AdminAuthModal
        open={authModalOpen}
        needsSetup={authStatus.needsSetup}
        onClose={() => setAuthModalOpen(false)}
        onAuthenticated={handleAuthenticated}
      />
    </div>
  );
}
