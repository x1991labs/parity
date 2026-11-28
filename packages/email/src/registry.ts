import { render } from '@react-email/render';
import { PermanentEmailError } from './errors.ts';
import { cleanText } from './sanitize.ts';
import { runFailed } from './templates/parity/run-failed.tsx';
import type { TemplateDefinition, TemplateId, TemplateProps } from './types.ts';

/** One entry per template. Keys are `<product>/<name>` and must match TemplateProps. */
export const templates: { [K in TemplateId]: TemplateDefinition<TemplateProps[K]> } = {
  'parity/run-failed': runFailed,
};

export const templateIds = Object.keys(templates) as TemplateId[];

export async function renderEmail<T extends TemplateId>(
  template: T,
  props: TemplateProps[T],
): Promise<{ subject: string; html: string; text: string }> {
  const definition = Object.hasOwn(templates, template) ? templates[template] : undefined;
  if (!definition) throw new PermanentEmailError(`Unknown email template "${cleanText(String(template), 80)}"`);
  if (props === null || typeof props !== 'object') {
    throw new PermanentEmailError(`Template "${template}" requires a props object`);
  }
  const built = definition.build(props);
  const html = await render(built.element);
  // Subjects become a header: guarantee a single clean line whatever the template did.
  return { subject: cleanText(built.subject, 200), html, text: built.text };
}
