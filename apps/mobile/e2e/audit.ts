import type { Page } from "@playwright/test";

/**
 * What a thumb or an eye would stumble over on the screen as it is now, one
 * line each: sideways scrolling, controls that are too small, covered or have
 * no name, fields iOS would zoom in on, and text too faint to read.
 */
export function audit(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const TARGET = 44;
    /** Eight keys of a terminal share the width of the smallest phone. */
    const NARROWER = { ".tl-keys button": 36 };
    /** What scrolls sideways on purpose, by a swipe along it. */
    const SWIPED = ".settings-nav, .st-tabs, pre, table, .xterm *";
    /** What lies over the page until it is closed: it may cover anything. */
    const IN_FRONT = ".at-pop, #sidebar, .drawer-scrim";
    const problems = new Set<string>();

    const name = (element: Element): string => {
      const labelled = element.getAttribute("aria-labelledby");
      const text = (from: Element | null | undefined) => (from?.textContent ?? "").trim();
      const labels = (element as HTMLInputElement).labels;
      return (
        element.getAttribute("aria-label")?.trim() ||
        (labelled ?? "")
          .split(" ")
          .map((id) => text(id ? document.getElementById(id) : null))
          .join(" ")
          .trim() ||
        text(labels?.[0]) ||
        (element.matches("input, textarea, select") ? "" : text(element)) ||
        element.getAttribute("title")?.trim() ||
        ""
      );
    };
    const describe = (element: Element) =>
      `${element.tagName.toLowerCase()}.${String(element.getAttribute("class") ?? "").split(" ")[0]} "${name(element).slice(0, 40)}"`;

    const visible = (element: Element): boolean => {
      if (element.closest("[inert], [aria-hidden=true]")) return false;
      if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
        return false;
      const box = element.getBoundingClientRect();
      // For a screen reader alone (`.sr-only`), or folded away.
      if (box.width <= 1 || box.height <= 1) return false;
      for (let up = element.parentElement; up; up = up.parentElement) {
        const style = getComputedStyle(up);
        if (style.overflowX === "visible" && style.overflowY === "visible") continue;
        const clip = up.getBoundingClientRect();
        if (clip.width <= 1 || clip.height <= 1) return false;
      }
      return true;
    };

    // ---------- the page does not scroll sideways ----------
    const width = document.documentElement.clientWidth;
    for (const element of document.querySelectorAll("*")) {
      if (element.scrollWidth <= element.clientWidth + 1 || element.clientWidth < width / 2)
        continue;
      const scrolls = /auto|scroll/.test(getComputedStyle(element).overflowX);
      if (
        (scrolls || element.matches("html, body")) &&
        !element.matches(SWIPED) &&
        visible(element)
      )
        problems.add(`scrolls sideways: ${describe(element).slice(0, 60)}`);
    }

    // ---------- controls ----------
    const controls = document.querySelectorAll<HTMLElement>(
      "button, a[href], input, select, textarea, summary, [role=button], [role=tab], [role=menuitem], [role=menuitemradio], [role=option], [role=switch], [contenteditable=true]",
    );
    for (const control of controls) {
      if (!visible(control)) continue;
      const label = describe(control);
      if (name(control) === "") problems.add(`no name: ${label}`);

      if (
        control.matches("input:not([type=checkbox], [type=radio], [type=range]), select, textarea")
      ) {
        const size = Number.parseFloat(getComputedStyle(control).fontSize);
        if (size < 16) problems.add(`text of ${size}px in a field: ${label}`);
        // A path, an address or a name, not a message: iOS would write its first letter large.
        const asTyped = control.matches(
          "[spellcheck=false]:not([type=url], [type=password], [type=number], .xterm *, .ag-input)",
        );
        if (asTyped && !/^(off|none)$/.test(control.getAttribute("autocapitalize") ?? ""))
          problems.add(`starts with a capital: ${label}`);
      }

      control.scrollIntoView({ block: "nearest", inline: "nearest" });
      // A box is ticked by its whole label too.
      const row = control.matches("[type=checkbox], [type=radio]")
        ? control.closest("label")
        : null;
      const box = (row ?? control).getBoundingClientRect();
      let { width: wide, height: high } = box;
      // A larger area to tap, laid around a smaller control.
      for (const pseudo of ["::before", "::after"]) {
        const area = getComputedStyle(row ?? control, pseudo);
        if (area.content === "none" || area.position !== "absolute") continue;
        wide = Math.max(wide, Number.parseFloat(area.width) || 0);
        high = Math.max(high, Number.parseFloat(area.height) || 0);
      }
      const narrower = Object.entries(NARROWER).find(([which]) => control.matches(which));
      if (wide < (narrower?.[1] ?? TARGET) - 0.5 || high < TARGET - 0.5)
        problems.add(`${Math.round(wide)}x${Math.round(high)}: ${label}`);
      if (box.left < -1 || box.right > width + 1) {
        if (!control.parentElement?.closest(SWIPED))
          problems.add(`off the side of the screen: ${label}`);
      }

      // A control that is switched off lets the tap through to what is behind it.
      if (control.matches(":disabled")) continue;
      const own = control.getBoundingClientRect();
      const x = own.left + own.width / 2;
      const y = own.top + own.height / 2;
      if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) continue;
      const hit = document.elementFromPoint(x, y);
      if (hit?.closest(IN_FRONT) && !control.closest(IN_FRONT)) continue;
      if (control.matches(".drawer-scrim")) continue;
      if (hit && !control.contains(hit) && !hit.contains(control) && !row?.contains(hit))
        problems.add(`covered by ${describe(hit)}: ${label}`);
    }

    // ---------- text ----------
    type Colour = [number, number, number, number];
    const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const parse = (css: string): Colour => {
      if (!canvas) return [0, 0, 0, 0];
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = css;
      canvas.fillRect(0, 0, 1, 1);
      const [r = 0, g = 0, b = 0, a = 0] = canvas.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    const over = (top: Colour, under: Colour): Colour => [
      top[0] * top[3] + under[0] * (1 - top[3]),
      top[1] * top[3] + under[1] * (1 - top[3]),
      top[2] * top[3] + under[2] * (1 - top[3]),
      1,
    ];
    const light = ([r, g, b]: Colour) => {
      const part = (value: number) => {
        const share = value / 255;
        return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * part(r) + 0.7152 * part(g) + 0.0722 * part(b);
    };
    /** What is painted behind it, as far as plain colours go. */
    const behind = (element: Element): Colour => {
      const layers: Colour[] = [];
      for (let up: Element | null = element; up; up = up.parentElement) {
        const colour = parse(getComputedStyle(up).backgroundColor);
        if (colour[3] > 0) layers.push(colour);
        if (colour[3] === 1) break;
      }
      let result: Colour = [255, 255, 255, 1];
      for (const layer of layers.reverse()) result = over(layer, result);
      return result;
    };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent?.trim();
      const element = node.parentElement;
      if (!text || !element || !visible(element)) continue;
      // What is switched off is faint on purpose. A terminal has its own colours.
      if (element.closest(":disabled, [aria-disabled=true], .xterm, script, style, option"))
        continue;
      const style = getComputedStyle(element);
      let shown = parse(style.color);
      let opacity = 1;
      for (let up: Element | null = element; up; up = up.parentElement)
        opacity *= Number.parseFloat(getComputedStyle(up).opacity);
      shown = [shown[0], shown[1], shown[2], shown[3] * opacity];
      const back = behind(element);
      const [a, b] = [light(over(shown, back)), light(back)];
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      const size = Number.parseFloat(style.fontSize);
      const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
      if (ratio < (large ? 3 : 4.5) - 0.05)
        problems.add(
          `contrast ${ratio.toFixed(1)}: ${describe(element).split(" ")[0]} "${text.slice(0, 30)}"`,
        );
      if (size < 11) problems.add(`text of ${size}px: "${text.slice(0, 30)}"`);
    }
    return [...problems];
  });
}

export interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** Gives the page the edges of a phone with a dynamic island: WebKit on a Mac has none. */
export async function withInsets(page: Page, insets: Insets): Promise<void> {
  await page.route(/\.css(\?|$)/, async (route) => {
    const answer = await route.fetch();
    const body = (await answer.text()).replace(
      /env\(safe-area-inset-(top|right|bottom|left)[^)]*\)/g,
      (_, side: keyof Insets) => `${insets[side]}px`,
    );
    await route.fulfill({ response: answer, body });
  });
}

/** Controls that stay under the island, a rounded side or the home indicator, one line each. */
export function underEdges(page: Page, insets: Insets): Promise<string[]> {
  return page.evaluate((edge) => {
    const problems: string[] = [];
    for (const control of document.querySelectorAll<HTMLElement>(
      "button, a[href], input, select, textarea, [role=alertdialog], [role=status]",
    )) {
      if (control.closest("[inert], [aria-hidden=true], .sr-only, .drawer-scrim")) continue;
      if (!control.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      control.scrollIntoView({ block: "center", inline: "center" });
      const box = control.getBoundingClientRect();
      if (box.width <= 1 || box.height <= 1) continue;
      const sides = [
        box.top < edge.top - 0.5 && "top",
        box.left < edge.left - 0.5 && "left",
        box.right > innerWidth - edge.right + 0.5 && "right",
        box.bottom > innerHeight - edge.bottom + 0.5 && "bottom",
      ].filter(Boolean);
      if (sides.length === 0) continue;
      const name = control.getAttribute("aria-label") ?? control.textContent ?? "";
      problems.push(`${sides.join(", ")}: ${control.className} "${name.trim().slice(0, 30)}"`);
    }
    return problems;
  }, insets);
}
