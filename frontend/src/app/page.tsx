"use client";

import { useEffect, useState } from "react";
import apiClient from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { 
  Store, 
  MapPin, 
  Users, 
  TrendingUp, 
  ListTodo,
  ChevronRight,
  Circle,
  CheckCircle2,
  XCircle,
  Clock,
  Building2,
  LayoutDashboard,
} from "lucide-react";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { PageHeader, SectionHeader, StatCard, Surface } from "@/components/ui/surface";
import { useLanguage } from "@/i18n/useLanguage";
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid } from "recharts";

interface Stats {
  total_retailers: number;
  active_retailers: number;
  inactive_retailers: number;
  total_houses: number;
  total_bts: number;
  total_employees: number;
  active_employees: number;
  inactive_employees: number;
  active_users: number;
  today_activations: number;
  product_breakdown: Record<string, number>;
}

interface House {
  id: number;
  name: string;
  code: string;
  display_name: string;
}

interface Todo {
  id: number;
  title: string;
  status: string;
  priority: string;
  due_date: string | null;
}

export default function Dashboard() {
  const [stats, setStats] = useState<Stats | null>(null);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [loading, setLoading] = useState(true);
  const [houses, setHouses] = useState<House[]>([]);
  const [selectedHouseId, setSelectedHouseId] = useState<string>("");
  const [housesReady, setHousesReady] = useState(false);
  const [dailyData, setDailyData] = useState<{date: string; count: number}[]>([]);
  const [isDark, setIsDark] = useState(false);
  const { user, loading: authLoading, hasPermission, selectedHouse } = useAuth();
  const { t } = useLanguage();

  useEffect(() => {
    if (authLoading) return;

    const fetchData = async () => {
      try {
        const housesData: House[] = await apiClient.get("houses/accessible").then(res => res.data).catch(() => []);
        setHouses(housesData);
        // Default to the active house when it is accessible, otherwise the first house.
        const preferredHouse =
          housesData.find((h) => h.id === selectedHouse?.id) ?? housesData[0];
        setSelectedHouseId(preferredHouse ? String(preferredHouse.id) : "");
      } catch (err) {
        console.error("Failed to fetch dashboard data", err);
      } finally {
        setHousesReady(true);
        setLoading(false);
      }
    };
    fetchData();
  }, [authLoading]);

  useEffect(() => {
    if (!housesReady || authLoading || !hasPermission("reports.view")) return;
    const params: any = {};
    if (selectedHouseId) params.house_id = selectedHouseId;
    apiClient.get("stats", { params })
      .then(res => setStats(res.data))
      .catch(() => {});
  }, [housesReady, selectedHouseId, authLoading]);

  useEffect(() => {
    setIsDark(document.documentElement.classList.contains("dark"));
    const observer = new MutationObserver(() => {
      setIsDark(document.documentElement.classList.contains("dark"));
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    apiClient.get("todos").then(res => {
      setTodos(res.data);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!housesReady || authLoading || !hasPermission("reports.view")) return;
    const params: any = {};
    if (selectedHouseId) params.house_id = selectedHouseId;
    apiClient.get("stats/daily-activations", { params })
      .then(res => setDailyData(res.data))
      .catch(() => {});
  }, [housesReady, authLoading, selectedHouseId]);

  const activeHouse = houses.find((h) => String(h.id) === selectedHouseId);

  const statCards = [
    {
      title: t('dashboard.today_ga'),
      value: stats?.today_activations || 0,
      icon: TrendingUp,
      tone: "primary" as const,
      trend: "-3%",
      isUp: false,
    },
    {
      title: t('dashboard.total_retailers'),
      value: stats?.total_retailers || 0,
      icon: Store,
      tone: "emerald" as const,
      trend: "+12%",
      isUp: true,
    },
    {
      title: t('dashboard.active_bts'),
      value: stats?.total_bts || 0,
      icon: MapPin,
      tone: "amber" as const,
      trend: "+5%",
      isUp: true,
    },
    {
      title: t('dashboard.employees'),
      value: stats?.total_employees || 0,
      icon: Users,
      tone: "slate" as const,
      trend: "stable",
      isUp: true,
    },
  ];

  const pendingTodos = todos.filter(t => t.status === "pending");

  const priorityColor = (p: string) => {
    switch (p) {
      case "high": return "text-red-500";
      case "low": return "text-gray-400";
      default: return "text-amber-500";
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-primary-500"></div>
      </div>
    );
  }

  return (
    <div className="space-y-8 animate-in fade-in duration-500">
      <PageHeader
        icon={LayoutDashboard}
        title={activeHouse ? activeHouse.name : t('dashboard.overview')}
        titleBadge={
          activeHouse?.code ? (
            <span className="rounded-md bg-primary-50 px-2 py-0.5 text-xs font-semibold text-primary-600 dark:bg-primary-500/10 dark:text-primary-400">
              {activeHouse.code}
            </span>
          ) : undefined
        }
        subtitle={t('dashboard.welcome').replace('{name}', user?.name || t('common.user'))}
        breadcrumbLabel={t('common.breadcrumb_home')}
        breadcrumbs={[{ label: t('dashboard.overview') }]}
        actions={
          houses.length > 1 ? (
            <div className="relative">
              <Building2 className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <select
                value={selectedHouseId}
                onChange={(e) => setSelectedHouseId(e.target.value)}
                className="cursor-pointer appearance-none rounded-xl border border-slate-200 bg-white py-2 pl-9 pr-8 text-sm font-medium text-slate-900 shadow-sm outline-none transition-colors hover:bg-slate-50 focus:ring-2 focus:ring-primary-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
              >
                {houses.map((h) => (
                  <option key={h.id} value={h.id}>{h.display_name}</option>
                ))}
              </select>
            </div>
          ) : undefined
        }
      />

      {/* Stats Grid */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4 md:gap-5">
        {statCards.map((card, i) => (
          <StatCard
            key={i}
            label={card.title}
            value={card.value.toLocaleString()}
            icon={card.icon}
            tone={card.tone}
            trend={
              card.trend !== "stable"
                ? { label: card.trend, positive: card.isUp }
                : undefined
            }
            footer={
              card.title === t('dashboard.total_retailers') || card.title === t('dashboard.employees') ? (
                <>
                  <span className="flex items-center gap-1.5 text-sm font-semibold text-emerald-600 dark:text-emerald-400">
                    <CheckCircle2 className="h-4 w-4" />
                    {card.title === t('dashboard.total_retailers') ? (stats?.active_retailers?.toLocaleString() || 0) : (stats?.active_employees?.toLocaleString() || 0)}
                  </span>
                  <span className="flex items-center gap-1.5 text-sm font-semibold text-rose-600 dark:text-rose-400">
                    <XCircle className="h-4 w-4" />
                    {card.title === t('dashboard.total_retailers') ? (stats?.inactive_retailers?.toLocaleString() || 0) : (stats?.inactive_employees?.toLocaleString() || 0)}
                  </span>
                </>
              ) : card.title === t('dashboard.today_ga') && stats?.product_breakdown && Object.keys(stats.product_breakdown).length > 0 ? (
                <div className="grid w-full grid-cols-2 gap-x-4 gap-y-1">
                  {Object.entries(stats.product_breakdown).map(([code, count]) => (
                    <div key={code} className="flex items-center justify-between text-[11px] font-medium text-slate-600 dark:text-slate-300">
                      <span>{code}</span>
                      <span className="num font-bold text-slate-900 dark:text-slate-100">{count}</span>
                    </div>
                  ))}
                </div>
              ) : undefined
            }
          />
        ))}
      </div>

      {/* To-Do Widget */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
        <Surface className="lg:col-span-2">
          <SectionHeader
            icon={ListTodo}
            title={
              <span className="flex items-center gap-2">
                {t('todos.my_tasks')}
                {pendingTodos.length > 0 && (
                  <span className="rounded-full bg-primary-50 px-2 py-0.5 text-xs font-bold text-primary-600 dark:bg-primary-500/10 dark:text-primary-400">
                    {pendingTodos.length}
                  </span>
                )}
              </span>
            }
            action={
              <Link
                href="/todos"
                className="flex items-center gap-1 text-sm font-semibold text-primary-600 hover:underline dark:text-primary-400"
              >
                {t('dashboard.view_all')} <ChevronRight className="h-4 w-4" />
              </Link>
            }
          />
          <div className="divide-y divide-gray-50 dark:divide-slate-800">
            {todos.length === 0 && (
              <div className="p-8 text-center text-sm text-gray-400 dark:text-gray-500">
                {t('todos.no_tasks')}
              </div>
            )}
            {todos.slice(0, 5).map((todo) => (
              <div key={todo.id} className="flex items-center gap-3 px-6 py-4 hover:bg-gray-50/50 dark:hover:bg-slate-800/50 transition-colors group">
                <div className={cn(
                  "flex-shrink-0",
                  todo.status === "completed" ? "text-green-500" : "text-gray-300 dark:text-gray-600"
                )}>
                  {todo.status === "completed"
                    ? <CheckCircle2 className="w-5 h-5" />
                    : <Circle className="w-5 h-5" />
                  }
                </div>
                <div className="flex-1 min-w-0">
                  <p className={cn(
                    "text-sm font-medium truncate",
                    todo.status === "completed"
                      ? "text-gray-400 line-through"
                      : "text-gray-900 dark:text-gray-100"
                  )}>
                    {todo.title}
                  </p>
                  {todo.due_date && (
                    <p className="text-xs text-gray-400 dark:text-gray-500 flex items-center gap-1 mt-0.5">
                      <Clock className="w-3 h-3" />
                      {new Date(todo.due_date).toLocaleDateString()}
                    </p>
                  )}
                </div>
                <span className={cn(
                  "text-[10px] font-bold uppercase px-2 py-0.5 rounded-full",
                  priorityColor(todo.priority),
                  todo.priority === "high" && "bg-red-50 dark:bg-red-500/10",
                  todo.priority === "medium" && "bg-amber-50 dark:bg-amber-500/10",
                  todo.priority === "low" && "bg-gray-50 dark:bg-gray-500/10",
                )}>
                  {todo.priority}
                </span>
              </div>
            ))}
          </div>
        </Surface>

        {/* Quick Add / Summary */}
        <Surface className="flex flex-col">
          <SectionHeader icon={Clock} title={t('todos.summary')} />
          <div className="flex-1 space-y-4 p-6">
            <div className="flex justify-between items-center">
              <span className="text-sm text-gray-500 dark:text-gray-400">{t('todos.total')}</span>
              <span className="text-lg font-bold text-gray-900 dark:text-gray-100">{todos.length}</span>
            </div>
            <div className="flex justify-between items-center">
              <span className="text-sm text-gray-500 dark:text-gray-400">{t('todos.pending')}</span>
              <span className="text-lg font-bold text-amber-500">{pendingTodos.length}</span>
            </div>
            <div className="flex justify-between items-center">
              <span className="text-sm text-gray-500 dark:text-gray-400">{t('todos.completed')}</span>
              <span className="num text-lg font-bold text-emerald-500">{todos.length - pendingTodos.length}</span>
            </div>
          </div>
        </Surface>
      </div>

      {/* Daily Activations Chart */}
      {dailyData.length > 0 && (
        <Surface>
          <SectionHeader icon={TrendingUp} title={t('dashboard.activations_chart')} />
          <div className="h-64 p-6">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={dailyData} margin={{ top: 5, right: 5, left: -20, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={isDark ? "#334155" : "#e5e7eb"} />
                <XAxis
                  dataKey="date"
                  tick={{ fontSize: 11, fill: isDark ? "#94a3b8" : "#64748b" }}
                  tickFormatter={(val: any) => {
                    const d = new Date(String(val));
                    return d.toLocaleDateString("en", { month: "short", day: "numeric" });
                  }}
                  stroke={isDark ? "#475569" : "#cbd5e1"}
                />
                <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: isDark ? "#94a3b8" : "#64748b" }} stroke={isDark ? "#475569" : "#cbd5e1"} />
                <Tooltip
                  contentStyle={{
                    borderRadius: "12px",
                    border: isDark ? "1px solid #334155" : "1px solid #e5e7eb",
                    fontSize: "13px",
                    backgroundColor: isDark ? "#1e293b" : "#ffffff",
                    color: isDark ? "#e2e8f0" : "#1e293b",
                  }}
                  labelFormatter={(val: any) => new Date(String(val)).toLocaleDateString("en", { weekday: "short", month: "short", day: "numeric" })}
                />
                <Bar dataKey="count" radius={[6, 6, 0, 0]} fill="var(--clr-primary-600)" maxBarSize={40} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Surface>
      )}
    </div>
  );
}
