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

function extractPublicSearchQueries(
  prompt: string,
  technicalSubject: string,
  topChunks: DocumentChunk[]
): string[] {
  const combinedText = `${prompt} ${technicalSubject} ${topChunks
    .slice(0, 2)
    .map((c) => c.sectionTitle || c.text.slice(0, 250))
    .join(' ')}`;

  const icMatches = Array.from(
    new Set(
      (
        combinedText.match(
          /\b(?:LM\d{3,4}[A-Z]*|LMV\d{3,4}|MIC\d{4}|ATmega\d{2,4}[A-Z]*|FT\d{3,4}[A-Z]*|STM32[A-Z0-9]*|ESP\d{2}|NE555|74HC\d+|MAX\d{3,4}|MOSFET|Schottky)\b/gi
        ) || []
      ).map((x) => x.trim())
    )
  ).slice(0, 3);

  const queries: string[] = [];
  if (icMatches.length > 0) {
    queries.push(icMatches[0]);
    if (icMatches[1]) {
      queries.push(icMatches[1]);
    }
  }

  const subjectClean = technicalSubject
    .replace(/[^A-Za-z0-9\s\-']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (subjectClean && subjectClean.split(' ').length <= 6) {
    queries.push(subjectClean);
  } else {
    const stop = new Set(['explain', 'works', 'using', 'between', 'check', 'what', 'with', 'from', 'about', 'show', 'give', 'values', 'equations']);
    const promptKeywords = prompt
      .replace(/[^A-Za-z0-9\s\-']/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !stop.has(w.toLowerCase()))
      .slice(0, 4)
      .join(' ');
    if (promptKeywords) queries.push(promptKeywords);
  }

  return Array.from(new Set(queries.filter(Boolean))).slice(0, 3);
}

async function fetchPublicEngineeringWebInsights(params: {
  prompt: string;
  technicalSubject: string;
  topChunks: DocumentChunk[];
  startedAt: number;
  fallbackError?: string;
}): Promise<WebInsights | undefined> {
  const queries = extractPublicSearchQueries(
    params.prompt,
    params.technicalSubject,
    params.topChunks
  );
  if (queries.length === 0) return undefined;

  const sources: WebSearchSource[] = [];
  const keyTakeaways: string[] = [];
  let topicSummary = '';
  const seenUrls = new Set<string>();

  for (const q of queries) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
        q
      )}&srlimit=2&format=json&origin=*`;
      const res = await fetch(searchUrl, {
        signal: controller.signal,
        headers: { 'User-Agent': 'ApexEng-AI/1.0 (Engineering Document Assistant)' },
      });
      if (!res.ok) continue;
      const json = (await res.json()) as {
        query?: {
          search?: Array<{ title?: string; snippet?: string }>;
        };
      };
      const topHits = json.query?.search || [];
      for (const hit of topHits.slice(0, 2)) {
        const title = (hit.title || '').trim();
        if (!title) continue;
        const cleanSnippet = (hit.snippet || '')
          .replace(/<[^>]+>/g, '')
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, '&')
          .replace(/\s+/g, ' ')
          .trim();
        const pageUrl = `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/\s+/g, '_'))}`;
        if (!seenUrls.has(pageUrl)) {
          seenUrls.add(pageUrl);
          sources.push({
            title: `${title} — Wikipedia`,
            url: pageUrl,
            domain: 'en.wikipedia.org',
          });
        }
        if (!topicSummary && cleanSnippet.length >= 30) {
          // Fetch clean REST summary for top hit
          try {
            const sumRes = await fetch(
              `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(
                title.replace(/\s+/g, '_')
              )}`,
              {
                signal: controller.signal,
                headers: { 'User-Agent': 'ApexEng-AI/1.0' },
              }
            );
            if (sumRes.ok) {
              const sumJson = (await sumRes.json()) as { extract?: string };
              if (sumJson.extract && sumJson.extract.length >= 40) {
                topicSummary = sumJson.extract.slice(0, 480).trim();
              }
            }
          } catch {
            topicSummary = `${title}: ${cleanSnippet}`;
          }
        }
        if (cleanSnippet.length >= 25 && keyTakeaways.length < 4) {
          keyTakeaways.push(`${title}: ${cleanSnippet}`);
        }
      }
    } catch {
      // ignore individual public lookup timeout
    } finally {
      clearTimeout(timer);
    }
  }

  if (!topicSummary && keyTakeaways.length === 0) {
    return undefined;
  }

  return {
    enabled: true,
    searchQueries: queries,
    topicSummary: topicSummary || keyTakeaways[0] || '',
    keyTakeaways,
    practicalApplications: [],
    sources: sources.slice(0, 5),
    latencyMs: Date.now() - params.startedAt,
    error: params.fallbackError,
  };
}

/**
 * Automatically searches Google via Gemini Search Grounding in the background
 * (with zero-quota public technical reference fallback) for supplemental engineering
 * specifications, datasheets, theory, and practical applications strictly separated
 * from uploaded-document citations.
 */
export async function runGoogleWebResearch(params: {
  prompt: string;
  technicalSubject: string;
  topChunks: DocumentChunk[];
  timeoutMs?: number;
}): Promise<WebInsights | undefined> {
  if (!config.enableWebSearch) {
    return undefined;
  }

  const startedAt = Date.now();
  const timeoutMs = params.timeoutMs ?? config.webSearchTimeoutMs;
  const contextHints = buildContextKeywordsFromChunks(params.topChunks);

  if (config.geminiApiKey) {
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
        config.geminiFallbackModels.find((m) => /^gemini-2\.5-flash$/i.test(m)) || 'gemini-2.5-flash',
        config.geminiFallbackModels.find((m) => /^gemini-3-flash$/i.test(m)) || 'gemini-3-flash',
        config.geminiModel,
        ...config.geminiFallbackModels,
        'gemini-3.5-flash-lite',
      ])
    ).filter((m) => m && !/^gemini-2\.0-flash(?:-exp)?$/i.test(m));

    let lastErrMsg = '';
    for (const model of candidates) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const effectiveConfig: Record<string, unknown> = {
          abortSignal: controller.signal,
          temperature: 0.2,
          maxOutputTokens: 1600,
          tools: [{ googleSearch: {} }],
        };
        if (/^gemini-2\.5-/i.test(model)) {
          effectiveConfig.thinkingConfig = { thinkingBudget: 0 };
        }

        const response = await ai.models.generateContent({
          model,
          contents: [{ role: 'user', parts: [{ text: researchPrompt }] }],
          config: effectiveConfig as never,
        });
        clearTimeout(timer);

        const text = (response.text || '').trim();
        if (!text) {
          lastErrMsg = `${model}: empty text response`;
          continue;
        }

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
          lastErrMsg = `${model}: unparseable summary`;
          continue;
        }

        return {
          enabled: true,
          searchQueries: searchQueries.length > 0 ? searchQueries.slice(0, 4) : [params.technicalSubject],
          topicSummary: parsed.topicSummary,
          keyTakeaways: parsed.keyTakeaways,
          practicalApplications: parsed.practicalApplications,
          sources,
          latencyMs: Date.now() - startedAt,
        };
      } catch (err) {
        clearTimeout(timer);
        const msg = err instanceof Error ? err.message : String(err);
        lastErrMsg = `${model}: ${msg.slice(0, 140)}`;
        console.warn(`[WebSearch] Google Search grounding failed on ${model}:`, msg);
        continue;
      }
    }

    // Fallback to fast public reference search if Gemini Search Grounding failed/timed out on all models
    return await fetchPublicEngineeringWebInsights({
      prompt: params.prompt,
      technicalSubject: params.technicalSubject,
      topChunks: params.topChunks,
      startedAt,
      fallbackError: lastErrMsg || undefined,
    });
  }

  return await fetchPublicEngineeringWebInsights({
    prompt: params.prompt,
    technicalSubject: params.technicalSubject,
    topChunks: params.topChunks,
    startedAt,
  });
}
