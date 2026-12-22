import { GoogleGenAI } from '@google/genai';
import { config } from './config.js';
import { estimateTokenCount } from './chunker.js';
import type { ExtractedPage } from './pdfExtractor.js';
import type {
  DocumentChunk,
  YoutubeSegmentPreview,
  YoutubeVideoPreview,
} from './types.js';

export interface ParsedYouTubeUrl {
  videoId: string;
  canonicalUrl: string;
  embedUrl: string;
  thumbnailUrl: string;
  startSeconds?: number;
}

function parseStartTimeParam(t: string | null): number | undefined {
  if (!t) return undefined;
  const clean = t.trim().toLowerCase();
  if (/^\d+$/.test(clean)) return parseInt(clean, 10);
  const m = clean.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
  if (!m) return undefined;
  const h = parseInt(m[1] || '0', 10);
  const min = parseInt(m[2] || '0', 10);
  const s = parseInt(m[3] || '0', 10);
  const total = h * 3600 + min * 60 + s;
  return total > 0 ? total : undefined;
}

export function parseYouTubeUrl(rawUrl: string): ParsedYouTubeUrl | null {
  const input = (rawUrl || '').trim();
  if (!input) return null;

  const withScheme = /^https?:\/\//i.test(input) ? input : `https://${input}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    return null;
  }

  const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');
  let videoId = '';

  if (host === 'youtu.be') {
    videoId = u.pathname.replace(/^\/+/, '').split('/')[0] || '';
  } else if (host === 'youtube.com' || host === 'youtube-nocookie.com' || host === 'music.youtube.com') {
    if (u.pathname === '/watch' || u.pathname === '/watch/') {
      videoId = u.searchParams.get('v') || '';
    } else {
      const pathMatch = u.pathname.match(/^\/(?:shorts|live|embed|v)\/([A-Za-z0-9_-]{11})/);
      if (pathMatch) {
        videoId = pathMatch[1];
      }
    }
  } else {
    return null;
  }

  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    return null;
  }

  const startSeconds = parseStartTimeParam(u.searchParams.get('t') || u.searchParams.get('start'));
  return {
    videoId,
    canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
    embedUrl: `https://www.youtube.com/embed/${videoId}`,
    thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    startSeconds,
  };
}

export function formatTimestamp(totalSec: number): string {
  const sec = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(parseInt(num, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/\s+/g, ' ')
    .trim();
}

interface RawCaptionCue {
  startSec: number;
  endSec: number;
  text: string;
}

function parseTimedTextXml(xml: string): RawCaptionCue[] {
  if (!xml) return [];
  const cues: RawCaptionCue[] = [];

  // Format 3: <p t="80" d="4880" ...><s>word</s>...</p>
  if (xml.includes('<timedtext') || /<p\s+t="/i.test(xml)) {
    const pRegex = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    let m: RegExpExecArray | null;
    while ((m = pRegex.exec(xml)) !== null) {
      const attrs = m[1];
      const inner = m[2];
      const tMatch = attrs.match(/\bt="(\d+)"/);
      const dMatch = attrs.match(/\bd="(\d+)"/);
      if (!tMatch) continue;
      const startSec = parseInt(tMatch[1], 10) / 1000;
      const durSec = dMatch ? parseInt(dMatch[1], 10) / 1000 : 3;
      const textOnly = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ''));
      if (!textOnly) continue;
      cues.push({
        startSec,
        endSec: startSec + durSec,
        text: textOnly,
      });
    }
    if (cues.length > 0) return cues;
  }

  // Standard TimedText XML: <text start="1.23" dur="4.56">Hello</text>
  const textRegex = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
  let tm: RegExpExecArray | null;
  while ((tm = textRegex.exec(xml)) !== null) {
    const attrs = tm[1];
    const startMatch = attrs.match(/\bstart="([\d.]+)"/);
    const durMatch = attrs.match(/\bdur="([\d.]+)"/);
    if (!startMatch) continue;
    const startSec = parseFloat(startMatch[1]);
    const durSec = durMatch ? parseFloat(durMatch[1]) : 3;
    const textOnly = decodeHtmlEntities(tm[2].replace(/<[^>]+>/g, ''));
    if (!textOnly) continue;
    cues.push({
      startSec,
      endSec: startSec + durSec,
      text: textOnly,
    });
  }

  return cues;
}

interface PlayerMetadata {
  title?: string;
  author?: string;
  channelId?: string;
  channelUrl?: string;
  durationSeconds?: number;
  viewCount?: string;
  publishDate?: string;
  shortDescription?: string;
  keywords?: string[];
  captionTracks: Array<{
    baseUrl: string;
    languageCode: string;
    kind?: string;
    name?: string;
  }>;
}

async function fetchOEmbedMetadata(canonicalUrl: string): Promise<{
  title?: string;
  author_name?: string;
  author_url?: string;
  thumbnail_url?: string;
} | null> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`,
        { signal: ctrl.signal }
      );
      if (!res.ok) return null;
      return (await res.json()) as {
        title?: string;
        author_name?: string;
        author_url?: string;
        thumbnail_url?: string;
      };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

async function fetchAndroidPlayerMetadata(videoId: string): Promise<PlayerMetadata | null> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip',
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'ANDROID',
              clientVersion: '20.10.38',
              androidSdkVersion: 34,
              hl: 'en',
              gl: 'US',
            },
          },
          videoId,
        }),
        signal: ctrl.signal,
      });
      if (!res.ok) return null;
      const json = (await res.json()) as Record<string, any>;
      const vd = json?.videoDetails || {};
      const micro = json?.microformat?.playerMicroformatRenderer || {};
      const rawTracks = json?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      const captionTracks = Array.isArray(rawTracks)
        ? rawTracks
            .filter((t: any) => typeof t?.baseUrl === 'string' && t.baseUrl)
            .map((t: any) => ({
              baseUrl: String(t.baseUrl),
              languageCode: String(t.languageCode || 'und'),
              kind: typeof t.kind === 'string' ? t.kind : undefined,
              name: String(t.name?.simpleText || t.name?.runs?.[0]?.text || t.languageCode || ''),
            }))
        : [];
      return {
        title: typeof vd.title === 'string' ? vd.title : undefined,
        author: typeof vd.author === 'string' ? vd.author : undefined,
        channelId: typeof vd.channelId === 'string' ? vd.channelId : undefined,
        channelUrl:
          typeof micro.ownerProfileUrl === 'string'
            ? micro.ownerProfileUrl
            : vd.channelId
              ? `https://www.youtube.com/channel/${vd.channelId}`
              : undefined,
        durationSeconds: vd.lengthSeconds ? parseInt(String(vd.lengthSeconds), 10) : undefined,
        viewCount: vd.viewCount ? String(vd.viewCount) : undefined,
        publishDate: typeof micro.publishDate === 'string' ? micro.publishDate : undefined,
        shortDescription: typeof vd.shortDescription === 'string' ? vd.shortDescription : undefined,
        keywords: Array.isArray(vd.keywords) ? vd.keywords.map(String) : undefined,
        captionTracks,
      };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

async function fetchWatchPageFallback(videoId: string): Promise<PlayerMetadata | null> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const res = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
        headers: {
          'Accept-Language': 'en-US,en;q=0.9',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        },
        signal: ctrl.signal,
      });
      if (!res.ok) return null;
      const html = await res.text();
      const m =
        html.match(/var ytInitialPlayerResponse\s*=\s*(\{.+?\});\s*(?:var|<\/script>)/s) ||
        html.match(/ytInitialPlayerResponse\s*=\s*(\{.+?\});/);
      if (!m) return null;
      const json = JSON.parse(m[1]) as Record<string, any>;
      const vd = json?.videoDetails || {};
      const micro = json?.microformat?.playerMicroformatRenderer || {};
      const rawTracks = json?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      const captionTracks = Array.isArray(rawTracks)
        ? rawTracks
            .filter((t: any) => typeof t?.baseUrl === 'string' && t.baseUrl)
            .map((t: any) => ({
              baseUrl: String(t.baseUrl),
              languageCode: String(t.languageCode || 'und'),
              kind: typeof t.kind === 'string' ? t.kind : undefined,
              name: String(t.name?.simpleText || t.name?.runs?.[0]?.text || t.languageCode || ''),
            }))
        : [];
      return {
        title: typeof vd.title === 'string' ? vd.title : undefined,
        author: typeof vd.author === 'string' ? vd.author : undefined,
        channelId: typeof vd.channelId === 'string' ? vd.channelId : undefined,
        channelUrl:
          typeof micro.ownerProfileUrl === 'string'
            ? micro.ownerProfileUrl
            : vd.channelId
              ? `https://www.youtube.com/channel/${vd.channelId}`
              : undefined,
        durationSeconds: vd.lengthSeconds ? parseInt(String(vd.lengthSeconds), 10) : undefined,
        viewCount: vd.viewCount ? String(vd.viewCount) : undefined,
        publishDate: typeof micro.publishDate === 'string' ? micro.publishDate : undefined,
        shortDescription: typeof vd.shortDescription === 'string' ? vd.shortDescription : undefined,
        keywords: Array.isArray(vd.keywords) ? vd.keywords.map(String) : undefined,
        captionTracks,
      };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

function selectPreferredCaptionTrack(
  tracks: PlayerMetadata['captionTracks']
): PlayerMetadata['captionTracks'][number] | undefined {
  if (!tracks || tracks.length === 0) return undefined;
  return (
    tracks.find((t) => t.languageCode.startsWith('en') && t.kind !== 'asr') ||
    tracks.find((t) => t.languageCode.startsWith('en')) ||
    tracks.find((t) => t.kind !== 'asr') ||
    tracks[0]
  );
}

async function fetchGeminiVideoAnalysis(
  canonicalUrl: string,
  titleHint: string
): Promise<string | null> {
  if (!config.geminiApiKey) return null;
  const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
  const candidates = Array.from(
    new Set([
      'gemini-2.5-flash',
      config.geminiVisionModel,
      ...config.geminiFallbackModels,
      config.geminiModel,
    ])
  ).filter((m) => m && !/embedding/i.test(m));

  const prompt = `Analyze this YouTube video ("${titleHint}") thoroughly so users can ask detailed questions about every part of the video.
Provide a structured extraction in English (translating non-English speech faithfully while preserving original proper nouns/quotes):
1. Main Topic & Overview (who speaks, main subject, key announcements/concepts/claims).
2. Detailed Timeline Breakdown with exact timestamps [MM:SS - MM:SS] covering every section, example, demo, chart, or visual scene shown.
3. On-Screen Text, Technical Specifications, Figures, Quotes, or Named Entities mentioned in audio or visuals.
4. Key Takeaways & Conclusion.`;

  for (const model of candidates) {
    try {
      const response = await Promise.race([
        ai.models.generateContent({
          model,
          contents: [
            {
              role: 'user',
              parts: [
                { fileData: { fileUri: canonicalUrl } },
                { text: prompt },
              ],
            },
          ],
          config: {
            temperature: 0.15,
            maxOutputTokens: 2048,
            ...(model.startsWith('gemini-2.5') ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
          },
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Gemini video analysis timed out (${model})`)), 24_000)
        ),
      ]);
      const text = response.text?.trim();
      if (text && text.length >= 60) {
        return text;
      }
    } catch (err) {
      console.warn(
        `[YouTube] Gemini video analysis fallback (${model}):`,
        err instanceof Error ? err.message : String(err)
      );
    }
  }
  return null;
}

function groupCuesIntoSegments(cues: RawCaptionCue[], windowSeconds = 75): Array<{
  startSeconds: number;
  endSeconds: number;
  text: string;
}> {
  if (cues.length === 0) return [];
  const groups: Array<{ startSeconds: number; endSeconds: number; text: string }> = [];
  let curStart = cues[0].startSec;
  let curEnd = cues[0].endSec;
  let buf: string[] = [];

  for (const cue of cues) {
    const clean = cue.text.trim();
    if (!clean) continue;
    // Skip exact duplicate adjacent caption fragments
    if (buf.length > 0 && buf[buf.length - 1] === clean) continue;

    if (buf.length > 0 && (cue.startSec - curStart >= windowSeconds || buf.join(' ').length >= 1600)) {
      groups.push({
        startSeconds: curStart,
        endSeconds: curEnd,
        text: buf.join(' '),
      });
      curStart = cue.startSec;
      curEnd = cue.endSec;
      buf = [clean];
    } else {
      buf.push(clean);
      curEnd = Math.max(curEnd, cue.endSec);
    }
  }

  if (buf.length > 0) {
    groups.push({
      startSeconds: curStart,
      endSeconds: curEnd,
      text: buf.join(' '),
    });
  }
  return groups;
}

export interface YouTubeExtractionResult {
  parsed: ParsedYouTubeUrl;
  title: string;
  author: string;
  durationSeconds?: number;
  extractedPages: ExtractedPage[];
  chunks: DocumentChunk[];
  preview: YoutubeVideoPreview;
}

export async function extractYouTubeDocument(
  docId: string,
  rawUrl: string,
  options?: { chunkSizeTokens?: number }
): Promise<YouTubeExtractionResult> {
  const parsed = parseYouTubeUrl(rawUrl);
  if (!parsed) {
    throw new Error('Invalid YouTube URL. Paste a valid youtube.com or youtu.be video link.');
  }

  const [oembed, androidMeta] = await Promise.all([
    fetchOEmbedMetadata(parsed.canonicalUrl),
    fetchAndroidPlayerMetadata(parsed.videoId),
  ]);

  let meta = androidMeta;
  if (!meta || !meta.captionTracks || meta.captionTracks.length === 0) {
    const watchMeta = await fetchWatchPageFallback(parsed.videoId);
    if (watchMeta) {
      meta = {
        ...watchMeta,
        title: watchMeta.title || meta?.title,
        author: watchMeta.author || meta?.author,
        shortDescription: watchMeta.shortDescription || meta?.shortDescription,
        durationSeconds: watchMeta.durationSeconds || meta?.durationSeconds,
        captionTracks:
          meta?.captionTracks && meta.captionTracks.length > 0
            ? meta.captionTracks
            : watchMeta.captionTracks,
      };
    }
  }

  const title = meta?.title || oembed?.title || `YouTube Video (${parsed.videoId})`;
  const author = meta?.author || oembed?.author_name || 'YouTube Creator';
  const channelUrl = meta?.channelUrl || oembed?.author_url;
  const thumbnailUrl = oembed?.thumbnail_url || parsed.thumbnailUrl;
  const durationSeconds = meta?.durationSeconds;
  const shortDescription = (meta?.shortDescription || '').trim();
  const keywords = meta?.keywords || [];

  // Fetch preferred timedtext captions
  let captionCues: RawCaptionCue[] = [];
  let transcriptLanguage: string | undefined;
  const chosenTrack = meta ? selectPreferredCaptionTrack(meta.captionTracks) : undefined;
  if (chosenTrack?.baseUrl) {
    try {
      const capRes = await fetch(chosenTrack.baseUrl);
      if (capRes.ok) {
        const xml = await capRes.text();
        captionCues = parseTimedTextXml(xml);
        if (captionCues.length > 0) {
          transcriptLanguage = chosenTrack.name || chosenTrack.languageCode;
        }
      }
    } catch {
      // Non-fatal; fallback to Gemini / description below
    }
  }

  // Run Gemini native video understanding when API key is configured (essential for audio/visual context & non-English translation)
  let aiOverview: string | undefined;
  const geminiSummary = await fetchGeminiVideoAnalysis(parsed.canonicalUrl, title);
  if (geminiSummary) {
    aiOverview = geminiSummary;
  }

  if (!meta?.title && !oembed?.title && captionCues.length === 0 && !aiOverview && !shortDescription) {
    throw new Error(
      `Could not retrieve metadata, captions, or video analysis for YouTube video ${parsed.videoId}. Ensure the video is public and reachable.`
    );
  }

  const docName = title;
  const segments: YoutubeSegmentPreview[] = [];
  const extractedPages: ExtractedPage[] = [];
  const chunks: DocumentChunk[] = [];
  const targetTokens = Math.max(400, Math.min(1100, options?.chunkSizeTokens || 750));

  let pageNumber = 1;

  // Segment 1: Video Metadata, Description & AI Multimodal Visual/Audio Overview
  const overviewParts: string[] = [
    `YouTube Video Title: ${title}`,
    `Channel / Author: ${author}${channelUrl ? ` (${channelUrl})` : ''}`,
    `Video URL: ${parsed.canonicalUrl}`,
  ];
  if (durationSeconds) {
    overviewParts.push(`Duration: ${formatTimestamp(durationSeconds)} (${durationSeconds} seconds)`);
  }
  if (meta?.publishDate) overviewParts.push(`Published: ${meta.publishDate}`);
  if (transcriptLanguage) overviewParts.push(`Captions Language: ${transcriptLanguage}`);
  if (keywords.length > 0) overviewParts.push(`Keywords/Tags: ${keywords.slice(0, 15).join(', ')}`);
  if (aiOverview) {
    overviewParts.push('', 'AI Video Audio & Visual Analysis:', aiOverview);
  }
  if (shortDescription) {
    overviewParts.push('', 'Video Description:', shortDescription.slice(0, 2500));
  }
  const overviewText = overviewParts.join('\n').trim();

  segments.push({
    index: pageNumber,
    startSeconds: parsed.startSeconds || 0,
    endSeconds: Math.min(durationSeconds || 60, 60),
    timestampLabel: formatTimestamp(parsed.startSeconds || 0),
    title: 'Overview & Video Metadata',
    text: overviewText,
  });
  extractedPages.push({
    pageNumber,
    pageWidth: 1280,
    pageHeight: 720,
    text: overviewText,
    charCount: overviewText.length,
    lines: [],
    captions: [],
  });
  chunks.push({
    id: `${docId}-yt-0`,
    docId,
    docName,
    pageNumber,
    pageEnd: pageNumber,
    chunkIndex: 0,
    contentType: 'text',
    chunkRole: 'body',
    sectionTitle: `Overview & Summary (00:00)`,
    figureNumber: '00:00',
    text: overviewText,
    tokenCount: estimateTokenCount(overviewText),
    charCount: overviewText.length,
    thumbUrl: thumbnailUrl,
  });
  pageNumber += 1;

  // Timestamped Transcript Segments (one page/section per ~75s window)
  const groupedCues = groupCuesIntoSegments(captionCues, 75);
  for (let i = 0; i < groupedCues.length; i++) {
    const g = groupedCues[i];
    const startLbl = formatTimestamp(g.startSeconds);
    const endLbl = formatTimestamp(g.endSeconds);
    const segTitle = `Transcript [${startLbl} – ${endLbl}]`;
    const bodyText = `YouTube Video: ${title} (${author})\nTimestamp Window: ${startLbl} to ${endLbl}\nTranscript:\n${g.text}`;

    // If a single 75s window exceeds targetTokens, split cleanly while keeping pageNumber synchronized to this timestamp segment
    const approxTokens = estimateTokenCount(bodyText);
    const pNum = pageNumber++;

    segments.push({
      index: pNum,
      startSeconds: Math.floor(g.startSeconds),
      endSeconds: Math.ceil(g.endSeconds),
      timestampLabel: startLbl,
      title: segTitle,
      text: g.text,
    });
    extractedPages.push({
      pageNumber: pNum,
      pageWidth: 1280,
      pageHeight: 720,
      text: bodyText,
      charCount: bodyText.length,
      lines: [],
      captions: [],
    });

    if (approxTokens <= targetTokens) {
      chunks.push({
        id: `${docId}-yt-${chunks.length}`,
        docId,
        docName,
        pageNumber: pNum,
        pageEnd: pNum,
        chunkIndex: chunks.length,
        contentType: 'text',
        chunkRole: 'body',
        sectionTitle: segTitle,
        figureNumber: startLbl,
        text: bodyText,
        tokenCount: approxTokens,
        charCount: bodyText.length,
        thumbUrl: thumbnailUrl,
      });
    } else {
      const words = g.text.split(/\s+/);
      let wordBuf = '';
      for (const w of words) {
        const cand = wordBuf ? `${wordBuf} ${w}` : w;
        if (estimateTokenCount(cand) > targetTokens - 80 && wordBuf) {
          const partText = `YouTube Video: ${title} (${author})\nTimestamp Window: ${startLbl} to ${endLbl}\nTranscript:\n${wordBuf}`;
          chunks.push({
            id: `${docId}-yt-${chunks.length}`,
            docId,
            docName,
            pageNumber: pNum,
            pageEnd: pNum,
            chunkIndex: chunks.length,
            contentType: 'text',
            chunkRole: 'body',
            sectionTitle: segTitle,
            figureNumber: startLbl,
            text: partText,
            tokenCount: estimateTokenCount(partText),
            charCount: partText.length,
            thumbUrl: thumbnailUrl,
          });
          wordBuf = w;
        } else {
          wordBuf = cand;
        }
      }
      if (wordBuf.trim()) {
        const partText = `YouTube Video: ${title} (${author})\nTimestamp Window: ${startLbl} to ${endLbl}\nTranscript:\n${wordBuf}`;
        chunks.push({
          id: `${docId}-yt-${chunks.length}`,
          docId,
          docName,
          pageNumber: pNum,
          pageEnd: pNum,
          chunkIndex: chunks.length,
          contentType: 'text',
          chunkRole: 'body',
          sectionTitle: segTitle,
          figureNumber: startLbl,
          text: partText,
          tokenCount: estimateTokenCount(partText),
          charCount: partText.length,
          thumbUrl: thumbnailUrl,
        });
      }
    }
  }

  const preview: YoutubeVideoPreview = {
    docId,
    videoId: parsed.videoId,
    canonicalUrl: parsed.canonicalUrl,
    embedUrl: parsed.embedUrl,
    thumbnailUrl,
    title,
    channelName: author,
    channelUrl,
    durationSeconds,
    publishDate: meta?.publishDate,
    viewCount: meta?.viewCount,
    description: shortDescription,
    aiOverview,
    transcriptLanguage,
    segments,
  };

  return {
    parsed,
    title,
    author,
    durationSeconds,
    extractedPages,
    chunks,
    preview,
  };
}
