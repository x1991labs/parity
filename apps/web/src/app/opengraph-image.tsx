import { ImageResponse } from 'next/og';
import { SITE } from '@/lib/site';

export const alt = `${SITE.name} — ${SITE.tagline}`;
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

/** Monochrome social card: the mark, the headline and the product description. */
export default function OpenGraphImage() {
  return new ImageResponse(
    (
      <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: 72, background: '#0a0a0b', color: '#ededeb', fontFamily: 'sans-serif' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 18, fontSize: 34, fontWeight: 600 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
            <div style={{ width: 40, height: 11, borderRadius: 3, background: '#ededeb' }} />
            <div style={{ width: 40, height: 11, borderRadius: 3, background: '#ededeb', opacity: 0.38 }} />
          </div>
          {SITE.name}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          <div style={{ fontSize: 84, fontWeight: 600, letterSpacing: -3, lineHeight: 1.05 }}>Your code changed.</div>
          <div style={{ fontSize: 84, fontWeight: 600, letterSpacing: -3, lineHeight: 1.05, color: '#6e6e69' }}>Did its behaviour?</div>
          <div style={{ marginTop: 34, fontSize: 28, lineHeight: 1.4, color: '#a1a19c', maxWidth: 900 }}>{SITE.description}</div>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 22, color: '#6e6e69' }}>
          <span>Behavioural regression testing for APIs</span>
          <span>{SITE.company}</span>
        </div>
      </div>
    ),
    size,
  );
}
