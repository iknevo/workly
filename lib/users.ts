import { currentUser } from "@clerk/nextjs/server";
import { eq } from "drizzle-orm";
import "server-only";

import { db } from "@/db";
import { users } from "@/db/schema";

/** Builds a display name from Clerk fields, never producing "null null". */
export function displayName(parts: {
  firstName?: string | null;
  lastName?: string | null;
  username?: string | null;
  email?: string | null;
}): string {
  const full = [parts.firstName, parts.lastName]
    .map((p) => p?.trim())
    .filter(Boolean)
    .join(" ");
  return full || parts.username?.trim() || parts.email?.split("@")[0] || "User";
}

/**
 * Returns the local user row for a Clerk user, creating it from Clerk data if
 * the `user.created` webhook hasn't arrived yet (e.g. local dev without a
 * tunnel, or a failed delivery).
 */
export async function findOrCreateUser(clerkId: string) {
  const [existing] = await db.select().from(users).where(eq(users.clerkId, clerkId)).limit(1);
  if (existing) return existing;

  const clerkUser = await currentUser();
  if (!clerkUser || clerkUser.id !== clerkId) return null;

  const email = clerkUser.primaryEmailAddress?.emailAddress ?? null;
  await db
    .insert(users)
    .values({
      clerkId,
      name: displayName({
        firstName: clerkUser.firstName,
        lastName: clerkUser.lastName,
        username: clerkUser.username,
        email,
      }),
      email,
      imageUrl: clerkUser.imageUrl,
    })
    .onConflictDoNothing({ target: users.clerkId });

  const [created] = await db.select().from(users).where(eq(users.clerkId, clerkId)).limit(1);
  return created ?? null;
}
