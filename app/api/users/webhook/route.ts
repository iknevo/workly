import { verifyWebhook } from "@clerk/nextjs/webhooks";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";

import { displayName } from "@/lib/users";

import { db } from "@/db";
import { users } from "@/db/schema";

export async function POST(req: NextRequest) {
  let evt: Awaited<ReturnType<typeof verifyWebhook>>;
  try {
    evt = await verifyWebhook(req);
  } catch (err) {
    console.error("Error verifying webhook:", err);
    return new Response("Error verifying webhook", { status: 400 });
  }

  try {
    if (evt.type === "user.created") {
      const { data } = evt;
      const email =
        data.email_addresses.find((e) => e.id === data.primary_email_address_id)?.email_address ??
        null;
      // Clerk retries deliveries, and the user may already have been created
      // lazily on first request, so this must be idempotent.
      await db
        .insert(users)
        .values({
          clerkId: data.id,
          name: displayName({
            firstName: data.first_name,
            lastName: data.last_name,
            username: data.username,
            email,
          }),
          email,
          imageUrl: data.image_url,
        })
        .onConflictDoNothing({ target: users.clerkId });
    }

    if (evt.type === "user.deleted") {
      const { data } = evt;
      if (!data.id) {
        return new Response("Missing user id", { status: 400 });
      }
      await db.delete(users).where(eq(users.clerkId, data.id));
    }

    if (evt.type === "user.updated") {
      const { data } = evt;
      if (data.first_name || data.last_name) {
        await db
          .update(users)
          .set({
            name: displayName({ firstName: data.first_name, lastName: data.last_name }),
            imageUrl: data.image_url,
            updatedAt: new Date(),
          })
          .where(eq(users.clerkId, data.id));
      }
    }

    return new Response("Webhook received", { status: 200 });
  } catch (err) {
    // A 5xx tells Clerk to retry; the handlers above are safe to replay.
    console.error("Error handling webhook:", err);
    return new Response("Error handling webhook", { status: 500 });
  }
}
