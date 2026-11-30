import { auth } from "@clerk/nextjs/server";
import type { Metadata } from "next";

import { applicationStatus } from "@/db/schema";
import { APPLICATIONS_PAGE_SIZE } from "@/modules/applications/constants";
import { ApplicationsList } from "@/modules/applications/ui/applications-list";
import { HydrateClient, prefetch, trpc } from "@/trpc/server";

export const metadata: Metadata = { title: "Applications" };

type Status = (typeof applicationStatus.enumValues)[number];

export default async function ApplicationsPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  await auth.protect();

  const { status: rawStatus } = await searchParams;
  const status = applicationStatus.enumValues.includes(rawStatus as Status)
    ? (rawStatus as Status)
    : undefined;

  prefetch(
    trpc.applications.getPaginated.queryOptions({
      page: 1,
      pageSize: APPLICATIONS_PAGE_SIZE,
      status,
    })
  );
  prefetch(trpc.applications.getSources.queryOptions());

  return (
    <HydrateClient>
      <ApplicationsList initialStatus={status} />
    </HydrateClient>
  );
}
