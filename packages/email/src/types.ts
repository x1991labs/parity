import type { ReactElement } from 'react';

/** Extend as products ship. Adding one = a folder in templates/, a sender, and registry entries. */
export type Product = 'parity';

export interface RunFailedProps {
  projectName: string;
  orgName: string;
  runUrl: string;
  baselineRevision?: string;
  candidateRevision?: string;
  pullRequest?: number;
  repository?: string;
  summary: { total: number; unchanged: number; changed: number; errors: number; inconclusive: number };
  topChanges: { scenario: string; message: string }[];
  unsubscribeUrl: string;
}

/** Template id → props. The key is always `<product>/<name>`. */
export interface TemplateProps {
  'parity/run-failed': RunFailedProps;
}

export type TemplateId = keyof TemplateProps;

export interface BuiltEmail {
  subject: string;
  element: ReactElement;
  text: string;
}

export interface TemplateDefinition<P> {
  product: Product;
  /** Validates and sanitises props (throws PermanentEmailError on bad input), then builds all three parts. */
  build(props: P): BuiltEmail;
  /** Named example props; `default` is required. Used by previews and tests. */
  fixtures: { default: P } & Record<string, P>;
}

export interface EmailMessage {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  idempotencyKey: string;
  tags?: Record<string, string>;
  headers?: Record<string, string>;
}

export interface EmailProvider {
  readonly name: 'resend' | 'local';
  send(message: EmailMessage): Promise<{ id: string }>;
}
