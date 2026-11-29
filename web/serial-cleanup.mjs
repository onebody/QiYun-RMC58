export function createSerialCleanup({ socket, endpoint, serial, pages, onData, onError, afterClose, onReleased }) {
  let finish;
  let released = false;
  const cleanup = new Promise((resolve) => {
    finish = resolve;
  });

  const release = () => {
    if (released) return cleanup;
    released = true;
    if (pages.get(endpoint) === socket) pages.delete(endpoint);
    serial.off("data", onData);
    serial.off("error", onError);
    serial.close(() => {
      try {
        afterClose?.();
        onReleased?.();
      } finally {
        finish();
      }
    });
    return cleanup;
  };

  return { cleanup, release };
}
