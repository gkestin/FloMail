/**
 * URL → readable text, shared by /api/browse and the chat agent loop
 * (/api/ai/chat/stream) so the agent never calls its own HTTP routes.
 *
 * Safety: every URL passes the SSRF guard; the basic fetch goes through
 * server/guarded-fetch.ts (each redirect hop re-checked, and every host must
 * RESOLVE to public addresses) and is capped at MAX_BYTES and FETCH_TIMEOUT_MS.
 */
import 'server-only';
import { checkPublicHttpUrl } from './ssrf-guard';
import { guardedFetch } from './guarded-fetch';

const TAVILY_EXTRACT_URL = 'https://api.tavily.com/extract';
const MAX_BYTES = 1_000_000;        // 1 MB
const FETCH_TIMEOUT_MS = 10_000;    // 10 s
const MAX_REDIRECTS = 5;
const MAX_CONTENT_CHARS = 10_000;

export interface BrowseResult {
  url: string;
  title?: string;
  content?: string;
  error?: string;
  success: boolean;
}

export class BrowseError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'BrowseError';
  }
}

export async function browseUrl(rawUrl: string): Promise<BrowseResult> {
  const check = checkPublicHttpUrl(rawUrl);
  if (!check.ok) throw new BrowseError(400, check.reason);
  const url = check.url.toString();

  const tavilyApiKey = process.env.TAVILY_API_KEY;
  if (!tavilyApiKey) {
    console.warn('[Browse] TAVILY_API_KEY not configured, using basic fetch');
    return basicFetch(url);
  }

  console.log('[Browse] Fetching URL:', url);

  try {
    const response = await fetch(TAVILY_EXTRACT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: tavilyApiKey, urls: [url] }),
      signal: AbortSignal.timeout(20_000),
    });

    if (!response.ok) {
      console.error('[Browse] Tavily extract error:', response.status, await response.text());
      return basicFetch(url);
    }

    const data = (await response.json()) as { results?: { raw_content?: string }[] };
    const result = data.results?.[0];
    if (!result?.raw_content) {
      console.log('[Browse] No content from Tavily, falling back to basic fetch');
      return basicFetch(url);
    }

    console.log('[Browse] Got content, length:', result.raw_content.length);
    return {
      url,
      title: extractTitle(result.raw_content) || url,
      content: cleanContent(result.raw_content),
      success: true,
    };
  } catch (error) {
    console.error('[Browse] Tavily error:', error);
    return basicFetch(url);
  }
}

/** Reads at most MAX_BYTES from a response body. */
async function readCapped(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let received = 0;
  while (received < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
  }
  await reader.cancel().catch(() => { /* already closed */ });
  const buf = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  return buf.subarray(0, MAX_BYTES).toString('utf8');
}

// Basic fetch fallback when Tavily is not available: through the guarded door (server/guarded-fetch.ts) —
// every hop passes the SSRF guard AND must resolve to public addresses; redirects are re-checked by hand.
async function basicFetch(startUrl: string): Promise<BrowseResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const fetched = await guardedFetch(startUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; FloMail/1.0; +https://flomail.app)',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      maxRedirects: MAX_REDIRECTS,
      signal: controller.signal,
    });
    if (!fetched.ok) {
      if (fetched.reason === 'too many redirects') return { url: startUrl, error: 'Too many redirects', success: false };
      if (fetched.reason === 'timed out') return { url: startUrl, error: 'Timed out fetching URL', success: false };
      return { url: startUrl, error: fetched.permanent ? `Blocked URL: ${fetched.reason}` : `Failed to fetch URL: ${fetched.reason}`, success: false };
    }
    const response = fetched.response;

    if (!response.ok) {
      await response.body?.cancel().catch(() => { /* ignore */ });
      return { url: startUrl, error: `Failed to fetch: ${response.status} ${response.statusText}`, success: false };
    }

    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('text/html') && !contentType.includes('text/plain')) {
      await response.body?.cancel().catch(() => { /* ignore */ });
      return { url: startUrl, content: `This URL points to a ${contentType} file, not a webpage.`, success: true };
    }

    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > MAX_BYTES * 4) {
      await response.body?.cancel().catch(() => { /* ignore */ });
      return { url: startUrl, error: 'Page too large to read', success: false };
    }

    const html = await readCapped(response);
    return {
      url: startUrl,
      title: extractTitleFromHtml(html) || startUrl,
      content: extractTextFromHtml(html).slice(0, MAX_CONTENT_CHARS),
      success: true,
    };
  } catch (error) {
    const aborted = error instanceof Error && error.name === 'AbortError';
    console.error('[Browse] Basic fetch error:', error);
    return {
      url: startUrl,
      error: aborted ? 'Timed out fetching URL' : `Failed to fetch URL: ${error instanceof Error ? error.message : 'Unknown error'}`,
      success: false,
    };
  } finally {
    clearTimeout(timer);
  }
}

function extractTitleFromHtml(html: string): string | null {
  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  return titleMatch ? titleMatch[1].trim() : null;
}

function extractTextFromHtml(html: string): string {
  let text = html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, '')
    .replace(/<header[^>]*>[\s\S]*?<\/header>/gi, '')
    .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, '');

  text = text
    .replace(/<\/?(p|div|br|h[1-6]|li|tr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");

  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractTitle(content: string): string | null {
  const lines = content.split('\n').filter((l) => l.trim());
  return lines[0]?.slice(0, 100) || null;
}

function cleanContent(content: string): string {
  if (!content) return '';
  if (content.length > MAX_CONTENT_CHARS) {
    return content.slice(0, MAX_CONTENT_CHARS) + '\n\n[Content truncated...]';
  }
  return content;
}

/** Formats a browse result as the text block handed back to the LLM tool loop. */
export function formatBrowseForLlm(url: string, data: BrowseResult): string {
  if (!data.success) return `Failed to fetch URL: ${data.error || 'Unknown error'}`;
  return `Content from ${data.title || url}:\n\n${data.content || ''}`;
}
