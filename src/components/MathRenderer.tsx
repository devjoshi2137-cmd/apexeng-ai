import React from 'react';
import katex from 'katex';

const UNICODE_TO_LATEX: Array<[RegExp, string]> = [
  [/Δ/g, '\\Delta '],
  [/∆/g, '\\Delta '],
  [/∇/g, '\\nabla '],
  [/∂/g, '\\partial '],
  [/σ/g, '\\sigma '],
  [/α/g, '\\alpha '],
  [/β/g, '\\beta '],
  [/γ/g, '\\gamma '],
  [/ε/g, '\\varepsilon '],
  [/θ/g, '\\theta '],
  [/λ/g, '\\lambda '],
  [/μ/g, '\\mu '],
  [/ν/g, '\\nu '],
  [/ρ/g, '\\rho '],
  [/τ/g, '\\tau '],
  [/φ/g, '\\phi '],
  [/ω/g, '\\omega '],
  [/Ω/g, '\\Omega '],
  [/∞/g, '\\infty '],
  [/≡/g, '\\equiv '],
  [/≈|≃|∼=/g, '\\approx '],
  [/≤/g, '\\le '],
  [/≥/g, '\\ge '],
  [/≠/g, '\\neq '],
  [/±/g, '\\pm '],
  [/·/g, '\\cdot '],
  [/×/g, '\\times '],
  [/→/g, '\\to '],
  [/∝/g, '\\propto '],
  [/²/g, '^2'],
  [/³/g, '^3'],
  [/⁴/g, '^4'],
];

function cleanLatexTextMacros(s: string): string {
  return s
    .replace(/\\textquotedblleft\b/g, '“')
    .replace(/\\textquotedblright\b/g, '”')
    .replace(/\\textquoteleft\b/g, '‘')
    .replace(/\\textquoteright\b/g, '’')
    .replace(/\\textendash\b/g, '–')
    .replace(/\\textemdash\b/g, '—');
}

function repairCorruptedLatex(raw: string): string {
  if (!raw) return raw;
  let s = cleanLatexTextMacros(raw);
  // Restore JSON-escaped ASCII control chars when Gemini writes single-backslash LaTeX (\t, \r, \n, \b, \f) inside JSON
  s = s
    .replace(/\t(ext(?:bf|it|rm|tt)?|imes|heta|au|o|an|riangle|op|ilde)\b/g, '\\t$1')
    .replace(/\t(ext\{)/g, '\\t$1')
    .replace(/\f(rac|orall)\b/g, '\\f$1')
    .replace(/\x08(eta|ar|egin|inom|oldsymbol|f)\b/g, '\\b$1')
    .replace(/\r(ho|ightarrow|lap|aise)\b/g, '\\r$1')
    .replace(/\n(abla|eq|u|ot)\b/g, '\\n$1');

  // Strip / convert legacy raw TeX overlap positioning hacks like \rlap{\raise4ex\rlap{\not}{\raise-4ex{>}}}
  s = s
    .replace(/\\?r?lap\{?\\?r?aise[^\n$]*?\{\\?n?ot\}[^\n$]*?(?:\[?>\]?|\{>\})\}?/g, ' \\ll ')
    .replace(/\\?r?lap\{?\\?r?aise[^\n$]*?\{\\?n?ot\}[^\n$]*?(?:\[?<\]?|\{<\})\}?/g, ' \\gg ')
    .replace(/\\?r?lap\{([^}]*)\}/g, '$1')
    .replace(/\\?l?lap\{([^}]*)\}/g, '$1')
    .replace(/\\?(?:r?aise|l?ower)-?\d*(?:\.\d+)?(?:ex|pt|em|px)?/g, '')
    .replace(/(?:\\(?:rlap|llap|not)|(?:\b|^)(?:rlap|llap))\b/g, '');

  // Repair orphaned "ext{...}" / "ext..." caused when "\t" was already stripped by an upstream parser
  s = s
    .replace(/(^|[\s\d_(,{=+\-*/])ext\{([A-Za-z0-9_.,\-\s]+)\}/g, '$1\\mathrm{$2}')
    .replace(/(^|[\s\d_(,{=+\-*/])ext(ohm|ohms|Hz|kHz|MHz|kV|mV|mA|uF|nF|pF|V|A|W|kW|MW|s|ms)\b/gi, '$1\\mathrm{$2}')
    .replace(/([A-Za-z])_?ext(inf|infty)\b/g, '$1_{\\infty}')
    .replace(/([A-Za-z])_?ext(min|max|in|out|amb|gas|fluid|body)\b/g, '$1_{\\mathrm{$2}}')
    .replace(/(^|[\s_(,{=])ext([A-Z][A-Za-z0-9]*)\b/g, '$1\\mathrm{$2}');

  return s.replace(/\s{2,}/g, ' ').trim();
}

function replaceUnicodeSymbols(input: string): string {
  let out = repairCorruptedLatex(input);
  for (const [re, rep] of UNICODE_TO_LATEX) {
    out = out.replace(re, rep);
  }
  // Combining over-dot or vector arrow
  out = out.replace(/([A-Za-z])\u0307|([A-Za-z])˙/g, (_, a, b) => `\\dot{${a || b}}`);
  out = out.replace(/([A-Za-z])\u20d7/g, (_, a) => `\\vec{${a}}`);
  return out;
}

/**
 * Converts plain/Unicode engineering equations (e.g. "Q = ΔT / Rt") into clean KaTeX LaTeX,
 * while preserving strings that already use LaTeX commands.
 */
export function normalizeEngineeringEquationToLatex(rawFormula: string): string {
  let s = (rawFormula || '').trim();
  // Strip outer $...$ or $$...$$ or \[...\] delimiters if passed whole
  s = s
    .replace(/^\$\$([\s\S]*)\$\$$/, '$1')
    .replace(/^\$([\s\S]*)\$$/, '$1')
    .replace(/^\\\[([\s\S]*)\\\]$/, '$1')
    .replace(/^\\\(([\s\S]*)\\\)$/, '$1')
    .trim();

  s = replaceUnicodeSymbols(s);

  // Extract trailing bracketed engineering units like [W/m^2] or [W/(m·K)] so fraction rewrite doesn't break units
  let unitsSuffix = '';
  const unitsMatch = s.match(/\s*(\[[A-Za-z0-9\s\\/*^().·\-]+\])\s*$/);
  if (unitsMatch) {
    unitsSuffix = `\\;\\mathrm{${unitsMatch[1].replace(/\\cdot\s*/g, '\\cdot ')}}`;
    s = s.slice(0, unitsMatch.index).trim();
  }

  const alreadyHasLatexFraction = /\\frac\s*\{/.test(s);

  // Normalize multiplication '*' between symbols to subtle spacing or cdot
  s = s.replace(/\s*\*\s*/g, ' \\cdot ');

  // Normalize superscripts with parens: Re^(1/2) -> Re^{1/2}
  s = s.replace(/\^\(([^()]+)\)/g, '^{$1}');

  if (!alreadyHasLatexFraction) {
    // Convert parenthesized numerator/denominator ratios like "(dT / dx)" or "(\partial T / \partial t)" -> "\frac{dT}{dx}"
    s = s.replace(
      /\(\s*([^()=/]+?)\s*\/\s*([^()=/]+?)\s*\)/g,
      (_, num, den) => `\\frac{${num.trim()}}{${den.trim()}}`
    );

    // Convert simple top-level ratio on RHS of "=" or "≡" like "Q = \Delta T / R_t" -> "Q = \frac{\Delta T}{R_t}"
    const eqIdx = s.search(/(?:=|\\equiv)/);
    if (eqIdx !== -1) {
      const opMatch = s.slice(eqIdx).match(/^(=|\\equiv)\s*/);
      const op = opMatch ? opMatch[1] : '=';
      const lhs = s.slice(0, eqIdx).trim();
      let rhs = s.slice(eqIdx + (opMatch ? opMatch[0].length : 1)).trim();
      // Single clean slash on RHS (no + or - outside parentheses) -> fraction bar
      const slashParts = rhs.split(/\s*\/\s*/);
      if (slashParts.length === 2 && !/[+=]/.test(rhs)) {
        const cleanNum = slashParts[0].replace(/^\((.*)\)$/, '$1').trim();
        const cleanDen = slashParts[1].replace(/^\((.*)\)$/, '$1').trim();
        rhs = `\\frac{${cleanNum}}{${cleanDen}}`;
      }
      s = `${lhs} ${op} ${rhs}`;
    } else {
      // Standalone ratio without '='
      const slashParts = s.split(/\s*\/\s*/);
      if (slashParts.length === 2 && !/[+=]/.test(s)) {
        const cleanNum = slashParts[0].replace(/^\((.*)\)$/, '$1').trim();
        const cleanDen = slashParts[1].replace(/^\((.*)\)$/, '$1').trim();
        s = `\\frac{${cleanNum}}{${cleanDen}}`;
      }
    }
  }

  // Common engineering subscript conventions when written without "_"
  s = s
    .replace(/\bRt\b/g, 'R_t')
    .replace(/\bRth\b/g, 'R_{th}')
    .replace(/\bTbody\b/g, 'T_{\\text{body}}')
    .replace(/\bTw\b/g, 'T_w')
    .replace(/\bTs\b/g, 'T_s')
    .replace(/\bTm\b/g, 'T_m')
    .replace(/\bT\\infty\s*/g, 'T_\\infty ')
    .replace(/\beb\b/g, 'e_b')
    .replace(/\bNuL\b/g, 'Nu_L')
    .replace(/\bcv\b/g, 'c_v')
    .replace(/\bcp\b/g, 'c_p')
    .replace(/\bqx\b/g, 'q_x')
    .replace(/\bqy\b/g, 'q_y')
    .replace(/\bqz\b/g, 'q_z')
    .replace(/\bQnet\b/g, 'Q_{\\text{net}}')
    .replace(/\b([A-Za-z])(\d)\b/g, '$1_$2');

  return `${s}${unitsSuffix}`.trim();
}

function formatPlainMathFallback(latex: string): string {
  const escaped = latex
    .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '($1)/($2)')
    .replace(/\\(?:text|mathrm|mathbf)\{([^{}]+)\}/g, '$1')
    .replace(/\\infty\b/g, '∞')
    .replace(/\\Delta\b/g, 'Δ')
    .replace(/\\nabla\b/g, '∇')
    .replace(/\\partial\b/g, '∂')
    .replace(/\\sigma\b/g, 'σ')
    .replace(/\\alpha\b/g, 'α')
    .replace(/\\beta\b/g, 'β')
    .replace(/\\tau\b/g, 'τ')
    .replace(/\\theta\b/g, 'θ')
    .replace(/\\rho\b/g, 'ρ')
    .replace(/\\ll\b/g, '≪')
    .replace(/\\gg\b/g, '≫')
    .replace(/\\le\b/g, '≤')
    .replace(/\\ge\b/g, '≥')
    .replace(/\\approx\b/g, '≈')
    .replace(/\\equiv\b/g, '≡')
    .replace(/\\neq\b/g, '≠')
    .replace(/\\cdot\b/g, '·')
    .replace(/\\times\b/g, '×')
    .replace(/\\to\b/g, '→')
    .replace(/[{}]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return `<span class="font-mono text-amber-200">${escaped}</span>`;
}

export function renderKatexHtml(latex: string, displayMode: boolean): string {
  const clean = repairCorruptedLatex(latex);
  try {
    return katex.renderToString(clean, {
      displayMode,
      throwOnError: true,
      strict: false,
      output: 'html',
    });
  } catch {
    return formatPlainMathFallback(clean);
  }
}

/**
 * Renders inline Markdown (**bold**, *italic*, `code`) AND inline/display LaTeX ($...$, $$...$$, \(...\), \[...\]).
 */
export function renderInlineWithMath(segment: string): React.ReactNode {
  if (!segment) return segment;

  // Match $$...$$, \[...\], \(...\), inline $...$ (including number-first KaTeX like "$8.55 \text{ V}$", "$123.3^{\circ}\text{C}$", and "$1 / (hA)$" while avoiding currency like "$100.00 and $25.00" or "$10.50-$25.00"), **...**, *...*, `...`
  const tokenRegex =
    /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$\s*\d[\d,]*(?:\.\d+)?(?:[^\n$]*?(?:[\\^_=×·°]|\/\s*\())[^\n$]{0,80}?\$|\$(?!\s*[\d,]+(?:\.\d+)?(?:\s|[-,;)\]]|\.(?:\s|$)|$))[^\n$]{1,140}?\$|\*\*[^*]+\*\*|\*[^*\n]+?\*|`[^`]+`)/g;

  const parts = segment.split(tokenRegex);
  return parts.map((part, idx) => {
    if (!part) return null;

    if (
      (part.startsWith('$$') && part.endsWith('$$') && part.length > 4) ||
      (part.startsWith('\\[') && part.endsWith('\\]') && part.length > 4)
    ) {
      const inner = replaceUnicodeSymbols(part.slice(2, -2).trim());
      return (
        <span
          key={idx}
          className="inline-block my-1 align-middle"
          dangerouslySetInnerHTML={{ __html: renderKatexHtml(inner, false) }}
        />
      );
    }

    if (
      (part.startsWith('$') && part.endsWith('$') && part.length > 2) ||
      (part.startsWith('\\(') && part.endsWith('\\)') && part.length > 4)
    ) {
      const rawInner = part.startsWith('\\(') ? part.slice(2, -2) : part.slice(1, -1);
      // Guard against accidentally paired distant prose delimiters or currency amounts like "$25.50, total $"
      const proseWords = (rawInner.match(/\b[a-z]{4,}\b/g) || []).filter(
        (w) => !/^(?:frac|sqrt|cdot|times|delta|partial|nabla|sigma|alpha|beta|gamma|rho|theta|infty|mathrm|text|body|slab|left|right)$/.test(w)
      );
      const looksLikeCurrencySpan =
        part.startsWith('$') &&
        /^\s*\d[\d,]*(?:\.\d{1,4})?(?:\s*$|[\s,;.)])/.test(rawInner) &&
        !/[\\^_=]/.test(rawInner) &&
        !/\/\s*\(/.test(rawInner);
      if (
        looksLikeCurrencySpan ||
        (proseWords.length > 5 && !/\\(?:frac|partial|nabla|Delta|sigma|alpha|rho|cdot|mathrm)/.test(rawInner))
      ) {
        return cleanLatexTextMacros(part)
      .replace(/([\dA-Za-z]\s*)[\u0326\u2126]/g, '$1\u03A9')
      .replace(/\\boldsymbol\{([^}]+)\}/g, '$1')
      .replace(/\\boldsymbol\s*/g, '')
      .replace(/\\Omega\b/g, '\u03A9')
      .replace(/\\omega\b/g, '\u03C9')
      .replace(/\\mu\b/g, '\u00B5')
      .replace(/\\Delta\b/g, '\u0394')
      .replace(/\\pm\b/g, '\u00B1')
      .replace(/\\approx\b/g, '\u2248')
      .replace(/\\times\b/g, '\u00D7')
      .replace(/\\cdot\b/g, '\u00B7');
      }
      const inner = replaceUnicodeSymbols(rawInner.trim());
      return (
        <span
          key={idx}
          className="inline-block align-baseline text-amber-200"
          dangerouslySetInnerHTML={{ __html: renderKatexHtml(inner, false) }}
        />
      );
    }

    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-white">
          {renderInlineWithMath(part.slice(2, -2))}
        </strong>
      );
    }

    if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
      return (
        <em key={idx} className="italic text-slate-300">
          {renderInlineWithMath(part.slice(1, -1))}
        </em>
      );
    }

    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code
          key={idx}
          className="px-1.5 py-0.5 rounded bg-slate-800/90 text-amber-300 font-mono text-[12px] border border-slate-700/70"
        >
          {part.slice(1, -1)}
        </code>
      );
    }

    return cleanLatexTextMacros(part)
      .replace(/([\dA-Za-z]\s*)[\u0326\u2126]/g, '$1\u03A9')
      .replace(/\\boldsymbol\{([^}]+)\}/g, '$1')
      .replace(/\\boldsymbol\s*/g, '')
      .replace(/\\Omega\b/g, '\u03A9')
      .replace(/\\omega\b/g, '\u03C9')
      .replace(/\\mu\b/g, '\u00B5')
      .replace(/\\Delta\b/g, '\u0394')
      .replace(/\\pm\b/g, '\u00B1')
      .replace(/\\approx\b/g, '\u2248')
      .replace(/\\times\b/g, '\u00D7')
      .replace(/\\cdot\b/g, '\u00B7');
  });
}

export const MathBlock: React.FC<{ latex: string }> = ({ latex }) => {
  const cleaned = replaceUnicodeSymbols(
    latex
      .replace(/^\$\$([\s\S]*)\$\$$/, '$1')
      .replace(/^\\\[([\s\S]*)\\\]$/, '$1')
      .trim()
  );
  const html = renderKatexHtml(cleaned, true);
  return (
    <div
      className="my-2 px-3 py-2.5 rounded-xl katex-equation-card border overflow-x-auto"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
};

export const EquationFormulaView: React.FC<{ formula: string }> = ({ formula }) => {
  const latex = normalizeEngineeringEquationToLatex(formula);
  const html = renderKatexHtml(latex, true);
  return (
    <div
      className="px-3.5 py-2.5 rounded-lg katex-equation-card border overflow-x-auto"
      title={formula}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
};
