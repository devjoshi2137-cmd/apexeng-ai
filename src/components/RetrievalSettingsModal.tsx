import React, { useState } from 'react';
import { Cpu, Globe, RotateCcw, Search, SlidersHorizontal, X } from 'lucide-react';
import type { PipelinePerformanceConfig, RetrievalConfig } from '../types';

export const DEFAULT_RETRIEVAL_CONFIG: RetrievalConfig = {
  bm25TopK: 18,
  vectorTopK: 18,
  rrfK: 60,
  bm25Weight: 1.0,
  vectorWeight: 1.2,
  rerankTopN: 6,
  enableReranker: true,
  enableWebSearch: true,
  bm25K1: 1.5,
  bm25B: 0.75,
};

export const DEFAULT_PIPELINE_CONFIG: PipelinePerformanceConfig = {
  processingMode: 'fast',
  enableTextExtraction: true,
  enableVisualDetection: true,
  enableOcr: true,
  enableVisionAnalysis: true,
  previewRenderDpi: 135,
  highResRenderDpi: 180,
  maxImageDimension: 1600,
  visionConcurrency: 2,
  maxVisionAssetsPerDoc: 20,
  chunkSizeTokens: 850,
  chunkOverlapTokens: 175,
  embeddingBatchSize: 24,
  embeddingConcurrency: 2,
  retryAttempts: 4,
  maxConcurrentJobs: 1,
};

interface RetrievalSettingsModalProps {
  config: RetrievalConfig;
  pipelineConfig: PipelinePerformanceConfig;
  onChange: (next: RetrievalConfig) => void;
  onPipelineChange: (next: PipelinePerformanceConfig) => void;
  onClose: () => void;
}

export const RetrievalSettingsModal: React.FC<RetrievalSettingsModalProps> = ({
  config,
  pipelineConfig,
  onChange,
  onPipelineChange,
  onClose,
}) => {
  const [tab, setTab] = useState<'retrieval' | 'indexing'>('indexing');

  const updateRetrievalNum = (key: keyof RetrievalConfig, val: string) => {
    const parsed = parseFloat(val);
    if (!Number.isFinite(parsed)) return;
    onChange({ ...config, [key]: parsed });
  };

  const updatePipelineNum = (key: keyof PipelinePerformanceConfig, val: string) => {
    const parsed = parseInt(val, 10);
    if (!Number.isFinite(parsed)) return;
    onPipelineChange({ ...pipelineConfig, [key]: parsed });
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-2xl rounded-2xl border border-slate-800 bg-slate-900 shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between bg-slate-950 shrink-0">
          <div className="flex items-center space-x-2">
            <SlidersHorizontal className="w-4 h-4 text-cyan-400" />
            <h3 className="text-sm font-semibold text-white">Pipeline & Retrieval Configuration</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Modal Tabs */}
        <div className="px-5 pt-3 border-b border-slate-800 bg-slate-950/60 flex space-x-2 shrink-0">
          <button
            type="button"
            onClick={() => setTab('indexing')}
            className={`px-3 py-2 text-xs font-medium border-b-2 transition-colors flex items-center space-x-1.5 ${
              tab === 'indexing'
                ? 'border-cyan-400 text-cyan-300'
                : 'border-transparent text-slate-400 hover:text-white'
            }`}
          >
            <Cpu className="w-3.5 h-3.5" />
            <span>PDF Indexing & Performance</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('retrieval')}
            className={`px-3 py-2 text-xs font-medium border-b-2 transition-colors flex items-center space-x-1.5 ${
              tab === 'retrieval'
                ? 'border-cyan-400 text-cyan-300'
                : 'border-transparent text-slate-400 hover:text-white'
            }`}
          >
            <Search className="w-3.5 h-3.5" />
            <span>Hybrid Retrieval & Reranking</span>
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-4 text-xs">
          {tab === 'indexing' ? (
            <>
              <div className="space-y-1.5">
                <span className="text-slate-300 font-medium">Processing Mode</span>
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      { id: 'fast', label: 'Fast Indexing', desc: 'Text + BM25 + vectors fast (auto-OCR if scanned)' },
                      { id: 'balanced', label: 'Balanced', desc: 'Text first, 40 visuals + OCR' },
                      { id: 'complete', label: 'Complete', desc: 'Full multimodal + all diagrams' },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() =>
                        onPipelineChange({
                          ...pipelineConfig,
                          processingMode: m.id,
                          maxVisionAssetsPerDoc: m.id === 'fast' ? 20 : m.id === 'balanced' ? 40 : 60,
                        })
                      }
                      className={`p-2.5 rounded-xl border text-left transition-all ${
                        pipelineConfig.processingMode === m.id
                          ? 'bg-cyan-950/50 border-cyan-500/60 text-white'
                          : 'bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700'
                      }`}
                    >
                      <div className="font-semibold text-[11px]">{m.label}</div>
                      <div className="text-[10px] opacity-80 mt-0.5">{m.desc}</div>
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <label className="flex items-center justify-between p-2.5 rounded-xl bg-slate-950 border border-slate-800 cursor-pointer">
                  <span className="text-slate-200 font-medium">Text-First Extraction</span>
                  <input
                    type="checkbox"
                    checked={pipelineConfig.enableTextExtraction}
                    onChange={(e) =>
                      onPipelineChange({ ...pipelineConfig, enableTextExtraction: e.target.checked })
                    }
                    className="rounded border-slate-700 bg-slate-900 text-cyan-500"
                  />
                </label>
                <label className="flex items-center justify-between p-2.5 rounded-xl bg-slate-950 border border-slate-800 cursor-pointer">
                  <span className="text-slate-200 font-medium">Visual Page Detection</span>
                  <input
                    type="checkbox"
                    checked={pipelineConfig.enableVisualDetection}
                    onChange={(e) =>
                      onPipelineChange({ ...pipelineConfig, enableVisualDetection: e.target.checked })
                    }
                    className="rounded border-slate-700 bg-slate-900 text-cyan-500"
                  />
                </label>
                <label className="flex items-center justify-between p-2.5 rounded-xl bg-slate-950 border border-slate-800 cursor-pointer">
                  <span className="text-slate-200 font-medium">Selective OCR</span>
                  <input
                    type="checkbox"
                    checked={pipelineConfig.enableOcr}
                    onChange={(e) =>
                      onPipelineChange({ ...pipelineConfig, enableOcr: e.target.checked })
                    }
                    className="rounded border-slate-700 bg-slate-900 text-cyan-500"
                  />
                </label>
                <label className="flex items-center justify-between p-2.5 rounded-xl bg-slate-950 border border-slate-800 cursor-pointer">
                  <span className="text-slate-200 font-medium">Gemini Vision Analysis</span>
                  <input
                    type="checkbox"
                    checked={pipelineConfig.enableVisionAnalysis}
                    onChange={(e) =>
                      onPipelineChange({ ...pipelineConfig, enableVisionAnalysis: e.target.checked })
                    }
                    className="rounded border-slate-700 bg-slate-900 text-cyan-500"
                  />
                </label>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                <label className="space-y-1">
                  <span className="text-slate-400">Preview DPI (72–220)</span>
                  <input
                    type="number"
                    min={72}
                    max={220}
                    value={pipelineConfig.previewRenderDpi}
                    onChange={(e) => updatePipelineNum('previewRenderDpi', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">High-Res DPI (120–300)</span>
                  <input
                    type="number"
                    min={120}
                    max={300}
                    value={pipelineConfig.highResRenderDpi}
                    onChange={(e) => updatePipelineNum('highResRenderDpi', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Max Image Dim (px)</span>
                  <input
                    type="number"
                    min={640}
                    max={2400}
                    step={100}
                    value={pipelineConfig.maxImageDimension}
                    onChange={(e) => updatePipelineNum('maxImageDimension', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Vision Concurrency (1–6)</span>
                  <input
                    type="number"
                    min={1}
                    max={6}
                    value={pipelineConfig.visionConcurrency}
                    onChange={(e) => updatePipelineNum('visionConcurrency', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Max Visuals / Doc (0=all)</span>
                  <input
                    type="number"
                    min={0}
                    max={500}
                    value={pipelineConfig.maxVisionAssetsPerDoc}
                    onChange={(e) => updatePipelineNum('maxVisionAssetsPerDoc', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Max Concurrent Jobs (1–4)</span>
                  <input
                    type="number"
                    min={1}
                    max={4}
                    value={pipelineConfig.maxConcurrentJobs}
                    onChange={(e) => updatePipelineNum('maxConcurrentJobs', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Chunk Size (tokens)</span>
                  <input
                    type="number"
                    min={200}
                    max={2000}
                    step={50}
                    value={pipelineConfig.chunkSizeTokens}
                    onChange={(e) => updatePipelineNum('chunkSizeTokens', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Chunk Overlap (tokens)</span>
                  <input
                    type="number"
                    min={0}
                    max={500}
                    step={25}
                    value={pipelineConfig.chunkOverlapTokens}
                    onChange={(e) => updatePipelineNum('chunkOverlapTokens', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Embed Batch Size (1–64)</span>
                  <input
                    type="number"
                    min={1}
                    max={64}
                    value={pipelineConfig.embeddingBatchSize}
                    onChange={(e) => updatePipelineNum('embeddingBatchSize', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Embed Concurrency (1–4)</span>
                  <input
                    type="number"
                    min={1}
                    max={4}
                    value={pipelineConfig.embeddingConcurrency}
                    onChange={(e) => updatePipelineNum('embeddingConcurrency', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Retry Attempts (0–6)</span>
                  <input
                    type="number"
                    min={0}
                    max={6}
                    value={pipelineConfig.retryAttempts}
                    onChange={(e) => updatePipelineNum('retryAttempts', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
              </div>
            </>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-1">
                  <span className="text-slate-400">BM25 Candidates (Top K)</span>
                  <input
                    type="number"
                    min={3}
                    max={50}
                    value={config.bm25TopK}
                    onChange={(e) => updateRetrievalNum('bm25TopK', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Vector Candidates (Top K)</span>
                  <input
                    type="number"
                    min={3}
                    max={50}
                    value={config.vectorTopK}
                    onChange={(e) => updateRetrievalNum('vectorTopK', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">BM25 RRF Weight</span>
                  <input
                    type="number"
                    step="0.1"
                    min={0}
                    max={5}
                    value={config.bm25Weight}
                    onChange={(e) => updateRetrievalNum('bm25Weight', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Vector RRF Weight</span>
                  <input
                    type="number"
                    step="0.1"
                    min={0}
                    max={5}
                    value={config.vectorWeight}
                    onChange={(e) => updateRetrievalNum('vectorWeight', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">BM25 k1 (Term Saturation)</span>
                  <input
                    type="number"
                    step="0.1"
                    min={0.2}
                    max={3}
                    value={config.bm25K1}
                    onChange={(e) => updateRetrievalNum('bm25K1', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">BM25 b (Length Norm)</span>
                  <input
                    type="number"
                    step="0.05"
                    min={0}
                    max={1}
                    value={config.bm25B}
                    onChange={(e) => updateRetrievalNum('bm25B', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">RRF Constant (k)</span>
                  <input
                    type="number"
                    min={1}
                    max={200}
                    value={config.rrfK}
                    onChange={(e) => updateRetrievalNum('rrfK', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Final Selected Chunks</span>
                  <input
                    type="number"
                    min={1}
                    max={15}
                    value={config.rerankTopN}
                    onChange={(e) => updateRetrievalNum('rerankTopN', e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white"
                  />
                </label>
              </div>

              <label className="flex items-center justify-between p-3 rounded-xl bg-slate-950 border border-slate-800 cursor-pointer">
                <div>
                  <div className="font-medium text-white">Dedicated Gemini Semantic Reranker</div>
                  <div className="text-[11px] text-slate-400">
                    Scores RRF candidates jointly for technical relevance before answer synthesis.
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={config.enableReranker}
                  onChange={(e) => onChange({ ...config, enableReranker: e.target.checked })}
                  className="rounded border-slate-700 bg-slate-900 text-amber-500"
                />
              </label>

              <label className="flex items-center justify-between p-3 rounded-xl bg-slate-950 border border-slate-800 cursor-pointer">
                <div className="flex items-start space-x-2.5 pr-3">
                  <Globe className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-medium text-white">Auto-Search Google for Extra Context</div>
                    <div className="text-[11px] text-slate-400">
                      Automatically retrieves external datasheet specs, tolerances, and engineering context from Google alongside your PDF or schematic citations.
                    </div>
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={config.enableWebSearch ?? true}
                  onChange={(e) => onChange({ ...config, enableWebSearch: e.target.checked })}
                  className="rounded border-slate-700 bg-slate-900 text-emerald-500"
                />
              </label>
            </>
          )}
        </div>

        <div className="px-5 py-3 border-t border-slate-800 bg-slate-950 flex items-center justify-between shrink-0">
          <button
            type="button"
            onClick={() => {
              onChange(DEFAULT_RETRIEVAL_CONFIG);
              onPipelineChange(DEFAULT_PIPELINE_CONFIG);
            }}
            className="text-xs text-slate-400 hover:text-white flex items-center space-x-1"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Reset Defaults</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg btn-amber-copper text-xs font-semibold"
          >
            Apply Settings
          </button>
        </div>
      </div>
    </div>
  );
};
