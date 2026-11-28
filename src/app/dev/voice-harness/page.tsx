import { notFound } from 'next/navigation';
import { VoiceHarness } from '@/components/voice/VoiceHarness';

export const dynamic = 'force-dynamic';

/**
 * Dev-only page that mounts the voice engine without Firebase auth: grants and
 * the brain are injected (see VoiceHarness). Used by scripts/voice/e2e.mjs.
 * Not served in production unless NEXT_PUBLIC_VOICE_HARNESS=1.
 */
export default function VoiceHarnessPage() {
  if (process.env.NODE_ENV === 'production' && process.env.NEXT_PUBLIC_VOICE_HARNESS !== '1') notFound();
  return <VoiceHarness />;
}
