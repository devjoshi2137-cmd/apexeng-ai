import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const PLACEHOLDER_KEY_RE =
  /^MY_GEMINI_API_KEY$|^YOUR_GEMINI_API_KEY$|^YOUR_ACTUAL_GEMINI_API_KEY$|^YOUR_REAL_GEMINI_API_KEY$/i;

export function cleanApiKey(raw: string | undefined): string {
  const trimmed = (raw || '').trim().replace(/^["']|["']$/g, '').trim();
  if (!trimmed || PLACEHOLDER_KEY_RE.test(trimmed)) {
    return '';
  }
  return trimmed;
}

function resolveProjectRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let cursor = here;
  for (let i = 0; i < 5; i++) {
    if (fs.existsSync(path.join(cursor, 'package.json'))) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return process.cwd();
}

export const PROJECT_ROOT = resolveProjectRoot();

// Capture genuine OS/shell environment variables passed at process launch (non-empty)
const INITIAL_SHELL_KEYS = new Set<string>(
  Object.keys(process.env).filter((k) => {
    const val = process.env[k];
    if (typeof val !== 'string' || !val.trim()) return false;
    if (k === 'GEMINI_API_KEY' && !cleanApiKey(val)) return false;
    return true;
  })
);

export interface EnvFileCheck {
  path: string;
  label: string;
  exists: boolean;
  loaded: boolean;
  keyCount: number;
  hasGeminiKey: boolean;
  hasNonEmptyGeminiKey: boolean;
}

export interface BackendEnvStatus {
  projectRoot: string;
  cwd: string;
  envLoadedCorrectly: boolean;
  envFilesChecked: EnvFileCheck[];
  envFilesLoaded: string[];
  geminiKeyPresent: boolean;
  geminiKeyNonEmpty: boolean;
  geminiKeySource: 'process_env' | '.env.local' | '.env' | 'missing';
  pineconeKeyPresent: boolean;
  pineconeKeyLooksLikeUrl: boolean;
  pineconeKeySource: 'process_env' | '.env.local' | '.env' | 'missing';
  recommendedEnvFile: string;
  loadedAt: string;
}

function parseEnvFileSafe(filePath: string): Record<string, string> {
  const buf = fs.readFileSync(filePath);
  let raw: string;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    // Handle UTF-16LE files created by Windows PowerShell redirection (`>` / `Out-File`)
    raw = buf.slice(2).toString('utf16le');
  } else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // Handle UTF-16BE
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1];
      swapped[i - 1] = buf[i];
    }
    raw = swapped.toString('utf16le');
  } else {
    raw = buf.toString('utf-8');
    if (raw.charCodeAt(0) === 0xfeff) {
      raw = raw.slice(1);
    }
  }
  return dotenv.parse(raw);
}

let latestEnvStatus: BackendEnvStatus | null = null;
const envReloadListeners = new Set<() => void>();

export function onEnvReloaded(listener: () => void): void {
  envReloadListeners.add(listener);
}

export function loadBackendEnv(): BackendEnvStatus {
  const cwd = process.cwd();
  const rootDirs: string[] = [PROJECT_ROOT];
  if (path.resolve(cwd) !== path.resolve(PROJECT_ROOT)) {
    rootDirs.push(cwd);
  }

  const candidateSpecs: Array<{ dir: string; file: '.env' | '.env.local'; isOverride: boolean }> = [];
  for (const dir of rootDirs) {
    candidateSpecs.push({ dir, file: '.env', isOverride: false });
    candidateSpecs.push({ dir, file: '.env.local', isOverride: true });
  }

  const checked: EnvFileCheck[] = [];
  const loadedNames: string[] = [];
  let keySource: BackendEnvStatus['geminiKeySource'] = INITIAL_SHELL_KEYS.has('GEMINI_API_KEY')
    ? 'process_env'
    : 'missing';
  let sawGeminiKeyDecl = INITIAL_SHELL_KEYS.has('GEMINI_API_KEY');
  let pineconeKeySource: BackendEnvStatus['pineconeKeySource'] = INITIAL_SHELL_KEYS.has('PINECONE_API_KEY')
    ? 'process_env'
    : 'missing';

  // If process.env had an empty/placeholder GEMINI_API_KEY, clear it before reading files
  if (!INITIAL_SHELL_KEYS.has('GEMINI_API_KEY') && process.env.GEMINI_API_KEY !== undefined) {
    if (!cleanApiKey(process.env.GEMINI_API_KEY)) {
      delete process.env.GEMINI_API_KEY;
    }
  }

  for (const spec of candidateSpecs) {
    const fullPath = path.join(spec.dir, spec.file);
    const label =
      path.resolve(spec.dir) === path.resolve(PROJECT_ROOT)
        ? spec.file
        : `${spec.dir}/${spec.file}`;

    if (!fs.existsSync(fullPath)) {
      checked.push({
        path: fullPath,
        label,
        exists: false,
        loaded: false,
        keyCount: 0,
        hasGeminiKey: false,
        hasNonEmptyGeminiKey: false,
      });
      continue;
    }

    try {
      const parsed = parseEnvFileSafe(fullPath);
      const keys = Object.keys(parsed);
      const rawGemini = parsed.GEMINI_API_KEY;
      const cleanedGemini = cleanApiKey(rawGemini);
      if (rawGemini !== undefined) {
        sawGeminiKeyDecl = true;
      }

      for (const [k, v] of Object.entries(parsed)) {
        // Explicit shell OS vars take precedence over .env, while .env.local overrides .env (and fills missing shell vars)
        if (INITIAL_SHELL_KEYS.has(k) && !spec.isOverride) continue;
        if (k === 'GEMINI_API_KEY') {
          if (cleanedGemini) {
            process.env.GEMINI_API_KEY = cleanedGemini;
            keySource = spec.file;
          } else if (spec.isOverride && !INITIAL_SHELL_KEYS.has(k)) {
            delete process.env.GEMINI_API_KEY;
          }
        } else if (k === 'PINECONE_API_KEY') {
          const cleanedPc = v.trim().replace(/^["']|["']$/g, '').trim();
          if (cleanedPc && (spec.isOverride || !process.env.PINECONE_API_KEY)) {
            process.env.PINECONE_API_KEY = cleanedPc;
            pineconeKeySource = spec.file;
          } else if (spec.isOverride && !INITIAL_SHELL_KEYS.has(k) && !cleanedPc) {
            delete process.env.PINECONE_API_KEY;
          }
        } else if (spec.isOverride || process.env[k] === undefined || process.env[k] === '') {
          process.env[k] = v;
        }
      }

      loadedNames.push(label);
      checked.push({
        path: fullPath,
        label,
        exists: true,
        loaded: true,
        keyCount: keys.length,
        hasGeminiKey: rawGemini !== undefined,
        hasNonEmptyGeminiKey: Boolean(cleanedGemini),
      });
    } catch (err) {
      console.error(`[Env] Failed reading ${fullPath}:`, err);
      checked.push({
        path: fullPath,
        label,
        exists: true,
        loaded: false,
        keyCount: 0,
        hasGeminiKey: false,
        hasNonEmptyGeminiKey: false,
      });
    }
  }

  const finalCleanedKey = cleanApiKey(process.env.GEMINI_API_KEY);
  if (finalCleanedKey && keySource === 'missing') {
    keySource = 'process_env';
  }

  const rawPineconeKey = (process.env.PINECONE_API_KEY || '').trim().replace(/^["']|["']$/g, '').trim();
  const pineconeKeyLooksLikeUrl = /^https?:\/\//i.test(rawPineconeKey);
  if (rawPineconeKey && pineconeKeySource === 'missing') {
    pineconeKeySource = 'process_env';
  }

  latestEnvStatus = {
    projectRoot: PROJECT_ROOT,
    cwd,
    envLoadedCorrectly: true,
    envFilesChecked: checked,
    envFilesLoaded: loadedNames,
    geminiKeyPresent: Boolean(finalCleanedKey) || sawGeminiKeyDecl,
    geminiKeyNonEmpty: Boolean(finalCleanedKey),
    geminiKeySource: finalCleanedKey ? keySource : 'missing',
    pineconeKeyPresent: Boolean(rawPineconeKey),
    pineconeKeyLooksLikeUrl,
    pineconeKeySource: rawPineconeKey ? pineconeKeySource : 'missing',
    recommendedEnvFile: path.join(PROJECT_ROOT, '.env.local'),
    loadedAt: new Date().toISOString(),
  };

  for (const listener of envReloadListeners) {
    try {
      listener();
    } catch {
      // ignore listener errors
    }
  }

  return latestEnvStatus;
}

export function getBackendEnvStatus(): BackendEnvStatus {
  return latestEnvStatus || loadBackendEnv();
}

export function saveGeminiApiKeyToEnvLocal(rawKey: string): BackendEnvStatus {
  const cleaned = cleanApiKey(rawKey);
  if (!cleaned) {
    throw new Error('Please provide a valid non-empty GEMINI_API_KEY.');
  }
  const envLocalPath = path.join(PROJECT_ROOT, '.env.local');
  let existingLines: string[] = [];
  if (fs.existsSync(envLocalPath)) {
    const buf = fs.readFileSync(envLocalPath);
    let content: string;
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
      content = buf.slice(2).toString('utf16le');
    } else {
      content = buf.toString('utf-8');
      if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
    }
    existingLines = content
      .split(/\r?\n/)
      .filter((line) => !/^\s*GEMINI_API_KEY\s*=/.test(line));
    while (existingLines.length > 0 && existingLines[existingLines.length - 1] === '') {
      existingLines.pop();
    }
  }
  existingLines.push(`GEMINI_API_KEY="${cleaned}"`);
  fs.writeFileSync(envLocalPath, existingLines.join('\n') + '\n', 'utf-8');
  return loadBackendEnv();
}

export function saveQdrantConfigToEnvLocal(params: {
  url: string;
  apiKey?: string;
  collection?: string;
}): BackendEnvStatus {
  const cleanedUrl = params.url.trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '').trim();
  if (!cleanedUrl || !/^https?:\/\//i.test(cleanedUrl)) {
    throw new Error('Please provide a valid http:// or https:// Qdrant URL.');
  }
  const cleanedApiKey = (params.apiKey || '').trim().replace(/^["']|["']$/g, '').trim();
  const cleanedCollection = (params.collection || '').trim().replace(/^["']|["']$/g, '').trim();

  const envLocalPath = path.join(PROJECT_ROOT, '.env.local');
  let existingLines: string[] = [];
  if (fs.existsSync(envLocalPath)) {
    const buf = fs.readFileSync(envLocalPath);
    let content: string;
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
      content = buf.slice(2).toString('utf16le');
    } else {
      content = buf.toString('utf-8');
      if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
    }
    existingLines = content
      .split(/\r?\n/)
      .filter((line) => !/^\s*QDRANT_(?:URL|API_KEY|COLLECTION)\s*=/.test(line));
    while (existingLines.length > 0 && existingLines[existingLines.length - 1] === '') {
      existingLines.pop();
    }
  }
  existingLines.push(`QDRANT_URL="${cleanedUrl}"`);
  if (cleanedApiKey) {
    existingLines.push(`QDRANT_API_KEY="${cleanedApiKey}"`);
  }
  if (cleanedCollection) {
    existingLines.push(`QDRANT_COLLECTION="${cleanedCollection}"`);
  }
  fs.writeFileSync(envLocalPath, existingLines.join('\n') + '\n', 'utf-8');
  return loadBackendEnv();
}

export function savePineconeConfigToEnvLocal(params: {
  apiKey?: string;
  indexName?: string;
  host?: string;
  namespace?: string;
}): BackendEnvStatus {
  const cleanedApiKey = (params.apiKey || '').trim().replace(/^["']|["']$/g, '').trim();
  if (cleanedApiKey && /^https?:\/\//i.test(cleanedApiKey)) {
    throw new Error(
      'That looks like a Pinecone Host URL (https://...), not a Pinecone API key (pcsk_...). Paste the URL into Host and your pcsk_... secret into API Key.'
    );
  }
  const cleanedIndexName = (params.indexName || 'apexeng-gemini').trim().replace(/^["']|["']$/g, '').trim();
  if (!cleanedIndexName) {
    throw new Error('PINECONE_INDEX_NAME is required (e.g., apexeng-gemini).');
  }
  const cleanedHost = (params.host || '').trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '').trim();
  if (cleanedHost && !/^https?:\/\//i.test(cleanedHost)) {
    throw new Error('Please provide a valid https:// Pinecone Index Host URL.');
  }
  const cleanedNamespace = (params.namespace || '').trim().replace(/^["']|["']$/g, '').trim();

  const envLocalPath = path.join(PROJECT_ROOT, '.env.local');
  let existingLines: string[] = [];
  if (fs.existsSync(envLocalPath)) {
    const buf = fs.readFileSync(envLocalPath);
    let content: string;
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
      content = buf.slice(2).toString('utf16le');
    } else {
      content = buf.toString('utf-8');
      if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
    }
    existingLines = content
      .split(/\r?\n/)
      .filter((line) => {
        if (!cleanedApiKey && /^\s*PINECONE_API_KEY\s*=/.test(line)) return true;
        return !/^\s*(?:PINECONE_(?:API_KEY|INDEX_NAME|HOST|NAMESPACE)|VECTOR_DB_PROVIDER)\s*=/.test(line);
      });
    while (existingLines.length > 0 && existingLines[existingLines.length - 1] === '') {
      existingLines.pop();
    }
  }
  existingLines.push(`VECTOR_DB_PROVIDER="pinecone"`);
  if (cleanedApiKey) {
    existingLines.push(`PINECONE_API_KEY="${cleanedApiKey}"`);
  }
  existingLines.push(`PINECONE_INDEX_NAME="${cleanedIndexName}"`);
  if (cleanedHost) {
    existingLines.push(`PINECONE_HOST="${cleanedHost}"`);
  }
  if (cleanedNamespace) {
    existingLines.push(`PINECONE_NAMESPACE="${cleanedNamespace}"`);
  }
  fs.writeFileSync(envLocalPath, existingLines.join('\n') + '\n', 'utf-8');
  return loadBackendEnv();
}

// Run immediately as soon as server/env.ts is imported at the top of server.ts
loadBackendEnv();
