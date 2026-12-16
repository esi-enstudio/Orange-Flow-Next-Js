"use client";

import React, { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/context/AuthContext";
import apiClient, { resolveImageUrl } from "@/lib/api";
import { Lock, User, Loader2, AlertCircle, Eye, EyeOff } from "lucide-react";
import { useLanguage } from "@/i18n/useLanguage";

export default function LoginPage() {
  const router = useRouter();
  const { login } = useAuth();
  const { t } = useLanguage();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [retryUntil, setRetryUntil] = useState<number | null>(null);
  const [retrySeconds, setRetrySeconds] = useState(0);
  const [logo, setLogo] = useState<string | null>(null);
  const [logoFailed, setLogoFailed] = useState(false);

  useEffect(() => {
    if (retryUntil === null) return;
    const timer = window.setInterval(() => {
      const remaining = Math.max(
        0,
        Math.ceil((retryUntil - Date.now()) / 1000)
      );
      setRetrySeconds(remaining);
      if (remaining === 0) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retryUntil]);

  useEffect(() => {
    let active = true;
    apiClient.get("settings/brand").then((res) => {
      if (!active) return;
      const url = resolveImageUrl(res.data?.logo);
      setLogo(url);
      if (!url) setLogoFailed(false);
    }).catch(() => {
      if (active) setLogoFailed(false);
    });
    return () => { active = false; };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading || retrySeconds > 0) return;
    setLoading(true);
    setError("");
    setRetryUntil(null);
    setRetrySeconds(0);

    try {
      const params = new URLSearchParams();
      params.append("username", username);
      params.append("password", password);

      const response = await apiClient.post("auth/login", params, {
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
      });
      await login(response.data.access_token);
    } catch (err: any) {
      const detail = err.response?.data?.detail;
      const retryAfter = Number(err.response?.headers?.["retry-after"]);
      if (err.response?.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0) {
        const seconds = Math.ceil(retryAfter);
        setRetryUntil(Date.now() + seconds * 1000);
        setRetrySeconds(seconds);
        setError(t("login.rate_limited"));
        return;
      }

      let msg = t('login.invalid_credentials');
      if (typeof detail === "string") msg = detail;
      else if (Array.isArray(detail)) msg = detail.map((e: any) => e.msg).join(", ");
      setError(msg);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-[#F8FAFC] dark:bg-slate-950 p-4">
      <div className="max-w-md w-full space-y-8 bg-white dark:bg-slate-900 p-8 rounded-2xl shadow-xl border border-gray-100 dark:border-slate-800">
        <div className="text-center">
          <div className="mx-auto h-12 w-12 bg-primary-500 rounded-xl flex items-center justify-center mb-4">
            {logo && !logoFailed ? (
              <img
                src={logo}
                alt="Logo"
                className="h-12 w-12 object-contain rounded-xl bg-white dark:bg-slate-900"
                onError={() => setLogoFailed(true)}
              />
            ) : (
              <Lock className="text-white h-6 w-6" />
            )}
          </div>
          <h2 className="text-3xl font-extrabold text-gray-900 dark:text-gray-100">{t('login.title')}</h2>
          <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">
            {t('login.subtitle')}
          </p>
        </div>

        {error && (
          <div
            role="alert"
            className="bg-red-50 dark:bg-red-500/10 border border-red-100 dark:border-red-500/20 text-red-600 dark:text-red-400 p-3 rounded-lg flex items-center gap-2 text-sm"
          >
            <AlertCircle className="h-4 w-4" />
            <div>
              <p>{error}</p>
              {retrySeconds > 0 ? (
                <p className="mt-1 font-semibold">
                  {t("login.retry_countdown", {
                    time: `${String(Math.floor(retrySeconds / 60)).padStart(2, "0")}:${String(retrySeconds % 60).padStart(2, "0")}`,
                  })}
                </p>
              ) : null}
            </div>
          </div>
        )}

        <form className="mt-8 space-y-6" onSubmit={handleSubmit}>
          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                {t('login.username_label')}
              </label>
              <div className="relative">
                <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                  <User className="h-4 w-4 text-gray-400" />
                </div>
                <input
                  type="text"
                  required
                  className="appearance-none block w-full pl-10 pr-3 py-2 border border-gray-200 dark:border-slate-800 rounded-lg bg-gray-50 dark:bg-slate-800 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-primary-500 transition-all text-sm"
                  placeholder={t('login.username_placeholder')}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                />
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                {t('login.password_label')}
              </label>
              <div className="relative">
                <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                  <Lock className="h-4 w-4 text-gray-400" />
                </div>
                <input
                  type={showPassword ? "text" : "password"}
                  required
                  className="appearance-none block w-full pl-10 pr-10 py-2 border border-gray-200 dark:border-slate-800 rounded-lg bg-gray-50 dark:bg-slate-800 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-primary-500 transition-all text-sm"
                  placeholder={t('login.password_placeholder')}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
                <button
                  type="button"
                  className="absolute inset-y-0 right-0 pr-3 flex items-center text-gray-400 hover:text-primary-500 transition-colors"
                  onClick={() => setShowPassword(!showPassword)}
                >
                  {showPassword ? (
                    <EyeOff className="h-4 h-4" />
                  ) : (
                    <Eye className="h-4 h-4" />
                  )}
                </button>
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between">
            <div className="flex items-center">
              <input
                id="remember-me"
                name="remember-me"
                type="checkbox"
                className="h-4 w-4 text-primary-600 focus:ring-primary-500 border-gray-300 rounded cursor-pointer"
              />
              <label htmlFor="remember-me" className="ml-2 block text-sm text-gray-500 dark:text-gray-400 cursor-pointer">
                {t('login.remember_me')}
              </label>
            </div>
            <div className="text-sm">
              <button
                type="button"
                onClick={() => router.push("/forgot-password")}
                className="font-medium text-primary-600 hover:text-primary-500 bg-transparent border-none cursor-pointer"
              >
                {t('login.forgot_password')}
              </button>
            </div>
          </div>

          <button
            type="submit"
            disabled={loading || retrySeconds > 0}
            className="group relative w-full flex justify-center py-2.5 px-4 border border-transparent text-sm font-bold rounded-lg text-white bg-primary-600 hover:bg-primary-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-primary-500 transition-all cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
          >
            {loading ? (
              <Loader2 className="animate-spin h-5 w-5" />
            ) : (
              t('login.sign_in')
            )}
          </button>
        </form>

        <div className="text-center mt-4">
          <p className="text-sm text-gray-500 dark:text-gray-400">
            {t('login.contact_admin')}
          </p>
        </div>
      </div>
    </div>
  );
}
