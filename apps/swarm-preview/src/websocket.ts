// The Worker joins the two sides of a WebSocket itself, so that it can count what passes and close both
// sides once the session or the preview has ended.

/** Within the 30 seconds in which a socket has to close, including the wait for an answer. */
export const RECHECK_MS = 20_000;

/** What a message carries (`data`) and what a close does (`code`, `reason`). */
export interface SocketEvent {
  data: string | ArrayBuffer;
  code: number;
  reason: string;
}

/** The part of a Workers WebSocket that is used here. */
export interface Socket {
  binaryType?: string;
  accept(): void;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'message' | 'close' | 'error', listener: (event: SocketEvent) => void): void;
}

export function join(
  visitor: Socket,
  app: Socket,
  rules: {
    take: (bytes: number) => Promise<boolean>;
    stillOpen: () => Promise<boolean>;
    done: () => void;
  },
): void {
  let over = false;
  const shut = (socket: Socket, code: number, reason: string) => {
    // 1004, 1005 and 1006 describe a close and may not be sent.
    const sendable = (code >= 3000 && code < 5000) || (code >= 1000 && code <= 1014 && (code < 1004 || code > 1006));
    try {
      socket.close(sendable ? code : 1000, reason.slice(0, 120));
    } catch {
      // Closed already.
    }
  };
  const close = (code: number, reason: string) => {
    if (over) return;
    over = true;
    clearInterval(timer);
    shut(visitor, code, reason);
    shut(app, code, reason);
    rules.done();
  };
  const timer = setInterval(async () => {
    if (!(await rules.stillOpen())) close(1008, 'The preview was closed.');
  }, RECHECK_MS);
  const pipe = (from: Socket, to: Socket) => {
    // Messages keep their order although each waits for its share of the traffic limit.
    let queue = Promise.resolve();
    from.addEventListener('message', (event) => {
      queue = queue.then(async () => {
        const { data } = event;
        const bytes = typeof data === 'string' ? new TextEncoder().encode(data).byteLength : data.byteLength;
        if (over) return;
        if (!(await rules.take(bytes))) return close(1008, 'The preview reached its traffic limit.');
        try {
          if (!over) to.send(data);
        } catch {
          close(1011, 'The connection broke.');
        }
      });
    });
    from.addEventListener('close', (event) => {
      queue = queue.then(() => close(event.code, event.reason));
    });
    from.addEventListener('error', () => close(1011, 'The connection broke.'));
  };
  for (const socket of [visitor, app]) {
    socket.binaryType = 'arraybuffer';
    socket.accept();
  }
  pipe(visitor, app);
  pipe(app, visitor);
}
