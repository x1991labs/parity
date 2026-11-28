import { runFailed } from '../templates/parity/run-failed.tsx';

/** Entry for `npm run preview` (React Email dev server): one default-exported component per file. */
export default function ParityRunFailedPreview() {
  return runFailed.build(runFailed.fixtures.default).element;
}
