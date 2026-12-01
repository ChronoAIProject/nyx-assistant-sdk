import { type AssistantHost, z } from "./index.ts";
import type { TourBriefings } from "./realtime-tour.ts";

const headings = "h1,h2,h3,h4,h5,h6";
const visible = (node: HTMLElement) => !node.closest("[hidden], [inert]") &&
  (node.checkVisibility?.({ visibilityProperty: true }) ?? true);
const textOf = (node: HTMLElement) => (node.innerText ?? node.textContent ?? "").trim();

export const guideInstructions = "Use read_view to find or read passages on the current page. Use read_page for the full text and show_scene when the user wants to see a passage.";

function page(text: string, offset: number) {
  const end = offset + 4000;
  return { text: text.slice(offset, end), nextOffset: end < text.length ? end : null };
}

function passage(node: HTMLElement) {
  if (!node.matches(headings)) return textOf(node);
  const section = node.closest<HTMLElement>("section,article");
  if (node.id && section?.getAttribute("aria-labelledby") === node.id) return textOf(section);
  const blocks = [textOf(node)];
  for (let next = node.nextElementSibling; next; next = next.nextElementSibling) {
    if (next.matches(headings) && next.tagName <= node.tagName) break;
    if (next instanceof HTMLElement && visible(next)) blocks.push(textOf(next));
  }
  return blocks.join("\n");
}

/** Built-in tools for a semantic HTML page. Targets and text follow the current DOM on each request. */
export function createPageGuide(doc: Document, host: AssistantHost) {
  const root = () => doc.querySelector<HTMLElement>("main, [role=main]") ?? doc.querySelector<HTMLElement>("article");
  const targets = (main: HTMLElement | null) => Array.from(main?.querySelectorAll<HTMLElement>(
    headings + ",figure[id],[data-nyx-guide-target]") ?? []).filter(visible);
  const ids = new WeakMap<HTMLElement, string>();
  let count = 0;
  function target(node: HTMLElement) {
    if (node.id) return node.id;
    let id = ids.get(node);
    if (!id || doc.getElementById(id)) {
      do { id = "nyx-section-" + ++count; } while (doc.getElementById(id));
      ids.set(node, id);
    }
    return id;
  }
  const describe = (node: HTMLElement) => ({
    target: target(node),
    title: (node.dataset.nyxGuideTarget || textOf(node.querySelector<HTMLElement>("figcaption") ?? node))
      .replace(/\s+/g, " ").slice(0, 200),
    kind: node.dataset.kind || node.localName,
  });
  let guided: {node: HTMLElement; top: number} | undefined;
  function current(nodes: HTMLElement[]) {
    if (guided && nodes.includes(guided.node) && Math.abs(guided.node.getBoundingClientRect().top - guided.top) < 1) return guided.node;
    guided = undefined;
    const line = Math.min(160, (doc.defaultView?.innerHeight ?? 480) / 3);
    let reading = nodes[0];
    for (const node of nodes) {
      if (node.getBoundingClientRect().top > line) break;
      reading = node;
    }
    return reading;
  }
  function context(main = root(), nodes = targets(main), offset = 0) {
    const here = current(nodes);
    const selection = doc.getSelection();
    return {
      title: main?.querySelector("h1")?.innerText?.trim() || doc.title,
      language: doc.documentElement.lang, current: here ? describe(here) : null,
      selection: selection && main?.contains(selection.anchorNode) && main.contains(selection.focusNode)
        ? selection.toString().trim().slice(0, 1200) : "",
      guideTargets: nodes.slice(offset, offset + 12).map(describe), totalTargets: nodes.length,
    };
  }
  const briefings: TourBriefings = signal => {
    let last: HTMLElement | undefined;
    return () => {
      const here = current(targets(root()));
      if (signal.aborted || !here || here === last) return;
      last = here;
      return { summary: JSON.stringify(describe(here)), lookupTool: "read_view" };
    };
  };
  const offset = z.number().int().nonnegative().optional();
  const unavailable = {ok: false as const, code: "unavailable", message: "Choose an available passage from read_view."};
  host.registerTool({
    name: "read_page", description: "Read the visible main text. Pass nextOffset to continue.", parameters: z.object({offset}),
    execute: ({offset = 0}) => {
      const main = root();
      return main && visible(main) ? {ok: true, value: page(textOf(main), offset)} : unavailable;
    },
  });
  host.registerTool({
    name: "read_view", description: "List available passages or read a section by exact target. Pass nextOffset to continue.",
    parameters: z.object({section: z.string().optional(), offset}),
    execute: ({section, offset = 0}) => {
      const main = root(), nodes = targets(main);
      if (!section) return {ok: true, value: {...context(main, nodes, offset), nextOffset: offset + 12 < nodes.length ? offset + 12 : null}};
      const node = nodes.find(n => target(n) === section);
      return node ? {ok: true, value: {...describe(node), ...page(passage(node), offset)}} : unavailable;
    },
  });
  host.registerTool({
    name: "show_scene", description: "Scroll to an exact target returned by read_view.", parameters: z.object({target: z.string()}),
    execute: ({target: id}, signal) => {
      signal.throwIfAborted();
      const node = targets(root()).find(n => target(n) === id);
      if (!node) return unavailable;
      node.scrollIntoView({ block: "start", behavior: "instant" });
      guided = {node, top: node.getBoundingClientRect().top};
      return {ok: true, value: describe(node)};
    },
  });
  return {context, briefings};
}
