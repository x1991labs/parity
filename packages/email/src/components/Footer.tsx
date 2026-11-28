import type { ReactNode } from 'react';
import { cls, font, light } from '../theme.ts';

export interface FooterProps {
  /** Why the recipient got this email — one plain sentence. */
  reason: ReactNode;
  /** Validated http(s) URL. */
  unsubscribeUrl: string;
  unsubscribeLabel?: string;
  /** e.g. "Parity is an x1991 Labs product." Defaults to just "x1991 Labs". */
  company?: string;
}

export function Footer({ reason, unsubscribeUrl, unsubscribeLabel = 'Unsubscribe from these emails', company = 'x1991 Labs' }: FooterProps) {
  const base = { margin: 0, fontFamily: font.sans, fontSize: 12, lineHeight: '18px', color: light.text3 } as const;
  return (
    <div style={{ padding: '20px 4px 0' }}>
      <p className={cls.text3} style={{ ...base, wordBreak: 'break-word' }}>
        {reason}{' '}
        <a href={unsubscribeUrl} className={cls.text2} style={{ color: light.text2, textDecoration: 'underline' }}>
          {unsubscribeLabel}
        </a>
        .
      </p>
      <p className={cls.text3} style={{ ...base, marginTop: 12 }}>
        {company}
      </p>
    </div>
  );
}
