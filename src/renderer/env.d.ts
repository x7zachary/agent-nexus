import type { NexusIpcApi } from '../shared/types';

declare global {
  interface Window {
    nexusApi?: NexusIpcApi;
  }
}

export {};
