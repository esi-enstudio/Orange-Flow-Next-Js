import { LucideIcon } from "lucide-react";
import {
  FileSpreadsheet,
  Wallet,
  SmartphoneNfc,
  Smartphone,
  ClipboardList,
  Database,
  Activity,
  Crosshair,
  Target,
  UserCheck,
  Upload,
  Tag,
  ListTodo,
  ScrollText,
  LayoutDashboard,
  Users2,
  Banknote,
  Calculator,
  Zap,
  BarChart3,
  Shield,
  ShieldCheck,
  Search,
  FileText,
  Building2,
  PenTool,
  Clock,
  CalendarDays,
  Warehouse,
  BadgeDollarSign,
  CreditCard,
  Receipt,
  Crown,
  LayoutGrid,
  RadioTower,
  MapPin,
  ServerCog,
  Boxes,
  History,
  SlidersHorizontal,
  Plug,
} from "lucide-react";

export interface NavItem {
  title: string;
  translationKey?: string;
  /** Top-level module key for plan-based module access (see backend/config/modules.py).
   *  Auto-derived from `translationKey` (strip "nav.") or href if omitted. */
  moduleKey?: string;
  href?: string;
  icon: LucideIcon;
  color?: string;
  permission?: string;
  permissions?: string[];
  children?: {
    title: string;
    translationKey?: string;
    moduleKey?: string;
    href?: string;
    icon?: LucideIcon;
    color?: string;
    permission?: string;
    permissions?: string[];
    badge?: string;
    children?: {
      title: string;
      translationKey?: string;
      moduleKey?: string;
      href: string;
      icon?: LucideIcon;
      permission?: string;
      permissions?: string[];
      badge?: string;
    }[];
  }[];
}

export const navItems: NavItem[] = [
  {
    title: "Dashboard",
    translationKey: "nav.dashboard",
    moduleKey: "dashboard",
    href: "/",
    icon: LayoutDashboard,
    color: "text-blue-500",
  },
  {
    title: "To-Do List",
    translationKey: "nav.todos",
    moduleKey: "todos",
    href: "/todos",
    icon: ListTodo,
    color: "text-primary-500",
  },
  {
    title: "Houses",
    translationKey: "nav.houses",
    moduleKey: "houses",
    href: "/houses",
    icon: Warehouse,
    color: "text-indigo-500",
    permission: "houses.view",
  },
  {
    title: "Live Monitor",
    translationKey: "nav.live_monitor",
    moduleKey: "live_monitor",
    href: "/live-monitor",
    icon: Activity,
    color: "text-rose-500",
    permissions: ["otp.view", "system_logs.view"],
  },
  {
    title: "System Monitoring",
    translationKey: "nav.system_monitoring",
    moduleKey: "live_monitor",
    href: "/admin/monitoring",
    icon: ServerCog,
    color: "text-rose-500",
    permission: "monitoring.view",
  },
  {
    title: "Live Location",
    translationKey: "nav.live_location",
    moduleKey: "live_location",
    href: "/live-location",
    icon: MapPin,
    color: "text-emerald-500",
    permission: "location.view",
  },
  {
    title: "Data Import",
    translationKey: "nav.data_import",
    moduleKey: "data_import",
    icon: Upload,
    color: "text-emerald-500",
    children: [
      { title: "Activations", translationKey: "nav.import_activations", href: "/import/activations", permission: "activations.import" },
      { title: "iTopUp Details", translationKey: "nav.import_itopup", href: "/import/itopup-details", permission: "itopup.import" },
      { title: "Live Activations", translationKey: "nav.import_live_activations", href: "/import/live-activations", permission: "live_activations.import" },
      { title: "Scratch Card", translationKey: "nav.import_scratch_card", href: "/import/scratch-card", permission: "scratch_card.import" },
      { title: "SIM Issues", translationKey: "nav.import_sim_issue", href: "/import/sim-issues", permission: "sim_issues.import" },
      { title: "SC Serials", translationKey: "nav.import_sc_serials", href: "/import/sc-serials", permission: "scratch_card_serials.view" },
    ]
  },
  {
    title: "BTS",
    translationKey: "nav.bts",
    moduleKey: "bts",
    href: "/bts",
    icon: RadioTower,
    color: "text-cyan-500",
    permission: "bts.view",
  },
  {
    title: "Employee Hub",
    translationKey: "nav.employee_hub",
    moduleKey: "employee_hub",
    icon: Users2,
    color: "text-purple-500",
    children: [
      { title: "Employee Management", translationKey: "nav.employees", href: "/employees", permission: "employees.view" },
      { title: "Supervisors", translationKey: "nav.supervisors", href: "/employees/supervisors", permission: "employees.view" },
      { title: "Resignation Documents", translationKey: "nav.resignation_docs", href: "/employees/resignation-documents", permission: "employees.resignation_view" },
    ]
  },
  {
    title: "Documents",
    translationKey: "nav.documents",
    moduleKey: "documents",
    icon: FileText,
    color: "text-sky-500",
    children: [
      { title: "Document History", translationKey: "nav.document_history", href: "/documents", permission: "documents.view" },
      { title: "Create Document", translationKey: "nav.document_create", href: "/documents/create", permission: "documents.create" },
      { title: "Multi-page Document", translationKey: "nav.document_generate", href: "/documents/generate", permission: "documents.create" },
      { title: "Document Templates", translationKey: "nav.document_templates", href: "/documents/templates", permission: "documents.templates.view" },
      { title: "Document Types", translationKey: "nav.document_types", href: "/documents/types", permission: "documents.types.view" },
      { title: "Letterheads", translationKey: "nav.document_letterheads", href: "/documents/letterheads", permission: "documents.letterheads.manage", icon: Building2 },
      { title: "Signatories", translationKey: "nav.document_signatories", href: "/documents/signatories", permission: "documents.signatories.manage", icon: PenTool },
    ],
  },
  {
    title: "Retailers",
    translationKey: "nav.retailers",
    moduleKey: "retailers",
    icon: Tag,
    color: "text-orange-500",
    children: [
      { title: "Retailer List", translationKey: "nav.retailer_list", href: "/retailers", permission: "retailers.view" },
      { title: "Routes", translationKey: "nav.routes", href: "/retailers/routes", permissions: ["routes.view", "routes.create", "routes.edit", "routes.delete", "routes.assign", "routes.import", "routes.export"] },
      { title: "Marked Retailers", translationKey: "nav.marking_retailers", href: "/retailers/retailer-marking", permission: "retailer_markings.view" },
      { title: "Markings", translationKey: "nav.markings", href: "/retailers/markings", permission: "retailer_markings.view" },
      { title: "Assign Markings", translationKey: "nav.marking_assign", href: "/retailers/assign-marking", permission: "retailer_markings.assign" },
      { title: "Import Markings", translationKey: "nav.marking_import", href: "/retailers/import-marking", permission: "retailer_markings.import" },
      { title: "Marking History", translationKey: "nav.marking_history", href: "/retailers/marking-history", permission: "retailer_markings.view" },
    ],
  },
  {
    title: "Commission",
    translationKey: "nav.commission",
    moduleKey: "commission",
    href: "/commission",
    icon: Calculator,
    color: "text-green-500",
    permission: "commission.view",
  },
  {
    title: "Lifting",
    translationKey: "nav.lifting",
    moduleKey: "lifting",
    icon: Banknote,
    color: "text-green-500",
    children: [
      { title: "Lifting Records", translationKey: "nav.lifting_records", href: "/liftings", permission: "lifting.view" },
      { title: "Products", translationKey: "nav.products", href: "/liftings/products", permission: "products.view" },
    ]
  },
  {
    title: "DMS",
    translationKey: "nav.dms",
    moduleKey: "dms",
    icon: Zap,
    color: "text-yellow-500",
    children: [
      { title: "SIM Issue", translationKey: "nav.sim_issue", href: "/dms/sim-issue", permission: "dms.sim_issue" },
      { title: "SIM Status Check", translationKey: "nav.sim_status", href: "/dms/sim-status", permission: "dms.sim_status" },
      { title: "SIM Return", translationKey: "nav.sim_return", href: "/dms/sim-return", permission: "dms.sim_return" },
      { title: "Scratch Card Issue", translationKey: "nav.scratch_card", href: "/dms/scratch-card", permission: "scratch_card.view" },
      { title: "DMS Sync", translationKey: "nav.dms_sync", href: "/sync", permission: "automation.dms_sync" },
    ]
  },
  {
    title: "Reports",
    translationKey: "nav.reports_center",
    moduleKey: "reports",
    icon: BarChart3,
    color: "text-primary-500",
    children: [
      { title: "Report Builder", translationKey: "nav.report_builder", href: "/reports/builder", icon: SlidersHorizontal, moduleKey: "report_builder", permission: "report_builder.view" },
      { title: "Activations", translationKey: "nav.report_activations", href: "/reports/activations", permissions: ["reports.view", "activations.view"] },
      { title: "Recharge", translationKey: "nav.report_recharge", href: "/reports/recharge", permissions: ["reports.view", "recharge_dashboard.view"] },
      { title: "Transactions", translationKey: "nav.report_transactions", href: "/reports/transactions", permission: "transactions.view" },
      { title: "Active LSO", translationKey: "nav.report_active_lso", href: "/reports/active-lso", permission: "active_lso.view" },
      { title: "Active SSO", translationKey: "nav.report_active_sso", href: "/reports/active-sso", permission: "active_sso.view" },

      { title: "Live C2C", translationKey: "nav.report_live_c2c", href: "/reports/live-c2c", permissions: ["reports.view", "itopup.view"] },
      { title: "Live Activations", translationKey: "nav.report_live_activations", href: "/reports/live-activations", permissions: ["reports.view", "live_activations.view"] },
      { title: "GA Query", translationKey: "nav.report_ga_query", href: "/reports/ga-query", permission: "ga_query.view" },
      { title: "Scratch Card Issues", translationKey: "nav.report_scratch_card", href: "/reports/scratch-card", permissions: ["reports.view", "scratch_card.view"] },
      { title: "SIM Issues", translationKey: "nav.report_sim_issue", href: "/reports/sim-issues", permissions: ["reports.view", "sim_issues.view"] },
      {
        title: "Legacy",
        translationKey: "nav.report_legacy",
        icon: History,
        children: [
          {
            title: "GA Report Builder",
            translationKey: "nav.report_ga_builder",
            href: "/reports/ga-report-builder",
            permission: "ga_report_builder.view",
            badge: "nav.report_ga_builder_legacy_badge",
          },
        ],
      },
    ]
  },
  {
    title: "SIM Management",
    translationKey: "nav.sim_management",
    moduleKey: "sim_management",
    icon: Smartphone,
    color: "text-indigo-500",
    children: [
      { title: "SIM Inventory", translationKey: "nav.sim_inventory", href: "/sim-inventory", permission: "sim_inventory.view" },
      { title: "SIM Replacement", translationKey: "nav.sim_replacement", href: "/sim-replacement", permission: "sim_replacement.view" },
    ]
  },
  {
    title: "Inventory",
    translationKey: "nav.inventory",
    moduleKey: "inventory",
    icon: Boxes,
    color: "text-amber-500",
    children: [
      { title: "Stock Receiving", translationKey: "nav.inventory_receiving", href: "/inventory/receiving", permission: "inventory.view" },
      { title: "Mother Stock", translationKey: "nav.inventory_mother_stock", href: "/inventory/mother-stock", permission: "inventory.view" },
      { title: "Stock Issue", translationKey: "nav.inventory_issues", href: "/inventory/issues", permission: "inventory.view" },
      { title: "Stock Returns", translationKey: "nav.inventory_returns", href: "/inventory/returns", permission: "inventory.view" },
    ],
  },
  {
    title: "Finance",
    translationKey: "nav.finance",
    moduleKey: "finance",
    icon: Wallet,
    color: "text-violet-500",
    children: [
      {
        title: "Expenses",
        translationKey: "nav.finance_expenses",
        href: "/finance/expenses",
        permissions: ["finance.view", "finance.expense_create", "finance.expense_approve", "finance.expense_pay"],
      },
      {
        title: "Receipts",
        translationKey: "nav.finance_receipts",
        href: "/finance/receipts",
        permissions: ["finance.view", "finance.receipt_create"],
      },
      {
        title: "Cashbook",
        translationKey: "nav.finance_cashbook",
        href: "/finance/cashbook",
        permissions: ["finance.view", "finance.cash_entry", "finance.cash_reverse"],
      },
      {
        title: "Daily Closing",
        translationKey: "nav.finance_closing",
        href: "/finance/closing",
        permissions: ["finance.view", "finance.closing_submit", "finance.closing_approve", "finance.closing_reopen"],
      },
      {
        title: "iTopUp Balance",
        translationKey: "nav.finance_itopup",
        href: "/finance/itopup",
        permissions: ["itopup_balance.view", "itopup_balance.create", "itopup_balance.verify"],
      },
    ],
  },
  {
    title: "Field Sales",
    translationKey: "nav.field_sales",
    moduleKey: "field_sales",
    icon: ClipboardList,
    color: "text-emerald-500",
    children: [
      { title: "Daily Sales", translationKey: "nav.sales_daily", href: "/sales", permission: "field_sales.view" },
      { title: "My Stock", translationKey: "nav.sales_my_stock", href: "/sales/my-stock", permission: "field_sales.view" },
    ],
  },
  {
    title: "Performance",
    translationKey: "nav.performance",
    moduleKey: "performance",
    icon: Target,
    color: "text-rose-500",
    children: [
      { title: "Manager Dashboard", translationKey: "nav.manager_dashboard", href: "/dashboard/manager", permission: "reports.target_achievement" },
      { title: "Supervisor Dashboard", translationKey: "nav.supervisor_dashboard", href: "/dashboard/supervisor", permission: "reports.target_achievement" },
      { title: "RSO Dashboard", translationKey: "nav.rso_dashboard", href: "/dashboard/rso", permission: "reports.target_achievement" },
    ]
  },
  {
    title: "Targets",
    translationKey: "nav.targets",
    moduleKey: "targets",
    icon: Crosshair,
    color: "text-rose-500",
    children: [
      { title: "House Targets", translationKey: "nav.house_targets", href: "/targets/house", permission: "targets.view" },
      { title: "Supervisor Targets", translationKey: "nav.supervisor_targets", href: "/targets/supervisor", permission: "targets.view" },
      { title: "RSO Targets", translationKey: "nav.rso_targets", href: "/targets/rso", permission: "targets.view" },
      { title: "BP Targets", translationKey: "nav.bp_targets", href: "/targets/bp", permission: "bp_targets.view" },
    ]
  },
  {
    title: "Roles & Permissions",
    translationKey: "nav.roles_permissions",
    moduleKey: "roles_permissions",
    icon: Shield,
    color: "text-red-500",
    children: [
      { title: "Roles", translationKey: "nav.roles", href: "/roles", permission: "roles.view" },
      { title: "Permissions", translationKey: "nav.permissions", href: "/permissions", permission: "permissions.view" },
    ]
  },
  {
    title: "Zoom In",
    translationKey: "nav.zoom_in",
    moduleKey: "zoom_in",
    icon: Search,
    color: "text-rose-500",
    permission: "zoom_in.view",
    children: [
      { title: "Zoom In Events", translationKey: "nav.zoom_in_events", href: "/zoom-in", permission: "zoom_in.view" },
      { title: "Event Types", translationKey: "nav.zoom_in_event_types", href: "/zoom-in/event-types", permission: "zoom_in.view" },
      { title: "Activity", translationKey: "nav.zoom_in_activity", href: "/zoom-in/activity", permission: "zoom_in.view" },
      { title: "Allocation", translationKey: "nav.zoom_in_allocation", href: "/zoom-in/allocation", permission: "zoom_in.view" },
      { title: "Eligible BTS", translationKey: "nav.zoom_in_eligible_bts", href: "/zoom-in/eligible-bts", permission: "zoom_in.view" },
    ],
  },
  {
    title: "Administration",
    translationKey: "nav.administration",
    moduleKey: "administration",
    icon: ShieldCheck,
    color: "text-cyan-500",
    children: [
      { title: "User Management", translationKey: "nav.users", href: "/users", permission: "users.view" },
      { title: "CV Management", translationKey: "nav.cv", href: "/cv", permission: "cv.view" },
      { title: "System Settings", translationKey: "nav.settings", href: "/settings", permission: "app_settings.manage" },
      { title: "Server Deploy", translationKey: "nav.deploy", href: "/deploy", permission: "app_settings.manage" },
      { title: "Backup & Restore", translationKey: "nav.database_backups", href: "/database-backups", permissions: ["database_backup.view", "database_backup.create", "database_backup.download", "database_backup.restore", "database_backup.delete"] },
      { title: "Restore Points", translationKey: "nav.restore_points", href: "/restore-points", permissions: ["restore_point.view", "restore_point.create", "restore_point.restore", "restore_point.delete"] },
      { title: "Rule Configuration", translationKey: "nav.rule_config", href: "/rule-config", permission: "rule_config.view" },
    ]
  },
  {
    title: "Billing & Subscription",
    translationKey: "nav.billing_group",
    moduleKey: "billing_group",
    icon: CreditCard,
    color: "text-violet-500",
    children: [
      { title: "Pricing", translationKey: "nav.pricing", href: "/pricing", permission: "plans.view" },
      { title: "My Billing", translationKey: "nav.my_billing", href: "/billing", permissions: ["subscription.view", "billing.view", "payments.view"] },
      { title: "Subscriptions", translationKey: "nav.admin_subscriptions", href: "/admin/subscriptions", permissions: ["subscription.manage", "billing.manage"] },
      { title: "Payment Review", translationKey: "nav.admin_payments", href: "/admin/payments", permissions: ["payments.manage", "billing.approve_payment", "billing.reject_payment"] },
      { title: "Plans", translationKey: "nav.admin_plans", href: "/admin/plans", permission: "plans.manage" },
    ]
  },
  {
    title: "Connections",
    translationKey: "nav.connections",
    moduleKey: "connections",
    href: "/connections",
    icon: Plug,
    color: "text-indigo-500",
    permission: "connections.view",
  },
];
