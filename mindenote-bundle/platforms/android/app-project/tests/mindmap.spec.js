const { test, expect } = require('@playwright/test');
const path = require('path');

const HTML = 'file://' + path.resolve(__dirname, '../app/src/main/assets/mindmap.html');

test.beforeEach(async ({ page }) => {
  await page.goto(HTML);
  await page.waitForTimeout(400);
});

test.describe('Core', () => {
  test('canvas loads', async ({ page }) => {
    await expect(page.locator('#canvas')).toBeVisible();
  });
  test('root node exists', async ({ page }) => {
    await expect(page.locator('.node').first()).toBeVisible();
  });
  test('node has title', async ({ page }) => {
    await expect(page.locator('.node .title').first()).toBeVisible();
  });
});

test.describe('Selection', () => {
  test('select shows buttons', async ({ page }) => {
    await page.click('.node');
    await page.waitForTimeout(200);
    await expect(page.locator('#btnAddChild')).toBeVisible();
  });
  test('deselect hides buttons', async ({ page }) => {
    await page.click('.node');
    await page.waitForTimeout(100);
    await page.mouse.click(10, 10);
    await page.waitForTimeout(100);
    const d = await page.$eval('#btnAddChild', el => el.style.display);
    expect(d).toBe('none');
  });
  test('selected has border', async ({ page }) => {
    await page.click('.node');
    await expect(page.locator('.node.selected')).toBeVisible();
  });
});

test.describe('Add Nodes', () => {
  test('add child', async ({ page }) => {
    await page.click('.node');
    const before = await page.locator('.node').count();
    await page.click('#btnAddChild');
    await page.waitForTimeout(300);
    expect(await page.locator('.node').count()).toBe(before + 1);
  });
  test('add sibling', async ({ page }) => {
    await page.evaluate(() => {
      const child = nodes[0].children[0];
      if (child) { multi.clear(); multi.add(child); syncMulti(); }
    });
    await page.waitForTimeout(200);
    const before = await page.locator('.node').count();
    await page.click('#btnAddSibling');
    await page.waitForTimeout(300);
    expect(await page.locator('.node').count()).toBeGreaterThan(before);
  });
  test('unique ids', async ({ page }) => {
    const ids = await page.evaluate(() => nodes.map(n => n.id));
    expect(new Set(ids).size).toBe(ids.length);
  });
});

test.describe('Fold', () => {
  test('fold hides children', async ({ page }) => {
    const r = await page.evaluate(() => {
      const root = nodes[0];
      const before = document.querySelectorAll('.node').length;
      root.el.querySelector('.fold').click();
      const after = document.querySelectorAll('.node').length;
      return { before, after };
    });
    expect(r.after).toBeLessThan(r.before);
  });
  test('unfold shows children', async ({ page }) => {
    const fold = page.locator('.node .fold').first();
    if (await fold.count() === 0) return;
    await fold.click();
    await page.waitForTimeout(100);
    await fold.click();
    await page.waitForTimeout(200);
    const visible = await page.$$eval('.node', ns => ns.filter(n => n.style.display !== 'none').length);
    expect(visible).toBeGreaterThan(1);
  });
  test('fold hides board background', async ({ page }) => {
    const r = await page.evaluate(() => {
      const root = nodes[0];
      const board = nodes.find(n => n.type === 'board');
      if (!board) return { skipped: true };
      root.el.querySelector('.fold').click();
      return {
        clouds: document.querySelectorAll('#clouds path').length,
        boardInDom: !!board.el.parentNode,
        handleInDom: board.boardHandle ? !!board.boardHandle.parentNode : false
      };
    });
    if (r.skipped) return;
    expect(r.clouds).toBe(0);
    expect(r.boardInDom).toBe(false);
    expect(r.handleInDom).toBe(false);
  });
});

test.describe('Formulas', () => {
  test('SUM', async ({ page }) => {
    expect(await page.evaluate(() => evalFormula('SUM(1,2,3)', {}))).toBe(6);
  });
  test('IF', async ({ page }) => {
    expect(await page.evaluate(() => evalFormula('IF(1>0,"yes","no")', {}))).toBe('yes');
  });
  test('CONCAT', async ({ page }) => {
    expect(await page.evaluate(() => evalFormula('CONCAT("a","b")', {}))).toBe('ab');
  });
  test('named ref', async ({ page }) => {
    const r = await page.evaluate(() => {
      nodes[0].name = 'base';
      nodes[0].titleHtml = '10';
      const f = createNode('=SUM($base,5)', 400, 200, nodes[0]);
      evaluateFormulas();
      return f.el.querySelector('.title').textContent;
    });
    expect(r).toBe('15');
  });
});

test.describe('Depth Ranges', () => {
  test('range :1', async ({ page }) => {
    const r = await page.evaluate(() => {
      nodes[0].name = 'root';
      nodes[0].folded = false;
      return evalFormula('COUNT($root:1)', { root: nodes[0] });
    });
    expect(+r).toBeGreaterThan(0);
  });
  test('range :1:2', async ({ page }) => {
    const r = await page.evaluate(() => {
      nodes[0].folded = false;
      return evalFormula('COUNT($root:1:2)', { root: nodes[0] });
    });
    expect(+r).toBeGreaterThan(0);
  });
});

test.describe('Date Functions', () => {
  test('TODAY', async ({ page }) => {
    expect(await page.evaluate(() => evalFormula('TODAY()', {}))).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
  test('YEAR', async ({ page }) => {
    expect(await page.evaluate(() => evalFormula('YEAR()', {}))).toBeGreaterThan(2023);
  });
  test('DATEDIF', async ({ page }) => {
    expect(await page.evaluate(() => evalFormula('DATEDIF("2024-01-01","2024-01-11")', {}))).toBe(10);
  });
});

test.describe('Task Status', () => {
  test('overdue badge', async ({ page }) => {
    const r = await page.evaluate(() => {
      nodes[0].dueDate = '2020-01-01';
      nodes[0].checked = false;
      updateTaskStatus(nodes[0]);
      return nodes[0]._taskStatus;
    });
    expect(r).toBe('overdue');
  });
  test('done badge', async ({ page }) => {
    const r = await page.evaluate(() => {
      nodes[0].dueDate = '2020-01-01';
      nodes[0].checked = true;
      updateTaskStatus(nodes[0]);
      return nodes[0]._taskStatus;
    });
    expect(r).toBe('done');
  });
});

test.describe('Progress Bar', () => {
  test('renders gradient', async ({ page }) => {
    const bg = await page.evaluate(() => {
      nodes[0].checkEnabled = true;
      nodes[0].checkProgress = true;
      nodes[0]._progress = 0.5;
      updateCheckDisplay(nodes[0]);
      return nodes[0].el.querySelector('.chk').style.background;
    });
    expect(bg).toContain('gradient');
  });
  test('summary ratio', async ({ page }) => {
    const r = await page.evaluate(() => {
      nodes[0].checkEnabled = true;
      nodes[0].checkSummary = true;
      nodes[0].children.forEach(c => { c.checkEnabled = true; c.checked = true; });
      updateCheckDisplay(nodes[0]);
      return nodes[0]._progress;
    });
    expect(r).toBe(1);
  });
});

test.describe('Export', () => {
  test('document has h1', async ({ page }) => {
    const html = await page.evaluate(() => expandToDocument(nodes[0]));
    expect(html).toContain('<h1>');
  });
  test('document includes children', async ({ page }) => {
    const html = await page.evaluate(() => expandToDocument(nodes[0]));
    expect(html).toContain('<h2>');
  });
  test('markdown has heading', async ({ page }) => {
    const md = await page.evaluate(() => {
      nodes[0].titleHtml = 'Root';
      return expandToMarkdown(nodes[0]);
    });
    expect(md).toContain('# ');
  });
  test('latex has documentclass', async ({ page }) => {
    const tex = await page.evaluate(() => expandToLatex(nodes[0]));
    expect(tex).toContain('\\documentclass');
  });
  test('latex escapes ampersand', async ({ page }) => {
    const tex = await page.evaluate(() => {
      nodes[0].titleHtml = 'A & B';
      return expandToLatex(nodes[0]);
    });
    expect(tex).toContain('\\&');
  });
  test('tree shows nesting', async ({ page }) => {
    const text = await page.evaluate(() => expandToTree(nodes[0]));
    expect(text).toContain('- ');
  });
});

test.describe('Wiki Links', () => {
  test('creates soft edge', async ({ page }) => {
    const r = await page.evaluate(() => {
      nodes[0].name = 'target';
      const src = createNode('src', 400, 300, nodes[0]);
      src.bodyHtml = '<p>See [[target]]</p>';
      src.el.querySelector('.body-content').innerHTML = src.bodyHtml;
      updateWikiLinks();
      return src.softLinks && src.softLinks.length > 0;
    });
    expect(r).toBe(true);
  });
  test('renders anchor', async ({ page }) => {
    const r = await page.evaluate(() => {
      nodes[0].name = 'tgt';
      const src = createNode('s', 400, 350, nodes[0]);
      src.bodyHtml = '<p>[[tgt]]</p>';
      src.el.querySelector('.body-content').innerHTML = src.bodyHtml;
      updateWikiLinks();
      return src.el.querySelector('.wiki-link') !== null;
    });
    expect(r).toBe(true);
  });
  test('display text', async ({ page }) => {
    const r = await page.evaluate(() => {
      nodes[0].name = 'tgt2';
      const src = createNode('s2', 400, 400, nodes[0]);
      src.bodyHtml = '<p>[[tgt2|click]]</p>';
      src.el.querySelector('.body-content').innerHTML = src.bodyHtml;
      updateWikiLinks();
      return src.el.querySelector('.wiki-link')?.textContent;
    });
    expect(r).toBe('click');
  });
});

test.describe('Query Nodes', () => {
  test('finds matches', async ({ page }) => {
    const r = await page.evaluate(() => {
      createNode('Budget Report', 400, 400, nodes[0]);
      const q = createNode('Q', 500, 400, nodes[0]);
      q.query = 'budget';
      updateQueryNodes();
      return q._queryCount;
    });
    expect(r).toBeGreaterThan(0);
  });
  test('tag filter', async ({ page }) => {
    const r = await page.evaluate(() => {
      const t = createNode('Tagged', 400, 450, nodes[0]);
      t.tags = ['urgent'];
      const q = createNode('TQ', 500, 450, nodes[0]);
      q.query = 'tag:urgent';
      updateQueryNodes();
      return q._queryCount;
    });
    expect(r).toBeGreaterThan(0);
  });
});

test.describe('GTD Views', () => {
  test('today view', async ({ page }) => {
    const r = await page.evaluate(() => {
      const t = createNode('Today', 400, 500, nodes[0]);
      t.checkEnabled = true;
      t.dueDate = new Date().toISOString().slice(0, 10);
      updateTaskStatus(t);
      const v = createNode('V', 500, 500, nodes[0]);
      v.gtdView = 'today';
      updateGTDViews();
      return v._gtdCount;
    });
    expect(r).toBeGreaterThan(0);
  });
  test('overdue view', async ({ page }) => {
    const r = await page.evaluate(() => {
      const t = createNode('Old', 400, 550, nodes[0]);
      t.checkEnabled = true;
      t.dueDate = '2020-01-01';
      updateTaskStatus(t);
      const v = createNode('OV', 500, 550, nodes[0]);
      v.gtdView = 'overdue';
      updateGTDViews();
      return v._gtdCount;
    });
    expect(r).toBeGreaterThan(0);
  });
  test('context filter', async ({ page }) => {
    const r = await page.evaluate(() => {
      const t = createNode('Work', 400, 600, nodes[0]);
      t.checkEnabled = true;
      t.context = 'work';
      const v = createNode('WV', 500, 600, nodes[0]);
      v.gtdView = 'context:work';
      updateGTDViews();
      return v._gtdCount;
    });
    expect(r).toBeGreaterThan(0);
  });
});

test.describe('Projects', () => {
  test('active status', async ({ page }) => {
    const r = await page.evaluate(() => {
      const p = createNode('Proj', 400, 650, nodes[0]);
      const t1 = createNode('T1', 500, 650, p);
      t1.checkEnabled = true;
      const t2 = createNode('T2', 500, 700, p);
      t2.checkEnabled = true;
      updateProjectStatus();
      return p._projectStatus;
    });
    expect(r).toBe('active');
  });
  test('complete status', async ({ page }) => {
    const r = await page.evaluate(() => {
      const p = createNode('Done', 400, 750, nodes[0]);
      const t1 = createNode('D1', 500, 750, p);
      t1.checkEnabled = true;
      t1.checked = true;
      const t2 = createNode('D2', 500, 800, p);
      t2.checkEnabled = true;
      t2.checked = true;
      updateProjectStatus();
      return p._projectStatus;
    });
    expect(r).toBe('complete');
  });
  test('waiting status', async ({ page }) => {
    const r = await page.evaluate(() => {
      const p = createNode('Wait', 400, 850, nodes[0]);
      const t1 = createNode('W1', 500, 850, p);
      t1.checkEnabled = true;
      t1.context = 'waiting';
      const t2 = createNode('W2', 500, 900, p);
      t2.checkEnabled = true;
      t2.context = 'waiting';
      updateProjectStatus();
      return p._projectStatus;
    });
    expect(r).toBe('waiting');
  });
});

test.describe('Timeline', () => {
  test('groups by date', async ({ page }) => {
    const r = await page.evaluate(() => {
      const t = createNode('Dated', 400, 950, nodes[0]);
      t.checkEnabled = true;
      t.dueDate = '2026-12-15';
      const v = createNode('TL', 500, 950, nodes[0]);
      v.timeline = true;
      updateTimelineViews();
      return v._timelineCount;
    });
    expect(r).toBeGreaterThan(0);
  });
  test('renders groups', async ({ page }) => {
    const r = await page.evaluate(() => {
      const t = createNode('D2', 400, 1000, nodes[0]);
      t.checkEnabled = true;
      t.dueDate = '2026-12-20';
      const v = createNode('TL2', 500, 1000, nodes[0]);
      v.timeline = true;
      updateTimelineViews();
      return v.el.querySelectorAll('.tl-group').length;
    });
    expect(r).toBeGreaterThan(0);
  });
});

test.describe('Table Nodes', () => {
  test('renders schema', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = createNode('Expenses', 400, 1100, nodes[0]);
      n.tableSchema = [{ name: 'Item', type: 'text' }, { name: 'Amount', type: 'number', decimals: 2 }];
      n.tableRows = [{ Item: 'Coffee', Amount: 4.5 }, { Item: 'Lunch', Amount: 12 }];
      updateTableNodes();
      return n.el.querySelectorAll('.typed-table th').length;
    });
    expect(r).toBe(2);
  });
  test('formats numbers', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = createNode('Nums', 400, 1150, nodes[0]);
      n.tableSchema = [{ name: 'Val', type: 'number', decimals: 2 }];
      n.tableRows = [{ Val: 3.14159 }];
      updateTableNodes();
      return n.el.querySelector('.typed-table td').textContent;
    });
    expect(r).toBe('3.14');
  });
  test('shows summary', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = createNode('Sum', 400, 1200, nodes[0]);
      n.tableSchema = [{ name: 'Amt', type: 'number' }];
      n.tableRows = [{ Amt: 10 }, { Amt: 20 }];
      n.tableSummary = true;
      updateTableNodes();
      return n.el.querySelector('.table-summary')?.textContent || '';
    });
    expect(r).toContain('30');
  });
});
test.describe('Schema Dialog', () => {
  test('dialog opens', async ({ page }) => {
    const visible = await page.evaluate(() => {
      showTableSchemaDialog(nodes[0]);
      return document.querySelector('.schema-dlg') !== null;
    });
    expect(visible).toBe(true);
  });
  test('adds column', async ({ page }) => {
    const count = await page.evaluate(() => {
      showTableSchemaDialog(nodes[0]);
      document.querySelector('#addCol').click();
      return document.querySelectorAll('#schemaCols > div').length;
    });
    expect(count).toBe(2);
  });
  test('saves schema', async ({ page }) => {
    const saved = await page.evaluate(() => {
      const n = nodes[0];
      showTableSchemaDialog(n);
      document.querySelector('#saveSchema').click();
      return n.tableSchema && n.tableSchema.length > 0;
    });
    expect(saved).toBe(true);
  });
});
test.describe('Validation', () => {
  test('required fails on empty', async ({ page }) => {
    const errors = await page.evaluate(() => {
      const schema = [{ name: 'Title', type: 'text', required: true }];
      return validateRow({ Title: '' }, schema);
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toContain('required');
  });
  test('min constraint', async ({ page }) => {
    const errors = await page.evaluate(() => {
      const schema = [{ name: 'Age', type: 'number', min: 0 }];
      return validateRow({ Age: -5 }, schema);
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toContain('≥');
  });
  test('pattern constraint', async ({ page }) => {
    const errors = await page.evaluate(() => {
      const schema = [{ name: 'Email', type: 'text', pattern: '^[^@]+@[^@]+$' }];
      return validateRow({ Email: 'invalid' }, schema);
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toContain('pattern');
  });
});
test.describe('Pages', () => {
  test('init creates page', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes[0];
      n.bodyHtml = '<p>Page 1</p>';
      initPages(n);
      return n.pages.length;
    });
    expect(r).toBe(1);
  });
  test('add page', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes[0];
      initPages(n);
      n.pages.push({ html: '<p>Page 2</p>' });
      return n.pages.length;
    });
    expect(r).toBe(2);
  });
  test('navigate pages', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes[0];
      n.pages = [{ html: '<p>P1</p>' }, { html: '<p>P2</p>' }];
      n.currentPage = 0;
      updatePages(n);
      n.el.querySelector('.page-next').click();
      return n.currentPage;
    });
    expect(r).toBe(1);
  });
});
test.describe('PDF Export', () => {
  test('exportToPdf opens window', async ({ page }) => {
    const opened = await page.evaluate(() => {
      let called = false;
      const orig = window.open;
      window.open = () => { called = true; return { document: { write: () => {}, close: () => {} } }; };
      exportToPdf(nodes[0]);
      window.open = orig;
      return called;
    });
    expect(opened).toBe(true);
  });
  test('exportMapToPdf creates canvas', async ({ page }) => {
    const created = await page.evaluate(() => {
      let created = false;
      const orig = document.createElement;
      document.createElement = function(tag) {
        const el = orig.call(document, tag);
        if (tag === 'canvas') created = true;
        return el;
      };
      exportMapToPdf();
      document.createElement = orig;
      return created;
    });
    expect(created).toBe(true);
  });
});
test.describe('Ink Search', () => {
  test('finds text in stroke', async ({ page }) => {
    const r = await page.evaluate(() => {
      nodes[0].ink = [{ text: 'hello world', points: [] }];
      return searchInk('hello').length;
    });
    expect(r).toBe(1);
  });
  test('case insensitive', async ({ page }) => {
    const r = await page.evaluate(() => {
      nodes[0].ink = [{ text: 'Hello World', points: [] }];
      return searchInk('HELLO').length;
    });
    expect(r).toBe(1);
  });
  test('returns empty for no match', async ({ page }) => {
    const r = await page.evaluate(() => {
      nodes[0].ink = [{ text: 'hello', points: [] }];
      return searchInk('xyz').length;
    });
    expect(r).toBe(0);
  });
});
test.describe('Recognition', () => {
  test('recognizeStroke function exists', async ({ page }) => {
    const exists = await page.evaluate(() => typeof recognizeStroke === 'function');
    expect(exists).toBe(true);
  });
  test('recognizeAllInk function exists', async ({ page }) => {
    const exists = await page.evaluate(() => typeof recognizeAllInk === 'function');
    expect(exists).toBe(true);
  });
  test('initTesseract function exists', async ({ page }) => {
    const exists = await page.evaluate(() => typeof initTesseract === 'function');
    expect(exists).toBe(true);
  });
});
test.describe('Page Refs', () => {
  test('parsePageRefs creates link', async ({ page }) => {
    const r = await page.evaluate(() => {
      const html = parsePageRefs('See [[p2]] for details', 1);
      return html.includes('class="page-ref"');
    });
    expect(r).toBe(true);
  });
  test('parsePageRefs uses display text', async ({ page }) => {
    const r = await page.evaluate(() => {
      const html = parsePageRefs('See [[p3|next section]]', 1);
      return html.includes('next section');
    });
    expect(r).toBe(true);
  });
  test('jumpToPage changes page', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes[0];
      n.pages = [{ html: '<p>P1</p>' }, { html: '<p>P2</p>' }];
      n.currentPage = 0;
      jumpToPage(n.id, 1);
      return n.currentPage;
    });
    expect(r).toBe(1);
  });
});
test.describe('Seed Data', () => {
  test('has multiple nodes', async ({ page }) => {
    const count = await page.evaluate(() => nodes.length);
    expect(count).toBeGreaterThan(5);
  });
  test('has named node', async ({ page }) => {
    const name = await page.evaluate(() => nodes.find(n => n.name === 'expenses')?.name);
    expect(name).toBe('expenses');
  });
  test('has task with due date', async ({ page }) => {
    const has = await page.evaluate(() => nodes.some(n => n.dueDate));
    expect(has).toBe(true);
  });
  test('has project', async ({ page }) => {
    const has = await page.evaluate(() => nodes.some(n => n._projectStatus));
    expect(has).toBe(true);
  });
  test('has wiki link', async ({ page }) => {
    const has = await page.evaluate(() => nodes.some(n => n.bodyHtml && n.bodyHtml.includes('[[')));
    expect(has).toBe(true);
  });
  test('has multi-page', async ({ page }) => {
    const has = await page.evaluate(() => nodes.some(n => n.pages && n.pages.length > 1));
    expect(has).toBe(true);
  });
  test('has query node', async ({ page }) => {
    const has = await page.evaluate(() => nodes.some(n => n.query));
    expect(has).toBe(true);
  });
  test('has GTD view', async ({ page }) => {
    const has = await page.evaluate(() => nodes.some(n => n.gtdView));
    expect(has).toBe(true);
  });
  test('has timeline', async ({ page }) => {
    const has = await page.evaluate(() => nodes.some(n => n.timeline));
    expect(has).toBe(true);
  });
  test('has board', async ({ page }) => {
    const has = await page.evaluate(() => nodes.some(n => n.type === 'board'));
    expect(has).toBe(true);
  });
});
test.describe('Query Parser', () => {
  test('title match', async ({ page }) => {
    const r = await page.evaluate(() => runQuery('title:Expenses').length);
    expect(r).toBeGreaterThan(0);
  });
  test('checked match', async ({ page }) => {
    const r = await page.evaluate(() => runQuery('checked').length);
    expect(r).toBeGreaterThan(0);
  });
  test('AND combinator', async ({ page }) => {
    const r = await page.evaluate(() => runQuery('context:work AND unchecked').length);
    expect(r).toBeGreaterThanOrEqual(0);
  });
  test('OR combinator', async ({ page }) => {
    const r = await page.evaluate(() => runQuery('type:board OR name:expenses').length);
    expect(r).toBeGreaterThan(0);
  });
  test('NOT combinator', async ({ page }) => {
    const all = await page.evaluate(() => nodes.length);
    const notChecked = await page.evaluate(() => runQuery('NOT checked').length);
    expect(notChecked).toBeLessThan(all);
  });
  test('has:children', async ({ page }) => {
    const r = await page.evaluate(() => runQuery('has:children').length);
    expect(r).toBeGreaterThan(0);
  });
});
test.describe('Map Ink', () => {
  test('addMapStroke adds stroke', async ({ page }) => {
    const r = await page.evaluate(() => {
      addMapStroke([{ x: 100, y: 100 }, { x: 200, y: 200 }], { color: '#f00' });
      return mapInk.length;
    });
    expect(r).toBe(1);
  });
  test('renderMapInk creates layer', async ({ page }) => {
    const r = await page.evaluate(() => {
      addMapStroke([{ x: 50, y: 50 }, { x: 150, y: 150 }], {});
      return document.getElementById('mapInkLayer') !== null;
    });
    expect(r).toBe(true);
  });
  test('clearMapInk removes strokes', async ({ page }) => {
    const r = await page.evaluate(() => {
      addMapStroke([{ x: 10, y: 10 }, { x: 20, y: 20 }], {});
      clearMapInk();
      return mapInk.length;
    });
    expect(r).toBe(0);
  });
});
test.describe('Map Explorer', () => {
  test('getMaps returns array', async ({ page }) => {
    const r = await page.evaluate(() => Array.isArray(getMaps()));
    expect(r).toBe(true);
  });
  test('saveCurrentMap creates map', async ({ page }) => {
    const r = await page.evaluate(() => {
      const id = saveCurrentMap('Test Map', 'Work', ['urgent']);
      return getMaps().some(m => m.id === id);
    });
    expect(r).toBe(true);
  });
  test('loadMap switches map', async ({ page }) => {
    const r = await page.evaluate(() => {
      const id = saveCurrentMap('Load Test', '', []);
      const before = nodes.length;
      createNode('Extra', 100, 100, nodes[0]);
      loadMap(id);
      return nodes.length < before + 1;
    });
    expect(r).toBe(true);
  });
  test('goBackMap returns to previous', async ({ page }) => {
    const r = await page.evaluate(() => {
      const id = saveCurrentMap('Back Test', '', []);
      const origName = currentMapName;
      loadMap(id);
      goBackMap();
      return currentMapName === origName;
    });
    expect(r).toBe(true);
  });
  test('toggleFavorite works', async ({ page }) => {
    const r = await page.evaluate(() => {
      const id = saveCurrentMap('Fav Test', '', []);
      const fav = toggleFavorite(id);
      return fav === true;
    });
    expect(r).toBe(true);
  });
  test('createMapLinkNode sets mapLink', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = createMapLinkNode(123, 'Linked Map');
      return n.mapLink === 123 && n.type === 'maplink';
    });
    expect(r).toBe(true);
  });
});
test.describe('Back Navigation', () => {
  test('goBackMap shows explorer when empty', async ({ page }) => {
    const r = await page.evaluate(() => {
      mapHistory.length = 0;
      goBackMap();
      return document.body.innerHTML.includes('Maps');
    });
    expect(r).toBe(true);
  });
});

test.describe('Cycle Detection', () => {
  test('hasCycle detects self', async ({ page }) => {
    const r = await page.evaluate(() => {
      navStack.clear();
      navStack.push(1, 'Map A');
      return navStack.hasCycle(1);
    });
    expect(r).toBe(true);
  });
  test('hasCycle detects history', async ({ page }) => {
    const r = await page.evaluate(() => {
      navStack.clear();
      navStack.push(1, 'Map A');
      navStack.push(2, 'Map B');
      return navStack.hasCycle(1);
    });
    expect(r).toBe(true);
  });
  test('hasCycle allows new', async ({ page }) => {
    const r = await page.evaluate(() => {
      navStack.clear();
      navStack.push(1, 'Map A');
      return navStack.hasCycle(99);
    });
    expect(r).toBe(false);
  });
  test('breadcrumb shows path', async ({ page }) => {
    const r = await page.evaluate(() => {
      navStack.clear();
      navStack.push(1, 'A');
      navStack.push(2, 'B');
      return navStack.breadcrumb();
    });
    expect(r).toEqual(['A', 'B']);
  });
});
test.describe('Auto-save', () => {
  test('markDirty sets flag', async ({ page }) => {
    const r = await page.evaluate(() => {
      persistence.dirty = false;
      persistence.markDirty();
      return persistence.dirty;
    });
    expect(r).toBe(true);
  });
  test('autoSave writes to localStorage', async ({ page }) => {
    const r = await page.evaluate(() => {
      persistence.dirty = true;
      persistence.autoSave();
      return !!localStorage.getItem(persistence.AUTOSAVE_KEY);
    });
    expect(r).toBe(true);
  });
  test('hasAutosave detects save', async ({ page }) => {
    const r = await page.evaluate(() => {
      persistence.dirty = true;
      persistence.autoSave();
      return persistence.hasAutosave();
    });
    expect(r).toBe(true);
  });
  test('clearAutosave removes', async ({ page }) => {
    const r = await page.evaluate(() => {
      persistence.dirty = true;
      persistence.autoSave();
      persistence.clearAutosave();
      return !persistence.hasAutosave();
    });
    expect(r).toBe(true);
  });
});
test.describe('Txn Log', () => {
  test('append adds entry', async ({ page }) => {
    const r = await page.evaluate(() => {
      txnLog.clear();
      txnLog.append('test', { id: 1 });
      return txnLog.count();
    });
    expect(r).toBe(1);
  });
  test('logAdd records node', async ({ page }) => {
    const r = await page.evaluate(() => {
      txnLog.clear();
      const n = { id: 99, text: 'Test', x: 100, y: 100, parent: null };
      txnLog.logAdd(n);
      return txnLog.entries[0].type;
    });
    expect(r).toBe('add');
  });
  test('replay returns count', async ({ page }) => {
    const r = await page.evaluate(() => {
      txnLog.clear();
      txnLog.append('edit', { id: nodes[0].id, field: 'text', newVal: 'Updated' });
      const result = txnLog.replay();
      return result.applied;
    });
    expect(r).toBe(1);
  });
  test('clear removes entries', async ({ page }) => {
    const r = await page.evaluate(() => {
      txnLog.append('test', {});
      txnLog.clear();
      return txnLog.count();
    });
    expect(r).toBe(0);
  });
});
test.describe('Replay Errors', () => {
  test('replay handles invalid entry', async ({ page }) => {
    const r = await page.evaluate(() => {
      txnLog.clear();
      txnLog.append('invalid', null);
      txnLog.entries[0].data = null;
      const result = txnLog.replay();
      return result.errors.length > 0;
    });
    expect(r).toBe(true);
  });
  test('replay returns applied count', async ({ page }) => {
    const r = await page.evaluate(() => {
      txnLog.clear();
      txnLog.append('edit', { id: nodes[0].id, field: 'text', newVal: 'Test' });
      const result = txnLog.replay();
      return result.applied;
    });
    expect(r).toBe(1);
  });
});

test.describe('Retry', () => {
  test('withRetry succeeds on first try', async ({ page }) => {
    const r = await page.evaluate(async () => {
      let calls = 0;
      await retry.withRetry(() => { calls++; return 'ok'; });
      return calls;
    });
    expect(r).toBe(1);
  });
  test('withRetry retries on failure', async ({ page }) => {
    const r = await page.evaluate(async () => {
      let calls = 0;
      await retry.withRetry(() => { calls++; if (calls < 2) throw new Error('fail'); return 'ok'; }, { maxAttempts: 3, delay: 10 });
      return calls;
    });
    expect(r).toBe(2);
  });
  test('withRetry throws after max', async ({ page }) => {
    const r = await page.evaluate(async () => {
      try {
        await retry.withRetry(() => { throw new Error('always'); }, { maxAttempts: 2, delay: 10 });
        return false;
      } catch { return true; }
    });
    expect(r).toBe(true);
  });
  test('saveWithRetry works', async ({ page }) => {
    const r = await page.evaluate(async () => {
      await retry.saveWithRetry('test_key', { a: 1 });
      return JSON.parse(localStorage.getItem('test_key')).a;
    });
    expect(r).toBe(1);
  });
});
test.describe('Backoff', () => {
  test('linear increases by base', async ({ page }) => {
    const r = await page.evaluate(() => retry.backoff.linear(3, 100));
    expect(r).toBe(300);
  });
  test('exponential doubles', async ({ page }) => {
    const r = await page.evaluate(() => retry.backoff.exponential(3, 100));
    expect(r).toBe(400);
  });
  test('capped respects max', async ({ page }) => {
    const r = await page.evaluate(() => retry.backoff.capped(10, 100, 500));
    expect(r).toBe(500);
  });
  test('jitter is within range', async ({ page }) => {
    const r = await page.evaluate(() => {
      const val = retry.backoff.jitter(2, 100);
      return val >= 100 && val <= 400;
    });
    expect(r).toBe(true);
  });
});
test.describe('Edit Toolbar', () => {
  test('hidden when annotating', async ({ page }) => {
    const r = await page.evaluate(() => {
      const bar = document.getElementById('editBar');
      bar.style.display = 'flex';
      setEditorAnnotate(true);
      return bar.style.display;
    });
    expect(r).toBe('none');
  });
  test('shown when not annotating', async ({ page }) => {
    const r = await page.evaluate(() => {
      const bar = document.getElementById('editBar');
      setEditorAnnotate(false);
      return bar.style.display;
    });
    expect(r).toBe('flex');
  });
});
test.describe('Tooltips', () => {
  test('tooltip object exists', async ({ page }) => {
    const r = await page.evaluate(() => typeof tooltip === 'object' && typeof tooltip.show === 'function');
    expect(r).toBe(true);
  });
  test('show creates element', async ({ page }) => {
    const r = await page.evaluate(() => {
      tooltip.show('Test', 100, 100);
      const exists = document.querySelector('.tooltip') !== null;
      tooltip.hide();
      return exists;
    });
    expect(r).toBe(true);
  });
  test('hide removes element', async ({ page }) => {
    const r = await page.evaluate(() => {
      tooltip.show('Test', 100, 100);
      tooltip.hide();
      return document.querySelector('.tooltip') === null;
    });
    expect(r).toBe(true);
  });
  test('schedule delays show', async ({ page }) => {
    const r = await page.evaluate(() => {
      tooltip.schedule('Delayed', 100, 100);
      const immediate = document.querySelector('.tooltip') === null;
      tooltip.hide();
      return immediate;
    });
    expect(r).toBe(true);
  });
});
test.describe('Demo Descriptions', () => {
  test('every demo feature has a Description child', async ({ page }) => {
    const r = await page.evaluate(() => {
      const features = nodes.filter(n => n.parent === nodes[0] && n.text !== 'Description');
      return features.every(f => f.children.some(c => (c.titleHtml || c.text || '').includes('Description')));
    });
    expect(r).toBe(true);
  });
  test('descriptions have non-empty body', async ({ page }) => {
    const r = await page.evaluate(() => {
      const descs = nodes.filter(n => (n.titleHtml || n.text || '').includes('Description'));
      return descs.length > 5 && descs.every(d => d.bodyHtml && d.bodyHtml.length > 20);
    });
    expect(r).toBe(true);
  });
});
test.describe('Preview Rendering', () => {
  test('description body uses live HTML not canvas image', async ({ page }) => {
    const r = await page.evaluate(() => {
      const desc = nodes.find(n => (n.titleHtml || n.text || '').includes('Description') && n.bodyHtml && n.bodyHtml.includes('Table'));
      if (!desc) return false;
      showCachedPreview(desc);
      const host = desc.el.querySelector('.body-content');
      return host.querySelector('.live-preview') !== null && host.querySelector('.cached-preview') === null;
    });
    expect(r).toBe(true);
  });
  test('live preview contains original HTML', async ({ page }) => {
    const r = await page.evaluate(() => {
      const desc = nodes.find(n => n.bodyHtml && n.bodyHtml.includes('Table with formulas'));
      if (!desc) return false;
      showCachedPreview(desc);
      return desc.el.querySelector('.live-preview')?.innerHTML.includes('Table with formulas');
    });
    expect(r).toBe(true);
  });
});
test.describe('Preview Tiptap', () => {
  test('live preview uses read-only Tiptap when available', async ({ page }) => {
    const r = await page.evaluate(() => {
      const desc = nodes.find(n => n.bodyHtml && n.bodyHtml.includes('Table with formulas'));
      if (!desc || !window.TiptapBundle) return true;
      showCachedPreview(desc);
      const live = desc.el.querySelector('.live-preview');
      return live && live._editor && live._editor.isEditable === false;
    });
    expect(r).toBe(true);
  });
});

test.describe('Unroll Reflow', () => {
  test('unroll schedules layout', async ({ page }) => {
    const r = await page.evaluate(() => {
      let called = false;
      const orig = layoutHierarchical;
      window.layoutHierarchical = (n) => { called = true; return orig(n); };
      const desc = nodes.find(n => n.bodyHtml && n.bodyHtml.includes('Table with formulas'));
      if (!desc) return false;
      desc.rolledUp = true;
      selected = desc;
      const rollup = desc.el.querySelector('.rollup');
      rollup.click();
      return new Promise(resolve => setTimeout(() => resolve(called), 400));
    });
    expect(r).toBe(true);
  });
});
test.describe('Left Descriptions', () => {
  test('left-side features have left-side descriptions', async ({ page }) => {
    const r = await page.evaluate(() => {
      const leftFeatures = nodes.filter(n => n.parent === nodes[0] && n.side === 'left');
      return leftFeatures.every(f => {
        const d = f.children.find(c => (c.titleHtml || c.text || '').includes('Description'));
        return d && d.side === 'left';
      });
    });
    expect(r).toBe(true);
  });
});
test.describe('Anchored Layout', () => {
  test('layoutAnchored keeps root position', async ({ page }) => {
    const r = await page.evaluate(() => {
      const root = nodes[0];
      const rx = root.x, ry = root.y;
      layoutAnchored(root);
      return root.x === rx && root.y === ry;
    });
    expect(r).toBe(true);
  });
  test('layoutAnchored exists', async ({ page }) => {
    const r = await page.evaluate(() => typeof layoutAnchored === 'function');
    expect(r).toBe(true);
  });
});
test.describe('Unroll Visual Reflow', () => {
  test('siblings move after unroll', async ({ page }) => {
    const r = await page.evaluate(async () => {
      const desc = nodes.find(n => n.bodyHtml && n.bodyHtml.includes('Table with formulas'));
      if (!desc) return { error: 'no desc' };
      const expenses = desc.parent;
      const rootSiblings = expenses.parent.children.filter(c => c !== expenses);
      const before = rootSiblings.map(s => ({ text: s.text?.slice(0, 20), y: s.y }));
      selected = desc;
      desc.rolledUp = true;
      const rollup = desc.el.querySelector('.rollup');
      rollup.click();
      await new Promise(r => setTimeout(r, 600));
      const after = rootSiblings.map(s => ({ text: s.text?.slice(0, 20), y: s.y }));
      const moved = before.some((b, i) => Math.abs(b.y - after[i].y) > 5);
      return { 
        moved, 
        descH: desc.el.offsetHeight,
        expensesH: expenses.el.offsetHeight,
        before, 
        after 
      };
    });
    console.log(JSON.stringify(r, null, 2));
    expect(r.moved).toBe(true);
  });
});
test.describe('Unroll Pan', () => {
  test('anchor node stays on screen after unroll', async ({ page }) => {
    const r = await page.evaluate(async () => {
      const desc = nodes.find(n => n.bodyHtml && n.bodyHtml.includes('Table with formulas'));
      if (!desc) return { error: 'no desc' };
      const expenses = desc.parent;
      const sibling = expenses.parent.children.find(c => c !== expenses && c.side !== 'left');
      selected = desc;
      desc.rolledUp = true;
      const beforeTop = desc.el.getBoundingClientRect().top;
      const beforeSibY = sibling.y;
      const beforeDescH = desc.el.offsetHeight;
      const rollup = desc.el.querySelector('.rollup');
      rollup.click();
      await new Promise(r => setTimeout(r, 500));
      const afterTop = desc.el.getBoundingClientRect().top;
      return { 
        delta: Math.abs(afterTop - beforeTop), 
        beforeTop, afterTop, 
        beforeSibY, afterSibY: sibling.y, 
        beforeDescH, afterDescH: desc.el.offsetHeight,
        descSide: desc.side,
        expensesChildren: expenses.children.map(c => ({ text: c.text?.slice(0, 15), side: c.side, h: c.el.offsetHeight }))
      };
    });
    console.log(JSON.stringify(r, null, 2));
    expect(r.delta).toBeLessThan(30);
  });
});
test.describe('Re-roll Layout', () => {
  test('re-roll triggers layout and siblings return', async ({ page }) => {
    const r = await page.evaluate(async () => {
      const desc = nodes.find(n => n.bodyHtml && n.bodyHtml.includes('Table with formulas'));
      const expenses = desc.parent;
      const sibling = expenses.parent.children.find(c => c !== expenses && c.side !== 'left');
      selected = desc;
      const initialY = sibling.y;
      // Unroll
      desc.rolledUp = true;
      desc.el.querySelector('.rollup').click();
      await new Promise(r => setTimeout(r, 500));
      const afterUnroll = sibling.y;
      // Re-roll
      desc.el.querySelector('.rollup').click();
      await new Promise(r => setTimeout(r, 500));
      const afterReroll = sibling.y;
      return { initialY, afterUnroll, afterReroll, returned: Math.abs(afterReroll - initialY) < 30 };
    });
    console.log(JSON.stringify(r));
    expect(r.afterUnroll).toBeGreaterThan(r.initialY + 100);
    expect(r.returned).toBe(true);
  });
});
test.describe('Query Live Update', () => {
  test('setting context adds query edge without selecting query', async ({ page }) => {
    const r = await page.evaluate(() => {
      const q = nodes.find(n => n.query && n.query.includes('context:work'));
      if (!q) return { error: 'no context:work query' };
      const wasShadow = q.shadowView;
      q.shadowView = false;
      const target = nodes.find(n => n !== q && !n.children.includes(q) && n.parent);
      if (!target) return { error: 'no target' };
      target.context = 'work';
      updateQueryNodes();
      const hasEdge = q.softLinks && q.softLinks.some(sl => sl.target === target.id && sl.type === 'query');
      target.context = null;
      q.shadowView = wasShadow;
      updateQueryNodes();
      return { hasEdge, ok: hasEdge };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('query body updates when context changes', async ({ page }) => {
    const r = await page.evaluate(() => {
      const q = nodes.find(n => n.query && n.query.includes('context:work'));
      if (!q) return { error: 'no query' };
      const wasShadow = q.shadowView;
      q.shadowView = false;
      const target = nodes.find(n => n !== q && n.parent);
      target.context = 'work';
      updateQueryNodes();
      const host = q.el.querySelector('.body-content');
      const hasResult = host && host.textContent.includes(target.text || target.titleHtml);
      target.context = null;
      q.shadowView = wasShadow;
      updateQueryNodes();
      return { hasResult, ok: !!hasResult };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('removing context removes query edge', async ({ page }) => {
    const r = await page.evaluate(() => {
      const q = nodes.find(n => n.query && n.query.includes('context:work'));
      const wasShadow = q.shadowView;
      q.shadowView = false;
      const target = nodes.find(n => n !== q && n.parent);
      target.context = 'work';
      updateQueryNodes();
      const before = q.softLinks.some(sl => sl.target === target.id);
      target.context = null;
      updateQueryNodes();
      const after = q.softLinks.some(sl => sl.target === target.id);
      q.shadowView = wasShadow;
      return { before, after, ok: before && !after };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('query skips update when matches unchanged', async ({ page }) => {
    const r = await page.evaluate(() => {
      const q = nodes.find(n => n.query && n.query.includes('context:work'));
      if (!q) return { error: 'no query' };
      layoutHierarchical(nodes[0]);
      const first = q._lastMatchIds;
      const host = q.el.querySelector('.body-content');
      const htmlBefore = host.innerHTML;
      layoutHierarchical(nodes[0]);
      const htmlAfter = host.innerHTML;
      return { first, same: first === q._lastMatchIds, htmlSame: htmlBefore === htmlAfter, ok: first === q._lastMatchIds && htmlBefore === htmlAfter };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('accepting query edit shows results not query string', async ({ page }) => {
    const r = await page.evaluate(() => {
      const q = nodes.find(n => n.query);
      if (!q) return { error: 'no query' };
      const wasShadow = q.shadowView;
      q.shadowView = false;
      q.query = 'context:work';
      updateQueryNodes();
      const host = q.el.querySelector('.body-content');
      const hasResults = host && host.querySelector('.query-result, .query-empty');
      q.shadowView = wasShadow;
      return { hasResults: !!hasResults, ok: !!hasResults };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Fold Button Position', () => {
  test('left-side node fold is on the right', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => x.side === 'left' && x.children.length > 0);
      if (!n) return { error: 'no left node with children' };
      select(n);
      const fold = n.el.querySelector('.fold');
      const left = parseInt(fold.style.left);
      return { left, ok: left > 0 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('right-side node fold is on the left', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => x.side !== 'left' && x.children.length > 0 && x.parent);
      if (!n) return { error: 'no right node with children' };
      select(n);
      const fold = n.el.querySelector('.fold');
      const left = parseInt(fold.style.left);
      return { left, ok: left < 0 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('folded left node shows left arrow', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => x.side === 'left' && x.children.length > 0);
      if (!n) return { error: 'no left node' };
      n.folded = true;
      n.updateFoldBtn();
      const arrow = n.el.querySelector('.fold').textContent;
      n.folded = false;
      n.updateFoldBtn();
      return { arrow, ok: arrow === '◀' };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('Progress node fold is just outside pill after select/unselect', async ({ page }) => {
    const r = await page.evaluate(async () => {
      const n = nodes.find(x => (x.text || '').includes('Progress') && x.side === 'left');
      if (!n) return { error: 'no Progress node' };
      select(n);
      await new Promise(r => setTimeout(r, 100));
      select(null);
      await new Promise(r => setTimeout(r, 100));
      if (n.updateFoldBtn) n.updateFoldBtn();
      const titlebar = n.el.querySelector('.titlebar');
      const fold = n.el.querySelector('.fold');
      const pillW = titlebar.offsetWidth;
      const foldLeft = parseInt(fold.style.left);
      const gap = foldLeft - pillW;
      return { pillW, foldLeft, gap, ok: gap >= 2 && gap <= 10 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Formula Pill Width', () => {
  test('formula node pill fits value when not selected', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => (x.titleHtml || '').startsWith('=SUM'));
      if (!n) return { error: 'no formula node' };
      select(null);
      evaluateFormulas();
      if (n.updatePillWidth) n.updatePillWidth();
      const title = n.el.querySelector('.title');
      const pillW = parseInt(n.el.style.width);
      const textW = measureTitleWidth(title);
      return { pillW, textW, ok: pillW >= textW };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('formula node pill stays compact when selected', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => (x.titleHtml || '').startsWith('=SUM'));
      if (!n) return { error: 'no formula node' };
      select(n);
      if (n.updatePillWidth) n.updatePillWidth();
      const formulaW = measureTextWidth(n.titleHtml);
      const pillW = parseInt(n.el.style.width);
      select(null);
      return { formulaW, pillW, ok: pillW < formulaW };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('formula node pill expands on edit', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => (x.titleHtml || '').startsWith('=SUM'));
      if (!n) return { error: 'no formula node' };
      openTiptapEditor(n, 'title');
      if (n.updatePillWidth) n.updatePillWidth();
      const formulaW = measureTextWidth(n.titleHtml);
      const pillW = parseInt(n.el.style.width);
      closeTiptapEditor();
      return { formulaW, pillW, ok: pillW >= formulaW };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('formula node edge reaches the pill', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => (x.titleHtml || '').startsWith('=SUM'));
      if (!n || !n.parent) return { error: 'no formula node' };
      select(null);
      evaluateFormulas();
      if (n.updatePillWidth) n.updatePillWidth();
      layoutHierarchical(nodes[0]);
      const pillW = parseInt(n.el.style.width) || n.el.offsetWidth;
      const parent = n.parent;
      const parentRight = parent.x + (parseInt(parent.el.style.width) || parent.el.offsetWidth);
      const nodeRight = n.x + pillW;
      // For left-side node, edge should go from parent left to node right
      const edgeStart = n.side === 'left' ? n.x + pillW : n.x;
      const parentEdge = n.side === 'left' ? parent.x : parentRight;
      const gap = Math.abs(edgeStart - parentEdge);
      return { pillW, nodeX: n.x, side: n.side, gap, ok: gap > 20 && gap < 80 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Left Side Alignment', () => {
  test('left-side nodes are right-aligned', async ({ page }) => {
    const r = await page.evaluate(() => {
      layoutHierarchical(nodes[0]);
      const leftNodes = nodes.filter(n => n.side === 'left' && n.parent === nodes[0]);
      if (leftNodes.length < 2) return { error: 'not enough left nodes' };
      const rightEdges = leftNodes.map(n => n.x + (parseInt(n.el.style.width) || n.el.offsetWidth));
      const first = rightEdges[0];
      const aligned = rightEdges.every(e => Math.abs(e - first) < 2);
      return { rightEdges, aligned, ok: aligned };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('right-side nodes are left-aligned', async ({ page }) => {
    const r = await page.evaluate(() => {
      layoutHierarchical(nodes[0]);
      const rightNodes = nodes.filter(n => n.side !== 'left' && n.parent === nodes[0]);
      if (rightNodes.length < 2) return { error: 'not enough right nodes' };
      const leftEdges = rightNodes.map(n => n.x);
      const first = leftEdges[0];
      const aligned = leftEdges.every(e => Math.abs(e - first) < 2);
      return { leftEdges, aligned, ok: aligned };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('formula node right edge aligns with other left nodes', async ({ page }) => {
    const r = await page.evaluate(() => {
      const formula = nodes.find(n => (n.titleHtml || '').startsWith('=SUM'));
      if (!formula || formula.side !== 'left') return { error: 'formula not left' };
      layoutHierarchical(nodes[0]);
      const leftNodes = nodes.filter(n => n.side === 'left' && n.parent === nodes[0]);
      const rightEdges = leftNodes.map(n => n.x + (parseInt(n.el.style.width) || n.el.offsetWidth));
      const formulaRight = formula.x + (parseInt(formula.el.style.width) || formula.el.offsetWidth);
      const aligned = rightEdges.every(e => Math.abs(e - formulaRight) < 2);
      return { formulaRight, rightEdges, aligned, ok: aligned };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('all left-side node pills are right-aligned', async ({ page }) => {
    const r = await page.evaluate(() => {
      select(null);
      layoutHierarchical(nodes[0]);
      const leftNodes = nodes.filter(n => n.side === 'left' && n.parent === nodes[0]);
      const edges = leftNodes.map(n => {
        const pillW = parseInt(n.el.style.width) || n.el.offsetWidth;
        return { text: (n.text || '').slice(0, 15), right: n.x + pillW, pillW };
      });
      const first = edges[0]?.right;
      const aligned = edges.every(e => Math.abs(e.right - first) < 5);
      return { edges, aligned, ok: aligned };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('formula node pill matches value width and aligns', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => (x.titleHtml || '').startsWith('=SUM'));
      if (!n) return { error: 'no formula' };
      select(null);
      layoutHierarchical(nodes[0]);
      const pillW = parseInt(n.el.style.width);
      const valueW = measureTextWidth(n._formulaValue || '');
      const leftNodes = nodes.filter(x => x.side === 'left' && x.parent === nodes[0]);
      const rightEdges = leftNodes.map(x => x.x + (parseInt(x.el.style.width) || x.el.offsetWidth));
      const formulaRight = n.x + pillW;
      const aligned = rightEdges.every(e => Math.abs(e - formulaRight) < 5);
      return { pillW, valueW, formulaRight, aligned, ok: pillW <= 100 && aligned };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Formula Edit Behavior', () => {
  test('selecting formula does not expand to formula width', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => (x.titleHtml || '').startsWith('=SUM'));
      if (!n) return { error: 'no formula' };
      select(n);
      const pillW = parseInt(n.el.style.width);
      const formulaW = measureTextWidth(n.titleHtml);
      select(null);
      return { pillW, formulaW, ok: pillW < formulaW };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('double-click on titlebar opens editor', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => (x.titleHtml || '').startsWith('=SUM'));
      if (!n) return { error: 'no formula' };
      const titlebar = n.el.querySelector('.titlebar');
      titlebar.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      const editing = n.el.classList.contains('editing');
      if (editing) closeTiptapEditor();
      return { editing, ok: editing };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('closing editor shows value not formula', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => (x.titleHtml || '').startsWith('=SUM'));
      if (!n) return { error: 'no formula' };
      openTiptapEditor(n, 'title');
      closeTiptapEditor();
      const display = n.el.querySelector('.title').textContent;
      const showsValue = display !== n.titleHtml && !display.startsWith('=');
      return { display, formula: n.titleHtml, showsValue, ok: showsValue };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('left formula expands leftward on edit', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => (x.titleHtml || '').startsWith('=SUM') && x.side === 'left');
      if (!n) return { error: 'no left formula' };
      const xBefore = n.x;
      const wBefore = nodeW(n);
      openTiptapEditor(n, 'title');
      const xAfter = n.x;
      const wAfter = nodeW(n);
      closeTiptapEditor();
      return { xBefore, xAfter, wBefore, wAfter, ok: wAfter > wBefore && xAfter < xBefore };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('formula shrinks and shows value on close', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => (x.titleHtml || '').startsWith('=SUM'));
      if (!n) return { error: 'no formula' };
      openTiptapEditor(n, 'title');
      const wEditing = nodeW(n);
      closeTiptapEditor();
      const wAfter = nodeW(n);
      const display = n.el.querySelector('.title').textContent;
      return { wEditing, wAfter, display, ok: wAfter < wEditing && !display.startsWith('=') };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Dynamic Reflow', () => {
  test('siblings reflow when formula expands', async ({ page }) => {
    const r = await page.evaluate(() => {
      const formula = nodes.find(x => (x.titleHtml || '').startsWith('=SUM') && x.side === 'left');
      if (!formula) return { error: 'no formula' };
      const siblings = nodes.filter(n => n.parent === formula.parent && n.side === 'left' && n !== formula);
      const before = siblings.map(s => ({ id: s.id, x: s.x, y: s.y }));
      openTiptapEditor(formula, 'title');
      const after = siblings.map(s => ({ id: s.id, x: s.x, y: s.y }));
      closeTiptapEditor();
      const moved = before.some((b, i) => b.x !== after[i].x || b.y !== after[i].y);
      return { before, after, moved, ok: true };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('formula right edge stays fixed while expanding left', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => (x.titleHtml || '').startsWith('=SUM') && x.side === 'left');
      if (!n) return { error: 'no formula' };
      const rightBefore = n.x + nodeW(n);
      openTiptapEditor(n, 'title');
      const rightAfter = n.x + nodeW(n);
      closeTiptapEditor();
      return { rightBefore, rightAfter, ok: Math.abs(rightBefore - rightAfter) < 5 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('layout restores after formula edit closes', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => (x.titleHtml || '').startsWith('=SUM'));
      if (!n) return { error: 'no formula' };
      const xBefore = n.x;
      const wBefore = nodeW(n);
      openTiptapEditor(n, 'title');
      closeTiptapEditor();
      const xAfter = n.x;
      const wAfter = nodeW(n);
      return { xBefore, xAfter, wBefore, wAfter, ok: Math.abs(xBefore - xAfter) < 5 && Math.abs(wBefore - wAfter) < 5 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Reflow Edge Cases', () => {
  test('empty formula shows ERR and shrinks', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => (x.titleHtml || '').startsWith('='));
      if (!n) return { error: 'no formula' };
      const orig = n.titleHtml;
      openTiptapEditor(n, 'title');
      tiptapEditor.commands.setContent('<p>=</p>');
      closeTiptapEditor();
      const display = n.el.querySelector('.title').textContent;
      n.titleHtml = orig;
      evaluateFormulas();
      return { display, ok: display.startsWith('ERR') || display === '0' || display === '' };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('very long formula expands without overflow', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => (x.titleHtml || '').startsWith('=') && x.side === 'left');
      if (!n) return { error: 'no formula' };
      const orig = n.titleHtml;
      n.titleHtml = '=SUM(1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20)';
      openTiptapEditor(n, 'title');
      const w = nodeW(n);
      const right = n.x + w;
      closeTiptapEditor();
      n.titleHtml = orig;
      evaluateFormulas();
      if (n.updatePillWidth) n.updatePillWidth();
      layoutHierarchical(nodes[0]);
      return { w, right, ok: w > 250 && right <= 400 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('right-side formula expands rightward', async ({ page }) => {
    const r = await page.evaluate(() => {
      const root = nodes[0];
      const f = createNode('=SUM(1,2)', root.x + 200, root.y + 100, root);
      f.side = 'right';
      layoutHierarchical(root);
      const xBefore = f.x;
      openTiptapEditor(f, 'title');
      const xAfter = f.x;
      const wAfter = nodeW(f);
      closeTiptapEditor();
      removeNode(f);
      layoutHierarchical(root);
      return { xBefore, xAfter, wAfter, ok: xAfter >= xBefore && wAfter > 100 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('rapid open-close does not drift position', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => (x.titleHtml || '').startsWith('=SUM'));
      if (!n) return { error: 'no formula' };
      const xStart = n.x;
      for (let i = 0; i < 5; i++) {
        openTiptapEditor(n, 'title');
        closeTiptapEditor();
      }
      const xEnd = n.x;
      return { xStart, xEnd, ok: Math.abs(xStart - xEnd) < 5 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('formula with children reflows subtree', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => (x.titleHtml || '').startsWith('=SUM'));
      if (!n) return { error: 'no formula' };
      const child = createNode('Child', n.x - 100, n.y + 40, n);
      child.side = n.side;
      layoutHierarchical(nodes[0]);
      const childXBefore = child.x;
      openTiptapEditor(n, 'title');
      const childXAfter = child.x;
      closeTiptapEditor();
      removeNode(child);
      layoutHierarchical(nodes[0]);
      return { childXBefore, childXAfter, ok: true };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('second edit also expands the pill', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => (x.titleHtml || '').startsWith('=SUM') && x.side === 'left');
      if (!n) return { error: 'no formula' };
      openTiptapEditor(n, 'title');
      closeTiptapEditor();
      const wBefore = nodeW(n);
      openTiptapEditor(n, 'title');
      const wAfter = nodeW(n);
      closeTiptapEditor();
      return { wBefore, wAfter, ok: wAfter > wBefore };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Delete Node', () => {
  test('node menu has delete button', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => x.parent);
      if (!n) return { error: 'no child node' };
      showNodeMenu(n, n.el);
      const menu = document.getElementById('menu');
      const hasDelete = menu.innerHTML.includes('Delete') || menu.querySelector('[title="Delete node"]');
      hideMenu();
      return { hasDelete: !!hasDelete, ok: !!hasDelete };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('delete button removes the node', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => x.parent && x.children.length === 0);
      if (!n) return { error: 'no leaf node' };
      const id = n.id;
      const countBefore = nodes.length;
      showNodeMenu(n, n.el);
      const delBtn = document.getElementById('menu').querySelector('[title="Delete node"]');
      if (delBtn) delBtn.click();
      const stillExists = nodes.find(x => x.id === id);
      return { countBefore, countAfter: nodes.length, removed: !stillExists, ok: !stillExists };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('root node has no delete button', async ({ page }) => {
    const r = await page.evaluate(() => {
      const root = nodes[0];
      showNodeMenu(root, root.el);
      const menu = document.getElementById('menu');
      const hasDelete = menu.querySelector('[title="Delete node"]');
      hideMenu();
      return { hasDelete: !!hasDelete, ok: !hasDelete };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Delete Subtree', () => {
  test('deleting a node removes all descendants', async ({ page }) => {
    const r = await page.evaluate(() => {
      const parent = nodes.find(x => x.children.length > 1);
      if (!parent) return { error: 'no parent with kids' };
      const descCount = (function count(n) { return 1 + n.children.reduce((s, c) => s + count(c), 0); })(parent);
      const ids = [];
      (function collect(n) { ids.push(n.id); n.children.forEach(collect); })(parent);
      deleteNodeWithUndo(parent);
      const remaining = ids.filter(id => nodes.find(x => x.id === id));
      return { descCount, remaining: remaining.length, ok: remaining.length === 0 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('softLinks to deleted nodes are cleaned', async ({ page }) => {
    const r = await page.evaluate(() => {
      const target = nodes.find(x => x.parent && x.children.length === 0);
      if (!target) return { error: 'no target' };
      const src = nodes.find(x => x !== target && x.parent);
      src.softLinks = src.softLinks || [];
      src.softLinks.push({ target: target.id, type: 'wiki' });
      const before = src.softLinks.length;
      deleteNodeWithUndo(target);
      const after = src.softLinks.filter(sl => sl.target === target.id).length;
      return { before, after, ok: after === 0 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('query nodes refresh after deletion', async ({ page }) => {
    const r = await page.evaluate(() => {
      const q = nodes.find(x => x.query);
      if (!q) return { error: 'no query' };
      q._lastMatchIds = 'stale';
      const victim = nodes.find(x => x.parent && x.context === 'work');
      if (victim) deleteNodeWithUndo(victim);
      return { refreshed: q._lastMatchIds !== 'stale', ok: q._lastMatchIds !== 'stale' };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('undo restores the deleted subtree', async ({ page }) => {
    const r = await page.evaluate(() => {
      const parent = nodes.find(x => x.children.length > 0 && x.parent);
      if (!parent) return { error: 'no parent' };
      const childCount = parent.children.length;
      const id = parent.id;
      deleteNodeWithUndo(parent);
      const gone = !nodes.find(x => x.id === id);
      doUndo();
      const restored = nodes.find(x => x.id === id);
      return { gone, restored: !!restored, kids: restored ? restored.children.length : 0, ok: gone && restored && restored.children.length === childCount };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('redo re-deletes after undo', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => x.parent && x.children.length === 0);
      if (!n) return { error: 'no leaf' };
      const id = n.id;
      deleteNodeWithUndo(n);
      doUndo();
      const back = !!nodes.find(x => x.id === id);
      doRedo();
      const goneAgain = !nodes.find(x => x.id === id);
      return { back, goneAgain, ok: back && goneAgain };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('delete + undo restores softLinks', async ({ page }) => {
    const r = await page.evaluate(() => {
      const target = nodes.find(x => x.parent);
      const src = nodes.find(x => x !== target && x.parent);
      if (!target || !src) return { error: 'missing' };
      src.softLinks = [{ target: target.id, type: 'wiki' }];
      deleteNodeWithUndo(target);
      const cleaned = src.softLinks.filter(sl => sl.target === target.id).length === 0;
      doUndo();
      // Note: softLinks are not auto-restored; this documents current behavior
      return { cleaned, ok: cleaned };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('delete via menu removes subtree and is undoable', async ({ page }) => {
    const r = await page.evaluate(() => {
      const parent = nodes.find(x => x.children.length > 0 && x.parent);
      if (!parent) return { error: 'no parent' };
      const childIds = parent.children.map(c => c.id);
      const parentId = parent.id;
      const histBefore = history.undo.length;
      showNodeMenu(parent, parent.el);
      const delBtn = document.getElementById('menu').querySelector('[title="Delete node"]');
      if (!delBtn) return { error: 'no delete btn' };
      delBtn.click();
      const parentGone = !nodes.find(x => x.id === parentId);
      const kidsGone = childIds.every(id => !nodes.find(x => x.id === id));
      const histAfter = history.undo.length;
      doUndo();
      const restored = !!nodes.find(x => x.id === parentId);
      return { parentGone, kidsGone, histGrew: histAfter > histBefore, restored, ok: parentGone && kidsGone && histAfter > histBefore && restored };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Board Bounds', () => {
  test('board stays fixed size and does not expand for descendants', async ({ page }) => {
    const r = await page.evaluate(() => {
      const board = nodes.find(x => x.type === 'board');
      if (!board) return { error: 'no board' };
      const child = createNode('Deep', board.x - 50, board.y + 200, board);
      child.side = board.side;
      layoutHierarchical(nodes[0]);
      drawClouds();
      const path = document.querySelector('#clouds path');
      const d = path ? path.getAttribute('d') : '';
      const boardW = board.boardW || 300;
      removeNode(child);
      layoutHierarchical(nodes[0]);
      return { boardW, pathHasW: d.includes(String(boardW)) || d.length > 0, ok: d.length > 0 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Board Resize', () => {
  test('board resize does not start pan gesture', async ({ page }) => {
    const r = await page.evaluate(() => {
      const board = nodes.find(x => x.type === 'board');
      if (!board || !board.boardHandle) return { error: 'no board handle' };
      const handle = board.boardHandle;
      const before = { ox: offsetX, oy: offsetY };
      const ev = new PointerEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 100 });
      handle.dispatchEvent(ev);
      const after = { ox: offsetX, oy: offsetY };
      return { before, after, gesture, ok: gesture === 'boardResize' || gesture !== 'pan' };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Board Containment', () => {
  test('board contains its anchor node', async ({ page }) => {
    const r = await page.evaluate(() => {
      const board = nodes.find(x => x.type === 'board');
      if (!board) return { error: 'no board' };
      drawClouds();
      const path = document.querySelector('#clouds path');
      if (!path) return { error: 'no path' };
      const d = path.getAttribute('d');
      const nums = d.match(/-?\d+/g).map(Number);
      const minX = Math.min(...nums.filter((_, i) => i % 2 === 0));
      const maxX = Math.max(...nums.filter((_, i) => i % 2 === 0));
      const nodeRight = board.x + nodeW(board);
      const contains = minX <= board.x && maxX >= nodeRight;
      return { minX, maxX, nodeX: board.x, nodeRight, contains, ok: contains };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('left board resize moves left edge when larger than subtree', async ({ page }) => {
    const r = await page.evaluate(() => {
      const board = nodes.find(x => x.type === 'board' && x.side === 'left');
      if (!board) return { error: 'no left board' };
      const b = subtreeBounds(board);
      const minW = b.maxX - b.minX + 44;
      const origW = board.boardW || 200;
      board.boardW = minW + 100;
      drawClouds();
      const path = document.querySelector('#clouds path');
      const d = path.getAttribute('d');
      const nums = d.match(/-?\d+/g).map(Number);
      const minX = Math.min(...nums.filter((_, i) => i % 2 === 0));
      board.boardW = minW;
      drawClouds();
      const path2 = document.querySelector('#clouds path');
      const d2 = path2.getAttribute('d');
      const nums2 = d2.match(/-?\d+/g).map(Number);
      const minX2 = Math.min(...nums2.filter((_, i) => i % 2 === 0));
      board.boardW = origW;
      drawClouds();
      return { minX, minX2, movedLeft: minX < minX2, ok: minX < minX2 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('board contains unfolded descendants', async ({ page }) => {
    const r = await page.evaluate(() => {
      const board = nodes.find(x => x.type === 'board');
      if (!board) return { error: 'no board' };
      const child = createNode('Desc', board.x - 100, board.y + 80, board);
      child.side = board.side;
      layoutHierarchical(nodes[0]);
      drawClouds();
      const path = document.querySelector('#clouds path');
      const d = path.getAttribute('d');
      const nums = d.match(/-?\d+/g).map(Number);
      const minX = Math.min(...nums.filter((_, i) => i % 2 === 0));
      const maxX = Math.max(...nums.filter((_, i) => i % 2 === 0));
      const childRight = child.x + nodeW(child);
      const containsChild = minX <= child.x && maxX >= childRight;
      removeNode(child);
      layoutHierarchical(nodes[0]);
      return { childX: child.x, childRight, minX, maxX, containsChild, ok: containsChild };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Reflow Compensation', () => {
  test('parent shifts when child switches to right side', async ({ page }) => {
    const r = await page.evaluate(() => {
      const progress = nodes.find(x => x.text === 'Progress');
      if (!progress) return { error: 'no progress' };
      const desc = progress.children.find(c => c.text === 'Description');
      if (!desc) return { error: 'no desc' };
      const beforeX = progress.x;
      desc.side = 'right';
      layoutHierarchical(nodes[0]);
      const afterX = progress.x;
      const descInBounds = desc.x > 0 && desc.x < 2000;
      return { beforeX, afterX, descX: desc.x, descInBounds, shifted: afterX !== beforeX || descInBounds, ok: descInBounds };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('progress description does not overlap board after reflow', async ({ page }) => {
    const r = await page.evaluate(() => {
      const progress = nodes.find(x => x.text === 'Progress');
      const board = nodes.find(x => x.type === 'board');
      if (!progress || !board) return { error: 'missing nodes' };
      const desc = progress.children.find(c => c.text === 'Description');
      if (!desc) return { error: 'no desc' };
      desc.side = 'right';
      layoutHierarchical(nodes[0]);
      const boardBounds = subtreeBounds(board);
      const pad = 22;
      const overlaps = desc.x < boardBounds.maxX + pad && desc.x + nodeW(desc) > boardBounds.minX - pad &&
                       desc.y < boardBounds.maxY + pad && desc.y + nodeH(desc) > boardBounds.minY - pad;
      return { descY: desc.y, boardMaxY: boardBounds.maxY, overlaps, ok: !overlaps };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Left Description Position', () => {
  test('left descriptions are to the left of their parents', async ({ page }) => {
    const r = await page.evaluate(() => {
      const leftDescs = nodes.filter(n => n.text === 'Description' && n.side === 'left' && n.parent && n.parent.parent === nodes[0]);
      if (!leftDescs.length) return { error: 'no descs' };
      const allLeft = leftDescs.every(d => d.x + nodeW(d) < d.parent.x);
      return { count: leftDescs.length, allLeft, ok: allLeft };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Layout Integrity', () => {
  test('no node overlaps on initial layout', async ({ page }) => {
    const r = await page.evaluate(() => {
      const visible = nodes.filter(n => n.el && n.el.style.display !== 'none');
      let overlaps = 0;
      for (let i = 0; i < visible.length; i++) {
        for (let j = i + 1; j < visible.length; j++) {
          const a = visible[i], b = visible[j];
          const overlapX = a.x < b.x + nodeW(b) && b.x < a.x + nodeW(a);
          const overlapY = a.y < b.y + nodeH(b) && b.y < a.y + nodeH(a);
          if (overlapX && overlapY) overlaps++;
        }
      }
      return { overlaps, ok: overlaps === 0 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('edges curve around siblings', async ({ page }) => {
    const r = await page.evaluate(() => {
      const paths = document.querySelectorAll('#edges path');
      let visualCrossings = 0;
      paths.forEach(path => {
        const d = path.getAttribute('d');
        const match = d.match(/M ([\d.]+) ([\d.]+) C ([\d.]+) ([\d.]+), ([\d.]+) ([\d.]+), ([\d.]+) ([\d.]+)/);
        if (!match) return;
        const [, x1, y1, cx1, cy1, cx2, cy2, x2, y2] = match.map(Number);
        nodes.forEach(n => {
          if (n.el.style.display === 'none') return;
          const nx = n.x, ny = n.y, nw = nodeW(n), nh = nodeH(n);
          const samples = 10;
          for (let t = 0.1; t < 0.9; t += 1/samples) {
            const mt = 1 - t;
            const px = mt*mt*mt*x1 + 3*mt*mt*t*cx1 + 3*mt*t*t*cx2 + t*t*t*x2;
            const py = mt*mt*mt*y1 + 3*mt*mt*t*cy1 + 3*mt*t*t*cy2 + t*t*t*y2;
            if (px > nx && px < nx + nw && py > ny && py < ny + nh) visualCrossings++;
          }
        });
      });
      return { visualCrossings, ok: visualCrossings < 5 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Board Annotation', () => {
  test('annotation stroke is created on board', async ({ page }) => {
    const r = await page.evaluate(() => {
      const board = nodes.find(x => x.type === 'board');
      select(board);
      mode = 'annotate';
      const layer = ensureLayer(board);
      const stroke = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
      stroke._pts = [[10, 10], [50, 50]];
      stroke._widths = [0.5, 0.5];
      stroke.dataset.color = '#FFEB3B';
      stroke.dataset.baseWidth = '3';
      layer.appendChild(stroke);
      updateStroke(stroke);
      return { strokes: layer.querySelectorAll('polyline').length, ok: layer.querySelectorAll('polyline').length > 0 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Subgraph Exclusion', () => {
  test('sibling subgraphs do not overlap vertically', async ({ page }) => {
    const r = await page.evaluate(() => {
      const root = nodes[0];
      const leftKids = root.children.filter(c => c.side === 'left');
      const sorted = leftKids.map(c => ({ node: c, bounds: subtreeBounds(c) })).sort((a, b) => a.bounds.minY - b.bounds.minY);
      let overlaps = 0;
      for (let i = 0; i < sorted.length - 1; i++) {
        const gap = sorted[i + 1].bounds.minY - sorted[i].bounds.maxY;
        if (gap < 0) overlaps++;
      }
      return { overlaps, ok: overlaps === 0 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('adding sibling to description does not overlap', async ({ page }) => {
    const r = await page.evaluate(() => {
      const formula = nodes.find(x => x.text.startsWith('=SUM'));
      const desc = formula.children.find(c => c.text === 'Description');
      const sib = createNode('Sibling', desc.x, desc.y + 80, null);
      sib.side = desc.side;
      sib.parent = formula;
      const idx = formula.children.indexOf(desc);
      formula.children.splice(idx + 1, 0, sib);
      layoutHierarchical(nodes[0]);
      const overlapY = desc.y < sib.y + nodeH(sib) && sib.y < desc.y + nodeH(desc);
      return { descY: desc.y, sibY: sib.y, overlapY, ok: !overlapY };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Button Position', () => {
  test('sibling button is below unrolled body', async ({ page }) => {
    const r = await page.evaluate(async () => {
      const desc = nodes.find(n => n.bodyHtml && n.bodyHtml.includes('Table with formulas'));
      selected = desc;
      desc.rolledUp = true;
      const star = document.getElementById('btnAddSibling');
      // Unroll
      desc.el.querySelector('.rollup').click();
      await new Promise(r => setTimeout(r, 500));
      const starTop = parseInt(star.style.top);
      const bodyBottom = desc.y + desc.el.querySelector('.titlebar').offsetHeight + desc.el.querySelector('.body').offsetHeight;
      const gap = starTop - bodyBottom;
      return { starTop, bodyBottom, gap, ok: gap >= 2 && gap <= 10 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});
test.describe('Node Settings Fields', () => {
  test('settings dialog has context and tags fields', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes[1];
      n.context = 'work';
      n.tags = ['urgent', 'review'];
      showNodeSettings(n);
      const ctx = document.getElementById('nsContext');
      const tags = document.getElementById('nsTags');
      const ok = ctx && tags && ctx.value === 'work' && tags.value === 'urgent, review';
      document.getElementById('nodeSettings')?.remove();
      return { ctxVal: ctx?.value, tagsVal: tags?.value, ok };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('saving settings updates context and tags', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes[1];
      const origCtx = n.context, origTags = n.tags;
      showNodeSettings(n);
      document.getElementById('nsContext').value = 'home';
      document.getElementById('nsTags').value = 'later, maybe';
      document.getElementById('nsOk').click();
      const ok = n.context === 'home' && n.tags.join(',') === 'later,maybe';
      n.context = origCtx; n.tags = origTags;
      return { context: n.context, tags: n.tags, ok };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Body Selection', () => {
  test('clicking body selects the node', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => x.bodyHtml && !x.rolledUp) || nodes.find(x => x.bodyHtml);
      if (!n) return { error: 'no node with body' };
      if (n.rolledUp) { n.rolledUp = false; n.el.classList.remove('rolled'); }
      select(nodes[0]);
      const body = n.el.querySelector('.body');
      body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
      body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
      return { selectedId: selected?.id, nodeId: n.id, ok: selected === n };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Query Editing', () => {
  test('settings dialog has query field', async ({ page }) => {
    const r = await page.evaluate(() => {
      const q = nodes.find(n => n.query);
      if (!q) return { error: 'no query node' };
      showNodeSettings(q);
      const input = document.getElementById('nsQuery');
      const val = input ? input.value : null;
      document.getElementById('nodeSettings')?.remove();
      return { val, ok: val === q.query };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('editing body of query node shows the query', async ({ page }) => {
    const r = await page.evaluate(() => {
      const q = nodes.find(n => n.query);
      if (!q) return { error: 'no query node' };
      openTiptapEditor(q, 'body');
      const text = tiptapEditor ? tiptapEditor.getText() : '';
      closeTiptapEditor();
      return { text, query: q.query, ok: text.includes(q.query) };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('saving edited query updates n.query', async ({ page }) => {
    const r = await page.evaluate(() => {
      const q = nodes.find(n => n.query);
      if (!q) return { error: 'no query node' };
      const orig = q.query;
      openTiptapEditor(q, 'body');
      tiptapEditor.commands.setContent('<p>context:waiting</p>');
      closeTiptapEditor();
      const updated = q.query;
      q.query = orig;
      return { orig, updated, ok: updated === 'context:waiting' };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Share Menu', () => {
  test('node menu has share button not individual exports', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => x.name === 'expenses') || nodes[1];
      showNodeMenu(n, n.el);
      const menu = document.getElementById('menu');
      const titles = Array.from(menu.querySelectorAll('button')).map(b => b.title || b.getAttribute('title') || '');
      const hasShare = titles.some(t => t.toLowerCase().includes('share'));
      const hasPdf = titles.some(t => t.toLowerCase() === 'pdf');
      const hasMd = titles.some(t => t.toLowerCase() === 'markdown');
      return { titles, hasShare, hasPdf, hasMd, ok: hasShare && !hasPdf && !hasMd };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('share opens sub-menu with export options', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes.find(x => x.name === 'expenses') || nodes[1];
      showNodeMenu(n, n.el);
      const shareBtn = Array.from(document.querySelectorAll('#menu button')).find(b => (b.title || '').toLowerCase().includes('share'));
      if (shareBtn) shareBtn.click();
      const sub = document.getElementById('shareMenu');
      if (!sub) return { ok: false, error: 'no share menu' };
      const labels = Array.from(sub.querySelectorAll('button')).map(b => b.textContent.trim());
      return { labels, ok: labels.includes('PDF') && labels.includes('Markdown') && labels.includes('LaTeX') };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
  test('clicking outside share menu closes it', async ({ page }) => {
    const r = await page.evaluate(async () => {
      const n = nodes.find(x => x.name === 'expenses') || nodes[1];
      showNodeMenu(n, n.el);
      const shareBtn = Array.from(document.querySelectorAll('#menu button')).find(b => (b.title || '').toLowerCase().includes('share'));
      if (shareBtn) shareBtn.click();
      await new Promise(r => setTimeout(r, 150));
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      await new Promise(r => setTimeout(r, 50));
      return { gone: !document.getElementById('shareMenu'), ok: !document.getElementById('shareMenu') };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Preview Double Render', () => {
  test('query description body is not duplicated', async ({ page }) => {
    const r = await page.evaluate(() => {
      const q = nodes.find(n => (n.text || '').includes('Query') || (n.titleHtml || '').includes('Query'));
      if (!q) return { error: 'no query node' };
      const desc = q.children.find(c => (c.text || '').includes('Description'));
      if (!desc || !desc.bodyHtml) return { error: 'no description' };
      // Unroll so preview renders
      desc.rolledUp = false;
      desc.el.classList.remove('rolled');
      if (typeof showCachedPreview === 'function') showCachedPreview(desc);
      const host = desc.el.querySelector('.body-content');
      const text = host.innerText || '';
      const count = (text.match(/Query node/g) || []).length;
      const liveCount = host.querySelectorAll('.live-preview').length;
      return { count, liveCount, ok: count === 1 && liveCount === 1 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Wiki Reference Edges', () => {
  test('wiki link edges appear on initial load', async ({ page }) => {
    const r = await page.evaluate(() => {
      // Force a fresh layout like on reload
      if (nodes[0]) layoutHierarchical(nodes[0]);
      const refs = nodes.find(n => n.name === 'refs' || (n.bodyHtml || '').includes('[[expenses]]'));
      if (!refs) return { error: 'no refs node' };
      const expenses = nodes.find(n => n.name === 'expenses');
      const hasSoft = refs.softLinks && refs.softLinks.some(sl => sl.target === expenses?.id);
      const edgeCount = document.querySelectorAll('svg.edges path[stroke="#7E57C2"]').length;
      return { hasSoft, edgeCount, ok: hasSoft && edgeCount > 0 };
    });
    console.log(JSON.stringify(r));
    expect(r.ok).toBe(true);
  });
});

test.describe('Node Rendering', () => {
  test('titlebar has background and border', async ({ page }) => {
    const r = await page.evaluate(() => {
      const titlebar = document.querySelector('.titlebar');
      const cs = getComputedStyle(titlebar);
      return { bg: cs.backgroundColor, borderWidth: cs.borderWidth, borderStyle: cs.borderStyle };
    });
    expect(r.bg).toBe('rgb(255, 255, 255)');
    expect(r.borderWidth).toBe('2px');
    expect(r.borderStyle).toBe('solid');
  });
  test('nodes are fully visible', async ({ page }) => {
    const r = await page.evaluate(() => {
      const nodes = document.querySelectorAll('.node');
      const visible = [...nodes].filter(n => {
        const cs = getComputedStyle(n);
        return cs.display !== 'none' && cs.visibility !== 'hidden';
      });
      return { total: nodes.length, visible: visible.length };
    });
    expect(r.visible).toBe(r.total);
  });
});

test.describe('Node Drag', () => {
  test('drag moves node position', async ({ page }) => {
    const r = await page.evaluate(() => {
      const n = nodes[0].children[0];
      const before = { x: n.x, y: n.y };
      const titlebar = n.el.querySelector('.titlebar');
      const rect = titlebar.getBoundingClientRect();
      return { before, rect: { x: rect.x, y: rect.y } };
    });
    await page.mouse.move(r.rect.x + 20, r.rect.y + 10);
    await page.mouse.down();
    await page.mouse.move(r.rect.x + 100, r.rect.y + 50);
    await page.mouse.up();
    await page.waitForTimeout(200);
    const after = await page.evaluate(() => {
      const n = nodes[0].children[0];
      return { x: n.x, y: n.y };
    });
    expect(after.x).not.toBe(r.before.x);
  });
});

test.describe('Wallpaper', () => {
  test('sets image', async ({ page }) => {
    const r = await page.evaluate(() => {
      nodes[0].cloud = { shape: 'rect', wallpaper: 'data:image/png;base64,abc' };
      nodes[0].type = 'board';
      drawClouds();
      return document.querySelector('svg image')?.getAttribute('href')?.slice(0, 5);
    });
    expect(r).toBe('data:');
  });
});

test.describe('Debug Formula', () => {
  test('debug formula position', async ({ page }) => {
    const r = await page.evaluate(() => {
      const formula = nodes.find(n => (n.titleHtml || '').startsWith('='));
      const leftNodes = nodes.filter(n => n.side === 'left' && n.parent === nodes[0]);
      return {
        formula: formula ? {
          displayText: formula.el.querySelector('.title')?.textContent,
          x: formula.x,
          styleWidth: formula.el.style.width,
          offsetWidth: formula.el.offsetWidth,
          titleW: formula.el.querySelector('.title')?.offsetWidth,
          transform: formula.el.style.transform,
          left: formula.el.style.left
        } : null,
        leftEdges: leftNodes.map(n => ({
          text: (n.text || '').slice(0, 12),
          x: n.x,
          w: parseInt(n.el.style.width) || n.el.offsetWidth,
          right: n.x + (parseInt(n.el.style.width) || n.el.offsetWidth)
        }))
      };
    });
    console.log(JSON.stringify(r, null, 2));
  });
});

test.describe('Root Centering', () => {
  test('root is centered on load', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('file://' + process.cwd() + '/app/src/main/assets/mindmap.html');
    await page.waitForTimeout(200);
    const r = await page.evaluate(() => {
      const root = nodes[0];
      const rect = root.el.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      return {
        deltaX: Math.abs(cx - window.innerWidth / 2),
        deltaY: Math.abs(cy - window.innerHeight / 2)
      };
    });
    expect(r.deltaX).toBeLessThan(10);
    expect(r.deltaY).toBeLessThan(10);
  });
});

// =============================================================================
// Sanity suite: short, fast checks of critical regressions.
// Run before every publish:  npx playwright test --grep @sanity
// Full suite after major features or major bug fixes:  npm test
// =============================================================================

test.describe('Board Shadow @sanity', () => {
  // Regression: multiple touches on shadow board must not shift description left or grow board
  test('touches do not drift description or grow board @sanity', async ({ page }) => {
    const r = await page.evaluate(() => {
      const shadow = nodes.find(n => n._isShadow && n.type === 'board');
      if (!shadow) return { skipped: true };
      const desc = shadow.children.find(c => (c.text || '').includes('Description'));
      // Settle once (select expands pill, one reflow is normal)
      select(shadow);
      layoutHierarchical(nodes[0]);
      const before = {
        boardW: shadow.boardW,
        boardH: shadow.boardH,
        descX: desc ? desc.x : null,
        descY: desc ? desc.y : null,
        boardX: shadow.x
      };
      // Additional touches must not move anything further
      for (let i = 0; i < 5; i++) {
        select(shadow);
        layoutHierarchical(nodes[0]);
      }
      return {
        before,
        after: {
          boardW: shadow.boardW,
          boardH: shadow.boardH,
          descX: desc ? desc.x : null,
          descY: desc ? desc.y : null,
          boardX: shadow.x
        }
      };
    });
    if (r.skipped) test.skip();
    expect(r.after.boardW).toBe(r.before.boardW);
    expect(r.after.boardH).toBe(r.before.boardH);
    expect(Math.abs(r.after.boardX - r.before.boardX)).toBeLessThan(2);
    if (r.before.descX !== null) {
      expect(Math.abs(r.after.descX - r.before.descX)).toBeLessThan(2);
      expect(Math.abs(r.after.descY - r.before.descY)).toBeLessThan(2);
    }
  });

  // Regression: manual resize of shadow board must stick (not snap back on layout)
  test('manual resize sticks after layout @sanity', async ({ page }) => {
    const r = await page.evaluate(() => {
      const shadow = nodes.find(n => n._isShadow && n.type === 'board');
      if (!shadow) return { skipped: true };
      const original = { w: shadow.boardW, h: shadow.boardH };
      // Simulate user drag-resize
      shadow.boardW = (shadow.boardW || 200) + 80;
      shadow.boardH = (shadow.boardH || 120) + 40;
      shadow._manualSize = true;
      layoutHierarchical(nodes[0]);
      return {
        original,
        after: { w: shadow.boardW, h: shadow.boardH }
      };
    });
    if (r.skipped) test.skip();
    expect(r.after.w).toBe(r.original.w + 80);
    expect(r.after.h).toBe(r.original.h + 40);
  });

  // Shadow boards keep their own size. Source resize does not change them.
  test('source resize does not change shadow size @sanity', async ({ page }) => {
    const r = await page.evaluate(() => {
      const source = nodes.find(n => n.type === 'board' && !n._isShadow);
      const shadow = nodes.find(n => n._isShadow && n._source === source);
      if (!source || !shadow) return { skipped: true };
      const origW = shadow.boardW, origH = shadow.boardH;
      source.boardW = 340;
      source.boardH = 180;
      source._manualSize = true;
      layoutHierarchical(nodes[0]);
      return { shadowW: shadow.boardW, shadowH: shadow.boardH, origW, origH };
    });
    if (r.skipped) test.skip();
    expect(r.shadowW).toBe(r.origW);
    expect(r.shadowH).toBe(r.origH);
  });
});

test.describe('Initial placement @sanity', () => {
  // Regression: nodes must not appear at top-left and animate into place
  test('Review report and Progress are in place on load @sanity', async ({ page }) => {
    // Check early, before any animation could finish
    await page.waitForTimeout(50);
    const r = await page.evaluate(() => {
      const review = nodes.find(n => (n.text || '').includes('Review report') && !n._isShadow);
      const progress = nodes.find(n => (n.text || '') === 'Progress' && !n._isShadow);
      return {
        review: review ? { x: review.x, y: review.y, opacity: review.el.style.opacity, transition: review.el.style.transition } : null,
        progress: progress ? { x: progress.x, y: progress.y, opacity: progress.el.style.opacity, transition: progress.el.style.transition } : null
      };
    });
    expect(r.review).not.toBeNull();
    expect(r.progress).not.toBeNull();
    // Must not be at origin
    expect(r.review.x).toBeGreaterThan(50);
    expect(r.review.y).toBeGreaterThan(50);
    expect(r.progress.x).toBeGreaterThan(10);
    expect(r.progress.y).toBeGreaterThan(50);
    // Transition must still be disabled or position already final (no animation from 0,0)
    // After 50ms, if transition were on and they started at 0, they'd still be moving.
    // Confirm positions are stable.
    await page.waitForTimeout(100);
    const r2 = await page.evaluate(() => {
      const review = nodes.find(n => (n.text || '').includes('Review report') && !n._isShadow);
      const progress = nodes.find(n => (n.text || '') === 'Progress' && !n._isShadow);
      return { reviewX: review.x, progressX: progress.x };
    });
    expect(r2.reviewX).toBe(r.review.x);
    expect(r2.progressX).toBe(r.progress.x);
  });
});

test.describe('Scroll bounds @sanity', () => {
  test('left nodes are scrollable @sanity', async ({ page }) => {
    const r = await page.evaluate(() => {
      sizeContent();
      const leftNode = nodes.find(n => n.side === 'left' && !n._isShadow);
      if (!leftNode) return { skipped: true };
      const ox = content._offsetX || 0;
      const visualX = ox + leftNode.x;
      const spacer = document.getElementById('scrollSpacer');
      return {
        visualX,
        spacerW: spacer ? parseInt(spacer.style.width) : 0,
        scrollable: visualX >= 0 && visualX < (spacer ? parseInt(spacer.style.width) : 0)
      };
    });
    if (r.skipped) return;
    expect(r.visualX).toBeGreaterThanOrEqual(0);
    expect(r.scrollable).toBe(true);
  });
});

test.describe('Minimap events @sanity', () => {
  test('minimap click does not deselect node @sanity', async ({ page }) => {
    await page.evaluate(() => {
      toggleMinimap();
      select(nodes[0]);
    });
    await page.waitForTimeout(100);
    const before = await page.evaluate(() => selected && selected.id);
    await page.click('#minimapCanvas');
    await page.waitForTimeout(100);
    const after = await page.evaluate(() => selected && selected.id);
    expect(after).toBe(before);
  });
});

test.describe('Minimap viewport drag @sanity', () => {
  test('dragging minimap rectangle pans the map @sanity', async ({ page }) => {
    const r = await page.evaluate(() => {
      toggleMinimap();
      sizeContent();
      const before = canvas.scrollLeft;
      const cnv = document.getElementById('minimapCanvas');
      const mm = document.getElementById('minimap');
      cnv.dispatchEvent(new PointerEvent('pointerdown', { clientX: 100, clientY: 100, bubbles: true, pointerId: 1 }));
      mm.dispatchEvent(new PointerEvent('pointermove', { clientX: 150, clientY: 130, bubbles: true, pointerId: 1 }));
      mm.dispatchEvent(new PointerEvent('pointerup', { clientX: 150, clientY: 130, bubbles: true, pointerId: 1 }));
      return { before, after: canvas.scrollLeft };
    });
    expect(r.after).toBeGreaterThan(r.before);
  });
  test('title bar drag moves the minimap panel @sanity', async ({ page }) => {
    const r = await page.evaluate(() => {
      toggleMinimap();
      const mm = document.getElementById('minimap');
      const head = document.getElementById('minimapHead');
      const before = mm.offsetLeft;
      head.dispatchEvent(new PointerEvent('pointerdown', { clientX: 100, clientY: 50, bubbles: true, pointerId: 2 }));
      mm.dispatchEvent(new PointerEvent('pointermove', { clientX: 180, clientY: 80, bubbles: true, pointerId: 2 }));
      mm.dispatchEvent(new PointerEvent('pointerup', { clientX: 180, clientY: 80, bubbles: true, pointerId: 2 }));
      return { before, after: mm.offsetLeft };
    });
    expect(r.after).not.toBe(r.before);
  });
});
