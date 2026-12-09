const arabicDigits='٠١٢٣٤٥٦٧٨٩',persianDigits='۰۱۲۳۴۵۶۷۸۹';

export function spaceTextKey(value:string) {
  return value.normalize('NFKC').toLowerCase()
    .replace(/[\u0610-\u061a\u0640\u064b-\u065f\u0670]/gu,'')
    .replace(/[أإآٱ]/gu,'ا').replace(/ى/gu,'ي').replace(/ة/gu,'ه')
    .replace(/[٠-٩]/g,n=>String(arabicDigits.indexOf(n)))
    .replace(/[۰-۹]/g,n=>String(persianDigits.indexOf(n)))
    .replace(/[\s\p{P}]+/gu,' ').trim();
}

export function spaceNameKey(value:string) {
  const words=spaceTextKey(value).split(' ').map(word=>word.replace(/^ال(?=\p{Script=Arabic}{2,}$)/u,''));
  while(words.length>1&&/^(?:مساحه|مساحات|مشروع|مشاريع|لوحه|لوحات|workspace|project|space|board)$/u.test(words[0]))words.shift();
  return words.join(' ');
}
