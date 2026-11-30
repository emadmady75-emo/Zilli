export const ATTACHED_TEXT_MAX_BYTES=8_000;

const entities:Record<string,string>={'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'};

/** Wrap a caller-loaded UTF-8 prefix for the current turn, or return null for unreadable input.
 * The budget bounds the escaped excerpt, excluding the filename and wrapper.
 */
export function formatAttachedText(name:string, bytes:Uint8Array, maxBytes=ATTACHED_TEXT_MAX_BYTES):string|null {
  if (!Number.isSafeInteger(maxBytes) || maxBytes<1) return null;
  const limit=Math.min(maxBytes,ATTACHED_TEXT_MAX_BYTES);
  let truncated=bytes.byteLength>limit;
  let text:string;
  try {
    // Streaming only when the input was sliced avoids replacing a split UTF-8 character.
    text=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,limit),{stream:truncated});
  } catch {return null;}
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return null;

  let excerpt='', used=0;
  for (const character of text) {
    const piece=/[&<>]/.test(character)?entities[character]:character;
    const size=Buffer.byteLength(piece,'utf8');
    if (used+size>limit) {truncated=true;break;}
    used+=size;
    excerpt+=piece;
  }
  const label=name.replace(/[\u0000-\u001f\u007f&<>"']/g,char=>entities[char] ?? `&#${char.charCodeAt(0)};`);
  return `<attached_file name="${label}"${truncated?' truncated="true"':''}>\n${excerpt}\n</attached_file>`;
}
