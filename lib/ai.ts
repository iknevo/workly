import { createGroq } from "@ai-sdk/groq";
import { generateText } from "ai";

import { sanitizeGeneratedLatex } from "@/lib/latex-check";

import { env } from "@/config/env";

const serverGroq = env.GROQ_API_KEY ? createGroq({ apiKey: env.GROQ_API_KEY }) : null;

export const RESUME_MODEL = "openai/gpt-oss-120b";
// gpt-oss spends part of this budget on reasoning, so leave plenty of room
// for a full resume (~16k chars of LaTeX is roughly 5-6k tokens).
export const RESUME_MAX_OUTPUT_TOKENS = 16384;
export const RESUME_MAX_JOB_DESCRIPTION_CHARS = 8000;
export const RESUME_MAX_RESUME_CHARS = 16000;

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n[truncated - review the full job description if needed]`;
}

export function isAIEnabled(): boolean {
  return serverGroq !== null;
}

/** Thrown for problems the user can fix (bad input, truncated output). */
export class ResumeGenerationError extends Error {}

export interface GenerateResumeInput {
  baseResume: string;
  jobDescription: string;
  company: string;
  position: string;
}

const SYSTEM_PROMPT = `You are an expert resume writer and job application specialist.

You rewrite a candidate's existing LaTeX resume so it is tailored to a specific job posting. Your goal is to maximize the candidate's chances of getting an interview while staying 100% truthful to their real experience.

Rules:
- Keep the exact same LaTeX structure, preamble, packages, fonts, and section headings as the original resume. Only change the content.
- Keep the Skills section grouped by category exactly as in the original (one line per category, e.g. \\textbf{Languages:} TypeScript, Python). Do not flatten it into a single list.
- Reorder bullet points within sections to highlight the most relevant experience for the job.
- Rewrite bullet points to use keywords and phrases from the job description where they accurately describe the candidate's experience. Do not invent skills, technologies, or accomplishments.
- Keep every claim honest: never fabricate dates, employers, degrees, or metrics. If a metric is not in the original resume, do not invent it.
- Prioritize and emphasize experience that matches the job's requirements. You may move the most relevant sections earlier in the resume.
- The resume should fit on one to two pages.
- Every line you write must compile with pdfLaTeX. Escape special characters in text: write \\% (e.g. 30\\%), \\&, \\#, \\$, \\_ and never leave them bare.
- Use plain ASCII punctuation. Do not use emoji, arrows, check marks, or other Unicode symbols; use -- for ranges and --- for dashes.
- Output ONLY the raw LaTeX source. No markdown fences, no commentary, no explanation. Start with \\documentclass and end with \\end{document}.`;

export async function generateTailoredResume(
  input: GenerateResumeInput,
  userApiKey?: string
): Promise<string> {
  const key = userApiKey || env.GROQ_API_KEY;
  if (!key) {
    throw new Error("AI API key is not configured. Add your Groq API key in Settings.");
  }

  const groqClient = userApiKey ? createGroq({ apiKey: userApiKey }) : serverGroq!;

  const { baseResume, jobDescription, company, position } = input;

  // Cutting LaTeX mid-document would hand the model a broken resume.
  if (baseResume.length > RESUME_MAX_RESUME_CHARS) {
    throw new ResumeGenerationError(
      `The base resume is too long to tailor (${baseResume.length.toLocaleString()} characters, max ${RESUME_MAX_RESUME_CHARS.toLocaleString()}).`
    );
  }

  const userPrompt = `Company: ${company}
Position: ${position}

=== JOB DESCRIPTION ===
${truncate(jobDescription, RESUME_MAX_JOB_DESCRIPTION_CHARS)}

=== ORIGINAL RESUME (LaTeX) ===
${baseResume}

Rewrite the resume above so it is tailored to this job. Output only the LaTeX source.`;

  const { text, finishReason } = await generateText({
    model: groqClient(RESUME_MODEL),
    system: SYSTEM_PROMPT,
    prompt: userPrompt,
    temperature: 0.4,
    maxOutputTokens: RESUME_MAX_OUTPUT_TOKENS,
  });

  // Repair the mistakes models commonly make (bare %, &, #, Unicode symbols,
  // commentary around the document) before saving.
  const latex = sanitizeGeneratedLatex(stripLatexFences(text));
  if (finishReason === "length" || !latex.includes("\\end{document}")) {
    throw new ResumeGenerationError(
      "The AI response was cut off before the resume was complete. Please try again."
    );
  }
  return latex;
}

function stripLatexFences(output: string): string {
  let cleaned = output.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(latex|tex)?\s*/i, "");
    cleaned = cleaned.replace(/\s*```$/, "");
    cleaned = cleaned.trim();
  }
  return cleaned;
}
