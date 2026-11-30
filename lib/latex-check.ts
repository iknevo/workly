/**
 * Lightweight LaTeX checks for resumes. TexAPI returns no compile log on
 * failure, so these heuristics catch the mistakes AI-tailored resumes most
 * often contain, and can repair the safe ones automatically.
 *
 * Pure functions: safe to use on both server and client.
 */

/** Environments where a bare `&` is a column separator, not a typo. */
const ALIGNMENT_ENVS = new Set([
  "tabular",
  "tabular*",
  "tabularx",
  "tabulary",
  "longtable",
  "supertabular",
  "xltabular",
  "array",
  "align",
  "align*",
  "alignat",
  "alignat*",
  "aligned",
  "eqnarray",
  "eqnarray*",
  "split",
  "cases",
  "matrix",
  "pmatrix",
  "bmatrix",
]);

/** Unicode that pdfLaTeX + utf8 inputenc can't typeset, with safe replacements. */
const UNICODE_REPLACEMENTS: Record<string, string> = {
  "→": "\\ensuremath{\\rightarrow}",
  "←": "\\ensuremath{\\leftarrow}",
  "↔": "\\ensuremath{\\leftrightarrow}",
  "⇒": "\\ensuremath{\\Rightarrow}",
  "≥": "\\ensuremath{\\geq}",
  "≤": "\\ensuremath{\\leq}",
  "≈": "\\ensuremath{\\approx}",
  "≠": "\\ensuremath{\\neq}",
  "−": "-",
  "‐": "-",
  "‑": "-",
  "‒": "--",
  "―": "---",
  "′": "'",
  "″": "''",
  "●": "\\textbullet{}",
  "▪": "\\textbullet{}",
  "‣": "\\textbullet{}",
  "∙": "\\textbullet{}",
  "✓": "",
  "✔": "",
  "★": "",
  "☆": "",
  "​": "",
  "‌": "",
  "‍": "",
  "⁠": "",
  "️": "",
  "﻿": "",
};

/**
 * Characters pdfLaTeX handles out of the box with `[utf8]{inputenc}` and
 * `[T1]{fontenc}`: ASCII, Latin-1, Latin Extended-A, and common punctuation.
 */
const PDFLATEX_SAFE = /[\u0000-ſ–—‘’‚“”„•…€]/u;
const EMOJI = /\p{Extended_Pictographic}/u;

function isEscaped(line: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && line[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 1;
}

/** Index of the first unescaped `%` (a real comment), or -1. */
function commentStart(line: string): number {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "%" && !isEscaped(line, i)) return i;
  }
  return -1;
}

function unescapedIndexes(code: string, ch: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < code.length; i++) {
    if (code[i] === ch && !isEscaped(code, i)) out.push(i);
  }
  return out;
}

function escapeAt(code: string, indexes: number[]): string {
  let out = code;
  for (const i of [...indexes].reverse()) out = `${out.slice(0, i)}\\${out.slice(i)}`;
  return out;
}

/** Updates the environment stack with the \begin/\end commands on a line. */
function trackEnvironments(code: string, stack: string[]) {
  for (const match of code.matchAll(/\\(begin|end)\{([^}]+)\}/g)) {
    if (match[1] === "begin") stack.push(match[2]);
    else if (stack[stack.length - 1] === match[2]) stack.pop();
  }
}

const inAlignment = (stack: string[]) => stack.some((env) => ALIGNMENT_ENVS.has(env));
const DEFINES_MACRO = /\\(newcommand|renewcommand|providecommand|def|newenvironment)\b/;
const HAS_URLISH = /\\(href|url|includegraphics|input|include|label|ref|hyperlink|hypertarget)\b/;

/** `%` right after a digit is almost always a percentage, not a comment. */
const PERCENT_AFTER_DIGIT = /(?<=\d)(?<!\\)%/g;

/**
 * Extracts the document from model output and repairs mistakes that are safe
 * to fix mechanically. Lines in the preamble are left alone (except Unicode)
 * since `#`, `&` and `%` are legitimate there.
 */
export function sanitizeGeneratedLatex(input: string): string {
  let tex = input.replace(/^﻿/, "");

  // Drop any commentary or code fences around the document.
  const start = tex.indexOf("\\documentclass");
  const endMarker = "\\end{document}";
  const end = tex.lastIndexOf(endMarker);
  if (start !== -1 && end > start) {
    const after = tex.slice(end + endMarker.length);
    tex = tex.slice(start, end + endMarker.length) + (after.startsWith("\n") ? "\n" : "");
  }

  tex = tex
    .replace(/[→←↔⇒≥≤≈≠−‐-‒―′″●▪‣∙✓✔★☆​-‍⁠️﻿]/gu, (ch) => UNICODE_REPLACEMENTS[ch] ?? ch)
    .replace(/\p{Extended_Pictographic}/gu, "");

  const lines = tex.split("\n");
  const envs: string[] = [];
  let inBody = false;

  for (let n = 0; n < lines.length; n++) {
    if (!inBody) {
      if (lines[n].includes("\\begin{document}")) inBody = true;
      continue;
    }

    let line = lines[n].replace(PERCENT_AFTER_DIGIT, "\\%");
    const cut = commentStart(line);
    let code = cut === -1 ? line : line.slice(0, cut);
    const comment = cut === -1 ? "" : line.slice(cut);

    if (!DEFINES_MACRO.test(code)) {
      // `#` outside a macro definition (e.g. "C#") must be escaped.
      code = escapeAt(
        code,
        unescapedIndexes(code, "#").filter((i) => !/\d/.test(code[i + 1] ?? ""))
      );

      // `&` outside tables/alignments (e.g. "R&D").
      const envsBefore = [...envs];
      trackEnvironments(code, envs);
      if (!inAlignment(envsBefore) && !inAlignment(envs)) {
        code = escapeAt(code, unescapedIndexes(code, "&"));
      }

      // An odd number of `$` on an item line is currency, not math.
      const dollars = unescapedIndexes(code, "$");
      if (dollars.length % 2 === 1 && /\\item\b/.test(code)) {
        code = escapeAt(code, dollars);
      }
    } else {
      trackEnvironments(code, envs);
    }

    line = code + comment;
    lines[n] = line;
  }

  return lines.join("\n");
}

/**
 * Lists likely compile problems with line numbers, most useful first. Used to
 * explain a failed compile when the compiler gives no log.
 */
export function diagnoseLatex(tex: string, limit = 8): string[] {
  const issues: string[] = [];
  const add = (message: string) => {
    if (issues.length < limit && !issues.includes(message)) issues.push(message);
  };

  if (!tex.includes("\\documentclass")) add("Missing \\documentclass at the top of the file.");
  if (!tex.includes("\\begin{document}")) add("Missing \\begin{document}.");
  if (!tex.includes("\\end{document}")) add("Missing \\end{document} - the file may be cut off.");

  const lines = tex.split("\n");
  const envs: { name: string; line: number }[] = [];
  let depth = 0;
  let inBody = false;

  lines.forEach((raw, index) => {
    const lineNo = index + 1;
    const cut = commentStart(raw);
    const code = cut === -1 ? raw : raw.slice(0, cut);

    for (const ch of code) {
      if (EMOJI.test(ch)) {
        add(`Line ${lineNo}: emoji "${ch}" can't be typeset; remove it.`);
      } else if (!PDFLATEX_SAFE.test(ch)) {
        const hex = ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
        add(`Line ${lineNo}: character "${ch}" (U+${hex}) isn't supported by pdfLaTeX.`);
      }
    }

    if (inBody) {
      if (cut !== -1 && /\d$/.test(raw.slice(0, cut))) {
        add(`Line ${lineNo}: "%" after a number starts a comment; write "\\%" for a percentage.`);
      }
      if (!DEFINES_MACRO.test(code)) {
        if (unescapedIndexes(code, "#").some((i) => !/\d/.test(code[i + 1] ?? ""))) {
          add(`Line ${lineNo}: unescaped "#"; write "\\#".`);
        }
        const inTable = envs.some((e) => ALIGNMENT_ENVS.has(e.name));
        if (!inTable && !/\\begin\{/.test(code) && unescapedIndexes(code, "&").length > 0) {
          add(`Line ${lineNo}: unescaped "&" outside a table; write "\\&".`);
        }
        if (unescapedIndexes(code, "$").length % 2 === 1) {
          add(`Line ${lineNo}: unmatched "$"; write "\\$" for a dollar sign.`);
        }
        if (
          !HAS_URLISH.test(code) &&
          unescapedIndexes(code, "$").length === 0 &&
          unescapedIndexes(code, "_").length > 0
        ) {
          add(`Line ${lineNo}: unescaped "_" outside math; write "\\_".`);
        }
      }
    }

    for (const match of code.matchAll(/\\(begin|end)\{([^}]+)\}/g)) {
      const [, kind, name] = match;
      if (name === "document") inBody = kind === "begin";
      if (kind === "begin") {
        envs.push({ name, line: lineNo });
      } else {
        const open = envs[envs.length - 1];
        if (!open) add(`Line ${lineNo}: \\end{${name}} has no matching \\begin.`);
        else if (open.name !== name) {
          add(
            `Line ${lineNo}: \\end{${name}} closes \\begin{${open.name}} from line ${open.line}.`
          );
          envs.pop();
        } else envs.pop();
      }
    }

    for (let i = 0; i < code.length; i++) {
      if (isEscaped(code, i)) continue;
      if (code[i] === "{") depth++;
      if (code[i] === "}") {
        depth--;
        if (depth < 0) {
          add(`Line ${lineNo}: extra "}" with no matching "{".`);
          depth = 0;
        }
      }
    }
  });

  for (const open of envs) add(`Line ${open.line}: \\begin{${open.name}} is never closed.`);
  if (depth > 0) add(`${depth} "{" never closed - check for a missing "}".`);

  return issues;
}
