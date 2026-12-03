import type { GitSpaceDomains } from '@gitspace/protocol-environment/domains';
import { appForLocation } from './app-choice.js';
import { installDomains } from './install-domains.js';
import { IconProvider, ShapeProvider, SizeProvider, TooltipProvider, untitledIcons } from '@gitspace/ui';
import { MotionConfig } from 'framer-motion';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MarketingRouter } from './MarketingSite.js';
import { OperatorApp } from './OperatorApp.js';
import { PlatformApp } from './PlatformApp.js';
import { restoreAppearance } from './appearance.js';
import '@gitspace/ui/fluid-theme.css';

const root = document.getElementById('root');
if (!root) throw new Error('GitSpace operator root element is missing');

restoreAppearance();
// The install's domains, named by the Worker that served this page (the site's handles and links name them): shown,
// not assumed, when the page names invalid ones.
let domains: GitSpaceDomains;
try {
  domains = installDomains();
} catch (error) {
  root.textContent = error instanceof Error ? error.message : String(error);
  throw error;
}
const app = appForLocation(window.location, domains);
createRoot(root).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <ShapeProvider defaultShape="rounded">
        <SizeProvider defaultSize="default">
          <IconProvider icons={untitledIcons}>
            <TooltipProvider>
              {app === 'operator' ? <OperatorApp /> : app === 'marketing' ? <MarketingRouter /> : <PlatformApp />}
            </TooltipProvider>
          </IconProvider>
        </SizeProvider>
      </ShapeProvider>
    </MotionConfig>
  </StrictMode>,
);
