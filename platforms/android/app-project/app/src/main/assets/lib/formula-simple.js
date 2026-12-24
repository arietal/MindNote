// Self-contained formula decoration (no imports)
// Works with stub Tiptap by using CSS and data attributes

(function() {
  const FORMULA_RE = /=(?:[A-Z]+\([^)]*\)|\$\w+(?::[\d*]+)?)/g;
  
  function evalFormula(expr) {
    try {
      const fns = { SUM: (...a) => a.reduce((s,v) => s+v, 0), AVG: (...a) => a.reduce((s,v) => s+v, 0)/a.length };
      const safe = expr.replace(/([A-Z]+)\(/gi, (m, fn) => fns[fn.toUpperCase()] ? `fns.${fn.toUpperCase()}(` : m);
      return Function('fns', `"use strict"; return (${safe})`)(fns);
    } catch(e) { return '#ERR'; }
  }
  
  // Decorate formulas in preview (not during edit)
  window.decorateFormulasInPreview = function(html) {
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    tmp.querySelectorAll('p, td, th').forEach(el => {
      const text = el.textContent;
      const matches = text.match(FORMULA_RE);
      if (!matches) return;
      matches.forEach(formula => {
        const val = String(evalFormula(formula.slice(1)));
        const span = `<span class="formula-span" data-formula="${formula}" title="${formula}">${val}</span>`;
        el.innerHTML = el.innerHTML.replace(formula, span);
      });
    });
    return tmp.innerHTML;
  };
  
  console.log('Formula preview decorator ready');
})();
