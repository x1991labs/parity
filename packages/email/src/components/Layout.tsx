import { Body, Container, Head, Html, Preview, Section } from '@react-email/components';
import type { ReactNode } from 'react';
import { baseCss, cls, darkCss, font, light, maxWidth, outlookDarkCss, radius } from '../theme.ts';

export interface LayoutProps {
  /** Plain-text wordmark shown above the card, e.g. "Parity". */
  wordmark: string;
  /** Inbox preview line (preheader). Not visible in the opened email. */
  preview: string;
  /** Rendered below the card, usually <Footer>. */
  footer?: ReactNode;
  children: ReactNode;
}

/**
 * Shared shell for every product's transactional email: page background, wordmark, one bordered
 * surface card, footer. Table-based via React Email, max 560px, light theme inline with dark
 * overrides in <style>.
 */
export function Layout({ wordmark, preview, footer, children }: LayoutProps) {
  return (
    <Html lang="en" dir="ltr">
      <Head>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="color-scheme" content="light dark" />
        <meta name="supported-color-schemes" content="light dark" />
        <meta name="format-detection" content="telephone=no, date=no, address=no, email=no, url=no" />
        <style dangerouslySetInnerHTML={{ __html: baseCss }} />
        <style dangerouslySetInnerHTML={{ __html: darkCss }} />
        <style dangerouslySetInnerHTML={{ __html: outlookDarkCss }} />
      </Head>
      <Body
        className={cls.bg}
        style={{ margin: 0, padding: 0, backgroundColor: light.bg, fontFamily: font.sans, color: light.text }}
      >
        <Preview>{preview}</Preview>
        <Section className={`${cls.bg} ${cls.outer}`} style={{ backgroundColor: light.bg, padding: '36px 12px 44px' }}>
          <Container style={{ maxWidth, width: '100%', margin: '0 auto' }}>
            <div
              className={cls.text}
              style={{
                padding: '0 4px 18px',
                fontFamily: font.sans,
                fontSize: 16,
                lineHeight: '24px',
                fontWeight: 600,
                letterSpacing: '-0.01em',
                color: light.text,
              }}
            >
              {wordmark}
            </div>
            <Section
              className={`${cls.surface} ${cls.border} ${cls.card}`}
              style={{
                backgroundColor: light.surface,
                border: `1px solid ${light.border}`,
                borderRadius: radius.md,
                padding: '30px 30px 32px',
              }}
            >
              {children}
            </Section>
            {footer}
          </Container>
        </Section>
      </Body>
    </Html>
  );
}
