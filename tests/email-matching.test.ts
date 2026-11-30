import { describe, expect, test } from "bun:test";

import {
  buildImapSearchQueries,
  companyPhrase,
  evaluateEmail,
  parseEmailAddress,
} from "@/lib/email-matching";

const ctx = (company: string, keywords: string[] = [], exclusions: string[] = []) => ({
  companyPhrase: companyPhrase(company),
  keywords,
  exclusions,
});

describe("evaluateEmail", () => {
  test("matches the company as a whole word in the subject", () => {
    const result = evaluateEmail({
      from: "Recruiting <jobs@example.com>",
      subject: "Your application to Meta",
      snippet: "",
      context: ctx("Meta"),
    });
    expect(result.include).toBe(true);
    expect(result.reasons[0]).toContain("(subject)");
  });

  test("does not match the company inside a longer word", () => {
    const result = evaluateEmail({
      from: "news@example.com",
      subject: "Metadata best practices",
      snippet: "metadata and more metadata",
      context: ctx("Meta"),
    });
    expect(result.include).toBe(false);
  });

  test("matches the company through the sender address", () => {
    const result = evaluateEmail({
      from: "Talent Team <talent@acme.io>",
      subject: "Next steps",
      snippet: "",
      context: ctx("Acme"),
    });
    expect(result.include).toBe(true);
  });

  test("matches punctuated company names consistently", () => {
    const result = evaluateEmail({
      from: "hr@example.com",
      subject: "Interview with AT&T",
      snippet: "",
      context: ctx("AT&T"),
    });
    expect(result.include).toBe(true);
  });

  test("matches non-Latin company names", () => {
    expect(companyPhrase("شركة فيلنتس")).toBe("شركة فيلنتس");
    const result = evaluateEmail({
      from: "hr@example.com",
      subject: "مقابلة مع شركة فيلنتس",
      snippet: "",
      context: ctx("شركة فيلنتس"),
    });
    expect(result.include).toBe(true);
  });

  test("matches domain keywords against the sender domain and subdomains", () => {
    const result = evaluateEmail({
      from: "noreply@mail.greenhouse.io",
      subject: "Application received",
      snippet: "",
      context: ctx("Nothing Related", ["greenhouse.io"]),
    });
    expect(result.include).toBe(true);
    expect(result.reasons[0]).toContain("greenhouse.io");
  });

  test("excluded sender addresses are never included", () => {
    const result = evaluateEmail({
      from: "Acme Newsletter <news@acme.io>",
      subject: "Acme weekly",
      snippet: "",
      context: ctx("Acme", [], ["news@acme.io"]),
    });
    expect(result.include).toBe(false);
  });

  test("excluded domains block subdomains too", () => {
    const result = evaluateEmail({
      from: "promo@mail.acme.io",
      subject: "Acme sale",
      snippet: "",
      context: ctx("Acme", [], ["acme.io"]),
    });
    expect(result.include).toBe(false);
  });
});

describe("buildImapSearchQueries", () => {
  test("returns no queries when there is nothing to search for", () => {
    expect(buildImapSearchQueries({ company: "!!!" })).toEqual([]);
  });

  test("builds an OR query with exclusions for non-Gmail accounts", () => {
    const [query] = buildImapSearchQueries({
      company: "Acme",
      exclusions: ["news@acme.io"],
    });
    expect(query.or).toEqual([{ subject: "acme" }, { from: "acme" }]);
    expect(query.not).toEqual({ from: "news@acme.io" });
    expect(query.since).toBeInstanceOf(Date);
  });

  test("uses raw Gmail queries for Gmail accounts", () => {
    const queries = buildImapSearchQueries({ company: "Acme", gmail: true });
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.every((q) => typeof q.gmraw === "string")).toBe(true);
  });
});

describe("parseEmailAddress", () => {
  test("extracts the address from a display-name header", () => {
    expect(parseEmailAddress('"Jane Doe" <jane@example.com>')).toBe("jane@example.com");
  });

  test("returns a bare address unchanged", () => {
    expect(parseEmailAddress("jane@example.com")).toBe("jane@example.com");
  });
});
