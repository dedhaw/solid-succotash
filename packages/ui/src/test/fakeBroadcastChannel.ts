/**
 * An in-process `BroadcastChannel` for tests that stand in for several of the
 * app's windows. Like the real one it delivers to every other open channel of
 * the same name and never to the sender; unlike it, delivery is synchronous.
 *
 *     vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
 */
export class FakeBroadcastChannel extends EventTarget {
  private static open = new Set<FakeBroadcastChannel>();

  /** Closes every channel, so windows left over from an earlier test go quiet. */
  static reset(): void {
    FakeBroadcastChannel.open.clear();
  }

  constructor(readonly name: string) {
    super();
    FakeBroadcastChannel.open.add(this);
  }

  postMessage(message: unknown): void {
    if (!FakeBroadcastChannel.open.has(this)) return;
    for (const other of [...FakeBroadcastChannel.open]) {
      if (other === this || other.name !== this.name) continue;
      other.dispatchEvent(new MessageEvent("message", { data: structuredClone(message) }));
    }
  }

  close(): void {
    FakeBroadcastChannel.open.delete(this);
  }
}
