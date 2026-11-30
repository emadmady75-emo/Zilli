import { memo, startTransition, useEffect, useLayoutEffect, useRef, useState } from 'react';
import Markdown, { type Components, type UrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import styles from './message-markdown.module.css';

// Only deliberate clicks may leave the room. Never load image URLs or navigate
// relative to the application; a model reply and its URLs are untrusted text.
const safeUrl: UrlTransform = (value, key) => {
  if (key !== 'href' || !/^https?:\/\/[^/]/i.test(value) || /[\s\\\u0000-\u001f\u007f]/u.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.hostname && !url.username && !url.password) return url.href;
  } catch { /* Invalid URL: leave the label as text. */ }
};

const components: Components = {
  a: ({ children, href, title }) => href
    ? <a href={href} title={title} target="_blank" rel="noopener noreferrer">{children}</a>
    : <>{children}</>,
  img: ({ alt }) => <>{alt}</>,
  p: ({ children }) => <p dir="auto">{children}</p>,
  pre: ({ children }) => <pre dir="ltr" tabIndex={0}>{children}</pre>,
  table: ({ children }) => <div className={styles.tableScroll} tabIndex={0}><table>{children}</table></div>,
};
const plugins = [remarkGfm];

export const MessageMarkdown = memo(function MessageMarkdown({ text }: { text: string }) {
  return <div className={styles.body} dir="auto">
    <Markdown skipHtml remarkPlugins={plugins} urlTransform={safeUrl} components={components}>{text}</Markdown>
  </div>;
});

const STREAM_PARSE_INTERVAL_MS = 120;

export function LiveMessageMarkdown({ text, afterLayout }: { text: string; afterLayout: () => void }) {
  const [snapshot, setSnapshot] = useState(text);
  const latest = useRef(text);
  const hasNewText = text !== snapshot;
  useEffect(() => { latest.current = text; }, [text]);
  // Coalesce paced chunks without restarting the timer on each chunk. The final
  // bubble renders its full message directly, independent of this preview.
  useEffect(() => {
    if (!hasNewText) return;
    const timer = setTimeout(() => startTransition(() => setSnapshot(latest.current)), STREAM_PARSE_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [hasNewText, snapshot]);
  useLayoutEffect(afterLayout, [afterLayout, snapshot]);

  return <MessageMarkdown text={snapshot}/>;
}
