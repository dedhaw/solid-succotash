/** Stand-ins for what jsdom does not have: sizes that change. Tests only. */

/**
 * A `ResizeObserver` a test drives by hand: `resize(element)` tells every
 * observer that watches the element, as a browser does after layout.
 *
 *     vi.stubGlobal("ResizeObserver", FakeResizeObserver);
 */
export class FakeResizeObserver {
  private static live = new Set<FakeResizeObserver>();
  private readonly watched = new Set<Element>();

  static reset(): void {
    FakeResizeObserver.live.clear();
  }

  static watches(element: Element): boolean {
    return [...FakeResizeObserver.live].some((observer) => observer.watched.has(element));
  }

  static resize(element: Element): void {
    for (const observer of [...FakeResizeObserver.live]) {
      if (observer.watched.has(element)) observer.callback();
    }
  }

  constructor(private readonly callback: () => void) {
    FakeResizeObserver.live.add(this);
  }

  observe(element: Element): void {
    this.watched.add(element);
  }

  unobserve(element: Element): void {
    this.watched.delete(element);
  }

  disconnect(): void {
    this.watched.clear();
  }
}
