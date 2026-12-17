/* Shared Fantomixx admin shell (Phase 1): authentication guard, API helper,
 * active navigation, mobile drawer, identity + logout. Loaded by every new
 * admin page; the legacy dashboard page does not load this file. The backend
 * requireAdmin middleware remains authoritative — this is UX/navigation only.
 * No PocketBase tokens are stored in the browser; admin auth is the existing
 * server session cookie. */
(function () {
  'use strict';

  let sessionPromise = null;
  let redirecting = false;

  function resolveNextDestination(raw) {
    if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) {
      return null;
    }
    try {
      const url = new URL(raw, window.location.origin);
      return url.origin === window.location.origin
        ? `${url.pathname}${url.search}${url.hash}`
        : null;
    } catch {
      return null;
    }
  }

  function loginUrlWithNext() {
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const safe = resolveNextDestination(current) || '/admin';
    return `/admin-login?next=${encodeURIComponent(safe)}`;
  }

  function redirectToLoginOnce() {
    if (redirecting) return;
    redirecting = true;
    window.location.assign(loginUrlWithNext());
  }

  async function api(url, options = {}) {
    const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
    const res = await fetch(url, {
      ...options,
      credentials: options.credentials || 'include',
      headers: {
        ...(options.body && !isFormData ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {})
      }
    });
    if (res.status === 401) {
      redirectToLoginOnce();
      const error = new Error('Unauthorized');
      error.status = 401;
      throw error;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const error = new Error(text || `Request failed (${res.status})`);
      error.status = res.status;
      throw error;
    }
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  }

  function getSession() {
    if (!sessionPromise) {
      sessionPromise = (async () => {
        try {
          const res = await fetch('/api/admin/session', { credentials: 'include' });
          if (res.status === 401) {
            redirectToLoginOnce();
            return null;
          }
          if (!res.ok) return null;
          return await res.json().catch(() => null);
        } catch {
          redirectToLoginOnce();
          return null;
        }
      })();
    }
    return sessionPromise;
  }

  async function logout() {
    try {
      await fetch('/api/admin/logout', { method: 'POST', credentials: 'include' });
    } catch {
      // Session may already be gone; navigation below is the source of truth.
    }
    window.location.assign('/admin-login');
  }

  function initShell() {
    if (!document.querySelector('[data-admin-shell]')) return;

    const activeKey = document.body?.dataset?.activeNav || '';
    document.querySelectorAll('[data-nav-key]').forEach((link) => {
      if (link.getAttribute('data-nav-key') === activeKey) {
        link.classList.add('is-active');
        link.setAttribute('aria-current', 'page');
      }
    });

    const sidebar = document.querySelector('[data-admin-sidebar]');
    const toggle = document.querySelector('[data-admin-menu-toggle]');
    const backdrop = document.querySelector('[data-admin-drawer-backdrop]');
    const setDrawerOpen = (open) => {
      if (!sidebar) return;
      sidebar.classList.toggle('is-open', open);
      if (backdrop) backdrop.hidden = !open;
      toggle?.setAttribute('aria-expanded', String(open));
    };
    if (sidebar && toggle) {
      toggle.addEventListener('click', () => setDrawerOpen(!sidebar.classList.contains('is-open')));
      backdrop?.addEventListener('click', () => setDrawerOpen(false));
      sidebar.querySelectorAll('a').forEach((link) => {
        link.addEventListener('click', () => setDrawerOpen(false));
      });
      document.addEventListener('click', (event) => {
        if (sidebar.classList.contains('is-open') &&
            !sidebar.contains(event.target) && !toggle.contains(event.target)) {
          setDrawerOpen(false);
        }
      });
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && sidebar.classList.contains('is-open')) {
          setDrawerOpen(false);
          toggle.focus();
        }
      });
    }

    document.querySelectorAll('[data-admin-logout]').forEach((button) => {
      button.addEventListener('click', () => { logout(); });
    });

    getSession().then((session) => {
      if (!session) return;
      const label = session.admin?.email || session.user?.email || session.email || 'Administrator';
      document.querySelectorAll('[data-admin-identity]').forEach((el) => {
        el.textContent = label;
      });
    });
  }

  window.FantomixxAdminShell = {
    api,
    getSession,
    logout,
    resolveNextDestination,
    redirectToLoginOnce
  };

  document.addEventListener('DOMContentLoaded', initShell);
})();
