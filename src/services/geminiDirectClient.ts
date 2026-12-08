import { getResolvedGeminiApiKey, saveResolvedGeminiApiKey } from './geminiKeyResolver';

export interface DirectGeminiQueryOptions {
  userMessage: string;
  history?: Array<{ sender: 'user' | 'assistant'; text: string }>;
  mediaAttachments?: Array<{ mimeType: string; data: string; fileName?: string; kind?: string }>;
  fileAnalysisReport?: Record<string, unknown>;
  technicalSummaryText?: string;
  appStateJson?: string;
  functionDeclarations?: unknown[];
  timeoutMs?: number;
  onStreamChunk?: (chunkText: string) => void;
}

export interface DirectGeminiResult {
  text: string;
  functionCalls: Array<{ name: string; args: Record<string, unknown> }>;
}

const RENDER_SERVER_HOST = ['korg-yamha', 'onrender', 'com'].join('.');
const RENDER_COPILOT_ENDPOINT = `https://${RENDER_SERVER_HOST}/api/ai/copilot`;

async function shrinkMedia(b64: string, mime: string): Promise<Array<{ data: string; mimeType: string }>> {
  if (typeof document === 'undefined') return [{ data: b64, mimeType: mime }];
  if (mime.startsWith('image/')) {
    return new Promise((res) => {
      const img = new Image();
      img.onload = () => {
        const max = 480;
        let w = img.width || max, h = img.height || max;
        if (w > max || h > max) {
          if (w >= h) { h = Math.round((h * max) / w); w = max; }
          else { w = Math.round((w * max) / h); h = max; }
        }
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const ctx = c.getContext('2d');
        if (!ctx) return res([{ data: b64, mimeType: mime }]);
        ctx.drawImage(img, 0, 0, w, h);
        const out = c.toDataURL('image/jpeg', 0.55).split(',')[1] || b64;
        res([{ data: out, mimeType: 'image/jpeg' }]);
      };
      img.onerror = () => res([{ data: b64, mimeType: mime }]);
      img.src = `data:${mime};base64,${b64}`;
    });
  }
  if (mime.startsWith('video/')) {
    return new Promise((res) => {
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.preload = 'metadata';
      v.onloadedmetadata = async () => {
        const d = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 1;
        const frames: Array<{ data: string; mimeType: string }> = [];
        for (const t of [Math.min(0.2, d * 0.1), d * 0.5]) {
          await new Promise<void>((ok) => {
            v.onseeked = () => {
              try {
                const c = document.createElement('canvas');
                c.width = 480; c.height = 270;
                const ctx = c.getContext('2d');
                if (ctx) {
                  ctx.drawImage(v, 0, 0, 480, 270);
                  const jpg = c.toDataURL('image/jpeg', 0.5).split(',')[1];
                  if (jpg) frames.push({ data: jpg, mimeType: 'image/jpeg' });
                }
              } catch {}
              ok();
            };
            try { v.currentTime = t; } catch { ok(); }
          });
        }
        res(frames);
      };
      v.onerror = () => res([]);
      v.src = `data:${mime};base64,${b64}`;
    });
  }
  return b64.length <= 1500000 ? [{ data: b64, mimeType: mime }] : [];
}

export async function queryGeminiDirectClient(options: DirectGeminiQueryOptions): Promise<DirectGeminiResult> {
  const customApiKey = (getResolvedGeminiApiKey() || '').trim();
  const preparedMedia: Array<{ mimeType: string; data: string }> = [];
  let mediaNote = '';

  for (const att of options.mediaAttachments || []) {
    if (!att?.data || !att?.mimeType) continue;
    const raw = att.data.includes(',') ? att.data.split(',')[1] : att.data;
    const items = await shrinkMedia(raw, att.mimeType);
    if (items.length > 0) {
      for (const it of items) preparedMedia.push({ mimeType: it.mimeType, data: it.data });
    } else {
      mediaNote += `\n[ملف (${att.fileName || 'file'}): اعتمد على التقرير التقني]`;
    }
  }

  const hasMedia = preparedMedia.length > 0;
  const fullMessage = `${options.userMessage || ''}${mediaNote}`.trim();

  const res = await fetch(RENDER_COPILOT_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(customApiKey ? { 'x-gemini-api-key': customApiKey } : {}),
    },
    body: JSON.stringify({
      ...(customApiKey ? { apiKey: customApiKey } : {}),
      message: fullMessage,
      history: (options.history || []).slice(-6),
      mediaAttachments: hasMedia ? preparedMedia : undefined,
      fileAnalysisReport: !hasMedia ? options.fileAnalysisReport : undefined,
      technicalSummaryText: !hasMedia ? options.technicalSummaryText : undefined,
      activeContext: !hasMedia && options.appStateJson ? JSON.parse(options.appStateJson) : undefined,
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const msg = err?.error || '';
    if (res.status === 400 && /API_KEY_INVALID|API key not valid/i.test(msg)) {
      saveResolvedGeminiApiKey('');
    }
    throw new Error(msg || `تعذر الاتصال بالسيرفر (${res.status}) — انتظر ثواني وأعد المحاولة.`);
  }

  const data = await res.json();
  const text = (data?.text || '').trim();
  const functionCalls = Array.isArray(data?.functionCalls) ? data.functionCalls : [];

  if (typeof options.onStreamChunk === 'function' && text) {
    options.onStreamChunk(text);
  }

  return { text, functionCalls };
}
