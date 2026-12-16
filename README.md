# ApexEng AI — Engineering Document Intelligence (Hybrid RAG)

ApexEng AI is an Engineering Document Intelligence platform built with React 19, TypeScript, Vite, Tailwind CSS, Express.js, Google Gemini API, Mozilla PDF.js, Okapi BM25, and Qdrant Vector Database.

## Architecture Overview

1. **Real PDF Extraction & Scanned-PDF Detection (`server/pdfExtractor.ts`)**:
   - Uses `pdfjs-dist` in Node.js to extract page-by-page text with `(x, y)` coordinate reconstruction to preserve engineering tables and paragraphs.
   - Detects image-only/scanned PDFs (`ocrRequired: true`) and reports an explicit OCR-required status instead of faking text.
2. **Overlapping Token-Aware Chunking (`server/chunker.ts`)**:
   - Chunks extracted text into 800–1,000 token segments (default `850`) with 150–200 token overlap (default `175`), preserving exact `pageNumber` and `pageEnd` metadata.
3. **True Okapi BM25 Lexical Retrieval (`server/bm25.ts`)**:
   - Engineering-aware tokenization (preserves material grades like `SS-316L`, `6061-T6`, `ASTM A516`, decimal ratings, and separates attached units like `350MPa`), stop-word filtering, TF, DF, non-negative IDF, document length normalization (`k1=1.5`, `b=0.75`), and persistent inverted index storage.
4. **Gemini Embeddings (`server/embeddings.ts`)**:
   - Batch embedding generation (`RETRIEVAL_DOCUMENT` / `RETRIEVAL_QUERY`) via `@google/genai` using consistent model and dimensions (`gemini-embedding-001`, `768d` default), response validation, and exponential backoff for rate limits.
5. **Qdrant Persistent Vector Database (`server/qdrant.ts`)**:
   - Cosine similarity search, deterministic UUID point IDs to prevent duplicate indexing, `docId` payload filtering, and vector cleanup on document deletion.
6. **Hybrid Retrieval, RRF Fusion & Dedicated Semantic Reranker (`server/ragPipeline.ts`)**:
   - Runs BM25 + Qdrant vector retrieval in parallel, fuses candidates with Reciprocal Rank Fusion (RRF), deduplicates chunks, applies a dedicated Gemini semantic cross-encoder-style reranker, and synthesizes grounded answers with clickable page-level citations and full pipeline diagnostics.
7. **Integrated PDF Viewer (`src/components/PdfViewer.tsx`)**:
   - Client-side PDF.js canvas rendering with HiDPI scaling, auto-fit width, zoom controls, page navigation, download button, and jump-to-page from RAG citations inside a fixed `100vh` layout.

---

## Local Setup Instructions

### Prerequisites
- **Node.js** `>= 22`
- **Docker Desktop** (for local Qdrant) or a **Qdrant Cloud** cluster
- **Google Gemini API Key**

### 1. Install Dependencies
```bash
npm install
```

### 2. Start Qdrant Vector Database
**Option A: Local Qdrant via Docker Compose**
```bash
docker compose up -d
```
Verify Qdrant is healthy at `http://localhost:6333/readyz`.

**Option B: Qdrant Cloud**
1. Create a free or production cluster at https://cloud.qdrant.io.
2. Copy your cluster endpoint URL (e.g. `https://xxxx.aws.cloud.qdrant.io:6333`) and API key.

### 3. Configure Environment Variables
Copy `.env.example` to `.env` (or `.env.local`) and fill in your server-side credentials:
```bash
cp .env.example .env
```
Required variables:
- `GEMINI_API_KEY`: Your Google Gemini API key (kept strictly server-side).
- `QDRANT_URL`: `http://localhost:6333` for local Docker, or your Qdrant Cloud URL.
- `QDRANT_API_KEY`: Leave empty for local Docker; set for Qdrant Cloud.

### 4. Run in Development Mode
```bash
npm run dev
```
Open `http://localhost:3000`.

### 5. Build & Run in Production Mode
```bash
npm run lint
npm run build
NODE_ENV=production npm start
```

---

## Production Deployment Notes

- **Persistent Storage (`DATA_DIR`)**: Uploaded PDFs, document metadata, chunks, and the BM25 index are stored under `DATA_DIR` (defaults to `./data`). In containerized or Cloud Run deployments, do **not** rely on ephemeral container filesystems: mount a persistent volume (e.g. Cloud Storage FUSE / Persistent Disk) to `DATA_DIR` and configure `QDRANT_URL` + `QDRANT_API_KEY` pointing to managed Qdrant Cloud.
- **Security**: Keep `GEMINI_API_KEY` and `QDRANT_API_KEY` in server-side environment secrets only; they are never bundled into the Vite frontend.
