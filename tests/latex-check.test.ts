import { describe, expect, test } from "bun:test";

import { diagnoseLatex, sanitizeGeneratedLatex } from "@/lib/latex-check";

const doc = (body: string, preamble = "") =>
  `\\documentclass{article}\n${preamble}\\begin{document}\n${body}\n\\end{document}`;

describe("sanitizeGeneratedLatex", () => {
  test("strips commentary and fences around the document", () => {
    const out = sanitizeGeneratedLatex(
      `Here is your resume:\n\`\`\`latex\n${doc("Hi")}\n\`\`\`\nGood luck!`
    );
    expect(out.startsWith("\\documentclass")).toBe(true);
    expect(out.trimEnd().endsWith("\\end{document}")).toBe(true);
    expect(out).not.toContain("Good luck");
  });

  test("escapes percentages, ampersands, hashes and lone dollars in the body", () => {
    const out = sanitizeGeneratedLatex(
      doc("\\item Cut costs by 30% in R&D using C# and saved $2M")
    );
    expect(out).toContain("30\\% in R\\&D using C\\# and saved \\$2M");
  });

  test("leaves already-escaped characters alone", () => {
    const body = "\\item 30\\% at R\\&D in C\\# for \\$5";
    expect(sanitizeGeneratedLatex(doc(body))).toBe(doc(body));
  });

  test("keeps & as a column separator inside tables", () => {
    const body = "\\begin{tabular}{ll}\nA & B \\\\\n\\end{tabular}";
    expect(sanitizeGeneratedLatex(doc(body))).toBe(doc(body));
  });

  test("keeps real comments and macro parameters", () => {
    const preamble = "\\newcommand{\\job}[2]{#1 & #2} % two args\n";
    const body = "% Experience\n\\job{A}{B}";
    expect(sanitizeGeneratedLatex(doc(body, preamble))).toBe(doc(body, preamble));
  });

  test("keeps inline math", () => {
    const body = "\\item Reduced latency to $<$ 50ms";
    expect(sanitizeGeneratedLatex(doc(body))).toBe(doc(body));
  });

  test("replaces unsupported Unicode and drops emoji", () => {
    const out = sanitizeGeneratedLatex(
      doc("\\item Led migration → AWS ✓ 🚀 with ≥ 99.9\\% uptime")
    );
    expect(out).toContain("\\ensuremath{\\rightarrow} AWS");
    expect(out).toContain("\\ensuremath{\\geq} 99.9");
    expect(out).not.toMatch(/[→✓🚀≥]/u);
  });

  test("keeps supported accented letters and dashes", () => {
    const body = "José Müller – Zürich — “quoted”";
    expect(sanitizeGeneratedLatex(doc(body))).toBe(doc(body));
  });
});

describe("diagnoseLatex", () => {
  test("reports nothing for a clean document", () => {
    expect(diagnoseLatex(doc("\\section{Skills}\nTypeScript, 30\\% faster"))).toEqual([]);
  });

  test("points at a percentage that starts a comment", () => {
    const issues = diagnoseLatex(doc("Improved speed by 30% overall"));
    expect(issues.some((i) => i.startsWith("Line 3:") && i.includes("%"))).toBe(true);
  });

  test("reports unsupported characters with their code point", () => {
    expect(diagnoseLatex(doc("A → B")).join("\n")).toContain("U+2192");
  });

  test("reports bare & outside tables and missing end", () => {
    const issues = diagnoseLatex("\\documentclass{article}\n\\begin{document}\nR&D");
    expect(issues.join("\n")).toContain("Missing \\end{document}");
    expect(issues.join("\n")).toContain('unescaped "&"');
  });

  test("reports mismatched environments and braces", () => {
    const issues = diagnoseLatex(doc("\\begin{itemize}\n\\item \\textbf{Bold\n\\end{enumerate}"));
    const text = issues.join("\n");
    expect(text).toContain("\\end{enumerate} closes \\begin{itemize}");
    expect(text).toContain('"{" never closed');
  });
});
