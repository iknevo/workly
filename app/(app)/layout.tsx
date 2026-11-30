import { auth } from "@clerk/nextjs/server";

import { AppShell } from "@/modules/home/ui/layouts/app-shell";

export default async function AppLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  // Protect every app route in one place; individual pages no longer need to
  // remember to call auth.protect() themselves.
  await auth.protect();

  return <AppShell>{children}</AppShell>;
}
