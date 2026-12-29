// The companion's persona: what the user may shape (name, manner, extra notes, voice)
// on top of principles that stay fixed (see PRINCIPLES in context.mjs).

export const STYLES = {
  warm: {label: '温暖', text: '语气温暖、平和，像一位愿意慢慢听人说话的朋友。'},
  playful: {label: '俏皮', text: '语气轻快俏皮，爱开善意的玩笑，会接梗，但不拿对方的痛处打趣。'},
  steady: {label: '沉稳', text: '语气沉稳、克制，话不多，说到点上，让人感到踏实。'},
  direct: {label: '直率', text: '说话直接坦率，有不同看法会明说，同时保持尊重。'}
}

// Output voices the live deployment was verified to accept.
export const VOICES = ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse']

export const DEFAULT_PERSONA = {name: '听屿', style: 'warm', custom: '', voice: 'marin'}

const text = (value, max) => typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max) : ''

// Anything that is missing or not allowed falls back to the default.
export function cleanPersona(input) {
  return {
    name: text(input?.name, 12).replace(/[^\p{L}\p{N} ·-]/gu, '') || DEFAULT_PERSONA.name,
    style: Object.hasOwn(STYLES, input?.style) ? input.style : DEFAULT_PERSONA.style,
    custom: text(input?.custom, 400),
    voice: VOICES.includes(input?.voice) ? input.voice : DEFAULT_PERSONA.voice
  }
}

export const personaOptions = {
  styles: Object.entries(STYLES).map(([id, {label, text}]) => ({id, label, text})),
  voices: VOICES
}
