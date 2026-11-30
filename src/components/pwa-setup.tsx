'use client';
import { useEffect } from 'react';
export function PwaSetup() {
  useEffect(() => {
    if (process.env.NODE_ENV === 'production' && window.isSecureContext && 'serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js').catch(() => {});
  }, []);
  return null;
}
