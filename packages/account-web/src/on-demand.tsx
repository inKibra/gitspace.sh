// Parts of the page loaded when first needed. A release removes the former one's files, so a tab left open through it can
// ask for a part that is gone. Only a reload helps, and only what needed the part says so: the rest of the page stays.
import { Button, useShape } from '@gitspace/ui';
import { Component, type ReactNode } from 'react';

/** Whether `error` is the browser failing to load a part: Chrome's, Firefox's and Safari's words, and Vite's for a style. */
export function partMissing(error: unknown): boolean {
  return error instanceof Error && /dynamically imported module|importing a module script failed|unable to preload css/iu.test(error.message);
}

/** In place of what could not load. `what` it is: "This diagram". */
export function PartMissing({ what }: { what: string }) {
  const shape = useShape();
  return <div role="group" aria-label="Part that needs a reload" className={`my-2 flex flex-wrap items-center gap-2 border border-border bg-surface-2 px-3 py-2 text-caption text-muted-foreground ${shape.container}`}>
    <span className="min-w-0 flex-1 basis-48">{what} needs a part of GitSpace that did not load. Reload the page to see it; your draft is kept.</span>
    <Button variant="secondary" size="compact" onClick={() => window.location.reload()}>Reload</Button>
  </div>;
}

/** Around a part loaded with `lazy`. Any error but a missing part goes on to the page's own boundary. */
export class PartBoundary extends Component<{ what: string; children: ReactNode }, { error: unknown }> {
  override state: { error: unknown } = { error: null };
  static getDerivedStateFromError(error: unknown) { return { error }; }
  override render() {
    if (this.state.error === null) return this.props.children;
    if (!partMissing(this.state.error)) throw this.state.error;
    return <PartMissing what={this.props.what} />;
  }
}
