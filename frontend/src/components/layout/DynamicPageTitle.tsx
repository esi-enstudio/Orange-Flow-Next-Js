"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { useLanguage } from "@/i18n/useLanguage";
import { navItems } from "@/lib/constants";

const ROUTE_TITLE_MAP: Record<string, { en: string; bn: string }> = {
  "/": { en: "Dashboard", bn: "ড্যাশবোর্ড" },
  "/login": { en: "Sign In", bn: "সাইন ইন" },
  "/register": { en: "Register", bn: "রেজিস্টার" },
  "/setup": { en: "System Setup", bn: "সিস্টেম সেটআপ" },
  "/forgot-password": { en: "Forgot Password", bn: "পাসওয়ার্ড ভুলে গেছেন" },
  "/reset-password": { en: "Reset Password", bn: "পাসওয়ার্ড রিসেট" },
  "/maintenance": { en: "Under Maintenance", bn: "রক্ষণাবেক্ষণ চলছে" },
  "/profile": { en: "User Profile", bn: "ব্যবহারকারীর প্রোফাইল" },
  "/settings": { en: "Settings", bn: "সেটিংস" },
  "/deploy": { en: "Deploy & Updates", bn: "ডিপ্লয় ও আপডেট" },
  "/pricing": { en: "Pricing Plans", bn: "মূল্য পরিকল্পনা" },
  "/billing": { en: "Billing & Subscriptions", bn: "বিলিং ও সাবস্ক্রিপশন" },
  "/admin/plans": { en: "Plan Management", bn: "প্ল্যান ব্যবস্থাপনা" },
  "/admin/subscriptions": { en: "Subscription Management", bn: "সাবস্ক্রিপশন ব্যবস্থাপনা" },
  "/admin/payments": { en: "Payment Review", bn: "পেমেন্ট রিভিউ" },
  "/zoom-in/create": { en: "Create Zoom-In Event", bn: "নতুন জুম-ইন ইভেন্ট" },
  "/inventory/issues/new": { en: "New Stock Issue", bn: "নতুন স্টক ইস্যু" },
  "/zoom-in/allocation": { en: "Zoom-In Allocation", bn: "জুম-ইন বরাদ্দ" },
  "/zoom-in/eligible-bts": { en: "Eligible BTS", bn: "যোগ্য বিটিএস" },
  "/zoom-in/event-types": { en: "Zoom-In Event Types", bn: "জুম-ইন ইভেন্টের ধরন" },
  "/zoom-in/activity": { en: "Zoom-In Activity", bn: "জুম-ইন অ্যাক্টিভিটি" },
  "/cv/create": { en: "Create Digital CV", bn: "নতুন ডিজিটাল সিভি" },
  "/liftings/create": { en: "Create Lifting", bn: "নতুন লিফটিং" },
  "/liftings/products": { en: "Products", bn: "পণ্য তালিকা" },
  "/retailers/assign-marking": { en: "Assign Markings", bn: "মার্কিং বরাদ্দ" },
  "/retailers/import-marking": { en: "Import Markings", bn: "মার্কিং ইম্পোর্ট" },
  "/retailers/marking-history": { en: "Marking History", bn: "মার্কিং ইতিহাস" },
  "/import/house-targets": { en: "Import House Targets", bn: "হাউস টার্গেট ইম্পোর্ট" },
  "/import/rso-targets": { en: "Import RSO Targets", bn: "আরএসও টার্গেট ইম্পোর্ট" },
  "/import/supervisor-targets": { en: "Import Supervisor Targets", bn: "সুপারভাইজার টার্গেট ইম্পোর্ট" },
  "/database-backups": { en: "Database Backups", bn: "ডাটাবেস ব্যাকআপ" },
  "/restore-points": { en: "Restore Points", bn: "রিস্টোর পয়েন্ট" },
  "/live-location/travel-history": { en: "Travel History", bn: "ভ্রমণ ইতিহাস" },
  "/employees/resignation-documents": { en: "Resignation Documents", bn: "পদত্যাগপত্র ডকুমেন্ট" },
  "/documents/templates": { en: "Document Templates", bn: "ডকুমেন্ট টেমপ্লেট" },
  "/documents": { en: "Document History", bn: "ডকুমেন্ট ইতিহাস" },
  "/documents/create": { en: "Create Document", bn: "ডকুমেন্ট তৈরি" },
  "/documents/generate": { en: "Create Multi-page Document", bn: "মাল্টি-পেজ ডকুমেন্ট তৈরি" },
  "/documents/templates/new": { en: "New Multi-page Template", bn: "নতুন মাল্টি-পেজ টেমপ্লেট" },
  "/houses/letterhead": { en: "House Letterhead", bn: "হাউস লেটারহেড" },
};

const PATTERN_TITLES: { match: (p: string) => boolean; en: string; bn: string }[] = [
  { match: (p) => /^\/documents\/templates\/\d+\/pages/.test(p), en: "Multi-page Template Editor", bn: "মাল্টি-পেজ টেমপ্লেট এডিটর" },
  { match: (p) => /^\/documents\/templates\/\d+/.test(p), en: "Document Template", bn: "ডকুমেন্ট টেমপ্লেট" },
  { match: (p) => /^\/documents\/\d+$/.test(p), en: "Generated Document", bn: "তৈরি করা ডকুমেন্ট" },
  { match: (p) => /^\/zoom-in\/\d+/.test(p), en: "Zoom-In Event Details", bn: "জুম-ইন ইভেন্ট বিবরণ" },
  { match: (p) => /^\/cv\/.+\/edit$/.test(p), en: "Edit Digital CV", bn: "সিভি সম্পাদনা" },
  { match: (p) => /^\/cv\/.+/.test(p), en: "Digital CV", bn: "ডিজিটাল সিভি" },
  { match: (p) => /^\/dashboard\//.test(p), en: "Dashboard", bn: "ড্যাশবোর্ড" },
];

function findNavTitle(pathname: string, t: (path: string) => string): string | null {
  for (const item of navItems) {
    if (item.href === pathname && item.translationKey) {
      return t(item.translationKey);
    }
    if (item.children) {
      for (const child of item.children) {
        if (child.href === pathname && child.translationKey) {
          return t(child.translationKey);
        }
        if (child.children) {
          for (const sub of child.children) {
            if (sub.href === pathname && sub.translationKey) {
              return t(sub.translationKey);
            }
          }
        }
      }
    }
  }
  return null;
}

export function DynamicPageTitle() {
  const pathname = usePathname();
  const language = useLanguage((s) => s.language);
  const t = useLanguage((s) => s.t);
  const observerRef = useRef<MutationObserver | null>(null);

  useEffect(() => {
    const siteBrand = "OrangeFlow";
    const resolvedLang = language === "bn" ? "bn" : "en";

    let pageTitle: string | null = null;
    pageTitle = findNavTitle(pathname, t);
    if (!pageTitle && ROUTE_TITLE_MAP[pathname]) {
      pageTitle = resolvedLang === "bn" ? ROUTE_TITLE_MAP[pathname].bn : ROUTE_TITLE_MAP[pathname].en;
    }
    if (!pageTitle) {
      for (const pattern of PATTERN_TITLES) {
        if (pattern.match(pathname)) {
          pageTitle = resolvedLang === "bn" ? pattern.bn : pattern.en;
          break;
        }
      }
    }

    const resolvedTitle = pageTitle ? `${pageTitle} | ${siteBrand}` : `${siteBrand} Management System`;

    const apply = () => {
      if (document.documentElement.lang !== resolvedLang) {
        document.documentElement.lang = resolvedLang;
      }
      if (document.title !== resolvedTitle) {
        document.title = resolvedTitle;
      }
    };

    apply();

    // Next.js metadata re-applies the layout <title> on re-renders (and may
    // even replace the <title> element itself), which can clobber our dynamic
    // title after async state settles (e.g. auth load). Watch the whole <head>
    // so node replacements are caught too, and re-apply our resolved title
    // whenever the visible title drifts.
    if (observerRef.current) observerRef.current.disconnect();
    const observer = new MutationObserver(() => {
      if (document.title !== resolvedTitle) {
        document.title = resolvedTitle;
      }
    });
    observer.observe(document.head, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    observerRef.current = observer;

    return () => {
      if (observerRef.current) observerRef.current.disconnect();
      observerRef.current = null;
    };
  }, [pathname, language, t]);

  return null;
}