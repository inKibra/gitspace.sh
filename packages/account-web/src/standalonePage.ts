/* A page rendered outside the app's shell. styles.css keeps the document from
   scrolling only where there is a shell, so such a page is as tall as its
   content and the document scrolls it, wherever the pointer is. Nothing in it
   scrolls by itself: what must stay in sight is `sticky`. Children centre with
   `my-auto`, which falls back to the top when they are taller than the window. */
export const STANDALONE_PAGE = 'flex min-h-dvh flex-col bg-background text-foreground antialiased';
