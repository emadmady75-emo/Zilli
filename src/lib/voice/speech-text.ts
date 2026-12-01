// Shared with browser playback; keep this independent of Node and provider code.
export function sanitizeSpeechText(text: string) {
  return text
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, ' ')
    .replace(/^\s*(?:[-_*]\s*){3,}$/gm, ' ')
    .replace(/^\s*\|?[\s:|-]*-{3,}[\s:|-]*$/gm, ' ')
    .replace(/^[\t ]*(?:#{1,6}[\t ]+|>+[\t ]*|[-+*][\t ]+|\d+[.)][\t ]+)/gm, '')
    .replace(/!?\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
    .replace(/(?:https?:\/\/|www\.)[^\s<>\[\]{}]+/gi, url => ` ${url.match(/[.,!?،؛؟]+$/)?.[0] ?? ''}`)
    .replace(/\b(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+(?:com|net|org|io|gov|edu|ai|app|dev|co|me|info|test)(?:[/?#][^\s<>\[\]{}]*)?\b/gi, ' ')
    .replace(/[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|[\uFE0E\uFE0F\u200D\u{E0020}-\u{E007F}]/gu, ' ')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/gu, '')
    .replace(/[*_`~\[\]#|]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.!?،؛؟])/g, '$1')
    .trim();
}
