import type { ClipboardEventHandler, KeyboardEvent, Ref } from 'react';
import styles from './composer-field.module.css';

type Props = {
  value: string;
  label: string;
  direction: 'ltr' | 'rtl';
  disabled: boolean;
  readOnly: boolean;
  inputRef?: Ref<HTMLTextAreaElement>;
  describedBy?: string;
  onChange: (value: string) => void;
  onFocus: () => void;
  onBlur: () => void;
  onPaste: ClipboardEventHandler<HTMLTextAreaElement>;
};

function handleEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
  if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey ||
      event.nativeEvent.isComposing || event.keyCode === 229 ||
      !window.matchMedia('(pointer: fine) and (hover: hover)').matches) return;
  event.preventDefault();
  if (!event.repeat && !event.currentTarget.readOnly) event.currentTarget.form?.requestSubmit();
}

export function ComposerField({ value, label, direction, disabled, readOnly, inputRef, describedBy, onChange, onFocus, onBlur, onPaste }: Props) {
  return <div className={styles.field} data-value={value}>
    <label className="sr-only" htmlFor="message">{label}</label>
    <textarea id="message" ref={inputRef} aria-describedby={describedBy} dir={value ? 'auto' : direction} rows={1} maxLength={4000}
      value={value} placeholder={label} readOnly={readOnly} disabled={disabled} enterKeyHint="enter"
      onChange={event => onChange(event.currentTarget.value)} onKeyDown={handleEnter} onFocus={onFocus} onBlur={onBlur} onPaste={onPaste}/>
  </div>;
}
