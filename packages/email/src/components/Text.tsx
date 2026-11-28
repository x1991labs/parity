import type { CSSProperties, ReactNode } from 'react';
import { cls, font, light, type Tone } from '../theme.ts';

const WRAP: CSSProperties = { wordBreak: 'break-word', overflowWrap: 'anywhere' };

export function Heading({ children }: { children: ReactNode }) {
  return (
    <h1
      className={cls.text}
      style={{
        margin: 0,
        fontFamily: font.sans,
        fontSize: 20,
        lineHeight: '28px',
        fontWeight: 600,
        letterSpacing: '-0.015em',
        color: light.text,
        ...WRAP,
      }}
    >
      {children}
    </h1>
  );
}

export interface TextProps {
  children: ReactNode;
  tone?: Tone;
  size?: 12 | 13 | 14 | 15;
  mono?: boolean;
  style?: CSSProperties;
}

/** Body copy. `tone` picks the themed colour; both the inline light value and the dark hook are set. */
export function Text({ children, tone = 'text', size = 15, mono = false, style }: TextProps) {
  return (
    <p
      className={cls[tone]}
      style={{
        margin: 0,
        fontFamily: mono ? font.mono : font.sans,
        fontSize: size,
        lineHeight: size >= 14 ? '24px' : '20px',
        color: light[tone],
        ...WRAP,
        ...style,
      }}
    >
      {children}
    </p>
  );
}

/** Small uppercase-free section label ("Top changes"). */
export function Label({ children }: { children: ReactNode }) {
  return (
    <p
      className={cls.text3}
      style={{ margin: 0, fontFamily: font.sans, fontSize: 12, lineHeight: '18px', fontWeight: 500, color: light.text3 }}
    >
      {children}
    </p>
  );
}
