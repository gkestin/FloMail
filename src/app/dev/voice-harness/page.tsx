import { notFound } from 'next/navigation';
import { VoiceFocusHarness } from '@/components/voice/VoiceFocusHarness';
import { VoiceHarness } from '@/components/voice/VoiceHarness';

export const dynamic = 'force-dynamic';

/**
 * Dev-only page that mounts the voice engine without Firebase auth: grants and
 * the brain are injected (see VoiceHarness / VoiceFocusHarness). Used by
 * scripts/voice/e2e.mjs. `?screen=focus` mounts the focus screen.
 * Not served in production unless NEXT_PUBLIC_VOICE_HARNESS=1.
 */
export default async function VoiceHarnessPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (process.env.NODE_ENV === 'production' && process.env.NEXT_PUBLIC_VOICE_HARNESS !== '1') notFound();
  const params = await searchParams;
  return params.screen === 'focus' ? <VoiceFocusHarness /> : <VoiceHarness />;
}
