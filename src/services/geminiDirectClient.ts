import { Capacitor } from '@capacitor/core';

export interface ServerGeminiQueryOptions {
  userMessage: string;
  history?: Array<{ sender: 'user' | 'assistant'; text: string }>;
  mediaAttachments?: Array<{ mimeType: string; data: string; fileName?: string; kind?: string }>;
  fileAnalysisReport?: Record<string, unknown>;
  technicalSummaryText?: string;
  soundsCatalog?: Array<{ id: string; name: string; bankNumber: number; performanceNumber: number }>;
  stylesCatalog?: Array<{ id: string; name: string; bankNumber: number; performanceNumber: number }>;
  activeContext?: {
    lang?: 'ar' | 'en';
    smartModelLabel?: string;
    activeBrand?: string;
    activeQuarterNotes?: string[];
    liveSnapshot?: unknown;
  };
  timeoutMs?: number;
  onStreamChunk?: (chunkText: string) => void;
}

export interface ServerGeminiResult {
  text: string;
  functionCalls: Array<{ name: string; args: Record<string, unknown> }>;
}

export interface GeminiRequestDebugInfo {
  url: string;
  bodyBytes: number;
  errorMessage: string;
}

let lastGeminiRequestDebug: GeminiRequestDebugInfo = {
  url: '/api/ai/copilot',
  bodyBytes: 0,
  errorMessage: '',
};

export function getLastGeminiRequestDebugInfo(): GeminiRequestDebugInfo {
  return { ...lastGeminiRequestDebug };
}

export class ServerEndpointUnavailableError extends Error {
  requestUrl: string;
  bodyBytes: number;

  constructor(
    message = 'Backend /api/ai/copilot endpoint is unavailable in static/native build.',
    requestUrl = lastGeminiRequestDebug.url,
    bodyBytes = lastGeminiRequestDebug.bodyBytes
  ) {
    super(message);
    this.name = 'ServerEndpointUnavailableError';
    this.requestUrl = requestUrl;
    this.bodyBytes = bodyBytes;
  }
}

const MAX_CLIENT_IMAGE_WIDTH = 480;
const MAX_CLIENT_IMAGE_BYTES = 24 * 1024; // keeps base64 (~32 KB) + JSON envelope strictly < 35 KB
const MAX_MEDIA_JSON_BYTES = 34 * 1024; // 34 KB ceiling (< 35 KB proxy limit)

function stripBase64DataUrlsFromText(text?: string): string {
  if (typeof text !== 'string' || !text) return '';
  return text.replace(/data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi, '[media-omitted]');
}

function sanitizeJsonSafeValue(value: unknown, depth = 0): unknown {
  if (depth > 5) return undefined;
  if (typeof value === 'string') {
    if (/^data:[^;]+;base64,/i.test(value) || value.length > 8000) {
      return undefined;
    }
    return stripBase64DataUrlsFromText(value);
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 96)
      .map((item) => sanitizeJsonSafeValue(item, depth + 1))
      .filter((v) => v !== undefined);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'data' || k === 'previewUrl' || k === 'inlineData') continue;
      const clean = sanitizeJsonSafeValue(v, depth + 1);
      if (clean !== undefined) out[k] = clean;
    }
    return out;
  }
  return value;
}

function resolveDisplayUrl(endpointPath: string): string {
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}${endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`}`;
  }
  return endpointPath;
}

function isStaticOrNativeRuntimeWithoutApi(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (Capacitor.isNativePlatform()) return true;
  } catch {}
  const proto = window.location?.protocol || '';
  return proto === 'file:' || proto === 'capacitor:' || proto === 'ionic:';
}

function measureUtf8Bytes(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return text.length;
}

async function compressImageToTargetBytes(
  b64: string,
  mime: string,
  maxBinaryBytes = MAX_CLIENT_IMAGE_BYTES
): Promise<{ data: string; mimeType: string }> {
  const cleanMime = (mime || 'image/jpeg').split(';')[0].trim().toLowerCase();
  const cleanB64 = b64.replace(/\s+/g, '');

  if (cleanMime === 'image/jpeg' && Math.floor((cleanB64.length * 3) / 4) <= maxBinaryBytes) {
    return { data: cleanB64, mimeType: 'image/jpeg' };
  }
  if (typeof document === 'undefined' || !cleanMime.startsWith('image/')) {
    return { data: cleanB64, mimeType: cleanMime };
  }

  return new Promise((res) => {
    const img = new Image();
    img.onload = () => {
      const srcW = img.width || MAX_CLIENT_IMAGE_WIDTH;
      const srcH = img.height || MAX_CLIENT_IMAGE_WIDTH;
      const scale = Math.min(1, MAX_CLIENT_IMAGE_WIDTH / srcW);
      let w = Math.max(1, Math.round(srcW * scale));
      let h = Math.max(1, Math.round(srcH * scale));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      if (!ctx) return res({ data: cleanB64, mimeType: cleanMime });
      ctx.drawImage(img, 0, 0, w, h);

      let quality = 0.5;
      let out = c.toDataURL('image/jpeg', quality).split(',')[1] || cleanB64;
      while (Math.floor((out.length * 3) / 4) >= maxBinaryBytes && quality > 0.2) {
        quality = Math.max(0.2, Number((quality - 0.08).toFixed(2)));
        out = c.toDataURL('image/jpeg', quality).split(',')[1] || out;
      }

      if (Math.floor((out.length * 3) / 4) >= maxBinaryBytes && w > 320) {
        const shrinkRatio = 320 / w;
        w = 320;
        h = Math.max(1, Math.round(h * shrinkRatio));
        c.width = w;
        c.height = h;
        const ctx2 = c.getContext('2d');
        if (ctx2) {
          ctx2.drawImage(img, 0, 0, w, h);
          out = c.toDataURL('image/jpeg', 0.35).split(',')[1] || out;
        }
      }

      res({ data: out, mimeType: 'image/jpeg' });
    };
    img.onerror = () => res({ data: cleanB64, mimeType: cleanMime });
    img.src = `data:${cleanMime};base64,${cleanB64}`;
  });
}

async function shrinkMedia(b64: string, mime: string): Promise<Array<{ data: string; mimeType: string }>> {
  const cleanMime = (mime || 'image/jpeg').split(';')[0].trim().toLowerCase();
  const cleanB64 = b64.replace(/\s+/g, '');

  if (cleanMime.startsWith('image/')) {
    return [await compressImageToTargetBytes(cleanB64, cleanMime, MAX_CLIENT_IMAGE_BYTES)];
  }
  if (cleanMime.startsWith('video/')) {
    return [];
  }
  return cleanB64.length <= 2_100_000 ? [{ data: cleanB64, mimeType: cleanMime }] : [];
}

async function prepareMediaAttachments(
  attachments?: Array<{ mimeType: string; data: string; fileName?: string; kind?: string }>
): Promise<{
  mediaAttachments: Array<{ mimeType: string; data: string }>;
  mediaNote: string;
}> {
  const prepared: Array<{ mimeType: string; data: string }> = [];
  let mediaNote = '';

  for (const att of attachments || []) {
    if (!att?.data || !att?.mimeType) continue;
    const rawTrimmed = att.data.trim();
    const base64MarkerIdx = rawTrimmed.indexOf('base64,');
    const commaIdx = rawTrimmed.indexOf(',');
    const raw =
      base64MarkerIdx !== -1
        ? rawTrimmed.slice(base64MarkerIdx + 7)
        : rawTrimmed.startsWith('data:') && commaIdx !== -1
          ? rawTrimmed.slice(commaIdx + 1)
          : rawTrimmed;
    const items = await shrinkMedia(raw, att.mimeType);
    if (items.length > 0) {
      for (const it of items) {
        prepared.push({
          mimeType: it.mimeType,
          data: it.data,
        });
      }
    } else {
      mediaNote += `\n[ملف كبير (${att.fileName || 'file'}): اعتمد على التقرير التقني]`;
    }
  }

  return { mediaAttachments: prepared, mediaNote };
}

function formatDebugDetail(errorMsg: string, url: string, bodyBytes: number): string {
  const kb = (bodyBytes / 1024).toFixed(1);
  return `${errorMsg} [URL: ${url} | Body: ${bodyBytes} bytes (${kb} KB)]`;
}

export async function queryGeminiViaServer(
  options: ServerGeminiQueryOptions
): Promise<ServerGeminiResult> {
  const useStream = typeof options.onStreamChunk === 'function';
  const endpointUrl = useStream ? '/api/ai/copilot/stream' : '/api/ai/copilot';
  const fullDisplayUrl = resolveDisplayUrl(endpointUrl);

  const { mediaAttachments, mediaNote } = await prepareMediaAttachments(options.mediaAttachments);
  const hasMedia = mediaAttachments.length > 0;

  const cleanUserMsg = stripBase64DataUrlsFromText(options.userMessage || '').trim();
  const cleanTechSummary =
    !hasMedia && options.technicalSummaryText
      ? stripBase64DataUrlsFromText(options.technicalSummaryText).slice(0, 6000)
      : undefined;

  // When mediaAttachments exist, omit appStateJson (soundsCatalog, stylesCatalog, activeContext),
  // fileAnalysisReport, and long technicalSummaryText so JSON stays < 35 KB and passes proxies cleanly.
  let payload: Record<string, unknown> = hasMedia
    ? {
        message: `${cleanUserMsg}${mediaNote}`.trim().slice(0, 1000),
        history: (options.history || []).slice(-2).map((h) => ({
          sender: h.sender,
          text: stripBase64DataUrlsFromText(h.text).slice(0, 240),
        })),
        mediaAttachments,
      }
    : {
        message: `${cleanUserMsg}${mediaNote}`.trim(),
        history: (options.history || []).slice(-8).map((h) => ({
          sender: h.sender,
          text: stripBase64DataUrlsFromText(h.text).slice(0, 1500),
        })),
        soundsCatalog: sanitizeJsonSafeValue(options.soundsCatalog),
        stylesCatalog: sanitizeJsonSafeValue(options.stylesCatalog),
        fileAnalysisReport: sanitizeJsonSafeValue(options.fileAnalysisReport),
        technicalSummaryText: cleanTechSummary,
        activeContext: sanitizeJsonSafeValue(options.activeContext),
      };

  let bodyStr = JSON.stringify(payload);
  let bodyBytes = measureUtf8Bytes(bodyStr);

  if (hasMedia && bodyBytes > MAX_MEDIA_JSON_BYTES) {
    payload = {
      message: `${cleanUserMsg}${mediaNote}`.trim().slice(0, 600),
      mediaAttachments,
    };
    bodyStr = JSON.stringify(payload);
    bodyBytes = measureUtf8Bytes(bodyStr);

    if (bodyBytes > MAX_MEDIA_JSON_BYTES && mediaAttachments[0]?.mimeType.startsWith('image/')) {
      const tighter = await compressImageToTargetBytes(
        mediaAttachments[0].data,
        mediaAttachments[0].mimeType,
        20 * 1024
      );
      mediaAttachments[0] = tighter;
      payload = {
        message: `${cleanUserMsg}${mediaNote}`.trim().slice(0, 400),
        mediaAttachments,
      };
      bodyStr = JSON.stringify(payload);
      bodyBytes = measureUtf8Bytes(bodyStr);
    }
  }

  lastGeminiRequestDebug = {
    url: fullDisplayUrl,
    bodyBytes,
    errorMessage: '',
  };

  if (isStaticOrNativeRuntimeWithoutApi()) {
    const errMsg = formatDebugDetail(
      'Native/static runtime without server API (/api/ai/copilot).',
      fullDisplayUrl,
      bodyBytes
    );
    lastGeminiRequestDebug.errorMessage = errMsg;
    throw new ServerEndpointUnavailableError(errMsg, fullDisplayUrl, bodyBytes);
  }

  const controller = new AbortController();
  const timer =
    typeof window !== 'undefined'
      ? window.setTimeout(() => controller.abort(), options.timeoutMs ?? 45000)
      : null;

  try {
    if (useStream) {
      const res = await fetch(endpointUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bodyStr,
        signal: controller.signal,
      });

      if (res.status === 404 || res.status === 405) {
        const errMsg = formatDebugDetail(`HTTP ${res.status} (${res.statusText || 'Endpoint Unavailable'})`, fullDisplayUrl, bodyBytes);
        lastGeminiRequestDebug.errorMessage = errMsg;
        throw new ServerEndpointUnavailableError(errMsg, fullDisplayUrl, bodyBytes);
      }

      if (!res.ok) {
        const rawText = await res.text().catch(() => '');
        let parsedErr = '';
        try {
          const parsed = JSON.parse(rawText) as { error?: string };
          parsedErr = parsed.error || '';
        } catch {}
        const baseErr = parsedErr || rawText.slice(0, 300) || `HTTP ${res.status} ${res.statusText || 'Error'}`;
        const errMsg = formatDebugDetail(baseErr, fullDisplayUrl, bodyBytes);
        lastGeminiRequestDebug.errorMessage = errMsg;
        throw new Error(errMsg);
      }

      if (!res.body) {
        const errMsg = formatDebugDetail('Streaming response body is unavailable.', fullDisplayUrl, bodyBytes);
        lastGeminiRequestDebug.errorMessage = errMsg;
        throw new Error(errMsg);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let fullText = '';
      const functionCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const jsonStr = line.slice(5).trim();
          if (!jsonStr || jsonStr === '[DONE]') continue;

          let parsed: {
            text?: string;
            functionCalls?: Array<{ name: string; args: Record<string, unknown> }>;
            error?: string;
          };
          try {
            parsed = JSON.parse(jsonStr);
          } catch {
            continue;
          }

          if (parsed.error) {
            const errMsg = formatDebugDetail(parsed.error, fullDisplayUrl, bodyBytes);
            lastGeminiRequestDebug.errorMessage = errMsg;
            throw new Error(errMsg);
          }
          if (typeof parsed.text === 'string' && parsed.text.length > 0) {
            fullText += parsed.text;
            options.onStreamChunk!(parsed.text);
          }
          if (Array.isArray(parsed.functionCalls) && parsed.functionCalls.length > 0) {
            functionCalls.push(...parsed.functionCalls);
          }
        }
      }

      return { text: fullText.trim(), functionCalls };
    }

    const res = await fetch(endpointUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bodyStr,
      signal: controller.signal,
    });

    if (res.status === 404 || res.status === 405) {
      const errMsg = formatDebugDetail(`HTTP ${res.status} (${res.statusText || 'Endpoint Unavailable'})`, fullDisplayUrl, bodyBytes);
      lastGeminiRequestDebug.errorMessage = errMsg;
      throw new ServerEndpointUnavailableError(errMsg, fullDisplayUrl, bodyBytes);
    }

    const rawText = await res.text().catch(() => '');
    let data: {
      text?: string;
      functionCalls?: Array<{ name: string; args: Record<string, unknown> }>;
      error?: string;
    } = {};
    try {
      data = JSON.parse(rawText);
    } catch {}

    if (!res.ok) {
      const baseErr = data.error || rawText.slice(0, 300) || `HTTP ${res.status} ${res.statusText || 'Error'}`;
      const errMsg = formatDebugDetail(baseErr, fullDisplayUrl, bodyBytes);
      lastGeminiRequestDebug.errorMessage = errMsg;
      throw new Error(errMsg);
    }

    return {
      text: (data.text || '').trim(),
      functionCalls: Array.isArray(data.functionCalls) ? data.functionCalls : [],
    };
  } catch (err) {
    if (err instanceof ServerEndpointUnavailableError) {
      throw err;
    }
    const rawMsg = err instanceof Error ? err.message : String(err || 'Unknown fetch error');
    const finalMsg = rawMsg.includes('[URL:') ? rawMsg : formatDebugDetail(rawMsg, fullDisplayUrl, bodyBytes);
    lastGeminiRequestDebug.errorMessage = finalMsg;
    throw new Error(finalMsg);
  } finally {
    if (timer !== null && typeof window !== 'undefined') {
      window.clearTimeout(timer);
    }
  }
}
