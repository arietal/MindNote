// Formula plugin source - will be bundled with ProseMirror
import { Plugin, PluginKey } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';

const FORMULA_RE = /=(?:[A-Z]+\([^)]*\)|\$\w+(?::[\d*]+)?)/gi;
const formulaKey = new PluginKey('formulaHighlight');

function evalFormula(expr) {
  try {
    const fns = { SUM: (...a) => a.reduce((s,v) => s+v, 0), AVG: (...a) => a.reduce((s,v) => s+v, 0)/a.length };
    const safe = expr.replace(/([A-Z]+)\(/gi, (m, fn) => fns[fn.toUpperCase()] ? `fns.${fn.toUpperCase()}(` : m);
    return Function('fns', `"use strict"; return (${safe})`)(fns);
  } catch(e) { return '#ERR'; }
}

export const FormulaHighlightPlugin = new Plugin({
  key: formulaKey,
  state: {
    init: (_, { doc }) => findFormulas(doc, null),
    apply: (tr, prev, oldState, newState) => findFormulas(newState.doc, newState.selection)
  },
  props: { decorations: state => formulaKey.getState(state) }
});

function findFormulas(doc, selection) {
  const decos = [];
  const cursorPos = selection ? selection.from : -1;
  
  doc.descendants((node, pos) => {
    if (!node.isText) return;
    let m; FORMULA_RE.lastIndex = 0;
    while ((m = FORMULA_RE.exec(node.text))) {
      const from = pos + m.index;
      const to = from + m[0].length;
      const formula = m[0];
      const inFormula = cursorPos >= from && cursorPos <= to;
      
      if (inFormula) {
        decos.push(Decoration.inline(from, to, { class: 'formula-editing' }));
      } else {
        const val = String(evalFormula(formula.slice(1)));
        decos.push(Decoration.widget(from, () => {
          const span = document.createElement('span');
          span.className = 'formula-value';
          span.textContent = val;
          span.title = formula;
          return span;
        }, { side: -1 }));
        decos.push(Decoration.inline(from, to, { style: 'display:none' }));
      }
    }
  });
  return DecorationSet.create(doc, decos);
}

// Expose globally
if (typeof window !== 'undefined') {
  window.FormulaHighlightPlugin = FormulaHighlightPlugin;
}
