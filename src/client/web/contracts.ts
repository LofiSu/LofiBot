/** Response-compatible legacy operations are required until the v1 registry API replaces them. */
export interface ClientTransport {
  request(path: string, init?: RequestInit): Promise<Response>;
}
export interface SpeechSnapshot {
  catalog: unknown;
  remote: {
    [operation: string]: unknown;
  };
}
/** Host services only: no business state lives in this boundary. */
export interface HostCapabilities {
  standalone?: boolean;
  openWorkspace?: () => unknown;
  closeWorkspace?: () => unknown;
  pluginNavigation?: {
    openList(): unknown;
    openBundle?(packageName: string): unknown;
  };
  speech?: {
    subscribe(listener: () => void): () => void;
    getSnapshot(): SpeechSnapshot | null;
  };
}
