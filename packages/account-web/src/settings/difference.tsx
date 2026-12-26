// "What's the difference?": Skills, Plugins and Approved scripts are easily taken for one another, so each of the three
// pages can say what each is. The button ends the page's line, and its answer opens over the page's list.
import { useId, useState, type ReactNode } from 'react';

/** `learnMore`: the documentation's address for this page. */
export function useDifference(learnMore: string | undefined): { button: ReactNode; answer: ReactNode } {
  const [open, setOpen] = useState(false);
  const id = useId();
  return {
    button: <button type="button" className="rounded-sm underline underline-offset-2" aria-expanded={open} aria-controls={id} onClick={() => setOpen((now) => !now)}>What’s the difference?</button>,
    answer: open ? <div id={id} className="-mt-3 mb-5 flex max-w-2xl flex-col gap-2 rounded-xl bg-muted px-4 py-3 text-body text-foreground">
      <ul className="flex flex-col gap-1">
        <li><strong className="font-medium">Skill:</strong> tells an agent <em>how</em> to do something.</li>
        <li><strong className="font-medium">Plugin:</strong> lets an agent <em>use another app</em>.</li>
        <li><strong className="font-medium">Approved script:</strong> a fixed command an agent may run <em>with secrets</em>, after a person has checked it.</li>
      </ul>
      {learnMore ? <a href={`https://docs.gitspace.sh${learnMore}`} target="_blank" rel="noreferrer" className="text-caption underline underline-offset-2">Learn more</a> : null}
    </div> : null,
  };
}
