import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  signInWithPopup,
  GoogleAuthProvider,
  onAuthStateChanged,
  signOut,
  User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
export const auth = getAuth(app);

const provider = new GoogleAuthProvider();
provider.addScope('email');
provider.addScope('https://www.googleapis.com/auth/spreadsheets.readonly');
provider.addScope('https://www.googleapis.com/auth/spreadsheets');
provider.setCustomParameters({
  prompt: 'select_account',
  include_granted_scopes: 'true',
});

// Active sign-in promise to prevent concurrent popups triggering auth/cancelled-popup-request.
let pendingSignInPromise: Promise<{ user: User; accessToken: string } | null> | null = null;

// Cache the access token strictly in memory (NOT in localStorage or sessionStorage).
let cachedAccessToken: string | null = null;
let cachedTokenExpiresAt = 0;
const ACCESS_TOKEN_TTL_MS = 50 * 60 * 1000;
const tokenListeners = new Set<(hasToken: boolean) => void>();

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

export const initAuth = (
  onAuthSuccess?: (user: User, token: string | null) => void,
  onAuthFailure?: () => void
) => {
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
      const signedInEmail = auth.currentUser?.email?.trim();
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
        throw new Error(
          'This preview domain is not authorized for Google Sign-In. Open the app in a new tab or use Apps Script Web App sync.'
        );
      }
      throw new Error(
        error?.message || 'Google Sign-In could not be completed. Please try again.'
      );
    } finally {
      pendingSignInPromise = null;
    }
  })();

  return pendingSignInPromise;
};

export const getAccessToken = (): string | null => {
  if (cachedAccessToken && cachedTokenExpiresAt > 0 && Date.now() >= cachedTokenExpiresAt) {
    setCachedAccessToken(null);
    return null;
  }
  return cachedAccessToken;
};

export const clearAccessToken = (): void => {
  setCachedAccessToken(null);
};

export const getCurrentUserEmail = (): string | null => {
  return auth.currentUser?.email ? auth.currentUser.email.trim().toLowerCase() : null;
};

export const logout = async () => {
  try {
    await signOut(auth);
    setCachedAccessToken(null);
  } catch (err) {
    console.error('Sign out error:', err);
  }
};

