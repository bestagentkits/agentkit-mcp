// The preview Worker. See README.md.
import type { Platform } from './app.js';
import { createPreviewHandler, type PreviewEnv } from './handler.js';
import type { Socket } from './websocket.js';

declare const WebSocketPair: new () => { 0: unknown; 1: Socket };

const platform: Platform = {
  pair() {
    const pair = new WebSocketPair();
    return [pair[0], pair[1]];
  },
  upgrade: (client, headers) => new Response(null, { status: 101, headers, webSocket: client } as ResponseInit),
};

/** One per isolate: what was checked and counted is kept between requests. */
let handle: ((request: Request) => Promise<Response>) | undefined;

export default {
  fetch(request: Request, env: PreviewEnv): Promise<Response> {
    handle ??= createPreviewHandler(env, platform);
    return handle(request);
  },
};
