import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import api from '../services/api';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [token, setToken] = useState(() => localStorage.getItem('cv_token'));
  const [mfaTempToken, setMfaTempToken] = useState(null);
  const [loading, setLoading] = useState(Boolean(localStorage.getItem('cv_token')));

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (!token) {
        setLoading(false);
        return;
      }
      try {
        const res = await api.me(token);
        if (!cancelled) setUser(res.data.user);
      } catch {
        if (!cancelled) {
          localStorage.removeItem('cv_token');
          setToken(null);
          setUser(null);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [token]);

  const value = useMemo(
    () => ({
      user,
      token,
      mfaTempToken,
      loading,
      async login(email, password) {
        const res = await api.login({ email, password });
        if (res.data.mfaRequired) {
          setMfaTempToken(res.data.tempToken);
          return { mfaRequired: true };
        }
        localStorage.setItem('cv_token', res.data.accessToken);
        setToken(res.data.accessToken);
        setUser(res.data.user);
        setMfaTempToken(null);
        return { mfaRequired: false };
      },
      async completeMfaLogin(code) {
        const res = await api.mfaLoginVerify(mfaTempToken, code);
        localStorage.setItem('cv_token', res.data.accessToken);
        setToken(res.data.accessToken);
        setUser(res.data.user);
        setMfaTempToken(null);
      },
      async register(name, email, password, confirmPassword) {
        const res = await api.register({ name, email, password, confirmPassword });
        return res.data.user;
      },
      logout() {
        localStorage.removeItem('cv_token');
        setToken(null);
        setUser(null);
        setMfaTempToken(null);
      },
      setSession(accessToken, nextUser) {
        localStorage.setItem('cv_token', accessToken);
        setToken(accessToken);
        setUser(nextUser);
      },
    }),
    [user, token, mfaTempToken, loading]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  return useContext(AuthContext);
}
