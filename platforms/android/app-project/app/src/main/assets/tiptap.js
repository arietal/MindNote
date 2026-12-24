// Tiptap stub with live formula recognition
window.TiptapBundle = {
  Editor: class {
    constructor(opts) {
      this.element = opts.element;
      this._onUpdate = opts.onUpdate;
      this.element.innerHTML = '<div class="ProseMirror" contenteditable="true"></div>';
      this.pm = this.element.querySelector('.ProseMirror');
      this.view = { dom: this.pm };
      this._typingFormula = null; // Track formula being typed
      
      if (opts.content) {
        this.pm.innerHTML = opts.content;
        this._decorateFormulas();
      }
      
      this.pm.addEventListener('beforeinput', (e) => this._onBeforeInput(e), true);
      this.pm.addEventListener('input', () => this._onInput());
      this.pm.addEventListener('input', () => this._cleanupFormulaSpaces());
      this.pm.addEventListener('keydown', (e) => this._onKeyDown(e), true); // capture phase
      this.pm.addEventListener('click', () => this._updateFormulaDisplay());
      
      // Watch for any DOM changes and cleanup formula spans
      const observer = new MutationObserver(() => this._cleanupFormulaSpaces());
      observer.observe(this.pm, { childList: true, subtree: true, characterData: true });
      
      // Formula autocomplete
      this._autocomplete = null;
      this._functions = ['SUM', 'AVG', 'MIN', 'MAX', 'COUNT', 'IF', 'ROUND', 'ABS', 'SQRT', 'POWER', 'FORMAT'];
    }
    
    _extractFormula(text) {
      if (!text.startsWith('=')) return null;
      let depth = 0;
      let inString = false;
      let formulaEnd = -1;
      for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (c === '"' || c === "'") inString = !inString;
        if (inString) continue;
        if (c === '(') depth++;
        if (c === ')') {
          depth--;
          if (depth === 0) { formulaEnd = i + 1; break; }
        }
      }
      if (formulaEnd === -1) return null;
      return { formula: text.slice(0, formulaEnd), extra: text.slice(formulaEnd) };
    }
    
    _cleanupFormulaSpaces() {
      // Remove trailing non-formula text from formula spans
      this.pm.querySelectorAll('.formula-editing, .formula-value').forEach(span => {
        const text = span.textContent;
        // Complete formula with trailing whitespace: peel it off and close
        if (span.classList.contains('formula-editing') && /\s$/.test(text) && this._looksComplete(text.trim())) {
          this._closeIfTrailingSpace(span);
          return;
        }
        const extracted = this._extractFormula(text);
        if (extracted && extracted.extra) {
          const formula = extracted.formula;
          const extra = extracted.extra;
          span.textContent = formula;
          
          // Add extra text after span
          let afterNode = span.nextSibling;
          if (!afterNode || afterNode.nodeType !== 3) {
            afterNode = document.createTextNode(extra);
            span.parentNode.insertBefore(afterNode, span.nextSibling);
          } else {
            afterNode.textContent = extra + afterNode.textContent;
          }
          
          // If it was a typing formula, close it
          if (span.classList.contains('formula-editing') && formula.startsWith('=')) {
            const val = this._evalFormula(formula.slice(1));
            span.dataset.formula = formula;
            span.dataset.formulaValue = String(val);
            span.removeAttribute('data-typing');
            span.textContent = val;
            span.className = 'formula-value';
            
          }
          
          // Move cursor to end of extra text
          const range = document.createRange();
          range.setStart(afterNode, extra.length);
          range.collapse(true);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
        }
      });
    }
    
    _onInput() {
      const typing = this.pm.querySelector('.formula-editing[data-typing]');
      if (typing && this._closeIfTrailingSpace(typing)) return;
      this._detectTypingFormula();
      this._checkFormulaClose();
      if (this._onUpdate) this._onUpdate({ editor: this });
    }
    
    _checkFormulaClose() {
      // Don't close on ) - only on space/enter/cursor move
    }
    
    _onBeforeInput(e) {
      // Intercept space/enter before it's inserted
      if (e.inputType === 'insertText' && (e.data === ' ' || e.data === '\n')) {
        const sel = window.getSelection();
        const anchor = sel?.anchorNode;
        if (!anchor) return;
        
        let span = anchor.nodeType === 3 ? anchor.parentElement : anchor;
        if (!span?.classList?.contains('formula-editing')) {
          span = span?.closest?.('.formula-editing');
        }
        if (!span) return;
        
        e.preventDefault();
        this._closeFormulaSpan(span, e.data);
      }
    }
    
    _looksComplete(formula) {
      const f = (formula || '').trim();
      if (!f.startsWith('=')) return false;
      if (!this._isBalanced(f)) return false;
      // Incomplete if it ends on an operator, comma, open paren, or bare $
      if (/[+\-*/^(,]$/.test(f) || /\$$/.test(f)) return false;
      return true;
    }
    
    _closeIfTrailingSpace(span) {
      if (!span || !span.classList.contains('formula-editing')) return false;
      const raw = span.textContent || '';
      if (!/\s$/.test(raw)) return false;
      const formula = raw.trim();
      if (!this._looksComplete(formula)) return false;
      span.textContent = formula;
      this._closeFormulaSpan(span, ' ');
      return true;
    }
    
    _isBalanced(formula) {
      let depth = 0;
      let inString = false;
      for (const c of formula) {
        if (c === '"' || c === "'") inString = !inString;
        if (inString) continue;
        if (c === '(') depth++;
        if (c === ')') depth--;
        if (depth < 0) return false;
      }
      return depth === 0;
    }
    
    _closeFormulaSpan(span, insertChar) {
      const formula = span.textContent.trim();
      if (!formula.startsWith('=') || !this._isBalanced(formula)) return;
      
      const val = this._evalFormula(formula.slice(1));
      span.dataset.formula = formula;
      span.dataset.formulaValue = String(val);
      span.removeAttribute('data-typing');
      span.textContent = val;
      span.className = 'formula-value';
      
      
      const parent = span.parentNode;
      
      if (insertChar === '\n' || insertChar === 'Enter') {
        // Insert newline: create a new paragraph after the current one
        const p = span.closest('p') || span.parentElement;
        const newP = document.createElement('p');
        newP.innerHTML = '<br>';
        p.parentNode.insertBefore(newP, p.nextSibling);
        // Move cursor to new paragraph
        const range = document.createRange();
        range.setStart(newP, 0);
        range.collapse(true);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      } else if (insertChar === ' ') {
        // Insert space after span
        let afterNode = span.nextSibling;
        if (!afterNode || afterNode.nodeType !== 3) {
          afterNode = document.createTextNode(' ');
          parent.insertBefore(afterNode, span.nextSibling);
        } else {
          afterNode.textContent = ' ' + afterNode.textContent.replace(/^\u200B/, '');
        }
        const range = document.createRange();
        range.setStart(afterNode, 1);
        range.collapse(true);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
      
      this._typingFormula = null;
    }
    
    _spanBeforeCursor() {
      const sel = window.getSelection();
      if (!sel || !sel.isCollapsed || !sel.anchorNode) return null;
      const node = sel.anchorNode;
      const offset = sel.anchorOffset;
      // Cursor in a text node at offset 0, previous sibling is a formula value
      if (node.nodeType === 3 && offset === 0) {
        const prev = node.previousSibling;
        if (prev && prev.classList && prev.classList.contains('formula-value')) return prev;
      }
      // Cursor just after a zero-width / empty gap that follows a formula value
      if (node.nodeType === 3 && offset > 0) {
        const before = node.textContent.slice(0, offset);
        if (/^[\u200B\s]*$/.test(before)) {
          const prev = node.previousSibling;
          if (prev && prev.classList && prev.classList.contains('formula-value')) return prev;
        }
      }
      // Cursor in an element, offset points just after a formula value
      if (node.nodeType === 1 && offset > 0) {
        const prev = node.childNodes[offset - 1];
        if (prev && prev.classList && prev.classList.contains('formula-value')) return prev;
      }
      return null;
    }
    
    _enterFormulaEdit(span) {
      const formula = span.dataset.formula;
      if (!formula) return;
      span.textContent = formula;
      span.className = 'formula-editing';
      span.dataset.typing = 'true';
      this._typingFormula = { span };
      // Place cursor at end of formula
      const range = document.createRange();
      if (span.firstChild) {
        range.setStart(span.firstChild, span.textContent.length);
      } else {
        range.setStart(span, 0);
      }
      range.collapse(true);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
    
    _onKeyDown(e) {
      // Handle autocomplete navigation
      if (this._handleAutocompleteKey(e)) return;
      
      // Backspace immediately right of an evaluated value: enter formula edit first
      if (e.key === 'Backspace') {
        const valueSpan = this._spanBeforeCursor();
        if (valueSpan) {
          e.preventDefault();
          e.stopPropagation();
          this._enterFormulaEdit(valueSpan);
          return;
        }
      }
      
      // Find formula span that cursor is in
      const sel = window.getSelection();
      const anchor = sel?.anchorNode;
      if (!anchor) return;
      
      // Check if cursor is in a formula-editing span
      let span = anchor.nodeType === 3 ? anchor.parentElement : anchor;
      if (!span?.classList?.contains('formula-editing')) {
        span = span?.closest?.('.formula-editing');
      }
      if (!span) return;
      
      // Close formula on space or enter
      if (e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        this._closeFormulaSpan(span, e.key);
      }
    }
    
    _showVariableAutocomplete(prefix) {
      this._hideAutocomplete();
      const named = window._namedNodes || {};
      const names = Object.keys(named);
      const matches = prefix ? names.filter(n => n.toUpperCase().startsWith(prefix.toUpperCase())) : names;
      if (matches.length === 0) return;
      
      const sel = window.getSelection();
      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      
      const dropdown = document.createElement('div');
      dropdown.className = 'formula-autocomplete';
      dropdown.style.cssText = 'position:fixed;background:#fff;border:1px solid #ccc;border-radius:4px;box-shadow:0 2px 8px rgba(0,0,0,0.15);z-index:1000;max-height:200px;overflow-y:auto;';
      dropdown.style.left = rect.left + 'px';
      dropdown.style.top = (rect.bottom + 4) + 'px';
      
      this._autocompleteIndex = 0;
      this._autocompleteMatches = matches;
      this._autocompleteType = 'variable';
      
      matches.forEach((name, i) => {
        const item = document.createElement('div');
        item.textContent = '$' + name;
        item.dataset.index = i;
        item.style.cssText = 'padding:8px 14px;cursor:pointer;font-family:monospace;touch-action:manipulation;';
        if (i === 0) item.style.background = '#e8f5e9';
        item.onpointerdown = (e) => { e.preventDefault(); e.stopPropagation(); this._insertVariable(name); };
        item.onclick = (e) => { e.preventDefault(); e.stopPropagation(); };
        dropdown.appendChild(item);
      });
      
      dropdown.onmousedown = (e) => { e.preventDefault(); e.stopPropagation(); };
      dropdown.onpointerdown = (e) => { e.stopPropagation(); };
      document.body.appendChild(dropdown);
      this._autocomplete = dropdown;
    }
    
    _insertVariable(name) {
      const span = this.pm.querySelector('.formula-editing[data-typing]');
      if (span) {
        const text = span.textContent;
        const newText = text.replace(/\$[A-Z]*$/i, '$' + name);
        span.textContent = newText;
        const range = document.createRange();
        range.selectNodeContents(span);
        range.collapse(false);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
      this._hideAutocomplete();
    }
    
    _showAutocomplete(prefix) {
      this._hideAutocomplete();
      const matches = this._functions.filter(f => f.startsWith(prefix.toUpperCase()));
      if (matches.length === 0) return;
      
      const sel = window.getSelection();
      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      
      const dropdown = document.createElement('div');
      dropdown.className = 'formula-autocomplete';
      dropdown.style.cssText = 'position:fixed;background:#fff;border:1px solid #ccc;border-radius:4px;box-shadow:0 2px 8px rgba(0,0,0,0.15);z-index:1000;max-height:200px;overflow-y:auto;';
      dropdown.style.left = rect.left + 'px';
      dropdown.style.top = (rect.bottom + 4) + 'px';
      
      this._autocompleteIndex = 0;
      this._autocompleteMatches = matches;
      
      matches.forEach((fn, i) => {
        const item = document.createElement('div');
        item.textContent = fn;
        item.dataset.index = i;
        item.style.cssText = 'padding:8px 14px;cursor:pointer;font-family:monospace;touch-action:manipulation;';
        if (i === 0) item.style.background = '#e3f2fd';
        item.onpointerdown = (e) => { 
          e.preventDefault(); 
          e.stopPropagation(); 
          this._insertFunction(fn); 
        };
        item.onclick = (e) => { e.preventDefault(); e.stopPropagation(); };
        dropdown.appendChild(item);
      });
      
      // Prevent focus loss when clicking dropdown
      dropdown.onmousedown = (e) => { e.preventDefault(); e.stopPropagation(); };
      dropdown.onpointerdown = (e) => { e.stopPropagation(); };
      document.body.appendChild(dropdown);
      this._autocomplete = dropdown;
    }
    
    _highlightAutocomplete(index) {
      if (!this._autocomplete) return;
      const items = this._autocomplete.querySelectorAll('div');
      items.forEach((item, i) => {
        item.style.background = i === index ? '#e3f2fd' : '';
      });
      this._autocompleteIndex = index;
    }
    
    _handleAutocompleteKey(e) {
      if (!this._autocomplete) return false;
      const matches = this._autocompleteMatches;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        this._highlightAutocomplete((this._autocompleteIndex + 1) % matches.length);
        return true;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        this._highlightAutocomplete((this._autocompleteIndex - 1 + matches.length) % matches.length);
        return true;
      }
      if (e.key === 'Tab' || e.key === 'Enter') {
        e.preventDefault();
        if (this._autocompleteType === 'variable') {
          this._insertVariable(matches[this._autocompleteIndex]);
        } else {
          this._insertFunction(matches[this._autocompleteIndex]);
        }
        return true;
      }
      if (e.key === 'Escape') {
        this._hideAutocomplete();
        return true;
      }
      return false;
    }
    
    _hideAutocomplete() {
      if (this._autocomplete) {
        this._autocomplete.remove();
        this._autocomplete = null;
      }
    }
    
    _insertFunction(fn) {
      const span = this.pm.querySelector('.formula-editing[data-typing]');
      if (span) {
        const text = span.textContent;
        // Replace the partial function name at the end
        const newText = text.replace(/([A-Z]*)$/i, fn + '(');
        span.textContent = newText;
        // Move cursor to end
        const range = document.createRange();
        range.selectNodeContents(span);
        range.collapse(false);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
      this._hideAutocomplete();
    }
    
    _detectTypingFormula() {
      const sel = window.getSelection();
      if (!sel.anchorNode) return;
      
      // Get text and position
      let textNode = sel.anchorNode;
      let offset = sel.anchorOffset;
      if (textNode.nodeType === 1) {
        // Element node - find text content
        textNode = textNode.firstChild || textNode;
        offset = textNode.textContent?.length || 0;
      }
      const text = textNode.textContent || '';
      
      // Look for = followed by letters (formula start)
      const before = text.slice(0, offset);
      const formulaStart = before.match(/=[A-Z]*$/i);
      
      if (formulaStart && !this._typingFormula) {
        // Start formula mode
        this._typingFormula = { start: offset - formulaStart[0].length, node: textNode };
        this._wrapTypingFormula();
      } else if (this._typingFormula) {
        this._updateTypingFormula();
      }
    }
    
    _wrapTypingFormula() {
      if (!this._typingFormula) return;
      const { node, start } = this._typingFormula;
      const text = node.textContent;
      const formulaText = text.slice(start);
      
      // Create span for typing formula
      const span = document.createElement('span');
      span.className = 'formula-editing';
      span.dataset.typing = 'true';
      span.textContent = formulaText;
      
      const before = text.slice(0, start);
      const parent = node.parentNode;
      if (before) parent.insertBefore(document.createTextNode(before), node);
      parent.insertBefore(span, node);
      parent.removeChild(node);
      
      // Move cursor to end of span
      const range = document.createRange();
      range.selectNodeContents(span);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      
      this._typingFormula.span = span;
    }
    
    _updateTypingFormula() {
      if (!this._typingFormula?.span) return;
      const span = this._typingFormula.span;
      const sel = window.getSelection();
      if (!sel.anchorNode || !span.contains(sel.anchorNode)) {
        this._typingFormula = null;
        this._hideAutocomplete();
        return;
      }
      // Show autocomplete for function name or variable
      const text = span.textContent;
      // Match $variable being typed
      const varMatch = text.match(/\$([A-Z]*)$/i);
      if (varMatch) {
        this._showVariableAutocomplete(varMatch[1]);
        return;
      }
      // Match function name being typed: after = or after ( or ,
      const match = text.match(/(?:^|=|\(|,)\s*([A-Z]+)$/i);
      if (match && match[1].length >= 1) {
        this._showAutocomplete(match[1]);
      } else {
        this._hideAutocomplete();
      }
    }
    
    _closeFormula() {
      const span = this.pm.querySelector('.formula-editing[data-typing]');
      if (!span) return;
      
      let text = span.textContent;
      // Extract formula (remove trailing whitespace)
      const match = text.match(/^(=.*\))\s*$/);
      if (!match) return;
      const formula = match[1];
      const trailingSpace = text.slice(formula.length);
      
      // Evaluate and switch to value mode
      const val = this._evalFormula(formula.slice(1));
      span.dataset.formula = formula;
      span.dataset.formulaValue = String(val);
      span.removeAttribute('data-typing');
      span.textContent = val;
      span.className = 'formula-value';
      
      // Always add a text node after span for cursor placement
      let afterNode = span.nextSibling;
      if (!afterNode || afterNode.nodeType !== 3) {
        afterNode = document.createTextNode(trailingSpace || '\u200B'); // zero-width space if no trailing
        span.parentNode.insertBefore(afterNode, span.nextSibling);
      } else if (trailingSpace) {
        afterNode.textContent = trailingSpace + afterNode.textContent;
      }
      
      // Place cursor in the text node after the span
      const range = document.createRange();
      const cursorPos = trailingSpace ? trailingSpace.length : 0;
      range.setStart(afterNode, cursorPos);
      range.collapse(true);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      
      this._typingFormula = null;
    }
    
    _decorateFormulas() {
      const formulaRe = /=(?:[A-Z]+\([^)]*\)|\$\w+(?::[\d*]+)?)/g;
      this.pm.querySelectorAll('td, th, p').forEach(el => {
        const text = el.textContent;
        const matches = text.match(formulaRe);
        if (!matches) return;
        matches.forEach(formula => {
          if (el.innerHTML.includes('data-formula="' + formula)) return;
          const val = this._evalFormula(formula.slice(1));
          el.dataset.formula = formula;
          el.dataset.formulaValue = String(val);
          el.innerHTML = el.innerHTML.replace(formula, `<span class="formula-value"  data-formula="${formula}" data-formula-value="${val}">${val}</span>`);
        });
      });
    }
    
    _evalFormula(expr) {
      // Prefer the main type-aware evaluator when available
      if (typeof window.evalFormula === 'function') {
        const named = window._namedNodes || {};
        try { return window.evalFormula(expr, named); } catch (e) {}
      }
      try {
        // Fallback: resolve $variable references, preserving strings
        const named = window._namedNodes || {};
        let resolved = expr.replace(/\$(\w+)/g, (_, name) => {
          const n = named[name];
          if (!n) return '0';
          const t = (n.titleHtml || n.text || '').replace(/<[^>]+>/g, '').trim();
          if (/^-?\d+(?:\.\d+)?$/.test(t)) return t;
          return JSON.stringify(t);
        });
        
        const fns = { 
          SUM: (...a) => a.reduce((s,v) => s+v, 0), 
          AVG: (...a) => a.reduce((s,v) => s+v, 0)/a.length,
          MIN: (...a) => Math.min(...a),
          MAX: (...a) => Math.max(...a),
          COUNT: (...a) => a.length,
          ROUND: (n, d=0) => Math.round(n * 10**d) / 10**d,
          ABS: Math.abs,
          SQRT: Math.sqrt,
          POWER: Math.pow,
          CONCAT: (...a) => a.join(''),
          UPPER: s => String(s).toUpperCase(),
          LOWER: s => String(s).toLowerCase(),
          LEN: s => String(s).length,
          TRIM: s => String(s).trim(),
          LEFT: (s, n) => String(s).slice(0, n || 1),
          RIGHT: (s, n) => String(s).slice(-(n || 1)),
          FORMAT: (fmt, ...args) => {
            // Python-style format: "{:.2f}" or "{0:.2f}" or "{name:.2f}"
            let i = 0;
            const named = {};
            args.forEach((a, idx) => { if (typeof a === 'object' && a !== null) Object.assign(named, a); });
            return fmt.replace(/\{([^}]*)\}/g, (m, spec) => {
              const [field, format] = spec.split(':');
              let val;
              if (field === '') val = args[i++];
              else if (/^\d+$/.test(field)) val = args[parseInt(field)];
              else val = named[field];
              if (val === undefined) return m;
              if (!format) return String(val);
              // Handle number formats
              const numMatch = format.match(/\.(\d+)f/);
              if (numMatch) return Number(val).toFixed(parseInt(numMatch[1]));
              const intMatch = format.match(/(\d*)d/);
              if (intMatch) return String(Math.round(val)).padStart(parseInt(intMatch[1]||0), '0');
              return String(val);
            });
          }
        };
        // Replace function calls but not inside strings
        let inString = false;
        let result = '';
        for (let i = 0; i < resolved.length; i++) {
          const c = resolved[i];
          if (c === '"' || c === "'") inString = !inString;
          if (!inString && /[A-Z]/i.test(c)) {
            const match = resolved.slice(i).match(/^([A-Z]+)\(/i);
            if (match && fns[match[1].toUpperCase()]) {
              result += 'fns.' + match[1].toUpperCase() + '(';
              i += match[0].length - 1;
              continue;
            }
          }
          result += c;
        }
        return Function('fns', `"use strict"; return (${result})`)(fns);
      } catch(e) { return '#ERR'; }
    }
    
    _updateFormulaDisplay() {
      const sel = window.getSelection();
      const anchor = sel?.anchorNode;
      const anchorEl = anchor?.nodeType === 3 ? anchor.parentElement : anchor;
      
      this.pm.querySelectorAll('.formula-value, .formula-editing').forEach(span => {
        if (span.dataset.typing) return; // Skip actively typing
        const formula = span.dataset.formula;
        const val = span.dataset.formulaValue;
        if (!formula) return;
        
        const inSpan = anchor && (span.contains(anchor) || span === anchorEl);
        if (inSpan && span.className !== 'formula-editing') {
          span.textContent = formula;
          span.className = 'formula-editing';
        } else if (!inSpan && span.className !== 'formula-value') {
          span.textContent = val;
          span.className = 'formula-value';
        }
      });
    }
    
    commands = {
      insertContent: (text) => {
        this.pm.innerHTML += text;
        this._decorateFormulas();
        if (this._onUpdate) this._onUpdate({ editor: this });
      },
      focus: () => this.pm.focus()
    };
    
    getText() { return this.pm.textContent || ''; }
    getHTML() { return this.pm.innerHTML || ''; }
    destroy() { this.pm.innerHTML = ''; }
    isActive() { return false; }
    getAttributes() { return {}; }
    state = { selection: { from: 0, to: 0 }, doc: { textBetween: () => '', descendants: () => {} } };
  },
  StarterKit: {}, Underline: {}, Link: { configure: () => ({}) },
  TextStyle: { extend: (c) => c }, Color: {}, Highlight: {}, TextAlign: { configure: () => ({}) },
  Table: { configure: () => ({}) }, TableRow: {}, TableCell: { extend: (c) => c }, TableHeader: { extend: (c) => c }
};
console.log('Tiptap with live formula recognition loaded');
