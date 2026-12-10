import {
  signInWithPopup,
  signInWithCredential,
  GoogleAuthProvider,
  onAuthStateChanged,
  signOut,
  User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';
import { auth, getFirebaseUserEmail } from './firebase';

export { auth };

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            hint?: string;
            prompt?: string;
            callback: (response: {
              access_token?: string;
              error?: string;
              error_description?: string;
            }) => void;
            error_callback?: (error: {
              type?: string;
              message?: string;
            }) => void;
          }) => {
            requestAccessToken: (overrideConfig?: {
              prompt?: string;
              hint?: string;
            }) => void;
          };
        };
      };
    };
  }
}

const OAUTH_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/spreadsheets.readonly',
  'https://www.googleapis.com/auth/spreadsheets',
];

const provider = new GoogleAuthProvider();
provider.addScope('email');
provider.addScope('https://www.googleapis.com/auth/spreadsheets.readonly');
provider.addScope('https://www.googleapis.com/auth/spreadsheets');
provider.setCustomParameters({
  prompt: 'select_account',
  include_granted_scopes: 'true',
});

export class UnauthorizedDomainError extends Error {
  code = 'auth/unauthorized-domain';
  hostname: string;
  authorizedAppUrl: string | null;

  constructor(
    message: string,
    hostname: string,
    authorizedAppUrl: string | null = null
  ) {
    super(message);
    this.name = 'UnauthorizedDomainError';
    this.hostname = hostname;
    this.authorizedAppUrl = authorizedAppUrl;
  }
}

// Active sign-in promise to prevent concurrent popups triggering auth/cancelled-popup-request.
let pendingSignInPromise: Promise<{ user: User; accessToken: string } | null> | null =
  null;

// Cache the access token strictly in memory (NOT in localStorage or sessionStorage).
let cachedAccessToken: string | null = null;
let cachedTokenExpiresAt = 0;
const ACCESS_TOKEN_TTL_MS = 50 * 60 * 1000;
const tokenListeners = new Set<(hasToken: boolean) => void>();

// Cache live authorized domains check from Identity Toolkit
interface OriginCheckCache {
  authorized: boolean;
  authorizedDomains: string[];
  authorizedAppUrl: string | null;
  checkedAt: number;
}
let originCheckCache: OriginCheckCache | null = null;
let originCheckInFlight: Promise<OriginCheckCache> | null = null;
let gsiLoadPromise: Promise<boolean> | null = null;

const matchAuthorizedHostname = (hostname: string, pattern: string): boolean => {
  const cleanHost = hostname.trim().toLowerCase();
  const cleanPattern = pattern.trim().toLowerCase();
  if (!cleanHost || !cleanPattern) return false;
  if (cleanPattern.startsWith('chrome-extension://')) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(cleanPattern)) {
    return cleanHost === cleanPattern;
  }
  return cleanHost === cleanPattern || cleanHost.endsWith(`.${cleanPattern}`);
};

const pickPreferredAuthorizedAppUrl = (domains: string[]): string | null => {
  if (!Array.isArray(domains) || domains.length === 0) return null;
  const currentHost =
    typeof window !== 'undefined' ? window.location.hostname.toLowerCase() : '';
  const preferDev = currentHost.includes('ais-dev-');

  const preDomains = domains.filter((d) => /^ais-pre-.*\.run\.app$/i.test(d));
  const devDomains = domains.filter((d) => /^ais-dev-.*\.run\.app$/i.test(d));
  const cloudRunDomains = domains.filter(
    (d) =>
      /\.run\.app$/i.test(d) &&
      !/^ais-(?:dev|pre|mob)-/i.test(d)
  );
  const aiStudioDomains = domains.filter((d) => /\.ai\.studio$/i.test(d));

  const chosen = preferDev
    ? devDomains[devDomains.length - 1] ||
      preDomains[preDomains.length - 1] ||
      cloudRunDomains[cloudRunDomains.length - 1] ||
      aiStudioDomains[aiStudioDomains.length - 1]
    : preDomains[preDomains.length - 1] ||
      cloudRunDomains[cloudRunDomains.length - 1] ||
      aiStudioDomains[aiStudioDomains.length - 1] ||
      devDomains[devDomains.length - 1];

  return chosen ? `https://${chosen}` : null;
};

const checkCurrentOriginAuthorized = async (
  forceRefresh = false
): Promise<OriginCheckCache> => {
  if (typeof window === 'undefined') {
    return {
      authorized: true,
      authorizedDomains: [],
      authorizedAppUrl: null,
      checkedAt: Date.now(),
    };
  }

  if (
    !forceRefresh &&
    originCheckCache &&
    Date.now() - originCheckCache.checkedAt < 30_000
  ) {
    return originCheckCache;
  }

  if (!forceRefresh && originCheckInFlight) {
    return originCheckInFlight;
  }

  originCheckInFlight = (async () => {
    try {
      const apiKey = firebaseConfig?.apiKey;
      if (!apiKey) {
        const fallback: OriginCheckCache = {
          authorized: true,
          authorizedDomains: [],
          authorizedAppUrl: null,
          checkedAt: Date.now(),
        };
        originCheckCache = fallback;
        return fallback;
      }

      const resp = await fetch(
        `https://identitytoolkit.googleapis.com/v1/projects?key=${encodeURIComponent(
          apiKey
        )}`,
        { cache: 'no-store' }
      );
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const data = (await resp.json()) as { authorizedDomains?: string[] };
      const domains = Array.isArray(data?.authorizedDomains)
        ? data.authorizedDomains
        : [];
      const currentHost = window.location.hostname;
      const authorized = domains.some((d) =>
        matchAuthorizedHostname(currentHost, d)
      );
      const result: OriginCheckCache = {
        authorized,
        authorizedDomains: domains,
        authorizedAppUrl: pickPreferredAuthorizedAppUrl(domains),
        checkedAt: Date.now(),
      };
      originCheckCache = result;
      return result;
    } catch {
      const fallback: OriginCheckCache = {
        authorized: true,
        authorizedDomains: originCheckCache?.authorizedDomains || [],
        authorizedAppUrl: originCheckCache?.authorizedAppUrl || null,
        checkedAt: Date.now(),
      };
      originCheckCache = fallback;
      return fallback;
    } finally {
      originCheckInFlight = null;
    }
  })();

  return originCheckInFlight;
};

const ensureGsiClientLoaded = async (): Promise<boolean> => {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return false;
  }
  if (window.google?.accounts?.oauth2) {
    return true;
  }
  if (gsiLoadPromise) {
    return gsiLoadPromise;
  }

  gsiLoadPromise = new Promise<boolean>((resolve) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[src^="https://accounts.google.com/gsi/client"]'
    );
    if (existing) {
      if (window.google?.accounts?.oauth2) {
        resolve(true);
        return;
      }
      existing.addEventListener('load', () =>
        resolve(Boolean(window.google?.accounts?.oauth2))
      );
      existing.addEventListener('error', () => resolve(false));
      setTimeout(() => resolve(Boolean(window.google?.accounts?.oauth2)), 4000);
      return;
    }

    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = () => resolve(Boolean(window.google?.accounts?.oauth2));
    script.onerror = () => resolve(false);
    document.head.appendChild(script);
    setTimeout(() => resolve(Boolean(window.google?.accounts?.oauth2)), 5000);
  });

  return gsiLoadPromise;
};

const warmAuthOriginAndGsi = () => {
  if (typeof window === 'undefined') return;
  void checkCurrentOriginAuthorized(false).then((status) => {
    if (!status.authorized && firebaseConfig?.oAuthClientId) {
      void ensureGsiClientLoaded();
    }
  });
};

const signInViaGisTokenClient = async (
  forceConsent: boolean,
  selectAccount: boolean,
  authorizedAppUrl: string | null
): Promise<{ user: User; accessToken: string } | null> => {
  const oauthClientId = firebaseConfig?.oAuthClientId;
  if (!oauthClientId || !window.google?.accounts?.oauth2) {
    const host =
      typeof window !== 'undefined' ? window.location.hostname : 'this domain';
    throw new UnauthorizedDomainError(
      authorizedAppUrl
        ? `Google Sign-In is not authorized on "${host}". Open the authorized app URL in a new tab or add "${host}" in Firebase Auth Authorized Domains.`
        : `Google Sign-In is not authorized on "${host}". Add "${host}" to Authorized Domains in Firebase Authentication Settings.`,
      host,
      authorizedAppUrl
    );
  }

  const signedInEmail = getFirebaseUserEmail(auth.currentUser) || undefined;
  const promptValue = forceConsent
    ? 'consent select_account'
    : signedInEmail && !selectAccount
    ? ''
    : 'select_account';

  const token = await new Promise<string | null>((resolve, reject) => {
    try {
      const tokenClient = window.google!.accounts!.oauth2!.initTokenClient({
        client_id: oauthClientId,
        scope: OAUTH_SCOPES.join(' '),
        ...(signedInEmail && !selectAccount && !forceConsent
          ? { hint: signedInEmail }
          : {}),
        callback: (response) => {
          if (response?.error) {
            if (
              response.error === 'access_denied' ||
              response.error === 'popup_closed_by_user'
            ) {
              resolve(null);
              return;
            }
            const host = window.location.hostname;
            reject(
              new UnauthorizedDomainError(
                response.error_description ||
                  `Google Sign-In is not authorized on "${host}". Open the authorized app URL in a new tab.`,
                host,
                authorizedAppUrl
              )
            );
            return;
          }
          if (!response?.access_token) {
            reject(
              new Error('No access token returned from Google authentication.')
            );
            return;
          }
          resolve(response.access_token);
        },
        error_callback: (err) => {
          if (err?.type === 'popup_closed') {
            resolve(null);
            return;
          }
          if (err?.type === 'popup_failed_to_open') {
            reject(
              new Error(
                'Google sign-in popup was blocked by your browser. Please allow popups for this site and try again.'
              )
            );
            return;
          }
          const host = window.location.hostname;
          reject(
            new UnauthorizedDomainError(
              err?.message ||
                `Google Sign-In is not authorized on "${host}". Open the authorized app URL in a new tab.`,
              host,
              authorizedAppUrl
            )
          );
        },
      });

      tokenClient.requestAccessToken({
        prompt: promptValue,
        ...(signedInEmail && !selectAccount && !forceConsent
          ? { hint: signedInEmail }
          : {}),
      });
    } catch (err: any) {
      reject(err);
    }
  });

  if (!token) {
    return null;
  }

  const credential = GoogleAuthProvider.credential(null, token);
  const result = await signInWithCredential(auth, credential);
  setCachedAccessToken(token);
  return { user: result.user, accessToken: token };
};

const setCachedAccessToken = (token: string | null) => {
  cachedAccessToken = token;
  cachedTokenExpiresAt = token ? Date.now() + ACCESS_TOKEN_TTL_MS : 0;
  const hasToken = Boolean(token);
  tokenListeners.forEach((listener) => {
    try {
      listener(hasToken);
    } catch {
      // Ignore listener errors
    }
  });
};

export const subscribeAccessToken = (
  listener: (hasToken: boolean) => void
): (() => void) => {
  tokenListeners.add(listener);
  return () => {
    tokenListeners.delete(listener);
  };
};

export const getAuthorizedAppUrl = (): string | null => {
  return originCheckCache?.authorizedAppUrl || null;
};

export const initAuth = (
  onAuthSuccess?: (user: User, token: string | null) => void,
  onAuthFailure?: () => void
) => {
  warmAuthOriginAndGsi();
  return onAuthStateChanged(auth, async (user: User | null) => {
    if (user) {
      if (onAuthSuccess) {
        onAuthSuccess(user, getAccessToken());
      }
    } else {
      setCachedAccessToken(null);
      if (onAuthFailure) {
        onAuthFailure();
      }
    }
  });
};

export const googleSignIn = async (
  forceConsent = false,
  selectAccount = false
): Promise<{ user: User; accessToken: string } | null> => {
  if (pendingSignInPromise) {
    return pendingSignInPromise;
  }

  pendingSignInPromise = (async () => {
    try {
      // If origin pre-check already determined this domain isn't in Firebase authorizedDomains
      // and GIS client is loaded, use GIS + signInWithCredential synchronously in click gesture.
      if (
        originCheckCache &&
        !originCheckCache.authorized &&
        window.google?.accounts?.oauth2 &&
        firebaseConfig?.oAuthClientId
      ) {
        return await signInViaGisTokenClient(
          forceConsent,
          selectAccount,
          originCheckCache.authorizedAppUrl
        );
      }

      const signedInEmail = getFirebaseUserEmail(auth.currentUser);
      const customParams: Record<string, string> = {
        include_granted_scopes: 'true',
      };
      if (forceConsent) {
        customParams.prompt = 'consent select_account';
      } else if (signedInEmail && !selectAccount) {
        customParams.login_hint = signedInEmail;
      } else {
        customParams.prompt = 'select_account';
      }
      provider.setCustomParameters(customParams);

      const result = await signInWithPopup(auth, provider);
      const credential = GoogleAuthProvider.credentialFromResult(result);
      if (!credential?.accessToken) {
        throw new Error('No access token returned from Google authentication.');
      }

      setCachedAccessToken(credential.accessToken);
      return { user: result.user, accessToken: credential.accessToken };
    } catch (error: any) {
      const code = String(error?.code || '');
      if (
        code === 'auth/popup-closed-by-user' ||
        code === 'auth/cancelled-popup-request'
      ) {
        return null;
      }
      if (code === 'auth/popup-blocked') {
        throw new Error(
          'Google sign-in popup was blocked by your browser. Please allow popups for this site and try again.'
        );
      }
      if (code === 'auth/unauthorized-domain') {
        const freshCheck = await checkCurrentOriginAuthorized(true);
        const host =
          typeof window !== 'undefined'
            ? window.location.hostname
            : 'this preview domain';

        // Warm GIS for immediate retry on next click if needed
        if (firebaseConfig?.oAuthClientId) {
          void ensureGsiClientLoaded();
        }

        if (freshCheck.authorized) {
          throw new Error(
            'Your domain is now authorized for Google Sign-In. Please reload this page once and click Sign in with Google again.'
          );
        }

        throw new UnauthorizedDomainError(
          freshCheck.authorizedAppUrl
            ? `Domain "${host}" is not authorized for Google Sign-In. Open the authorized app URL in a new tab, or add "${host}" to Authorized Domains in Firebase Authentication.`
            : `Domain "${host}" is not authorized for Google Sign-In. Open the app in a new tab on its authorized URL or add "${host}" in Firebase Authentication Settings.`,
          host,
          freshCheck.authorizedAppUrl
        );
      }
      if (error instanceof UnauthorizedDomainError) {
        throw error;
      }
      throw new Error(
        error?.message ||
          'Google Sign-In could not be completed. Please try again.'
      );
    } finally {
      pendingSignInPromise = null;
    }
  })();

  return pendingSignInPromise;
};

export const getAccessToken = (): string | null => {
  if (
    cachedAccessToken &&
    cachedTokenExpiresAt > 0 &&
    Date.now() >= cachedTokenExpiresAt
  ) {
    setCachedAccessToken(null);
    return null;
  }
  return cachedAccessToken;
};

export const clearAccessToken = (): void => {
  setCachedAccessToken(null);
};

export const getCurrentUserEmail = (): string | null => {
  return getFirebaseUserEmail(auth.currentUser);
};

export const logout = async () => {
  try {
    await signOut(auth);
    setCachedAccessToken(null);
  } catch (err) {
    console.error('Sign out error:', err);
  }
};
