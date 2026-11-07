/**
 * Web search (Tavily) as a plain server function, shared by /api/search and the
 * chat agent loop (/api/ai/chat/stream) so the agent never has to call its own
 * HTTP routes (and therefore needs no internal auth).
 */
import 'server-only';

const TAVILY_API_URL = 'https://api.tavily.com/search';

interface TavilyResult {
  title: string;
  url: string;
  content: string;
  score: number;
}

interface TavilyResponse {
  query: string;
  results?: TavilyResult[];
  answer?: string;
}

export interface WebSearchResultItem {
  rank: number;
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchResult {
  query: string;
  answer: string | null;
  results: WebSearchResultItem[];
}

export class WebSearchError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'WebSearchError';
  }
}

export async function webSearch(query: string): Promise<WebSearchResult> {
  const tavilyApiKey = process.env.TAVILY_API_KEY;
  if (!tavilyApiKey) {
    console.warn('[WebSearch] TAVILY_API_KEY not configured');
    return {
      query,
      answer: 'Web search is not configured. Please add TAVILY_API_KEY to environment variables.',
      results: [],
    };
  }

  console.log('[WebSearch] Searching for:', query);

  const response = await fetch(TAVILY_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: tavilyApiKey,
      query,
      search_depth: 'basic',
      include_answer: true,
      include_raw_content: false,
      max_results: 5,
    }),
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    const errorText = await response.text();
    console.error('[WebSearch] Tavily API error:', response.status, errorText);
    throw new WebSearchError(response.status, `Search failed: ${response.status}`);
  }

  const data = (await response.json()) as TavilyResponse;
  console.log('[WebSearch] Got', data.results?.length || 0, 'results');

  return {
    query: data.query ?? query,
    answer: data.answer || null,
    results: (data.results || []).map((r, i) => ({
      rank: i + 1,
      title: r.title,
      url: r.url,
      snippet: r.content?.slice(0, 500) || '',
    })),
  };
}

/** Formats a search result as the text block handed back to the LLM tool loop. */
export function formatWebSearchForLlm(query: string, data: WebSearchResult): string {
  let resultText = `Web search results for "${query}":\n\n`;
  if (data.answer) resultText += `Summary: ${data.answer}\n\n`;
  if (data.results.length > 0) {
    resultText += 'Sources:\n';
    for (const result of data.results) {
      resultText += `\n${result.rank}. ${result.title}\n   URL: ${result.url}\n   ${result.snippet}\n`;
    }
  } else {
    resultText += 'No results found.';
  }
  return resultText;
}
