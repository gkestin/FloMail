/**
 * Text patterns shared by what is shown and what is said, so the two cannot drift apart.
 */

/**
 * A URL inside display text ("https://…", "www.…", "<https://…>"), without trailing sentence punctuation.
 * The voice says each as "a link to <site>" (src/lib/voice/text.ts toSpeech); the reader views show the
 * same ones as host chips (ReaderBlocks SentenceText). Global: use with replace / matchAll only.
 */
export const URL_IN_TEXT = /<?(?:https?:\/\/|www\.)[^\s<>()]*[^\s<>().,!?;:'"]>?/gi;
