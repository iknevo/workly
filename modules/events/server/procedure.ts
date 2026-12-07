import { TRPCError } from "@trpc/server";
import { and, asc, eq, gte, isNull, lte, or } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db";
import { applications, events, insertEventSchema, updateEventSchema } from "@/db/schema";
import { createTRPCRouter, protectedProcedure } from "@/trpc/init";

function assertValidRange(startTime: Date, endTime: Date | null | undefined) {
  if (endTime && endTime <= startTime) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "End time must be after the start time." });
  }
}

export const eventsRouter = createTRPCRouter({
  getManyForMonth: protectedProcedure
    .input(
      z.object({
        start: z.date(),
        end: z.date(),
      })
    )
    .query(async ({ ctx, input }) => {
      const { user } = ctx;

      return db
        .select()
        .from(events)
        .where(
          and(
            eq(events.userId, user.id),
            // Overlap, not just start-in-range, so multi-day events that
            // began before the range still show up.
            lte(events.startTime, input.end),
            or(
              gte(events.endTime, input.start),
              and(isNull(events.endTime), gte(events.startTime, input.start))
            )
          )
        )
        .orderBy(asc(events.startTime));
    }),

  getNext: protectedProcedure.query(async ({ ctx }) => {
    const [next] = await db
      .select({
        event: events,
        application: {
          id: applications.id,
          company: applications.company,
          position: applications.position,
        },
      })
      .from(events)
      .leftJoin(applications, eq(events.applicationId, applications.id))
      .where(and(eq(events.userId, ctx.user.id), gte(events.startTime, new Date())))
      .orderBy(asc(events.startTime))
      .limit(1);

    return next ? { ...next.event, application: next.application } : null;
  }),

  getManyForApplication: protectedProcedure
    .input(z.object({ applicationId: z.uuid() }))
    .query(async ({ ctx, input }) => {
      const { user } = ctx;

      const [application] = await db
        .select({ id: applications.id })
        .from(applications)
        .where(and(eq(applications.id, input.applicationId), eq(applications.userId, user.id)))
        .limit(1);

      if (!application) throw new TRPCError({ code: "NOT_FOUND" });

      return db
        .select()
        .from(events)
        .where(eq(events.applicationId, input.applicationId))
        .orderBy(asc(events.startTime));
    }),

  create: protectedProcedure
    .input(insertEventSchema.omit({ userId: true }))
    .mutation(async ({ ctx, input }) => {
      const { user } = ctx;
      assertValidRange(input.startTime, input.endTime);

      if (input.applicationId) {
        const [application] = await db
          .select({ id: applications.id })
          .from(applications)
          .where(and(eq(applications.id, input.applicationId), eq(applications.userId, user.id)))
          .limit(1);

        if (!application) throw new TRPCError({ code: "NOT_FOUND" });
      }

      const [event] = await db
        .insert(events)
        .values({
          userId: user.id,
          applicationId: input.applicationId ?? null,
          title: input.title,
          description: input.description ?? null,
          startTime: input.startTime,
          endTime: input.endTime ?? null,
          type: input.type ?? "other",
        })
        .returning();

      return event;
    }),

  update: protectedProcedure
    .input(updateEventSchema.omit({ userId: true }).extend({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const { user } = ctx;

      if (input.applicationId) {
        const [application] = await db
          .select({ id: applications.id })
          .from(applications)
          .where(and(eq(applications.id, input.applicationId), eq(applications.userId, user.id)))
          .limit(1);

        if (!application) throw new TRPCError({ code: "NOT_FOUND" });
      }

      if (input.startTime !== undefined || input.endTime !== undefined) {
        const [existing] = await db
          .select({ startTime: events.startTime, endTime: events.endTime })
          .from(events)
          .where(and(eq(events.id, input.id), eq(events.userId, user.id)))
          .limit(1);
        if (!existing) throw new TRPCError({ code: "NOT_FOUND" });
        assertValidRange(
          input.startTime ?? existing.startTime,
          input.endTime === undefined ? existing.endTime : input.endTime
        );
      }

      const [updated] = await db
        .update(events)
        .set({
          applicationId: input.applicationId,
          title: input.title,
          description: input.description,
          startTime: input.startTime,
          endTime: input.endTime,
          type: input.type,
          updatedAt: new Date(),
        })
        .where(and(eq(events.id, input.id), eq(events.userId, user.id)))
        .returning();

      if (!updated) throw new TRPCError({ code: "NOT_FOUND" });
      return updated;
    }),

  remove: protectedProcedure.input(z.object({ id: z.uuid() })).mutation(async ({ ctx, input }) => {
    const { user } = ctx;

    const [deleted] = await db
      .delete(events)
      .where(and(eq(events.id, input.id), eq(events.userId, user.id)))
      .returning();

    if (!deleted) throw new TRPCError({ code: "NOT_FOUND" });
    return deleted;
  }),
});
