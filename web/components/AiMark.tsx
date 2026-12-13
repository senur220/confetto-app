'use client';
// The AI mark (accessible name "Generat cu AI"), same markup as AI_MARK in lib/confetto. useId keeps each gradient id unique.
import { useId } from 'react';
import { aiMarkSvg } from '../lib/confetto';

export function AiMark({ className = '' }: { className?: string }) {
  const id = 'aimark' + useId().replace(/[^a-zA-Z0-9_-]/g, '');
  return (
    <span className={`ai-mark ${className}`} role="img" aria-label="Generat cu AI" data-clear="">
      <span className="ai-mark__star" dangerouslySetInnerHTML={{ __html: aiMarkSvg(id) }} />
      <span className="ai-mark__ai" aria-hidden="true">AI</span>
    </span>
  );
}
