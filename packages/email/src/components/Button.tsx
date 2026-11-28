import { Button as EmailButton } from '@react-email/components';
import type { ReactNode } from 'react';
import { cls, font, light, radius } from '../theme.ts';

/**
 * The single primary action. Solid near-black in light, near-white in dark. `href` must already
 * be a validated http(s) URL (templates validate props before rendering).
 */
export function Button({ href, children }: { href: string; children: ReactNode }) {
  return (
    <EmailButton
      href={href}
      className={cls.button}
      style={{
        display: 'inline-block',
        backgroundColor: light.buttonBg,
        color: light.buttonText,
        borderRadius: radius.sm,
        padding: '11px 20px',
        fontFamily: font.sans,
        fontSize: 14,
        lineHeight: '20px',
        fontWeight: 500,
        textDecoration: 'none',
        textAlign: 'center',
      }}
    >
      {children}
    </EmailButton>
  );
}
