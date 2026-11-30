import { describe, expect, test } from "bun:test";

import { buildResumeLatex, escapeLatex } from "@/lib/resume";

describe("escapeLatex", () => {
  test("escapes every special character", () => {
    expect(escapeLatex("50% & $5 #1 a_b {x} ~ ^ < >")).toBe(
      "50\\% \\& \\$5 \\#1 a\\_b \\{x\\} \\textasciitilde{} \\textasciicircum{} \\textless{} \\textgreater{}"
    );
  });

  test("does not re-escape the braces produced for a backslash", () => {
    expect(escapeLatex("C:\\path")).toBe("C:\\textbackslash{}path");
  });

  test("leaves plain text untouched", () => {
    expect(escapeLatex("Senior Engineer, Cairo")).toBe("Senior Engineer, Cairo");
  });
});

describe("buildResumeLatex", () => {
  test("produces a complete document with escaped profile content", () => {
    const latex = buildResumeLatex({
      name: "Jane & Co",
      headline: "Engineer",
      email: "jane@example.com",
      phone: null,
      location: null,
      summary: "Ships 100% of the time",
      skills: [{ category: "Languages", items: ["C#", "TypeScript"] }],
      experience: [],
      education: [],
      projects: [],
      links: [],
    });
    expect(latex.startsWith("\\documentclass")).toBe(true);
    expect(latex.trimEnd().endsWith("\\end{document}")).toBe(true);
    expect(latex).toContain("Jane \\& Co");
    expect(latex).toContain("100\\%");
    expect(latex).toContain("C\\#");
  });
});
