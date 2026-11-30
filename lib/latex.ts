import { diagnoseLatex } from "@/lib/latex-check";

import { env } from "@/config/env";

export type CompileResult =
  { ok: true; pdfBase64: string; log: string } | { ok: false; error: string };

const MATH_ERROR_HINT = `This error is usually caused by an unclosed math delimiter.
Check for a lone "$" or a single "\\[" in the source. To add vertical spacing
use "\\\\[0.2em]" (two backslashes), NOT "\\[0.2em]" which starts display math.`;

function hasLoneDisplayMathOpen(tex: string): boolean {
  return /(?<![\\])\\\[/.test(tex);
}

/**
 * Builds a readable failure message. TexAPI often returns no log at all, so
 * local diagnostics are appended to point at the likely culprit.
 */
function describeFailure(compilerErrors: string[], tex: string): string {
  const parts = ["LaTeX compilation failed."];
  const details = compilerErrors.map((e) => e.trim()).filter(Boolean);
  if (details.length > 0) parts.push(details.join("\n"));

  const issues = diagnoseLatex(tex);
  if (issues.length > 0) {
    parts.push(`Likely problems:\n${issues.map((issue) => `- ${issue}`).join("\n")}`);
  } else if (details.length === 0) {
    parts.push(
      "The compiler returned no details. Check recent edits for typos or unbalanced braces."
    );
  }

  const text = parts.join("\n\n");
  const mathLike = details.some(
    (e) => /display math should end/i.test(e) || /missing \$ inserted/i.test(e)
  );
  return mathLike || hasLoneDisplayMathOpen(tex) ? `${text}\n\n${MATH_ERROR_HINT}` : text;
}

const TEXAPI_COMPILE_URL = "https://texapi.ovh/api/latex/compile";

export async function compileLatex(tex: string): Promise<CompileResult> {
  if (!env.TEXAPI_KEY) {
    return {
      ok: false,
      error: "TEXAPI_KEY is not configured. Add your Texapi API key to environment variables.",
    };
  }

  try {
    const compileRes = await fetch(TEXAPI_COMPILE_URL, {
      method: "POST",
      headers: {
        "X-API-KEY": env.TEXAPI_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ content: tex }),
    });

    const contentType = compileRes.headers.get("content-type") ?? "";

    // Matches both application/json and application/problem+json (RFC 9457),
    // which TexAPI uses for 422 compile failures.
    if (contentType.includes("json")) {
      const data = (await compileRes.json()) as {
        status?: "success" | "error";
        errors?: string[];
        resultPath?: string | null;
        // problem+json fields
        title?: string;
        detail?: string;
      };

      if (!compileRes.ok || data.status !== "success" || !data.resultPath) {
        const errors = data.errors?.length
          ? data.errors
          : [data.detail, data.title].filter(
              (v): v is string => !!v && !/^(latex )?compilation failed\.?$/i.test(v)
            );
        return { ok: false, error: describeFailure(errors, tex) };
      }

      const pdfRes = await fetch(data.resultPath);
      if (!pdfRes.ok) {
        return {
          ok: false,
          error: `Failed to download compiled PDF (HTTP ${pdfRes.status}).`,
        };
      }

      const pdfBuffer = Buffer.from(await pdfRes.arrayBuffer());
      return {
        ok: true,
        pdfBase64: pdfBuffer.toString("base64"),
        log: data.errors?.join("\n") ?? "",
      };
    }

    if (compileRes.ok && contentType.includes("application/pdf")) {
      const pdfBuffer = Buffer.from(await compileRes.arrayBuffer());
      return { ok: true, pdfBase64: pdfBuffer.toString("base64"), log: "" };
    }

    const errorText = (await compileRes.text()).trim();
    return {
      ok: false,
      error: describeFailure(
        errorText && !errorText.startsWith("<") ? [errorText.slice(0, 500)] : [],
        tex
      ),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Unknown LaTeX compile error.",
    };
  }
}
