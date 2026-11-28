import type { ReactNode } from 'react';
import { cls, font, light } from '../theme.ts';

/** Quiet label → value lines for context (repository, revisions). Values are set in mono. */
export function KeyValueList({ children }: { children: ReactNode }) {
  return (
    <table role="presentation" width="100%" cellPadding={0} cellSpacing={0} border={0} style={{ width: '100%', borderCollapse: 'collapse' }}>
      <tbody>{children}</tbody>
    </table>
  );
}

export function KeyValue({ label, children }: { label: string; children: ReactNode }) {
  return (
    <tr>
      <td
        className={cls.text3}
        width="96"
        style={{ width: 96, padding: '2px 8px 2px 0', verticalAlign: 'top', fontFamily: font.sans, fontSize: 13, lineHeight: '20px', color: light.text3 }}
      >
        {label}
      </td>
      <td
        className={cls.text}
        style={{
          padding: '2px 0',
          verticalAlign: 'top',
          fontFamily: font.mono,
          fontSize: 13,
          lineHeight: '20px',
          color: light.text,
          wordBreak: 'break-word',
          overflowWrap: 'anywhere',
        }}
      >
        {children}
      </td>
    </tr>
  );
}
