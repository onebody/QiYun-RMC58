import assert from "node:assert/strict";
import { test } from "vitest";

import { createSerialCleanup } from "./serial-cleanup.mjs";

function fakeSerial() {
  const state = { removed: [], closeCallback: null, closed: false };
  return {
    state,
    off(event, handler) {
      state.removed.push([event, handler]);
    },
    close(callback) {
      state.closeCallback = callback;
    },
  };
}

test("旧串口清理不会删除已经接管同一 endpoint 的新页面", async () => {
  const endpoint = "serial:/dev/cty-test";
  const oldSocket = {};
  const newSocket = {};
  const pages = new Map([[endpoint, oldSocket]]);
  const serial = fakeSerial();
  const onData = () => {};
  const onError = () => {};
  let afterClose = 0;
  const { cleanup, release } = createSerialCleanup({
    socket: oldSocket,
    endpoint,
    serial,
    pages,
    onData,
    onError,
    afterClose: () => {
      afterClose += 1;
    },
  });

  pages.set(endpoint, newSocket);
  release();

  assert.equal(pages.get(endpoint), newSocket);
  assert.deepEqual(serial.state.removed, [["data", onData], ["error", onError]]);
  assert.equal(afterClose, 0);

  serial.state.closed = true;
  serial.state.closeCallback();
  await cleanup;
  assert.equal(afterClose, 1);
});

test("清理 Promise 等待 serial.close 回调，旧映射只在仍属于自己时删除", async () => {
  const endpoint = "serial:/dev/cty-test";
  const socket = {};
  const pages = new Map([[endpoint, socket]]);
  const serial = fakeSerial();
  const { cleanup, release } = createSerialCleanup({
    socket,
    endpoint,
    serial,
    pages,
    onData: () => {},
    onError: () => {},
  });

  let settled = false;
  void cleanup.then(() => {
    settled = true;
  });
  release();
  await Promise.resolve();

  assert.equal(settled, false);
  assert.equal(pages.has(endpoint), false);

  serial.state.closeCallback();
  await cleanup;
  assert.equal(settled, true);
});
