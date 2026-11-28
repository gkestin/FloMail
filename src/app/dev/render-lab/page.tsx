import { notFound } from 'next/navigation';
import { RenderLab } from '@/components/mail/RenderLab';

export const dynamic = 'force-dynamic';

/**
 * The render lab (docs/RENDERING.md §9): synthetic fixtures and the local corpus (.render-corpus/,
 * git-ignored) side by side — Gmail reference, thread view, voice card, reading view, spoken script.
 * Development only: 404 in production unless RENDER_LAB=1. Real mail needs a signed-in user (or the
 * batch script's local token); fixtures are synthetic.
 */
export default function RenderLabPage() {
  if (process.env.NODE_ENV === 'production' && process.env.RENDER_LAB !== '1') notFound();
  return <RenderLab />;
}
