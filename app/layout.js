import { getLocale } from "next-intl/server";
import SessionProvider from "@/components/providers/SessionProvider";
import ClientProviders from "./ClientProviders";

import "./globals.css";

export const metadata = {
  title: "Fit Women Heels",
  description: "Premium heels for women.",
};

export default async function RootLayout({ children }) {
  /**
   * The document's language and direction, from the request.
   *
   * These were hardcoded to Arabic and RTL for EVERY locale, so /en rendered
   * mirrored: the pager read "> 3 2 1 <" because the list was laid out
   * right-to-left, product names sat against the wrong edge, and a screen
   * reader was told English content was Arabic.
   *
   * getLocale() resolves here because every page request passes through
   * proxy.ts, which runs next-intl's middleware — the root layout is outside
   * the [locale] segment and so has no params of its own to read.
   */
  const locale = await getLocale();
  const dir = locale === "ar" ? "rtl" : "ltr";

  return (
    <SessionProvider>
      {/* data-scroll-behavior: the stylesheet sets `scroll-behavior: smooth`
          globally (public/css/styles.css). Next.js 15 quietly suppressed that
          during route changes so navigation still jumped straight to the top;
          Next.js 16 no longer does unless this attribute is present, which
          would leave every page change slowly gliding up the previous page. */}
      <html lang={locale} dir={dir} data-scroll-behavior="smooth" suppressHydrationWarning>
        <body className="preload-wrapper popup-loader">
          <ClientProviders>{children}</ClientProviders>
        </body>
      </html>
    </SessionProvider>
  );
}
