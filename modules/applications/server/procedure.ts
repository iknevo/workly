import { TRPCError } from "@trpc/server";
import {
  type SQL,
  type SQLWrapper,
  and,
  asc,
  count,
  desc,
  eq,
  ilike,
  isNotNull,
  or,
} from "drizzle-orm";
import { z } from "zod";

import { RESUME_MODEL, ResumeGenerationError, generateTailoredResume } from "@/lib/ai";
import { decrypt } from "@/lib/encryption";
import { checkRateLimit } from "@/lib/rate-limit";
import { buildResumeLatex, hasResumeData } from "@/lib/resume";

import { env } from "@/config/env";
import { db } from "@/db";
import {
  applicationResumes,
  applicationStatus,
  applications,
  insertApplicationSchema,
  resumes,
  updateApplicationSchema,
  users,
} from "@/db/schema";
import { APPLICATIONS_PAGE_SIZE } from "@/modules/applications/constants";
import { createTRPCRouter, protectedProcedure } from "@/trpc/init";

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function buildFilters(
  userId: string,
  filters: {
    status?: (typeof applicationStatus.enumValues)[number];
    source?: string;
    search?: string;
  } = {}
): SQL<unknown> | undefined {
  const conditions: (SQLWrapper | undefined)[] = [eq(applications.userId, userId)];
  if (filters.status) conditions.push(eq(applications.status, filters.status));
  if (filters.source) conditions.push(eq(applications.source, filters.source));
  if (filters.search) {
    const term = `%${escapeLike(filters.search)}%`;
    conditions.push(
      or(
        ilike(applications.company, term),
        ilike(applications.position, term),
        ilike(applications.location, term),
        ilike(applications.source, term)
      )
    );
  }
  return and(...conditions);
}

export const applicationsRouter = createTRPCRouter({
  getMany: protectedProcedure.query(async ({ ctx }) => {
    const { user } = ctx;

    return db
      .select()
      .from(applications)
      .where(eq(applications.userId, user.id))
      .orderBy(desc(applications.appliedAt), desc(applications.createdAt));
  }),

  getPaginated: protectedProcedure
    .input(
      z.object({
        page: z.number().int().min(1).default(1),
        pageSize: z.number().int().min(1).max(100).default(APPLICATIONS_PAGE_SIZE),
        status: z.enum(applicationStatus.enumValues).optional(),
        source: z.string().min(1).optional(),
        search: z.string().trim().max(200).optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const { user } = ctx;
      const where = buildFilters(user.id, input);

      const [items, totals] = await Promise.all([
        db
          .select()
          .from(applications)
          .where(where)
          .orderBy(desc(applications.appliedAt), desc(applications.createdAt))
          .limit(input.pageSize)
          .offset((input.page - 1) * input.pageSize),
        db.select({ total: count() }).from(applications).where(where),
      ]);

      return { items, total: totals[0]?.total ?? 0 };
    }),

  getFiltered: protectedProcedure
    .input(
      z.object({
        status: z.enum(applicationStatus.enumValues).optional(),
        source: z.string().min(1).optional(),
        search: z.string().trim().max(200).optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const { user } = ctx;
      const where = buildFilters(user.id, input);

      return db
        .select()
        .from(applications)
        .where(where)
        .orderBy(desc(applications.appliedAt), desc(applications.createdAt));
    }),

  getStats: protectedProcedure.query(async ({ ctx }) => {
    const rows = await db
      .select({ status: applications.status, count: count() })
      .from(applications)
      .where(eq(applications.userId, ctx.user.id))
      .groupBy(applications.status);

    const byStatus = Object.fromEntries(applicationStatus.enumValues.map((s) => [s, 0])) as Record<
      (typeof applicationStatus.enumValues)[number],
      number
    >;
    for (const row of rows) byStatus[row.status] = row.count;
    return { byStatus, total: rows.reduce((sum, row) => sum + row.count, 0) };
  }),

  getSources: protectedProcedure.query(async ({ ctx }) => {
    const rows = await db
      .selectDistinct({ source: applications.source })
      .from(applications)
      .where(and(eq(applications.userId, ctx.user.id), isNotNull(applications.source)))
      .orderBy(asc(applications.source));

    return rows.map((row) => row.source).filter((source): source is string => source !== null);
  }),

  getOne: protectedProcedure.input(z.object({ id: z.uuid() })).query(async ({ ctx, input }) => {
    const { user } = ctx;

    const [application] = await db
      .select()
      .from(applications)
      .where(and(eq(applications.id, input.id), eq(applications.userId, user.id)))
      .limit(1);

    if (!application) throw new TRPCError({ code: "NOT_FOUND" });
    return application;
  }),

  getResumes: protectedProcedure
    .input(z.object({ applicationId: z.uuid() }))
    .query(async ({ ctx, input }) => {
      const { user } = ctx;

      const [application] = await db
        .select()
        .from(applications)
        .where(and(eq(applications.id, input.applicationId), eq(applications.userId, user.id)))
        .limit(1);

      if (!application) throw new TRPCError({ code: "NOT_FOUND" });

      return db
        .select()
        .from(applicationResumes)
        .where(eq(applicationResumes.applicationId, input.applicationId))
        .orderBy(desc(applicationResumes.createdAt));
    }),

  getResume: protectedProcedure
    .input(z.object({ resumeId: z.uuid(), applicationId: z.uuid() }))
    .query(async ({ ctx, input }) => {
      const { user } = ctx;

      const [application] = await db
        .select()
        .from(applications)
        .where(and(eq(applications.id, input.applicationId), eq(applications.userId, user.id)))
        .limit(1);

      if (!application) throw new TRPCError({ code: "NOT_FOUND" });

      const [resume] = await db
        .select()
        .from(applicationResumes)
        .where(
          and(
            eq(applicationResumes.id, input.resumeId),
            eq(applicationResumes.applicationId, input.applicationId)
          )
        )
        .limit(1);

      if (!resume) throw new TRPCError({ code: "NOT_FOUND" });
      return resume;
    }),

  create: protectedProcedure
    .input(insertApplicationSchema.omit({ userId: true }))
    .mutation(async ({ ctx, input }) => {
      const { user } = ctx;

      const [application] = await db
        .insert(applications)
        .values({
          userId: user.id,
          company: input.company,
          position: input.position,
          location: input.location || null,
          url: input.url || null,
          status: input.status ?? "draft",
          salary: input.salary || null,
          appliedAt: input.appliedAt || null,
          source: input.source || null,
          jobDescription: input.jobDescription || null,
          notes: input.notes || null,
          baseResumeId: input.baseResumeId || null,
          mailKeywords: (input.mailKeywords as string[] | undefined) ?? [],
          mailExclusions: (input.mailExclusions as string[] | undefined) ?? [],
        })
        .returning();

      return application;
    }),

  update: protectedProcedure
    .input(updateApplicationSchema.extend({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const { user } = ctx;

      // Only touch columns the caller actually sent, so a partial update
      // (e.g. a status change) can't wipe the other fields. Empty strings
      // clear optional fields.
      const optional = <T>(value: T | null | undefined) =>
        value === undefined ? undefined : value || null;

      const set: Partial<typeof applications.$inferInsert> = {
        company: input.company,
        position: input.position,
        location: optional(input.location),
        url: optional(input.url),
        status: input.status,
        salary: optional(input.salary),
        appliedAt: optional(input.appliedAt),
        source: optional(input.source),
        jobDescription: optional(input.jobDescription),
        notes: optional(input.notes),
        baseResumeId: optional(input.baseResumeId),
        mailKeywords:
          input.mailKeywords === undefined ? undefined : ((input.mailKeywords as string[]) ?? []),
        mailExclusions:
          input.mailExclusions === undefined
            ? undefined
            : ((input.mailExclusions as string[]) ?? []),
        updatedAt: new Date(),
      };

      const [updated] = await db
        .update(applications)
        .set(set)
        .where(and(eq(applications.id, input.id), eq(applications.userId, user.id)))
        .returning();

      if (!updated) throw new TRPCError({ code: "NOT_FOUND" });
      return updated;
    }),

  remove: protectedProcedure.input(z.object({ id: z.uuid() })).mutation(async ({ ctx, input }) => {
    const { user } = ctx;

    const [deleted] = await db
      .delete(applications)
      .where(and(eq(applications.id, input.id), eq(applications.userId, user.id)))
      .returning();

    if (!deleted) throw new TRPCError({ code: "NOT_FOUND" });
    return deleted;
  }),

  generateResume: protectedProcedure
    .input(
      z.object({
        applicationId: z.uuid(),
        baseResumeId: z.uuid().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { user } = ctx;

      const [application] = await db
        .select()
        .from(applications)
        .where(and(eq(applications.id, input.applicationId), eq(applications.userId, user.id)))
        .limit(1);

      if (!application) throw new TRPCError({ code: "NOT_FOUND" });

      let baseContent: string;
      let baseResumeId: string | null = null;

      if (input.baseResumeId) {
        const [baseResume] = await db
          .select()
          .from(resumes)
          .where(and(eq(resumes.id, input.baseResumeId), eq(resumes.userId, user.id)))
          .limit(1);

        if (!baseResume) throw new TRPCError({ code: "NOT_FOUND" });

        baseContent = baseResume.content;
        baseResumeId = baseResume.id;
      } else {
        if (!hasResumeData(user)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Your profile needs some content first. Add your experience, skills, or projects on the Profile page.",
          });
        }
        baseContent = buildResumeLatex(user);
      }

      if (!application.jobDescription) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Add a job description to the application before generating a resume.",
        });
      }

      const [userRow] = await db
        .select({ aiApiKey: users.aiApiKey })
        .from(users)
        .where(eq(users.id, user.id))
        .limit(1);

      const userApiKey = userRow?.aiApiKey ? decrypt(userRow.aiApiKey) : null;

      if (!userApiKey && !env.GROQ_API_KEY) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Add your Groq API key in Settings to use AI resume tailoring.",
        });
      }

      // Only count attempts that actually reach the AI provider.
      const limit = await checkRateLimit(`ai:${user.id}`);
      if (!limit.success) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "AI generation rate limit exceeded. Please try again later.",
        });
      }

      let content: string;
      try {
        content = await generateTailoredResume(
          {
            baseResume: baseContent,
            jobDescription: application.jobDescription,
            company: application.company,
            position: application.position,
          },
          userApiKey ?? undefined
        );
      } catch (err) {
        if (err instanceof ResumeGenerationError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
        }
        console.error("AI resume generation failed", err);
        throw new TRPCError({
          code: "BAD_GATEWAY",
          message:
            "The AI provider could not generate a resume. Check your Groq API key in Settings and try again.",
        });
      }

      const [applicationResume] = await db
        .insert(applicationResumes)
        .values({
          applicationId: application.id,
          baseResumeId,
          content,
          model: RESUME_MODEL,
          jobDescriptionSnapshot: application.jobDescription,
        })
        .returning();

      return applicationResume;
    }),

  updateResume: protectedProcedure
    .input(
      z.object({
        resumeId: z.uuid(),
        applicationId: z.uuid(),
        content: z.string().min(1),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { user } = ctx;

      const [application] = await db
        .select({ id: applications.id })
        .from(applications)
        .where(and(eq(applications.id, input.applicationId), eq(applications.userId, user.id)))
        .limit(1);

      if (!application) throw new TRPCError({ code: "NOT_FOUND" });

      const [updated] = await db
        .update(applicationResumes)
        .set({ content: input.content, updatedAt: new Date() })
        .where(
          and(
            eq(applicationResumes.id, input.resumeId),
            eq(applicationResumes.applicationId, input.applicationId)
          )
        )
        .returning();

      if (!updated) throw new TRPCError({ code: "NOT_FOUND" });
      return updated;
    }),

  deleteResume: protectedProcedure
    .input(z.object({ resumeId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const { user } = ctx;

      const [resume] = await db
        .select({ id: applicationResumes.id, applicationId: applicationResumes.applicationId })
        .from(applicationResumes)
        .where(eq(applicationResumes.id, input.resumeId))
        .limit(1);

      if (!resume) throw new TRPCError({ code: "NOT_FOUND" });

      const [application] = await db
        .select({ id: applications.id })
        .from(applications)
        .where(and(eq(applications.id, resume.applicationId), eq(applications.userId, user.id)))
        .limit(1);

      if (!application) throw new TRPCError({ code: "NOT_FOUND" });

      const [deleted] = await db
        .delete(applicationResumes)
        .where(eq(applicationResumes.id, input.resumeId))
        .returning();

      return deleted;
    }),
});

export type { applicationResumes };
