"use client";

import { useEffect } from "react";

import { ErrorFallback } from "@/components/error-fallback";

import "./globals.css";

export default function GlobalError({
  error,
  unstable_retry,
}: {
  error: Error & { digest?: string };
  unstable_retry: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  // Replaces the root layout when it fails, so it must render <html>/<body>.
  return (
    <html lang="en">
      <body>
        <div className="flex min-h-screen items-center justify-center p-6">
          <ErrorFallback error={error} resetErrorBoundary={unstable_retry} />
        </div>
      </body>
    </html>
  );
}
