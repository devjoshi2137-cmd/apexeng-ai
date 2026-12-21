import { config } from './config.js';
import { getGeminiClient } from './embeddings.js';
import type { DocumentChunk, WebInsights, WebSearchSource } from './types.js';

interface ParsedWebSections {
  topicSummary: string;
  keyTakeaways: string[];
  practicalApplications: string[];
}

function parseWebInsightMarkdown(rawText: string): ParsedWebSections {
  const cleaned = (rawText || '').trim();
  const summaryMatch = cleaned.match(
    /(?:^|\n)SUMMARY:\s*([\s\S]*?)(?=\n(?:KEY_TAKEAWAYS|PRACTICAL_APPLICATIONS|SOURCES):|$)/i
  );
  const takeawaysMatch = cleaned.match(
    /(?:^|\n)KEY_TAKEAWAYS:\s*([\s\S]*?)(?=\n(?:PRACTICAL_APPLICATIONS|SOURCES):|$)/i
  );
  const appsMatch = cleaned.match(
    /(?:^|\n)PRACTICAL_APPLICATIONS:\s*([\s\S]*?)(?=\nSOURCES:|$)/i
  );

  const extractBullets = (block: string | undefined): string[] => {
    if (!block) return [];
    return block
      .split('\n')
      .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
      .filter((line) => line.length >= 12)
      .slice(0, 5);
  };

  let topicSummary = summaryMatch ? summaryMatch[1].trim() : '';
  const keyTakeaways = extractBullets(takeawaysMatch?.[1]);
  const practicalApplications = extractBullets(appsMatch?.[1]);

  if (!topicSummary) {
    // Fallback if model omitted explicit tags
    const paras = cleaned
      .replace(/^(?:SUMMARY|KEY_TAKEAWAYS|PRACTICAL_APPLICATIONS):\s*/gim, '')
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter((p) => p.length >= 25 && !p.startsWith('- '));
    topicSummary = paras[0] || cleaned.slice(0, 500).trim();
  }

  return {
    topicSummary,
    keyTakeaways,
    practicalApplications,
  };
}

function buildContextKeywordsFromChunks(chunks: DocumentChunk[]): string {
  const hints: string[] = [];
  const seen = new Set<string>();

  for (const chunk of chunks.slice(0, 3)) {
    const pushHint = (val?: string) => {
      const clean = (val || '').replace(/\s+/g, ' ').trim();
      if (!clean || seen.has(clean.toLowerCase())) return;
      seen.add(clean.toLowerCase());
      hints.push(clean);
    };

    if (chunk.sectionTitle) pushHint(chunk.sectionTitle);
    if (chunk.figureTitle && !/\.(pdf|png|jpe?g|webp|bmp)$/i.test(chunk.figureTitle)) {
      pushHint(chunk.figureTitle);
    }

    // Extract prominent engineering designators, ICs, or standard terms from retrieved chunk
    const compMatch = chunk.text.match(/Components:\s*([^\n]+)/i);
    if (compMatch?.[1]) {
      pushHint(compMatch[1].slice(0, 140));
    } else {
      const firstLine = chunk.text
        .replace(/^\[[^\]]+\]\s*/g, '')
        .split('\n')[0]
        ?.slice(0, 160);
      if (firstLine) pushHint(firstLine);
    }
  }

  return hints.join(' | ').slice(0, 420);
}

/**
 * Automatically searches Google via Gemini Search Grounding in the background
 * for supplemental engineering specifications, datasheets, theory, and practical applications
 * strictly separated from uploaded-document citations.
 */
export async function runGoogleWebResearch(params: {
  prompt: string;
  technicalSubject: string;
  topChunks: DocumentChunk[];
  timeoutMs?: number;
}): Promise<WebInsights | undefined> {
  if (!config.geminiApiKey || !config.enableWebSearch) {
    return undefined;
  }

  const startedAt = Date.now();
  const timeoutMs = params.timeoutMs ?? config.webSearchTimeoutMs;
  const contextHints = buildContextKeywordsFromChunks(params.topChunks);
  const ai = getGeminiClient();

  const researchPrompt = `You are an engineering research assistant performing a focused Google Web Search to provide supplemental external reference context alongside an engineer's uploaded PDF or schematic diagram.

User Question: "${params.prompt}"
Detected Subject: "${params.technicalSubject}"
Retrieved Document Context Clues: "${contextHints || 'General engineering document'}"

Use Google Search to retrieve accurate, verified external engineering facts related to the specific components, standards, equations, or physical concepts in the question and document clues (for example: IC datasheet specs/pinouts/dropouts, typical operating limits, engineering design caveats, or real-world industrial applications).

Format your response using these exact plain labels (no outer markdown code fences):
SUMMARY:
2-3 concise sentences adding helpful external engineering context or datasheet specifications relevant to this topic.

KEY_TAKEAWAYS:
- 3 concise technical bullet points (specifications, equations, design rules, or tolerance caveats grounded in Google Search results).

PRACTICAL_APPLICATIONS:
- 2 concise bullets on real-world engineering usage, troubleshooting, or design best practices.`;

  const candidates = Array.from(
    new Set([
      config.geminiModel,
      ...config.geminiFallbackModels,
      'gemini-2.5-flash',
      'gemini-3.5-flash-lite',
    ])
  ).filter((m) => m && !/^gemini-2\.0-flash(?:-exp)?$/i.test(m));

  for (const model of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await ai.models.generateContent({
        model,
        contents: [{ role: 'user', parts: [{ text: researchPrompt }] }],
        config: {
          abortSignal: controller.signal,
          temperature: 0.2,
          maxOutputTokens: 900,
          tools: [{ googleSearch: {} }],
        },
      });
      clearTimeout(timer);

      const text = (response.text || '').trim();
      if (!text) continue;

      const parsed = parseWebInsightMarkdown(text);
      const gm = response.candidates?.[0]?.groundingMetadata;
      const searchQueries = Array.isArray(gm?.webSearchQueries)
        ? gm.webSearchQueries.filter((q): q is string => typeof q === 'string' && q.trim().length > 0)
        : [];

      const sources: WebSearchSource[] = [];
      const seenUrls = new Set<string>();
      for (const chunk of gm?.groundingChunks || []) {
        const uri = chunk.web?.uri?.trim();
        const title = chunk.web?.title?.trim();
        if (!uri || seenUrls.has(uri)) continue;
        seenUrls.add(uri);
        let domain: string | undefined;
        try {
          const parsedUrl = new URL(uri);
          domain = parsedUrl.hostname.replace(/^www\./, '');
          if (domain.includes('vertexaisearch.cloud.google.com') && title) {
            domain = title;
          }
        } catch {
          domain = title;
        }
        sources.push({
          title: title || domain || 'Web Reference',
          url: uri,
          domain,
        });
        if (sources.length >= 5) break;
      }

      if (!parsed.topicSummary && parsed.keyTakeaways.length === 0) {
        continue;
      }

      return {
        enabled: true,
        searchQueries: searchQueries.slice(0, 4),
        topicSummary: parsed.topicSummary,
        keyTakeaways: parsed.keyTakeaways,
        practicalApplications: parsed.practicalApplications,
        sources,
        latencyMs: Date.now() - startedAt,
      };
    } catch (err) {
      clearTimeout(timer);
      const msg = err instanceof Error ? err.message : String(err);
      if (/aborted|timeout/i.test(msg)) {
        // Respect caller's tight background latency budget
        return undefined;
      }
      // Try next candidate model cleanly if 404/unsupported
      if (!/404|not found|unsupported|does not exist|tool|429|RESOURCE_EXHAUSTED/i.test(msg)) {
        return undefined;
      }
    }
  }

  return undefined;
}
