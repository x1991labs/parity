import { cls, light } from '../theme.ts';

/** 1px rule. A bordered div rather than <hr>, whose default styling varies between clients. */
export function Divider({ space = 20 }: { space?: number }) {
  return (
    <div
      className={cls.border}
      style={{ borderTop: `1px solid ${light.border}`, margin: `${space}px 0`, height: 0, lineHeight: 0, fontSize: 0 }}
    />
  );
}

export function Spacer({ height }: { height: number }) {
  return <div style={{ height, lineHeight: `${height}px`, fontSize: 0 }}>&nbsp;</div>;
}
