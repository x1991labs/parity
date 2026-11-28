import type { ReactNode } from 'react';
import { cls, font, light, type Tone } from '../theme.ts';

export interface StatProps {
  label: string;
  value: string;
  /** Colour of the figure. Use semantic tones only when the number means something. */
  tone?: Tone;
}

/** A row of 2–4 figures. Four across from 360px up; wraps to 2×2 on narrower screens. */
export function StatRow({ children }: { children: ReactNode }) {
  return (
    <table role="presentation" width="100%" cellPadding={0} cellSpacing={0} border={0} style={{ width: '100%', borderCollapse: 'collapse' }}>
      <tbody>
        <tr>{children}</tr>
      </tbody>
    </table>
  );
}

export function Stat({ label, value, tone = 'text' }: StatProps) {
  return (
    <td className={cls.stat} width="25%" style={{ width: '25%', padding: 0, verticalAlign: 'top', textAlign: 'left' }}>
      <div
        className={cls[tone]}
        style={{
          fontFamily: font.sans,
          fontSize: 22,
          lineHeight: '28px',
          fontWeight: 600,
          letterSpacing: '-0.02em',
          color: light[tone],
        }}
      >
        {value}
      </div>
      <div className={cls.text3} style={{ fontFamily: font.sans, fontSize: 11, lineHeight: '16px', color: light.text3 }}>
        {label}
      </div>
    </td>
  );
}
