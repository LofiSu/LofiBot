import React from 'react';
import { createRoot } from 'react-dom/client';
import { createClientUI, mountClient } from './client.mjs';

/** WebView uses the same composed workspace as dsh. The bootstrap supplies its
 * authenticated transport, real xterm terminalFactory and native host callbacks. */
export function mountDesktopClient(container, transport, host = {}) {
  const ui = createClientUI(React, { transport, host: { ...host, standalone: true } });
  return mountClient(container, { createRoot }, React, ui);
}
export { createClientUI, mountClient } from './client.mjs';
