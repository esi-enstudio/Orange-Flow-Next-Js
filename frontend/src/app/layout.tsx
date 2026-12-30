import type { Metadata, Viewport } from "next";
import { cookies } from "next/headers";
import "./globals.css";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { ThemeProvider } from "@/components/ThemeProvider";
import { AuthProvider } from "@/context/AuthContext";
import { ColorProvider } from "@/context/ColorContext";
import { BrandProvider } from "@/context/BrandContext";
import { EntitlementsProvider } from "@/context/EntitlementsContext";
import { ModuleAccessGuard } from "@/components/layout/ModuleAccessGuard";
import { FullscreenProvider } from "@/context/FullscreenContext";
import { MaintenanceProvider } from "@/context/MaintenanceContext";
import { MaintenanceGate } from "@/components/layout/MaintenanceGate";
import { MaintenanceBanner } from "@/components/layout/MaintenanceBanner";
import { SubscriptionGate } from "@/components/layout/SubscriptionGate";
import { Toaster } from "react-hot-toast";
import { Suspense } from "react";
import PageProgressIndicator from "@/components/ui/PageProgressIndicator";
import { DynamicPageTitle } from "@/components/layout/DynamicPageTitle";
import { PWARegister } from "@/components/PWARegister";
import { NetworkStatusNotifier } from "@/components/layout/NetworkStatusNotifier";

const EXTENSION_ATTRIBUTES = ["bis_skin_checked"] as const;

const EXTENSION_CLEANUP_SCRIPT = `
(() => {
  const attributes = ${JSON.stringify(EXTENSION_ATTRIBUTES)};
  const strip = (root) => {
    if (!(root instanceof Element)) return;

    for (const attribute of attributes) {
      root.removeAttribute(attribute);
      for (const element of root.querySelectorAll("[" + attribute + "]")) {
        element.removeAttribute(attribute);
      }
    }
  };

  strip(document.documentElement);

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === "attributes") {
        mutation.target.removeAttribute(mutation.attributeName);
      } else {
        for (const node of mutation.addedNodes) strip(node);
      }
    }
  });

  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: [...attributes],
    childList: true,
    subtree: true,
  });

  setTimeout(() => observer.disconnect(), 10000);
})();
`;

const siteName = "OrangeFlow";
const siteTitle = "OrangeFlow Management System";
const siteDescription = "Professional management dashboard for distribution";
const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";
const previewImage = "/icons/icon-512.png";

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: {
    default: siteTitle,
    template: `%s | ${siteName}`,
  },
  description: siteDescription,
  applicationName: siteName,
  manifest: "/manifest.webmanifest",
  alternates: {
    canonical: "/",
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: siteName,
  },
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "any", type: "image/x-icon" },
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [{ url: "/icons/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
  openGraph: {
    type: "website",
    locale: "en_US",
    alternateLocale: ["bn_BD"],
    url: "/",
    siteName,
    title: siteTitle,
    description: siteDescription,
    images: [
      {
        url: previewImage,
        width: 512,
        height: 512,
        alt: `${siteName} logo`,
      },
    ],
  },
  twitter: {
    card: "summary",
    title: siteTitle,
    description: siteDescription,
    images: [previewImage],
  },
  other: {
    "og:logo": `${siteUrl.replace(/\/$/, "")}${previewImage}`,
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#4f46e5",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const cookieStore = await cookies();
  const lang = cookieStore.get("lang")?.value === "bn" ? "bn" : "en";

  return (
    <html lang={lang} suppressHydrationWarning>
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Hind+Siliguri:wght@400;500;600;700&family=Inter:wght@400;500;600;700&display=swap"
        />
      </head>
      <body suppressHydrationWarning className="antialiased text-gray-900 dark:text-gray-100">
        <PWARegister />
        {process.env.NODE_ENV === "development" ? (
          <script
            type={typeof window === "undefined" ? "text/javascript" : "text/plain"}
            suppressHydrationWarning
            dangerouslySetInnerHTML={{ __html: EXTENSION_CLEANUP_SCRIPT }}
          />
        ) : null}
        <Suspense fallback={null}>
          <PageProgressIndicator />
        </Suspense>
        <ThemeProvider>
          <AuthProvider>
            <ColorProvider>
              <BrandProvider>
              <MaintenanceProvider>
              <NetworkStatusNotifier />
              <MaintenanceGate>
              <EntitlementsProvider>
              <FullscreenProvider>
              <DynamicPageTitle />
              <SubscriptionGate>
                <DashboardLayout>
                  <ModuleAccessGuard>
                    {children}
                  </ModuleAccessGuard>
                </DashboardLayout>
              </SubscriptionGate>
              </FullscreenProvider>
              </EntitlementsProvider>
              </MaintenanceGate>
              <MaintenanceBanner />
              <Toaster position="top-center" reverseOrder={false} />
              </MaintenanceProvider>
              </BrandProvider>
            </ColorProvider>
          </AuthProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
