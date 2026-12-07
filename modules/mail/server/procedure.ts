import { TRPCError } from "@trpc/server";
import { and, eq, inArray } from "drizzle-orm";
import type { SearchObject } from "imapflow";
import { z } from "zod";

import {
  type ScoreContext,
  buildImapSearchQueries,
  companyPhrase,
  evaluateEmail,
  isJunkLabels,
  parseEmailAddress,
} from "@/lib/email-matching";
import { decrypt, encrypt, isEncryptionConfigured } from "@/lib/encryption";
import {
  ImapSession,
  type MailProvider,
  SYNC_SOURCE_MAX_LENGTH,
  formatEnvelopeAddress,
  parseBodyText,
  resolveImapConfig,
  verifyConnection,
} from "@/lib/imap";

import { db } from "@/db";
import { applications, emailApplications, emails, mailAccounts } from "@/db/schema";
import { createTRPCRouter, protectedProcedure } from "@/trpc/init";

const PER_QUERY_EVAL_BUDGET = 100;
const TOTAL_LIST_CAP = 2000;
const LINK_CHUNK_SIZE = 500;

function friendlyImapError(err: unknown, provider: MailProvider): string {
  const error = err as
    | (Error & {
        authenticationFailed?: boolean;
        serverResponseCode?: string;
        responseText?: string;
        responseStatus?: string;
      })
    | undefined;
  const message = error?.message ?? String(err);
  const responseText = error?.responseText ?? "";
  const lower = `${message} ${responseText}`.toLowerCase();

  if (
    error?.authenticationFailed ||
    error?.serverResponseCode === "AUTHENTICATIONFAILED" ||
    lower.includes("invalid credentials") ||
    lower.includes("authentication failed")
  ) {
    return `Sign-in failed for ${provider}. Check the email and app password, and make sure 2-Step Verification is enabled for the account.`;
  }
  if (
    lower.includes("imap") &&
    (lower.includes("disabled") || lower.includes("not enabled") || lower.includes("permission"))
  ) {
    return "IMAP access is disabled for this account. Enable it: Gmail Settings → Forwarding and POP/IMAP → Enable IMAP.";
  }
  return `Could not connect to ${provider}: ${message}`;
}

function contextFor(application: {
  company: string;
  mailKeywords: string[] | null;
  mailExclusions: string[] | null;
}): ScoreContext {
  return {
    companyPhrase: companyPhrase(application.company),
    keywords: (application.mailKeywords ?? []).map((k) => k.trim()).filter(Boolean),
    exclusions: (application.mailExclusions ?? []).map((e) => e.trim()).filter(Boolean),
  };
}

type LinkCandidate = {
  emailId: string;
  fromEmail: string | null;
  subject: string | null;
  snippet: string | null;
  bodyText: string | null;
};

/**
 * Evaluates candidates against the application and inserts links for matches.
 * Returns the ids of emails that were newly linked.
 */
async function linkMatches(
  applicationId: string,
  context: ScoreContext,
  candidates: LinkCandidate[]
): Promise<string[]> {
  const values = [];
  for (const candidate of candidates) {
    const { include, score, reasons } = evaluateEmail({
      from: candidate.fromEmail ?? "",
      subject: candidate.subject ?? "",
      snippet: candidate.snippet ?? "",
      bodyText: candidate.bodyText,
      context,
    });
    if (!include) continue;
    values.push({
      emailId: candidate.emailId,
      applicationId,
      relevanceScore: score,
      matchReasons: reasons,
    });
  }

  const inserted: string[] = [];
  for (let i = 0; i < values.length; i += LINK_CHUNK_SIZE) {
    const created = await db
      .insert(emailApplications)
      .values(values.slice(i, i + LINK_CHUNK_SIZE))
      .onConflictDoNothing()
      .returning({ emailId: emailApplications.emailId });
    inserted.push(...created.map((row) => row.emailId));
  }
  return inserted;
}

/**
 * Removes links that no longer match. Hidden links are kept so the user can
 * still see and unhide them.
 */
async function removeStaleLinks(applicationId: string, context: ScoreContext): Promise<number> {
  const links = await db
    .select({
      id: emailApplications.id,
      fromEmail: emails.fromEmail,
      subject: emails.subject,
      snippet: emails.snippet,
      bodyText: emails.bodyText,
    })
    .from(emailApplications)
    .innerJoin(emails, eq(emailApplications.emailId, emails.id))
    .where(
      and(eq(emailApplications.applicationId, applicationId), eq(emailApplications.isHidden, false))
    );

  const stale = links
    .filter(
      (link) =>
        !evaluateEmail({
          from: link.fromEmail ?? "",
          subject: link.subject ?? "",
          snippet: link.snippet ?? "",
          bodyText: link.bodyText ?? "",
          context,
        }).include
    )
    .map((link) => link.id);

  let removed = 0;
  for (let i = 0; i < stale.length; i += LINK_CHUNK_SIZE) {
    const deleted = await db
      .delete(emailApplications)
      .where(inArray(emailApplications.id, stale.slice(i, i + LINK_CHUNK_SIZE)))
      .returning({ id: emailApplications.id });
    removed += deleted.length;
  }
  return removed;
}

async function performSync(userId: string, applicationId: string) {
  const [application] = await db
    .select()
    .from(applications)
    .where(and(eq(applications.id, applicationId), eq(applications.userId, userId)))
    .limit(1);
  if (!application) throw new TRPCError({ code: "NOT_FOUND" });

  const accounts = await db.select().from(mailAccounts).where(eq(mailAccounts.userId, userId));
  if (accounts.length === 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Connect an email account first." });
  }

  const context = contextFor(application);
  const failures: string[] = [];
  let insertedCount = 0;

  for (const account of accounts) {
    const provider = account.provider as MailProvider;
    let session: ImapSession | null = null;
    try {
      const config = resolveImapConfig({
        provider,
        email: account.email,
        appPassword: decrypt(account.appPassword),
        host: account.host,
        port: account.port,
        folder: account.folder,
      });

      session = new ImapSession(config);
      await session.connect();
      const folder = await session.resolveFolder();
      await session.open(folder);

      const queries = buildImapSearchQueries({
        company: application.company,
        keywords: context.keywords,
        exclusions: context.exclusions,
        gmail: provider === "gmail",
      });

      const processed = new Set<number>();
      let totalListed = 0;

      for (const query of queries) {
        // UIDs grow over time, so sort descending to keep the newest mail
        // when the caps below kick in.
        const found = (await session.search(query as SearchObject)).sort((a, b) => b - a);
        const uids = found
          .filter((uid) => !processed.has(uid))
          .slice(0, Math.max(0, TOTAL_LIST_CAP - totalListed));
        totalListed += uids.length;
        for (const uid of uids) processed.add(uid);
        if (uids.length === 0) continue;

        // Emails already stored (e.g. fetched while syncing another
        // application) still need to be evaluated for this one.
        const existingRows = await db
          .select({
            emailId: emails.id,
            messageUid: emails.messageUid,
            fromEmail: emails.fromEmail,
            subject: emails.subject,
            snippet: emails.snippet,
            bodyText: emails.bodyText,
          })
          .from(emails)
          .where(and(eq(emails.mailAccountId, account.id), inArray(emails.messageUid, uids)));
        insertedCount += (await linkMatches(application.id, context, existingRows)).length;

        const storedUids = new Set(existingRows.map((r) => r.messageUid));
        const unfetchedUids = uids
          .filter((uid) => !storedUids.has(uid))
          .slice(0, PER_QUERY_EVAL_BUDGET);
        if (unfetchedUids.length === 0) continue;

        const rows: (typeof emails.$inferInsert)[] = [];
        for (const uid of unfetchedUids) {
          const fetched = await session.fetch(uid);
          if (!fetched || isJunkLabels(fetched.labels)) continue;

          const bodyText = await parseBodyText(fetched.source);
          const bodyComplete = fetched.source.length < SYNC_SOURCE_MAX_LENGTH;
          const from = formatEnvelopeAddress(fetched.envelope.from);
          rows.push({
            userId,
            mailAccountId: account.id,
            messageUid: uid,
            threadId: null,
            subject: fetched.envelope.subject || null,
            fromEmail: from || null,
            toEmail: formatEnvelopeAddress(fetched.envelope.to) || null,
            senderEmail: parseEmailAddress(from) || null,
            snippet: bodyText.replace(/\s+/g, " ").slice(0, 400),
            // Keep a truncated body for matching; bodyComplete=false makes
            // getEmail download the full message when it's opened.
            bodyText,
            bodyComplete,
            internalDate: fetched.internalDate ?? fetched.envelope.date ?? null,
            isRead: fetched.flags.has("\\Seen"),
          });
        }
        if (rows.length === 0) continue;

        await db.insert(emails).values(rows).onConflictDoNothing();
        const storedRows = await db
          .select({
            emailId: emails.id,
            messageUid: emails.messageUid,
            fromEmail: emails.fromEmail,
            subject: emails.subject,
            snippet: emails.snippet,
            bodyText: emails.bodyText,
          })
          .from(emails)
          .where(
            and(
              eq(emails.mailAccountId, account.id),
              inArray(
                emails.messageUid,
                rows.map((r) => r.messageUid)
              )
            )
          );
        insertedCount += (await linkMatches(application.id, context, storedRows)).length;
      }
    } catch (err) {
      console.error("IMAP sync error", err);
      failures.push(`${account.email}: ${friendlyImapError(err, provider)}`);
    } finally {
      if (session) {
        session.release();
        await session.close();
      }
    }
  }

  if (failures.length === accounts.length) {
    throw new TRPCError({ code: "BAD_REQUEST", message: failures.join("\n") });
  }

  const removedCount = await removeStaleLinks(application.id, context);
  return { insertedCount, removedCount, failures };
}

function loadStoredEmails(userId: string) {
  return db
    .select({
      emailId: emails.id,
      fromEmail: emails.fromEmail,
      subject: emails.subject,
      snippet: emails.snippet,
      bodyText: emails.bodyText,
    })
    .from(emails)
    .where(eq(emails.userId, userId));
}

async function reevaluateStoredEmails(
  userId: string,
  applicationId: string,
  context: ScoreContext
) {
  const linked = await linkMatches(applicationId, context, await loadStoredEmails(userId));
  const removedCount = await removeStaleLinks(applicationId, context);
  return { insertedCount: linked.length, removedCount };
}

export const mailRouter = createTRPCRouter({
  isConfigured: protectedProcedure.query(async () => {
    return { configured: isEncryptionConfigured() };
  }),

  connect: protectedProcedure
    .input(
      z.object({
        email: z.email(),
        appPassword: z.string().min(1, "App password is required"),
        provider: z.enum(["gmail", "yahoo", "icloud", "imap"]),
        host: z.string().trim().optional(),
        port: z.number().int().min(1).max(65535).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (!isEncryptionConfigured()) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Email integration isn't available on this server yet.",
        });
      }

      const config = resolveImapConfig(input);
      if (input.provider === "imap" && !config.host) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Custom IMAP requires a server host.",
        });
      }

      let verified;
      try {
        verified = await verifyConnection(config);
      } catch (err) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: friendlyImapError(err, config.provider),
        });
      }

      const folder =
        config.provider === "gmail" ? (verified.allMailPath ?? "[Gmail]/All Mail") : config.folder;

      const [account] = await db
        .insert(mailAccounts)
        .values({
          userId: ctx.user.id,
          email: config.email,
          provider: config.provider,
          host: config.host,
          port: config.port,
          appPassword: encrypt(config.appPassword),
          folder,
        })
        .onConflictDoUpdate({
          target: [mailAccounts.userId, mailAccounts.email],
          set: {
            provider: config.provider,
            host: config.host,
            port: config.port,
            appPassword: encrypt(config.appPassword),
            folder,
            updatedAt: new Date(),
          },
        })
        .returning({
          id: mailAccounts.id,
          email: mailAccounts.email,
          provider: mailAccounts.provider,
        });

      return account;
    }),

  getAccounts: protectedProcedure.query(async ({ ctx }) => {
    return db
      .select({
        id: mailAccounts.id,
        email: mailAccounts.email,
        provider: mailAccounts.provider,
        createdAt: mailAccounts.createdAt,
      })
      .from(mailAccounts)
      .where(eq(mailAccounts.userId, ctx.user.id));
  }),

  disconnect: protectedProcedure
    .input(z.object({ accountId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const [deleted] = await db
        .delete(mailAccounts)
        .where(and(eq(mailAccounts.id, input.accountId), eq(mailAccounts.userId, ctx.user.id)))
        .returning({ id: mailAccounts.id });
      if (!deleted) throw new TRPCError({ code: "NOT_FOUND" });
      return deleted;
    }),

  getForApplication: protectedProcedure
    .input(z.object({ applicationId: z.uuid() }))
    .query(async ({ ctx, input }) => {
      const [application] = await db
        .select({
          id: applications.id,
          company: applications.company,
          mailKeywords: applications.mailKeywords,
        })
        .from(applications)
        .where(and(eq(applications.id, input.applicationId), eq(applications.userId, ctx.user.id)))
        .limit(1);
      if (!application) throw new TRPCError({ code: "NOT_FOUND" });

      const emailRows = await db
        .select({
          id: emails.id,
          mailAccountId: emails.mailAccountId,
          messageUid: emails.messageUid,
          threadId: emails.threadId,
          subject: emails.subject,
          fromEmail: emails.fromEmail,
          toEmail: emails.toEmail,
          senderEmail: emails.senderEmail,
          snippet: emails.snippet,
          bodyText: emails.bodyText,
          bodyComplete: emails.bodyComplete,
          internalDate: emails.internalDate,
          isRead: emails.isRead,
          relevanceScore: emailApplications.relevanceScore,
          matchReasons: emailApplications.matchReasons,
          isHidden: emailApplications.isHidden,
        })
        .from(emailApplications)
        .innerJoin(emails, eq(emailApplications.emailId, emails.id))
        .where(eq(emailApplications.applicationId, input.applicationId))
        .orderBy(emails.internalDate);

      return {
        company: application.company,
        keywords: application.mailKeywords ?? [],
        emails: emailRows,
      };
    }),

  getEmail: protectedProcedure
    .input(z.object({ emailId: z.uuid() }))
    .query(async ({ ctx, input }) => {
      const [email] = await db
        .select({
          id: emails.id,
          userId: emails.userId,
          messageUid: emails.messageUid,
          bodyText: emails.bodyText,
          bodyComplete: emails.bodyComplete,
          account: {
            id: mailAccounts.id,
            provider: mailAccounts.provider,
            email: mailAccounts.email,
            appPassword: mailAccounts.appPassword,
            host: mailAccounts.host,
            port: mailAccounts.port,
            folder: mailAccounts.folder,
          },
        })
        .from(emails)
        .innerJoin(mailAccounts, eq(emails.mailAccountId, mailAccounts.id))
        .where(eq(emails.id, input.emailId))
        .limit(1);
      if (!email) throw new TRPCError({ code: "NOT_FOUND" });

      if (email.userId !== ctx.user.id) throw new TRPCError({ code: "NOT_FOUND" });

      if (email.bodyComplete && email.bodyText) return { bodyText: email.bodyText };

      let session: ImapSession | null = null;
      try {
        session = new ImapSession(
          resolveImapConfig({
            provider: email.account.provider as MailProvider,
            email: email.account.email,
            appPassword: decrypt(email.account.appPassword),
            host: email.account.host,
            port: email.account.port,
            folder: email.account.folder,
          })
        );
        await session.connect();
        const folder = await session.resolveFolder();
        await session.open(folder);
        const fetched = await session.fetch(email.messageUid, { sourceMaxLength: 1_000_000 });
        const bodyText = fetched ? await parseBodyText(fetched.source) : "";
        if (bodyText) {
          await db
            .update(emails)
            .set({ bodyText, bodyComplete: true, updatedAt: new Date() })
            .where(eq(emails.id, email.id));
        }
        return { bodyText: bodyText || email.bodyText || null };
      } catch (err) {
        console.error("IMAP email fetch error", err);
        return { bodyText: email.bodyText || null };
      } finally {
        if (session) {
          session.release();
          await session.close();
        }
      }
    }),

  markRead: protectedProcedure
    .input(z.object({ emailId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const [updated] = await db
        .update(emails)
        .set({ isRead: true, updatedAt: new Date() })
        .where(and(eq(emails.id, input.emailId), eq(emails.userId, ctx.user.id)))
        .returning({ id: emails.id });
      if (!updated) throw new TRPCError({ code: "NOT_FOUND" });
      return updated;
    }),

  updateKeywords: protectedProcedure
    .input(z.object({ applicationId: z.uuid(), keywords: z.array(z.string()) }))
    .mutation(async ({ ctx, input }) => {
      const seen = new Set<string>();
      const keywords: string[] = [];
      for (const raw of input.keywords) {
        const keyword = raw.trim();
        if (!keyword) continue;
        const key = keyword.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        keywords.push(keyword);
      }

      const [updated] = await db
        .update(applications)
        .set({ mailKeywords: keywords, updatedAt: new Date() })
        .where(and(eq(applications.id, input.applicationId), eq(applications.userId, ctx.user.id)))
        .returning({
          id: applications.id,
          company: applications.company,
          mailKeywords: applications.mailKeywords,
          mailExclusions: applications.mailExclusions,
        });

      if (!updated) throw new TRPCError({ code: "NOT_FOUND" });

      const result = await reevaluateStoredEmails(
        ctx.user.id,
        input.applicationId,
        contextFor(updated)
      );
      return { id: updated.id, company: updated.company, ...result, needsSync: true };
    }),

  sync: protectedProcedure
    .input(z.object({ applicationId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      return performSync(ctx.user.id, input.applicationId);
    }),

  rematch: protectedProcedure
    .input(z.object({ applicationId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const [application] = await db
        .select({
          id: applications.id,
          company: applications.company,
          mailKeywords: applications.mailKeywords,
          mailExclusions: applications.mailExclusions,
        })
        .from(applications)
        .where(and(eq(applications.id, input.applicationId), eq(applications.userId, ctx.user.id)))
        .limit(1);
      if (!application) throw new TRPCError({ code: "NOT_FOUND" });

      // Sync first: if every account fails it throws and the existing links
      // stay untouched.
      const syncResult = await performSync(ctx.user.id, input.applicationId);

      // Rebuild visible links from scratch so scores and reasons are fresh.
      // Hidden links are kept so hiding survives a rematch.
      const cleared = await db
        .delete(emailApplications)
        .where(
          and(
            eq(emailApplications.applicationId, input.applicationId),
            eq(emailApplications.isHidden, false)
          )
        )
        .returning({ emailId: emailApplications.emailId });
      const relinked = await linkMatches(
        application.id,
        contextFor(application),
        await loadStoredEmails(ctx.user.id)
      );

      const before = new Set(cleared.map((row) => row.emailId));
      const after = new Set(relinked);
      return {
        insertedCount:
          syncResult.insertedCount + relinked.filter((emailId) => !before.has(emailId)).length,
        removedCount:
          syncResult.removedCount + cleared.filter((row) => !after.has(row.emailId)).length,
        failures: syncResult.failures,
      };
    }),

  hideEmail: protectedProcedure
    .input(z.object({ emailId: z.uuid(), applicationId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const [application] = await db
        .select({ id: applications.id, mailExclusions: applications.mailExclusions })
        .from(applications)
        .where(and(eq(applications.id, input.applicationId), eq(applications.userId, ctx.user.id)))
        .limit(1);
      if (!application) throw new TRPCError({ code: "NOT_FOUND" });

      const [link] = await db
        .select({
          id: emailApplications.id,
          emailId: emailApplications.emailId,
          senderEmail: emails.senderEmail,
        })
        .from(emailApplications)
        .innerJoin(emails, eq(emailApplications.emailId, emails.id))
        .where(
          and(
            eq(emailApplications.emailId, input.emailId),
            eq(emailApplications.applicationId, input.applicationId)
          )
        )
        .limit(1);
      if (!link) throw new TRPCError({ code: "NOT_FOUND" });

      await db
        .update(emailApplications)
        .set({ isHidden: true, updatedAt: new Date() })
        .where(eq(emailApplications.id, link.id));

      const senderEmail = link.senderEmail?.trim().toLowerCase();
      if (senderEmail) {
        const exclusions = application.mailExclusions ?? [];
        if (!exclusions.includes(senderEmail)) {
          await db
            .update(applications)
            .set({ mailExclusions: [...exclusions, senderEmail], updatedAt: new Date() })
            .where(eq(applications.id, application.id));
        }
      }

      return { ok: true };
    }),

  unhideEmail: protectedProcedure
    .input(z.object({ emailId: z.uuid(), applicationId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const [application] = await db
        .select({ id: applications.id, mailExclusions: applications.mailExclusions })
        .from(applications)
        .where(and(eq(applications.id, input.applicationId), eq(applications.userId, ctx.user.id)))
        .limit(1);
      if (!application) throw new TRPCError({ code: "NOT_FOUND" });

      const [link] = await db
        .select({
          id: emailApplications.id,
          emailId: emailApplications.emailId,
          senderEmail: emails.senderEmail,
        })
        .from(emailApplications)
        .innerJoin(emails, eq(emailApplications.emailId, emails.id))
        .where(
          and(
            eq(emailApplications.emailId, input.emailId),
            eq(emailApplications.applicationId, input.applicationId)
          )
        )
        .limit(1);
      if (!link) throw new TRPCError({ code: "NOT_FOUND" });

      await db
        .update(emailApplications)
        .set({ isHidden: false, updatedAt: new Date() })
        .where(eq(emailApplications.id, link.id));

      const senderEmail = link.senderEmail?.trim().toLowerCase();
      if (senderEmail) {
        const exclusions = application.mailExclusions ?? [];
        const next = exclusions.filter((e) => e.trim().toLowerCase() !== senderEmail);
        if (next.length !== exclusions.length) {
          await db
            .update(applications)
            .set({ mailExclusions: next, updatedAt: new Date() })
            .where(eq(applications.id, application.id));
        }
      }

      return { ok: true };
    }),
});
