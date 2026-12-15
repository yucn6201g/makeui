import { escapeHtml } from '../editing/markdown';
import { PREVIEW_GUARD_SCRIPT } from './previewGuard';

/** Put `extra` at the start of <head>, else <body>, else the front of the document. */
export function injectAtStart(doc: string, extra: string): string {
  const m = doc.match(/<head(\s[^>]*)?>/i) ?? doc.match(/<body(\s[^>]*)?>/i);
  return m ? doc.replace(m[0], m[0] + extra) : extra + doc;
}

/**
 * The document behind the 全画面 link.
 *
 * A blob: URL document shares the app's origin, so generated scripts placed in
 * one directly could read the Cognito tokens in localStorage. The blob therefore
 * holds only this script-free wrapper, and the generated document runs inside a
 * sandbox="allow-scripts" frame (no allow-same-origin: an opaque origin), the
 * same isolation as the inline preview. The guard is injected because a srcdoc
 * frame resolves "#/route" links against its host and would otherwise navigate away.
 */
export function buildFullscreenDoc(doc: string): string {
  const inner = escapeHtml(injectAtStart(doc, PREVIEW_GUARD_SCRIPT));
  return (
    '<!DOCTYPE html><html><head><meta charset="utf-8"><title>MakeUI preview</title>' +
    '<style>html,body{margin:0;height:100%}iframe{display:block;border:0;width:100%;height:100%}</style></head>' +
    `<body><iframe sandbox="allow-scripts" srcdoc="${inner}"></iframe></body></html>`
  );
}
