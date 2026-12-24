// Formula highlighting plugin with cursor-aware display
(function() {
  if (typeof prosemirrorState === 'undefined' || typeof prosemirrorView === 'undefined') {
    console.warn('ProseMirror not loaded');
    return;
  }
  
  const { Plugin, PluginKey } = prosemirrorState;
  const { Decoration, DecorationSet } = prosemirrorView;
  const FORMULA_RE = /=(?:[A-Z]+\([^)]*\)|\$\w+(?::[\d*]+)?)/gi;
  const formulaKey = new PluginKey('formulaHighlight');
  
  // Simple formula evaluator
  function evalFormula(expr) {
    try {
      const fns = { SUM: (...a) => a.reduce((s,v) => s+v, 0), AVG: (...a) => a.reduce((s,v) => s+v, 0)/a.length };
      const safe = expr.replace(/([A-Z]+)\(/gi, (m, fn) => fns[fn.toUpperCase()] ? `fns.${fn.toUpperCase()}(` : m);
      return Function('fns', `"use strict"; return (${safe})`)(fns);
    } catch(e) { return '#ERR'; }
  }
  
  window.FormulaHighlightPlugin = new Plugin({
    key: formulaKey,
    state: {
      init: (_, { doc }) => findFormulas(doc, null),
      apply: (tr, prev, oldState, newState) => {
        const sel = newState.selection;
        return findFormulas(newState.doc, sel);
      }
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
          // Cursor in formula: show formula with decoration
          decos.push(Decoration.inline(from, to, { class: 'formula-editing' }));
        } else {
          // Cursor elsewhere: show evaluated value via widget
          const val = String(evalFormula(formula.slice(1)));
          decos.push(Decoration.widget(from, () => {
            const span = document.createElement('span');
            span.className = 'formula-value';
            span.textContent = val;
            span.title = formula;
            return span;
          }, { side: -1 }));
          // Hide the original formula text
          decos.push(Decoration.inline(from, to, { style: 'display:none' }));
        }
      }
    });
    return DecorationSet.create(doc, decos);
  }
  
  console.log('Formula plugin with cursor-aware display ready');
})();
