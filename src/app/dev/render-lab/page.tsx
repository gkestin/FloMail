import { notFound } from 'next/navigation';
import { RenderLab } from '@/components/mail/RenderLab';

export const dynamic = 'force-dynamic';

/**
 * The render lab (docs/RENDERING.md §9): synthetic fixtures and the local corpus (.render-corpus/,
 * git-ignored) side by side — Gmail reference, thread view, voice card, reading view, spoken script.
 * Development only: 404 whenever NODE_ENV is 'production' (no override). Real mail needs a signed-in user (or the
 * batch script's local token); fixtures are synthetic.
 */
export default async function RenderLabPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (process.env.NODE_ENV === 'production') notFound();
  const raw = await searchParams;
  const query: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') query[k] = v;
  return <RenderLab query={query} />;
}
