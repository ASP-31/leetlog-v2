import { CodeExtracted } from '../types/submission';

declare global {
  interface Window {
    monaco?: {
      editor?: {
        getModels: () => Array<{ getValue: () => string; getLanguageId: () => string }>;
      };
    };
  }
}

export class CodeExtractor {
  private languageMap: Record<string, string> = {
    'python': 'python',
    'python3': 'python3',
    'javascript': 'javascript',
    'typescript': 'typescript',
    'java': 'java',
    'c++': 'cpp',
    'cpp': 'cpp',
    'c': 'c',
    'golang': 'go',
    'go': 'go',
    'rust': 'rust',
    'kotlin': 'kotlin',
    'swift': 'swift',
    'ruby': 'ruby',
    'c#': 'csharp',
    'csharp': 'csharp',
  };

  public async extract(detectedLanguage?: string): Promise<CodeExtracted | null> {
    const monacoCode = this.extractFromMonaco();
    if (monacoCode) {
      const language = this.resolveLanguage(monacoCode, detectedLanguage);
      return { code: monacoCode, language };
    }

    // The content script runs in an isolated world where window.monaco is not
    // visible; ask the MAIN-world editor bridge for the full model contents.
    const bridged = await this.requestCodeFromBridge();
    if (bridged) {
      const language = bridged.language
        ? this.mapLanguage(bridged.language)
        : this.resolveLanguage(bridged.code, detectedLanguage);
      return { code: bridged.code, language };
    }

    const domCode = this.extractFromDom();
    if (!domCode) return null;

    const language = this.resolveLanguage(domCode, detectedLanguage);
    return { code: domCode, language };
  }

  private extractFromMonaco(): string | null {
    try {
      if (window.monaco?.editor?.getModels) {
        const models = window.monaco.editor.getModels();
        if (models.length > 0) {
          const code = models[0].getValue();
          if (code && code.trim().length > 0) {
            return code;
          }
        }
      }
    } catch (e) {
      console.debug('[LeetLog] Monaco extraction failed:', e);
    }

    return null;
  }

  private extractFromDom(): string | null {
    try {
      const editorEl = document.querySelector('.view-lines, .monaco-editor-lines');
      if (editorEl) {
        const lines = Array.from(editorEl.querySelectorAll('.view-line'));
        const code = lines.map(l => l.textContent || '').join('\n');
        if (code.trim().length > 0) {
          return code;
        }
      }
    } catch (e) {
      console.debug('[LeetLog] Monaco DOM extraction failed:', e);
    }

    // Submission detail pages render the submitted code in a syntax-highlighted
    // block rather than a Monaco editor; fall back to the largest code-looking
    // element on the page.
    try {
      const candidates = Array.from(
        document.querySelectorAll('pre, code, [class*="code"], [class*="language"], [class*="hljs"], [class*="shiki"]')
      );
      const looksLikeCode =
        /(\bclass\s+\w+[\s\S]{0,30}\{|\bdef\s+\w+|#include|=>|^\s*(public|private|protected|func|function|var|let|const|int|void|string|struct|package|fn)\b)/m;
      let best = '';

      for (const el of candidates) {
        const text = (el.textContent || '').trim();
        if (text.length < 30 || text.length <= best.length) continue;
        if (looksLikeCode.test(text)) {
          best = text;
        }
      }
      if (best) return best;
    } catch (e) {
      console.debug('[LeetLog] Code block extraction failed:', e);
    }

    return null;
  }

  private requestCodeFromBridge(): Promise<{ code: string; language: string | null } | null> {
    return new Promise((resolve) => {
      const requestId = `leetlog-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      let settled = false;

      const finish = (value: { code: string; language: string | null } | null): void => {
        if (settled) return;
        settled = true;
        window.removeEventListener('message', onMessage);
        window.clearTimeout(timer);
        resolve(value);
      };

      const onMessage = (event: MessageEvent): void => {
        const data = event.data as
          | {
              source?: string;
              type?: string;
              requestId?: string;
              payload?: { code?: string; language?: string };
            }
          | undefined;
        if (!data || data.source !== 'leetlog' || data.type !== 'LEETLOG_CODE' || data.requestId !== requestId) {
          return;
        }
        if (data.payload && data.payload.code) {
          finish({ code: data.payload.code, language: data.payload.language ?? null });
        } else {
          finish(null);
        }
      };

      const timer = window.setTimeout(() => finish(null), 500);

      window.addEventListener('message', onMessage);
      window.postMessage({ source: 'leetlog', type: 'LEETLOG_GET_CODE', requestId }, '*');
    });
  }

  private mapLanguage(raw: string): string {
    const normalized = raw.toLowerCase().trim();
    return this.languageMap[normalized] || normalized;
  }

  private resolveLanguage(code: string, detectedLanguage?: string): string {
    const monacoLang = this.monacoLanguage();
    if (monacoLang) return monacoLang;

    if (detectedLanguage && detectedLanguage !== 'unknown') {
      const normalized = detectedLanguage.toLowerCase().trim();
      return this.languageMap[normalized] || normalized;
    }

    if (/\bdef\s+\w+\s*\([^)]*\)\s*:/.test(code)) return 'python';
    if (/\bdef\s+\w+.*\bend\b/.test(code)) return 'ruby';
    if (/#include\s*[<"]|std::|vector\s*</.test(code)) return 'cpp';
    if (/\bfn\s+\w+/.test(code) && /\bimpl\b/.test(code)) return 'rust';
    if (/\bfun\s+\w+/.test(code) && /:\s*(Int|Long|String|Boolean|Double|IntArray|List<)/.test(code)) return 'kotlin';
    if (/class\s+\w+\s*\{[\s\S]*\bfun\b/.test(code)) return 'kotlin';
    if (/class\s+\w+\s*\{[\s\S]*\bpublic\b/.test(code)) return 'java';
    if (/package\s+main|:=|\[\]int\b|\bvar\s*\(/.test(code)) return 'go';
    if (/interface\s+\w+|\w+\s*:\s*(number|string|boolean)(\[\])?/.test(code)) return 'typescript';
    if (code.includes('function ') || code.includes('=>')) return 'javascript';
    if (/\bfunc\s+\w+/.test(code) && /\s->\s/.test(code)) return 'swift';
    if (/\bfunc\s+\w+/.test(code)) return 'go';

    return 'unknown';
  }

  private monacoLanguage(): string | null {
    try {
      const models = window.monaco?.editor?.getModels?.();
      const id = models?.[0]?.getLanguageId?.();
      if (id && id !== 'plaintext') {
        const normalized = id.toLowerCase().trim();
        return this.languageMap[normalized] || normalized;
      }
    } catch (e) {
      console.debug('[LeetLog] Monaco language resolution failed:', e);
    }
    return null;
  }
}
