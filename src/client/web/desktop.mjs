import React from 'react';
import { createRoot } from 'react-dom/client';
import { createClientUI, mountClient } from './client.mjs';

/** WebView bootstrap supplies its authenticated backend transport explicitly. */
export function mountDesktopClient(container, transport, host = {}) {
  const ui = createClientUI(React, { transport, host: { ...host, standalone: true } });
  return mountClient(container, { createRoot }, React, ui);
}
export { createClientUI, mountClient } from './client.mjs';
