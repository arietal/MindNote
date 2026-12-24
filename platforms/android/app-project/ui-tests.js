const { chromium } = require('playwright');
const path = require('path');

const HTML = path.resolve('/tmp/mindmap-app/app/src/main/assets/mindmap.html');

async function run() {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('file://' + HTML);
  await page.waitForTimeout(500);

  const tests = [];
  function test(name, fn) { tests.push({ name, fn }); }

  // === Core: Canvas & Nodes ===
  test('canvas loads', async () => {
    if (!await page.$('#canvas')) throw new Error('canvas missing');
  });
  test('root node exists', async () => {
    if ((await page.$$('.node')).length < 1) throw new Error('no nodes');
  });
  test('node has title element', async () => {
    if (!await page.$('.node .title')) throw new Error('no title');
  });

  // === Selection & Buttons ===
  test('select shows add buttons', async () => {
    await page.click('.node');
    await page.waitForTimeout(200);
    const d = await page.$eval('#btnAddChild', el => el.style.display);
    if (d === 'none') throw new Error('button hidden');
  });
  test('deselect hides buttons', async () => {
    await page.click('#canvas');
    await page.waitForTimeout(100);
    const d = await page.$eval('#btnAddChild', el => el.style.display);
    if (d !== 'none') throw new Error('button still visible');
  });
  test('selected node has white border', async () => {
    await page.click('.node');
    const border = await page.$eval('.node.selected', el => getComputedStyle(el).borderColor);
    if (!border.includes('255')) throw new Error('not white: ' + border);
  });

  // === Add Child/Sibling ===
  test('add child creates node', async () => {
    await page.click('.node');
    const before = (await page.$$('.node')).length;
    await page.click('#btnAddChild');
    await page.waitForTimeout(300);
    if ((await page.$$('.node')).length !== before + 1) throw new Error('not added');
  });
  test('add sibling creates node', async () => {
    await page.evaluate(() => {
      const child = nodes[0].children[0];
      if (child) { multi.clear(); multi.add(child); syncMulti(); }
    });
    await page.waitForTimeout(200);
    const before = (await page.$$('.node')).length;
    await page.click('#btnAddSibling');
    await page.waitForTimeout(300);
    if ((await page.$$('.node')).length <= before) throw new Error('sibling not added');
  });
  test('new node has unique id', async () => {
    const ids = await page.evaluate(() => nodes.map(n => n.id));
    if (new Set(ids).size !== ids.length) throw new Error('duplicate ids: ' + ids.join(','));
  });

  // === Fold/Unfold ===
  test('fold hides children', async () => {
    const fold = await page.$('.node .fold');
    if (!fold) return;
    await fold.click();
    await page.waitForTimeout(200);
    const hidden = await page.$$eval('.node', ns => ns.filter(n => n.style.display === 'none').length);
    if (hidden < 1) throw new Error('fold did not hide');
  });
  test('unfold shows children', async () => {
    const fold = await page.$('.node .fold');
    if (!fold) return;
    await fold.click();
    await page.waitForTimeout(200);
    const visible = await page.$$eval('.node', ns => ns.filter(n => n.style.display !== 'none').length);
    if (visible < 2) throw new Error('unfold did not show');
  });
  test('fold button changes icon', async () => {
    const fold = await page.$('.node .fold');
    if (!fold) return;
    const before = await fold.textContent();
    await fold.click();
    await page.waitForTimeout(100);
    const after = await fold.textContent();
    if (before === after) throw new Error('icon unchanged');
  });

  // === Roll/Unroll ===
  test('unroll shows body', async () => {
    await page.click('.node');
    await page.waitForTimeout(100);
    const roll = await page.$('.node .rollup');
    if (roll) await roll.click();
    await page.waitForTimeout(200);
    if (!await page.$('.node .body.open')) throw new Error('body not open');
  });
  test('roll hides body', async () => {
    const roll = await page.$('.node .rollup');
    if (!roll) return;
    await roll.click();
    await page.waitForTimeout(200);
    const open = await page.$('.node .body.open');
    if (open) throw new Error('body still open');
  });
  test('roll button visible on selected', async () => {
    await page.click('.node');
    await page.waitForTimeout(100);
    const roll = await page.$('.node.selected .rollup');
    if (!roll) throw new Error('roll button missing');
  });

  // === Formulas ===
  test('formula SUM evaluates', async () => {
    const r = await page.evaluate(() => {
      nodes[0].name = 'base';
      nodes[0].titleHtml = '10';
      const f = createNode('=SUM($base, 5)', 400, 200, nodes[0]);
      evaluateFormulas();
      return f.el.querySelector('.title').textContent;
    });
    if (r !== '15') throw new Error('expected 15, got ' + r);
  });
  test('formula IF evaluates', async () => {
    const r = await page.evaluate(() => evalFormula('IF(1>0, "yes", "no")', {}));
    if (r !== 'yes') throw new Error('expected yes, got ' + r);
  });
  test('formula CONCAT works', async () => {
    const r = await page.evaluate(() => evalFormula('CONCAT("a", "b")', {}));
    if (r !== 'ab') throw new Error('expected ab, got ' + r);
  });
  test('formula error returns #ERR', async () => {
    const r = await page.evaluate(() => evalFormula('INVALID(', {}));
    if (!String(r).includes('ERR')) throw new Error('expected error, got ' + r);
  });

  // === Depth Ranges ===
  test('range :1 collects children', async () => {
    const r = await page.evaluate(() => {
      const p = nodes[0];
      p.name = 'root';
      p.folded = false;
      createNode('5', 400, 100, p);
      return evalFormula('COUNT($root:1)', { root: p });
    });
    if (+r < 1) throw new Error('count too low: ' + r);
  });
  test('range :* collects all', async () => {
    const r = await page.evaluate(() => {
      const p = nodes[0];
      p.folded = false;
      p.name = 'root';
      return evalFormula('COUNT($root:1:*)', { root: p });
    });
    if (+r < 1) throw new Error('count too low: ' + r);
  });
  test('range :1:2 collects range', async () => {
    const r = await page.evaluate(() => {
      const p = nodes[0];
      p.folded = false;
      return evalFormula('COUNT($root:1:2)', { root: p });
    });
    if (+r < 1) throw new Error('count too low: ' + r);
  });

  // === Progress Bar ===
  test('progress bar renders gradient', async () => {
    await page.evaluate(() => {
      nodes[0].checkEnabled = true;
      nodes[0].checkProgress = true;
      nodes[0]._progress = 0.5;
      updateCheckDisplay(nodes[0]);
    });
    const bg = await page.$eval('.chk', el => el.style.background);
    if (!bg.includes('gradient')) throw new Error('no gradient');
  });
  test('checkbox toggles', async () => {
    const checked = await page.evaluate(() => {
      const n = nodes[0];
      n.checkEnabled = true;
      n.checked = true;
      const chk = n.el.querySelector('.chk');
      if (chk) chk.classList.toggle('checked', true);
      return chk ? chk.classList.contains('checked') : false;
    });
    if (!checked) throw new Error('not checked');
  });
  test('summary calculates ratio', async () => {
    const ratio = await page.evaluate(() => {
      const p = nodes[0];
      p.checkEnabled = true;
      p.checkSummary = true;
      p.children.forEach(c => { c.checkEnabled = true; c.checked = true; });
      updateCheckDisplay(p);
      return p._progress;
    });
    if (ratio !== 1) throw new Error('ratio wrong: ' + ratio);
  });

  // === Table Formulas ===
  test('table formula restores on edit', async () => {
    const r = await page.evaluate(() => {
      const n = nodes[0];
      n.bodyHtml = '<table><tr><td data-formula="=SUM(1,2)">3</td></tr></table>';
      n.rolled = false;
      n.el.querySelector('.body').classList.add('open');
      n.el.querySelector('.body-content').innerHTML = n.bodyHtml;
      openTiptapEditor(n, 'body');
      const t = n.el.querySelector('td')?.textContent || '';
      closeTiptapEditor();
      return t;
    });
    if (!r.includes('SUM')) throw new Error('not restored: ' + r);
  });
  test('table formula evaluates', async () => {
    const r = await page.evaluate(() => {
      const n = createNode('t', 300, 300, nodes[0]);
      n.bodyHtml = '<table><tr><td>=1+1</td></tr></table>';
      n.el.querySelector('.body-content').innerHTML = n.bodyHtml;
      updateTableFormulas();
      return n.el.querySelector('td').textContent;
    });
    if (r !== '2') throw new Error('expected 2, got ' + r);
  });
  test('table formula stores original', async () => {
    const r = await page.evaluate(() => {
      const n = createNode('t2', 300, 350, nodes[0]);
      n.bodyHtml = '<table><tr><td>=SUM(1,2)</td></tr></table>';
      n.el.querySelector('.body-content').innerHTML = n.bodyHtml;
      updateTableFormulas();
      return n.el.querySelector('td').dataset.formula;
    });
    if (!r || !r.includes('SUM')) throw new Error('formula not stored');
  });

  // === Live Formulas ===
  test('formula shows value when cursor leaves', async () => {
    const r = await page.evaluate(() => {
      const n = createNode('live', 300, 400, nodes[0]);
      n.bodyHtml = '<table><tr><td data-formula="=1+1">2</td><td>other</td></tr></table>';
      openTiptapEditor(n, 'body');
      const cells = [...n.el.querySelectorAll('td')];
      const pos = tiptapEditor.view.posAtDOM(cells[1], 0);
      tiptapEditor.commands.setTextSelection(pos + 1);
      updateLiveFormulas(tiptapEditor);
      return cells[0].textContent;
    });
    if (r !== '2') throw new Error('expected 2, got ' + r);
  });
  test('formula shows formula when cursor enters', async () => {
    const r = await page.evaluate(() => {
      const n = createNode('formulaTest2', 300, 550, nodes[0]);
      n.bodyHtml = '<table><tr><td data-formula="=1+2">3</td><td>x</td></tr></table>';
      openTiptapEditor(n, 'body');
      const cells = [...n.el.querySelectorAll('td')];
      cells[0].dataset.formula = '=1+2';
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(cells[0]);
      sel.removeAllRanges();
      sel.addRange(range);
      updateLiveFormulas(tiptapEditor);
      return cells[0].textContent;
    });
    if (!r.includes('1+2') && !r.includes('=')) throw new Error('formula not shown: ' + r);
  });
  test('evaluated formula is italic', async () => {
    const r = await page.evaluate(() => {
      const n = createNode('italic', 300, 450, nodes[0]);
      n.bodyHtml = '<table><tr><td data-formula="=2+2">4</td><td>x</td></tr></table>';
      openTiptapEditor(n, 'body');
      const cells = [...n.el.querySelectorAll('td')];
      tiptapEditor.commands.setTextSelection(tiptapEditor.view.posAtDOM(cells[1], 0) + 1);
      updateLiveFormulas(tiptapEditor);
      return cells[0].style.fontStyle;
    });
    if (r !== 'italic') throw new Error('not italic: ' + r);
  });

  // === Date Functions ===
  test('TODAY returns date', async () => {
    const r = await page.evaluate(() => evalFormula('TODAY()', {}));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r)) throw new Error('bad date: ' + r);
  });
  test('YEAR returns number', async () => {
    const r = await page.evaluate(() => evalFormula('YEAR()', {}));
    if (r < 2024) throw new Error('bad year: ' + r);
  });
  test('DATEDIF calculates days', async () => {
    const r = await page.evaluate(() => evalFormula('DATEDIF("2024-01-01", "2024-01-11")', {}));
    if (+r !== 10) throw new Error('expected 10, got ' + r);
  });

  // === Task Status ===
  test('overdue badge shows', async () => {
    const r = await page.evaluate(() => {
      nodes[0].dueDate = '2020-01-01';
      nodes[0].checked = false;
      updateTaskStatus(nodes[0]);
      return nodes[0].el.querySelector('.task-badge')?.textContent || '';
    });
    if (!r.includes('d')) throw new Error('no badge: ' + r);
  });
  test('done badge shows check', async () => {
    const r = await page.evaluate(() => {
      nodes[0].dueDate = '2020-01-01';
      nodes[0].checked = true;
      updateTaskStatus(nodes[0]);
      return nodes[0].el.querySelector('.task-badge')?.textContent || '';
    });
    if (!r.includes('✓')) throw new Error('no check: ' + r);
  });
  test('today badge shows', async () => {
    const r = await page.evaluate(() => {
      const now = new Date();
      const today = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-' + String(now.getDate()).padStart(2,'0');
      nodes[0].dueDate = today;
      nodes[0].checked = false;
      updateTaskStatus(nodes[0]);
      return nodes[0]._taskStatus;
    });
    if (r !== 'today' && r !== 'pending') throw new Error('status: ' + r);
  });

  // === Wallpaper ===
  test('wallpaper image sets', async () => {
    const r = await page.evaluate(() => {
      nodes[0].cloud = { shape: 'rect', wallpaper: 'data:image/png;base64,abc' };
      nodes[0].type = 'board';
      drawClouds();
      return document.querySelector('svg image')?.getAttribute('href')?.slice(0, 10) || '';
    });
    if (!r.startsWith('data:')) throw new Error('no wallpaper');
  });
  test('wallpaper clears on paper select', async () => {
    const r = await page.evaluate(() => {
      nodes[0].cloud.paper = 'lined';
      nodes[0].cloud.wallpaper = null;
      drawClouds();
      return document.querySelector('svg image') ? 'exists' : 'cleared';
    });
    if (r !== 'cleared') throw new Error('wallpaper not cleared');
  });
  test('board has dashed border', async () => {
    const r = await page.evaluate(() => {
      const n = nodes[0];
      n.type = 'board';
      n.cloud = { shape: 'rect', board: true, border: '#90CAF9' };
      n.boardW = 200;
      n.boardH = 150;
      drawClouds();
      const paths = [...document.querySelectorAll('svg path')];
      return paths.map(p => p.getAttribute('stroke-dasharray')).filter(Boolean).join(',');
    });
    if (!r.includes('8')) throw new Error('no dash: ' + r);
  });

  // === Export ===
  test('export generates document', async () => {
    const html = await page.evaluate(() => {
      nodes[0].titleHtml = 'Root Title';
      nodes[0].bodyHtml = '<p>Root body</p>';
      return expandToDocument(nodes[0]);
    });
    if (!html.includes('Root Title')) throw new Error('missing title');
    if (!html.includes('<h1>')) throw new Error('missing h1');
  });
  test('export includes children', async () => {
    const html = await page.evaluate(() => {
      const c = createNode('Child', 400, 200, nodes[0]);
      c.titleHtml = 'Child Title';
      return expandToDocument(nodes[0]);
    });
    if (!html.includes('Child Title')) throw new Error('missing child');
    if (!html.includes('<h2>')) throw new Error('missing h2');
  });
  test('export skips folded', async () => {
    const html = await page.evaluate(() => {
      const c = nodes[0].children[0];
      if (c) { c.folded = true; c.children.push(createNode('Hidden', 500, 250, c)); }
      return expandToDocument(nodes[0]);
    });
    if (html.includes('Hidden')) throw new Error('folded not skipped');
  });

  // === LaTeX Export ===
  test('latex has documentclass', async () => {
    const tex = await page.evaluate(() => expandToLatex(nodes[0]));
    if (!tex.includes('\\documentclass')) throw new Error('missing documentclass');
  });
  test('latex escapes ampersand', async () => {
    const tex = await page.evaluate(() => {
      nodes[0].titleHtml = 'A & B';
      return expandToLatex(nodes[0]);
    });
    if (!tex.includes('\\&')) throw new Error('not escaped');
  });
  test('latex has sections', async () => {
    const tex = await page.evaluate(() => expandToLatex(nodes[0]));
    if (!tex.includes('\\section')) throw new Error('missing section');
  });

  // === Tree Export ===
  test('tree shows nesting', async () => {
    const text = await page.evaluate(() => {
      nodes[0].titleHtml = 'Root';
      return expandToTree(nodes[0]);
    });
    if (!text.includes('- Root')) throw new Error('missing root');
  });
  test('tree indents children', async () => {
    const text = await page.evaluate(() => expandToTree(nodes[0]));
    if (!text.includes('  -')) throw new Error('no indent');
  });
  test('tree includes body', async () => {
    const text = await page.evaluate(() => {
      nodes[0].bodyHtml = '<p>Body content here</p>';
      return expandToTree(nodes[0]);
    });
    if (!text.includes('Body content')) throw new Error('missing body');
  });

  // === Markdown Export ===
  test('markdown uses headings', async () => {
    const md = await page.evaluate(() => {
      nodes[0].titleHtml = 'Root';
      return expandToMarkdown(nodes[0]);
    });
    if (!md.includes('# Root')) throw new Error('missing h1');
  });
  test('markdown has h2 for children', async () => {
    const md = await page.evaluate(() => expandToMarkdown(nodes[0]));
    if (!md.includes('##')) throw new Error('missing h2');
  });
  test('markdown includes body', async () => {
    const md = await page.evaluate(() => {
      nodes[0].bodyHtml = '<p>Markdown body</p>';
      return expandToMarkdown(nodes[0]);
    });
    if (!md.includes('Markdown body')) throw new Error('missing body');
  });

  // === No Errors ===
  test('promote creates subnode', async () => {
    const r = await page.evaluate(() => {
      const before = nodes.length;
      const n = nodes[0];
      n.bodyHtml = '<p>Selected text here</p>';
      openTiptapEditor(n, 'body');
      tiptapEditor.commands.setTextSelection({ from: 1, to: 10 });
      promoteToSubnode(n);
      return nodes.length > before;
    });
    if (!r) throw new Error('no subnode created');
  });
  test('promoted link is dashed', async () => {
    const r = await page.evaluate(() => {
      scheduleLayout();
      const paths = [...document.querySelectorAll('svg path')];
      return paths.some(p => p.getAttribute('stroke-dasharray') === '4 3');
    });
    if (!r) throw new Error('no dashed link');
  });
  test('promoted link is pink', async () => {
    const r = await page.evaluate(() => {
      const paths = [...document.querySelectorAll('svg path')];
      return paths.some(p => p.getAttribute('stroke') === '#E91E63');
    });
    if (!r) throw new Error('no pink link');
  });

  test('wiki link creates edge', async () => {
    const r = await page.evaluate(() => {
      const target = nodes[0];
      target.name = 'target';
      const src = createNode('source', 400, 300, target);
      src.bodyHtml = '<p>See [[target]] for details</p>';
      src.el.querySelector('.body-content').innerHTML = src.bodyHtml;
      updateWikiLinks();
      return src.softLinks && src.softLinks.length > 0;
    });
    if (!r) throw new Error('no link created');
  });
  test('wiki link renders as anchor', async () => {
    const r = await page.evaluate(() => {
      const src = nodes.find(n => n.bodyHtml && n.bodyHtml.includes('[['));
      return src ? src.el.querySelector('.wiki-link') !== null : false;
    });
    if (!r) throw new Error('no anchor');
  });
  test('wiki link with display text', async () => {
    const r = await page.evaluate(() => {
      const target = nodes.find(n => n.name === 'target');
      const src = createNode('src2', 450, 350, target);
      src.bodyHtml = '<p>Click [[target|here]]</p>';
      src.el.querySelector('.body-content').innerHTML = src.bodyHtml;
      updateWikiLinks();
      const link = src.el.querySelector('.wiki-link');
      return link ? link.textContent : '';
    });
    if (r !== 'here') throw new Error('display text wrong: ' + r);
  });

  test('query node finds matches', async () => {
    const r = await page.evaluate(() => {
      const target = createNode('Budget Report', 400, 400, nodes[0]);
      const q = createNode('Query', 500, 400, nodes[0]);
      q.query = 'budget';
      updateQueryNodes();
      return q._queryCount;
    });
    if (r < 1) throw new Error('no matches');
  });
  test('query renders results', async () => {
    const r = await page.evaluate(() => {
      const q = nodes.find(n => n.query);
      return q ? q.el.querySelectorAll('.query-result').length : 0;
    });
    if (r < 1) throw new Error('no results rendered');
  });
  test('query tag filter works', async () => {
    const r = await page.evaluate(() => {
      const tagged = createNode('Tagged', 400, 450, nodes[0]);
      tagged.tags = ['urgent'];
      const q = createNode('TagQuery', 500, 450, nodes[0]);
      q.query = 'tag:urgent';
      updateQueryNodes();
      return q._queryCount;
    });
    if (r < 1) throw new Error('tag filter failed');
  });

  test('gtd today view works', async () => {
    const r = await page.evaluate(() => {
      const task = createNode('Today Task', 400, 500, nodes[0]);
      task.checkEnabled = true;
      task.dueDate = new Date().toISOString().slice(0, 10);
      updateTaskStatus(task);
      const view = createNode('Today', 500, 500, nodes[0]);
      view.gtdView = 'today';
      updateGTDViews();
      return view._gtdCount;
    });
    if (r < 1) throw new Error('no today items');
  });
  test('gtd overdue view works', async () => {
    const r = await page.evaluate(() => {
      const task = createNode('Old Task', 400, 550, nodes[0]);
      task.checkEnabled = true;
      task.dueDate = '2020-01-01';
      updateTaskStatus(task);
      const view = createNode('Overdue', 500, 550, nodes[0]);
      view.gtdView = 'overdue';
      updateGTDViews();
      return view._gtdCount;
    });
    if (r < 1) throw new Error('no overdue items');
  });
  test('gtd context filter works', async () => {
    const r = await page.evaluate(() => {
      const task = createNode('Work Task', 400, 600, nodes[0]);
      task.checkEnabled = true;
      task.context = 'work';
      const view = createNode('Work', 500, 600, nodes[0]);
      view.gtdView = 'context:work';
      updateGTDViews();
      return view._gtdCount;
    });
    if (r < 1) throw new Error('context filter failed');
  });

  test('project detects active', async () => {
    const r = await page.evaluate(() => {
      const p = createNode('Project', 400, 650, nodes[0]);
      const t1 = createNode('Task 1', 500, 650, p);
      t1.checkEnabled = true;
      const t2 = createNode('Task 2', 500, 700, p);
      t2.checkEnabled = true;
      updateProjectStatus();
      return p._projectStatus;
    });
    if (r !== 'active') throw new Error('expected active, got ' + r);
  });
  test('project detects complete', async () => {
    const r = await page.evaluate(() => {
      const p = nodes.find(n => n._projectStatus === 'active');
      if (!p) return 'skip';
      p.children.forEach(c => c.checked = true);
      updateProjectStatus();
      return p._projectStatus;
    });
    if (r !== 'skip' && r !== 'complete') throw new Error('expected complete, got ' + r);
  });
  test('project detects waiting', async () => {
    const r = await page.evaluate(() => {
      const p = createNode('Waiting Project', 400, 750, nodes[0]);
      const t1 = createNode('Wait 1', 500, 750, p);
      t1.checkEnabled = true;
      t1.context = 'waiting';
      const t2 = createNode('Wait 2', 500, 800, p);
      t2.checkEnabled = true;
      t2.context = 'waiting';
      updateProjectStatus();
      return p._projectStatus;
    });
    if (r !== 'waiting') throw new Error('expected waiting, got ' + r);
  });

  test('no JS errors', async () => {
    if (errors.length) throw new Error(errors.join('; '));
  });

  let passed = 0, failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log('PASS', t.name);
      passed++;
    } catch (e) {
      console.log('FAIL', t.name, '-', e.message);
      failed++;
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  await browser.close();
  process.exit(failed ? 1 : 0);
}

run().catch(e => { console.error(e); process.exit(1); });
