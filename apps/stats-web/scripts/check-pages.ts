import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { PATHS } from "../src/site.ts";

// `pnpm --filter @mytuums-gaming/stats-web check:pages`: opens every page of a running
// stats-web in a real browser, in both languages and both themes, and looks for what a unit
// test cannot see. `--origin=<url>` checks another server, `--screenshots=<folder>` keeps
// pictures. It needs the agent-browser CLI, and its own sessions leave other browsers alone.

const { values: options } = parseArgs({
  options: {
    origin: { type: "string", default: "http://localhost:3011" },
    screenshots: { type: "string" },
  },
});
const { origin, port } = new URL(options.origin);

/**
 * The narrowest phone, the usual Android one, then every width where the layout changes,
 * where it breaks first.
 */
const WIDTHS = [320, 360, 384, 640, 768, 1024, 1280];
const MIN_TARGET_PX = 24;
const PAGES = [
  ...Object.values(PATHS).map((path) => ({ path, status: 200 })),
  { path: "/no-such-page", status: 404 },
].flatMap(({ path, status }) => [
  { path, status },
  { path: path === "/" ? "/fr" : `/fr${path}`, status },
]);

/** What `agent-browser batch --json` prints for one command. */
type Reply = {
  command: string[];
  error: string | null;
  result: {
    messages?: { type: string; text: string }[];
    errors?: { text: string }[];
    requests?: { url: string; status?: number; resourceType: string }[];
    cookies?: { name: string }[];
    violations?: { id: string; help: string; nodes: { target: string[] }[] }[];
    result?: string[] | null;
  } | null;
};

async function browser(session: string, commands: string[][]): Promise<Reply[]> {
  const child = spawn("agent-browser", ["--session", session, "batch", "--json"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  // Rejects when agent-browser is not installed.
  await once(child, "spawn");
  child.stdin.end(JSON.stringify(commands));
  // SAFETY: the format of agent-browser 0.37; `check` reports a field that goes missing.
  return JSON.parse(await text(child.stdout)) as Reply[];
}

/** Runs in the page, as text: it can use nothing from outside itself. */
function chooseTheme(isLight: boolean) {
  if (document.documentElement.classList.contains("dark") === isLight)
    document.querySelector<HTMLElement>("[data-theme-toggle]")?.click();
}

/** Runs in the page, as text: it can use nothing from outside itself. */
async function inspect({ isLight, minTarget }: { isLight: boolean; minTarget: number }) {
  await document.fonts.ready;
  const problems: string[] = [];
  const root = document.documentElement;
  const isBordered = (element: Element) => {
    const { borderTopWidth, borderTopColor } = getComputedStyle(element);
    return borderTopWidth !== "0px" && !/^rgba\(0, 0, 0, 0\)$/.test(borderTopColor);
  };
  const name = (element: Element) =>
    `<${element.localName}> "${element.textContent.trim().slice(0, 40)}"`;

  const color = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content;
  if (root.classList.contains("dark") === isLight || color !== (isLight ? "#f7f7f8" : "#09090b"))
    problems.push("does not show the chosen theme");

  // The matches behind "Show more" count too.
  document.querySelector<HTMLElement>("[data-show-more]")?.click();
  if (document.querySelector("[data-more][hidden]")) problems.push("Show more shows nothing");

  if (root.scrollWidth > innerWidth)
    problems.push(`scrolls sideways by ${root.scrollWidth - innerWidth} px`);
  for (const element of document.body.querySelectorAll(":not(.sr-only)"))
    if (element.clientWidth && element.scrollWidth > element.clientWidth + 1)
      problems.push(`${name(element)} is wider than its box`);
  // `wrap-break-word` cuts a word that does not fit, and then nothing is wider than its box.
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const word = document.createRange();
  for (let node = texts.nextNode(); node; node = texts.nextNode())
    for (const { 0: letters, index } of (node.nodeValue ?? "").matchAll(/[\p{L}\p{N}]+/gu)) {
      word.setStart(node, index);
      word.setEnd(node, index + letters.length);
      if (word.getClientRects().length > 1) problems.push(`"${letters}" is cut in two`);
    }

  const row = [...(document.querySelector("header")?.children ?? [])]
    .filter((element) => element.checkVisibility())
    .map((element) => element.getBoundingClientRect());
  if (new Set(row.map(({ top, height }) => Math.round(top + height / 2))).size !== 1)
    problems.push("the header is not on one row");

  for (const box of document.querySelectorAll('[class*="ring-1"], [class*="border-"]'))
    if (box.parentElement?.closest('[class*="ring-1"]') && isBordered(box))
      problems.push(`${name(box)} is a bordered box inside another`);

  // On keyboard focus, each tooltip opens inside the window.
  for (const tip of document.querySelectorAll<HTMLElement>(".tip")) {
    const trigger = tip.matches("[tabindex]") ? tip : tip.querySelector("button");
    const boxes = [...tip.querySelectorAll(".tip-content")];
    if (!trigger?.checkVisibility() || !boxes.length) continue;
    trigger.focus({ focusVisible: true });
    await Promise.all(boxes.flatMap((box) => box.getAnimations()).map(({ finished }) => finished));
    if (boxes.some((box) => getComputedStyle(box).visibility !== "visible"))
      problems.push(`the tooltip of ${name(trigger)} stays closed`);
    const rects = boxes.map((box) => box.getBoundingClientRect());
    if (rects.some(({ left, right, top }) => left < 0 || right > innerWidth || top + scrollY < 0))
      problems.push(`the tooltip of ${name(trigger)} leaves the page`);
  }

  // The weeks of a chart are closer than 24 px on a phone, so they may touch but not overlap.
  const chart = document.querySelector(".tips")?.parentElement?.getBoundingClientRect();
  const weeks = [...document.querySelectorAll(".tips > .tip > rect:not(.tip-content)")].map(
    (week) => week.getBoundingClientRect(),
  );
  for (const [index, week] of weeks.entries()) {
    if (week.height < minTarget || week.width < 10)
      problems.push(`week ${index} of the chart is only ${week.width} x ${week.height} px`);
    if (chart && (week.left < chart.left - 0.5 || week.right > chart.right + 0.5))
      problems.push(`week ${index} leaves the chart`);
    if (week.right > (weeks[index + 1]?.left ?? Infinity) + 0.5)
      problems.push(`week ${index} of the chart overlaps the next`);
  }
  // An open tooltip covers no week, and nothing lies between it and its own week.
  const tips = [...document.querySelectorAll<SVGElement>(".tips > .tip")];
  for (const [index, tip] of tips.entries()) {
    tip.focus({ focusVisible: true });
    await Promise.all(tip.getAnimations({ subtree: true }).map(({ finished }) => finished));
    tip.scrollIntoView({ block: "center", behavior: "instant" });
    const isOver = (x: number, y: number, wanted: Element) =>
      document.elementFromPoint(x, y)?.closest(".tip") === wanted;
    for (const [other, target] of tips.entries()) {
      const { left, right, top, bottom } = (
        target.querySelector("rect") ?? target
      ).getBoundingClientRect();
      const x = (left + right) / 2;
      for (const y of [top + 5, (top + bottom) / 2, bottom - 5])
        if (!isOver(x, y, target))
          problems.push(`the tooltip of week ${index} covers week ${other}`);
      if (other !== index) continue;
      for (const side of [left + 1, x, right - 1])
        for (let y = top - 14; y < bottom; y += 2)
          if (!isOver(side, y, tip))
            problems.push(`the pointer loses the tooltip of week ${index} on its way up`);
    }
  }

  for (const target of document.querySelectorAll<HTMLElement>("a, button, summary")) {
    // Focus shows the "Skip to content" link.
    target.focus();
    const { width, height } = target.getBoundingClientRect();
    if (target.checkVisibility() && Math.min(width, height) < minTarget)
      problems.push(`${name(target)} is only ${width} x ${height} px`);
  }
  // The accessibility check that follows must not see a tooltip half open.
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  await Promise.all(document.getAnimations().map(({ finished }) => finished));
  return problems;
}

async function check(
  session: string,
  { path, status }: (typeof PAGES)[number],
  width: number,
  isLight: boolean,
) {
  const theme = isLight ? "light" : "dark";
  const commands = [
    ["console", "--clear"],
    ["errors", "--clear"],
    ["network", "requests", "--clear"],
    ["open", `${origin}${path}`],
    ["a11y"],
  ];
  if (options.screenshots) {
    const file = `${path.slice(1).replaceAll("/", "-") || "en"}-${theme}-${width}.png`;
    commands.push(["screenshot", "--full", join(resolve(options.screenshots), file)]);
  }
  commands.push(
    ["eval", `(${inspect.toString()})(${JSON.stringify({ isLight, minTarget: MIN_TARGET_PX })})`],
    // Again, now that every match shows.
    ["a11y"],
    ["console"],
    ["errors"],
    ["network", "requests"],
    ["cookies"],
  );

  const problems = new Set<string>();
  const replies = await browser(session, commands);
  const fields = new Set(replies.flatMap(({ result }) => Object.keys(result ?? {})));
  for (const field of ["result", "violations", "messages", "errors", "requests", "cookies"])
    if (!fields.has(field)) problems.add(`agent-browser reports no "${field}": check its version`);
  for (const { command, error, result } of replies) {
    if (error) problems.add(`"${command[0]}" failed: ${error}`);
    for (const problem of result?.result ?? []) problems.add(problem);
    for (const { id, help, nodes } of result?.violations ?? [])
      problems.add(
        `${help} (axe ${id}): ${nodes.map(({ target }) => target.join(" ")).join(", ")}`,
      );
    for (const { type, text } of result?.messages ?? []) problems.add(`console ${type}: ${text}`);
    for (const { text } of result?.errors ?? []) problems.add(`uncaught: ${text}`);
    for (const { name } of result?.cookies ?? []) problems.add(`sets the cookie ${name}`);
    for (const request of result?.requests ?? []) {
      const expected = request.resourceType === "Document" ? status : 200;
      if (new URL(request.url).origin !== origin) problems.add(`calls ${request.url}`);
      else if (request.status !== expected)
        problems.add(`${request.url} answers ${request.status}, not ${expected}`);
    }
  }
  for (const problem of problems) console.error(`${path} (${theme}, ${width} px): ${problem}`);
  return problems.size;
}

await fetch(`${origin}/live`).catch((error: Error) => {
  throw new Error(`Nothing answers at ${origin}. Start stats-web first.`, { cause: error });
});
if (options.screenshots) mkdirSync(options.screenshots, { recursive: true });

// One browser per width, side by side. All of them end before an error does, so all are closed.
const runs = await Promise.allSettled(
  WIDTHS.map(async (width) => {
    const session = `stats-web-pages-${port}-${width}`;
    let problems = 0;
    try {
      await browser(session, [["set", "viewport", `${width}`, "800"]]);
      for (const isLight of [false, true]) {
        await browser(session, [
          ["open", origin],
          ["eval", `(${chooseTheme.toString()})(${isLight})`],
        ]);
        for (const page of PAGES) problems += await check(session, page, width, isLight);
      }
    } finally {
      await browser(session, [["close"]]);
    }
    return problems;
  }),
);
let problems = 0;
for (const run of runs) {
  if (run.status === "rejected") throw run.reason;
  problems += run.value;
}
console.log(`${WIDTHS.length * 2 * PAGES.length} page views, ${problems} problems.`);
if (problems) process.exitCode = 1;
