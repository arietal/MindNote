const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('path');
const { fileURLToPath, pathToFileURL } = require('url');

const MAP_URL = pathToFileURL(path.join(__dirname, 'app/src/main/assets/mindmap.html')).href;

async function openAttachmentTools(page) {
  const body = page.locator('.node.selected > .body > .body-content:is(.pdf-scroll, .image-scroll)');
  await body.dblclick({ position: { x: 12, y: 62 } });
  await page.locator('#annBar').waitFor();
}

async function beginAttachmentPen(page) {
  await openAttachmentTools(page);
  const pen = page.locator('#tbPen');
  const overlay = page.locator('#inkOverlay');
  if (!await overlay.isVisible() || await pen.getAttribute('aria-pressed') !== 'true') await pen.click();
  await overlay.waitFor();
}

async function downloadMapArchive(page) {
  await page.evaluate(() => MindMap.showJmmExport(nodes[0]));
  const save = page.getByRole('dialog', { name: 'Export JMM archive' }).getByRole('button', { name: 'Save JMM', exact: true });
  const [download] = await Promise.all([page.waitForEvent('download'), save.click()]);
  return download;
}

function pdfFixture(pageSizes, sourceText = '', artwork = '0 0 0 rg 60 520 240 130 re f\n') {
  const inkCommands = artwork +
    (sourceText ? `BT /F1 16 Tf 45 160 Td (${sourceText}) Tj ET\n` : '');
  const kids = pageSizes.map((_, index) => `${index + 3} 0 R`).join(' ');
  const streamId = pageSizes.length + 3;
  const font = sourceText ? ` /Resources << /Font << /F1 ${streamId + 1} 0 R >> >>` : '';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids}] /Count ${pageSizes.length} >>`,
    ...pageSizes.map(([width, height, rotation, crop]) => {
      const props = (rotation ? ` /Rotate ${rotation}` : '') + (crop ? ` /CropBox [${crop.join(' ')}]` : '');
      return `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}]${props}${font} /Contents ${streamId} 0 R >>`;
    }),
    `<< /Length ${inkCommands.length} >>\nstream\n${inkCommands}endstream`
  ];
  if (sourceText) objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let text = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f \n'];
  objects.forEach((object, index) => {
    offsets.push(String(text.length).padStart(10, '0') + ' 00000 n \n');
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = text.length;
  text += `xref\n0 ${offsets.length}\n${offsets.join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text);
}

async function run() {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(MAP_URL);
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

  test('layout only animates notes whose positions change', async () => {
    const layoutPage = await browser.newPage({ viewport: { width: 393, height: 873 }, isMobile: true, hasTouch: true });
    try {
      await layoutPage.goto(MAP_URL);
      await layoutPage.evaluate(() => {
        loadJsonData({
          schemaVersion: 2,
          name: 'Open note layout',
          nodes: [
            { id: 4000, titleHtml: 'Layout test', x: 200, y: 250 },
            ...[1, 2, 3].map(i => ({
              id: 4000 + i, parentId: 4000, titleHtml: 'Open note ' + i,
              bodyHtml: '<p>A note with an open body.</p>', rolledUp: false,
              x: 400, y: 250 + 150 * i, bodyW: 180, bodyH: 96, side: 'right'
            }))
          ]
        });
      });
      await layoutPage.waitForTimeout(550);
      await layoutPage.evaluate(() => layoutHierarchical(nodes[0]));
      await layoutPage.waitForTimeout(350);
      const positions = () => layoutPage.evaluate(() => nodes.map(n => {
        const rect = n.el.getBoundingClientRect();
        return [n.id, n.x, n.y, rect.left, rect.top];
      }));
      const before = await positions();
      await layoutPage.evaluate(() => {
        window.movingNotes = new Set();
        content.addEventListener('transitionrun', event => {
          if (!['transform', 'left', 'top'].includes(event.propertyName)) return;
          const node = nodes.find(n => n.el === event.target);
          if (node) window.movingNotes.add(node.id);
        });
        layoutHierarchical(nodes[0]);
      });
      assert.deepEqual(await positions(), before);
      await layoutPage.waitForTimeout(350);
      assert.deepEqual(await layoutPage.evaluate(() => [...window.movingNotes]), []);

      await layoutPage.evaluate(() => {
        const root = nodes[0];
        const [, second, third] = root.children;
        root.children.splice(1, 2, third, second);
        layoutHierarchical(root);
      });
      await layoutPage.waitForTimeout(350);
      const after = await positions();
      assert.deepEqual(after.slice(0, 2), before.slice(0, 2));
      assert.equal(after[2][2], before[3][2]);
      assert.equal(after[3][2], before[2][2]);
      assert.deepEqual(await layoutPage.evaluate(() => [...window.movingNotes].sort()), [4002, 4003]);
    } finally {
      await layoutPage.close();
    }
  });

  // === Selection & Buttons ===
  test('selection and title editing preserve resized note bodies', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    mapPage.setDefaultTimeout(6000);
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => worldStack.length === 1);
      await mapPage.evaluate(() => {
        loadJsonData({
          schemaVersion: 2,
          name: 'Note sizes',
          nodes: [
            { id: 4010, titleHtml: 'Unrolled note', bodyHtml: '<p>A note with a default body size.</p>', rolledUp: false },
            { id: 4011, parentId: 4010, titleHtml: 'Other note', side: 'right' }
          ]
        });
        panToNodeInstant(nodes[0]);
        canvas.scrollBy(80, 60);
      });
      const note = mapPage.locator('.node').filter({ hasText: 'Unrolled note' });
      const title = note.locator('.title');
      const otherTitle = mapPage.locator('.title').getByText('Other note', { exact: true });
      const measureBody = () => note.locator('.body.open').evaluate(el => [el.offsetWidth, el.offsetHeight]);
      const canvasView = () => mapPage.evaluate(() => [canvas.scrollLeft, canvas.scrollTop, pinchScale]);
      const defaultSize = await measureBody();
      const initialView = await canvasView();
      await title.click();
      await mapPage.waitForTimeout(400);
      assert.deepEqual(await measureBody(), defaultSize);
      assert.deepEqual(await canvasView(), initialView);

      const handle = await note.locator('.resize').boundingBox();
      const x = handle.x + handle.width / 2;
      const y = handle.y + handle.height / 2;
      await mapPage.mouse.move(x, y);
      await mapPage.mouse.down();
      await mapPage.mouse.move(x + 40, y + 35);
      await mapPage.mouse.up();
      const manualSize = [defaultSize[0] + 40, defaultSize[1] + 35];
      assert.deepEqual(await measureBody(), manualSize);

      await otherTitle.click();
      await mapPage.waitForTimeout(400);
      assert.deepEqual(await measureBody(), manualSize);
      await title.click();
      await mapPage.waitForTimeout(400);
      assert.deepEqual(await measureBody(), manualSize);

      await title.dblclick();
      const titleEditor = title.locator('.ProseMirror[contenteditable="true"]');
      await titleEditor.press('End');
      await mapPage.keyboard.insertText(' with a title that wraps onto several lines');
      assert.deepEqual(await measureBody(), manualSize);
      await mapPage.getByRole('button', { name: 'Done', exact: true }).click();
      await title.getByText('Unrolled note with a title that wraps onto several lines', { exact: true }).waitFor();
      assert.deepEqual(await measureBody(), manualSize);

      const rollup = note.locator('.rollup');
      await rollup.click();
      await note.locator('.body.open').waitFor({ state: 'hidden' });
      await rollup.click();
      await mapPage.waitForFunction(() => {
        const node = nodes.find(n => n.id === 4010);
        const body = node.el.querySelector('.body.open');
        return body && parseFloat(getComputedStyle(body).height) === node.bodyH;
      });
      assert.deepEqual(await measureBody(), manualSize);

      await mapPage.evaluate(() => {
        const { content } = MindMap.prepareJmmSave();
        loadJsonData(JSON.parse(content));
      });
      assert.deepEqual(await measureBody(), manualSize);
    } finally {
      await mapPage.close();
    }
  });

  test('accepting a wrapped formula title fits the result and reflows its branch', async () => {
    const preview = await browser.newPage({ viewport: { width: 920, height: 720 } });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8511, titleHtml: 'Short' },
          { id: 8512, parentId: 8511, side: 'left', titleHtml: 'Left child' },
          { id: 8513, parentId: 8511, side: 'right', titleHtml: 'Right child' }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
      });
      const dimensions = () => preview.evaluate(() => {
        const node = nodes[0];
        const bar = node.el.querySelector(':scope > .titlebar');
        return {
          width: bar.offsetWidth,
          height: bar.offsetHeight,
          minimumHeight: bar.style.minHeight,
          foldOffset: node.el.querySelector(':scope > .fold').offsetTop,
          childOffsets: node.children.map(child => [child.x - node.x, child.y - node.y])
        };
      });
      const initial = await dimensions();
      const title = preview.locator('.node.selected > .titlebar > .title');
      await title.dblclick();
      await title.locator('.ProseMirror[contenteditable="true"]')
        .fill('=SUM(1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25)');
      const editing = await dimensions();
      assert.ok(editing.width > initial.width);
      assert.ok(editing.height > initial.height);
      await preview.getByRole('button', { name: 'Done', exact: true }).click();
      assert.equal(await title.textContent(), '325');
      assert.deepEqual(await dimensions(), initial);
    } finally {
      await preview.close();
    }
  });

  test('editing a title pans the canvas to keep the pill above the keyboard', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 740 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8515, titleHtml: 'Root', x: 200, y: 100 },
          { id: 8516, parentId: 8515, titleHtml: 'Bottom title', x: 220, y: 810 }
        ] });
        const pill = nodes[1].el.getBoundingClientRect();
        canvas.scrollTop += pill.top - 650;
      });
      const title = preview.locator('.title').getByText('Bottom title', { exact: true });
      await title.dblclick();
      const editor = preview.locator('.title .ProseMirror[contenteditable="true"]');
      await editor.waitFor();
      const bottomBefore = await editor.evaluate(el => el.closest('.titlebar').getBoundingClientRect().bottom);
      assert.ok(bottomBefore > 550);
      await preview.evaluate(() => {
        Object.defineProperty(visualViewport, 'height', { configurable: true, value: 380 });
        visualViewport.dispatchEvent(new Event('resize'));
      });
      await preview.waitForFunction(() =>
        editingNode.el.querySelector('.titlebar').getBoundingClientRect().bottom <= visualViewport.height - 8);
      assert.equal(await editor.evaluate(el => el === document.activeElement), true);
      await preview.keyboard.press('End');
      await preview.keyboard.insertText(' edited');
      await preview.getByRole('button', { name: 'Done', exact: true }).tap();
      assert.equal(await preview.locator('.title').getByText('Bottom title edited', { exact: true }).count(), 1);
      assert.equal(await preview.locator('#scrollSpacer').evaluate(el => el.style.minHeight), '');
    } finally {
      await preview.close();
    }
  });

  test('a tall body stays scrollable above the keyboard and restores its saved height', async () => {
    for (const mode of ['visual viewport', 'layout viewport']) {
      const viewport = { width: 393, height: 740 };
      const preview = await browser.newPage({ viewport, isMobile: true, hasTouch: true });
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => initComplete);
        await preview.evaluate(() => {
          loadJsonData({ schemaVersion: 2, nodes: [
            { id: 8520, titleHtml: 'Tall note', bodyW: 275, bodyH: 510, rolledUp: false, bodyType: 'document',
              bodyHtml: '<p>More body text</p>'.repeat(44) + '<p>Last line of the note</p>' }
          ] });
          select(nodes[0]);
          restoreJmmViewport({ zoom: 1.15, originX: 0, originY: 0,
            centerX: nodes[0].x + 130, centerY: nodes[0].y + 290 });
          openTiptapEditor(nodes[0], 'body');
        });
        const editor = preview.locator('.node.editing > .body > .body-content > .ProseMirror');
        await editor.waitFor();
        const body = preview.locator('#content > .node > .body.open');
        const original = await body.evaluate(el => [el.offsetHeight, el.style.height, nodes[0].bodyH]);
        const keyboard = async open => {
          const height = open ? 375 : viewport.height;
          if (mode === 'layout viewport') await preview.setViewportSize({ ...viewport, height });
          else await preview.evaluate(height => {
            Object.defineProperty(visualViewport, 'height', { configurable: true, value: height });
            visualViewport.dispatchEvent(new Event('resize'));
          }, height);
        };
        await keyboard(true);
        await preview.waitForFunction(() =>
          editingNode.el.getBoundingClientRect().bottom <= visualViewport.offsetTop + visualViewport.height,
        null, { timeout: 5000 });
        assert.ok(await body.evaluate(el => el.offsetHeight) < original[0], mode);
        assert.deepEqual(await body.evaluate(el => [el.style.height, nodes[0].bodyH]), original.slice(1));

        const lastLine = editor.getByText('Last line of the note', { exact: true });
        await lastLine.evaluate(line => {
          const host = line.closest('.body-content');
          host.scrollTop = host.scrollHeight;
        });
        const end = await lastLine.evaluate(line => ({
          scrollTop: line.closest('.body-content').scrollTop,
          bottom: line.getBoundingClientRect().bottom,
          keyboardTop: visualViewport.offsetTop + visualViewport.height
        }));
        assert.ok(end.scrollTop > 0 && end.bottom <= end.keyboardTop, JSON.stringify(end));
        await lastLine.evaluate(line => {
          const caret = document.createRange();
          caret.selectNodeContents(line);
          caret.collapse(false);
          tiptapEditor.focusSelection(caret);
        });
        await preview.keyboard.insertText(' edited');

        await keyboard(false);
        await preview.waitForFunction(height => editingNode.el.querySelector(':scope > .body').offsetHeight === height, original[0]);
        await keyboard(true);
        await preview.waitForFunction(height => editingNode.el.querySelector(':scope > .body').offsetHeight < height, original[0]);
        await preview.getByRole('button', { name: 'Done', exact: true }).tap();
        await preview.waitForFunction(height => !editingNode && nodes[0].el.querySelector(':scope > .body').offsetHeight === height, original[0]);
        assert.equal(await body.getByText('Last line of the note edited', { exact: true }).count(), 1);
        assert.deepEqual(await body.evaluate(el => [el.offsetHeight, el.style.height, nodes[0].bodyH]), original);
      } finally {
        await preview.close();
      }
    }
  });

  test('keyboard navigation and node creation pan clipped selections into view', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 360, height: 320 } });
    mapPage.setDefaultTimeout(5000);
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => worldStack.length === 1);
      await mapPage.evaluate(() => {
        loadJsonData({
          schemaVersion: 2,
          name: 'Pan to selection',
          nodes: [
            { id: 4020, titleHtml: 'Root', x: 200, y: 200 },
            { id: 4021, parentId: 4020, titleHtml: 'Right', side: 'right', x: 800, y: 200 },
            { id: 4022, parentId: 4020, titleHtml: 'Nearby', side: 'right', x: 770, y: 260 },
            { id: 4023, parentId: 4020, titleHtml: 'Below', side: 'right', x: 800, y: 900 }
          ]
        });
        restoreJmmViewport({ zoom: 1.25, originX: 250, originY: 240, centerX: 250, centerY: 240 });
      });
      const view = () => mapPage.evaluate(() => [canvas.scrollLeft, canvas.scrollTop, pinchScale]);
      const waitForVisibleSelection = id => mapPage.waitForFunction(id => {
        if (!selected || selected.id !== id) return false;
        const elements = [selected.el.querySelector('.titlebar'), document.getElementById('btnAddChild'),
          document.getElementById('btnAddSibling')];
        const viewport = canvas.getBoundingClientRect();
        return elements.map(el => el.getBoundingClientRect()).filter(rect => rect.width && rect.height)
          .every(rect => rect.left >= viewport.left && rect.right <= viewport.left + canvas.clientWidth
            && rect.top >= viewport.top && rect.bottom <= viewport.top + canvas.clientHeight);
      }, id);
      await mapPage.keyboard.press('ArrowRight');
      await waitForVisibleSelection(4020);
      const before = await view();
      await mapPage.keyboard.press('ArrowRight');
      await waitForVisibleSelection(4021);
      const right = await view();
      assert.ok(right[0] > before[0]);
      await mapPage.keyboard.press('ArrowDown');
      await waitForVisibleSelection(4022);
      assert.deepEqual(await view(), right);
      await mapPage.keyboard.press('ArrowDown');
      await waitForVisibleSelection(4023);
      const below = await view();
      assert.ok(below[1] > right[1]);
      await mapPage.keyboard.press('ArrowLeft');
      await waitForVisibleSelection(4020);
      assert.equal((await view())[2], before[2]);

      await mapPage.evaluate(() => {
        loadJsonData({
          schemaVersion: 2,
          name: 'Node creation',
          nodes: [{ id: 4030, titleHtml: 'A long root title for a narrow canvas' }]
        });
      });
      await mapPage.keyboard.press('ArrowRight');
      await waitForVisibleSelection(4030);
      const beforeChild = await view();
      await mapPage.keyboard.press('Tab');
      const child = await mapPage.evaluate(() => selected.id);
      assert.notEqual(child, 4030);
      await waitForVisibleSelection(child);
      const afterChild = await view();
      assert.ok(afterChild[0] > beforeChild[0]);
      for (let i = 0; i < 8; i++) await mapPage.keyboard.press('Enter');
      const sibling = await mapPage.evaluate(() => selected.id);
      assert.notEqual(sibling, child);
      await waitForVisibleSelection(sibling);
      const afterSibling = await view();
      assert.ok(afterSibling[1] > afterChild[1]);
      assert.equal(afterSibling[2], beforeChild[2]);
    } finally {
      await mapPage.close();
    }
  });

  test('node submenus stack above their parent and close with it', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 470, height: 460 } });
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => initComplete);
      await mapPage.evaluate(() => { select(nodes[0]); panToNodeInstant(nodes[0]); });
      await mapPage.waitForFunction(() => selected && !selected._justSelected);
      await mapPage.locator('.node.selected .dots').click();
      await mapPage.locator('#menu button[title="Share"]').click();
      const aligned = await mapPage.locator('#shareMenu').evaluate(menu => {
        const rows = [...menu.querySelectorAll('button.menu-action')];
        const positions = rows.map(button => button.querySelector('span').getBoundingClientRect().left);
        return rows.every(button => button.querySelector('svg[aria-hidden]')) && new Set(positions).size === 1;
      });
      assert.ok(aligned, 'Menu icons and labels should align');
      const state = await mapPage.locator('#shareMenu').evaluate(menu => {
        const rect = menu.getBoundingClientRect();
        return {
          count: document.querySelectorAll('[data-node-submenu]').length,
          inFront: Number(getComputedStyle(menu).zIndex) > Number(getComputedStyle(document.getElementById('menu')).zIndex),
          fits: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight
        };
      });
      assert.deepEqual(state, { count: 1, inFront: true, fits: true });
      await mapPage.mouse.click(5, 410);
      assert.equal(await mapPage.locator('#menu').isVisible(), false);
      assert.equal(await mapPage.locator('[data-node-submenu]').count(), 0);
    } finally {
      await mapPage.close();
    }
  });

  test('outside clicks and taps dismiss popups over the canvas and toolbar', async () => {
    for (const touch of [false, true]) {
      const preview = await browser.newPage({ viewport: { width: 440, height: 780 }, isMobile: touch, hasTouch: touch });
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => initComplete);
        preview.setDefaultTimeout(6000);
        const press = locator => touch ? locator.tap() : locator.click();
        const outside = () => touch ? preview.touchscreen.tap(8, 760) : preview.mouse.click(8, 760);
        const trigger = preview.locator('#tbCanvasBg');
        const bgMenu = preview.locator('#canvasBgMenu');
        const palette = preview.getByRole('dialog', { name: 'Choose color' });
        const minimap = preview.locator('#tbMinimap');
        const background = await preview.evaluate(() => JSON.stringify(canvasBackground));

        await press(trigger);
        await bgMenu.waitFor();
        await press(minimap);
        await bgMenu.waitFor({ state: 'detached' });
        assert.ok(await preview.evaluate(() => minimapVisible));
        await press(minimap);

        await press(trigger);
        await press(bgMenu.getByRole('button', { name: 'Color', exact: true }));
        await palette.waitFor();
        await outside();
        await palette.waitFor({ state: 'detached' });
        assert.ok(await bgMenu.isVisible());
        assert.equal(await preview.evaluate(() => JSON.stringify(canvasBackground)), background);
        await outside();
        await bgMenu.waitFor({ state: 'detached' });

        await press(trigger);
        await press(trigger);
        await bgMenu.waitFor({ state: 'detached' });
      } finally {
        await preview.close();
      }
    }
  });

  test('ink stays visible over a styled note while editing at map zoom and after JMM reopen', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 880, height: 640 } });
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => initComplete);
      await mapPage.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Ink', nodes: [
          { id: 4150, titleHtml: 'Ink note', bodyHtml: '<p>Note text</p>', rolledUp: false, bodyW: 340, bodyH: 210, x: 400, y: 400 }
        ] });
        const note = nodes[0];
        setBoardBackground(note, 'color', '#e3f2fd');
        restoreJmmViewport({ zoom: 1.4, originX: 400, originY: 400, centerX: 570, centerY: 495 });
        select(note);
        openTiptapEditor(note, 'body');
      });
      await mapPage.locator('#editAnnotate').click();
      await mapPage.waitForFunction(() => editorAnnotating && !editorMaximized && pinchScale === 1.4);
      const layer = mapPage.locator('#inkOverlay');
      const box = await layer.boundingBox();
      const x = box.x + 50;
      const y = box.y + 80;
      assert.equal(await mapPage.evaluate(({ x, y }) => document.elementFromPoint(x, y).id, { x, y }), 'inkOverlay');
      await mapPage.mouse.move(x, y);
      await mapPage.mouse.down();
      await mapPage.mouse.move(x + 95, y + 14, { steps: 10 });
      await mapPage.mouse.up();
      const painted = await mapPage.evaluate(() => {
        const { x, y } = inkOverlay.pen.getBoundingClientRect();
        const host = inkHost().getBoundingClientRect();
        const stroke = inkOverlay.strokes[0];
        return { painted: inkOverlay.penCtx.getImageData(0, 0, 180, 120).data.some((value, i) => i % 4 === 3 && value > 0),
          x: stroke.pts[0][0], aligned: Math.abs(x - host.x) < 1 && Math.abs(y - host.y) < 1 };
      });
      assert.equal(painted.painted && painted.aligned, true);
      assert.ok(Math.abs(painted.x - 50 / 1.4) < 2);
      await mapPage.getByRole('button', { name: 'Pointer', exact: true }).click();
      await layer.waitFor({ state: 'hidden' });
      await mapPage.getByRole('button', { name: 'Pen', exact: true }).click();
      await layer.waitFor();
      assert.equal(await mapPage.evaluate(() => inkOverlay.strokes.length), 1);
      await mapPage.locator('#annPlus').click();
      const insertMenu = mapPage.locator('#plusMenu');
      await insertMenu.getByRole('button', { name: 'Table', exact: true }).waitFor();
      await mapPage.locator('#annText').click();
      await insertMenu.waitFor({ state: 'hidden' });
      await mapPage.locator('#tbDone').click();
      await mapPage.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.equal(await mapPage.locator('.node .body.open').evaluate(body => getComputedStyle(body).backgroundColor), 'rgb(227, 242, 253)');
      assert.equal(await mapPage.locator('svg.body-ink polyline').count(), 1);
      assert.equal(await mapPage.locator('svg.body-ink').isVisible(), true);
    } finally {
      await mapPage.close();
    }
  });

  test('node properties group settings and share a palette with editable defaults', async () => {
    const preview = await browser.newPage({ viewport: { width: 390, height: 640 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Properties', nodes: [
          { id: 7756, titleHtml: 'Example', bodyHtml: '<p>Example content</p>',
            background: { type: 'color', color: '#e3f2fd' }, rolledUp: false }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
      });
      const popup = preview.locator('#menu');
      const props = preview.getByRole('dialog', { name: 'Node properties' });
      const picker = preview.getByRole('dialog', { name: 'Choose color' });
      const editor = preview.getByRole('dialog', { name: 'Edit palette color' });
      const open = async () => {
        await preview.waitForFunction(() => !selected._justSelected);
        await preview.locator('.node.selected > .titlebar > .dots').tap();
        assert.equal(await popup.getByRole('button', { name: 'Pill shape' }).count(), 0);
        await popup.getByRole('button', { name: 'Node properties' }).tap();
      };
      const chooseColor = () => props.getByRole('button', { name: 'Color', exact: true }).tap();
      await open();
      const bounds = await props.boundingBox();
      for (const tab of ['Layout', 'Data', 'Tasks', 'Appearance']) {
        await props.getByRole('tab', { name: tab, exact: true }).tap();
        assert.deepEqual(await props.boundingBox(), bounds);
        assert.equal(await props.getByRole('tabpanel').count(), 1);
      }
      await chooseColor();
      assert.equal(await picker.locator('[aria-pressed="true"]').getAttribute('data-color'), '#e3f2fd');
      await picker.locator('[data-color="#43a047"]').click({ delay: 580 });
      const colorPlane = await editor.locator('#ceSat').boundingBox();
      await preview.touchscreen.tap(colorPlane.x + colorPlane.width * .65, colorPlane.y + colorPlane.height * .8);
      assert.ok(Number(await editor.getByRole('slider', { name: 'Brightness' }).inputValue()) < 25);
      await editor.getByRole('textbox', { name: 'Hex color' }).fill('#123abc');
      await editor.getByRole('button', { name: 'Save', exact: true }).tap();
      await picker.locator('[data-color="#123abc"]').tap();
      await chooseColor();
      assert.equal(await picker.locator('[aria-pressed="true"]').getAttribute('data-color'), '#123abc');
      await picker.locator('[data-color="#123abc"]').click({ delay: 580 });
      await editor.getByRole('button', { name: 'Default #43a047', exact: true }).tap();
      assert.equal(await editor.getByRole('textbox', { name: 'Hex color' }).inputValue(), '#43a047');
      await editor.getByRole('button', { name: 'Save', exact: true }).tap();
      assert.equal(await picker.locator('[data-color="#43a047"]').count(), 1);
      assert.equal(await picker.locator('[aria-pressed="true"]').getAttribute('data-color'), '#123abc');
      await preview.evaluate(() => document.getElementById('tbBack').click());
      assert.equal(await picker.isVisible(), false);
      assert.equal(await props.isVisible(), true);
      await props.getByRole('button', { name: 'Cancel', exact: true }).tap();
      assert.equal(await preview.evaluate(() => nodes[0].background.color), '#e3f2fd');

      await open();
      await props.getByRole('combobox', { name: 'Pill shape' }).selectOption('ellipse');
      await props.getByRole('checkbox', { name: 'Frame shadow' }).check();
      await chooseColor();
      await picker.locator('[data-color="#fce4ec"]').tap();
      await props.getByRole('combobox', { name: 'Pattern' }).selectOption('grid');
      await props.getByRole('tab', { name: 'Layout' }).tap();
      await props.getByRole('combobox', { name: 'Content block layout' }).selectOption('absolute');
      await props.getByRole('tab', { name: 'Data' }).tap();
      await props.getByRole('textbox', { name: 'Variable name' }).fill('$demo');
      await props.getByRole('tab', { name: 'Tasks' }).tap();
      await props.getByRole('checkbox', { name: 'Enable checkbox' }).check();
      await props.getByRole('button', { name: 'Apply', exact: true }).tap();
      const saved = await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        const node = nodes[0];
        return [node.pillShape, node.frameShadow, node.background.color, node.background.pattern,
          node.layoutMode, node.name, node.checkEnabled, loadPalette()[4]];
      });
      assert.deepEqual(saved, ['ellipse', true, '#fce4ec',
        'linear-gradient(#ddd 1px, transparent 1px), linear-gradient(90deg, #ddd 1px, transparent 1px)',
        'absolute', 'demo', true, '#43a047']);
    } finally {
      await preview.close();
    }
  });

  test('highlighter previews its color, thickness and opacity and saves them with each stroke', async () => {
    const preview = await browser.newPage({ viewport: { width: 800, height: 620 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Ink widths', nodes: [
          { id: 7757, titleHtml: 'Note', bodyHtml: '<p>Note</p>', rolledUp: false, bodyW: 350, bodyH: 230 }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      await preview.locator('#editAnnotate').tap();
      const draw = async y => {
        const bounds = await preview.locator('#inkOverlay').boundingBox();
        await preview.mouse.move(bounds.x + 25, bounds.y + y);
        await preview.mouse.down();
        await preview.mouse.move(bounds.x + 109, bounds.y + y, { steps: 8 });
        await preview.mouse.up();
      };
      const hi = preview.locator('#tbHighlighter');
      const pen = preview.locator('#tbPen');
      const settings = preview.getByRole('group', { name: 'Highlighter settings' });
      const width = settings.getByRole('slider', { name: 'Thickness' });
      const opacity = settings.getByRole('slider', { name: 'Opacity' });
      const thicknessPresets = settings.getByRole('group', { name: 'Thickness presets' });
      const opacityPresets = settings.getByRole('group', { name: 'Opacity presets' });
      const sample = settings.getByRole('img', { name: 'Highlighter stroke preview' }).locator('path').last();
      const style = () => sample.evaluate(el => ['stroke-width', 'stroke-opacity', 'stroke'].map(key => el.getAttribute(key)));
      await hi.tap();
      assert.equal(await hi.getAttribute('aria-pressed'), 'true');
      assert.equal(await settings.isVisible(), false);
      await hi.tap();
      assert.equal(await settings.getByRole('button', { name: 'Highlighter color #fdd835' }).isVisible(), true);
      assert.equal(await settings.getByRole('button', { name: '#fdd835', exact: true }).getAttribute('aria-pressed'), 'true');
      assert.deepEqual(await style(), ['14', '0.2', '#fdd835']);
      assert.equal(await thicknessPresets.getByRole('button', { pressed: true }).textContent(), '14 px');
      assert.equal(await opacityPresets.getByRole('button', { pressed: true }).textContent(), '20%');
      await hi.tap();
      await draw(40);
      await hi.tap();
      const slider = await width.boundingBox();
      const touch = await preview.context().newCDPSession(preview);
      const thumb = { x: slider.x + slider.width * 0.28, y: slider.y + slider.height / 2 };
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [thumb] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...thumb, x: thumb.x + slider.width * 0.33 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      assert.ok(Number(await width.inputValue()) > 14);
      for (const [presets, slider, values, unit, attribute, factor] of [
        [thicknessPresets, width, [8, 14, 24], ' px', 'stroke-width', 1],
        [opacityPresets, opacity, [10, 20, 40], '%', 'stroke-opacity', 100]
      ]) {
        for (const value of values) {
          const button = presets.getByRole('button', { name: value + unit, exact: true });
          await button.tap();
          assert.equal(await slider.inputValue(), String(value));
          assert.equal(await sample.getAttribute(attribute), String(value / factor));
          assert.equal(await presets.getByRole('button', { pressed: true }).textContent(), value + unit);
        }
      }
      await width.fill('19');
      assert.equal(await thicknessPresets.getByRole('button', { pressed: true }).count(), 0);
      await width.fill('24');
      assert.equal(await thicknessPresets.getByRole('button', { pressed: true }).textContent(), '24 px');
      await opacity.fill('42');
      assert.equal(await opacityPresets.getByRole('button', { pressed: true }).count(), 0);
      await settings.getByRole('button', { name: 'Highlighter color #fdd835' }).tap();
      await preview.getByRole('dialog', { name: 'Choose color' }).getByRole('button', { name: '#e3f2fd', exact: true }).tap();
      assert.deepEqual(await style(), ['24', '0.42', '#e3f2fd']);
      const swatch = settings.getByRole('button', { name: '#43a047', exact: true });
      await swatch.tap();
      assert.equal(await swatch.getAttribute('aria-pressed'), 'true');
      assert.equal(await opacity.getAttribute('aria-valuetext'), '42%');
      assert.deepEqual(await style(), ['24', '0.42', '#43a047']);
      await hi.tap();
      await draw(85);
      await pen.tap();
      const penSettings = preview.getByRole('group', { name: 'Pen settings' });
      assert.equal(await penSettings.isVisible(), false);
      await pen.tap();
      await penSettings.getByRole('button', { name: '4 px', exact: true }).tap();
      await pen.tap();
      await draw(115);
      await hi.tap();
      assert.equal(await settings.isVisible(), false);
      assert.deepEqual(await preview.evaluate(() => [annotationWidth('highlighter'), annotationOpacity('highlighter'), annotationColor('highlighter')]),
        [24, 0.42, '#43a047']);
      await hi.tap();
      assert.equal(await swatch.getAttribute('aria-pressed'), 'true');
      assert.deepEqual(await style(), ['24', '0.42', '#43a047']);
      await hi.tap();
      await draw(150);
      await hi.tap();
      await opacity.fill('0');
      await hi.tap();
      await draw(190);
      const strokes = [['hi', 14, 0.2, '#fdd835'], ['hi', 24, 0.42, '#43a047'], ['pen', 4, 1, '#ffeb3b'],
        ['hi', 24, 0.42, '#43a047'], ['hi', 24, 0, '#43a047']];
      const readStrokes = () => preview.evaluate(() => inkOverlay.strokes.map(stroke =>
        [stroke.tool, stroke.width, stroke.alpha, stroke.color.toLowerCase()]));
      assert.deepEqual(await readStrokes(), strokes);
      const thickness = await preview.evaluate(() => {
        const image = inkOverlay.hiCtx.getImageData(60, 65, 1, 40);
        return image.data.filter((value, index) => index % 4 === 3 && value > 0).length;
      });
      assert.ok(thickness >= 23 && thickness <= 25, 'Live thickness matches the selected highlighter width');
      const savedStrokes = await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        return loadInk(nodes[0], nodes[0].bodyHtml).map(stroke =>
          [stroke.tool, stroke.width, stroke.alpha, stroke.color.toLowerCase()]);
      });
      assert.deepEqual(savedStrokes, strokes);
    } finally {
      await preview.close();
    }
  });

  test('pen sliders and presets preview the selected style and apply to saved ink', async () => {
    const preview = await browser.newPage({ viewport: { width: 800, height: 660 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7758, titleHtml: 'Pen settings', bodyHtml: '<p>Note</p>', rolledUp: false, bodyW: 350, bodyH: 230 }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      await preview.locator('#editAnnotate').tap();
      const pen = preview.locator('#tbPen');
      await pen.tap();
      const settings = preview.getByRole('group', { name: 'Pen settings' });
      const width = settings.getByRole('slider', { name: 'Thickness' });
      const opacity = settings.getByRole('slider', { name: 'Opacity' });
      const sample = settings.getByRole('img', { name: 'Pen stroke preview' });
      const snapshot = () => sample.evaluate(canvas => canvas.toDataURL());
      assert.equal(await width.inputValue(), '3');
      assert.equal(await opacity.inputValue(), '100');
      assert.ok(await settings.getByRole('button', { name: 'Pen color #ffeb3b' }).isVisible());
      const initial = await snapshot();
      for (const [label, slider, presets] of [
        ['Thickness', width, [['1 px', '1'], ['2 px', '2'], ['4 px', '4']]],
        ['Opacity', opacity, [['100%', '100'], ['25%', '25'], ['50%', '50']]]
      ]) {
        const group = settings.getByRole('group', { name: label + ' presets' });
        for (const [name, value] of presets) {
          await group.getByRole('button', { name, exact: true }).tap();
          assert.equal(await slider.inputValue(), value);
          assert.equal(await group.getByRole('button', { pressed: true }).textContent(), name);
        }
      }
      assert.notEqual(await snapshot(), initial);
      await width.fill('7');
      await opacity.fill('58');
      assert.equal(await settings.getByRole('group', { name: 'Thickness presets' }).getByRole('button', { pressed: true }).count(), 0);
      assert.equal(await opacity.getAttribute('aria-valuetext'), '58%');
      const swatch = settings.getByRole('button', { name: '#1e88e5', exact: true });
      await swatch.tap();
      assert.equal(await swatch.getAttribute('aria-pressed'), 'true');
      const ballpoint = await snapshot();
      await settings.getByRole('button', { name: 'Marker', exact: true }).tap();
      assert.notEqual(await snapshot(), ballpoint);
      const solid = await snapshot();
      await settings.getByRole('button', { name: 'Dashed', exact: true }).tap();
      assert.notEqual(await snapshot(), solid);
      await pen.tap();
      const bounds = await preview.locator('#inkOverlay').boundingBox();
      await preview.mouse.move(bounds.x + 25, bounds.y + 40);
      await preview.mouse.down();
      await preview.mouse.move(bounds.x + 109, bounds.y + 40, { steps: 8 });
      await preview.mouse.up();
      assert.deepEqual(await preview.evaluate(() => {
        const { color, width, alpha, dash, penStyle } = inkOverlay.strokes[0];
        return [color, width, alpha, dash, penStyle];
      }), ['#1e88e5', 7, 0.58, '4', 'marker']);
      await pen.tap();
      assert.equal(await opacity.inputValue(), '58');
      assert.equal(await settings.getByRole('button', { name: 'Marker', exact: true }).getAttribute('aria-pressed'), 'true');
      const saved = await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        const [stroke] = loadInk(nodes[0], nodes[0].bodyHtml);
        return [stroke.color, stroke.width, stroke.alpha, stroke.dash];
      });
      assert.deepEqual(saved, ['#1e88e5', 7, 0.58, '4']);
    } finally {
      await preview.close();
    }
  });

  test('Arrow presets and options update the preview and survive a JMM round trip', async () => {
    const preview = await browser.newPage({ viewport: { width: 800, height: 760 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7759, titleHtml: 'Arrows', bodyHtml: '<p>Note</p>', rolledUp: false, bodyW: 350, bodyH: 230 }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      await preview.locator('#editAnnotate').tap();
      const shapes = preview.locator('#tbShapes');
      const picker = preview.getByRole('group', { name: 'Drawing shapes' });
      const arrow = picker.getByRole('button', { name: 'Arrow', exact: true });
      const settings = preview.getByRole('group', { name: 'Arrow settings' });
      await shapes.tap();
      assert.equal(await picker.isVisible(), false);
      await shapes.tap();
      await arrow.tap();
      assert.equal(await settings.isVisible(), false);
      assert.equal(await picker.isVisible(), false);
      await shapes.tap();
      await arrow.tap();
      const width = settings.getByRole('slider', { name: 'Thickness' });
      const opacity = settings.getByRole('slider', { name: 'Opacity' });
      const sample = settings.getByRole('img', { name: 'Arrow stroke preview' });
      const snapshot = () => sample.evaluate(canvas => canvas.toDataURL());
      assert.equal(await width.inputValue(), '2');
      assert.equal(await opacity.inputValue(), '100');
      assert.ok(await settings.getByRole('button', { name: 'Arrow color #ffeb3b' }).isVisible());
      for (const [label, slider, presets] of [
        ['Thickness', width, [['1 px', '1'], ['2 px', '2'], ['4 px', '4']]],
        ['Opacity', opacity, [['25%', '25'], ['50%', '50'], ['100%', '100']]]
      ]) {
        const group = settings.getByRole('group', { name: label + ' presets' });
        for (const [name, value] of presets) {
          await group.getByRole('button', { name, exact: true }).tap();
          assert.equal(await slider.inputValue(), value);
          assert.equal(await group.getByRole('button', { pressed: true }).textContent(), name);
        }
      }
      await width.fill('7');
      await opacity.fill('58');
      const swatch = settings.getByRole('button', { name: '#1e88e5', exact: true });
      await swatch.tap();
      assert.equal(await swatch.getAttribute('aria-pressed'), 'true');
      for (const [groupName, name] of [
        ['Head', 'Circle'], ['Direction', 'Up'], ['Direction', 'Both'], ['Line', 'Dashed'], ['Fill', 'Hatch'], ['Fill', 'Solid']
      ]) {
        const before = await snapshot();
        const button = settings.getByRole('group', { name: groupName, exact: true }).getByRole('button', { name, exact: true });
        await button.tap();
        assert.equal(await button.getAttribute('aria-pressed'), 'true');
        assert.notEqual(await snapshot(), before, `${groupName} updates the live preview`);
      }
      await preview.locator('#tbPen').tap();
      await shapes.tap();
      assert.equal(await picker.isVisible(), false);
      assert.equal(await settings.isVisible(), false);
      const bounds = await preview.locator('#inkOverlay').boundingBox();
      await preview.mouse.move(bounds.x + 25, bounds.y + 85);
      await preview.mouse.down();
      await preview.mouse.move(bounds.x + 150, bounds.y + 40, { steps: 8 });
      await preview.mouse.up();
      const readStyle = ({ shape, color, width, alpha, dash, arrowHead, arrowDir, arrowFill }) =>
        [shape, color, width, alpha, dash, arrowHead, arrowDir, arrowFill];
      const live = await preview.evaluate(() => inkOverlay.strokes[0]);
      assert.deepEqual(readStyle(live), ['arrow', '#1e88e5', 7, 0.58, '4 3', 'circle', 'both', 'solid']);
      const reloaded = await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        return loadInk(nodes[0], nodes[0].bodyHtml);
      });
      assert.equal(reloaded.length, 1);
      assert.deepEqual(readStyle(reloaded[0]), readStyle(live));
      assert.deepEqual(reloaded[0].pts, [live.pts[0], live.pts.at(-1)]);
      const savedArrow = preview.locator('svg.body-ink > g[data-shape="arrow"]').first();
      assert.equal(await savedArrow.locator('ellipse[fill="#1e88e5"]').count(), 2);
      assert.equal(await savedArrow.locator('line').getAttribute('stroke-dasharray'), '4 3');
    } finally {
      await preview.close();
    }
  });

  test('a convex cloud encloses the whole branch and contracts when folded', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 800 }, reducedMotion: 'reduce' });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        const project = nodes.find(node => noteText(node.titleHtml) === 'Project Alpha');
        select(project);
        panToNodeInstant(project);
        showNodeSettings(project);
      });
      await preview.getByLabel('Cloud around branch').check();
      await preview.getByRole('button', { name: 'Apply', exact: true }).click();
      const outline = preview.locator('#clouds > path');
      const checkCloud = () => outline.evaluate(path => {
        const branch = nodes.filter(node => node.el.isConnected && (node === selected || isDescendantOf(node, selected)));
        const uncovered = branch.filter(node => {
          const boxes = [{ x: node.x, y: node.y, width: nodeW(node), height: nodeH(node) }];
          if (node.type === 'board') boxes.push(boardFrameRect(node));
          return boxes.some(({ x, y, width, height }) => [[x, y], [x + width, y],
            [x + width, y + height], [x, y + height]].some(([px, py]) => !path.isPointInFill(new DOMPoint(px, py))));
        });
        return { width: path.getBBox().width, count: branch.length, uncovered: uncovered.map(node => node.text) };
      });
      const expanded = await checkCloud();
      assert.ok(expanded.count > 1);
      assert.deepEqual(expanded.uncovered, []);
      await preview.locator('.node.selected > .fold').click();
      const folded = await checkCloud();
      assert.equal(folded.count, 1);
      assert.deepEqual(folded.uncovered, []);
      assert.ok(folded.width < expanded.width);
      await preview.locator('.node.selected > .fold').click();
      assert.deepEqual((await checkCloud()).uncovered, []);
    } finally {
      await preview.close();
    }
  });

  test('node properties apply cloud colors and retain them in a JMM archive', async () => {
    const preview = await browser.newPage({ viewport: { width: 390, height: 640 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => loadJsonData({ schemaVersion: 2, name: 'Cloud colors', nodes: [
        { id: 7758, titleHtml: 'Root' },
        { id: 7759, parentId: 7758, titleHtml: 'Branch', background: { type: 'color', color: '#ffffff' } },
        { id: 7760, parentId: 7759, titleHtml: 'Child' }
      ] }));
      const open = () => preview.evaluate(() => showNodeSettings(nodes[1]));
      const props = preview.getByRole('dialog', { name: 'Node properties' });
      const picker = preview.getByRole('dialog', { name: 'Choose color' });
      const cloud = props.getByRole('checkbox', { name: 'Cloud around branch' });
      const fillButton = props.getByRole('button', { name: 'Cloud background', exact: true });
      const lineButton = props.getByRole('button', { name: 'Cloud line color', exact: true });
      const outline = preview.locator('#clouds > path');
      const readColors = async () => [await outline.getAttribute('fill'), await outline.getAttribute('stroke')];
      const pick = color => picker.getByRole('button', { name: color, exact: true }).tap();

      await open();
      assert.equal(await fillButton.isVisible(), false);
      assert.equal(await lineButton.isVisible(), false);
      await cloud.check();
      await fillButton.tap();
      assert.equal(await picker.locator('[aria-pressed="true"]').getAttribute('data-color'), '#90caf9');
      await pick('#e53935');
      await lineButton.tap();
      await pick('#1e88e5');
      assert.equal(await outline.count(), 0);
      await props.getByRole('button', { name: 'Apply', exact: true }).tap();
      const expected = ['rgba(229,57,53,0.18)', '#1e88e5'];
      assert.deepEqual(await readColors(), expected);

      await preview.evaluate(() => {
        MindMap.prepareNativeJmm();
        const archive = MindMap.readNativeExportChunk(0);
        MindMap.clearNativeExport();
        MindMap.beginNativeJmm();
        MindMap.appendNativeJmmChunk(archive);
        MindMap.stageNativeJmm('Cloud colors.jmm');
        if (!MindMap.openNativeJmm(null).opened) throw new Error('JMM did not reopen');
      });
      assert.deepEqual(await readColors(), expected);
      assert.equal(await preview.evaluate(() => nodes[1].background.color), '#ffffff');
      await open();
      await lineButton.tap();
      assert.equal(await picker.locator('[aria-pressed="true"]').getAttribute('data-color'), '#1e88e5');
      await pick('#43a047');
      await props.getByRole('button', { name: 'Cancel', exact: true }).tap();
      assert.deepEqual(await readColors(), expected);
    } finally {
      await preview.close();
    }
  });

  test('cloud controls appear for branch selections and bare cloud taps', async () => {
    const preview = await browser.newPage({ viewport: { width: 960, height: 700 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Cloud selection', nodes: [
          { id: 7761, titleHtml: 'Root', x: 300, y: 300 },
          { id: 7762, parentId: 7761, titleHtml: 'Cloud branch', x: 480, y: 300, cloud: { shape: 'rect' } },
          { id: 7763, parentId: 7762, titleHtml: 'Inside cloud', x: 650, y: 300 },
          { id: 7764, titleHtml: 'Distant note', x: 1700, y: 300 }
        ] });
        restoreJmmViewport({ zoom: 1, originX: 0, originY: 0, centerX: 520, centerY: 360 });
      });
      const dots = preview.getByRole('button', { name: 'Cloud options' });
      const inside = preview.locator('.title').getByText('Inside cloud', { exact: true });
      const root = preview.locator('.title').getByText('Root', { exact: true });
      const outline = preview.locator('#clouds > path');
      assert.equal(await dots.isVisible(), false);
      await inside.tap();
      assert.equal(await dots.isVisible(), true);
      assert.equal(await preview.locator('.cloud-selected').count(), 0);
      await root.tap();
      assert.equal(await dots.isVisible(), false);

      const box = await outline.boundingBox();
      await preview.touchscreen.tap(box.x + box.width / 2, box.y + 10);
      assert.equal(await dots.isVisible(), true);
      assert.equal(await preview.locator('.node.selected').count(), 0);
      assert.equal(await outline.evaluate(path => getComputedStyle(path).strokeWidth), '4px');
      await dots.tap();
      assert.equal(await preview.locator('#menu').getByRole('button', { name: 'Border color' }).isVisible(), true);
      await preview.touchscreen.tap(60, 620);
      assert.equal(await dots.isVisible(), false);
      assert.equal(await preview.locator('.cloud-selected').count(), 0);

      const before = await preview.evaluate(() => canvas.scrollLeft);
      await preview.mouse.move(box.x + box.width / 2, box.y + 10);
      await preview.mouse.down();
      await preview.mouse.move(box.x + box.width / 2 - 45, box.y + 10, { steps: 4 });
      await preview.mouse.up();
      assert.ok(await preview.evaluate(() => canvas.scrollLeft) > before);
      assert.equal(await dots.isVisible(), false);
    } finally {
      await preview.close();
    }
  });

  test('shape recognition accepts rough outlines and leaves open or tangled strokes freehand', async () => {
    const actual = await page.evaluate(() => {
      const trace = vertices => vertices.slice(1).flatMap(([x, y], i) => {
        const [sx, sy] = vertices[i];
        return Array.from({ length: 9 }, (_, j) => [
          sx + (x - sx) * j / 9 + Math.sin(i + j) * 1.2,
          sy + (y - sy) * j / 9 + Math.cos(i + j) * 1.2
        ]);
      }).concat([vertices.at(-1)]);
      const loop = (fn, span = 2 * Math.PI) => Array.from({ length: 65 }, (_, i) => fn(span * i / 64));
      const samples = {
        line: trace([[6, 56], [105, 16]]),
        rect: trace([[12, 12], [120, 15], [116, 84], [10, 78], [13, 16]]),
        triangle: trace([[62, 4], [125, 94], [5, 90], [61, 7]]),
        diamond: trace([[60, 6], [118, 51], [59, 97], [8, 52], [58, 8]]),
        circle: loop(t => [57 + 45 * Math.cos(t) + 2 * Math.sin(5 * t), 62 + 42 * Math.sin(t)]),
        rotated: loop(t => [72 + 56 * Math.cos(t) * .8 - 27 * Math.sin(t) * .6,
          70 + 56 * Math.cos(t) * .6 + 27 * Math.sin(t) * .8]),
        hook: trace([[15, 4], [15, 73], [40, 89], [70, 64]]),
        arc: loop(t => [60 + 45 * Math.cos(t), 60 + 43 * Math.sin(t)], 1.4 * Math.PI),
        scribble: loop(t => [60 + 48 * Math.sin(t), 60 + 40 * Math.sin(2 * t)])
      };
      return Object.fromEntries(Object.entries(samples).map(([shape, points]) => [shape, recognizeGeometry(points)?.type ?? null]));
    });
    assert.deepEqual(actual, { line: 'line', rect: 'rect', triangle: 'triangle', diamond: 'diamond',
      circle: 'circle', rotated: 'circle', hook: null, arc: null, scribble: null });
  });

  test('ink eraser clips both tools, removes whole objects, and retains cuts in JMM', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 740 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [{ id: 7760, titleHtml: 'Ink eraser', bodyHtml: '<p>Note</p>', rolledUp: false, bodyW: 350, bodyH: 230 }] });
        select(nodes[0]); panToNodeInstant(nodes[0]); openTiptapEditor(nodes[0], 'body');
      });
      await preview.locator('#editAnnotate').tap();
      const bounds = await preview.locator('#inkOverlay').boundingBox();
      const drag = async (x, y, toX, toY) => {
        await preview.mouse.move(bounds.x + x, bounds.y + y);
        await preview.mouse.down();
        await preview.mouse.move(bounds.x + toX, bounds.y + toY, { steps: 9 });
        await preview.mouse.up();
      };
      const alpha = () => preview.evaluate(() => [inkOverlay.penCtx, inkOverlay.hiCtx].map((ctx, i) =>
        [55, 100, 155].map(x => ctx.getImageData(x, i ? 100 : 50, 1, 1).data[3])));
      await preview.locator('#tbPen').tap();
      await preview.locator('#tbPen').tap();
      await drag(25, 50, 190, 50);
      await preview.locator('#tbHighlighter').tap();
      await drag(25, 100, 190, 100);
      const original = await alpha();
      assert.ok(original.flat().every(value => value > 0));
      const eraser = preview.locator('#tbEraser');
      const settings = preview.getByRole('group', { name: 'Eraser settings' });
      await eraser.tap();
      assert.equal(await settings.isVisible(), false);
      await eraser.tap();
      await settings.getByRole('button', { name: 'Square', exact: true }).tap();
      await settings.getByRole('button', { name: '32 px', exact: true }).tap();
      assert.equal(await settings.getByRole('slider', { name: 'Size' }).inputValue(), '32');
      await eraser.tap();
      await drag(100, 25, 100, 135);
      const clipped = await alpha();
      assert.deepEqual(clipped, original.map(([left, , right]) => [left, 0, right]));
      await preview.locator('#tbUndo').tap();
      assert.deepEqual(await alpha(), original);
      await preview.locator('#tbRedo').tap();
      assert.deepEqual(await alpha(), clipped);

      await eraser.tap();
      await settings.getByRole('button', { name: 'Round', exact: true }).tap();
      await settings.getByRole('button', { name: 'Whole object', exact: true }).tap();
      await settings.getByRole('slider', { name: 'Size' }).fill('8');
      await eraser.tap();
      await preview.mouse.click(bounds.x + 55, bounds.y + 50);
      assert.deepEqual(await alpha(), [[0, 0, 0], clipped[1]]);
      const persisted = await preview.evaluate(async () => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        const [remaining] = loadInk(nodes[0], nodes[0].bodyHtml);
        const markup = document.createElement('template');
        markup.innerHTML = nodes[0].bodyHtml;
        const svg = markup.content.querySelector('svg.body-ink');
        svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        const img = new Image();
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg.outerHTML);
        await img.decode();
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.drawImage(img, 0, 0);
        return { tool: remaining.tool, tip: remaining.erasures[0].tip,
          alpha: [55, 100, 155].map(x => ctx.getImageData(x, 100, 1, 1).data[3]) };
      });
      assert.equal(persisted.tool, 'hi');
      assert.equal(persisted.tip, 'square');
      assert.ok(persisted.alpha[0] > 0 && persisted.alpha[1] === 0 && persisted.alpha[2] > 0);
    } finally {
      await preview.close();
    }
  });

  test('continuing an ink shape hold selects it and enables move, resize and rotation', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 740 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [{ id: 7761, titleHtml: 'Ink shape', bodyHtml: '<p>Note</p>', rolledUp: false, bodyW: 350, bodyH: 230 }] });
        select(nodes[0]); panToNodeInstant(nodes[0]); openTiptapEditor(nodes[0], 'body');
      });
      await preview.locator('#editAnnotate').tap();
      await preview.locator('#tbPen').tap();
      await preview.locator('#tbPen').tap();
      const bounds = await preview.locator('#inkOverlay').boundingBox();
      const touch = await preview.context().newCDPSession(preview);
      const send = (type, x, y) => touch.send('Input.dispatchTouchEvent', { type,
        touchPoints: type === 'touchEnd' ? [] : [{ x: bounds.x + x, y: bounds.y + y }] });
      await send('touchStart', 65, 85);
      for (let x = 75; x <= 175; x += 10) await send('touchMove', x, 85);
      await preview.waitForFunction(() => inkOverlay.strokes[0]?.shape === 'line');
      await preview.waitForFunction(() => selectedStrokes[0] === inkOverlay.strokes[0]);
      const read = () => preview.evaluate(() => ({ points: inkOverlay.strokes[0].pts, angle: inkOverlay.strokes[0].rotation || 0 }));
      const before = await read();
      await send('touchMove', 210, 110);
      await send('touchEnd');
      const moved = await read();
      assert.ok(moved.points[0][0] >= before.points[0][0] + 33 && moved.points[0][1] >= before.points[0][1] + 23);

      const handle = index => preview.evaluate(index => {
        const frame = inkSelectionFrame();
        return rotateInkPoint(index === null ? frame.rotateHandle : frame.corners[index], frame.center, frame.angle);
      }, index);
      const handleDrag = async ([x, y], [toX, toY]) => {
        await preview.mouse.move(bounds.x + x, bounds.y + y);
        await preview.mouse.down();
        await preview.mouse.move(bounds.x + toX, bounds.y + toY, { steps: 6 });
        await preview.mouse.up();
      };
      const length = ({ points: [start, end] }) => Math.hypot(end[0] - start[0], end[1] - start[1]);
      // On a thin line the upper and lower grips share part of their touch targets.
      const lowerRight = await handle(3);
      await send('touchStart', ...lowerRight);
      await send('touchMove', lowerRight[0], lowerRight[1] - 38);
      await send('touchEnd');
      const shrunk = await read();
      assert.ok(length(shrunk) < length(moved) - 1, 'Dragging the lower corner inward should shrink the line');
      const corner = await handle(3);
      await handleDrag(corner, [corner[0] + 35, corner[1]]);
      const resized = await read();
      assert.ok(length(resized) > length(shrunk) + 25);
      const right = await handle(3);
      await handleDrag(right, [right[0] - 28, right[1]]);
      assert.ok(length(await read()) < length(resized) - 20);
      const rotate = await handle(null);
      const center = await preview.evaluate(() => inkSelectionFrame().center);
      await handleDrag(rotate, [center[0] + 20, center[1]]);
      assert.ok(Math.abs((await read()).angle - Math.PI / 2) < 0.2);
      await preview.locator('#tbUndo').tap();
      assert.equal((await read()).angle, 0);
      await preview.locator('#tbRedo').tap();
      const savedRotation = await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        return loadInk(nodes[0], nodes[0].bodyHtml)[0].rotation;
      });
      assert.ok(Math.abs(savedRotation - Math.PI / 2) < 0.2);
    } finally {
      await preview.close();
    }
  });

  test('touch resizing changes an ink shape width and height independently', async () => {
    const preview = await browser.newPage({ viewport: { width: 520, height: 780 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [{ id: 7762, titleHtml: 'Ink canvas', bodyType: 'canvas', rolledUp: false, bodyW: 350, bodyH: 300 }] });
        select(nodes[0]); panToNodeInstant(nodes[0]); setEditorAnnotate(true);
      });
      const touch = await preview.context().newCDPSession(preview);
      const send = async (type, point) => {
        const touchPoints = point ? [await preview.evaluate(([x, y]) => {
          const rect = inkOverlay.pen.getBoundingClientRect();
          const point = new DOMMatrix(inkOverlay.canvasTransform || undefined).transformPoint({ x, y });
          return { x: rect.left + point.x * rect.width / inkOverlay.pen.width, y: rect.top + point.y * rect.height / inkOverlay.pen.height };
        }, point)] : [];
        await touch.send('Input.dispatchTouchEvent', { type, touchPoints });
      };
      await send('touchStart', [60, 65]);
      for (const point of [[80, 65], [100, 65], [120, 65], [140, 65], [160, 65], [180, 65], [180, 86], [180, 106],
        [180, 126], [180, 146], [180, 165], [160, 165], [140, 165], [120, 165], [100, 165], [80, 165], [60, 165],
        [60, 145], [60, 125], [60, 105], [60, 85], [60, 65]]) await send('touchMove', point);
      await preview.waitForFunction(() => selectedStrokes[0]?.shape === 'rect');
      await send('touchEnd');

      const read = () => preview.evaluate(() => {
        const { box, center, angle, corners } = inkSelectionFrame();
        return { size: [box.maxX - box.minX, box.maxY - box.minY],
          corners: corners.map(point => rotateInkPoint(point, center, angle)) };
      });
      const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1.5, `${message} (got ${actual}, expected ${expected})`);
      const before = await read();
      const [x, y] = before.corners[3];
      await send('touchStart', [x, y]);
      await send('touchMove', [x - 28, y + 42]);
      const mixed = await read();
      near(mixed.size[0], before.size[0] - 28, 'Dragging inward should shrink the width even as the height grows');
      near(mixed.size[1], before.size[1] + 42, 'Dragging down should increase the height');
      await send('touchMove', [x - 36, y - 24]);
      await send('touchEnd');
      const shrunk = await read();
      near(shrunk.size[0], before.size[0] - 36, 'The width should shrink');
      near(shrunk.size[1], before.size[1] - 24, 'The height should shrink');
      near(shrunk.corners[0][0], before.corners[0][0], 'The opposite grip should keep its x position');
      near(shrunk.corners[0][1], before.corners[0][1], 'The opposite grip should keep its y position');
      await preview.locator('#tbUndo').tap();
      assert.deepEqual(await read(), before);
      await preview.locator('#tbRedo').tap();
      assert.deepEqual(await read(), shrunk);

      // Check the other corner on a rotated ellipse with a cut across its top edge.
      const ellipse = await preview.evaluate(() => {
        const bounds = { minX: 70, minY: 75, maxX: 210, maxY: 175 };
        const rotation = Math.PI / 6;
        const center = [140, 125];
        const cut = rotateInkPoint([140, 75], center, rotation);
        const stroke = { shape: 'circle', tool: 'pen', color: '#003477', width: 4, bounds, rotation,
          pts: [[70, 75], [210, 175]], erasures: [{ tip: 'square', size: 16, pts: [cut] }] };
        inkOverlay.strokes = selectedStrokes = [stroke];
        redrawInk();
        const start = rotateInkPoint([66, 71], center, rotation);
        return { start, end: rotateInkPoint([94, 87], center, rotation) };
      });
      const rotatedBefore = await read();
      await send('touchStart', ellipse.start);
      await send('touchMove', ellipse.end);
      await send('touchEnd');
      const rotatedAfter = await read();
      near(rotatedAfter.size[0], 112, 'The rotated ellipse should shrink along its own width');
      near(rotatedAfter.size[1], 84, 'The rotated ellipse should shrink along its own height');
      near(rotatedAfter.corners[3][0], rotatedBefore.corners[3][0], 'The opposite rotated grip should keep its x position');
      near(rotatedAfter.corners[3][1], rotatedBefore.corners[3][1], 'The opposite rotated grip should keep its y position');
      const persisted = await preview.evaluate(async () => {
        setEditorAnnotate(false);
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        const [stroke] = loadInk(nodes[0], nodes[0].bodyHtml);
        const { bounds, rotation } = stroke;
        const rx = (bounds.maxX - bounds.minX) / 2, ry = (bounds.maxY - bounds.minY) / 2;
        const center = [bounds.minX + rx, bounds.minY + ry];
        const template = document.createElement('template');
        template.innerHTML = nodes[0].bodyHtml;
        const svg = template.content.querySelector('svg.body-ink');
        svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        const img = new Image();
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg.outerHTML);
        await img.decode();
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.drawImage(img, 0, 0);
        const alpha = t => {
          const [x, y] = rotateInkPoint([center[0] + rx * Math.sin(t), center[1] - ry * Math.cos(t)], center, rotation);
          return ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data[3];
        };
        return { width: rx * 2, height: ry * 2, rotation, erased: alpha(0), neighboringInk: alpha(0.5) };
      });
      near(persisted.width, rotatedAfter.size[0], 'The saved ellipse should keep its width');
      near(persisted.height, rotatedAfter.size[1], 'The saved ellipse should keep its height');
      assert.ok(Math.abs(persisted.rotation - Math.PI / 6) < 0.01);
      assert.equal(persisted.erased, 0);
      assert.ok(persisted.neighboringInk > 0);
    } finally {
      await preview.close();
    }
  });

  test('shapes picker tools follow the finger when the drawing drag reverses', async () => {
    const preview = await browser.newPage({ viewport: { width: 520, height: 780 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7764, titleHtml: 'Draw shapes', bodyType: 'canvas', rolledUp: false, bodyW: 350, bodyH: 290 }
        ] });
        select(nodes[0]); panToNodeInstant(nodes[0]); startCanvasAnnotation(nodes[0]);
      });
      const view = await preview.locator('#inkOverlay').boundingBox();
      const touch = await preview.context().newCDPSession(preview);
      const send = (type, x, y) => touch.send('Input.dispatchTouchEvent', { type,
        touchPoints: type === 'touchEnd' ? [] : [{ x: view.x + x, y: view.y + y }] });
      const read = () => preview.evaluate(() => {
        const stroke = inkOverlay.strokes.at(-1);
        return { shape: stroke.shape, bounds: strokeBounds(stroke) };
      });
      const final = [];
      const picker = preview.getByRole('group', { name: 'Drawing shapes' });
      await preview.getByRole('button', { name: 'Shapes', exact: true }).tap();
      for (const [name, shape, x, y] of [
        ['Rectangle', 'rect', 105, 105], ['Ellipse', 'circle', 230, 150], ['Diamond', 'diamond', 135, 190],
        ['Triangle', 'triangle', 200, 110], ['Circle', 'circle', 150, 200]
      ]) {
        await preview.getByRole('button', { name: 'Shapes', exact: true }).tap();
        await picker.getByRole('button', { name, exact: true }).tap();
        await send('touchStart', x, y);
        const { bounds: anchor } = await read();
        await send('touchMove', x + 90, y + 75);
        const expanded = await read();
        assert.equal(expanded.shape, shape);
        assert.ok(expanded.bounds.maxX - anchor.minX > 88);
        assert.ok(expanded.bounds.maxY - anchor.minY > 73);
        await send('touchMove', x + 30, y + 20);
        const smaller = await read();
        assert.ok(Math.abs(smaller.bounds.maxX - anchor.minX - 30) < 1, `${shape} should shrink as the horizontal drag reverses`);
        assert.ok(Math.abs(smaller.bounds.maxY - anchor.minY - (name === 'Circle' ? 30 : 20)) < 1, `${shape} should shrink as the vertical drag reverses`);
        await send('touchMove', x - 35, y - 28);
        const flipped = await read();
        assert.ok(Math.abs(flipped.bounds.minX - anchor.minX + 35) < 1);
        assert.ok(Math.abs(flipped.bounds.minY - anchor.minY + (name === 'Circle' ? 35 : 28)) < 1);
        assert.deepEqual([flipped.bounds.maxX, flipped.bounds.maxY], [anchor.minX, anchor.minY]);
        await send('touchEnd');
        assert.deepEqual(await read(), flipped);
        final.push(flipped);
      }
      const reopened = await preview.evaluate(() => {
        setEditorAnnotate(false);
        MindMap.prepareNativeJmm();
        const archive = MindMap.readNativeExportChunk(0);
        MindMap.clearNativeExport();
        MindMap.beginNativeJmm();
        MindMap.appendNativeJmmChunk(archive);
        MindMap.stageNativeJmm('Draw shapes.jmm');
        if (!MindMap.openNativeJmm(null).opened) throw new Error('JMM did not reopen');
        return loadInk(nodes[0], nodes[0].bodyHtml).map(({ shape, bounds }) => ({ shape, bounds }));
      });
      assert.deepEqual(reopened, final);
    } finally {
      await preview.close();
    }
  });

  test('long press offers ink clipboard actions over a selection and blank space', async () => {
    const preview = await browser.newPage({ viewport: { width: 650, height: 780 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [{ id: 7765, titleHtml: 'Ink clipboard', bodyType: 'canvas',
          rolledUp: false, bodyW: 350, bodyH: 295, bodyHtml: '<svg class="body-ink" width="350" height="295">' +
            '<polyline points="30,110 175,110" stroke="#1346aa" stroke-width="4"/></svg>' }] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        startCanvasAnnotation(nodes[0]);
      });
      const overlay = await preview.locator('#inkOverlay').boundingBox();
      const touch = await preview.context().newCDPSession(preview);
      const at = (x, y) => ({ x: overlay.x + x, y: overlay.y + y });
      const menu = preview.getByRole('group', { name: 'Ink clipboard' });
      const hold = async (x, y) => {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at(x, y)] });
        await menu.waitFor();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };
      await preview.getByRole('button', { name: 'Rectangle Select', exact: true }).tap();
      const { x, y } = at(110, 110);
      await preview.touchscreen.tap(x, y);
      const pen = preview.locator('#tbPen');
      await pen.tap();
      const settings = preview.getByRole('group', { name: 'Pen settings' });
      await pen.tap();
      await settings.getByRole('button', { name: '#1e88e5', exact: true }).tap();
      await settings.getByRole('button', { name: 'Dashed', exact: true }).tap();
      await settings.getByRole('button', { name: 'Marker', exact: true }).tap();
      await pen.tap();
      assert.deepEqual(await preview.evaluate(() => selectedStrokes.map(({ color, dash, penStyle }) => [color, dash, penStyle])),
        [['#1e88e5', '4', 'marker']]);
      await hold(105, 110);
      await menu.getByRole('button', { name: 'Copy', exact: true }).tap();
      await hold(90, 205);
      assert.equal(await menu.getByRole('button', { name: 'Cut', exact: true }).isDisabled(), true);
      assert.equal(await menu.getByRole('button', { name: 'Copy', exact: true }).isDisabled(), true);
      await menu.getByRole('button', { name: 'Paste', exact: true }).tap();
      const positions = await preview.evaluate(() => inkOverlay.strokes.map(({ pts }) => pts[0].map(Math.round)));
      assert.deepEqual(positions, [[30, 110], [90, 205]]);
      await hold(125, 205);
      await menu.getByRole('button', { name: 'Cut', exact: true }).tap();
      assert.equal(await preview.evaluate(() => inkOverlay.strokes.length), 1);
      await preview.locator('#tbUndo').tap();
      assert.equal(await preview.evaluate(() => inkOverlay.strokes.length), 2);
      const savedStyles = await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        return loadInk(nodes[0], nodes[0].bodyHtml).map(({ color, dash, penStyle }) => [color, dash, penStyle]);
      });
      assert.deepEqual(savedStyles, [['#1e88e5', '4', 'marker'], ['#1e88e5', '4', 'marker']]);
    } finally {
      await preview.close();
    }
  });

  test('the ink clipboard shares styled ink across tabs and reloads', async () => {
    const context = await browser.newContext({ viewport: { width: 650, height: 780 }, hasTouch: true });
    const styledInk = [{ pts: [[30, 110], [175, 110]], pressures: [0.2, 0.8],
      color: '#1e88e5', width: 7, dash: '4', penStyle: 'marker', alpha: 0.58, tool: 'pen' }];
    const openCanvas = async (tab, strokes = []) => {
      await tab.waitForFunction(() => initComplete);
      await tab.evaluate(ink => {
        loadJsonData({ schemaVersion: 2, nodes: [{ id: 7766, titleHtml: 'Shared ink clipboard', bodyType: 'canvas',
          rolledUp: false, bodyW: 350, bodyH: 295, bodyHtml: inkToSvg(ink, 350, 295) }] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        startCanvasAnnotation(nodes[0]);
      }, strokes);
      const { x, y } = await tab.locator('#inkOverlay').boundingBox();
      const touch = await context.newCDPSession(tab);
      const menu = tab.getByRole('group', { name: 'Ink clipboard' });
      const hold = async (offsetX, offsetY) => {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x + offsetX, y: y + offsetY }] });
        await menu.waitFor();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };
      return { x, y, menu, hold };
    };
    try {
      const source = await context.newPage();
      await source.goto(MAP_URL);
      const from = await openCanvas(source, styledInk);
      await source.getByRole('button', { name: 'Rectangle Select', exact: true }).tap();
      await source.touchscreen.tap(from.x + 110, from.y + 110);

      const target = await context.newPage();
      await target.goto(MAP_URL);
      const to = await openCanvas(target);
      await to.hold(90, 205);
      const paste = to.menu.getByRole('button', { name: 'Paste', exact: true });
      assert.equal(await paste.isDisabled(), true);

      await from.hold(105, 110);
      await from.menu.getByRole('button', { name: 'Copy', exact: true }).tap();
      await paste.tap();
      const readStyles = () => target.evaluate(() => inkOverlay.strokes.map(({ color, width, dash, penStyle, alpha, pressures }) =>
        [color, width, dash, penStyle, alpha, pressures]));
      const expected = [['#1e88e5', 7, '4', 'marker', 0.58, [0.2, 0.8]]];
      assert.deepEqual(await readStyles(), expected);

      await source.close();
      await target.reload();
      const reloaded = await openCanvas(target);
      assert.deepEqual(await readStyles(), []);
      await reloaded.hold(90, 205);
      await reloaded.menu.getByRole('button', { name: 'Paste', exact: true }).tap();
      assert.deepEqual(await readStyles(), expected);
    } finally {
      await context.close();
    }
  });

  test('annotation selection edits a whole stroke or just the ink inside the selection', async () => {
    const preview = await browser.newPage({ viewport: { width: 520, height: 780 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [{ id: 7765, titleHtml: 'Select ink', bodyType: 'canvas', rolledUp: false,
          bodyW: 350, bodyH: 295, bodyHtml: `<svg class="body-ink" width="350" height="295">
            <line x1="30" y1="110" x2="235" y2="110" stroke="#1346aa" stroke-width="4"/>
            <line x1="30" y1="170" x2="235" y2="170" stroke="#ad241f" stroke-width="4"/>
          </svg>` }] });
        select(nodes[0]); panToNodeInstant(nodes[0]); startCanvasAnnotation(nodes[0]);
      });
      const view = await preview.locator('#inkOverlay').boundingBox();
      const touch = await preview.context().newCDPSession(preview);
      const send = (type, point) => touch.send('Input.dispatchTouchEvent', { type,
        touchPoints: point ? [{ x: view.x + point[0], y: view.y + point[1] }] : [] });
      const draw = async (start, ...points) => {
        await send('touchStart', start);
        for (const point of points) await send('touchMove', point);
        await send('touchEnd');
      };
      const read = () => preview.evaluate(() => selectedStrokes.map(stroke => [stroke.color, stroke.width]));
      const previewAlpha = (x, y) => preview.evaluate(([x, y]) => inkOverlay.penCtx.getImageData(x, y, 1, 1).data[3], [x, y]);
      const settings = preview.getByRole('group', { name: 'Ink selection settings' });
      const actionsButton = preview.getByRole('button', { name: 'Selected ink', exact: true });
      const actions = preview.getByRole('group', { name: 'Selected ink actions' });
      const button = preview.locator('#tbSelect');
      const choose = async (tool, mode) => {
        if (await button.getAttribute('aria-pressed') === 'false') {
          await button.tap();
          assert.equal(await settings.isVisible(), false);
        }
        assert.equal(await button.getAttribute('aria-pressed'), 'true');
        await button.tap();
        await settings.getByRole('button', { name: tool, exact: true }).tap();
        assert.equal(await button.getAttribute('aria-label'), tool + ' Select');
        assert.equal(await button.innerText(), tool);
        await settings.getByRole('button', { name: mode, exact: true }).tap();
      };
      await choose('Lasso', 'Whole object');
      await send('touchStart', [180, 145]);
      for (const point of [[210, 145], [210, 188], [180, 188]]) await send('touchMove', point);
      assert.ok(await previewAlpha(179, 158) > 180, 'The lasso border should close the active selection area');
      await send('touchEnd');
      assert.deepEqual(await read(), [['#ad241f', 4]]);
      await actionsButton.tap();
      await actions.getByRole('button', { name: '8 px', exact: true }).tap();
      assert.deepEqual(await read(), [['#ad241f', 8]]);
      await actions.getByRole('button', { name: 'Delete selected ink' }).tap();
      assert.deepEqual(await read(), []);
      await preview.locator('#tbUndo').tap();
      await preview.locator('#tbUndo').tap();
      await draw([115, 110]);
      assert.deepEqual(await read(), [['#1346aa', 4]]);

      await choose('Rectangle', 'Ink inside rectangle');
      await send('touchStart', [80, 85]);
      await send('touchMove', [185, 148]);
      await send('touchMove', [150, 130]);
      assert.ok(await previewAlpha(149, 95) > 180, 'The rectangle border should be visible during the drag');
      assert.ok(await previewAlpha(120, 95) > 0, 'A rectangular drag should tint the enclosed area');
      assert.equal(await previewAlpha(170, 95), 0, 'A rectangular drag should follow the current point instead of the trail');
      await send('touchEnd');
      assert.deepEqual(await read(), [['#1346aa', 4]]);
      assert.equal(await preview.evaluate(() => inkOverlay.strokes.length), 2, 'Making the selection alone should leave the ink intact');
      await draw([115, 110], [115, 210]);
      const pixels = () => preview.evaluate(() => {
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.canvas.width = 350;
        ctx.canvas.height = 295;
        for (const stroke of inkOverlay.strokes) paintInkStroke(ctx, stroke);
        return [[50, 110], [115, 110], [210, 110], [115, 210], [210, 210], [115, 170]]
          .map(([x, y]) => ctx.getImageData(x, y, 1, 1).data[3] > 0);
      });
      const moved = [true, false, true, true, false, true];
      assert.deepEqual(await pixels(), moved);
      await preview.locator('#tbUndo').tap();
      assert.deepEqual(await pixels(), [true, true, true, false, false, true]);
      await preview.locator('#tbRedo').tap();
      assert.deepEqual(await pixels(), moved);
      await preview.evaluate(() => {
        setEditorAnnotate(false);
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        select(nodes[0]); panToNodeInstant(nodes[0]); startCanvasAnnotation(nodes[0]);
      });
      assert.deepEqual(await pixels(), moved);

      await choose('Brush', 'Ink under brush');
      await send('touchStart', [148, 148]);
      await send('touchMove', [148, 190]);
      assert.ok(await previewAlpha(136, 155) > 180, 'The brush border should follow the edge of the swept area');
      assert.ok(await previewAlpha(148, 155) < 100, 'The brush interior should stay translucent');
      await preview.evaluate(() => syncInkOverlay());
      assert.ok(await previewAlpha(136, 155) > 180, 'Redrawing the overlay should keep the active border');
      await send('touchCancel');
      assert.equal(await previewAlpha(136, 155), 0, 'Canceling should clear the active border');
      assert.deepEqual(await read(), []);
      await draw([148, 148], [148, 190]);
      assert.deepEqual(await read(), [['#ad241f', 4]]);
      assert.equal(await previewAlpha(136, 155), 0, 'The preview should clear once the area is selected');
      await draw([148, 170], [188, 232]);
      const brushPixels = await preview.evaluate(async () => {
        setEditorAnnotate(false);
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        const template = document.createElement('template');
        template.innerHTML = nodes[0].bodyHtml;
        const ink = template.content.querySelector('svg.body-ink');
        ink.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        const image = new Image();
        image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(ink.outerHTML);
        await image.decode();
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.canvas.width = 350;
        ctx.canvas.height = 295;
        ctx.drawImage(image, 0, 0);
        return [[115, 170], [148, 170], [188, 232], [130, 232]].map(([x, y]) => ctx.getImageData(x, y, 1, 1).data[3] > 0);
      });
      assert.deepEqual(brushPixels, [true, false, true, false]);
    } finally {
      await preview.close();
    }
  });

  test('stylus pressure changes pen and highlighter width and survives JMM export', async () => {
    const preview = await browser.newPage({ viewport: { width: 780, height: 750 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7767, titleHtml: 'Pressure test', bodyType: 'canvas', rolledUp: false, bodyW: 350, bodyH: 290 }
        ] });
        select(nodes[0]); panToNodeInstant(nodes[0]); startCanvasAnnotation(nodes[0]);
        MindMap.setWidth(12, 'pen');
        MindMap.setWidth(12, 'highlighter');
      });
      const overlay = await preview.locator('#inkOverlay').boundingBox();
      const input = await preview.context().newCDPSession(preview);
      const pen = (type, x, y, force) => input.send('Input.dispatchMouseEvent', { type, pointerType: 'pen',
        x: overlay.x + x, y: overlay.y + y, button: type === 'mouseMoved' ? 'none' : 'left',
        buttons: type === 'mouseReleased' ? 0 : 1, force });
      const draw = async y => {
        await pen('mousePressed', 35, y, 0.1);
        for (const [x, force] of [[65, 0.1], [90, 0.1], [145, 0.9], [174, 0.9], [205, 0.9]]) {
          await pen('mouseMoved', x, y, force);
        }
        await pen('mouseReleased', 205, y, 0);
      };
      await draw(80);
      await preview.locator('#tbHighlighter').click();
      await draw(130);
      await preview.locator('#tbPen').click();
      await preview.mouse.move(overlay.x + 35, overlay.y + 180);
      await preview.mouse.down();
      await preview.mouse.move(overlay.x + 205, overlay.y + 180, { steps: 5 });
      await preview.mouse.up();
      const live = await preview.evaluate(() => {
        const thickness = (ctx, y) => [65, 174].map(x => {
          const sample = ctx.getImageData(x, y - 15, 1, 30);
          return sample.data.filter((value, i) => i % 4 === 3 && value > 0).length;
        });
        return {
          pen: thickness(inkOverlay.penCtx, 80),
          highlighter: thickness(inkOverlay.hiCtx, 130),
          mouse: thickness(inkOverlay.penCtx, 180),
          pressures: inkOverlay.strokes.map(s => s.pressures?.map(value => Math.round(value * 10) / 10) || null)
        };
      });
      assert.ok(live.pen[0] > 0 && live.pen[1] > 2 * live.pen[0], JSON.stringify(live.pen));
      assert.ok(live.highlighter[0] > 0 && live.highlighter[1] > 2 * live.highlighter[0], JSON.stringify(live.highlighter));
      assert.ok(live.mouse[0] > 0);
      assert.equal(live.mouse[0], live.mouse[1]);
      assert.equal(live.pressures[2], null);
      for (const pressure of live.pressures.slice(0, 2)) {
        assert.equal(pressure[0], 0.1);
        assert.equal(pressure.at(-1), 0.9);
      }
      const saved = await preview.evaluate(async () => {
        setEditorAnnotate(false);
        MindMap.prepareNativeJmm();
        const archive = MindMap.readNativeExportChunk(0);
        MindMap.clearNativeExport();
        MindMap.beginNativeJmm();
        MindMap.appendNativeJmmChunk(archive);
        MindMap.stageNativeJmm('Pressure test.jmm');
        if (!MindMap.openNativeJmm(null).opened) throw new Error('JMM did not reopen');
        const markup = document.createElement('template');
        markup.innerHTML = nodes[0].bodyHtml;
        const svg = markup.content.querySelector('svg.body-ink');
        svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        const image = new Image();
        image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg.outerHTML);
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = 350;
        canvas.height = 290;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0);
        const thickness = y => [65, 174].map(x => {
          const sample = ctx.getImageData(x, y - 15, 1, 30);
          return sample.data.filter((value, i) => i % 4 === 3 && value > 0).length;
        });
        return { pen: thickness(80), highlighter: thickness(130),
          pressures: loadInk(nodes[0], nodes[0].bodyHtml).map(s => s.pressures?.map(value => Math.round(value * 10) / 10) || null) };
      });
      assert.deepEqual(saved, { pen: live.pen, highlighter: live.highlighter, pressures: live.pressures });
    } finally {
      await preview.close();
    }
  });

  test('a stylus cancels palm ink and can write again while the palm stays down', async () => {
    const preview = await browser.newPage({ viewport: { width: 520, height: 780 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7766, titleHtml: 'Pen and palm', bodyType: 'canvas', rolledUp: false, bodyW: 350, bodyH: 300 }
        ] });
        select(nodes[0]); panToNodeInstant(nodes[0]); startCanvasAnnotation(nodes[0]);
      });
      const overlay = await preview.locator('#inkOverlay').boundingBox();
      const input = await preview.context().newCDPSession(preview);
      const touch = (type, x, y) => input.send('Input.dispatchTouchEvent', { type,
        touchPoints: type === 'touchEnd' ? [] : [{ x: overlay.x + x, y: overlay.y + y, id: 1 }] });
      const pen = (type, x, y) => input.send('Input.dispatchMouseEvent', { type, pointerType: 'pen',
        x: overlay.x + x, y: overlay.y + y, button: type === 'mouseMoved' ? 'none' : 'left',
        buttons: type === 'mouseReleased' ? 0 : 1, force: type === 'mouseReleased' ? 0 : 0.6 });
      const read = () => preview.evaluate(() => inkOverlay.strokes.map(stroke => stroke.pts.map(point => point.map(Math.round))));

      await touch('touchStart', 55, 180);
      await touch('touchMove', 74, 189);
      await preview.waitForFunction(() => inkOverlay.strokes[0]?.pts.length > 1);
      await pen('mousePressed', 140, 75);
      await pen('mouseMoved', 192, 89);
      await pen('mouseReleased', 192, 89);
      assert.deepEqual(await read(), [[[140, 75], [192, 89]]]);
      await touch('touchMove', 95, 202);
      await pen('mousePressed', 140, 112);
      await pen('mouseMoved', 185, 126);
      await pen('mouseReleased', 185, 126);
      const written = [[[140, 75], [192, 89]], [[140, 112], [185, 126]]];
      assert.deepEqual(await read(), written);
      await touch('touchEnd');
      await touch('touchStart', 70, 222);
      await touch('touchMove', 111, 234);
      await touch('touchEnd');
      assert.deepEqual(await read(), [...written, [[70, 222], [111, 234]]]);
    } finally {
      await preview.close();
    }
  });

  test('a left-side body resizes from its bottom-left corner and keeps its right edge', async () => {
    const preview = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Left resize grip', nodes: [
          { id: 4137, titleHtml: 'Root', x: 500, y: 250 },
          { id: 4138, parentId: 4137, side: 'left', titleHtml: 'Left note', x: 250, y: 250,
            bodyHtml: '<p>Left body</p>', rolledUp: false, bodyW: 210, bodyH: 120 },
          { id: 4139, parentId: 4137, side: 'right', titleHtml: 'Right note', x: 700, y: 250,
            bodyHtml: '<p>Right body</p>', rolledUp: false, bodyW: 210, bodyH: 120 }
        ] });
        select(nodes[1]);
        panToNodeInstant(nodes[1]);
      });
      const leftBody = preview.locator('.node.selected > .body.open');
      const grip = leftBody.locator(':scope > .resize');
      const rightBody = preview.locator('.node').filter({ hasText: 'Right note' }).locator(':scope > .body.open');
      const [body, handle, right, rightHandle] = await Promise.all([
        leftBody.boundingBox(), grip.boundingBox(), rightBody.boundingBox(), rightBody.locator(':scope > .resize').boundingBox()
      ]);
      assert.ok(Math.abs(handle.x - body.x) <= 3, 'The left resize grip should sit at the left edge');
      assert.ok(Math.abs(handle.y + handle.height - body.y - body.height) <= 3, 'The resize grip should sit at the bottom edge');
      assert.ok(Math.abs(rightHandle.x + rightHandle.width - right.x - right.width) <= 3);

      const geometry = () => preview.evaluate(() => {
        const note = nodes.find(n => n.id === 4138);
        return [note.x + note.bodyW, note.bodyW, note.bodyH];
      });
      const [rightEdge, width, height] = await geometry();
      const x = handle.x + handle.width / 2;
      const y = handle.y + handle.height / 2;
      await preview.mouse.move(x, y);
      await preview.mouse.down();
      await preview.mouse.move(x - 55, y + 25, { steps: 5 });
      await preview.mouse.up();
      assert.deepEqual(await geometry(), [rightEdge, width + 55, height + 25]);

      const resized = await grip.boundingBox();
      await preview.mouse.move(resized.x + resized.width / 2, resized.y + resized.height / 2);
      await preview.mouse.down();
      await preview.mouse.move(resized.x + resized.width / 2 + 200, resized.y + resized.height / 2, { steps: 5 });
      await preview.mouse.up();
      assert.deepEqual(await geometry(), [rightEdge, 100, height + 25]);

      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.deepEqual(await geometry(), [rightEdge, 100, height + 25]);
    } finally {
      await preview.close();
    }
  });

  test('resizing a rolled pill preserves its own width separately from the note body', async () => {
    const preview = await browser.newPage({ viewport: { width: 960, height: 700 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => loadJsonData({ schemaVersion: 2, name: 'Pill width', nodes: [
        { id: 4143, titleHtml: 'Root', x: 680, y: 420 },
        { id: 4144, parentId: 4143, side: 'left', titleHtml: 'Left note', x: 420, y: 420,
          bodyHtml: '<p>Note body</p>', bodyW: 210, bodyH: 132 }
      ] }));
      const selectNote = () => preview.evaluate(() => {
        const note = nodes[1];
        select(note);
        restoreJmmViewport({ zoom: 1, originX: 0, originY: 0, centerX: note.x + 60, centerY: note.y + 60 });
      });
      const grip = preview.getByRole('button', { name: 'Resize pill width' });
      const rollup = preview.locator('.node.selected > .titlebar > .rollup');
      const read = () => preview.evaluate(() => {
        const node = nodes[1];
        return { width: node.el.offsetWidth, right: node.x + node.el.offsetWidth,
          pill: node.pillW ?? null, body: node.bodyW, height: node.bodyH };
      });
      const waitWidth = width => preview.waitForFunction(expected => nodes[1].el.offsetWidth === expected, width);

      assert.equal(await grip.isVisible(), false);
      await selectNote();
      const initial = await read();
      const box = await grip.boundingBox();
      const noteBox = await preview.locator('.node.selected').boundingBox();
      assert.equal(box.x, noteBox.x);
      const touch = await preview.context().newCDPSession(preview);
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: point.x - (320 - initial.width), y: point.y + 18 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await waitWidth(320);
      assert.deepEqual(await read(), { ...initial, width: 320, pill: 320 });

      await rollup.tap();
      await preview.locator('.node.selected > .body.open').waitFor();
      assert.equal(await grip.isVisible(), false);
      assert.equal((await read()).width, 320);
      await rollup.tap();
      await grip.waitFor();
      const saved = await preview.evaluate(() => MindMap.prepareJmmSave().content);
      assert.equal(Object.hasOwn(JSON.parse(saved).nodes[1], 'pillW'), false);
      await preview.reload();
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(data => loadJsonData(JSON.parse(data)), saved);
      await selectNote();
      assert.deepEqual(await read(), { ...initial, width: 320, pill: 320 });

      await grip.press('Home');
      await waitWidth(initial.width);
      assert.deepEqual(await read(), initial);
      await rollup.tap();
      await waitWidth(210);
      await rollup.tap();
      await grip.waitFor();
      await waitWidth(initial.width);
      assert.equal((await read()).pill, null);
    } finally {
      await preview.close();
    }
  });

  test('resizing a note at the bottom keeps panning while the handle stays in view', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 750, height: 470 } });
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => initComplete);
      await mapPage.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Resize at edge', nodes: [
          { id: 4140, titleHtml: 'Root', x: 300, y: 200 },
          { id: 4141, parentId: 4140, titleHtml: 'Resize note', x: 680, y: 690, bodyHtml: '<p>Resizable</p>',
            rolledUp: false, bodyW: 220, bodyH: 140 }
        ] });
        const note = nodes[1];
        select(note);
        panToNodeInstant(note);
        const rect = note.el.querySelector('.resize').getBoundingClientRect();
        const bottom = canvas.getBoundingClientRect().top + canvas.clientHeight;
        canvas.scrollTop -= bottom - rect.bottom - 42;
      });
      const handle = mapPage.locator('.node.selected .resize');
      const box = await handle.boundingBox();
      const before = await mapPage.evaluate(() => [canvas.scrollTop, selected.bodyH]);
      const x = box.x + 12;
      await mapPage.mouse.move(x, box.y + 12);
      await mapPage.mouse.down();
      await mapPage.mouse.move(x, 467, { steps: 4 });
      await mapPage.waitForFunction(top => canvas.scrollTop > top + 45, before[0], { timeout: 5000 });
      await mapPage.mouse.up();
      const after = await mapPage.evaluate(() => [canvas.scrollTop, selected.bodyH]);
      assert.ok(after[0] > before[0] + 45 && after[1] > before[1] + 65);
      const resized = await handle.boundingBox();
      assert.ok(resized.y >= 40 && resized.y + resized.height <= 472);
    } finally {
      await mapPage.close();
    }
  });

  test('resize handles stay clear and respond to touch while annotating', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 700 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const touch = await preview.context().newCDPSession(preview);
      const grip = preview.locator('.node.selected > .body > .resize');
      const hitTarget = (x, y) => preview.evaluate(({ x, y }) => {
        const hit = document.elementFromPoint(x, y);
        return hit?.id || hit?.className;
      }, { x, y });
      const draw = async () => {
        const box = await preview.locator('#inkOverlay').boundingBox();
        await preview.mouse.move(box.x + 25, box.y + 35);
        await preview.mouse.down();
        await preview.mouse.move(box.x + 85, box.y + 48, { steps: 5 });
        await preview.mouse.up();
      };
      const state = () => preview.evaluate(() => ({
        width: selected.bodyW, height: selected.bodyH,
        annotationActive: editorAnnotating && editingNode === selected,
        strokes: inkOverlay.strokes.map(stroke => stroke.pts)
      }));
      for (const bodyType of ['canvas', 'richtext']) {
        await preview.evaluate(bodyType => {
          loadJsonData({ schemaVersion: 2, name: 'Resize ink', nodes: [
            { id: 4142, titleHtml: 'Root' },
            { id: 4143, parentId: 4142, titleHtml: 'Drawing', bodyType,
              bodyHtml: '<p>Note</p>', rolledUp: false, bodyW: 280, bodyH: 155 }
          ] });
          const note = nodes[1];
          select(note);
          panToNodeInstant(note);
          if (bodyType === 'canvas') startCanvasAnnotation(note);
          else {
            openTiptapEditor(note, 'body');
            setEditorAnnotate(true);
          }
        }, bodyType);
        await draw();
        const before = await state();
        const box = await grip.boundingBox();
        const start = { x: box.x + 9, y: box.y + 9 };
        assert.equal(await hitTarget(start.x, start.y), 'resize', bodyType);
        assert.equal(await hitTarget(box.x - 5, start.y), 'inkOverlay', bodyType);
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
        for (const step of [1, 2, 3]) {
          await touch.send('Input.dispatchTouchEvent', {
            type: 'touchMove', touchPoints: [{ x: start.x + step * 15, y: start.y + step * 12 }]
          });
        }
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await preview.waitForFunction(width => !resizing && selected.bodyW > width + 10, before.width);
        const after = await state();
        assert.ok(after.height > before.height + 10, bodyType);
        assert.equal(after.annotationActive, true, bodyType);
        assert.deepEqual(after.strokes, before.strokes, bodyType);
        const resized = await grip.boundingBox();
        assert.equal(await hitTarget(resized.x + 9, resized.y + 9), 'resize', bodyType);
        await draw();
        assert.equal((await state()).strokes.length, before.strokes.length + 1, bodyType);
      }
    } finally {
      await preview.close();
    }
  });

  test('ink clips inside board frames and rounded title frames', async () => {
    const preview = await browser.newPage({ viewport: { width: 820, height: 650 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Ink frame', nodes: [
          { id: 4145, titleHtml: 'Board', type: 'board', side: 'left', boardW: 285, boardH: 195,
            cloud: { board: true, fill: '#ffffff', border: '#215bcf' } }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        drawClouds();
        MindMap.setMode('annotate');
        MindMap.setTool('pen');
        MindMap.setColor('#ff0000');
        MindMap.setWidth(18);
      });
      const outline = preview.locator('#clouds > path');
      const frame = await outline.boundingBox();
      const x = frame.x + 75, y = frame.y;
      await preview.mouse.move(x, y + 30);
      await preview.mouse.down();
      await preview.mouse.move(x, y - 10, { steps: 8 });
      await preview.mouse.up();
      const stroke = preview.locator('#annLayer g[clip-path] > polyline');
      assert.equal(await stroke.count(), 1);
      const clip = preview.locator('#clip-4145 rect');
      assert.equal(await clip.getAttribute('rx'), '4');
      assert.equal(await clip.getAttribute('width'), '281');
      const frameY = await outline.evaluate(path => {
        const box = path.getBBox();
        return new DOMPoint(box.x, box.y).matrixTransform(path.getScreenCTM()).y;
      });
      const screenshot = await preview.screenshot();
      const colors = await preview.evaluate(async ({ bytes, x, y }) => {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(bytes)], { type: 'image/png' }));
        const sample = document.createElement('canvas');
        sample.width = bitmap.width;
        sample.height = bitmap.height;
        const ctx = sample.getContext('2d');
        ctx.drawImage(bitmap, 0, 0);
        return [0, 8].map(dy => [...ctx.getImageData(Math.round(x), Math.round(y + dy), 1, 1).data]);
      }, { bytes: [...screenshot], x, y: frameY });
      assert.ok(colors[0][2] > colors[0][0], `Frame pixel ${colors[0]}`);
      assert.ok(colors[1][0] > 230 && colors[1][1] < 30, `Ink pixel ${colors[1]}`);
      await preview.evaluate(() => MindMap.setTool('highlighter'));
      await preview.mouse.move(x + 30, y + 30);
      await preview.mouse.down();
      await preview.mouse.move(x + 80, y + 30, { steps: 8 });
      await preview.mouse.up();
      assert.equal(await stroke.count(), 2);
      const highlightOpacity = () => stroke.nth(1).evaluate(el => getComputedStyle(el).fillOpacity);
      assert.equal(await highlightOpacity(), '0.2');
      assert.equal(await stroke.nth(1).getAttribute('fill'), '#fdd835');
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.equal(await stroke.count(), 2);
      assert.equal(await highlightOpacity(), '0.2');
      assert.equal(await clip.getAttribute('width'), '281');

      await preview.evaluate(() => {
        MindMap.setMode('select');
        loadJsonData({ schemaVersion: 2, name: 'Title ink', nodes: [{ id: 4146, titleHtml: 'Rounded title' }] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        openTiptapEditor(nodes[0], 'title');
        setEditorAnnotate(true);
      });
      assert.deepEqual(await preview.locator('.node.selected > .titlebar').evaluate(title => {
        const { left, top, width, height } = title.getBoundingClientRect();
        return [[left + .5, top + height / 2], [left + 2.5, top + 2.5], [left + width / 2, top + height / 2]]
          .map(([x, y]) => document.elementFromPoint(x, y)?.id === 'inkOverlay');
      }), [false, false, true]);
    } finally {
      await preview.close();
    }
  });

  test('resizing a nested note pans its Canvas or scrolls its containing note', async () => {
    const preview = await browser.newPage({ viewport: { width: 740, height: 620 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(6500);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const touch = await preview.context().newCDPSession(preview);
      for (const [bodyType, fullScreen] of [['canvas', false], ['canvas', true], ['richtext', false]]) {
        await preview.evaluate(type => {
          loadJsonData({ schemaVersion: 2, name: 'Resize nested', nodes: [
            { id: 4147, titleHtml: 'Owner', bodyType: type, bodyHtml: '<p>Owner text</p>', rolledUp: false, bodyW: 320, bodyH: 245 },
            { id: 4148, parentId: 4147, inBody: true, isNestedMapRoot: true, titleHtml: 'Child', x: 100, y: 62,
              bodyW: 155, bodyH: 108, rolledUp: false }
          ] });
          select(nodes[1]);
          panToNodeInstant(nodes[0]);
        }, bodyType);
        if (fullScreen) {
          await preview.evaluate(() => select(nodes[0]));
          await preview.locator('#tbMax').tap();
          await preview.locator('#maxOverlay.open').waitFor();
          await preview.evaluate(() => select(nodes[1]));
        }
        const scroll = () => preview.evaluate(() => {
          const owner = nodes[0];
          const host = owner.el.querySelector(':scope > .body > .body-content');
          return {
            outer: [canvas.scrollLeft, canvas.scrollTop],
            inner: owner.bodyType === 'canvas' ? [-(owner.innerPanX || 0), -(owner.innerPanY || 0)] : [host.scrollLeft, host.scrollTop],
            child: [nodes[1].x, nodes[1].y, nodes[1].bodyW, nodes[1].bodyH]
          };
        });
        const before = await scroll();
        const viewport = await preview.locator('.node:has(> .body > .body-canvas) > .body > .body-content').boundingBox();
        const handle = preview.locator('.node.selected > .body > .resize');
        const grip = await handle.boundingBox();
        const x = viewport.x + viewport.width - 4, y = viewport.y + viewport.height - 4;
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: grip.x + 9, y: grip.y + 9 }] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
        await preview.waitForFunction(() => {
          const owner = nodes[0];
          const host = owner.el.querySelector(':scope > .body > .body-content');
          return owner.bodyType === 'canvas' ? owner.innerPanX < -7 && owner.innerPanY < -7 : host.scrollLeft > 7 && host.scrollTop > 7;
        });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        const after = await scroll();
        assert.deepEqual(after.outer, before.outer, bodyType);
        assert.deepEqual(after.child.slice(0, 2), before.child.slice(0, 2), bodyType);
        assert.ok(after.child[2] > before.child[2] && after.child[3] > before.child[3], bodyType);
        assert.ok(after.inner.every(value => value > 7), bodyType);
        const resized = await handle.boundingBox();
        assert.ok(resized.x + 9 <= viewport.x + viewport.width && resized.y + 9 <= viewport.y + viewport.height, bodyType);
      }
    } finally {
      await preview.close();
    }
  });

  test('checked left siblings align as their pill widths grow', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 880, height: 640 } });
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => initComplete);
      await mapPage.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Left siblings', nodes: [
          { id: 4130, titleHtml: 'Root' },
          { id: 4131, parentId: 4130, side: 'left', titleHtml: 'Initial task', checkEnabled: true }
        ] });
        select(nodes[1]);
        addSiblingOfType('normal');
      });
      await mapPage.waitForFunction(() => selected && !selected._justSelected);
      await mapPage.locator('.node.selected .dots').click();
      await mapPage.locator('#menu').getByRole('button', { name: 'Node properties' }).click();
      const properties = mapPage.getByRole('dialog', { name: 'Node properties' });
      await properties.getByRole('tab', { name: 'Tasks' }).click();
      await properties.getByRole('checkbox', { name: 'Enable checkbox' }).check();
      await properties.getByRole('button', { name: 'Apply', exact: true }).click();
      await mapPage.waitForFunction(() => {
        const { el } = selected;
        return el.offsetWidth === parseInt(el.style.width) && !el.getAnimations().some(a => a.playState === 'running');
      });
      const edges = await mapPage.evaluate(() => nodes[0].children.map(n => n.el.getBoundingClientRect().right));
      assert.ok(Math.abs(edges[0] - edges[1]) < 1, `Different right edges: ${edges.join(', ')}`);
    } finally {
      await mapPage.close();
    }
  });

  test('a wrapped left pill fits its title and shrinks when its checkbox is removed', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 760 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Wrapped left task', nodes: [
          { id: 8515, titleHtml: 'Root' },
          { id: 8516, parentId: 8515, side: 'left', titleHtml: 'Task', checkEnabled: true },
          { id: 8517, parentId: 8515, side: 'left', titleHtml: 'Sibling' }
        ] });
        layoutHierarchical(nodes[0]);
        select(nodes[1]);
        panToNodeInstant(nodes[1]);
      });
      const dimensions = () => preview.evaluate(() => {
        const [, task, sibling] = nodes;
        const title = task.el.querySelector('.title');
        const range = document.createRange();
        range.selectNodeContents(title.querySelector('p') || title);
        const lines = [...range.getClientRects()].map(rect => Math.round(rect.width * 64) / 64);
        return {
          width: task.el.offsetWidth, height: task.el.offsetHeight, lines,
          spareWidth: title.offsetWidth - Math.max(...lines),
          rightOffset: task.x + task.el.offsetWidth - (sibling.x + sibling.el.offsetWidth),
          checkbox: task.el.querySelector('.chk').offsetWidth > 0
        };
      });
      const title = preview.locator('.node.selected .title');
      const initial = await dimensions();
      await title.dblclick();
      await title.locator('.ProseMirror').press('Control+a');
      await preview.keyboard.insertText('Tile causes word wrapping');
      const draft = await dimensions();
      await preview.getByRole('button', { name: 'Done', exact: true }).tap();
      const wrapped = await dimensions();
      assert.equal(await title.textContent(), 'Tile causes word wrapping');
      assert.equal(wrapped.lines.length, 2);
      assert.ok(wrapped.height > initial.height);
      assert.ok(wrapped.width < draft.width && wrapped.spareWidth <= 1, JSON.stringify(wrapped));
      assert.equal(wrapped.rightOffset, 0);
      assert.equal(wrapped.checkbox, true);

      await preview.evaluate(() => showNodeSettings(selected));
      const properties = preview.getByRole('dialog', { name: 'Node properties' });
      await properties.getByRole('tab', { name: 'Tasks' }).tap();
      await properties.getByRole('checkbox', { name: 'Enable checkbox' }).uncheck();
      await properties.getByRole('button', { name: 'Apply', exact: true }).tap();
      const unchecked = await dimensions();
      assert.equal(unchecked.checkbox, false);
      assert.ok(unchecked.width < wrapped.width);
      assert.deepEqual(unchecked.lines, wrapped.lines);
      assert.equal(unchecked.rightOffset, 0);
    } finally {
      await preview.close();
    }
  });

  test('adding a checkbox reflows the branch at the final pill size', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 720 } });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8511, titleHtml: 'Root' },
          { id: 8512, parentId: 8511, titleHtml: 'Set up the project' },
          { id: 8513, parentId: 8511, titleHtml: 'Second task' },
          { id: 8514, parentId: 8512, titleHtml: 'Child task' }
        ] });
        select(nodes[1]);
        panToNodeInstant(nodes[1]);
      });
      const geometry = () => preview.evaluate(() => {
        const [, task, sibling, child] = nodes;
        const titlebar = task.el.querySelector(':scope > .titlebar');
        return {
          width: task.el.offsetWidth,
          siblingGap: sibling.y - task.y - task.el.offsetHeight,
          childOffset: child.y + child.el.offsetHeight / 2 - task.y - task.el.offsetHeight / 2,
          foldOffset: task.el.querySelector(':scope > .fold').offsetTop,
          titleHeight: titlebar.offsetHeight
        };
      });
      const apply = async (enabled, progress) => {
        await preview.evaluate(() => showNodeSettings(nodes[1]));
        const properties = preview.getByRole('dialog', { name: 'Node properties' });
        await properties.getByRole('tab', { name: 'Tasks' }).click();
        const checkbox = properties.getByRole('checkbox', { name: 'Enable checkbox' });
        const progressBar = properties.getByRole('checkbox', { name: 'Show as progress bar' });
        if (enabled) await checkbox.check();
        await progressBar.setChecked(progress);
        if (!enabled) await checkbox.uncheck();
        await properties.getByRole('button', { name: 'Apply', exact: true }).click();
        const layout = await geometry();
        assert.equal(layout.siblingGap, 24);
        assert.equal(layout.childOffset, 0);
        assert.ok(Math.abs(layout.foldOffset - (layout.titleHeight - 18) / 2) < 1);
        return layout.width;
      };
      const initialWidth = (await geometry()).width;
      const checkboxWidth = await apply(true, false);
      assert.ok(checkboxWidth > initialWidth);
      assert.ok(await apply(true, true) > checkboxWidth);
      assert.equal(await apply(false, false), initialWidth);
    } finally {
      await preview.close();
    }
  });

  test('dragging empty canvas pans with mouse and touch', async () => {
    for (const touch of [false, true]) {
      const mapPage = await browser.newPage({ viewport: { width: 720, height: 520 }, isMobile: touch, hasTouch: touch });
      try {
        await mapPage.goto(MAP_URL);
        await mapPage.waitForFunction(() => initComplete);
        await mapPage.evaluate(() => {
          loadJsonData({
            schemaVersion: 2,
            name: 'Canvas drag',
            nodes: [
              { id: 4160, titleHtml: 'Root', x: 400, y: 400 },
              { id: 4161, titleHtml: 'Floating note', x: 850, y: 780, isFloatingRoot: true },
              { id: 4162, titleHtml: 'Distant note', x: 1700, y: 1300, isFloatingRoot: true }
            ]
          });
          restoreJmmViewport({ zoom: 1.4, originX: 400, originY: 400, centerX: 850, centerY: 650 });
          select(nodes[0]);
        });
        const read = () => mapPage.evaluate(() => ({
          left: canvas.scrollLeft, top: canvas.scrollTop, zoom: pinchScale, selection: selected?.id ?? null,
          positions: nodes.map(n => [n.x, n.y])
        }));
        const point = { x: 210, y: 320 };
        const isBlank = () => mapPage.evaluate(({ x, y }) => [canvas, content].includes(document.elementFromPoint(x, y)), point);
        assert.ok(await isBlank());
        const before = await read();
        const end = { x: point.x - 80, y: point.y - 60 };
        if (touch) {
          const session = await mapPage.context().newCDPSession(mapPage);
          await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
          await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [end] });
          await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        } else {
          await mapPage.mouse.move(point.x, point.y);
          await mapPage.mouse.down();
          await mapPage.mouse.move(end.x, end.y, { steps: 4 });
          await mapPage.mouse.up();
        }
        assert.deepEqual(await read(), { ...before, left: before.left + 80, top: before.top + 60 });
        assert.ok(await isBlank());
        if (touch) await mapPage.touchscreen.tap(point.x, point.y);
        else await mapPage.mouse.click(point.x, point.y);
        assert.equal((await read()).selection, null);

        if (!touch) {
          await mapPage.evaluate(() => panToNodeInstant(nodes.find(n => n.id === 4161)));
          const title = mapPage.locator('.title').filter({ hasText: 'Floating note' });
          const box = await title.boundingBox();
          const beforeNodeDrag = await read();
          await mapPage.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await mapPage.mouse.down();
          await mapPage.mouse.move(box.x + box.width / 2 + 42, box.y + box.height / 2 + 28, { steps: 4 });
          await mapPage.mouse.up();
          const afterNodeDrag = await read();
          assert.equal(afterNodeDrag.left, beforeNodeDrag.left);
          assert.equal(afterNodeDrag.top, beforeNodeDrag.top);
          assert.deepEqual(afterNodeDrag.positions[1], [beforeNodeDrag.positions[1][0] + 30, beforeNodeDrag.positions[1][1] + 20]);
        }
      } finally {
        await mapPage.close();
      }
    }
  });

  test('panning reaches a floating branch moved left of the root', async () => {
    for (const touch of [false, true]) {
      const mapPage = await browser.newPage({ viewport: { width: 820, height: 620 }, isMobile: touch, hasTouch: touch });
      try {
        await mapPage.goto(MAP_URL);
        await mapPage.waitForFunction(() => initComplete);
        await mapPage.evaluate(zoom => {
          loadJsonData({ schemaVersion: 2, name: 'Left branch', nodes: [
            { id: 4180, titleHtml: 'Root', x: 240, y: 350 },
            { id: 4181, titleHtml: 'Floating branch', x: 590, y: 400 },
            { id: 4182, parentId: 4181, titleHtml: 'Child', x: 455, y: 400, side: 'left' },
            { id: 4183, parentId: 4182, titleHtml: 'Far descendant', x: 320, y: 400, side: 'left' }
          ] });
          restoreJmmViewport({ zoom, originX: 240, originY: 350, centerX: 500, centerY: 450 });
        }, touch ? 1.4 : 1);
        const session = touch && await mapPage.context().newCDPSession(mapPage);
        const drag = async (start, end) => {
          if (touch) {
            await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
            await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [end] });
            await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          } else {
            await mapPage.mouse.move(start.x, start.y);
            await mapPage.mouse.down();
            await mapPage.mouse.move(end.x, end.y, { steps: 4 });
            await mapPage.mouse.up();
          }
        };
        const read = () => mapPage.evaluate(() => {
          const root = nodes[0].el.getBoundingClientRect();
          const far = nodes[3].el.getBoundingClientRect();
          return { root: [root.left, root.top], far: [far.left, far.right], width: canvas.clientWidth,
            positions: nodes.map(n => [n.x, n.y]) };
        });
        const box = await mapPage.locator('.title').getByText('Floating branch', { exact: true }).boundingBox();
        const start = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
        const before = await read();
        await drag(start, { x: 65, y: start.y });
        const dropped = await read();
        assert.ok(dropped.positions[1][0] < dropped.positions[0][0]);
        assert.ok(dropped.far[0] < 0);
        assert.ok(dropped.root.every((coordinate, axis) => Math.abs(coordinate - before.root[axis]) <= 1));

        const blank = { x: 100, y: 480 };
        assert.ok(await mapPage.evaluate(({ x, y }) =>
          [canvas, content, edgesSvg].includes(document.elementFromPoint(x, y)), blank));
        await drag(blank, { x: 620, y: blank.y });
        const panned = await read();
        assert.ok(panned.far[0] >= 0 && panned.far[1] <= panned.width,
          `The leftmost descendant should be visible after panning, got ${panned.far}`);
        assert.deepEqual(panned.positions, dropped.positions);
      } finally {
        await mapPage.close();
      }
    }
  });

  test('dragging the main root moves its branch with mouse and touch while the canvas stays put', async () => {
    for (const touch of [false, true]) {
      const mapPage = await browser.newPage({ viewport: { width: 820, height: 620 }, isMobile: touch, hasTouch: touch });
      try {
        await mapPage.goto(MAP_URL);
        await mapPage.waitForFunction(() => initComplete);
        await mapPage.evaluate(() => {
          loadJsonData({ schemaVersion: 2, name: 'Drag main branch', nodes: [
            { id: 4190, titleHtml: 'Main root', x: 400, y: 400, rolledUp: false, bodyW: 240, bodyH: 145, bodyHtml: '<p>Root note</p>' },
            { id: 4191, parentId: 4190, titleHtml: 'Branch child', x: 680, y: 425 },
            { id: 4192, parentId: 4190, titleHtml: 'Nested box', x: 20, y: 60, inBody: true, isNestedMapRoot: true },
            { id: 4193, titleHtml: 'Independent root', x: 1200, y: 950 }
          ] });
          restoreJmmViewport({ zoom: 1.4, originX: 400, originY: 400, centerX: 580, centerY: 480 });
          select(nodes[0]);
        });
        const read = () => mapPage.evaluate(() => ({
          scroll: [canvas.scrollLeft, canvas.scrollTop], zoom: pinchScale, positions: nodes.map(n => [n.x, n.y])
        }));
        const title = mapPage.locator('.title').getByText('Main root', { exact: true });
        const box = await title.boundingBox();
        const start = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
        const end = { x: start.x - 56, y: start.y - 42 };
        const before = await read();
        if (touch) {
          const session = await mapPage.context().newCDPSession(mapPage);
          await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
          await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [end] });
          await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        } else {
          await mapPage.mouse.move(start.x, start.y);
          await mapPage.mouse.down();
          await mapPage.mouse.move(end.x, end.y, { steps: 4 });
          await mapPage.mouse.up();
        }
        const after = await read();
        assert.deepEqual(after.scroll, before.scroll);
        assert.equal(after.zoom, before.zoom);
        assert.deepEqual(after.positions, before.positions.map(([x, y], i) => i < 2 ? [x - 40, y - 30] : [x, y]));

        await mapPage.evaluate(() => layoutHierarchical(nodes[0]));
        const reflowed = await read();
        assert.deepEqual(reflowed.positions[0], after.positions[0]);
        assert.deepEqual(reflowed.positions.slice(2), after.positions.slice(2));
      } finally {
        await mapPage.close();
      }
    }
  });

  test('scroll wheel zooms at the pointer and scrollable notes still scroll', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 720, height: 520 } });
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => initComplete);
      await mapPage.evaluate(() => {
        loadJsonData({
          schemaVersion: 2,
          name: 'Wheel zoom',
          nodes: [
            { id: 4170, titleHtml: 'Root', x: 400, y: 400 },
            { id: 4171, parentId: 4170, titleHtml: 'Scroll note', x: 600, y: 400, rolledUp: false,
              bodyW: 220, bodyH: 110, bodyHtml: '<p>Scrollable note content</p>'.repeat(25) },
            { id: 4172, parentId: 4170, titleHtml: 'Distant note', x: 1500, y: 1200 }
          ]
        });
        select(nodes[0]);
      });
      const pointer = { x: 245, y: 270 };
      const read = () => mapPage.evaluate(({ x, y }) => {
        const rect = content.getBoundingClientRect();
        return { zoom: pinchScale, selection: selected?.id, x: (x - rect.left) / pinchScale,
          y: (y - rect.top) / pinchScale };
      }, pointer);
      const before = await read();
      await mapPage.mouse.move(pointer.x, pointer.y);
      await mapPage.mouse.wheel(0, -100);
      await mapPage.waitForFunction(zoom => pinchScale > zoom, before.zoom);
      const zoomedIn = await read();
      assert.equal(zoomedIn.selection, before.selection);
      assert.ok(Math.abs(zoomedIn.x - before.x) < 1 && Math.abs(zoomedIn.y - before.y) < 1);
      await mapPage.mouse.wheel(0, 200);
      await mapPage.waitForFunction(zoom => pinchScale < zoom, before.zoom);
      const zoomedOut = await read();
      assert.ok(Math.abs(zoomedOut.x - before.x) < 2 && Math.abs(zoomedOut.y - before.y) < 2);

      const savedView = await mapPage.evaluate(() => readJmmViewport());
      await mapPage.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.equal((await read()).zoom, savedView.zoom);

      await mapPage.evaluate(() => {
        const note = nodes.find(n => n.id === 4171);
        select(note);
        panToNodeInstant(note);
      });
      const preview = mapPage.locator('.node').filter({ hasText: 'Scroll note' }).locator('.live-preview');
      const box = await preview.boundingBox();
      await mapPage.mouse.move(box.x + 20, box.y + 20);
      await mapPage.mouse.wheel(0, 60);
      await mapPage.waitForFunction(() => nodes.find(n => n.id === 4171).el.querySelector('.live-preview').scrollTop > 0, null, { timeout: 5000 });
      assert.equal((await read()).zoom, savedView.zoom);
    } finally {
      await mapPage.close();
    }
  });

  test('successive map pinches keep the map point under the two fingers', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 760 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Pinch test', nodes: [
          { id: 4290, titleHtml: 'Root', x: 250, y: 250 },
          { id: 4291, parentId: 4290, titleHtml: 'Far branch', x: 1300, y: 1300 }
        ] });
        restoreJmmViewport({ zoom: 1, originX: 0, originY: 0, centerX: 625, centerY: 570 });
      });
      const touch = await preview.context().newCDPSession(preview);
      const send = (type, touchPoints) => touch.send('Input.dispatchTouchEvent', { type, touchPoints });
      const fingers = ([x, y], gap) => [{ x: x - gap, y, id: 0 }, { x: x + gap, y, id: 1 }];
      const read = ([x, y]) => preview.evaluate(([x, y]) => {
        const rect = content.getBoundingClientRect();
        return { zoom: pinchScale, x: (x - rect.left) / pinchScale, y: (y - rect.top) / pinchScale };
      }, [x, y]);
      const gestures = [
        { from: [205, 320], to: [205, 320], initialGap: 50, finalGap: 75, zoom: 1.5 },
        { from: [142, 486], to: [142, 486], initialGap: 60, finalGap: 90, zoom: 2.25 },
        { from: [239, 230], to: [203, 195], initialGap: 76, finalGap: 38, zoom: 1.125 }
      ];
      for (const { from, to, initialGap, finalGap, zoom } of gestures) {
        const before = await read(from);
        const start = fingers(from, initialGap);
        await send('touchStart', [start[0]]);
        await send('touchStart', start);
        assert.deepEqual(await read(from), before);
        await send('touchMove', fingers(to, finalGap));
        await send('touchEnd', []);
        const after = await read(to);
        assert.equal(after.zoom, zoom);
        assert.ok(Math.abs(after.x - before.x) * zoom <= 1 && Math.abs(after.y - before.y) * zoom <= 1,
          `Pinching moved the map point from ${JSON.stringify(before)} to ${JSON.stringify(after)}`);
      }
    } finally {
      await preview.close();
    }
  });

  test('Center map in the global popup centers the root at 100% zoom', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 760 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Center map test', nodes: [
          { id: 4292, titleHtml: 'Root', x: 200, y: 220 },
          { id: 4293, parentId: 4292, titleHtml: 'Folded branch', x: 400, y: 430, folded: true },
          { id: 4294, parentId: 4293, titleHtml: 'Hidden node', x: 2000, y: 1800 }
        ] });
      });
      const touch = await preview.context().newCDPSession(preview);
      const command = preview.getByRole('button', { name: 'Center map', exact: true });
      const point = { x: 75, y: 120 };
      for (const useTouch of [false, true]) {
        const before = await preview.evaluate(zoom => {
          restoreJmmViewport({ zoom, originX: 400, originY: 350, centerX: 850, centerY: 800 });
          return nodes.map(({ id, x, y, folded }) => ({ id, x, y, folded }));
        }, useTouch ? 0.6 : 1.4);
        if (useTouch) {
          await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
          await command.waitFor();
          await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await command.tap();
        } else {
          await preview.mouse.click(point.x, point.y, { button: 'right' });
          await command.click();
        }
        const { zoom, deltaX, deltaY, positions } = await preview.evaluate(() => {
          const root = nodes[0].el.getBoundingClientRect();
          const viewport = canvas.getBoundingClientRect();
          return {
            zoom: pinchScale,
            deltaX: root.left + root.width / 2 - viewport.left - canvas.clientWidth / 2,
            deltaY: root.top + root.height / 2 - viewport.top - canvas.clientHeight / 2,
            positions: nodes.map(({ id, x, y, folded }) => ({ id, x, y, folded }))
          };
        });
        assert.equal(zoom, 1);
        assert.ok(Math.abs(deltaX) <= 1 && Math.abs(deltaY) <= 1, JSON.stringify({ deltaX, deltaY }));
        assert.deepEqual(positions, before);
        assert.equal(await command.count(), 0);
      }
    } finally {
      await preview.close();
    }
  });

  test('the minimap viewport follows wheel zoom, touch pinch and minimap drag', async () => {
    const preview = await browser.newPage({ viewport: { width: 720, height: 560 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Minimap zoom', nodes: [
          { id: 4280, titleHtml: 'Root', x: 200, y: 200 },
          { id: 4281, parentId: 4280, titleHtml: 'Distant note', x: 1900, y: 1450 }
        ] });
        restoreJmmViewport({ zoom: 1, originX: 0, originY: 0, centerX: 1000, centerY: 800 });
        const ctx = document.getElementById('minimapCanvas').getContext('2d');
        const strokeRect = ctx.strokeRect.bind(ctx);
        ctx.strokeRect = (...rect) => {
          ctx.viewportRect = rect;
          strokeRect(...rect);
        };
      });
      await preview.getByRole('button', { name: 'Minimap', exact: true }).tap();
      const read = () => preview.evaluate(() => {
        const minimap = document.getElementById('minimapCanvas');
        const map = content.getBoundingClientRect();
        const bounds = nodeMapBounds();
        const view = canvas.getBoundingClientRect();
        const mapWidth = (bounds.maxX - bounds.minX) * pinchScale;
        const mapHeight = (bounds.maxY - bounds.minY) * pinchScale;
        const fit = Math.min((minimap.width - 8) / mapWidth, (minimap.height - 8) / mapHeight);
        return {
          zoom: pinchScale,
          box: minimap.getContext('2d').viewportRect,
          expected: [
            (minimap.width - mapWidth * fit) / 2 + (view.left - map.left - bounds.minX * pinchScale) * fit,
            (minimap.height - mapHeight * fit) / 2 + (view.top - map.top - bounds.minY * pinchScale) * fit,
            canvas.clientWidth * fit,
            canvas.clientHeight * fit
          ]
        };
      });
      const assertMatchesCanvas = ({ box, expected }) => {
        assert.ok(box?.every((value, i) => Math.abs(value - expected[i]) < 0.5), JSON.stringify({ box, expected }));
      };
      const initial = await read();
      assertMatchesCanvas(initial);
      await preview.mouse.move(330, 260);
      await preview.mouse.wheel(0, -200);
      await preview.waitForFunction(() => pinchScale > 1);
      const zoomedIn = await read();
      assertMatchesCanvas(zoomedIn);
      assert.ok(zoomedIn.box[2] < initial.box[2]);

      const touch = await preview.context().newCDPSession(preview);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 230, y: 260 }, { x: 430, y: 260 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 280, y: 260 }, { x: 380, y: 260 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await preview.waitForFunction(() => pinchScale < 1);
      const zoomedOut = await read();
      assertMatchesCanvas(zoomedOut);
      assert.ok(zoomedOut.box[2] > initial.box[2]);

      const minimap = await preview.locator('#minimapCanvas').boundingBox();
      const x = minimap.x + 55, y = minimap.y + 32;
      await preview.mouse.move(x, y);
      await preview.mouse.down();
      await preview.mouse.move(x + 14, y + 10, { steps: 4 });
      await preview.mouse.up();
      const panned = await read();
      assertMatchesCanvas(panned);
      assert.ok(Math.abs(panned.box[0] - zoomedOut.box[0] - 14) < 1);
      assert.ok(Math.abs(panned.box[1] - zoomedOut.box[1] - 10) < 1);
    } finally {
      await preview.close();
    }
  });

  test('minimap dragging respects the map bounds when zoomed out', async () => {
    const preview = await browser.newPage({ viewport: { width: 720, height: 560 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Minimap bounds', nodes: [
          { id: 4282, titleHtml: 'Root', x: 200, y: 200 },
          { id: 4283, parentId: 4282, titleHtml: 'Distant note', x: 1900, y: 1450 },
          { id: 4284, parentId: 4282, titleHtml: 'Folded branch', x: 400, y: 370, folded: true },
          { id: 4285, parentId: 4284, titleHtml: 'Hidden left note', side: 'left', x: -850, y: 370 }
        ] });
        restoreJmmViewport({ zoom: 0.65, originX: 1050, originY: 800, centerX: 900, centerY: 800 });
      });
      await preview.getByRole('button', { name: 'Minimap', exact: true }).tap();
      const drag = async (dx, dy) => {
        const box = await preview.locator('#minimapCanvas').boundingBox();
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        await preview.mouse.move(x, y);
        await preview.mouse.down();
        await preview.mouse.move(x + dx, y + dy, { steps: 4 });
        await preview.mouse.up();
      };
      const read = () => preview.evaluate(() => {
        const view = readJmmViewport();
        const bounds = nodeMapBounds(nodes.filter(node => node.el.isConnected));
        return { ...view, bounds, width: canvas.clientWidth / view.zoom };
      });
      const before = await read();
      assert.equal(before.bounds.minX, 200);
      await drag(-75, 0);
      const left = await read();
      assert.ok(Math.abs(left.centerX - left.width / 2 - left.bounds.minX) * left.zoom <= 1,
        `Viewport left edge ${left.centerX - left.width / 2} should match map left edge ${left.bounds.minX}`);
      assert.equal(left.centerY, before.centerY);

      await drag(75, 0);
      const right = await read();
      assert.ok(Math.abs(right.centerX + right.width / 2 - right.bounds.maxX) * right.zoom <= 1);

      await preview.evaluate(() => {
        const { minX, maxX, minY, maxY } = nodeMapBounds(nodes.filter(node => node.el.isConnected));
        restoreJmmViewport({ zoom: 0.3, originX: 0, originY: 0,
          centerX: (minX + maxX) / 2 + 240, centerY: (minY + maxY) / 2 + 250 });
      });
      await drag(-60, 25);
      const fit = await read();
      assert.ok(Math.abs(fit.centerX - (fit.bounds.minX + fit.bounds.maxX) / 2) * fit.zoom <= 1);
      assert.ok(Math.abs(fit.centerY - (fit.bounds.minY + fit.bounds.maxY) / 2) * fit.zoom <= 1);
    } finally {
      await preview.close();
    }
  });

  test('Tab selects the new child in the current shadow branch at zoom', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true });
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => initComplete);
      const shadowParentId = await mapPage.evaluate(() => {
        loadJsonData({
          schemaVersion: 2,
          name: 'Query shadows',
          nodes: [
            { id: 4050, titleHtml: 'Root' },
            { id: 4051, parentId: 4050, titleHtml: 'Review report', context: 'work' },
            { id: 4052, parentId: 4051, titleHtml: 'Description' },
            { id: 4053, parentId: 4050, titleHtml: 'Query: work tasks', side: 'left', query: 'context:work', shadowView: true }
          ]
        });
        const parent = nodes.find(n => n._isShadow && n._sourceId === 4052);
        restoreJmmViewport({
          zoom: 1.5, originX: parent.x, originY: parent.y,
          centerX: parent.x + nodeW(parent) / 2, centerY: parent.y + nodeH(parent) / 2
        });
        selectAndPan(parent);
        return parent.id;
      });
      await mapPage.keyboard.press('Tab');
      const inserted = await mapPage.evaluate(() => ({
        id: selected.id, parent: selected.parent?.id, source: selected._source?.id,
        sourceParent: selected._source?.parent?.id, side: selected.side
      }));
      assert.equal(inserted.parent, shadowParentId);
      assert.equal(inserted.sourceParent, 4052);
      assert.equal(inserted.side, 'left');
      await mapPage.waitForFunction(id => {
        if (selected?.id !== id) return false;
        const elements = [selected.el.querySelector('.titlebar'), document.getElementById('btnAddChild'),
          document.getElementById('btnAddSibling')];
        const viewport = canvas.getBoundingClientRect();
        return elements.map(el => el.getBoundingClientRect()).every(rect => rect.width && rect.height
          && rect.left >= viewport.left && rect.right <= viewport.left + canvas.clientWidth
          && rect.top >= viewport.top && rect.bottom <= viewport.top + canvas.clientHeight);
      }, inserted.id);
      assert.equal(await mapPage.evaluate(() => pinchScale), 1.5);
      await mapPage.keyboard.press('Control+z');
      assert.equal(await mapPage.evaluate(() => selected.id), shadowParentId);
      assert.equal(await mapPage.evaluate(ids => nodes.some(n => ids.includes(n.id)), [inserted.id, inserted.source]), false);
      await mapPage.keyboard.press('Control+Shift+z');
      assert.equal(await mapPage.evaluate(() => selected.id), inserted.id);
      await mapPage.keyboard.press('Tab');
      assert.equal(await mapPage.evaluate(() => selected.parent?.id), inserted.id);
    } finally {
      await mapPage.close();
    }
  });

  test('Enter selects the new sibling in the source or the current shadow view', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true });
    const selectNode = id => mapPage.evaluate(id => selectAndPan(nodes.find(n => n.id === id)), id);
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => initComplete);
      const views = await mapPage.evaluate(() => {
        loadJsonData({
          schemaVersion: 2,
          name: 'Sibling selection in query views',
          nodes: [
            { id: 4060, titleHtml: 'Root' },
            { id: 4061, parentId: 4060, titleHtml: 'Review report', context: 'work' },
            { id: 4062, parentId: 4061, titleHtml: 'Description' },
            { id: 4063, parentId: 4061, titleHtml: 'Details' },
            { id: 4064, parentId: 4060, titleHtml: 'Today', side: 'left' },
            { id: 4065, parentId: 4060, titleHtml: 'Left work view', side: 'left', query: 'context:work', shadowView: true },
            { id: 4066, parentId: 4060, titleHtml: 'Right work view', query: 'context:work', shadowView: true },
            { id: 4067, parentId: 4060, titleHtml: 'Sibling template' },
            { id: 4068, parentId: 4060, titleHtml: 'Sibling results', side: 'left', query: 'title:sibling', shadowView: true }
          ]
        });
        return {
          description: nodes.find(n => n._sourceId === 4062 && n.side === 'left').id,
          report: nodes.find(n => n._sourceId === 4061 && n.side === 'left').id,
          template: nodes.find(n => n._sourceId === 4067 && n.parent.id === 4068).id
        };
      });
      await selectNode(4064);
      await mapPage.keyboard.press('Enter');
      assert.deepEqual(await mapPage.evaluate(() => [
        selected.side, selected.parent.children[selected.parent.children.indexOf(selected) - 1].id
      ]), ['left', 4064]);

      await selectNode(views.description);
      await mapPage.evaluate(() => {
        restoreJmmViewport({
          zoom: 1.5, originX: selected.x, originY: selected.y,
          centerX: selected.x + nodeW(selected) / 2, centerY: selected.y + nodeH(selected) / 2
        });
      });
      await mapPage.keyboard.press('Enter');
      const inserted = await mapPage.evaluate(() => {
        const source = selected._source;
        return {
          id: selected.id, sourceId: source.id, side: selected.side,
          sourceOrder: source.parent.children.map(n => n.id),
          mirroredOrders: nodes.filter(n => n._source === source.parent).map(n => ({
            side: n.side, order: n.children.map(child => child._sourceId)
          }))
        };
      });
      assert.equal(inserted.side, 'left');
      assert.deepEqual(inserted.sourceOrder, [4062, inserted.sourceId, 4063]);
      assert.deepEqual(inserted.mirroredOrders, ['left', 'right'].map(side => ({
        side, order: [4062, inserted.sourceId, 4063]
      })));
      await mapPage.waitForFunction(id => {
        if (selected?.id !== id) return false;
        const title = selected.el.querySelector('.titlebar').getBoundingClientRect();
        const viewport = canvas.getBoundingClientRect();
        return title.left >= viewport.left && title.right <= viewport.left + canvas.clientWidth
          && title.top >= viewport.top && title.bottom <= viewport.top + canvas.clientHeight;
      }, inserted.id);
      assert.equal(await mapPage.evaluate(() => pinchScale), 1.5);
      await mapPage.keyboard.press('Control+z');
      assert.equal(await mapPage.evaluate(id => nodes.some(n => n.id === id || n._sourceId === id), inserted.sourceId), false);
      await mapPage.keyboard.press('Control+Shift+z');
      assert.equal(await mapPage.evaluate(() => selected.id), inserted.id);

      await selectNode(views.report);
      await mapPage.keyboard.press('Enter');
      assert.deepEqual(await mapPage.evaluate(() => [
        !!selected._isShadow, selected.parent.id, selected._source?.context,
        selected._source?.parent.children[selected._source.parent.children.indexOf(selected._source) - 1].id
      ]), [true, 4065, 'work', 4061]);

      await selectNode(views.template);
      await mapPage.keyboard.press('Enter');
      const projected = await mapPage.evaluate(() => ({
        view: selected.parent.id, source: selected._source?.id
      }));
      assert.equal(projected.view, 4068);
      assert.ok(projected.source);
      await mapPage.keyboard.press('Control+z');
      assert.equal(await mapPage.evaluate(() => selected.id), 4068);
      await mapPage.keyboard.press('Control+Shift+z');
      assert.equal(await mapPage.evaluate(() => selected._source?.id), projected.source);
    } finally {
      await mapPage.close();
    }
  });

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
  test('the add buttons follow the selection when a branch folds', async () => {
    for (const touch of [false, true]) {
      const preview = await browser.newPage({
        viewport: { width: 900, height: 740 }, isMobile: touch, hasTouch: touch
      });
      try {
        await preview.goto(MAP_URL);
        await preview.evaluate(() => {
          loadJsonData({ schemaVersion: 2, nodes: [
            { id: 8600, titleHtml: 'List', branchLayout: 'list', x: 240, y: 220 },
            { id: 8601, parentId: 8600, titleHtml: 'Fold this branch' },
            { id: 8602, parentId: 8601, titleHtml: 'First child' },
            { id: 8603, parentId: 8601, titleHtml: 'Second child' },
            { id: 8604, parentId: 8600, titleHtml: 'Neighbor' }
          ] });
        });
        const press = locator => locator[touch ? 'tap' : 'click']();
        const pill = label => preview.locator('.title').getByText(label, { exact: true });
        const fold = preview.locator('.node').filter({ has: pill('Fold this branch') }).locator('.fold');
        await press(pill('Neighbor'));
        const before = await preview.evaluate(() => selected.el.getBoundingClientRect().top);
        await press(fold);
        await preview.waitForFunction(top => {
          const pill = selected.el.querySelector('.titlebar').getBoundingClientRect();
          const child = document.getElementById('btnAddChild').getBoundingClientRect();
          const sibling = document.getElementById('btnAddSibling').getBoundingClientRect();
          const moving = selected.el.getAnimations().some(animation => animation.transitionProperty === 'transform');
          return selected.id === 8604 && !moving && pill.top < top - 60
            && child.width > 0 && sibling.width > 0
            && Math.abs(child.top + child.height / 2 - (pill.top + pill.height / 2)) <= 1
            && Math.abs(sibling.top - pill.bottom - 6) <= 1;
        }, before, { timeout: 4000 });

        await press(fold);
        await press(pill('First child'));
        await press(fold);
        const selection = await preview.evaluate(() => ({
          id: selected.id, visible: selected.el.isConnected,
          childMounted: nodes.find(node => node.id === 8602).el.isConnected
        }));
        assert.deepEqual(selection, { id: 8601, visible: true, childMounted: false });
        await preview.locator('#btnAddChild').waitFor();
        await preview.locator('#btnAddSibling').waitFor();
      } finally {
        await preview.close();
      }
    }
  });

  test('deleting a query source moves the add buttons off its removed shadow', async () => {
    const preview = await browser.newPage({ viewport: { width: 950, height: 740 } });
    try {
      await preview.goto(MAP_URL);
      const shadowId = await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8610, titleHtml: 'Root', x: 240, y: 260 },
          { id: 8611, parentId: 8610, titleHtml: 'Query', query: 'context:test', shadowView: true },
          { id: 8612, parentId: 8610, titleHtml: 'Source', context: 'test' }
        ] });
        const shadow = nodes.find(node => node._isShadow);
        select(shadow);
        return shadow.id;
      });
      const selectionId = () => preview.evaluate(() => selected?.id ?? null);
      assert.equal(await selectionId(), shadowId);
      await preview.locator('#btnAddChild').waitFor();
      await preview.evaluate(() => deleteNodeWithUndo(nodes.find(node => node.id === 8612)));
      assert.equal(await selectionId(), 8611);
      assert.equal(await preview.evaluate(id => nodes.some(node => node.id === id), shadowId), false);
      await preview.waitForFunction(() => {
        const pill = selected.el.querySelector('.titlebar').getBoundingClientRect();
        const child = document.getElementById('btnAddChild').getBoundingClientRect();
        const sibling = document.getElementById('btnAddSibling').getBoundingClientRect();
        return child.width > 0 && sibling.width > 0
          && Math.abs(child.top + child.height / 2 - (pill.top + pill.height / 2)) <= 1
          && Math.abs(sibling.top - pill.bottom - 6) <= 1;
      });
      await preview.evaluate(() => deleteNodeWithUndo(nodes[0]));
      assert.equal(await selectionId(), null);
      assert.equal(await preview.locator('#btnAddChild').isHidden(), true);
      assert.equal(await preview.locator('#btnAddSibling').isHidden(), true);
    } finally {
      await preview.close();
    }
  });
  test('selected node has white border', async () => {
    await page.click('.node');
    const border = await page.$eval('.node.selected', el => getComputedStyle(el).borderColor);
    if (!border.includes('255')) throw new Error('not white: ' + border);
  });

  // === Add Child/Sibling ===
  test('new nodes inherit their creator settings and replace the default title on first edit', async () => {
    const preview = await browser.newPage({ viewport: { width: 1050, height: 800 } });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8520, titleHtml: 'Parent', pillShape: 'ellipse', frameShadow: true, layoutMode: 'absolute',
            background: { type: 'color', color: '#dfedff' }, cloud: { shape: 'rect', border: '#3949ab' },
            checkEnabled: true, checked: true, dueDate: '2035-06-15', context: 'work', tags: ['review'],
            name: 'parentData', tableSchema: [{ name: 'value', type: 'number' }], bodyHtml: '<p>Parent text</p>' },
          { id: 8521, parentId: 8520, titleHtml: 'Sibling template', side: 'left', pillShape: 'underline',
            background: { type: 'color', color: '#fff3db' }, checkEnabled: true, checkProgress: true,
            context: 'home', tags: ['planning'], name: 'siblingData', progress: 0.75 },
          { id: 8522, parentId: 8520, titleHtml: 'New node' }
        ] });
        selectAndPan(nodes[0]);
      });
      await preview.keyboard.press('Tab');
      const inherited = id => preview.evaluate(id => {
        const creator = nodes.find(node => node.id === id);
        const child = selected;
        const appearance = ['pillShape', 'titleHidden', 'frameShadow', 'background', 'cloud'];
        const tasks = ['checkEnabled', 'checkProgress', 'checkSummary', 'dueDate', 'context', 'tags'];
        const comparable = value => value == null || value === false ? null : value;
        return {
          settings: [...appearance, 'layoutMode', ...tasks].every(key =>
            JSON.stringify(comparable(child[key])) === JSON.stringify(comparable(creator[key]))),
          independent: ['background', 'cloud', 'tags'].every(key => !creator[key] || child[key] !== creator[key]),
          data: [child.name, child.bodyHtml, child.tableSchema ?? null, child.query ?? null],
          completion: [!!child.checked, child._progress || 0]
        };
      }, id);
      assert.deepEqual(await inherited(8520), {
        settings: true, independent: true, data: ['', '', null, null], completion: [false, 0]
      });
      const title = preview.locator('.node.selected > .titlebar > .title');
      const editor = title.locator('.ProseMirror[contenteditable="true"]');
      const done = preview.getByRole('button', { name: 'Done', exact: true });
      await title.dblclick();
      await preview.waitForFunction(() => window.getSelection().toString() === 'New node');
      await preview.keyboard.insertText('Child notes');
      await done.click();
      assert.equal(await preview.evaluate(() => noteText(selected.titleHtml)), 'Child notes');
      await title.dblclick();
      await editor.waitFor();
      assert.equal(await preview.evaluate(() => window.getSelection().toString()), '');
      await done.click();

      await preview.evaluate(() => selectAndPan(nodes.find(node => node.id === 8521)));
      await preview.keyboard.press('Enter');
      assert.deepEqual(await inherited(8521), {
        settings: true, independent: true, data: ['', '', null, null], completion: [false, 0]
      });
      const newId = await preview.evaluate(() => {
        const id = selected.id;
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        selectAndPan(nodes.find(node => node.id === id));
        return id;
      });
      await preview.keyboard.type('Next task');
      await done.click();
      assert.equal(await title.textContent(), 'Next task');
      assert.equal(await preview.evaluate(id => nodes.find(node => node.id === id).titlePlaceholder, newId), undefined);

      await preview.evaluate(() => selectAndPan(nodes.find(node => node.id === 8522)));
      await title.dblclick();
      await editor.waitFor();
      assert.equal(await preview.evaluate(() => window.getSelection().toString()), '');
    } finally {
      await preview.close();
    }
  });

  test('branch layouts inherit through descendants until a node overrides or matches its parent', async () => {
    const preview = await browser.newPage({ viewport: { width: 1200, height: 860 } });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8540, titleHtml: 'Root', x: 600, y: 420 },
          { id: 8541, parentId: 8540, titleHtml: 'Right', side: 'right' },
          { id: 8542, parentId: 8540, titleHtml: 'Left', side: 'left' },
          { id: 8543, parentId: 8541, titleHtml: 'Grandchild' },
          { id: 8544, parentId: 8541, titleHtml: 'Other grandchild' },
          { id: 8545, parentId: 8543, titleHtml: 'Leaf' }
        ] });
      });
      const setLayout = async (id, value, action = 'Apply') => {
        await preview.evaluate(id => showNodeSettings(nodes.find(node => node.id === id)), id);
        const properties = preview.getByRole('dialog', { name: 'Node properties' });
        await properties.getByRole('tab', { name: 'Layout' }).click();
        await properties.getByRole('combobox', { name: 'Branch layout' }).selectOption(value);
        await properties.getByRole('button', { name: action, exact: true }).click();
      };
      const boxes = () => preview.evaluate(() => nodes.map(node => ({
        id: node.id, x: node.x, y: node.y, mode: branchLayoutFor(node)
      })).sort((a, b) => a.id - b.id));
      const offsets = async () => {
        const [root, right, left] = await boxes();
        return [right, left].map(child => [child.x - root.x, child.y - root.y]);
      };
      const [root, right, left] = await boxes();
      assert.ok(left.x < root.x && right.x > root.x);
      await setLayout(8540, 'top-down', 'Apply and reflow');
      const hierarchy = await boxes();
      assert.ok(hierarchy.slice(1).every(node => node.y > hierarchy[0].y && node.mode === 'top-down'));
      assert.equal(hierarchy[1].y, hierarchy[2].y);
      assert.notEqual(hierarchy[1].x, hierarchy[2].x);

      await preview.evaluate(() => selectAndPan(nodes.find(node => node.id === 8541)));
      const bar = preview.locator('.node.selected > .titlebar');
      await preview.waitForFunction(() => !selected.el.getAnimations().some(animation => animation.playState === 'running'));
      const start = await bar.boundingBox();
      await preview.mouse.move(start.x + 25, start.y + 16);
      await preview.mouse.down();
      await preview.mouse.move(start.x + 55, start.y + 30, { steps: 5 });
      await preview.mouse.up();
      assert.deepEqual(await boxes(), hierarchy);

      await setLayout(8543, 'list');
      await setLayout(8540, 'vertical');
      const vertical = await boxes();
      assert.ok(vertical[1].y > vertical[0].y && vertical[2].y < vertical[0].y);
      assert.deepEqual(vertical.map(node => node.mode), ['vertical', 'vertical', 'vertical', 'list', 'vertical', 'list']);
      assert.equal(vertical[5].x - vertical[3].x, 22);

      const expectedOffsets = await offsets();
      await setLayout(8540, 'absolute');
      assert.deepEqual(await offsets(), expectedOffsets);
      assert.equal((await boxes())[3].mode, 'list');
      await preview.evaluate(() => selectAndPan(nodes.find(node => node.id === 8541)));
      await preview.waitForFunction(() => !selected.el.getAnimations().some(animation => animation.playState === 'running'));
      const drag = await bar.boundingBox();
      await preview.mouse.move(drag.x + 25, drag.y + 16);
      await preview.mouse.down();
      await preview.mouse.move(drag.x + 95, drag.y + 51, { steps: 5 });
      await preview.mouse.up();
      const dragged = await offsets();
      assert.deepEqual(dragged[0], [expectedOffsets[0][0] + 70, expectedOffsets[0][1] + 35]);
      await setLayout(8543, '');
      assert.ok((await boxes()).every(node => node.mode === 'absolute'));
      await preview.evaluate(() => select(nodes.find(node => node.id === 8540)));
      await preview.keyboard.press('Tab');
      assert.deepEqual(await preview.evaluate(() => [selected.branchLayout, branchLayoutFor(selected)]), [undefined, 'absolute']);

      const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      assert.equal(saved.nodes.find(node => node.id === 8540).branchLayout, 'absolute');
      assert.equal(saved.nodes.find(node => node.id === 8543).branchLayout, undefined);
      await preview.evaluate(map => loadJsonData(map), saved);
      assert.deepEqual(await offsets(), dragged);
      await setLayout(8540, 'list');
      const list = await boxes();
      assert.ok(list[2].y > list[1].y);
      assert.equal(list[1].x, list[2].x);
      await setLayout(8540, 'horizontal');
      const horizontal = await boxes();
      assert.ok(horizontal[2].x < horizontal[0].x && horizontal[1].x > horizontal[0].x);
    } finally {
      await preview.close();
    }
  });

  test('rolling a list node reflows the next node even when the pill width stays the same', async () => {
    const preview = await browser.newPage({ viewport: { width: 820, height: 680 } });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8550, titleHtml: 'List', branchLayout: 'list' },
          { id: 8551, parentId: 8550, titleHtml: 'A', bodyHtml: '<p>Note</p>', rolledUp: false, bodyW: 100, bodyH: 180 },
          { id: 8552, parentId: 8550, titleHtml: 'B' }
        ] });
        selectAndPan(nodes[1]);
      });
      const geometry = () => preview.evaluate(() => {
        const [first, next] = nodes[0].children;
        return { width: first.el.offsetWidth, height: first.el.offsetHeight, spacing: next.y - first.y };
      });
      const open = await geometry();
      assert.equal(open.spacing, open.height + 24);
      await preview.locator('.node.selected > .titlebar > .rollup').click();
      await preview.waitForFunction(() => {
        const [first, next] = nodes[0].children;
        return first.el.classList.contains('rolled') && next.y - first.y === first.el.offsetHeight + 24;
      });
      const rolled = await geometry();
      assert.equal(rolled.width, open.width);
      assert.ok(rolled.spacing < open.spacing);
      await preview.locator('.node.selected > .titlebar > .rollup').click();
      await preview.waitForFunction(spacing => nodes[2].y - nodes[1].y === spacing, open.spacing);
      assert.deepEqual(await geometry(), open);
    } finally {
      await preview.close();
    }
  });

  test('list layout aligns mixed branches by their leftmost edge', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 720 } });
    try {
      await preview.goto(MAP_URL);
      const positions = await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8570, titleHtml: 'List', branchLayout: 'list', x: 300, y: 200 },
          { id: 8571, parentId: 8570, titleHtml: 'First item' },
          { id: 8572, parentId: 8570, titleHtml: 'Vertical branch', branchLayout: 'vertical' },
          { id: 8573, parentId: 8572, titleHtml: 'Left column' },
          { id: 8574, parentId: 8572, titleHtml: 'Right column' },
          { id: 8575, parentId: 8570, titleHtml: 'Horizontal branch', branchLayout: 'horizontal' },
          { id: 8576, parentId: 8575, titleHtml: 'Left child', side: 'left' },
          { id: 8577, parentId: 8570, titleHtml: 'Last item' }
        ] });
        return nodes.map(node => ({ x: node.x, y: node.y, bottom: node.y + node.el.offsetHeight }));
      });
      const [list, first, vertical, leftColumn, rightColumn, horizontal, leftChild, last] = positions;
      assert.equal(first.x, list.x + 22);
      assert.equal(Math.min(vertical.x, leftColumn.x, rightColumn.x), first.x);
      assert.equal(Math.min(horizontal.x, leftChild.x), first.x);
      assert.equal(last.x, first.x);
      assert.ok(vertical.x > first.x && horizontal.x > first.x);
      assert.ok(vertical.y > first.bottom && horizontal.y > Math.max(leftColumn.bottom, rightColumn.bottom));
      assert.ok(last.y > Math.max(horizontal.bottom, leftChild.bottom));
    } finally {
      await preview.close();
    }
  });

  test('automatic title fonts follow depth, allow branch overrides and survive JMM import', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 740 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8560, titleHtml: '<strong><span style="font-size: 22px;">Test title</span></strong>', x: 200, y: 300 },
          ...Array.from({ length: 6 }, (_, i) => ({ id: 8561 + i, parentId: 8560 + i, titleHtml: 'Level ' + (i + 1) }))
        ] });
      });
      const properties = preview.getByRole('dialog', { name: 'Node properties' });
      const layout = async id => {
        await preview.evaluate(id => showNodeSettings(nodes.find(node => node.id === id)), id);
        await properties.getByRole('tab', { name: 'Layout' }).tap();
      };
      const mode = properties.getByRole('combobox', { name: 'Font sizing' });
      const apply = () => properties.getByRole('button', { name: 'Apply', exact: true }).tap();
      const styles = () => preview.evaluate(() => nodes.map(node => {
        const title = node.el.querySelector('.title');
        const style = getComputedStyle(title.querySelector('span') || title);
        return [parseFloat(style.fontSize), style.fontFamily];
      }));
      const rootWidth = () => preview.evaluate(() => layoutNodeWidth(nodes[0]));
      const plain = await styles();
      const plainWidth = await rootWidth();
      assert.equal(plain[0][0], 22);
      await layout(8560);
      assert.equal(await mode.inputValue(), 'plain');
      await mode.selectOption('auto');
      const start = properties.getByLabel('Starting size (px)');
      const step = properties.getByLabel('Decrease per level (px)');
      assert.equal(await start.inputValue(), '32');
      assert.equal(await step.inputValue(), '4');
      assert.equal(await properties.getByRole('button', { name: '32 px', exact: true }).getAttribute('aria-pressed'), 'true');
      await properties.getByRole('button', { name: '24 px', exact: true }).tap();
      assert.equal(await start.inputValue(), '24');
      await start.fill('34');
      await step.fill('5');
      const georgia = properties.getByRole('button', { name: 'Georgia', exact: true });
      await georgia.tap();
      assert.equal(await georgia.getAttribute('aria-pressed'), 'true');
      await apply();
      const expected = [34, 29, 24, 19, 15, 15, 15].map(size => [size, 'Georgia, serif']);
      assert.deepEqual(await styles(), expected);
      assert.ok(await rootWidth() > plainWidth);

      await layout(8562);
      assert.equal(await mode.inputValue(), '');
      await mode.selectOption('plain');
      await apply();
      assert.deepEqual(await styles(), [...expected.slice(0, 2), ...plain.slice(2)]);
      await layout(8562);
      await mode.selectOption('');
      await apply();
      assert.deepEqual(await styles(), expected);

      await preview.evaluate(() => {
        MindMap.prepareNativeJmm();
        const archive = MindMap.readNativeExportChunk(0);
        MindMap.clearNativeExport();
        MindMap.beginNativeJmm();
        MindMap.appendNativeJmmChunk(archive);
        MindMap.stageNativeJmm('Automatic title fonts.jmm');
        if (!MindMap.openNativeJmm(null).opened) throw new Error('JMM did not reopen');
        selectAndPan(nodes[0]);
      });
      assert.deepEqual(await styles(), expected);
      await preview.locator('.title').getByText('Test title', { exact: true }).dblclick();
      await preview.locator('#styleBtn').tap();
      const fontRow = preview.getByRole('group', { name: 'Font size', exact: true });
      assert.match(await fontRow.locator('.seg-label').innerText(), /34 px/);
      assert.equal(await fontRow.getByRole('button', { name: '18 px' }).isDisabled(), true);
      await preview.getByRole('button', { name: 'Done', exact: true }).tap();
      await layout(8560);
      await mode.selectOption('plain');
      await apply();
      assert.deepEqual(await styles(), plain);
    } finally {
      await preview.close();
    }
  });

  test('new maps have a prominent root and edge taper follows the depth of each branch', async () => {
    const preview = await browser.newPage({ viewport: { width: 1200, height: 860 } });
    try {
      await preview.goto(MAP_URL);
      await preview.locator('#tbBack').click();
      const manager = preview.getByRole('dialog', { name: 'My maps' });
      await manager.getByRole('button', { name: 'New map', exact: true }).click();
      await manager.getByLabel('Map name').fill('Tapered map');
      await manager.getByRole('button', { name: 'Create', exact: true }).click();
      await manager.waitFor({ state: 'hidden' });
      const rootTitle = preview.locator('.node > .titlebar .title strong span').getByText('Tapered map');
      assert.deepEqual(await rootTitle.evaluate(title => {
        const style = getComputedStyle(title);
        return [style.fontSize, style.fontWeight];
      }), ['22px', '700']);
      const { root, first, second } = await preview.evaluate(() => {
        const root = nodes[0];
        addChildOfType('normal', root);
        addChildOfType('normal', root);
        return { root: root.id, first: root.children[0].id, second: root.children[1].id };
      });
      const stroke = (from, to) => preview.locator(`#edges [data-src="${from}"][data-tgt="${to}"][data-implicit]`);
      const width = async (from, to) => Number(await stroke(from, to).getAttribute('stroke-width'));
      assert.equal(await width(root, first), 4);
      assert.equal(await width(root, second), 4);
      assert.equal(await stroke(root, first).getAttribute('stroke'), 'transparent');

      const grandchild = await preview.evaluate(id => {
        addChildOfType('normal', nodes.find(node => node.id === id));
        return selected.id;
      }, first);
      assert.equal(await width(root, first), 6);
      assert.equal(await width(root, second), 4);
      assert.equal(await width(first, grandchild), 4);
      await preview.evaluate(() => doUndo());
      assert.equal(await width(root, first), 4);
      await preview.evaluate(() => doRedo());
      assert.equal(await width(root, first), 6);

      await preview.evaluate(() => {
        for (let i = 0; i < 9; i++) addChildOfType('normal', selected);
      });
      assert.equal(await width(root, first), 20);
      assert.equal(await width(root, second), 4);
      await preview.evaluate(() => showNodeSettings(nodes[0]));
      const properties = preview.getByRole('dialog', { name: 'Node properties' });
      await properties.getByRole('tab', { name: 'Layout' }).click();
      await properties.getByRole('combobox', { name: 'Edge style' }).selectOption('plain');
      await properties.getByRole('button', { name: 'Apply', exact: true }).click();
      assert.equal(await width(root, first), 2);
      assert.notEqual(await stroke(root, first).getAttribute('stroke'), 'transparent');
      const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      assert.equal(saved.nodes[0].branchEdgeStyle, 'plain');
      assert.match(saved.nodes[0].titleHtml, /font-size: 22px/);
    } finally {
      await preview.close();
    }
  });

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

  test('the Expenses total fold button follows the evaluated pill after a JMM round trip', async () => {
    const preview = await browser.newPage({ viewport: { width: 430, height: 860 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const getPlacement = () => preview.evaluate(() => {
        const total = nodes.find(node => node.name === 'total');
        const pill = total.el.getBoundingClientRect();
        const fold = total.el.querySelector(':scope > .fold').getBoundingClientRect();
        return { gap: fold.left - pill.right, width: pill.width };
      });
      const assertAttached = async () => {
        const { gap } = await getPlacement();
        assert.ok(Math.abs(gap - 4) < 0.5, `Expected a 4px fold-button gap, got ${gap}px`);
      };
      await assertAttached();

      const download = await downloadMapArchive(preview);
      const picker = preview.waitForEvent('filechooser');
      await preview.locator('#tbBack').tap();
      await preview.getByRole('button', { name: 'Import JMM' }).tap();
      await (await picker).setFiles({ name: download.suggestedFilename(), mimeType: 'application/vnd.mindmap.jmm',
        buffer: await readFile(await download.path()) });
      await preview.waitForFunction(() => nodes[0] !== root && nodes.find(node => node.name === 'total')?._formulaValue != null);
      await assertAttached();

      await preview.evaluate(() => panToNodeInstant(nodes.find(node => node.name === 'total')));
      const fold = preview.locator('.node:has(> .titlebar > .formula-value[data-formula="=SUM($expenses:1)"]) > .fold');
      await fold.tap();
      assert.equal(await preview.evaluate(() => nodes.find(node => node.name === 'total').children[0].el.isConnected), false);
      await fold.tap();
      assert.equal(await preview.evaluate(() => nodes.find(node => node.name === 'total').children[0].el.isConnected), true);

      const { width } = await getPlacement();
      await preview.evaluate(() => {
        nodes.find(node => node.name === 'expenses').children[0].titleHtml = '12345678901234';
        evaluateFormulas();
      });
      await preview.waitForFunction(width => nodes.find(node => node.name === 'total').el.getBoundingClientRect().width > width + 30, width);
      await assertAttached();
    } finally {
      await preview.close();
    }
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
    await page.locator('.node .body.open').waitFor({ state: 'detached' });
  });
  test('roll button visible on selected', async () => {
    await page.click('.node');
    await page.waitForTimeout(100);
    const roll = await page.$('.node.selected .rollup');
    if (!roll) throw new Error('roll button missing');
  });

  test('an underline pill thickens for a rolled body and survives JMM reopening', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 720 } });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7762, titleHtml: 'Note with body', bodyHtml: '<p>Note text</p>' },
          { id: 7763, parentId: 7762, titleHtml: 'Title only', pillShape: 'underline' }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        showNodeSettings(nodes[0]);
      });
      await preview.getByRole('combobox', { name: 'Pill shape' }).selectOption('underline');
      await preview.getByRole('button', { name: 'Apply', exact: true }).click();
      const title = preview.locator('.shape-underline > .titlebar').filter({ hasText: 'Note with body' });
      const widths = () => title.evaluate(element => {
        const style = getComputedStyle(element);
        return [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth];
      });
      assert.deepEqual(await widths(), ['0px', '0px', '8px', '0px']);
      const titleOnly = preview.locator('.shape-underline > .titlebar').filter({ hasText: 'Title only' });
      assert.equal(await titleOnly.evaluate(element => getComputedStyle(element).borderBottomWidth), '2px');

      await preview.evaluate(() => nodes[0].setRolled(false, { animate: false }));
      assert.deepEqual(await widths(), ['0px', '0px', '3px', '0px']);
      await preview.evaluate(() => {
        nodes[0].setRolled(true, { animate: false });
        select(null);
      });
      await preview.waitForFunction(() => nodes[0].el.classList.contains('rolled'));
      assert.deepEqual(await widths(), ['0px', '0px', '8px', '0px']);
      const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      assert.deepEqual(saved.nodes.map(node => node.pillShape), ['underline', 'underline']);
      await preview.evaluate(map => loadJsonData(map), saved);
      assert.deepEqual(await widths(), ['0px', '0px', '8px', '0px']);
    } finally {
      await preview.close();
    }
  });

  test('rolling a note restores its bottom lip before any reflow', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 720 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Rolled notes', nodes: [
          { id: 7760, titleHtml: 'Canvas host', bodyType: 'canvas', bodyW: 420, bodyH: 260, rolledUp: false },
          { id: 7761, parentId: 7760, titleHtml: 'Nested note', bodyHtml: '<p>Text</p>',
            inBody: true, isNestedMapRoot: true, x: 60, y: 60, bodyW: 180, bodyH: 100 }
        ] });
        select(nodes[1]);
        panToNodeInstant(nodes[0]);
      });
      const title = preview.locator('.body-canvas > .node > .titlebar');
      const lip = () => title.evaluate(element => getComputedStyle(element).borderBottomWidth);
      const roll = title.locator('.rollup');
      assert.equal(await lip(), '8px');
      await roll.click();
      assert.equal(await lip(), '3px');
      await preview.waitForFunction(() => !nodes[1].el.querySelector('.body').getAnimations().length);
      await roll.click();
      await preview.waitForFunction(() => nodes[1].el.classList.contains('rolled'));
      assert.equal(await lip(), '8px');
    } finally {
      await preview.close();
    }
  });

  test('Today Description keeps its purple lip through selection, rolling and deselection', async () => {
    const preview = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const description = (await preview.evaluateHandle(() => {
        const node = nodes.find(n => n.text === 'Today').children.find(n => n.text === 'Description');
        panToNodeInstant(node);
        return node.el.querySelector(':scope > .titlebar');
      })).asElement();
      const frame = () => description.evaluate(title => {
        const style = getComputedStyle(title);
        return [style.borderTopColor, style.borderBottomColor, style.borderBottomWidth];
      });
      const purple = 'rgb(171, 71, 188)';
      const selectedFrame = ['rgb(255, 255, 255)', purple, '8px'];
      const unselectedFrame = [purple, purple, '8px'];
      assert.deepEqual(await frame(), unselectedFrame);
      await description.click();
      assert.deepEqual(await frame(), selectedFrame);
      const roll = await description.$('.rollup');
      await roll.click();
      await preview.waitForFunction(() => {
        const body = selected?.el.querySelector(':scope > .body.open');
        return body && !body.getAnimations().length;
      });
      await roll.click();
      await preview.waitForFunction(() => selected?.el.classList.contains('rolled') && !selected.el.getAnimations().length);
      assert.deepEqual(await frame(), selectedFrame);
      await preview.locator('#content > .node > .titlebar > .title').getByText('Today', { exact: true }).click();
      assert.equal(await preview.evaluate(() => selected?.text), 'Today');
      assert.deepEqual(await frame(), unselectedFrame);
    } finally {
      await preview.close();
    }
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
  test('table cell menu edits rows, columns, and background on touch', async () => {
    const tablePage = await browser.newPage({ viewport: { width: 393, height: 873 }, isMobile: true, hasTouch: true });
    tablePage.setDefaultTimeout(6000);
    try {
      await tablePage.goto(MAP_URL);
      for (const typed of [false, true]) {
        await tablePage.evaluate(typed => {
          const node = {
            id: 700, titleHtml: 'Budget table', rolledUp: false, bodyW: 345, bodyH: 210,
            bodyHtml: '<p>Budget detail</p><table><thead><tr><th>Task</th><th>Qty</th><th>Owner</th></tr></thead>'
              + '<tbody><tr><td>Alpha</td><td data-formula="=SUM(3,5)">8</td><td>Dev</td></tr>'
              + '<tr><td>Beta</td><td>4</td><td>QA</td></tr></tbody></table>'
          };
          if (typed) {
            node.tableSchema = [{ name: 'Task', type: 'text' }, { name: 'Qty', type: 'number' }, { name: 'Owner', type: 'text' }];
            node.tableRows = [{ Task: 'Alpha', Qty: 8, Owner: 'Dev' }, { Task: 'Beta', Qty: 4, Owner: 'QA' }];
          }
          loadJsonData({ schemaVersion: 2, name: 'Table cell test', nodes: [node] });
          select(nodes[0]);
          openTiptapEditor(nodes[0], 'body');
        }, typed);
        if (typed) await tablePage.getByRole('button', { name: 'Maximize', exact: true }).tap();
        const editor = tablePage.locator('.ProseMirror[contenteditable="true"]');
        const table = editor.locator('table');
        const cell = label => table.getByText(label, { exact: true });
        const contents = () => table.evaluate(el => [...el.rows].map(row => [...row.cells].map(td => td.textContent.trim())));
        const action = async (target, label) => {
          await cell(target).tap({ position: { x: 8, y: 14 } });
          await tablePage.getByRole('button', { name: 'Table cell actions' }).tap();
          await tablePage.getByRole('menuitem', { name: label, exact: true }).tap();
        };

        await action('Alpha', 'Change cell background color');
        await tablePage.locator('#colorPickerMenu [data-color="#43a047"]').tap();
        assert.equal(await cell('Alpha').evaluate(el => el.style.backgroundColor), 'rgb(67, 160, 71)');
        assert.equal(await cell('Beta').evaluate(el => el.style.backgroundColor), '');
        await action('Alpha', 'Change cell background color');
        assert.equal(await tablePage.locator('#colorPickerMenu [aria-pressed="true"]').getAttribute('data-color'), '#43a047');
        await tablePage.locator('#colorPickerMenu').getByRole('button', { name: 'Cancel', exact: true }).tap();
        await action('Alpha', 'Insert column after');
        const inserted = await contents();
        assert.equal(inserted[1].length, 4);
        assert.deepEqual(inserted[1], ['Alpha', '', '8', 'Dev']);
        await action('Owner', 'Delete column');
        assert.deepEqual((await contents())[1], ['Alpha', '', '8']);
        await action('Alpha', 'Insert row before');
        assert.ok((await contents())[1].every(value => value === ''));
        assert.equal((await contents())[2][0], 'Alpha');
        await action('Alpha', 'Insert row after');
        assert.ok((await contents())[3].every(value => value === ''));
        assert.equal((await contents())[4][0], 'Beta');
        await action('Beta', 'Delete row');
        assert.equal((await contents()).length, 4);
        assert.equal(await cell('Beta').count(), 0);
        assert.equal(await table.getByText('8', { exact: true }).evaluate(el => el.closest('td').dataset.formula), '=SUM(3,5)');

        await tablePage.getByRole('button', { name: 'Done', exact: true }).tap();
        const saved = await tablePage.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
        assert.doesNotMatch(saved.nodes[0].bodyHtml, /tableCellActions|tableCellMenu/);
        assert.match(saved.nodes[0].bodyHtml, /background-color: rgb\(67, 160, 71\)/);
        if (typed) {
          assert.equal(saved.nodes[0].tableSchema.length, 3);
          assert.equal(saved.nodes[0].tableSchema[1].name, 'Column 4');
          assert.equal(saved.nodes[0].tableRows.length, 3);
          assert.equal(saved.nodes[0].tableRows[1].Qty, 8);
        }
        await tablePage.evaluate(data => loadJsonData(data), saved);
        assert.equal(await tablePage.locator('.node .body-content table').getByText('Alpha', { exact: true })
          .evaluate(el => el.closest('td').style.backgroundColor), 'rgb(67, 160, 71)');
        assert.equal(await tablePage.getByRole('button', { name: 'Table cell actions' }).count(), 0);
      }
    } finally {
      await tablePage.close();
    }
  });

  test('columns inserted before and after stay usable on narrow touch screens', async () => {
    const tablePage = await browser.newPage({ viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true });
    tablePage.setDefaultTimeout(6000);
    try {
      await tablePage.goto(MAP_URL);
      await tablePage.evaluate(() => {
        loadJsonData({
          schemaVersion: 2,
          nodes: [{
            id: 700, titleHtml: 'Compact table', rolledUp: false, bodyW: 200, bodyH: 155,
            bodyHtml: '<table style="table-layout:fixed;width:170px"><colgroup>'
              + '<col style="width:85px"><col style="width:85px"></colgroup>'
              + '<tbody><tr><td>First</td><td>Second</td></tr><tr><td>A</td><td>B</td></tr></tbody></table>'
          }]
        });
        select(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      const editor = tablePage.locator('.ProseMirror[contenteditable="true"]');
      const table = editor.locator('table');
      const widths = () => table.evaluate(el => [...el.rows[0].cells].map(cell => cell.offsetWidth));
      const insert = async (side, text) => {
        await table.getByText('Second', { exact: true }).tap({ position: { x: 8, y: 14 } });
        await tablePage.getByRole('button', { name: 'Table cell actions' }).tap();
        await tablePage.getByRole('menuitem', { name: 'Insert column ' + side, exact: true }).tap();
        await tablePage.keyboard.type(text);
      };
      const originalWidths = await widths();
      await insert('after', 'column3');
      const third = table.getByText('column3', { exact: true });
      const details = await third.evaluate(cell => {
        const scroller = cell.closest('.body-content');
        const range = document.createRange();
        range.selectNodeContents(cell.firstChild);
        const lines = new Set([...range.getClientRects()].map(rect => rect.top));
        return {
          width: cell.offsetWidth,
          index: cell.cellIndex,
          lines: lines.size,
          border: getComputedStyle(cell).borderRightStyle,
          visible: cell.getBoundingClientRect().right <= scroller.getBoundingClientRect().right
        };
      });
      assert.equal(details.index, 2);
      assert.ok(details.width >= 80);
      assert.equal(details.lines, 1);
      assert.equal(details.border, 'solid');
      assert.ok(details.visible);
      assert.deepEqual((await widths()).slice(0, 2), originalWidths);

      await insert('before', 'new');
      assert.deepEqual(await table.evaluate(el => [...el.rows].map(row => [...row.cells].map(cell => cell.textContent))), [
        ['First', 'new', 'Second', 'column3'],
        ['A', '', 'B', '']
      ]);
      assert.ok((await widths())[1] >= 80);
      await tablePage.getByRole('button', { name: 'Done', exact: true }).tap();
      const saved = await tablePage.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      await tablePage.evaluate(data => loadJsonData(data), saved);
      const restored = tablePage.locator('.body-content table');
      assert.deepEqual(await restored.evaluate(el => [...el.rows[0].cells].map(cell => cell.textContent)), [
        'First', 'new', 'Second', 'column3'
      ]);
      assert.ok(await restored.getByText('column3', { exact: true }).evaluate(cell => cell.offsetWidth) >= 80);
      assert.equal(await tablePage.locator('.node').evaluate(el => el.offsetWidth), 200);
    } finally {
      await tablePage.close();
    }
  });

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

  // === JMM Import ===
  test('map library keeps maps, folders, tags and thumbnails across restarts and reimports', async () => {
    const libraryPage = await browser.newPage({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
    libraryPage.setDefaultTimeout(8000);
    const manager = libraryPage.getByRole('dialog', { name: 'My maps' });
    const button = name => manager.getByRole('button', { name, exact: true });
    const openManager = async () => {
      await libraryPage.locator('#tbBack').tap();
      await manager.waitFor();
      await libraryPage.waitForFunction(() => !document.getElementById('mapLibrary').hasAttribute('aria-busy'));
    };
    try {
      await libraryPage.goto(MAP_URL);
      await openManager();
      await button('New folder').tap();
      await manager.getByLabel('Folder name').fill('Projects');
      await button('Create').tap();
      await libraryPage.waitForFunction(() => document.querySelector('#mapLibraryFolder option:checked')?.text === 'Projects');
      await button('New map').tap();
      await manager.getByLabel('Map name').fill('Quarter plan');
      await button('Create').tap();
      await manager.waitFor({ state: 'hidden' });
      await libraryPage.locator('#tbDocName').getByText('Quarter plan', { exact: true }).waitFor();
      const original = await libraryPage.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));

      await libraryPage.evaluate(() => {
        nodes[0].setRolled(false, { animate: false });
        openTiptapEditor(nodes[0], 'body');
      });
      await libraryPage.locator('.ProseMirror[contenteditable="true"]').fill('Saved automatically');
      await libraryPage.locator('#tbDone').tap();
      const saved = await libraryPage.evaluate(async id => {
        const db = await new Promise(resolve => {
          const request = indexedDB.open('mindnote-map-library', 1);
          request.onsuccess = () => resolve(request.result);
        });
        try {
          for (let attempt = 0; attempt < 80; attempt++) {
            const archive = await new Promise(resolve => {
              const request = db.transaction('archives').objectStore('archives').get(id);
              request.onsuccess = () => resolve(request.result);
            });
            const file = archive && fflate.unzipSync(archive)['map.json'];
            if (file && JSON.parse(fflate.strFromU8(file)).nodes[0].bodyHtml.includes('Saved automatically')) return true;
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          return false;
        } finally { db.close(); }
      }, original.documentId);
      assert.equal(saved, true);

      await libraryPage.reload();
      await libraryPage.locator('#tbDocName').getByText('Quarter plan', { exact: true }).waitFor();
      assert.match(await libraryPage.evaluate(() => nodes[0].bodyHtml), /Saved automatically/);
      await openManager();
      await button('Details for Quarter plan').tap();
      await manager.getByLabel('Tags (comma separated)').fill('Review, Planning, review');
      await button('Save details').tap();
      await manager.getByRole('combobox', { name: 'Tag', exact: true }).selectOption('Review');
      assert.equal(await manager.locator('article').count(), 1);
      assert.match(await manager.locator('article img').getAttribute('src'), /^data:image\/png;base64,/);

      await manager.getByRole('combobox', { name: 'Tag', exact: true }).selectOption('');
      const replacement = { ...original, nodes: [{ ...original.nodes[0], bodyHtml: '<p>Imported revision</p>' }] };
      const chooser = libraryPage.waitForEvent('filechooser');
      await button('Import JMM').tap();
      const confirming = libraryPage.waitForEvent('dialog');
      await (await chooser).setFiles({
        name: 'Updated.jmm', mimeType: 'application/vnd.mindmap.jmm', buffer: Buffer.from(JSON.stringify(replacement))
      });
      const confirm = await confirming;
      assert.match(confirm.message(), /Quarter plan/);
      await confirm.accept();
      await manager.waitFor({ state: 'hidden' });
      assert.match(await libraryPage.evaluate(() => nodes[0].bodyHtml), /Imported revision/);
      assert.equal(await libraryPage.evaluate(() => nodes[0].rolledUp), false);
      await openManager();
      assert.match(await manager.locator('article').filter({ hasText: 'Quarter plan' }).textContent(), /Projects.*Review/);
      await manager.getByRole('button', { name: 'Demo', exact: true }).tap();
      await libraryPage.locator('#tbDocName').getByText('Demo', { exact: true }).waitFor();
      await openManager();
      await manager.locator('article').filter({ hasText: 'Quarter plan' }).locator('.map-library-open').tap();
      await manager.waitFor({ state: 'hidden' });
      assert.match(await libraryPage.evaluate(() => nodes[0].bodyHtml), /Imported revision/);
      assert.equal(await libraryPage.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content).documentId), original.documentId);
    } finally { await libraryPage.close(); }
  });

  test('toolbar Left arrow slides the map library in from the left on touch', async () => {
    const mapPage = await browser.newPage({
      viewport: { width: 412, height: 915 },
      isMobile: true,
      hasTouch: true,
      reducedMotion: 'no-preference'
    });
    mapPage.setDefaultTimeout(5000);
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.evaluate(() => loadJsonData({
        schemaVersion: 2,
        name: 'Picker check',
        nodes: [{ id: 4100, titleHtml: 'Picker check', bodyHtml: '<p>Tap this preview</p>', rolledUp: false }]
      }));
      const back = mapPage.locator('#tbBack');
      const preview = mapPage.locator('.live-preview .ProseMirror');
      const drawer = mapPage.getByRole('dialog', { name: 'My maps' });
      assert.equal(await mapPage.locator('#mainBar').getByRole('button', { name: 'Export JMM', exact: true }).count(), 0);
      await preview.tap();
      assert.equal(await preview.getAttribute('contenteditable'), 'false');
      const viewport = await mapPage.evaluate(() => readJmmViewport());
      await mapPage.evaluate(() => {
        const drawer = document.getElementById('mapLibrary');
        drawer.addEventListener('transitionrun', event => {
          if (event.propertyName === 'transform' && drawer.open) drawer.dataset.slidingIn = 'true';
        });
      });

      const chooseJmm = async () => {
        const chooser = mapPage.waitForEvent('filechooser');
        await back.tap();
        await drawer.waitFor();
        await mapPage.getByRole('button', { name: 'Import JMM' }).tap();
        const opened = await chooser;
        assert.match(await opened.element().getAttribute('accept'), /\.jmm/);
        await opened.setFiles([]);
        await mapPage.getByRole('button', { name: 'Close', exact: true }).tap();
        await drawer.waitFor({ state: 'hidden' });
      };
      await chooseJmm();
      await back.tap();
      await mapPage.waitForFunction(() => {
        const drawer = document.getElementById('mapLibrary');
        return drawer.open && drawer.dataset.slidingIn && Math.abs(drawer.getBoundingClientRect().left) < 0.1;
      });
      const bounds = await drawer.boundingBox();
      assert.equal(bounds.y, 0);
      assert.equal(bounds.height, 915);
      assert.ok(bounds.width < 412);
      await mapPage.touchscreen.tap(404, 160);
      await drawer.waitFor({ state: 'hidden' });
      assert.deepEqual(await mapPage.evaluate(() => readJmmViewport()), viewport);

      await back.tap();
      await drawer.waitFor();
      await mapPage.waitForFunction(() => !document.getElementById('mapLibrary').hasAttribute('aria-busy'));
      await mapPage.keyboard.press('Escape');
      await drawer.waitFor({ state: 'hidden' });

      let unexpectedPicker = false;
      const recordPicker = () => { unexpectedPicker = true; };
      mapPage.on('filechooser', recordPicker);
      await mapPage.evaluate(() => openTiptapEditor(nodes[0], 'body'));
      await back.tap();
      await mapPage.waitForFunction(() => !tiptapEditor && !editingNode);
      assert.equal(unexpectedPicker, false);

      await mapPage.evaluate(() => select(nodes[0]));
      await mapPage.getByRole('button', { name: 'Maximize', exact: true }).tap();
      await mapPage.locator('#maxOverlay.open').waitFor();
      await back.tap();
      await mapPage.waitForFunction(() => !editorMaximized && !editingNode);
      assert.equal(unexpectedPicker, false);

      await mapPage.evaluate(() => MindMap.setMode('annotate'));
      await back.tap();
      await mapPage.waitForFunction(() => mode === 'select');
      assert.equal(unexpectedPicker, false);
      mapPage.off('filechooser', recordPicker);
      await chooseJmm();
    } finally {
      await mapPage.close();
    }
  });

  test('Android system Back opens the native picker from the main map', async () => {
    const preview = await browser.newPage({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(8000);
    try {
      await preview.route(MAP_URL, async route => {
        const response = await route.fetch();
        const html = (await response.text())
          .replace("location.protocol === 'file:' && location.pathname === ANDROID_ASSET", 'true')
          .replace("location.href = 'mindnote:open-jmm';", 'window.pickerRequests = (window.pickerRequests || 0) + 1;')
          .replace("location.href = 'mindnote:map-library';",
            'queueMicrotask(() => MindMap.finishNativeMapLibraryRequest({ maps: [], folders: [] }));');
        await route.fulfill({ response, body: html });
      });
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        MindMap.enableNativeMapLibrary(null);
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 4120, titleHtml: 'Android Back', bodyHtml: '<p>Note</p>', rolledUp: false }
        ] });
      });
      // Match the click injected by MainActivity when Android dispatches Back.
      const pressSystemBack = () => preview.evaluate(() => document.getElementById('tbBack').click());
      const drawer = preview.getByRole('dialog', { name: 'My maps' });
      await preview.locator('#tbBack').tap();
      await drawer.waitFor();
      await pressSystemBack();
      await drawer.waitFor({ state: 'hidden' });
      assert.equal(await preview.evaluate(() => window.pickerRequests || 0), 0);

      await preview.evaluate(() => openTiptapEditor(nodes[0], 'body'));
      await pressSystemBack();
      await preview.waitForFunction(() => !tiptapEditor && !editingNode);
      assert.equal(await preview.evaluate(() => window.pickerRequests || 0), 0);

      await pressSystemBack();
      assert.equal(await preview.evaluate(() => window.pickerRequests), 1);
      assert.equal(await drawer.isVisible(), false);
    } finally { await preview.close(); }
  });

  test('JMM import keeps rich text, formulas and ink while removing active markup', async () => {
    const imported = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    imported.setDefaultTimeout(5000);
    try {
      await imported.goto(MAP_URL);
      const data = {
        name: 'Imported notes',
        mapInk: [{ points: [{ x: 10, y: 12 }, { x: 20, y: 22 }], style: { color: '#333' } }],
        nodes: [
          {
            id: 101, name: 'base', titleHtml: '<strong onclick="discard">Imported root</strong>',
            rolledUp: false,
            bodyHtml: '<svg class="body-ink" width="100" height="90"><polyline points="10,10 20,20" stroke="#123456" stroke-width="3" stroke-opacity="0.4" data-tool="hi"/><foreignObject>Discard</foreignObject></svg>'
              + '<p style="color:red;position:fixed"><em>Styled note</em> <a href="https://example.com">Public link</a> <a href="data:text/plain,discard">Unsupported link</a> [[base|Map link]]</p>'
              + '<p><span class="formula-value" data-formula="=SUM(1,3)" data-formula-value="99">99</span></p>'
              + '<table><tr><td data-formula="=SUM(2,3)" style="width:120px">5</td></tr></table>'
          },
          { id: 102, parentId: 101, text: '=IF(SUM(1,3)>3, "yes", "no")' }
        ]
      };
      const picker = imported.waitForEvent('filechooser');
      await imported.locator('#tbBack').click();
      await imported.getByRole('button', { name: 'Import JMM' }).click();
      await (await picker).setFiles({
        name: 'notes.jmm', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(data))
      });
      const root = imported.locator('.node').filter({ hasText: 'Imported root' });
      const title = root.locator('.title strong');
      await title.waitFor();
      if (await title.getAttribute('onclick') !== null) throw new Error('import kept an event handler');
      const body = root.locator('.body-content');
      if (await body.locator('em').innerText() !== 'Styled note') throw new Error('formatting was lost');
      const styled = await body.locator('p').first().evaluate(p => [p.style.color, p.style.position]);
      if (styled[0] !== 'red' || styled[1]) throw new Error('unexpected imported style: ' + styled.join(','));
      const link = body.getByRole('link', { name: 'Public link' });
      if (await link.getAttribute('href') !== 'https://example.com') throw new Error('safe link was lost');
      if (await body.getByText('Unsupported link').getAttribute('href') !== null) throw new Error('unsupported URL was kept');
      if (await body.locator('foreignObject').count()) throw new Error('non-ink SVG content was kept');
      if (await body.locator('.wiki-link').innerText() !== 'Map link') throw new Error('wiki link was lost');
      if (await body.locator('.formula-value').first().innerText() !== '4') throw new Error('stale formula value was kept');
      if (await body.locator('td').getAttribute('data-formula') !== '=SUM(2,3)') throw new Error('table formula was lost');
      if (await imported.locator('.node .title').nth(1).innerText() !== 'yes') throw new Error('title formula was lost');
      if (await imported.locator('#mapInkLayer polyline').count() !== 1) throw new Error('map ink was lost');

      const strokes = await imported.evaluate(() => {
        const n = nodes[0];
        openTiptapEditor(n, 'body');
        const ink = loadInk(n);
        closeTiptapEditor();
        const saved = document.createElement('template');
        saved.innerHTML = n.bodyHtml;
        return { before: ink[0]?.pts, saved: saved.content.querySelectorAll('svg.body-ink polyline').length };
      });
      if (String(strokes.before) !== '10,10,20,20' || strokes.saved !== 1) throw new Error('ink changed during editing');
    } finally {
      await imported.close();
    }
  });

  test('invalid JMM leaves the open map intact', async () => {
    const imported = await browser.newPage();
    try {
      await imported.goto(MAP_URL);
      const result = await imported.evaluate(() => {
        const before = nodes.slice();
        let rejected = false;
        try {
          loadJsonData({ schemaVersion: 2, nodes: [{ id: 1, parent: 2 }, { id: 2, parent: 1 }] });
        } catch {
          rejected = true;
        }
        return rejected && before.length === nodes.length && before.every((node, i) => node === nodes[i]);
      });
      if (!result) throw new Error('rejected import changed the open map');
    } finally {
      await imported.close();
    }
  });

  test('Save JMM shares content and restores per-client layout by document UUID', async () => {
    const localClient = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    const source = await localClient.newPage();
    const reopened = await localClient.newPage();
    const otherClient = await browser.newPage({ viewport: { width: 393, height: 873 }, isMobile: true, hasTouch: true });
    source.setDefaultTimeout(5000);
    reopened.setDefaultTimeout(5000);
    otherClient.setDefaultTimeout(5000);
    try {
      await source.goto(MAP_URL);
      const outline = await source.evaluate(() => {
        loadJsonData({
          schemaVersion: 2,
          name: 'Research notes',
          background: { color: '#e0f2f1', pattern: 'radial-gradient(circle, #ccc 1px, transparent 1px)' },
          nodes: [
            {
              id: 301, titleHtml: '<strong>Research</strong>', type: 'board',
              x: 0, y: 0, boardW: 185.5, boardH: 92
            },
            { id: 740, parentId: 301, titleHtml: '=SUM(2,3)', x: 386.25, y: 227 },
            {
              id: 510, parentId: 301, titleHtml: '<strong>Notebook</strong>', rolledUp: false,
              x: 245, y: 380.5, bodyW: 254, bodyH: 120,
              background: { type: 'both', color: '#e3f2fd', pattern: 'linear-gradient(90deg, #ccc, transparent)' },
              bodyHtml: '<svg class="body-ink" width="100" height="90"><polyline points="10,10 20,20" stroke="#123456" stroke-width="3" stroke-opacity="0.4" data-tool="hi"/></svg><p><em>Existing note</em></p>'
            },
            { id: 990, parentId: 510, titleHtml: 'Nested canvas', x: 22.5, y: 48, bodyType: 'canvas', inBody: true, isNestedMapRoot: true }
          ]
        });
        const board = nodes.find(n => n.id === 301);
        const stroke = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
        stroke._pts = [[10, 1], [20, 5], [30, 6]];
        stroke._widths = [0.2, 0.8, 0.4];
        stroke.dataset.anchor = board.id;
        stroke.dataset.color = '#663399';
        stroke.dataset.baseWidth = 4;
        stroke.setAttribute('stroke-opacity', '0.4');
        ensureLayer(board).appendChild(stroke);
        updateStroke(stroke);
        MindMap.addMapStroke([{ x: 4, y: 6 }, { x: 9, y: 11 }], { color: '#123456', width: 2, opacity: 0.5 });

        openTiptapEditor(nodes.find(n => n.id === 510), 'body');
        tiptapEditor.commands.insertContent('<p><strong>Pending edit</strong> <span class="formula-editing" data-formula="=SUM(1,1)">=SUM(2,3)</span></p>');
        return stroke.getAttribute('points');
      });

      const download = await downloadMapArchive(source);
      assert.equal(download.suggestedFilename(), 'Research notes.jmm');
      const bytes = await readFile(await download.path());
      assert.deepEqual([...bytes.subarray(0, 4)], [0x50, 0x4b, 3, 4]);
      const saved = await source.evaluate(bytes => {
        const entries = fflate.unzipSync(Uint8Array.from(bytes));
        return JSON.parse(fflate.strFromU8(entries['map.json']));
      }, [...bytes]);
      const idAndParent = [[301, null], [740, 301], [510, 301], [990, 510]];
      const positions = [[0, 0], [386.25, 227], [245, 380.5], [22.5, 48]];
      const boardSize = [185.5, 92];
      assert.deepEqual(saved.nodes.map(n => [n.id, n.parentId]), idAndParent);
      assert.match(saved.documentId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
      for (const node of saved.nodes) {
        for (const key of ['x', 'y', 'rolledUp', 'folded', 'side', 'layoutMode', 'bodyW', 'bodyH', 'boardW', 'boardH', 'currentPage']) {
          assert.ok(!(key in node), `shared node ${node.id} includes local layout key ${key}`);
        }
      }
      assert.equal(saved.background.color, '#e0f2f1');
      assert.equal(saved.nodes[2].background.color, '#e3f2fd');
      assert.equal(saved.nodes[2].bodyHtml.match(/class="body-ink"/g).length, 1);
      assert.match(saved.nodes[2].bodyHtml, /<strong>Pending edit<\/strong>/);
      assert.match(saved.nodes[2].bodyHtml, /data-formula="=SUM\(2,3\)"/);
      assert.deepEqual(saved.nodes[0].boardInk[0].pressure, [0.2, 0.8, 0.4]);

      await reopened.goto(MAP_URL);
      const picker = reopened.waitForEvent('filechooser');
      await reopened.locator('#tbBack').click();
      await reopened.getByRole('button', { name: 'Import JMM' }).click();
      await (await picker).setFiles({
        name: download.suggestedFilename(),
        mimeType: 'application/vnd.mindmap.jmm',
        buffer: bytes
      });
      await reopened.locator('.node .title').getByText('Notebook', { exact: true }).waitFor();
      const restored = await reopened.evaluate(() => {
        const board = nodes.find(n => n.id === 301);
        const formula = nodes.find(n => n.id === 740);
        const note = nodes.find(n => n.id === 510);
        const nested = nodes.find(n => n.id === 990);
        return {
          idAndParent: nodes.map(n => [n.id, n.parent?.id ?? null]),
          positions: nodes.map(n => [n.x, n.y]),
          boardSize: [board.boardW, board.boardH],
          noteLayout: [note.rolledUp, note.bodyW, note.bodyH],
          titleFormula: formula.titleHtml,
          titleValue: formula.el.querySelector('.title').textContent,
          richTitle: note.el.querySelector('.title strong').textContent,
          richBody: note.el.querySelector('.body-content strong').textContent,
          inlineValue: note.el.querySelector('.formula-value').textContent,
          noteInk: note.el.querySelector('svg.body-ink polyline').getAttribute('points'),
          boardOutline: board.layer.querySelector('polyline').getAttribute('points'),
          mapInk: document.querySelector('#mapInkLayer polyline').getAttribute('points'),
          nested: nested.el.closest('.body-canvas')?.closest('.node') === note.el,
          nextId: createNode('Fresh node', 100, 100, board).id
        };
      });
      assert.deepEqual(restored.idAndParent, idAndParent);
      assert.deepEqual(restored.positions, positions);
      assert.deepEqual(restored.boardSize, boardSize);
      assert.deepEqual(restored.noteLayout, [false, 254, 120]);
      assert.equal(restored.richTitle, 'Notebook');
      assert.equal(restored.richBody, 'Pending edit');
      assert.equal(restored.titleFormula, '=SUM(2,3)');
      assert.equal(restored.titleValue, '5');
      assert.equal(restored.inlineValue, '5');
      assert.equal(restored.noteInk, '10,10 20,20');
      assert.equal(restored.boardOutline, outline);
      assert.equal(restored.mapInk, '4,6 9,11');
      assert.equal(restored.nested, true);
      assert.ok(restored.nextId > 990);

      await otherClient.goto(MAP_URL);
      const otherPicker = otherClient.waitForEvent('filechooser');
      await otherClient.locator('#tbBack').tap();
      await otherClient.getByRole('button', { name: 'Import JMM' }).tap();
      await (await otherPicker).setFiles({
        name: 'Shared research.jmm', mimeType: 'application/vnd.mindmap.jmm', buffer: bytes
      });
      await otherClient.locator('.node .title').getByText('Notebook', { exact: true }).waitFor();
      const otherView = await otherClient.evaluate(() => ({
        positions: nodes.map(n => [n.x, n.y]),
        rolledUp: nodes.find(n => n.id === 510).rolledUp,
        mapBackground: canvas.style.backgroundImage,
        mapBackgroundAttachment: getComputedStyle(canvas).backgroundAttachment,
        bodyBackground: nodes.find(n => n.id === 510).el.querySelector('.body').style.backgroundImage
      }));
      assert.notDeepEqual(otherView.positions, positions);
      assert.equal(otherView.rolledUp, true);
      assert.match(otherView.mapBackground, /radial-gradient/);
      assert.equal(otherView.mapBackgroundAttachment, 'local');
      assert.match(otherView.bodyBackground, /linear-gradient/);
      assert.equal(JSON.parse(await otherClient.evaluate(() => MindMap.prepareJmmSave().content)).documentId, saved.documentId);

      saved.nodes[2].titleHtml = 'Notebook revised elsewhere';
      saved.nodes = saved.nodes.filter(n => n.id !== 740);
      saved.nodes.push({ id: 1020, parentId: 301, titleHtml: 'Added on another client' });
      reopened.once('dialog', dialog => dialog.accept());
      const remotePicker = reopened.waitForEvent('filechooser');
      await reopened.locator('#tbBack').click();
      await reopened.getByRole('button', { name: 'Import JMM' }).click();
      await (await remotePicker).setFiles({
        name: 'Synced copy.jmm', mimeType: 'application/vnd.mindmap.jmm', buffer: Buffer.from(JSON.stringify(saved))
      });
      await reopened.locator('.node .title').getByText('Notebook revised elsewhere', { exact: true }).waitFor();
      const reconciled = await reopened.evaluate(documentId => {
        const board = nodes.find(n => n.id === 301);
        const note = nodes.find(n => n.id === 510);
        const added = nodes.find(n => n.id === 1020);
        const layout = JSON.parse(localStorage.getItem('mindnote-layout-v1:' + documentId)).nodes;
        return {
          board: [board.x, board.y, board.boardW, board.boardH],
          note: [note.x, note.y, note.rolledUp, note.bodyW, note.bodyH],
          added: [added.parent.id, added.x, added.y],
          deleted: Object.hasOwn(layout, '740')
        };
      }, saved.documentId);
      assert.deepEqual(reconciled.board, [0, 0, 185.5, 92]);
      assert.deepEqual(reconciled.note, [245, 380.5, false, 254, 120]);
      assert.equal(reconciled.added[0], 301);
      assert.ok(reconciled.added.slice(1).every(Number.isFinite));
      assert.equal(reconciled.deleted, false);
    } finally {
      await localClient.close();
      await otherClient.close();
    }
  });

  test('sharing a JMM branch resolves outside references and reopens the archive', async () => {
    const preview = await browser.newPage({ viewport: { width: 960, height: 780 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      const sourceId = 'ccde6a10-2db2-4fd4-9324-083a46e6021c';
      const pdf = Buffer.from('%PDF-1.4\n% Branch export fixture\n%%EOF');
      const input = {
        schemaVersion: 2, documentId: sourceId, name: 'Owning map',
        nodes: [
          { id: 8700, titleHtml: 'Owning root' },
          { id: 8701, parentId: 8700, titleHtml: '<strong>Share branch</strong>',
            bodyHtml: '<p>Read <a href="#node-8711" data-node-id="8711">source note</a> and [[omit|omitted note]].</p>' },
          { id: 8702, parentId: 8701, titleHtml: 'PDF projection', shadowSourceId: 8710, bodyType: 'attachment',
            bodyHtml: '<p>Source text</p>' },
          { id: 8703, parentId: 8701, titleHtml: '=SUM($outside,2)', crossEdges: [{ to: 8702, appearance: { label: 'Internal edge' } }] },
          { id: 8704, parentId: 8701, titleHtml: 'Omitted projection', shadowSourceId: 8712, bodyHtml: '<p>Outside content</p>' },
          { id: 8710, parentId: 8700, titleHtml: 'Project PDF', bodyType: 'attachment',
            attachment: { name: 'Project.pdf', mimeType: 'application/pdf', content: pdf.toString('base64') } },
          { id: 8711, parentId: 8700, titleHtml: '42', name: 'outside', bodyHtml: '<p>Owning note content</p>' },
          { id: 8712, parentId: 8700, titleHtml: 'Omit this content', name: 'omit', bodyHtml: '<p>Do not include me</p>' }
        ]
      };
      const importFile = async (name, buffer) => {
        const picker = preview.waitForEvent('filechooser');
        await preview.locator('#tbBack').click();
        await preview.getByRole('button', { name: 'Import JMM', exact: true }).click();
        await (await picker).setFiles({ name, buffer, mimeType: 'application/vnd.mindmap.jmm' });
        await preview.getByRole('dialog', { name: 'My maps' }).waitFor({ state: 'hidden' });
      };
      await importFile('Owning map.jmm', Buffer.from(JSON.stringify(input)));
      await preview.evaluate(() => selectAndPan(nodes.find(node => node.id === 8701)));
      await preview.waitForFunction(() => selected && !selected._justSelected);
      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.getByRole('button', { name: 'Share', exact: true }).click();
      await preview.getByRole('button', { name: 'JMM archive', exact: true }).click();
      const dialog = preview.getByRole('dialog', { name: 'Export JMM archive' });
      const save = dialog.getByRole('button', { name: 'Save JMM', exact: true });
      assert.equal(await save.isDisabled(), true);
      await dialog.getByLabel('Apply to all').selectOption('ignore');
      assert.equal(await dialog.getByLabel('Omit this content', { exact: true }).inputValue(), 'ignore');
      await dialog.getByLabel('Project PDF', { exact: true }).selectOption('copy');
      await dialog.getByLabel('42', { exact: true }).selectOption('link');
      const downloadEvent = preview.waitForEvent('download');
      await save.click();
      const download = await downloadEvent;
      assert.equal(download.suggestedFilename(), 'Share branch.jmm');
      const bytes = await readFile(await download.path());
      const archive = await preview.evaluate(bytes => {
        const files = fflate.unzipSync(Uint8Array.from(bytes));
        const map = JSON.parse(fflate.strFromU8(files['map.json']));
        const pdfAsset = Object.keys(map.assets).find(path => map.assets[path] === 'application/pdf');
        return { map, pdf: [...files[pdfAsset]] };
      }, [...bytes]);
      assert.notEqual(archive.map.documentId, sourceId);
      assert.deepEqual(archive.map.nodes.map(node => node.id), [8701, 8702, 8703, 8704, 8710]);
      assert.equal(archive.map.nodes[0].parentId, null);
      assert.equal(archive.map.nodes[1].shadowSourceId, 8710);
      assert.equal(archive.map.nodes[2].crossEdges[0].appearance.label, 'Internal edge');
      assert.equal(archive.map.nodes[3].shadowSourceId, undefined);
      assert.equal(archive.map.nodes[3].externalReferences[0].documentId, undefined);
      assert.doesNotMatch(archive.map.nodes[3].bodyHtml, /Outside content/);
      assert.deepEqual(archive.pdf, [...pdf]);
      assert.equal(await preview.evaluate(() => nodes.length), 8);

      await importFile(download.suggestedFilename(), bytes);
      assert.equal(await preview.evaluate(() => nodes[0].id), 8701);
      assert.equal(await preview.evaluate(() => nodes.find(node => node.id === 8703)._formulaValue), '#REF!');
      assert.deepEqual(await preview.evaluate(() => {
        const shadow = nodes.find(node => node.id === 8702);
        return [shadow._source.attachment.name, shadow._source.attachment.mimeType];
      }), ['Project.pdf', 'application/pdf']);
      await preview.evaluate(() => {
        const root = nodes[0];
        root.setRolled(false, { animate: false });
        selectAndPan(root);
      });
      const link = preview.locator('a[data-jmm-document]').getByText('source note', { exact: true });
      assert.equal(await preview.locator('a[data-jmm-document]').getAttribute('data-jmm-document'), sourceId);
      await link.click();
      await preview.waitForFunction(() => nodes[0].id === 8700 && selected?.id === 8711);
      assert.equal(await preview.evaluate(() => nodes.find(node => node.id === 8710).attachment.name), 'Project.pdf');
    } finally {
      await preview.close();
    }
  });

  test('copying a referenced JMM branch reviews its own outside references', async () => {
    const preview = await browser.newPage({ viewport: { width: 850, height: 690 } });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Dependencies', nodes: [
          { id: 8730, titleHtml: 'Root' },
          { id: 8731, parentId: 8730, titleHtml: 'Export this', nodeLinkId: 8732 },
          { id: 8732, parentId: 8730, titleHtml: 'First dependency' },
          { id: 8733, parentId: 8732, titleHtml: 'Nested dependency', nodeLinkId: 8734 },
          { id: 8734, parentId: 8730, titleHtml: 'Second dependency', nodeLinkId: 8732 }
        ] });
        MindMap.showJmmExport(nodes[1]);
      });
      const dialog = preview.getByRole('dialog', { name: 'Export JMM archive' });
      const save = dialog.getByRole('button', { name: 'Save JMM', exact: true });
      await dialog.getByLabel('First dependency', { exact: true }).selectOption('copy');
      assert.equal(await save.isDisabled(), true);
      await dialog.getByLabel('Second dependency', { exact: true }).waitFor();
      await dialog.getByLabel('Apply to all').selectOption('copy');
      const download = preview.waitForEvent('download');
      await save.click();
      const bytes = await readFile(await (await download).path());
      const output = await preview.evaluate(bytes => {
        const entries = fflate.unzipSync(Uint8Array.from(bytes));
        return JSON.parse(fflate.strFromU8(entries['map.json'])).nodes;
      }, [...bytes]);
      assert.deepEqual(output.map(node => [node.id, node.parentId, node.nodeLinkId]), [
        [8731, null, 8732], [8732, null, undefined], [8733, 8732, 8734], [8734, null, 8732]
      ]);
    } finally {
      await preview.close();
    }
  });

  test('the Android JMM export bridge stages the chosen branch and keeps full-map export available', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 740 }, isMobile: true, hasTouch: true });
    try {
      await preview.route(MAP_URL, async route => {
        const response = await route.fetch();
        const html = (await response.text())
          .replace("location.protocol === 'file:' && location.pathname === ANDROID_ASSET", 'true')
          .replace("location.href = share ? 'mindnote:share-jmm' : 'mindnote:save-jmm';", "window.jmmExportCommand = share ? 'share-jmm' : 'save-jmm';");
        await route.fulfill({ response, body: html });
      });
      await preview.goto(MAP_URL);
      const owningId = '26691764-b0d1-4369-96ee-d428d672aa90';
      await preview.evaluate(id => {
        loadJsonData({ schemaVersion: 2, documentId: id, name: 'Main map', nodes: [
          { id: 8740, titleHtml: 'Root' },
          { id: 8741, parentId: 8740, titleHtml: 'Nested share', inBody: true, isNestedMapRoot: true },
          { id: 8742, parentId: 8741, titleHtml: 'Nested child', inBody: true },
          { id: 8743, titleHtml: 'Floating root' }
        ] });
        MindMap.enableNativeMapLibrary(null, null, true, true);
        MindMap.showJmmExport(nodes[1]);
      }, owningId);
      const dialog = preview.getByRole('dialog', { name: 'Export JMM archive' });
      await dialog.getByRole('button', { name: 'Share JMM', exact: true }).tap();
      const exported = await preview.evaluate(() => {
        const payload = MindMap.prepareNativeSharedJmm();
        const bytes = Uint8Array.from(atob(MindMap.readNativeExportChunk(0)), ch => ch.charCodeAt(0));
        MindMap.clearNativeExport();
        return { payload, map: JSON.parse(fflate.strFromU8(fflate.unzipSync(bytes)['map.json'])),
          command: window.jmmExportCommand };
      });
      assert.equal(exported.command, 'share-jmm');
      assert.equal(exported.payload.filename, 'Nested share.jmm');
      assert.equal(exported.payload.mimeType, 'application/vnd.mindmap.jmm');
      assert.notEqual(exported.map.documentId, owningId);
      assert.deepEqual(exported.map.nodes.map(node => [node.id, node.parentId, node.inBody]), [
        [8741, null, false], [8742, 8741, false]
      ]);

      await preview.evaluate(() => selectAndPan(nodes[0]));
      await preview.waitForFunction(() => selected && !selected._justSelected);
      await preview.locator('.node.selected > .titlebar > .dots').tap();
      await preview.getByRole('button', { name: 'Share', exact: true }).tap();
      await preview.getByRole('button', { name: 'JMM archive', exact: true }).tap();
      await dialog.getByRole('button', { name: 'Save JMM', exact: true }).tap();
      const full = await preview.evaluate(() => {
        const payload = MindMap.prepareNativeJmm();
        const bytes = Uint8Array.from(atob(MindMap.readNativeExportChunk(0)), ch => ch.charCodeAt(0));
        MindMap.clearNativeExport();
        return { payload, map: JSON.parse(fflate.strFromU8(fflate.unzipSync(bytes)['map.json'])),
          command: window.jmmExportCommand };
      });
      assert.equal(full.command, 'save-jmm');
      assert.equal(full.payload.filename, 'Main map.jmm');
      assert.equal(full.map.documentId, owningId);
      assert.deepEqual(full.map.nodes.map(node => node.id), [8740, 8741, 8742, 8743]);
    } finally {
      await preview.close();
    }
  });

  test('JMM archive embeds image bytes and document attachments and reopens from the picker', async () => {
    const preview = await browser.newPage();
    preview.setDefaultTimeout(7000);
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGO0WNzOwMAAAAapAWQdNkvYAAAAAElFTkSuQmCC';
    const image = `data:image/png;base64,${png}`;
    const documentBytes = Buffer.from('Meeting notes\n'.repeat(24000));
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => worldStack.length === 1);
      await preview.evaluate(src => {
        loadJsonData({ schemaVersion: 2, name: 'Archive example', nodes: [{
          id: 790, titleHtml: 'Archive details', rolledUp: false, bodyW: 300, bodyH: 200,
          background: { type: 'image', image: src },
          bodyHtml: '<table><tbody><tr><td style="background-color:#43a047">Coffee</td><td>4.50</td></tr></tbody></table>'
            + `<p><span class="note-image-clip" style="width:120px;height:58px"><img src="${src}" width="152" height="76"></span></p>`
        }] });
        select(nodes[0]);
      }, image);
      await preview.locator('#btnAddChild').click({ button: 'right' });
      const filePicker = preview.waitForEvent('filechooser');
      await preview.getByRole('button', { name: 'Attachment child', exact: true }).click();
      await (await filePicker).setFiles({ name: 'Meeting notes.txt', mimeType: 'text/plain', buffer: documentBytes });
      const attachment = preview.locator('.node').filter({ hasText: 'Meeting notes.txt' });
      await attachment.getByRole('button', { name: 'Attachment actions' }).waitFor();
      const download = await downloadMapArchive(preview);
      const bytes = await readFile(await download.path());
      const archive = await preview.evaluate(bytes => {
        const entries = fflate.unzipSync(Uint8Array.from(bytes));
        const map = JSON.parse(fflate.strFromU8(entries['map.json']));
        const attachment = map.nodes[1].attachment;
        return { keys: Object.keys(entries), map, image: [...entries[map.nodes[0].background.image]],
          documentLength: entries[attachment.content].length };
      }, [...bytes]);
      assert.equal(archive.map.archiveVersion, 1);
      assert.deepEqual(archive.keys, ['map.json', 'assets/1.png', 'assets/2.txt']);
      assert.equal(archive.map.assets['assets/1.png'], 'image/png');
      assert.equal(archive.map.assets['assets/2.txt'], 'text/plain');
      assert.deepEqual(archive.image, [...Buffer.from(png, 'base64')]);
      assert.equal(archive.documentLength, documentBytes.length);
      assert.match(archive.map.nodes[0].bodyHtml, /src="assets\/1\.png"/);
      assert.doesNotMatch(JSON.stringify(archive.map), /data:image/);

      const nativeExport = await preview.evaluate(() => {
        const metadata = MindMap.prepareNativeJmm();
        const bytes = new Uint8Array(metadata.size);
        for (let offset = 0; offset < metadata.size; offset += 256 * 1024) {
          bytes.set(Uint8Array.from(atob(MindMap.readNativeExportChunk(offset)), ch => ch.charCodeAt(0)), offset);
        }
        MindMap.clearNativeExport();
        const entries = fflate.unzipSync(bytes);
        return { mimeType: metadata.mimeType, length: metadata.size, documentLength: entries['assets/2.txt'].length };
      });
      assert.equal(nativeExport.mimeType, 'application/vnd.mindmap.jmm');
      assert.ok(nativeExport.length > 256 * 1024);
      assert.equal(nativeExport.documentLength, documentBytes.length);

      await preview.reload();
      await preview.waitForFunction(() => worldStack.length === 1);
      const nativeImport = await preview.evaluate(bytes => {
        MindMap.beginNativeJmm();
        const binary = Uint8Array.from(bytes);
        for (let start = 0; start < binary.length; start += 16384) {
          MindMap.appendNativeJmmChunk(btoa(String.fromCharCode(...binary.subarray(start, start + 16384))));
        }
        const metadata = MindMap.stageNativeJmm('Archive example.jmm');
        const result = MindMap.openNativeJmm(null);
        return { metadata, result, attachments: nodes.filter(n => n.attachment).map(n => n.attachment.name) };
      }, [...bytes]);
      assert.equal(nativeImport.metadata.documentId, archive.map.documentId);
      assert.equal(nativeImport.result.opened, true);
      assert.deepEqual(nativeImport.attachments, ['Meeting notes.txt']);

      await preview.reload();
      await preview.waitForFunction(() => worldStack.length === 1);
      const openPicker = preview.waitForEvent('filechooser');
      await preview.locator('#tbBack').click();
      await preview.getByRole('button', { name: 'Import JMM' }).click();
      await (await openPicker).setFiles({ name: 'Archive example.jmm', mimeType: 'application/zip', buffer: bytes });
      const note = preview.locator('.node').filter({ hasText: 'Archive details' });
      const restored = note.locator('.note-image-clip img');
      await restored.waitFor();
      assert.equal(await restored.getAttribute('src'), image);
      assert.deepEqual(await restored.evaluate(el => [el.offsetWidth, el.offsetHeight, el.parentElement.offsetWidth, el.parentElement.offsetHeight]), [152, 76, 120, 58]);
      assert.deepEqual(await note.locator('table td').allTextContents(), ['Coffee', '4.50']);
      await attachment.getByRole('button', { name: 'Attachment actions' }).click();
      const savingFile = preview.waitForEvent('download');
      await preview.locator('#attachmentMenu').getByRole('button', { name: 'Save attachment', exact: true }).click();
      const savedFile = await savingFile;
      assert.equal(savedFile.suggestedFilename(), 'Meeting notes.txt');
      assert.deepEqual(await readFile(await savedFile.path()), documentBytes);
    } finally {
      await preview.close();
    }
  });

  test('Android working map checkpoint restores nested selection, active edits, ink, and attachments', async () => {
    const preview = await browser.newPage({ viewport: { width: 520, height: 780 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(8000);
    const documentId = '78b439c0-a810-4a3c-95f0-c501d5929490';
    const attachment = Buffer.from('Meeting notes\n'.repeat(24000)).toString('base64');
    async function restartFromCheckpoint() {
      const chunks = await preview.evaluate(() => {
        const exportChunk = MindMap.readNativeExportChunk(0);
        const size = MindMap.prepareNativeRecovery();
        if (MindMap.readNativeExportChunk(0) !== exportChunk) throw new Error('Checkpoint overwrote a pending file export');
        const chunks = [];
        for (let offset = 0; offset < size; offset += 256 * 1024) chunks.push(MindMap.readNativeRecoveryChunk(offset));
        MindMap.finishNativeRecovery(true);
        if (MindMap.prepareNativeRecovery() !== 0) throw new Error('An unchanged checkpoint was staged again');
        return chunks;
      });
      assert.ok(chunks.length >= 2);
      await preview.reload();
      assert.equal(await preview.evaluate(chunks => {
        MindMap.beginNativeJmm();
        for (const chunk of chunks) MindMap.appendNativeJmmChunk(chunk);
        return MindMap.restoreNativeRecovery();
      }, chunks), true);
    }
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(({ documentId, attachment }) => {
        loadJsonData({ schemaVersion: 2, documentId, name: 'Working map', nodes: [
          { id: 7300, titleHtml: 'Canvas', bodyType: 'canvas', rolledUp: false },
          { id: 7301, titleHtml: 'Nested note', parentId: 7300, inBody: true, isNestedMapRoot: true, rolledUp: false,
            bodyHtml: '<p><strong>Original</strong> <span class="formula-value" data-formula="=SUM(1,3)">4</span></p>' },
          { id: 7302, titleHtml: 'Meeting notes.txt', parentId: 7300,
            attachment: { name: 'Meeting notes.txt', mimeType: 'text/plain', content: attachment } }
        ] });
        MindMap.prepareNativeJmm();
        const [, note] = nodes;
        setMaximized(true, nodes[0]);
        setMaximized(true, note);
        openTiptapEditor(note, 'body');
      }, { documentId, attachment });
      await preview.locator('.node.editing .ProseMirror').click();
      await preview.keyboard.press('End');
      await preview.keyboard.insertText(' Unsaved draft');
      await preview.evaluate(() => {
        const text = tiptapEditor.view.dom.querySelector('strong').firstChild;
        getSelection().setBaseAndExtent(text, 1, text, 4);
      });
      await restartFromCheckpoint();
      await preview.waitForFunction(() => getSelection().toString() === 'rig');
      assert.deepEqual(await preview.evaluate(expectedAttachment => ({
        documentId: activeJmmId, title: currentMapName, selected: selected.id,
        frames: [editorSaved.previous.node.id, editorSaved.node.id],
        text: tiptapEditor.view.dom.textContent.trim(), style: tiptapEditor.getHTML().includes('<strong>Original</strong>'),
        formula: tiptapEditor.view.dom.querySelector('[data-formula]')?.dataset.formula,
        attachmentIntact: nodes.find(n => n.id === 7302).attachment.content === expectedAttachment
      }), attachment), { documentId, title: 'Working map', selected: 7301, frames: [7300, 7301],
        text: 'Original 4 Unsaved draft', style: true, formula: '=SUM(1,3)', attachmentIntact: true });

      await preview.evaluate(() => {
        closeTiptapEditor({ reflow: false });
        const canvasNode = editorSaved.node;
        if (canvasNode.rolledUp) canvasNode.setRolled(false, { animate: false });
        startCanvasAnnotation(canvasNode);
      });
      const ink = preview.locator('#inkOverlay');
      await ink.waitFor();
      const surface = await ink.boundingBox();
      await preview.mouse.move(surface.x + 32, surface.y + 40);
      await preview.mouse.down();
      await preview.mouse.move(surface.x + 90, surface.y + 80, { steps: 8 });
      await preview.mouse.up();
      assert.equal(await preview.evaluate(() => inkOverlay.strokes.length), 1);
      await restartFromCheckpoint();
      assert.deepEqual(await preview.evaluate(() => [bodyAnnotationNode.id, inkOverlay.strokes.length]), [7300, 1]);
      const finalMap = await preview.evaluate(() => {
        const { size } = MindMap.prepareNativeJmm();
        const bytes = new Uint8Array(size);
        for (let offset = 0; offset < size; offset += 256 * 1024) {
          bytes.set(Uint8Array.from(atob(MindMap.readNativeExportChunk(offset)), ch => ch.charCodeAt(0)), offset);
        }
        return JSON.parse(fflate.strFromU8(fflate.unzipSync(bytes)['map.json']));
      });
      assert.equal(finalMap.recovery, undefined);
      assert.match(finalMap.nodes.find(n => n.id === 7300).bodyHtml, /body-ink/);
      assert.match(finalMap.nodes.find(n => n.id === 7301).bodyHtml, /Unsaved draft/);
    } finally {
      await preview.close();
    }
  });

  test('long-press Paste replaces the editor selection with clipboard text', async () => {
    for (const native of [false, true]) {
      const preview = await browser.newPage({
        viewport: { width: 720, height: 760 }, isMobile: true, hasTouch: true,
        permissions: ['clipboard-read', 'clipboard-write']
      });
      try {
        if (native) {
          await preview.route(MAP_URL, async route => {
            const response = await route.fetch();
            const body = (await response.text())
              .replace("location.href = 'mindnote:paste-text';",
                "queueMicrotask(() => MindMap.finishNativeClipboardRead('clipboard <text>'));");
            await route.fulfill({ response, body });
          });
        }
        await preview.goto(MAP_URL);
        await preview.evaluate(async native => {
          if (native) MindMap.enableNativeMapLibrary(null, null, true);
          else await navigator.clipboard.writeText('clipboard <text>');
          loadJsonData({ schemaVersion: 2, nodes: [
            { id: 8530, titleHtml: 'Paste here', bodyHtml: '<p>Before word after</p>',
              bodyW: 340, bodyH: 200, rolledUp: false }
          ] });
          selectAndPan(nodes[0]);
          openTiptapEditor(nodes[0], 'body');
        }, native);
        const editor = preview.locator('.ProseMirror[contenteditable="true"]');
        const point = await editor.locator('p').first().evaluate(paragraph => {
          const range = document.createRange();
          range.setStart(paragraph.firstChild, 7);
          range.setEnd(paragraph.firstChild, 11);
          tiptapEditor.focusSelection(range);
          const rect = range.getBoundingClientRect();
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        });
        const touch = await preview.context().newCDPSession(preview);
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
        const paste = preview.locator('.type-menu').getByRole('button', { name: 'Paste', exact: true });
        await paste.waitFor();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await paste.tap();
        await editor.getByText('Before clipboard <text> after', { exact: true }).waitFor();
        await preview.getByRole('button', { name: 'Done', exact: true }).tap();
        assert.match(await preview.evaluate(() => nodes[0].bodyHtml), /Before clipboard &lt;text&gt; after/);
      } finally {
        await preview.close();
      }
    }
  });

  test('long-press Copy and Cut use the selected editor text and Paste restores it', async () => {
    const preview = await browser.newPage({
      viewport: { width: 720, height: 760 }, isMobile: true, hasTouch: true,
      permissions: ['clipboard-read', 'clipboard-write']
    });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8530, titleHtml: 'Clipboard', bodyHtml: '<p>Before <strong>selected words</strong> after</p>',
            bodyW: 340, bodyH: 200, rolledUp: false }
        ] });
        selectAndPan(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      const editor = preview.locator('.ProseMirror[contenteditable="true"]');
      const menu = preview.locator('.type-menu');
      const touch = await preview.context().newCDPSession(preview);
      const hold = async (point, action) => {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
        const item = menu.getByRole('button', { name: action, exact: true });
        await item.waitFor();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await item.tap();
      };
      const firstWord = await editor.locator('strong').evaluate(element => {
        const range = document.createRange();
        range.setStart(element.firstChild, 0);
        range.setEnd(element.firstChild, 8);
        const rect = range.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });
      await hold(firstWord, 'Copy');
      assert.equal(await preview.evaluate(() => navigator.clipboard.readText()), 'selected');
      assert.equal(await editor.locator('strong').textContent(), 'selected words');
      const selection = await editor.locator('strong').evaluate(element => {
        const range = document.createRange();
        range.selectNodeContents(element);
        tiptapEditor.focusSelection(range);
        const rect = range.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });
      await hold(selection, 'Cut');
      assert.equal(await preview.evaluate(() => navigator.clipboard.readText()), 'selected words');
      assert.equal(await editor.locator('p').first().textContent(), 'Before  after');
      const body = await editor.boundingBox();
      await hold({ x: body.x + 35, y: body.y + 65 }, 'Paste');
      await editor.getByText('selected words', { exact: true }).waitFor();
    } finally {
      await preview.close();
    }
  });

  test('map and body creation menus offer floating node types on right-click and long press', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 620 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Free placement', nodes: [
          { id: 7170, titleHtml: 'Owner', bodyHtml: '<p>Original text</p>', rolledUp: false, bodyW: 310, bodyH: 245 }
        ] });
        select(nodes[0]);
      });
      assert.equal(await preview.getByRole('button', { name: 'Add floating map' }).count(), 0);
      const menu = preview.locator('.type-menu');
      await preview.mouse.dblclick(640, 310);
      assert.equal(await preview.evaluate(() => nodes.length), 1);
      await preview.mouse.click(640, 310, { button: 'right' });
      await menu.getByRole('button', { name: /Query/ }).click();
      assert.deepEqual(await preview.evaluate(() => [selected.bodyType, selected.isFloatingRoot, selected.parent]), ['query', true, null]);
      const touch = await preview.context().newCDPSession(preview);
      const beforeHold = await preview.evaluate(() => [canvas.scrollLeft, canvas.scrollTop]);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 650, y: 460 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 656, y: 468 }] });
      await menu.waitFor();
      assert.deepEqual(await preview.evaluate(() => [canvas.scrollLeft, canvas.scrollTop]), beforeHold);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await menu.getByRole('button', { name: /Document/ }).tap();
      assert.deepEqual(await preview.evaluate(() => [selected.bodyType, selected.isFloatingRoot, selected.parent]), ['document', true, null]);

      await preview.mouse.click(580, 120, { button: 'right' });
      const imagePicker = preview.waitForEvent('filechooser');
      await menu.getByRole('button', { name: 'Image', exact: true }).click();
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGO0WNzOwMAAAAapAWQdNkvYAAAAAElFTkSuQmCC';
      await (await imagePicker).setFiles({ name: 'Canvas image.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
      const image = preview.locator('.node .note-attachment-image img[alt="Canvas image.png"]');
      await image.waitFor();
      assert.deepEqual(await preview.evaluate(() => [selected.isFloatingRoot, selected.attachment.mimeType]), [true, 'image/png']);

      await preview.evaluate(() => { select(nodes[0]); panToNodeInstant(nodes[0]); openTiptapEditor(nodes[0], 'body'); });
      const box = await preview.locator('.node.editing .body-content').boundingBox();
      await preview.mouse.click(box.x + 40, box.y + 110, { button: 'right' });
      assert.equal(await menu.getByRole('button', { name: 'Center map', exact: true }).count(), 0);
      await menu.getByRole('button', { name: /Canvas/ }).click();
      assert.deepEqual(await preview.evaluate(() => [selected.bodyType, selected._inBody, selected.parent.id]), ['canvas', true, 7170]);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 145, y: box.y + 170 }] });
      await menu.waitFor();
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await menu.getByRole('button', { name: /Document/ }).tap();
      const view = () => preview.evaluate(() => nodes.map(n => [n.id, n.parent?.id, n.bodyType, !!n._inBody, n.x, n.y]).sort((a, b) => a[0] - b[0]));
      const before = await view();
      assert.equal(before.filter(node => node[1] === 7170 && node[3]).length, 2);
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.deepEqual(await view(), before);
      assert.match(await preview.locator('.node').filter({ hasText: 'Owner' }).locator(':scope > .body > .body-content').textContent(), /Original text/);
      assert.equal(await image.getAttribute('src'), `data:image/png;base64,${png}`);
    } finally {
      await preview.close();
    }
  });

  test('reparent drops offer Move, Copy, Link and Shadow and keep both placement types in JMM', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 720 }, hasTouch: true });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Drop actions', nodes: [
          { id: 7590, titleHtml: 'Root', x: 430, y: 360 },
          { id: 7591, titleHtml: 'Branch', parentId: 7590, x: 770, y: 380, side: 'right' },
          { id: 7592, titleHtml: 'Child', parentId: 7591, x: 980, y: 438, side: 'right',
            bodyHtml: '<p><strong>Rich content</strong></p>' },
          { id: 7593, titleHtml: 'Target', parentId: 7590, x: 180, y: 280, side: 'left', rolledUp: false,
            bodyW: 240, bodyH: 230, bodyHtml: '<p>Drop below this line.</p>' },
          { id: 7594, titleHtml: 'Original view', parentId: 7590, x: 180, y: 590, side: 'left', shadowSourceId: 7591 }
        ] });
        restoreJmmViewport({ zoom: .8, originX: 0, originY: 0, centerX: 610, centerY: 444 });
      });
      const title = name => preview.locator('.node .titlebar > .title').filter({ hasText: new RegExp('^' + name + '$') }).first();
      const menu = preview.locator('#dropActionMenu');
      const holdAndDrop = async (from, x, y) => {
        await title(from).hover();
        const rect = await title(from).boundingBox();
        await preview.mouse.down();
        await preview.waitForFunction(() => drag?.reparentMode).catch(async error => {
          const state = await preview.evaluate(() => ({gesture, drag: drag?.n?.text, nodes: nodes.map(n => [n.id,n.text,n.x,n.y])}));
          throw new Error('Hold ' + from + ' at ' + JSON.stringify(rect) + ' ' + JSON.stringify(state) + ' ' + error.message);
        });
        await preview.mouse.move(x, y, { steps: 12 });
        const destination = await preview.evaluate(({x,y}) => {
          const drop = dropDestination({ clientX: x, clientY: y }, drag.n);
          return { drop: drop && [drop.type, drop.parent.id], hits: document.elementsFromPoint(x, y).slice(0,8).map(e => [e.id, e.getAttribute('class')]) };
        }, {x,y});
        await preview.mouse.up();
        assert.equal(await menu.count(), 1, JSON.stringify({ from, x, y, destination }));
      };
      const targetBox = await title('Target').boundingBox();
      const x = targetBox.x + targetBox.width / 2;
      const y = targetBox.y + targetBox.height / 2;
      const before = await preview.evaluate(() => nodes.map(n => [n.id, n.parent?.id, n.x, n.y]));
      await holdAndDrop('Branch', x, y);
      assert.deepEqual(await menu.getByRole('button').allTextContents(), ['Move', 'Copy', 'Link', 'Shadow']);
      assert.deepEqual(await preview.evaluate(() => nodes.map(n => [n.id, n.parent?.id, n.x, n.y])), before);
      await preview.keyboard.press('Escape');
      assert.equal(await menu.count(), 0);

      await holdAndDrop('Branch', x, y);
      await menu.getByRole('button', { name: 'Copy' }).click();
      assert.equal(await preview.evaluate(() => {
        const branch = nodes.find(n => n.id === 7593).children.find(n => n.text === 'Branch');
        return branch?.children[0]?.bodyHtml;
      }), '<p><strong>Rich content</strong></p>');

      const target = () => preview.evaluate(async () => {
        await Promise.all(document.getElementById('content').getAnimations({subtree:true}).map(animation => animation.finished.catch(() => {})));
        const rect = nodes.find(n => n.id === 7593).el.querySelector(':scope > .body').getBoundingClientRect();
        return { x: rect.left + 55, y: rect.top + 120 };
      });
      let body = await target();
      await holdAndDrop('Branch', body.x, body.y);
      await menu.getByRole('button', { name: 'Link' }).click();
      assert.equal(await preview.evaluate(() => nodes.filter(n => n._inBody && n.nodeLinkId === 7591).length), 1);

      body = await target();
      await holdAndDrop('Branch', body.x, body.y);
      await menu.getByRole('button', { name: 'Shadow', exact: true }).click();
      assert.equal(await preview.evaluate(() => nodes.filter(n => n._inBody && n._source?.id === 7591).length), 1);

      body = await target();
      await holdAndDrop('Original view', body.x, body.y);
      assert.deepEqual(await menu.getByRole('button').allTextContents(), ['Move', 'Copy', 'Link']);
      await menu.getByRole('button', { name: 'Move' }).click();
      const stableStructure = () => preview.evaluate(() => nodes
        .map(n => [n.id, n.parent?.id ?? null, !!n._inBody, n._source?.id ?? null, n.nodeLinkId ?? null])
        .sort((a, b) => a[0] - b[0]));
      const structure = await stableStructure();
      assert.ok(structure.some(([id, parent, inBody]) => id === 7594 && parent === 7593 && inBody));
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.deepEqual(await stableStructure(), structure);
    } finally {
      await preview.close();
    }
  });

  test('shadowing Progress Description into Timeline Description preserves the outer layout', async () => {
    const preview = await browser.newPage({ viewport: { width: 430, height: 860 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.waitForTimeout(550); // The demo centers itself during startup.
      const ids = await preview.evaluate(() => {
        const description = title => nodes.find(n => n.text === title).children.find(n => n.text === 'Description');
        const target = description('Timeline');
        const source = description('Progress');
        select(target);
        target.setRolled(false, { animate: false });
        layoutHierarchical(nodes[0]);
        restoreJmmViewport({ zoom: 0.67, originX: 0, originY: 0, centerX: target.x + 100, centerY: (target.y + source.y) / 2 });
        return { target: target.id, source: source.id };
      });
      const outerLayout = () => preview.evaluate(() => ({
        positions: nodes.filter(n => !n._inBody && n.el.isConnected).map(n => [n.id, n.x, n.y]).sort((a, b) => a[0] - b[0]),
        bounds: { ...content._bounds },
        viewport: readJmmViewport()
      }));
      const points = await preview.evaluate(async ids => {
        const source = nodes.find(n => n.id === ids.source);
        const target = nodes.find(n => n.id === ids.target);
        await Promise.allSettled([...source.el.getAnimations(), ...target.el.getAnimations({ subtree: true })].map(animation => animation.finished));
        const title = source.el.querySelector(':scope > .titlebar > .title').getBoundingClientRect();
        const body = target.el.querySelector(':scope > .body').getBoundingClientRect();
        return {
          start: { x: title.left + title.width / 2, y: title.top + title.height / 2 },
          end: { x: body.left + body.width * 0.66, y: body.top + body.height / 2 }
        };
      }, ids);
      const before = await outerLayout();
      const touch = await preview.context().newCDPSession(preview);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [points.start] });
      await preview.waitForFunction(() => drag?.reparentMode);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [points.end] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await preview.locator('#dropActionMenu').getByRole('button', { name: 'Shadow', exact: true }).tap();
      assert.deepEqual(await outerLayout(), before);

      const inspectShadow = () => preview.evaluate(ids => {
        const target = nodes.find(n => n.id === ids.target);
        const body = target.el.querySelector(':scope > .body.open');
        const shadow = target.children.find(n => n._source?.id === ids.source);
        const layer = body?.querySelector(':scope > .body-canvas');
        return {
          id: shadow?.id,
          mounted: !!layer && shadow?.el.parentElement === layer,
          fits: !!body && !!shadow && shadow.x >= 0 && shadow.x + nodeW(shadow) <= body.clientWidth,
          text: shadow?.bodyHtml
        };
      }, ids);
      const shadow = await inspectShadow();
      assert.ok(shadow.mounted && shadow.fits);
      assert.match(shadow.text, /Progress bar/);

      await preview.evaluate(() => layoutHierarchical(nodes[0]));
      assert.deepEqual(await outerLayout(), before);
      await preview.evaluate(() => {
        const note = nodes.find(n => n.text === 'References');
        shiftNode(note, 30, 0);
        setNodePos(note);
      });
      const customized = (await outerLayout()).positions;
      await preview.evaluate(async () => {
        doUndo();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      assert.equal((await inspectShadow()).id, undefined);
      assert.deepEqual((await outerLayout()).positions, customized);
      await preview.evaluate(() => doRedo());
      assert.deepEqual(await inspectShadow(), shadow);
      assert.deepEqual((await outerLayout()).positions, customized);
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.deepEqual(await inspectShadow(), shadow);
      assert.deepEqual((await outerLayout()).positions, customized);
    } finally {
      await preview.close();
    }
  });

  async function openBodyShadowFixture(preview) {
    await preview.goto(MAP_URL);
    await preview.waitForFunction(() => initComplete);
    await preview.evaluate(() => {
      loadJsonData({ schemaVersion: 2, name: 'Embedded shadow', nodes: [
        { id: 7700, titleHtml: 'Root' },
        { id: 7701, parentId: 7700, titleHtml: 'Host note', side: 'right', bodyHtml: '<p>Host text.</p>',
          bodyW: 215, bodyH: 170, rolledUp: false },
        { id: 7702, parentId: 7700, titleHtml: 'Other branch', side: 'right' },
        { id: 7703, parentId: 7700, titleHtml: 'Source', side: 'left' },
        { id: 7704, parentId: 7701, titleHtml: 'Shadow', shadowSourceId: 7703, inBody: true, isNestedMapRoot: true,
          side: 'right', x: 26, y: 74 }
      ] });
      select(nodes.find(n => n.id === 7701));
      panToNodeInstant(selected);
    });
  }

  test('resizing a note with a body shadow reflows the outer branch', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    try {
      await openBodyShadowFixture(preview);
      const geometry = () => preview.evaluate(() => {
        const owner = nodes.find(n => n.id === 7701);
        const shadow = nodes.find(n => n.id === 7704);
        const sibling = nodes.find(n => n.id === 7702);
        return { height: owner.bodyH, bottom: owner.y + nodeH(owner), siblingY: sibling.y, inner: [shadow.x, shadow.y] };
      });
      const before = await geometry();
      const grip = await preview.locator('.node.selected > .body > .resize').boundingBox();
      const x = grip.x + grip.width / 2, y = grip.y + grip.height / 2;
      await preview.mouse.move(x, y);
      await preview.mouse.down();
      await preview.mouse.move(x + 20, y + 70, { steps: 8 });
      await preview.mouse.up();
      const resized = await geometry();
      assert.equal(resized.height, before.height + 70);
      assert.ok(resized.siblingY >= resized.bottom && resized.siblingY > before.siblingY);
      assert.deepEqual(resized.inner, before.inner);
    } finally {
      await preview.close();
    }
  });

  test('adding a child through a body shadow reveals it in the same body and at the source', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    try {
      await openBodyShadowFixture(preview);
      await preview.locator('.body-canvas .title').getByText('Shadow', { exact: true }).click();
      await preview.locator('#btnAddChild').click();
      const created = await preview.evaluate(() => ({
        shadowId: selected.id,
        sourceId: selected._source?.id,
        shadowParent: selected.parent.id,
        sourceParent: selected._source?.parent.id
      }));
      assert.equal(created.shadowParent, 7704);
      assert.equal(created.sourceParent, 7703);

      const expectReachable = () => preview.waitForFunction(id => {
        const child = nodes.find(node => node.id === id);
        const viewport = nodes.find(node => node.id === 7701).el.querySelector(':scope > .body > .body-content');
        const layer = viewport.parentElement.querySelector(':scope > .body-canvas');
        if (child?.el.parentElement !== layer) return false;
        const title = child.el.querySelector(':scope > .titlebar').getBoundingClientRect();
        const area = viewport.getBoundingClientRect();
        const hit = document.elementFromPoint(title.left + title.width / 2, title.top + title.height / 2);
        return selected === child && viewport.scrollLeft > 0 && title.left >= area.left - 1
          && title.right <= area.left + viewport.clientWidth + 1 && hit?.closest('.node') === child.el;
      }, created.shadowId);
      await expectReachable();
      await preview.keyboard.press('ArrowLeft');
      await preview.waitForFunction(() => selected?.id === 7704);
      const fold = preview.locator('.body-canvas .node.selected > .fold');
      await fold.click();
      assert.equal(await preview.evaluate(id => nodes.find(n => n.id === id).el.isConnected, created.shadowId), false);
      await fold.click();
      await preview.keyboard.press('ArrowRight');
      await expectReachable();

      await preview.keyboard.press('Control+z');
      assert.equal(await preview.evaluate(id => nodes.some(node => node.id === id || node._sourceId === id), created.sourceId), false);
      await preview.keyboard.press('Control+Shift+z');
      await expectReachable();

      await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        const parent = nodes.find(n => n.id === 7704);
        selectAndPan(parent);
      });
      await preview.keyboard.press('ArrowRight');
      await expectReachable();
      assert.equal(await preview.evaluate(id => nodes.find(n => n.id === id).parent.id, created.sourceId), 7703);

      await preview.evaluate(id => {
        const olderMap = JSON.parse(MindMap.prepareJmmSave().content);
        delete olderMap.documentId;
        Object.assign(olderMap.nodes.find(node => node.id === id), { inBody: false, x: -200, y: 1200 });
        olderMap.nodes.find(node => node.id === 7701).rolledUp = false;
        loadJsonData(olderMap);
        selectAndPan(nodes.find(node => node.id === 7704));
      }, created.shadowId);
      await preview.keyboard.press('ArrowRight');
      await expectReachable();
    } finally {
      await preview.close();
    }
  });

  test('a held drag over the current body repositions the nested node without drop actions', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    try {
      await openBodyShadowFixture(preview);
      const position = () => preview.evaluate(() => {
        const node = nodes.find(item => item.id === 7704);
        return [node.x, node.y, node.parent.id];
      });
      const before = await position();
      const title = preview.locator('.body-canvas .title').getByText('Shadow', { exact: true });
      await title.hover();
      const box = await title.boundingBox();
      await preview.mouse.down();
      await preview.waitForFunction(() => drag?.reparentMode);
      await preview.mouse.move(box.x + box.width / 2 + 24, box.y + box.height / 2 + 34, { steps: 6 });
      assert.equal(await preview.locator('.drop-highlight').count(), 0);
      await preview.mouse.up();
      assert.equal(await preview.locator('#dropActionMenu').count(), 0);
      assert.deepEqual(await position(), [before[0] + 24, before[1] + 34, before[2]]);
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.deepEqual(await position(), [before[0] + 24, before[1] + 34, before[2]]);
    } finally {
      await preview.close();
    }
  });

  test('document text flows around an embedded PDF moved by its titleless body frame', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 850 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(content => {
        loadJsonData({ schemaVersion: 2, name: 'Flow around reference', nodes: [
          { id: 7780, titleHtml: 'Document', bodyType: 'document', bodyW: 410, bodyH: 540,
            bodyHtml: '<p>Start of the document. </p>', rolledUp: false },
          { id: 7781, parentId: 7780, titleHtml: 'PDF', titleHidden: true, bodyType: 'attachment',
            x: 45, y: 87, bodyW: 255, bodyH: 150, inBody: true, isNestedMapRoot: true, rolledUp: false,
            attachment: { name: 'Reference.pdf', mimeType: 'application/pdf', content } }
        ] });
        selectAndPan(nodes[0]);
      }, pdfFixture([[400, 550]]).toString('base64'));
      await preview.getByRole('button', { name: 'View PDF', exact: true }).click();
      await preview.locator('.pdf-page').getByRole('img').waitFor();
      await preview.evaluate(() => {
        select(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      const editable = preview.locator('#content > .node > .body > .body-content > .ProseMirror[contenteditable="true"]');
      await editable.waitFor();
      const readFlow = () => preview.evaluate(() => {
        const pdf = nodes[1];
        const bounds = pdf.el.getBoundingClientRect();
        const note = nodes[0].el.querySelector(':scope > .body > .body-content');
        const range = document.createRange();
        range.selectNodeContents(note.querySelector('.ProseMirror p'));
        const lines = [...new Map([...range.getClientRects()].filter(rect => rect.width > 0)
          .map(rect => [rect.top, rect])).values()];
        return {
          y: pdf.y,
          height: pdf.bodyH,
          above: lines.filter(rect => rect.bottom <= bounds.top).length,
          below: lines.filter(rect => rect.top >= bounds.bottom).length,
          overlaps: lines.some(rect => rect.bottom > bounds.top && rect.top < bounds.bottom)
        };
      });
      const original = await readFlow();
      await editable.locator('p').first().evaluate(paragraph => {
        const caret = document.createRange();
        caret.selectNodeContents(paragraph);
        caret.collapse(false);
        tiptapEditor.focusSelection(caret);
      });
      await preview.keyboard.insertText(' ' + 'Text keeps flowing in the document. '.repeat(24).trimEnd());
      assert.equal(await editable.locator('p').filter({ hasText: /\S/ }).count(), 1);
      const typed = await readFlow();
      assert.equal(typed.y, original.y);
      assert.ok(typed.above > 0 && typed.below > 0 && !typed.overlaps, JSON.stringify(typed));
      await preview.locator('#tbDone').click();
      const committed = await readFlow();
      assert.equal(committed.y, typed.y);
      assert.ok(committed.above > 0 && committed.below > 0 && !committed.overlaps, JSON.stringify(committed));

      const body = preview.locator('#content > .node > .body > .body-canvas > .node.title-hidden > .body.open');
      const frame = await body.boundingBox();
      const x = frame.x + 5, y = frame.y + 38;
      assert.equal(await body.evaluate((element, point) => document.elementFromPoint(point.x, point.y)
        === element.querySelector(':scope > .body-frame-grip'), { x, y }), true);
      const touch = await preview.context().newCDPSession(preview);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + 25 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + 64 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const moved = await readFlow();
      assert.equal(moved.y, committed.y + 64);
      assert.equal(moved.height, committed.height);
      assert.ok(moved.above > committed.above && moved.below < committed.below && !moved.overlaps, JSON.stringify(moved));

      const grip = await body.locator(':scope > .resize').boundingBox();
      await preview.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
      await preview.mouse.down();
      await preview.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2 + 24, { steps: 5 });
      await preview.mouse.up();
      const resized = await readFlow();
      assert.equal(resized.y, moved.y);
      assert.equal(resized.height, moved.height + 24);
      assert.equal(resized.overlaps, false);
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.equal(await preview.evaluate(() => nodes.find(node => node.id === 7781).y), moved.y);
    } finally {
      await preview.close();
    }
  });

  test('editing a containing note keeps its embedded PDF visible at the same reading position', async () => {
    const preview = await browser.newPage({ viewport: { width: 1040, height: 800 } });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(content => {
        loadJsonData({ schemaVersion: 2, name: 'Embedded reading position', nodes: [
          { id: 7790, titleHtml: 'Notes', bodyType: 'document', bodyW: 400, bodyH: 400,
            bodyHtml: '<p>Notes above the PDF</p>', rolledUp: false },
          { id: 7791, parentId: 7790, titleHtml: 'Reference', x: 50, y: 76, bodyW: 285, bodyH: 210,
            inBody: true, isNestedMapRoot: true, rolledUp: false,
            attachment: { name: 'Reference.pdf', mimeType: 'application/pdf', content } }
        ] });
        selectAndPan(nodes[0]);
      }, pdfFixture(Array.from({ length: 4 }, () => [480, 720])).toString('base64'));
      await preview.getByRole('button', { name: 'View PDF', exact: true }).click();
      const pdf = preview.locator('.body-canvas > .node > .body > .pdf-scroll');
      await pdf.getByRole('img', { name: 'Page 1 of 4 in Reference.pdf' }).waitFor();
      const next = pdf.getByRole('button', { name: 'Next PDF page' });
      await next.click();
      await next.click();
      const pageThree = pdf.getByRole('img', { name: 'Page 3 of 4 in Reference.pdf' });
      await pageThree.waitFor();
      await pdf.evaluate(host => { host.scrollTop += 58; });
      await preview.waitForFunction(() => nodes[1].pdfPreview.page === 3 && nodes[1].pdfPreview.offset > 0.1);
      const state = async () => pdf.evaluate(host => ({
        top: host.scrollTop,
        position: nodes[1].pdfPreview,
        visible: host.querySelector('[aria-label="Page 3 of 4 in Reference.pdf"]')?.getClientRects().length > 0
      }));
      const before = await state();
      assert.equal(before.visible, true);

      const note = preview.locator('#content > .node > .body > .body-content');
      await preview.evaluate(() => {
        select(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      await note.locator('.ProseMirror[contenteditable="true"]').waitFor();
      await preview.waitForFunction(() => document.activeElement === tiptapEditor?.view.dom);
      await preview.keyboard.insertText('Updated ');
      assert.deepEqual(await state(), before);
      await preview.locator('#tbDone').click();
      await note.locator('.live-preview').waitFor();
      assert.match(await note.innerText(), /Updated/);
      assert.deepEqual(await state(), before);
      await pageThree.waitFor();
    } finally {
      await preview.close();
    }
  });

  test('a reparent drag stays visible beyond the source body and leaves drop targets reachable', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 720 }, hasTouch: true });
    preview.setDefaultTimeout(10000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Reparent preview', nodes: [
          { id: 7910, titleHtml: 'Map', x: 380, y: 200, branchLayout: 'absolute' },
          { id: 7911, titleHtml: 'Source body', parentId: 7910, x: 240, y: 275, rolledUp: false,
            bodyType: 'canvas', bodyW: 250, bodyH: 180 },
          { id: 7912, titleHtml: 'Drag this', parentId: 7911, x: 28, y: 65, inBody: true, isNestedMapRoot: true },
          { id: 7913, titleHtml: 'Destination', parentId: 7910, x: 630, y: 280 }
        ] });
        restoreJmmViewport({ zoom: 0.85, originX: 0, originY: 0, centerX: 470, centerY: 352 });
      });
      const point = async name => {
        const rect = await preview.locator('.titlebar > .title').getByText(name, { exact: true }).boundingBox();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      };
      const touch = await preview.context().newCDPSession(preview);
      const send = (type, touchPoints) => touch.send('Input.dispatchTouchEvent', { type, touchPoints });
      const overlay = preview.locator('body > .reparent-drag-preview');
      const start = await point('Drag this');
      const target = await point('Destination');
      const hold = async () => {
        await send('touchStart', [start]);
        await preview.waitForFunction(() => drag?.reparentMode);
      };
      await hold();
      const original = await overlay.locator('.node').boundingBox();
      const between = { x: target.x - 36, y: target.y + 85 };
      await send('touchMove', [between]);
      const moved = await overlay.locator('.node').boundingBox();
      const body = await preview.locator('.canvas-viewport.open').boundingBox();
      assert.ok(moved.x > body.x + body.width);
      assert.ok(Math.abs((moved.x - original.x) - (between.x - start.x)) < 2);
      assert.ok(Math.abs((moved.y - original.y) - (between.y - start.y)) < 2);
      await send('touchCancel', []);
      assert.equal(await overlay.count(), 0);
      assert.equal(await preview.locator('.reparent-drag-source').count(), 0);

      await hold();
      await send('touchMove', [target]);
      assert.equal(await preview.evaluate(({ x, y }) =>
        document.elementFromPoint(x, y)?.closest('.node') === nodes.find(n => n.id === 7913).el, target), true);
      await send('touchEnd', []);
      assert.equal(await overlay.count(), 0);
      await preview.locator('#dropActionMenu').getByRole('button', { name: 'Move', exact: true }).tap();
      assert.deepEqual(await preview.evaluate(() => {
        const node = nodes.find(n => n.id === 7912);
        return [node.parent.id, node._inBody];
      }), [7913, false]);
    } finally {
      await preview.close();
    }
  });

  test('editing a title reflows its source and shadows on the map and in both body types', async () => {
    const preview = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Shared title', nodes: [
          { id: 7710, titleHtml: 'Root' },
          { id: 7711, parentId: 7710, titleHtml: 'Source', side: 'left' },
          { id: 7712, parentId: 7711, titleHtml: 'Child', side: 'right' },
          { id: 7721, parentId: 7710, titleHtml: 'Source', shadowSourceId: 7711 },
          { id: 7722, parentId: 7721, titleHtml: 'Child', shadowSourceId: 7712 },
          { id: 7730, parentId: 7710, titleHtml: 'Text host', bodyHtml: '<p>Host text</p>', bodyW: 410, bodyH: 170, rolledUp: false },
          { id: 7731, parentId: 7730, titleHtml: 'Source', shadowSourceId: 7711, inBody: true, isNestedMapRoot: true, x: 28, y: 72 },
          { id: 7732, parentId: 7731, titleHtml: 'Child', shadowSourceId: 7712, inBody: true },
          { id: 7740, parentId: 7710, titleHtml: 'Canvas host', bodyType: 'canvas', bodyW: 400, bodyH: 150, rolledUp: false },
          { id: 7741, parentId: 7740, titleHtml: 'Source', shadowSourceId: 7711, inBody: true, isNestedMapRoot: true, x: 30, y: 45 },
          { id: 7742, parentId: 7741, titleHtml: 'Child', shadowSourceId: 7712, inBody: true }
        ] });
      });
      const read = () => preview.evaluate(() => [7711, 7721, 7731, 7741].map(id => {
        const node = nodes.find(item => item.id === id);
        const title = node.el.querySelector(':scope > .titlebar > .title');
        const width = parseFloat(node.el.style.width);
        const child = node.children[0];
        const path = document.querySelector(`[data-edge-key="tree-${id}-${child.id}"] path`);
        return { label: title.textContent, width, gap: child.x - node.x - width, edgeOffset: path.getPointAtLength(0).x - node.x - width };
      }));
      const rename = async (id, text) => {
        await preview.evaluate(id => {
          const node = nodes.find(item => item.id === id);
          select(node);
          openTiptapEditor(node, 'title');
          tiptapEditor.commands.focus();
        }, id);
        await preview.keyboard.press('Control+a');
        await preview.keyboard.insertText(text);
        await preview.locator('#tbDone').click();
      };
      const first = 'A substantially longer source title';
      await rename(7711, first);
      const expanded = await read();
      assert.ok(expanded.every(view => view.label === first && view.width > 180 && view.gap === 40 && view.edgeOffset === 0), JSON.stringify(expanded));
      await rename(7731, 'Short');
      const contracted = await read();
      assert.ok(contracted.every(view => view.label === 'Short' && view.width < 120 && view.gap === 40 && view.edgeOffset === 0), JSON.stringify(contracted));
      await preview.evaluate(() => doUndo());
      assert.deepEqual(await read(), expanded);
      await preview.evaluate(() => doRedo());
      assert.deepEqual(await read(), contracted);
    } finally {
      await preview.close();
    }
  });

  async function openScrollableBody(preview) {
    await preview.goto(MAP_URL);
    await preview.waitForFunction(() => initComplete);
    await preview.addStyleTag({ content: '.body-content::-webkit-scrollbar { width: 16px; height: 16px; } .body-content::-webkit-scrollbar-thumb { background: #777; }' });
    await preview.evaluate(() => {
      loadJsonData({ schemaVersion: 2, name: 'Scrollport', nodes: [
        { id: 7750, titleHtml: 'Host', bodyW: 246, bodyH: 142, rolledUp: false, bodyHtml: '<p>Host text.</p>' },
        { id: 7751, parentId: 7750, titleHtml: 'Wide and tall nested note', bodyHtml: '<p>Nested body.</p>',
          inBody: true, isNestedMapRoot: true, rolledUp: false, x: 105, y: 68, bodyW: 230, bodyH: 170 }
      ] });
      select(nodes[0]);
      panToNodeInstant(nodes[0]);
    });
    return preview.locator('#content > .node > .body > .body-content');
  }

  test('body scrollbars remain clickable when nested nodes cross both gutters', async () => {
    const scrollbarBrowser = await chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] });
    try {
      const preview = await scrollbarBrowser.newPage({ viewport: { width: 1000, height: 720 } });
      const host = await openScrollableBody(preview);
      const verify = () => host.evaluate(element => {
        const rect = element.getBoundingClientRect();
        const right = rect.left + element.clientWidth;
        const bottom = rect.top + element.clientHeight;
        const child = nodes.find(item => item.id === 7751).el;
        const childRect = child.getBoundingClientRect();
        const x = (Math.max(childRect.left, rect.left) + right) / 2;
        const y = (Math.max(childRect.top, rect.top) + bottom) / 2;
        const gutterX = (right + rect.right) / 2;
        const gutterY = (bottom + rect.bottom) / 2;
        return {
          gutters: [rect.right - right, rect.bottom - bottom],
          crosses: childRect.right > gutterX && childRect.bottom > gutterY,
          hits: [[x, y], [gutterX, y], [x, gutterY]].map(([px, py]) => child.contains(document.elementFromPoint(px, py)))
        };
      });
      const initial = await verify();
      assert.ok(initial.gutters.every(size => size === 16) && initial.crosses, JSON.stringify(initial));
      assert.deepEqual(initial.hits, [true, false, false]);
      const rect = await host.boundingBox();
      const dragThumb = async (x, y, dx, dy) => {
        await preview.mouse.move(x, y);
        await preview.mouse.down();
        await preview.mouse.move(x + dx, y + dy, { steps: 6 });
        await preview.mouse.up();
      };
      await dragThumb(rect.x + rect.width - 8, rect.y + 26, 0, 50);
      assert.ok(await host.evaluate(element => element.scrollTop > 0), 'Vertical thumb should scroll the note');
      await dragThumb(rect.x + 34, rect.y + rect.height - 8, 52, 0);
      assert.ok(await host.evaluate(element => element.scrollLeft > 0), 'Horizontal thumb should scroll the note');
      await host.evaluate(element => element.scrollTo({ left: 30, top: 40, behavior: 'instant' }));
      await preview.waitForFunction(() => nodes[0].el.querySelector('.body-canvas').style.transform === 'translate(-30px, -40px)');
      const scrolled = await verify();
      assert.ok(scrolled.crosses);
      assert.deepEqual(scrolled.hits, [true, false, false]);
    } finally {
      await scrollbarBrowser.close();
    }
  });

  test('dragging a scrollable note body pans the body with mouse and touch', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 720 }, hasTouch: true });
    try {
      const host = await openScrollableBody(preview);
      const state = () => host.evaluate(element => ({
        inner: [element.scrollLeft, element.scrollTop],
        outer: [canvas.scrollLeft, canvas.scrollTop, pinchScale],
        node: [nodes[1].x, nodes[1].y]
      }));
      const initial = await state();
      const box = await host.boundingBox();
      const x = box.x + 85, y = box.y + 85;
      await preview.mouse.move(x, y);
      await preview.mouse.down();
      await preview.mouse.move(x - 45, y - 55, { steps: 8 });
      await preview.mouse.up();
      const panned = await state();
      assert.deepEqual(panned, { ...initial, inner: [45, 55] });
      await host.evaluate(element => element.scrollTo(0, 0));
      const touch = await preview.context().newCDPSession(preview);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (const distance of [20, 40, 60]) {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - distance }] });
      }
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await preview.waitForFunction(() => nodes[0].el.querySelector('.body-content').scrollTop > 20);
      const touched = await state();
      assert.deepEqual(touched.outer, initial.outer);
      assert.deepEqual(touched.node, initial.node);

      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Reading a note', nodes: [
          { id: 7752, titleHtml: 'Long note', bodyW: 260, bodyH: 160, rolledUp: false, bodyHtml: '<p>Paragraph</p>'.repeat(15) }
        ] });
        showCachedPreview(nodes[0]);
        panToNodeInstant(nodes[0]);
      });
      const reading = host.locator('.live-preview');
      const text = await reading.boundingBox();
      await preview.mouse.move(text.x + 60, text.y + 90);
      await preview.mouse.down();
      await preview.mouse.move(text.x + 60, text.y + 40, { steps: 6 });
      await preview.mouse.up();
      assert.equal(await reading.evaluate(element => element.scrollTop), 50);
    } finally {
      await preview.close();
    }
  });

  test('touch panning beside an embedded PDF stays on the surrounding body in map view', async () => {
    const preview = await browser.newPage({ viewport: { width: 950, height: 720 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const touch = await preview.context().newCDPSession(preview);
      const swipeUp = async (x, y) => {
        const send = (type, touchPoints) => touch.send('Input.dispatchTouchEvent', { type, touchPoints });
        await send('touchStart', [{ x, y }]);
        for (const distance of [16, 32, 48, 64]) await send('touchMove', [{ x, y: y - distance }]);
        await send('touchEnd', []);
      };
      const pdf = preview.locator('.body-canvas > .node.title-hidden > .body');
      const content = pdf.locator(':scope > .pdf-scroll');
      for (const bodyType of ['richtext', 'canvas']) {
        await preview.evaluate(({ bodyType, bytes }) => {
          loadJsonData({ schemaVersion: 2, name: 'Nested panning', nodes: [
            { id: 7760, titleHtml: 'Outer note', bodyType, bodyHtml: '<p>Outer note text</p>',
              bodyW: 385, bodyH: 235, rolledUp: false },
            { id: 7761, parentId: 7760, titleHtml: 'PDF', titleHidden: true, bodyType: 'attachment',
              bodyW: 280, bodyH: 325, inBody: true, isNestedMapRoot: true, x: 45, y: 48,
              rolledUp: false, pdfPreview: { page: 1, offset: 0, open: true },
              attachment: { name: 'Fixture.pdf', mimeType: 'application/pdf', content: bytes } }
          ] });
          selectAndPan(nodes[0]);
        }, { bodyType, bytes: pdfFixture([[480, 720], [480, 720]]).toString('base64') });
        await content.locator('.pdf-page').first().getByRole('img').waitFor();
        const frame = await pdf.boundingBox();
        const x = Math.round(frame.x - 4), y = Math.round(frame.y + 34);
        assert.equal(await preview.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('.node') === nodes[0].el, { x, y }), true);
        const state = () => preview.evaluate(() => ({
          top: nodes[0].el.querySelector(':scope > .body > .body-content').scrollTop,
          pan: nodes[0].innerPanY || 0,
          pdfTop: nodes[1].el.querySelector('.pdf-scroll').scrollTop,
          position: [nodes[1].x, nodes[1].y]
        }));
        const initial = await state();
        await swipeUp(x, y);
        const outside = await state();
        assert.ok(bodyType === 'canvas' ? outside.pan < initial.pan - 10 : outside.top > initial.top + 10, JSON.stringify(outside));
        assert.equal(outside.pdfTop, initial.pdfTop);
        assert.deepEqual(outside.position, initial.position);

        const page = await content.locator('.pdf-page').first().boundingBox();
        await swipeUp(Math.round(page.x + 85), Math.round(page.y + 92));
        await preview.waitForFunction(top => nodes[1].el.querySelector('.pdf-scroll').scrollTop > top + 10, outside.pdfTop);
        const inside = await state();
        assert.equal(inside.top, outside.top);
        assert.equal(inside.pan, outside.pan);
        assert.deepEqual(inside.position, outside.position);
      }
    } finally {
      await preview.close();
    }
  });

  test('an embedded PDF shadow displays source text labels at their own page anchors', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 850 } });
    preview.setDefaultTimeout(10000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(content => {
        loadJsonData({ schemaVersion: 2, name: 'PDF label projections', nodes: [
          { id: 7800, titleHtml: 'Map' },
          { id: 7801, parentId: 7800, titleHtml: 'Source PDF', bodyW: 320, bodyH: 260, rolledUp: false,
            attachment: { name: 'Projected.pdf', mimeType: 'application/pdf', content },
            pdfPreview: { open: true, page: 1, offset: 0 } },
          { id: 7802, parentId: 7800, titleHtml: 'Reading note', bodyType: 'document', bodyW: 440, bodyH: 385,
            bodyHtml: '<p>Reference below.</p>', rolledUp: false },
          { id: 7803, parentId: 7802, titleHtml: 'PDF shadow', shadowSourceId: 7801,
            inBody: true, isNestedMapRoot: true, x: 40, y: 60, bodyW: 290, bodyH: 245, rolledUp: false,
            pdfPreview: { open: true, page: 2, offset: 0.1 } },
          { id: 7804, parentId: 7801, titleHidden: true, bodyHtml: '<p>Page one label</p>', bodyW: 160, bodyH: 70,
            inBody: true, isNestedMapRoot: true, rolledUp: false, attachmentAnchor: { page: 1, x: 0.2, y: 0.3 } },
          { id: 7805, parentId: 7801, titleHidden: true, bodyHtml: '<p>Page two label</p>', bodyW: 165, bodyH: 86,
            inBody: true, isNestedMapRoot: true, rolledUp: false, attachmentAnchor: { page: 2, x: 0.15, y: 0.27 } },
          { id: 7806, parentId: 7803, shadowSourceId: 7804, titleHidden: true, bodyHtml: '<p>Page one label</p>',
            inBody: true, isNestedMapRoot: true, rolledUp: true },
          { id: 7807, parentId: 7805, titleHidden: true, bodyHtml: '<p>Inside the page two label</p>',
            x: 16, y: 38, bodyW: 150, bodyH: 72, inBody: true, isNestedMapRoot: true, rolledUp: false },
          { id: 7808, parentId: 7803, shadowSourceId: 7805, titleHidden: true, bodyHtml: '<p>Page two label</p>',
            bodyW: 165, bodyH: 86, inBody: true, isNestedMapRoot: true, rolledUp: false,
            attachmentAnchor: { page: 2, x: 0.15, y: 0.27 } },
          { id: 7809, parentId: 7807, titleHtml: 'Third-level object', x: 16, y: 34, inBody: true, isNestedMapRoot: true },
          { id: 7810, parentId: 7804, titleHtml: 'Existing nested object', bodyHtml: '<p>Existing nested content</p>',
            x: 14, y: 27, inBody: true, isNestedMapRoot: true, rolledUp: false },
          { id: 7811, parentId: 7806, shadowSourceId: 7810, titleHtml: 'Existing nested object',
            x: -190, y: -63, inBody: true, isNestedMapRoot: true, rolledUp: true }
        ] });
        selectAndPan(nodes.find(node => node.id === 7802));
      }, pdfFixture([[612, 792], [612, 792]]).toString('base64'));
      const shadow = preview.locator('.body-canvas > .node.shadow').filter({ has: preview.getByText('PDF shadow', { exact: true }) }).first();
      await shadow.getByRole('img', { name: 'Page 2 of 2 in Projected.pdf' }).waitFor();
      const inspect = () => preview.evaluate(() => {
        const source = nodes.find(node => node.id === 7801);
        const shadow = nodes.find(node => node.id === 7803);
        const label = shadow.children.find(child => child._source?.id === 7805);
        const stage = shadow.el.querySelector('.pdf-page[data-pdf-page="2"]')?.getBoundingClientRect();
        const bounds = label?.el.getBoundingClientRect();
        const hit = bounds && document.elementFromPoint(bounds.left + 14, bounds.top + 15);
        return {
          pages: [source.pdfPreview.page, shadow.pdfPreview.page],
          labels: shadow.children.filter(child => child.attachmentAnchor).map(child => [child._source.id, child.attachmentAnchor.page]),
          position: bounds && [(bounds.left - stage.left) / stage.width, (bounds.top - stage.top) / stage.height],
          visible: !!label && label.el.contains(hit),
          nested: label?.children.map(child => child.text)
        };
      });
      const state = await inspect();
      assert.deepEqual(state.pages, [1, 2]);
      assert.deepEqual(state.labels, [[7804, 1], [7805, 2]]);
      assert.ok(state.visible && Math.abs(state.position[0] - 0.15) < 0.01
        && Math.abs(state.position[1] - 0.27) < 0.01, JSON.stringify(state));
      assert.equal(state.nested.length, 1);
      const nested = await preview.evaluate(() => {
        const outer = nodes.find(node => node.id === 7808);
        const inner = outer.children.find(child => child._source?.id === 7807);
        const innerBounds = inner.el.getBoundingClientRect();
        const clip = outer.el.querySelector(':scope > .body > .body-content').getBoundingClientRect();
        const x = innerBounds.left + 18;
        const outside = clip.bottom + 4;
        return {
          inOuterBody: inner.el.parentElement === outer.el.querySelector(':scope > .body > .body-canvas'),
          visible: inner.el.contains(document.elementFromPoint(x, innerBounds.top + 12)),
          clipped: outside < innerBounds.bottom && !inner.el.contains(document.elementFromPoint(x, outside)),
          thirdLevel: inner.children.map(child => [child.text, child.el.parentElement === inner.el.querySelector(':scope > .body > .body-canvas')])
        };
      });
      assert.deepEqual(nested, {
        inOuterBody: true, visible: true, clipped: true, thirdLevel: [['Third-level object', true]]
      });
      assert.deepEqual(await preview.evaluate(() => {
        const repaired = nodes.find(node => node.id === 7811);
        return [repaired.el.parentElement === repaired.parent.el.querySelector(':scope > .body > .body-canvas'),
          repaired.x, repaired.y, repaired.rolledUp];
      }), [true, 14, 27, false]);

      await preview.evaluate(() => {
        const owner = nodes.find(node => node.id === 7805);
        const label = createFloatingAt({ owner, root: nodes[0], x: 12, y: 110 }, 'label');
        openTiptapEditor(label, 'body');
      });
      await preview.waitForFunction(() => document.activeElement === tiptapEditor?.view.dom);
      await preview.keyboard.insertText('New inner label');
      await preview.evaluate(() => closeTiptapEditor());
      const innerLabel = shadow.locator(':scope > .body > .body-canvas > .node > .body > .body-canvas > .node > .body > .body-content')
        .getByText('New inner label', { exact: true });
      assert.equal(await innerLabel.count(), 1);

      await preview.evaluate(() => {
        const source = nodes.find(node => node.id === 7801);
        createFloatingAt({ owner: source, root: nodes[0], x: 50, y: 160,
          attachmentAnchor: { page: 2, x: 0.25, y: 0.49 } }, 'label');
      });
      await preview.waitForFunction(() => document.activeElement === tiptapEditor?.view.dom);
      await preview.keyboard.insertText('New source label');
      await preview.evaluate(() => closeTiptapEditor());
      const newLabel = shadow.locator(':scope > .body > .body-canvas > .node > .body > .body-content')
        .getByText('New source label', { exact: true });
      await newLabel.waitFor();
      await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        selectAndPan(nodes.find(node => node.id === 7802));
      });
      await shadow.getByRole('img', { name: 'Page 2 of 2 in Projected.pdf' }).waitFor();
      assert.equal(await newLabel.count(), 1);
      assert.equal(await innerLabel.count(), 1);
      assert.equal((await inspect()).labels.length, 3);
    } finally {
      await preview.close();
    }
  });

  test('full-screen title accepts a nested attachment drop as a branch child', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 650 } });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Full-screen drop', nodes: [
          { id: 7600, titleHtml: 'Map'},
          { id: 7601, parentId: 7600, titleHtml: 'Photo note', rolledUp: false, bodyW: 380, bodyH: 250 },
          { id: 7602, parentId: 7601, titleHtml: 'Nested file', x: 100, y: 106, inBody: true, isNestedMapRoot: true,
            attachment: { name: 'file.txt', mimeType: 'text/plain', content: btoa('Retained bytes') } }
        ] });
        select(nodes[1]);
        setMaximized(true);
      });
      const title = preview.locator('#maxOverlay .body-canvas .title').filter({ hasText: 'Nested file' });
      const drop = preview.locator('#breadcrumbBar button').filter({ hasText: 'Photo note' });
      await title.hover();
      await preview.mouse.down();
      await preview.waitForFunction(() => drag?.reparentMode);
      const target = await drop.boundingBox();
      await preview.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 10 });
      await preview.mouse.up();
      await preview.locator('#dropActionMenu').getByRole('button', { name: 'Move' }).click();
      assert.deepEqual(await preview.evaluate(() => {
        const item = nodes.find(n => n.id === 7602);
        return [item.parent.id, item._inBody, item.isNestedMapRoot, atob(item.attachment.content)];
      }), [7601, false, false, 'Retained bytes']);
    } finally {
      await preview.close();
    }
  });

  test('objects in a flowing body leave later text visible and remain reachable by scrolling', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 660 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const metrics = await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Flowing body', nodes: [
          { id: 7620, titleHtml: 'Text body', rolledUp: false, bodyW: 300, bodyH: 140,
            bodyHtml: Array.from({length: 8}, (_, index) => '<p>Document paragraph ' + index + '</p>').join('') },
          { id: 7621, parentId: 7620, titleHtml: 'Image object', inBody: true, isNestedMapRoot: true, x: 30, y: 40 }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        drawBodyEdges();
        const host = nodes[0].el.querySelector(':scope > .body > .body-content');
        const last = host.querySelector('p:last-of-type').getBoundingClientRect();
        const initial = nodes[1].el.getBoundingClientRect();
        host.scrollTop = host.scrollHeight;
        return { lastBottom: last.bottom, initialTop: initial.top, scrolled: host.scrollTop };
      });
      assert.ok(metrics.initialTop > metrics.lastBottom, JSON.stringify(metrics));
      assert.ok(metrics.scrolled > 60, JSON.stringify(metrics));
      await preview.waitForFunction(() => {
        const body = nodes[0].el.querySelector(':scope > .body').getBoundingClientRect();
        const child = nodes[1].el.getBoundingClientRect();
        return child.top >= body.top && child.bottom <= body.bottom + 4;
      });
      await preview.locator('.body-canvas .title').tap();
      assert.equal(await preview.evaluate(() => selected?.id), 7621);
    } finally {
      await preview.close();
    }
  });

  test('image node crop keeps the original and saves only retained pixels', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 620 }, hasTouch: true, acceptDownloads: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const original = await preview.evaluate(async () => {
        const image = document.createElement('canvas');
        image.width = 320;
        image.height = 180;
        const draw = image.getContext('2d');
        draw.fillStyle = '#fff000';
        draw.fillRect(0, 0, 320, 180);
        draw.fillStyle = '#852da1';
        draw.fillRect(80, 35, 190, 130);
        const bytes = image.toDataURL().split(',')[1];
        loadJsonData({ schemaVersion: 2, name: 'Image crop', nodes: [
          { id: 7570, titleHtml: 'Photograph', rolledUp: false, bodyW: 420, bodyH: 270,
            attachment: { name: 'Photograph.png', mimeType: 'image/png', content: bytes } }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        return bytes;
      });
      await preview.waitForFunction(() => selected && !selected._justSelected);
      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Crop image' }).click();
      const crop = preview.getByRole('dialog', { name: 'Crop image' });
      await preview.waitForFunction(() => document.querySelector('#imageCropEditor img')?.naturalWidth > 0);
      const nw = await crop.getByRole('button', { name: 'Crop top left' }).boundingBox();
      const touch = await preview.context().newCDPSession(preview);
      const start = { x: nw.x + nw.width / 2, y: nw.y + nw.height / 2 };
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: start.x + 80, y: start.y + 36 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const se = await crop.getByRole('button', { name: 'Crop bottom right' }).boundingBox();
      await preview.mouse.move(se.x + 10, se.y + 10);
      await preview.mouse.down();
      await preview.mouse.move(se.x - 54, se.y - 26, { steps: 6 });
      await preview.mouse.up();
      await crop.getByRole('button', { name: 'Apply crop' }).click();
      await preview.locator('.attachment-crop-view').waitFor();
      const saved = await preview.evaluate(() => {
        const selectedCrop = nodes[0].imageCrop;
        const archive = MindMap.prepareJmmSave().content;
        loadJsonData(JSON.parse(archive));
        return { selectedCrop, reopened: nodes[0].imageCrop, original: nodes[0].attachment.content };
      });
      assert.ok(Math.abs(saved.selectedCrop.left - .25) < .02 && Math.abs(saved.selectedCrop.right - .8) < .02);
      assert.deepEqual(saved.reopened, saved.selectedCrop);
      assert.equal(saved.original, original);
      await preview.locator('.attachment-more').click();
      const download = preview.waitForEvent('download');
      await preview.getByRole('button', { name: 'Save cropped image' }).click();
      const result = await download;
      assert.equal(result.suggestedFilename(), 'Photograph (cropped).png');
      const data = require('node:fs').readFileSync(await result.path());
      assert.ok(Math.abs(data.readUInt32BE(16) - 176) <= 2);
      assert.ok(Math.abs(data.readUInt32BE(20) - 108) <= 2);
      await preview.locator('.attachment-more').click();
      await preview.locator('#attachmentMenu').getByRole('button', { name: 'Crop image' }).click();
      await crop.getByRole('button', { name: 'Reset crop' }).click();
      await crop.getByRole('button', { name: 'Cancel' }).click();
      assert.deepEqual(await preview.evaluate(() => nodes[0].imageCrop), saved.selectedCrop);
    } finally {
      await preview.close();
    }
  });

  test('Android crop save stages a PNG through the native export bridge', async () => {
    const preview = await browser.newPage({ viewport: { width: 800, height: 600 }, hasTouch: true });
    try {
      await preview.route(MAP_URL, async route => {
        const html = (await readFile(fileURLToPath(MAP_URL), 'utf8'))
          .replace("location.protocol === 'file:' && location.pathname === ANDROID_ASSET", 'true')
          .replace('location.href = `mindnote:save-image-export/${owner.id}`;', 'window.cropExportId = owner.id;');
        await route.fulfill({ body: html, contentType: 'text/html' });
      });
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        const image = document.createElement('canvas');
        image.width = 90;
        image.height = 60;
        loadJsonData({ schemaVersion: 2, name: 'Crop export', nodes: [
          { id: 7575, titleHtml: 'Photo', rolledUp: false, bodyW: 270, bodyH: 150,
            attachment: { name: 'Photo.png', mimeType: 'image/png', content: image.toDataURL().split(',')[1] },
            imageCrop: { left: .2, top: .1, right: .7, bottom: .9 } }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
      });
      await preview.locator('.attachment-more').tap();
      await preview.getByRole('button', { name: 'Save cropped image' }).tap();
      await preview.waitForFunction(() => window.cropExportId === 7575);
      const exportFile = await preview.evaluate(() => ({
        metadata: MindMap.prepareNativeImageExport(window.cropExportId),
        firstChunk: MindMap.readNativeExportChunk(0)
      }));
      assert.equal(exportFile.metadata.filename, 'Photo (cropped).png');
      assert.equal(exportFile.metadata.mimeType, 'image/png');
      const png = Buffer.from(exportFile.firstChunk, 'base64');
      assert.equal(png.readUInt32BE(16), 45);
      assert.equal(png.readUInt32BE(20), 48);
    } finally {
      await preview.close();
    }
  });

  test('default PDF bodies show the pages and attachment menu on touch screens', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 760 }, isMobile: true, hasTouch: true });
    try {
      await preview.route(MAP_URL, async route => {
        const html = (await readFile(fileURLToPath(MAP_URL), 'utf8'))
          .replace("location.protocol === 'file:' && location.pathname === ANDROID_ASSET", 'true');
        await route.fulfill({ body: html, contentType: 'text/html' });
      });
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const pdf = pdfFixture([[612, 792], [792, 612], [612, 792]]);
      await preview.evaluate(content => {
        loadJsonData({ schemaVersion: 2, name: 'PDF preview', nodes: [
          { id: 2480, titleHtml: 'Root', branchLayout: 'list' },
          { id: 2481, parentId: 2480, titleHtml: 'Review', bodyType: 'attachment',
            attachment: { name: 'Review.pdf', mimeType: 'application/pdf', content },
            pdfInk: { 2: '<svg class="body-ink" width="792" height="612"><polyline stroke="#009900" points="45,90 84,105"/></svg>' } }
        ] });
        selectAndPan(nodes[1]);
      }, pdf.toString('base64'));
      await preview.locator('.node.selected .rollup').tap();
      const reader = preview.locator('.pdf-view');
      const scroller = preview.locator('.pdf-scroll');
      const pageNumber = number => reader.getByText(`${number} / 3`, { exact: true });
      await reader.getByRole('img', { name: 'Page 1 of 3 in Review.pdf' }).waitFor();
      await preview.waitForFunction(() => document.querySelector('.pdf-scroll').clientHeight >= 200);
      const viewport = await scroller.boundingBox();
      const tools = await reader.locator('.pdf-view-tools').boundingBox();
      assert.ok(tools.height < 50 && viewport.y + viewport.height - tools.y - tools.height > 140);
      const before = await scroller.evaluate(el => el.scrollTop);
      const touch = await preview.context().newCDPSession(preview);
      const point = { x: viewport.x + viewport.width / 2, y: viewport.y + viewport.height - 26 };
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      for (let i = 1; i <= 6; i++) {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: point.x, y: point.y - 14 * i }] });
      }
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await preview.waitForFunction(top => document.querySelector('.pdf-scroll').scrollTop > top + 30, before);
      await scroller.evaluate(el => { el.scrollTop = 0; });
      await pageNumber(1).waitFor();
      const next = reader.getByRole('button', { name: 'Next PDF page' });
      await next.tap();
      await pageNumber(2).waitFor();
      await next.tap();
      await pageNumber(3).waitFor();
      assert.equal(await next.isDisabled(), true);

      const menu = preview.locator('#attachmentMenu');
      await reader.getByRole('button', { name: 'Attachment actions' }).tap();
      for (const name of ['Open attachment', 'Edit attachment', 'Save attachment']) {
        assert.equal(await reader.getByRole('button', { name }).count(), 0);
        await menu.getByRole('button', { name, exact: true }).waitFor();
      }
      await menu.getByRole('button', { name: 'Close PDF view' }).tap();
      await reader.waitFor({ state: 'detached' });
      await preview.getByRole('button', { name: 'View PDF' }).waitFor();
      await preview.getByRole('button', { name: 'Attachment actions' }).tap();
      await menu.getByRole('button', { name: 'Open attachment' }).waitFor();
      assert.equal(await menu.getByRole('button', { name: 'Close PDF view' }).count(), 0);
    } finally {
      await preview.close();
    }
  });

  test('pen and highlighter preferences are kept per map and included in a JMM save', async () => {
    const preview = await browser.newPage({ viewport: { width: 820, height: 760 } });
    const fresh = await browser.newPage();
    const map = { schemaVersion: 2, documentId: '7081beaa-f390-4f50-8ce5-98d6e6116151', name: 'Brush settings',
      nodes: [{ id: 81, titleHtml: 'Brushes', bodyHtml: '<p>Brush settings</p>', rolledUp: false }] };
    try {
      await preview.goto(MAP_URL);
      const defaults = await preview.evaluate(() => readBrushSettings());
      await preview.evaluate(map => {
        loadJsonData(map);
        selectAndPan(nodes[0]);
      }, map);
      await preview.locator('.node.selected > .body > .body-content').dblclick();
      await preview.locator('.node.editing .ProseMirror').waitFor();
      await preview.locator('#editAnnotate').click();
      await preview.locator('#tbPen').click();
      const pen = preview.getByRole('group', { name: 'Pen settings' });
      await pen.getByRole('button', { name: '#1e88e5', exact: true }).click();
      await pen.getByRole('button', { name: 'Pencil', exact: true }).click();
      await pen.getByRole('button', { name: 'Dashed', exact: true }).click();
      await pen.getByRole('slider', { name: 'Thickness' }).fill('6');
      await pen.getByRole('slider', { name: 'Opacity' }).fill('85');
      await preview.locator('#tbHighlighter').click();
      const highlighter = preview.getByRole('group', { name: 'Highlighter settings' });
      await preview.locator('#tbHighlighter').click();
      await highlighter.getByRole('button', { name: '#43a047', exact: true }).click();
      await highlighter.getByRole('slider', { name: 'Thickness' }).fill('24');
      await highlighter.getByRole('slider', { name: 'Opacity' }).fill('42');
      const expected = { pen: { color: '#1e88e5', width: 6, opacity: 0.85, style: 'pencil', dash: '4' },
        highlighter: { color: '#43a047', width: 24, opacity: 0.42 } };
      const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      assert.deepEqual(saved.brushSettings, expected);
      const isolated = await preview.evaluate(map => {
        loadJsonData({ ...map, documentId: '7081beaa-f390-4f50-8ce5-98d6e6116152' });
        const other = readBrushSettings();
        loadJsonData(map);
        return { other, reopened: readBrushSettings() };
      }, map);
      assert.deepEqual(isolated, { other: defaults, reopened: expected });
      await fresh.goto(MAP_URL);
      assert.deepEqual(await fresh.evaluate(saved => {
        loadJsonData(saved);
        return readBrushSettings();
      }, saved), expected);
    } finally {
      await fresh.close();
      await preview.close();
    }
  });

  test('attachment annotation switches between Pointer and Pen to move a node or label', async () => {
    for (const pdf of [true, false]) {
      const preview = await browser.newPage({ viewport: { width: pdf ? 820 : 393, height: 760 }, hasTouch: !pdf });
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => initComplete);
        await preview.evaluate(pdfContent => {
          const picture = document.createElement('canvas');
          picture.width = picture.height = 320;
          const attachment = pdfContent
            ? { name: 'Brief.pdf', mimeType: 'application/pdf', content: pdfContent }
            : { name: 'Picture.png', mimeType: 'image/png', content: picture.toDataURL().split(',')[1] };
          loadJsonData({ schemaVersion: 2, name: 'Markup', nodes: [
            { id: 2480, titleHtml: 'Root', branchLayout: 'list' },
            { id: 2481, parentId: 2480, titleHtml: 'Markup', bodyType: 'attachment', rolledUp: false, attachment }
          ] });
          selectAndPan(nodes[1]);
        }, pdf ? pdfFixture([[612, 792], [612, 792]]).toString('base64') : null);
        const press = button => pdf ? button.click() : button.tap();
        if (pdf) {
          await press(preview.getByRole('button', { name: 'View PDF', exact: true }));
          await preview.getByRole('img', { name: 'Page 1 of 2 in Brief.pdf' }).waitFor();
        }
        const overlay = preview.locator('#inkOverlay');
        await openAttachmentTools(preview);
        assert.equal(await preview.locator('#tbPointer').getAttribute('aria-pressed'), 'true');
        assert.equal(await overlay.isVisible(), false);
        assert.equal(await preview.locator('#annPen').isVisible(), false);
        await press(preview.locator('#tbPen'));
        await overlay.waitFor();
        assert.equal(await preview.getByRole('group', { name: 'Pen settings' }).isVisible(), false);
        assert.equal(await preview.locator('#editBar').isVisible(), false);
        assert.equal(await preview.locator('#annText').isVisible(), false);
        assert.equal(await preview.locator('#imageInkDone').isVisible(), true);

        const input = await preview.context().newCDPSession(preview);
        const draw = async (height, count) => {
          const box = await overlay.boundingBox();
          const x = box.x + box.width * 0.5;
          const y = box.y + box.height * height;
          assert.equal(await preview.evaluate(({ x, y }) => document.elementFromPoint(x, y).id, { x, y }), 'inkOverlay');
          const pen = (type, dx, dy, force) => input.send('Input.dispatchMouseEvent', { type, pointerType: 'pen',
            x: x + dx, y: y + dy, button: type === 'mouseMoved' ? 'none' : 'left',
            buttons: type === 'mouseReleased' ? 0 : 1, force });
          await pen('mousePressed', 0, 0, 0.2);
          await pen('mouseMoved', box.width * 0.12, 5, 0.2);
          await pen('mouseMoved', box.width * 0.25, 12, 0.8);
          await pen('mouseReleased', box.width * 0.25, 12, 0);
          await preview.waitForFunction(expected => inkOverlay.strokes.length === expected, count);
        };
        await draw(0.45, 1);

        const insert = preview.locator('#annPlus');
        const menu = preview.locator('#plusMenu');
        await press(insert);
        await menu.getByRole('button', { name: 'Text label', exact: true }).waitFor();
        await press(insert);
        await menu.waitFor({ state: 'hidden' });
        const chooseInsertion = async () => {
          await press(insert);
          await press(menu.getByRole('button', { name: pdf ? 'Node' : 'Text label', exact: true }));
          await preview.locator('#attachmentPlacementHint').waitFor();
          assert.equal(await preview.evaluate(() => bodyAnnotationNode.children.length), 0);
        };
        await chooseInsertion();
        await press(preview.getByRole('button', { name: 'Cancel', exact: true }));
        await preview.locator('#attachmentPlacementBar').waitFor({ state: 'hidden' });
        await overlay.waitFor();
        await chooseInsertion();

        if (pdf) {
          const box = await overlay.boundingBox();
          await preview.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await preview.mouse.down();
          await preview.mouse.move(box.x + box.width / 2 + 24, box.y + box.height / 2, { steps: 3 });
          await preview.mouse.up();
          assert.deepEqual(await preview.evaluate(() => [bodyAnnotationNode.children.length, inkOverlay.strokes.length]), [0, 1]);
          await press(preview.getByRole('button', { name: 'Next PDF page', exact: true }));
          await preview.getByRole('img', { name: 'Page 2 of 2 in Brief.pdf' }).waitFor();
        }

        const stage = preview.locator(pdf ? '.pdf-page[data-pdf-page="2"]' : '.image-page');
        const tap = await stage.evaluate(stage => {
          const rect = stage.getBoundingClientRect();
          const viewport = stage.closest('.pdf-scroll, .image-scroll').getBoundingClientRect();
          const x = (Math.max(rect.left, viewport.left) + Math.min(rect.right, viewport.right)) / 2;
          const y = (Math.max(rect.top, viewport.top) + Math.min(rect.bottom, viewport.bottom)) / 2;
          return { x, y, relativeX: (x - rect.left) / rect.width, relativeY: (y - rect.top) / rect.height };
        });
        if (pdf) await preview.mouse.click(tap.x, tap.y);
        else await preview.touchscreen.tap(tap.x, tap.y);
        await preview.locator('#annBar').waitFor({ state: 'hidden' });
        const inserted = await preview.evaluate(() => ({
          anchor: selected.attachmentAnchor, parent: selected.parent?.id,
          label: !!selected.titleHidden, field: editingField
        }));
        assert.equal(inserted.anchor.page, pdf ? 2 : 0);
        assert.ok(Math.abs(inserted.anchor.x - tap.relativeX) < 0.02 && Math.abs(inserted.anchor.y - tap.relativeY) < 0.02);
        assert.equal(inserted.parent, 2481);
        assert.equal(inserted.label, !pdf);
        assert.equal(inserted.field, pdf ? 'title' : 'body');
        const text = pdf ? 'Page note' : 'Image label';
        await preview.locator('.node.editing .ProseMirror').fill(text);
        const id = await preview.evaluate(() => editingNode.id);
        await press(preview.locator('#tbDone'));
        await overlay.waitFor();
        const pointer = preview.getByRole('button', { name: 'Pointer', exact: true });
        await press(pointer);
        assert.equal(await pointer.getAttribute('aria-pressed'), 'true');
        await overlay.waitFor({ state: 'hidden' });
        assert.equal(await preview.locator('#annText').isVisible(), false);
        assert.equal(await preview.locator('#editBar').isVisible(), false);
        assert.equal(await preview.evaluate(() => document.querySelector('.body-canvas').inert), false);
        if (pdf) {
          const scrollport = preview.locator('.pdf-scroll');
          const scrollTop = await scrollport.evaluate(el => el.scrollTop);
          const box = await scrollport.boundingBox();
          await preview.mouse.move(box.x + 18, box.y + box.height - 18);
          await preview.mouse.down();
          await preview.mouse.move(box.x + 18, box.y + box.height + 22, { steps: 5 });
          await preview.mouse.up();
          assert.ok(await scrollport.evaluate(el => el.scrollTop) < scrollTop);
          await scrollport.evaluate((el, top) => { el.scrollTop = top; }, scrollTop);
        }

        const item = preview.locator('.body-canvas > .node').filter({ hasText: text });
        const grip = item.locator(pdf ? '.title' : '.live-preview');
        if (pdf) await grip.click({ position: { x: 12, y: 10 } });
        else await grip.tap({ position: { x: 12, y: 10 } });
        assert.equal(await preview.evaluate(() => selected.id), id);
        const itemBox = await grip.boundingBox();
        const pageBox = await stage.boundingBox();
        const start = { x: Math.round(itemBox.x + 12), y: Math.round(itemBox.y + 10) };
        const dx = -23;
        const dy = 20;
        if (pdf) {
          await preview.mouse.move(start.x, start.y);
          await preview.mouse.down();
          await preview.mouse.move(start.x + dx, start.y + dy, { steps: 4 });
          await preview.mouse.up();
        } else {
          const touch = await preview.context().newCDPSession(preview);
          await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
          await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: start.x + dx, y: start.y + dy }] });
          await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        }
        const moved = await preview.evaluate(() => ({
          anchor: selected.attachmentAnchor, text: selected.el.textContent.trim()
        }));
        assert.equal(moved.anchor.page, inserted.anchor.page);
        assert.ok(Math.abs(moved.anchor.x - inserted.anchor.x - dx / pageBox.width) < 0.02);
        assert.ok(Math.abs(moved.anchor.y - inserted.anchor.y - dy / pageBox.height) < 0.02);
        assert.ok(moved.text.includes(text));

        await press(preview.getByRole('button', { name: 'Pen', exact: true }));
        await overlay.waitFor();
        assert.equal(await pointer.getAttribute('aria-pressed'), 'false');
        const resumed = await preview.evaluate(text => ({
          owner: bodyAnnotationNode.id, page: MindMap.pdfAnnotationSurface(bodyAnnotationNode)?.page ?? 0,
          text: bodyAnnotationNode.children[0].el.textContent.includes(text),
          strokes: inkOverlay.strokes.length
        }), text);
        assert.deepEqual(resumed, { owner: 2481, page: pdf ? 2 : 0, text: true, strokes: pdf ? 0 : 1 });
        await draw(0.65, pdf ? 1 : 2);
        await press(preview.locator('#imageInkDone'));
        await overlay.waitFor({ state: 'hidden' });
        assert.equal(await preview.evaluate(() => selected.el.querySelector(':scope > .body > .body-canvas').inert), false);
        if (pdf) assert.deepEqual(await preview.evaluate(() => Object.keys(selected.pdfInk)), ['1', '2']);
        const reopened = await preview.evaluate(({ id, pdf }) => {
          loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
          const owner = nodes.find(node => node.id === 2481);
          const strokes = loadInk(owner, pdf ? owner.pdfInk[1] : owner.bodyHtml);
          return { anchor: nodes.find(node => node.id === id).attachmentAnchor,
            pressure: [strokes[0].pressures[0], strokes[0].pressures.at(-1)].map(value => Math.round(value * 10) / 10) };
        }, { id, pdf });
        assert.deepEqual(reopened, { anchor: moved.anchor, pressure: [0.2, 0.8] });
      } finally {
        await preview.close();
      }
    }
  });

  test('two fingers pan and zoom a PDF during annotation without writing ink', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 760 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(10000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(content => {
        loadJsonData({ schemaVersion: 2, name: 'PDF annotation gestures', nodes: [
          { id: 2480, titleHtml: 'Root', branchLayout: 'list' },
          { id: 2481, parentId: 2480, titleHtml: 'Review', bodyType: 'attachment', rolledUp: false,
            attachment: { name: 'Review.pdf', mimeType: 'application/pdf', content } }
        ] });
        selectAndPan(nodes[1]);
      }, pdfFixture([[612, 792], [612, 792], [612, 792]]).toString('base64'));
      await preview.getByRole('button', { name: 'View PDF', exact: true }).tap();
      const pages = preview.locator('.pdf-page');
      const first = pages.first();
      await first.getByRole('img').waitFor();
      await beginAttachmentPen(preview);
      const overlay = preview.locator('#inkOverlay');
      await overlay.waitFor();

      const touch = await preview.context().newCDPSession(preview);
      const send = (type, touchPoints) => touch.send('Input.dispatchTouchEvent', { type, touchPoints });
      const fingers = (x, y, gap) => [{ x: x - gap, y, id: 0 }, { x: x + gap, y, id: 1 }];
      const box = await overlay.boundingBox();
      const x = Math.round(box.x + box.width / 2);
      const y = Math.round(box.y + box.height / 2);
      const state = () => preview.evaluate(() => {
        const scroller = document.querySelector('.pdf-scroll');
        const { x, y, width, height } = scroller.querySelector('.pdf-page').getBoundingClientRect();
        return { x, y, width, height, left: scroller.scrollLeft, top: scroller.scrollTop,
          outerView: [canvas.scrollLeft, canvas.scrollTop, pinchScale], annotating: editorAnnotating,
          strokes: inkOverlay.strokes.map(stroke => stroke.pts), undo: inkOverlay.history?.undo.length };
      });
      const before = await state();
      await send('touchStart', [{ x: x - 52, y, id: 0 }]);
      await send('touchMove', [{ x: x - 40, y, id: 0 }]);
      await send('touchStart', fingers(x, y, 40));
      await send('touchMove', fingers(x, y, 80));
      await send('touchEnd', []);
      const zoomed = await state();
      assert.ok(Math.abs(zoomed.width / before.width - 2) < 0.02, JSON.stringify(zoomed));
      assert.ok(Math.abs((x - zoomed.x) - 2 * (x - before.x)) < 3, JSON.stringify({ before, zoomed }));
      assert.ok(Math.abs((y - zoomed.y) - 2 * (y - before.y)) < 3, JSON.stringify({ before, zoomed }));
      assert.deepEqual(zoomed.outerView, before.outerView);
      assert.deepEqual(zoomed.strokes, []);
      assert.equal(zoomed.undo, before.undo);

      await send('touchStart', fingers(x, y, 40));
      await send('touchMove', fingers(x - 25, y - 50, 40));
      await send('touchEnd', []);
      const panned = await state();
      assert.ok(panned.left > zoomed.left + 15 && panned.top > zoomed.top + 40);
      assert.equal(panned.width, zoomed.width);
      assert.equal(panned.annotating, true);
      assert.deepEqual(panned.strokes, []);
      assert.equal(panned.undo, before.undo);

      // Scroll to the next page while ink mode stays active, then draw on that page.
      await preview.locator('.pdf-scroll').evaluate(body => {
        const stage = body.querySelectorAll('.pdf-page')[1];
        const tools = body.querySelector('.pdf-view-tools');
        body.scrollTop += stage.getBoundingClientRect().top - tools.getBoundingClientRect().bottom;
      });
      const second = pages.nth(1);
      await second.getByRole('img').waitFor();
      const secondBox = await second.boundingBox();
      const toolbar = await preview.locator('.pdf-view-tools').boundingBox();
      const start = { x, y: Math.round(Math.max(secondBox.y, toolbar.y + toolbar.height) + 30) };
      await send('touchStart', [start]);
      await send('touchMove', [{ x: start.x + 28, y: start.y + 12 }]);
      await send('touchEnd', []);
      const stroke = (await state()).strokes;
      assert.equal(stroke.length, 1);
      assert.ok(Math.abs(stroke[0][0][0] - (start.x - secondBox.x) * 612 / secondBox.width) < 2);
      await preview.locator('#imageInkDone').tap();
      assert.equal(await first.locator('svg.body-ink polyline').count(), 0);
      assert.equal(await second.locator('svg.body-ink polyline').count(), 1);
      await preview.getByRole('button', { name: 'Attachment actions' }).tap();
      await preview.locator('#attachmentMenu').getByRole('button', { name: 'Close PDF view' }).waitFor();
    } finally {
      await preview.close();
    }
  });

  test('image and PDF preview menus insert text labels anchored to the attachment', async () => {
    for (const pdf of [false, true]) {
      const preview = await browser.newPage({ viewport: { width: 393, height: 760 }, isMobile: true, hasTouch: true });
      preview.setDefaultTimeout(10000);
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => initComplete);
        await preview.evaluate(pdfBytes => {
          const image = document.createElement('canvas');
          image.width = 320;
          image.height = 1100;
          image.getContext('2d').fillRect(0, 0, 320, 1100);
          const attachment = pdfBytes ? { name: 'Plan.pdf', mimeType: 'application/pdf', content: pdfBytes }
            : { name: 'Plan.png', mimeType: 'image/png', content: image.toDataURL().split(',')[1] };
          loadJsonData({ schemaVersion: 2, name: 'Media labels', nodes: [
            { id: 2540, titleHtml: 'Plan', attachment, bodyW: 340, bodyH: 272, rolledUp: false }
          ] });
          selectAndPan(nodes[0]);
        }, pdf ? pdfFixture([[612, 792], [612, 792]]).toString('base64') : null);
        if (pdf) {
          await preview.getByRole('button', { name: 'View PDF', exact: true }).tap();
          await preview.getByRole('img', { name: 'Page 1 of 2 in Plan.pdf' }).waitFor();
          await preview.getByRole('button', { name: 'Next PDF page' }).tap();
          await preview.getByRole('img', { name: 'Page 2 of 2 in Plan.pdf' }).waitFor();
          await preview.locator('#tbMax').tap();
          await preview.waitForFunction(() => editorMaximized && !document.querySelector('.full-screen-motion'));
        } else {
          await preview.waitForFunction(() => MindMap.imageAnnotationSurface(nodes[0]));
        }
        const stage = preview.locator(pdf ? '.pdf-page[data-pdf-page="2"]' : '.image-page');
        const scroller = preview.locator(pdf ? '.pdf-scroll' : '.image-scroll');
        const { press, expectedAnchor } = await stage.evaluate(stage => {
          const view = stage.closest('.body-content');
          view.scrollTop += stage.getBoundingClientRect().top - view.getBoundingClientRect().top + 12;
          const stageRect = stage.getBoundingClientRect();
          const tools = view.querySelector('.pdf-view-tools')?.getBoundingClientRect();
          const press = { x: stageRect.left + 50, y: Math.max(stageRect.top, tools?.bottom ?? view.getBoundingClientRect().top) + 84 };
          return { press, expectedAnchor: { x: (press.x - stageRect.left) / stageRect.width,
            y: (press.y - stageRect.top) / stageRect.height } };
        });
        const touch = await preview.context().newCDPSession(preview);
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [press] });
        const menu = preview.locator('.type-menu');
        const label = menu.getByRole('button', { name: 'Text label', exact: true });
        await label.waitFor();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await label.tap();
        await preview.locator('.ProseMirror[contenteditable="true"]').fill('Review this area');
        await preview.getByRole('button', { name: 'Done', exact: true }).tap();

        const node = preview.locator('.body-canvas > .node.title-hidden');
        const body = node.locator(':scope > .body > .body-content');
        await body.getByText('Review this area', { exact: true }).dblclick();
        assert.equal(await preview.evaluate(() => editingField), 'body');
        assert.ok(await node.locator(':scope > .titlebar > .title').isHidden());
        await body.locator('.ProseMirror[contenteditable="true"]').fill('Review this area again');
        await preview.getByRole('button', { name: 'Done', exact: true }).tap();

        const read = () => node.evaluate(el => {
          const note = nodes.find(item => item.el === el);
          const { x, y } = el.getBoundingClientRect();
          return { x, y, anchor: note.attachmentAnchor, parent: note.parent.id,
            title: note.titleHtml, hidden: el.hasAttribute('data-outside-attachment') };
        });
        const placed = await read();
        assert.equal(placed.title, '');
        assert.equal(placed.parent, 2540);
        assert.equal(placed.anchor.page, pdf ? 2 : 0);
        assert.ok(Math.abs(placed.anchor.x - expectedAnchor.x) < 0.01 && Math.abs(placed.anchor.y - expectedAnchor.y) < 0.01,
          JSON.stringify({ expectedAnchor, placed }));
        const projected = await stage.evaluate((element, anchor) => {
          const rect = element.getBoundingClientRect();
          return { x: rect.left + rect.width * anchor.x, y: rect.top + rect.height * anchor.y };
        }, placed.anchor);
        assert.ok(Math.abs(placed.x - projected.x) < 3 && Math.abs(placed.y - projected.y) < 3,
          JSON.stringify({ projected, placed }));
        const scrolled = await scroller.evaluate((el, pdf) => {
          const before = el.scrollTop;
          el.scrollTop += pdf ? -35 : 35;
          return el.scrollTop - before;
        }, pdf);
        assert.ok(Math.abs(scrolled) >= 30);
        await preview.waitForFunction(y => Math.abs(document.querySelector('.body-canvas > .node').getBoundingClientRect().top - y) < 3, placed.y - scrolled);

        await preview.evaluate(() => {
          const size = MindMap.prepareNativeJmm();
          const bytes = new Uint8Array(size);
          for (let offset = 0; offset < size; offset += 256 * 1024) {
            bytes.set(fflate.strToU8(atob(MindMap.readNativeExportChunk(offset)), true), offset);
          }
          MindMap.beginNativeJmm();
          for (let offset = 0; offset < size; offset += 256 * 1024) {
            MindMap.appendNativeJmmChunk(btoa(fflate.strFromU8(bytes.subarray(offset, offset + 256 * 1024), true)));
          }
          MindMap.stageNativeJmm('Media labels.jmm');
          MindMap.openNativeJmm(null);
          selectAndPan(nodes[0]);
          if (nodes[0].rolledUp) nodes[0].setRolled(false, { animate: false });
        });
        await node.getByText('Review this area again', { exact: true }).waitFor({ state: 'attached' });
        await preview.waitForFunction(() => !document.querySelector('.body-canvas > .node')?.hasAttribute('data-outside-attachment'));
        assert.deepEqual((await read()).anchor, placed.anchor);
      } finally {
        await preview.close();
      }
    }
  });

  test('PDF labels scale with the page across full-screen, pinch zoom and reopening', async () => {
    const preview = await browser.newPage({ viewport: { width: 800, height: 720 }, hasTouch: true });
    preview.setDefaultTimeout(10000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(content => {
        loadJsonData({ schemaVersion: 2, name: 'PDF label scale', nodes: [
          { id: 2550, titleHtml: 'Plan', bodyW: 330, bodyH: 280, rolledUp: false,
            attachment: { name: 'Plan.pdf', mimeType: 'application/pdf', content } },
          { id: 2551, parentId: 2550, type: 'floating', bodyType: 'richtext', inBody: true, isNestedMapRoot: true,
            titleHidden: true, pillShape: 'unframed', bodyHtml: '<p>Scale this label</p>', rolledUp: false,
            attachmentAnchor: { page: 1, x: 0.17, y: 0.23 } }
        ] });
        selectAndPan(nodes[0]);
      }, pdfFixture([[612, 792]]).toString('base64'));
      const label = preview.locator('.body-canvas > .node.title-hidden');
      const pageImage = preview.getByRole('img', { name: 'Page 1 of 1 in Plan.pdf' });
      const measure = () => label.evaluate(el => {
        const stage = el.parentElement.parentElement.querySelector('.pdf-page').getBoundingClientRect();
        const box = el.getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(el.querySelector(':scope > .body > .body-content p'));
        return {
          pageWidth: stage.width, labelWidth: box.width, labelHeight: box.height,
          textWidth: text.getBoundingClientRect().width,
          x: (box.left - stage.left) / stage.width, y: (box.top - stage.top) / stage.height
        };
      });
      const compareScale = (before, after) => {
        const scale = after.pageWidth / before.pageWidth;
        for (const key of ['labelWidth', 'labelHeight', 'textWidth']) {
          assert.ok(Math.abs(after[key] - before[key] * scale) < 2, JSON.stringify({ key, before, after }));
        }
        assert.ok(Math.abs(after.x - before.x) < 0.005 && Math.abs(after.y - before.y) < 0.005);
      };
      await pageImage.waitFor();
      await preview.waitForFunction(() => document.querySelector('.body-canvas > .node[data-attachment-positioned]:not([data-outside-attachment])'));
      const inline = await measure();
      await preview.locator('#tbMax').click();
      await preview.waitForFunction(() => editorMaximized && !document.querySelector('.full-screen-motion'));
      const full = await measure();
      assert.ok(full.pageWidth > inline.pageWidth * 1.5);
      compareScale(inline, full);

      await beginAttachmentPen(preview);
      const overlay = preview.locator('#inkOverlay');
      await overlay.waitFor();
      const touch = await preview.context().newCDPSession(preview);
      const box = await overlay.boundingBox();
      const fingers = gap => [-gap, gap].map((offset, id) => ({
        x: Math.round(box.x + box.width / 2) + offset, y: Math.round(box.y + 50), id
      }));
      const pinch = async (before, after) => {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: fingers(before).slice(0, 1) });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: fingers(before) });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: fingers(after) });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };
      await pinch(50, 75);
      const zoomed = await measure();
      assert.ok(Math.abs(zoomed.pageWidth / full.pageWidth - 1.5) < 0.02, JSON.stringify({ full, zoomed }));
      compareScale(full, zoomed);
      await pinch(75, 50);
      await preview.locator('#imageInkDone').tap();

      await preview.locator('#tbBack').click();
      await preview.waitForFunction(() => !editorMaximized && !document.querySelector('.full-screen-motion'));
      compareScale(inline, await measure());

      const savedReference = await preview.evaluate(() => {
        const size = MindMap.prepareNativeJmm();
        const bytes = MindMap.readNativeExportChunk(0);
        if (size > 256 * 1024) throw new Error('Unexpectedly large PDF fixture');
        MindMap.beginNativeJmm();
        MindMap.appendNativeJmmChunk(bytes);
        MindMap.stageNativeJmm('PDF label scale.jmm');
        MindMap.openNativeJmm(null);
        selectAndPan(nodes[0]);
        return nodes[0].pdfOverlayReferenceWidth;
      });
      assert.ok(Math.abs(savedReference - inline.pageWidth) < 1);
      await pageImage.waitFor();
      await preview.locator('#tbMax').click();
      await preview.waitForFunction(() => editorMaximized && !document.querySelector('.full-screen-motion'));
      compareScale(full, await measure());
    } finally {
      await preview.close();
    }
  });

  test('attachment branches with empty bodies stay lipless and reachable in the scrolled preview', async () => {
    for (const pdf of [false, true]) {
      const preview = await browser.newPage({ viewport: { width: 393, height: 760 }, isMobile: true, hasTouch: true });
      preview.setDefaultTimeout(10000);
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => initComplete);
        await preview.evaluate(pdfBytes => {
          const image = document.createElement('canvas');
          image.width = 240;
          image.height = 1600;
          const attachment = pdfBytes ? { name: 'Targets.pdf', mimeType: 'application/pdf', content: pdfBytes }
            : { name: 'Targets.png', mimeType: 'image/png', content: image.toDataURL().split(',')[1] };
          loadJsonData({ schemaVersion: 2, nodes: [
            { id: 2560, titleHtml: 'Targets', attachment, branchLayout: pdfBytes ? 'horizontal' : 'list',
              bodyW: 220, bodyH: 180, rolledUp: false }
          ] });
          selectAndPan(nodes[0]);
        }, pdf ? pdfFixture([[612, 792], [612, 792], [612, 792]]).toString('base64') : null);
        if (pdf) {
          await preview.getByRole('button', { name: 'View PDF', exact: true }).tap();
          await preview.getByRole('img', { name: 'Page 2 of 3 in Targets.pdf' }).waitFor();
        } else {
          await preview.waitForFunction(() => MindMap.imageAnnotationSurface(nodes[0]));
        }
        const stage = preview.locator(pdf ? '.pdf-page[data-pdf-page="2"]' : '.image-page');
        const point = await stage.evaluate(stage => {
          const host = stage.closest('.body-content');
          const rect = stage.getBoundingClientRect();
          host.scrollTop += rect.top + rect.height * 0.55 - host.getBoundingClientRect().top - 74;
          const visible = stage.getBoundingClientRect();
          return { x: visible.left + 60, y: visible.top + visible.height * 0.55 };
        });
        const touch = await preview.context().newCDPSession(preview);
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
        const create = preview.locator('.type-menu').getByRole('button', { name: 'Node', exact: true });
        await create.waitFor();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await create.tap();
        const rootId = await preview.evaluate(() => selected.id);
        await preview.keyboard.press('Tab');
        await preview.keyboard.press('Tab');

        const branch = () => preview.evaluate(rootId => collectSubtree(nodes.find(node => node.id === rootId)).map(node => ({
          id: node.id, lip: node.el.classList.contains('has-body')
        })), rootId);
        const created = await branch();
        assert.equal(created.length, 3);
        assert.ok(created.every(node => !node.lip));
        for (const { id } of created) {
          await preview.evaluate(id => selectAndPan(nodes.find(node => node.id === id)), id);
          await preview.waitForFunction(id => {
            const node = nodes.find(item => item.id === id);
            const host = node.el.parentElement.parentElement.querySelector(':scope > .body-content');
            const view = host.getBoundingClientRect();
            const pill = node.el.querySelector(':scope > .titlebar').getBoundingClientRect();
            const x = Math.max(pill.left, view.left) + 6;
            const y = Math.max(pill.top, view.top) + 6;
            return host.scrollTop > host.clientHeight && x < view.right && y < view.bottom
              && document.elementFromPoint(x, y)?.closest('.node') === node.el;
          }, id);
        }
        await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
        assert.deepEqual(await branch(), created);
      } finally {
        await preview.close();
      }
    }
  });

  test('PDF annotations follow the page and survive JMM export and reopening', async () => {
    const preview = await browser.newPage({ viewport: { width: 820, height: 740 } });
    preview.setDefaultTimeout(10000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const pdf = pdfFixture([[612, 792], [792, 612]]);
      await preview.evaluate(content => {
        loadJsonData({ schemaVersion: 2, name: 'PDF markup', nodes: [
          { id: 2480, titleHtml: 'Root', branchLayout: 'list' },
          { id: 2481, parentId: 2480, titleHtml: 'Original PDF', bodyType: 'attachment',
            attachment: { name: 'Brief.pdf', mimeType: 'application/pdf', content } },
          { id: 2482, parentId: 2480, titleHtml: 'PDF shadow', shadowSourceId: 2481,
            bodyType: 'attachment', rolledUp: false, bodyW: 430, bodyH: 345 }
        ] });
        selectAndPan(nodes[2]);
      }, pdf.toString('base64'));
      await preview.getByRole('button', { name: 'View PDF', exact: true }).click();
      const reader = preview.locator('.pdf-view');
      const pageImage = number => reader.getByRole('img', { name: `Page ${number} of 2 in Brief.pdf` });
      const pageInk = number => reader.locator('.pdf-page').nth(number - 1).locator(':scope > svg.body-ink polyline');
      await pageImage(1).waitFor();
      const rendered = await pageImage(1).evaluate(canvas => {
        const context = canvas.getContext('2d');
        return [...context.getImageData(180, 320, 1, 1).data];
      });
      assert.deepEqual(rendered, [0, 0, 0, 255]);

      const draw = async (x, y) => {
        await beginAttachmentPen(preview);
        const surface = reader.locator('#inkOverlay');
        const box = await surface.boundingBox();
        await preview.mouse.move(box.x + x, box.y + y);
        await preview.mouse.down();
        await preview.mouse.move(box.x + x + 55, box.y + y + 20, { steps: 5 });
        await preview.mouse.up();
      };
      await draw(35, 32);
      const recovery = await preview.evaluate(() => {
        const size = MindMap.prepareNativeRecovery();
        const bytes = new Uint8Array(size);
        for (let cursor = 0; cursor < size; cursor += 256 * 1024) {
          bytes.set(Uint8Array.from(atob(MindMap.readNativeRecoveryChunk(cursor)), char => char.charCodeAt(0)), cursor);
        }
        MindMap.finishNativeRecovery(true);
        const map = JSON.parse(fflate.strFromU8(fflate.unzipSync(bytes)['map.json']));
        return { ink: map.nodes.find(node => node.id === 2481).pdfInk, draft: map.recovery.draft };
      });
      assert.match(recovery.ink[1], /<polyline/);
      assert.equal(recovery.draft, undefined);

      await preview.locator('#imageInkDone').click();
      const body = preview.locator('.node.selected > .body > .pdf-scroll');
      const bodyBox = await body.boundingBox();
      await preview.mouse.move(bodyBox.x + 70, bodyBox.y + 180);
      await preview.mouse.wheel(0, 730);
      await reader.getByText('2 / 2', { exact: true }).waitFor();
      await pageImage(2).waitFor();
      assert.equal(await pageInk(2).count(), 0);
      await draw(96, 39);
      await preview.locator('#imageInkDone').click();
      const second = await pageInk(2).getAttribute('points');

      const rollup = preview.locator('.node.selected > .titlebar > .rollup');
      await rollup.click();
      await reader.waitFor({ state: 'detached' });
      await rollup.click();
      await reader.getByText('2 / 2', { exact: true }).waitFor();
      assert.equal(await pageInk(2).getAttribute('points'), second);
      await reader.getByRole('button', { name: 'Previous PDF page' }).click();
      await reader.getByText('1 / 2', { exact: true }).waitFor();
      const first = await pageInk(1).getAttribute('points');
      assert.notEqual(first, second);

      await preview.getByRole('button', { name: 'Maximize', exact: true }).click();
      await preview.locator('#maxOverlay .pdf-view').waitFor();
      assert.equal(await pageInk(1).getAttribute('points'), first);
      assert.equal(await pageInk(1).locator('..').getAttribute('viewBox'), '0 0 612 792');
      await preview.locator('#tbBack').click();
      await preview.waitForFunction(() => !editorMaximized);

      const download = await downloadMapArchive(preview);
      const bytes = await readFile(await download.path());
      const archivePdf = await preview.evaluate(bytes => {
        const archive = fflate.unzipSync(Uint8Array.from(bytes));
        const map = JSON.parse(fflate.strFromU8(archive['map.json']));
        const owner = map.nodes.find(node => node.id === 2481);
        const shadow = map.nodes.find(node => node.id === 2482);
        return { pdf: [...archive[owner.attachment.content]], ownerPages: Object.keys(owner.pdfInk), shadowInk: shadow.pdfInk };
      }, [...bytes]);
      assert.deepEqual(Buffer.from(archivePdf.pdf), pdf);
      assert.deepEqual(archivePdf.ownerPages, ['1', '2']);
      assert.equal(archivePdf.shadowInk, undefined);

      const picker = preview.waitForEvent('filechooser');
      await preview.locator('#tbBack').click();
      await preview.getByRole('button', { name: 'Import JMM', exact: true }).click();
      await (await picker).setFiles({ name: 'PDF markup.jmm', buffer: bytes, mimeType: 'application/vnd.mindmap.jmm' });
      await preview.getByRole('dialog', { name: 'My maps' }).waitFor({ state: 'hidden' });
      const rolled = await preview.evaluate(() => {
        const shadow = nodes.find(node => node.id === 2482);
        selectAndPan(shadow);
        return shadow.rolledUp;
      });
      if (rolled) await preview.locator('.node.selected > .titlebar > .rollup').click();
      await pageImage(1).waitFor();
      assert.equal(await pageInk(1).getAttribute('points'), first);
      await reader.getByRole('button', { name: 'Next PDF page' }).click();
      await reader.getByText('2 / 2', { exact: true }).waitFor();
      assert.equal(await pageInk(2).getAttribute('points'), second);
      assert.equal(await pageInk(2).locator('..').getAttribute('viewBox'), '0 0 792 612');
    } finally {
      await preview.close();
    }
  });

  test('annotated PDF saves, previews, and packages all pages with their attachment', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 740 }, acceptDownloads: true });
    preview.setDefaultTimeout(15000);
    const original = pdfFixture([[612, 792], [470, 610, 90, [20, 30, 450, 590]], [300, 520]], 'Original searchable text');
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(content => {
        const ink = (w, h, color) => `<svg class="body-ink" width="${w}" height="${h}">
          <polyline points="40,75 135,75" fill="none" stroke="${color}" stroke-width="12"/></svg>`;
        loadJsonData({ schemaVersion: 2, name: 'Multi-page export', nodes: [
          { id: 7580, titleHtml: 'Page Alignment Targets', rolledUp: false, bodyW: 370, bodyH: 260,
            attachment: { name: 'Targets.pdf', mimeType: 'application/pdf', content },
            pdfInk: { 1: ink(612, 792, '#ed1414'), 2: ink(560, 430, '#144fea') }, pdfOverlayReferenceWidth: 340 },
          { id: 7581, parentId: 7580, titleHtml: 'New map', titleHidden: true, pillShape: 'unframed',
            bodyHtml: '<p><span style="font-family: Courier New, monospace; font-size: 22px; color: #bd1338">Rotated label</span></p>',
            bodyW: 220, bodyH: 108, rolledUp: false, inBody: true, isNestedMapRoot: true,
            background: { type: 'both', color: '#fff4a3', pattern: 'repeating-linear-gradient(0deg, transparent 0px, transparent 8px, #008000 8px, #008000 10px)' },
            attachmentAnchor: { page: 2, x: 0.30, y: 0.43 } },
          { id: 7582, parentId: 7581, titleHidden: true, pillShape: 'unframed',
            bodyHtml: '<svg class="body-ink" width="135" height="100"><rect x="20" y="28" width="60" height="66" fill="#b5179e"/></svg><p>Nested text label</p>',
            inBody: true, isNestedMapRoot: true, x: 36, y: 52, bodyW: 135, bodyH: 100, rolledUp: false,
            background: { type: 'color', color: '#aad8ff' } },
          { id: 7583, parentId: 7580, titleHidden: true, pillShape: 'unframed', bodyHtml: '<p>✓ Check</p>',
            rolledUp: false, inBody: true, isNestedMapRoot: true, attachmentAnchor: { page: 1, x: 0.62, y: 0.32 } },
          { id: 7584, parentId: 7581, titleHidden: true, bodyHtml: '<p>Outside the label frame</p>',
            inBody: true, isNestedMapRoot: true, x: 36, y: 125, rolledUp: false,
            background: { type: 'color', color: '#b5179e' } },
          { id: 7585, parentId: 7580, titleHtml: 'Review notes', bodyHtml: '<p>Ordinary note beside the PDF.</p>' }
        ] });
        select(nodes[0]); panToNodeInstant(nodes[0]);
      }, original.toString('base64'));
      const download = async button => {
        const [result] = await Promise.all([preview.waitForEvent('download'), button.click()]);
        return { name: result.suggestedFilename(), bytes: await readFile(await result.path()) };
      };
      const attachmentAction = async name => {
        await preview.getByRole('button', { name: 'Attachment actions', exact: true }).click();
        return preview.locator('#attachmentMenu').getByRole('button', { name, exact: true });
      };
      assert.deepEqual((await download(await attachmentAction('Save attachment'))).bytes, original);
      const annotated = await download(await attachmentAction('Save attachment with annotations'));
      assert.match(annotated.name, /annotated.*\.pdf$/);
      assert.notDeepEqual(annotated.bytes, original);
      const shareAction = async name => {
        await preview.locator('.node.selected > .titlebar > .dots').click();
        await preview.locator('#menu').getByRole('button', { name: 'Share', exact: true }).click();
        return preview.locator('#shareMenu').getByRole('button', { name, exact: true });
      };
      const shared = await download(await shareAction('PDF'));
      assert.deepEqual(shared.bytes, annotated.bytes);
      assert.equal(preview.context().pages().length, 1);
      const pdf = await preview.evaluate(async base64 => {
        const files = fflate.unzipSync(Uint8Array.from(atob(document.getElementById('pdfRendererBundle').textContent), c => c.charCodeAt(0)));
        const url = path => URL.createObjectURL(new Blob([files[path]], { type: 'text/javascript' }));
        const apiUrl = url('legacy/build/pdf.min.mjs');
        const workerUrl = url('legacy/build/pdf.worker.min.mjs');
        const api = await import(apiUrl);
        api.GlobalWorkerOptions.workerSrc = workerUrl;
        const task = api.getDocument({ data: Uint8Array.from(atob(base64), c => c.charCodeAt(0)) });
        try {
          const document = await task.promise;
          const report = [];
          for (let number = 1; number <= document.numPages; number++) {
            const page = await document.getPage(number);
            const viewport = page.getViewport({ scale: 1 });
            const { width, height } = viewport;
            const items = (await page.getTextContent()).items;
            const text = items.map(item => item.str).join(' ');
            const labels = items.filter(item => /Rotated label|Nested text label/.test(item.str)).map(item => ({
              position: viewport.convertToViewportPoint(item.transform[4], item.transform[5]), width: item.width
            }));
            report.push({ number, width, height, text, labels });
          }
          return report;
        } finally {
          await task.destroy();
          URL.revokeObjectURL(apiUrl);
          URL.revokeObjectURL(workerUrl);
        }
      }, shared.bytes.toString('base64'));
      assert.deepEqual(pdf.map(({ width, height }) => [width, height]), [[612, 792], [560, 430], [300, 520]]);
      assert.ok(pdf.every(page => page.text.includes('Original searchable text')));
      assert.deepEqual(pdf.map(page => page.labels.length), [0, 2, 0]);
      assert.match(pdf[1].text, /Rotated label\s+Nested text label/);
      assert.doesNotMatch(pdf[1].text, /Outside the label frame/);
      const [styled, nested] = pdf[1].labels;
      assert.ok(styled.position[0] > 168 && styled.position[0] < 205 && styled.position[1] < 255,
        JSON.stringify(styled));
      assert.ok(styled.width > 265 && styled.width < 300, JSON.stringify(styled));
      assert.ok(nested.position[0] > 220 && nested.position[1] > 265, JSON.stringify(nested));

      await (await shareAction('HTML Document')).click();
      const dialog = preview.getByRole('dialog', { name: 'HTML Document preview' });
      await dialog.getByRole('heading', { name: 'Page Alignment Targets', exact: true }).waitFor();
      assert.equal(await dialog.getByRole('heading', { name: 'New map', exact: true }).count(), 0);
      await dialog.getByText('Ordinary note beside the PDF.', { exact: true }).waitFor();
      assert.doesNotMatch(await dialog.textContent(), /Rotated label|Nested text label|Outside the label frame|✓ Check/);
      const pixel = (pageNumber, width, height) => dialog.getByRole('img', { name: new RegExp('page ' + pageNumber + ' of 3$') })
        .evaluate((canvas, [w, h]) => Array.from(canvas.getContext('2d')
          .getImageData(Math.round(75 * canvas.width / w), Math.round(75 * canvas.height / h), 1, 1).data), [width, height]);
      const red = await pixel(1, 612, 792);
      assert.ok(red[0] > 200 && red[1] < 55 && red[2] < 55, red.join(','));
      const rasterLabel = await dialog.getByRole('img', { name: /page 1 of 3$/ }).evaluate(canvas => {
        const { width, height } = canvas;
        const pixels = canvas.getContext('2d').getImageData(
          Math.round(width * 0.62), Math.round(height * 0.32), Math.round(width * 0.2), Math.round(height * 0.08));
        return pixels.data.some((channel, i) => i % 4 === 0 && channel < 100 && pixels.data[i + 3] > 0);
      });
      assert.ok(rasterLabel, 'Label with an unsupported PDF font character should remain visible');
      await dialog.getByRole('button', { name: 'Next page' }).click();
      const blue = await pixel(2, 560, 430);
      assert.ok(blue[2] > 180 && blue[0] < 55 && blue[1] < 110, blue.join(','));
      const backgrounds = await dialog.getByRole('img', { name: /page 2 of 3$/ }).evaluate(canvas => {
        const x = Math.floor(canvas.width * 0.30), y = Math.floor(canvas.height * 0.43);
        const width = canvas.width - x;
        const pixels = canvas.getContext('2d').getImageData(x, y, width, canvas.height - y).data;
        let yellow = 0, green = 0, lightBlue = 0, styledText = 0, nestedInk = 0, clippedInk = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          const [r, g, b] = pixels.subarray(i, i + 3);
          const pageY = (y + Math.floor(i / 4 / width)) / canvas.height;
          if (r > 230 && g > 220 && b > 140 && b < 190) yellow++;
          if (r < 40 && g > 90 && g < 160 && b < 40) green++;
          if (r > 140 && r < 195 && g > 190 && g < 240 && b > 235) lightBlue++;
          if (r > 165 && r < 220 && g < 60 && b > 35 && b < 100) styledText++;
          if (r > 155 && r < 210 && g < 55 && b > 130 && b < 185) {
            if (pageY > 0.86) clippedInk++;
            else nestedInk++;
          }
        }
        return { yellow, green, lightBlue, styledText, nestedInk, clippedInk };
      });
      assert.ok(backgrounds.yellow > 100 && backgrounds.green > 100 && backgrounds.lightBlue > 100
        && backgrounds.styledText > 100 && backgrounds.nestedInk > 100 && backgrounds.clippedInk === 0,
        JSON.stringify(backgrounds));
      await dialog.getByRole('button', { name: 'Next page' }).click();
      await dialog.getByRole('img', { name: /page 3 of 3$/ }).waitFor();
      assert.equal(await dialog.getByRole('button', { name: 'Next page' }).isDisabled(), true);
      const document = await download(dialog.getByRole('button', { name: 'Save HTML Document', exact: true }));
      await preview.evaluate(() => document.getElementById('tbBack').click());
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(preview.url(), MAP_URL);
      const markdown = await download(await shareAction('Markdown'));
      const latex = await download(await shareAction('LaTeX'));
      const tree = await download(await shareAction('Tree'));
      assert.equal(tree.name, 'mindmap-tree.txt');
      assert.match(tree.bytes.toString(), /Ordinary note beside the PDF\./);
      assert.doesNotMatch(tree.bytes.toString(), /Rotated label|Nested text label|Outside the label frame|✓ Check/);
      for (const [result, entry] of [[document, 'document.html'], [markdown, 'mindmap.md'], [latex, 'mindmap.tex']]) {
        assert.match(result.name, /\.zip$/);
        const archive = await preview.evaluate(({ encoded, entry }) => {
          const files = fflate.unzipSync(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)));
          const pdfPath = Object.keys(files).find(file => file.startsWith('attachments/') && file.endsWith('.pdf'));
          return { contents: fflate.strFromU8(files[entry]), pdfPath, pdf: Array.from(files[pdfPath]) };
        }, { encoded: result.bytes.toString('base64'), entry });
        assert.ok(archive.pdfPath && archive.contents.includes(archive.pdfPath));
        assert.ok(archive.contents.includes('Ordinary note beside the PDF.'));
        assert.doesNotMatch(archive.contents, /Rotated label|Nested text label|Outside the label frame|✓ Check/);
        assert.deepEqual(Buffer.from(archive.pdf), shared.bytes);
        if (entry === 'mindmap.tex') assert.ok(archive.contents.includes(`\\includepdf[pages=-]{${archive.pdfPath}}`));
      }
    } finally {
      await preview.close();
    }
  });

  test('HTML Document exports a regular note with its inline PDF', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 740 }, acceptDownloads: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const pdf = pdfFixture([[612, 792], [792, 612]], 'Inline PDF reference');
      await preview.evaluate(content => {
        const id = 'db785bfd-f430-4b61-916b-8466d67ae612';
        loadJsonData({ schemaVersion: 2, name: 'Reading notes', nodes: [
          { id: 7590, titleHtml: 'Reading notes', bodyType: 'richtext', rolledUp: false,
            bodyHtml: `<p>Before the PDF: <span data-attachment-id="${id}">Reference.pdf</span>.</p><p>After the PDF.</p>`,
            inlineAttachments: [{ id, name: 'Reference.pdf', mimeType: 'application/pdf', content }] }
        ] });
        selectAndPan(nodes[0]);
      }, pdf.toString('base64'));

      await preview.waitForFunction(() => selected && !selected._justSelected);
      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Share', exact: true }).click();
      await preview.locator('#shareMenu').getByRole('button', { name: 'HTML Document', exact: true }).click();
      const dialog = preview.getByRole('dialog', { name: 'HTML Document preview' });
      await dialog.getByRole('heading', { name: 'Reading notes' }).waitFor();
      await dialog.getByText('After the PDF.', { exact: true }).waitFor();
      const link = dialog.getByRole('link', { name: 'Reference.pdf', exact: true });
      assert.equal(await link.getAttribute('href'), '#document-attachment-1-1');
      await link.click();
      assert.equal(preview.url(), MAP_URL);
      await dialog.getByRole('img', { name: 'Reference.pdf, page 1 of 2' }).waitFor();
      await dialog.getByRole('button', { name: 'Next page', exact: true }).click();
      await dialog.getByRole('img', { name: 'Reference.pdf, page 2 of 2' }).waitFor();

      const [saved] = await Promise.all([preview.waitForEvent('download'),
        dialog.getByRole('button', { name: 'Save HTML Document', exact: true }).click()]);
      assert.match(saved.suggestedFilename(), /\.zip$/);
      const archive = await preview.evaluate(encoded => {
        const files = fflate.unzipSync(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)));
        const doc = new DOMParser().parseFromString(fflate.strFromU8(files['document.html']), 'text/html');
        const link = doc.querySelector('p a');
        const figure = doc.querySelector(link.getAttribute('href'));
        const path = figure.querySelector('object[type="application/pdf"]').getAttribute('data');
        return { title: doc.title, paragraphs: Array.from(doc.querySelectorAll('p'), p => p.textContent),
          link: link.textContent, path, fileLink: figure.querySelector('figcaption a').getAttribute('href'),
          bytes: Array.from(files[path]) };
      }, (await readFile(await saved.path())).toString('base64'));
      assert.equal(archive.title, 'Reading notes');
      assert.deepEqual(archive.paragraphs, ['Before the PDF: Reference.pdf.', 'After the PDF.']);
      assert.equal(archive.link, 'Reference.pdf');
      assert.equal(archive.fileLink, archive.path);
      assert.deepEqual(Buffer.from(archive.bytes), pdf);
      await preview.evaluate(() => document.getElementById('tbBack').click());
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(await preview.evaluate(() => selected.text), 'Reading notes');
    } finally {
      await preview.close();
    }
  });

  test('document PDF preserves embedded PDF views and bookmarks full child documents', async () => {
    const preview = await browser.newPage({ viewport: { width: 940, height: 740 }, acceptDownloads: true });
    preview.setDefaultTimeout(15000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const reference = pdfFixture([[612, 792], [792, 612]], 'Reference page text',
        '1 0 0 rg 0 396 792 396 re f\n0 1 0 rg 0 0 792 396 re f\n');
      await preview.evaluate(content => {
        const attachment = { name: 'Reference.pdf', mimeType: 'application/pdf', content };
        const ink = '<svg class="body-ink" xmlns="http://www.w3.org/2000/svg" width="612" height="792">'
          + '<polyline points="20,70 360,70" stroke="#0000ff" stroke-width="22" fill="none"/>'
          + '<polyline points="20,550 360,550" stroke="#ff00ff" stroke-width="22" fill="none"/></svg>';
        loadJsonData({ schemaVersion: 2, name: 'Document branch', nodes: [
          { id: 7580, titleHtml: 'Review document', bodyType: 'document', bodyW: 590, bodyH: 250, rolledUp: false,
            bodyHtml: '<svg class="body-ink" width="586" height="250"><polyline points="30,15 170,15"'
              + ' stroke="#09abca" stroke-width="8" fill="none"/></svg>'
              + '<h2>Overview</h2><p>Review text before the references.</p><h3>Check placements</h3>'
              + '<p>More notes from the review.</p>'.repeat(6) + '<p>Next steps after the references.</p>' },
          { id: 7581, parentId: 7580, titleHtml: 'Embedded top', inBody: true, isNestedMapRoot: true,
            attachment, pdfInk: { 1: ink }, bodyW: 268, bodyH: 110, rolledUp: false, x: 20, y: 98,
            pdfPreview: { open: true, page: 1, offset: 0 } },
          { id: 7582, parentId: 7580, titleHtml: 'Embedded shadow', titleHidden: true, shadowSourceId: 7581,
            inBody: true, isNestedMapRoot: true, bodyW: 268, bodyH: 110, rolledUp: false, x: 140, y: 265,
            pdfPreview: { open: true, page: 1, offset: 0.61 } },
          { id: 7583, parentId: 7580, titleHtml: 'Complete reference', attachment },
          { id: 7584, parentId: 7583, titleHtml: 'Follow-up', bodyHtml: '<p>Follow-up text.</p>' }
        ] });
        selectAndPan(nodes[0]);
      }, reference.toString('base64'));
      await preview.waitForFunction(() => selected && !selected._justSelected
        && selected.el.querySelector('.body-content').scrollHeight > selected.el.querySelector('.body-content').clientHeight);
      const scroll = () => preview.evaluate(() => nodes[0].el.querySelector('.body-content').scrollTop);
      const before = await scroll();

      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Share', exact: true }).click();
      await preview.locator('#shareMenu').getByRole('button', { name: 'PDF', exact: true }).click();
      const options = preview.getByRole('dialog', { name: 'Export PDF' });
      assert.equal(await options.getByRole('checkbox', { name: 'Include table of contents' }).isChecked(), true);
      const [download] = await Promise.all([preview.waitForEvent('download'),
        options.getByRole('button', { name: 'Save PDF', exact: true }).click()]);
      assert.equal(download.suggestedFilename(), 'Review document.pdf');
      assert.equal(await scroll(), before);
      assert.equal(preview.url(), MAP_URL);
      const report = await preview.evaluate(async encoded => {
        const files = fflate.unzipSync(Uint8Array.from(atob(document.getElementById('pdfRendererBundle').textContent), c => c.charCodeAt(0)));
        const url = path => URL.createObjectURL(new Blob([files[path]], { type: 'text/javascript' }));
        const apiUrl = url('legacy/build/pdf.min.mjs');
        const workerUrl = url('legacy/build/pdf.worker.min.mjs');
        const api = await import(apiUrl);
        api.GlobalWorkerOptions.workerSrc = workerUrl;
        const task = api.getDocument({ data: Uint8Array.from(atob(encoded), c => c.charCodeAt(0)) });
        try {
          const pdf = await task.promise;
          const bookmarks = async items => Promise.all(items.map(async item => ({
            title: item.title, page: (await pdf.getPageIndex(item.dest[0])) + 1, children: await bookmarks(item.items)
          })));
          const contents = await pdf.getPage(1);
          const entries = (await contents.getTextContent()).items.filter(item => item.str.trim())
            .map(item => ({ title: item.str, x: item.transform[4] }));
          const links = await Promise.all((await contents.getAnnotations()).filter(item => item.subtype === 'Link')
            .map(async item => ({ page: (await pdf.getPageIndex(item.dest[0])) + 1,
              x: item.rect[0], mode: item.dest[1].name, position: item.dest[2] })));
          const pages = [];
          for (let number = 1; number <= pdf.numPages; number++) {
            const page = await pdf.getPage(number);
            const viewport = page.getViewport({ scale: 1 });
            const runs = (await page.getTextContent()).items;
            const colors = {};
            const textY = {};
            if (number === 2) {
              const canvas = document.createElement('canvas');
              canvas.width = viewport.width;
              canvas.height = viewport.height;
              await page.render({ canvas, viewport }).promise;
              for (const run of runs.filter(item => item.str.trim())) {
                textY[run.str] = viewport.convertToViewportPoint(run.transform[4], run.transform[5])[1];
              }
              const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
              for (let i = 0; i < pixels.length; i += 4) {
                const [red, green, blue] = pixels.subarray(i, i + 3);
                let color;
                if (red > 225 && green < 30 && blue < 30) color = 'red';
                if (red < 30 && green > 225 && blue < 30) color = 'green';
                if (red < 30 && green < 30 && blue > 225) color = 'blue';
                if (red > 225 && green < 30 && blue > 225) color = 'magenta';
                if (red === 9 && green === 171 && blue === 202) color = 'noteInk';
                if (color) {
                  const x = i / 4 % canvas.width, y = Math.floor(i / 4 / canvas.width);
                  const area = colors[color] ??= { count: 0, left: x, top: y, bottom: y };
                  area.count++;
                  area.left = Math.min(area.left, x);
                  area.bottom = y;
                }
              }
            }
            pages.push({ size: [viewport.width, viewport.height], text: runs.map(run => run.str).join(' '), colors, textY });
          }
          return { pages, entries, links, outline: await bookmarks(await pdf.getOutline()) };
        } finally {
          await task.destroy();
          URL.revokeObjectURL(apiUrl);
          URL.revokeObjectURL(workerUrl);
        }
      }, (await readFile(await download.path())).toString('base64'));
      assert.deepEqual(report.outline, [{ title: 'Review document', page: 2, children: [
        { title: 'Overview', page: 2, children: [{ title: 'Check placements', page: 2, children: [] }] },
        { title: 'Complete reference', page: 3, children: [{ title: 'Follow-up', page: 5, children: [] }] }
      ] }]);
      assert.deepEqual(report.entries.map(entry => entry.title),
        ['Contents', 'Review document', '2', 'Overview', '2', 'Check placements', '2', 'Complete reference', '3', 'Follow-up', '5']);
      assert.deepEqual(report.links.map(link => link.page), [2, 2, 2, 3, 5]);
      assert.deepEqual(report.links.map(link => link.mode), ['Fit', 'FitH', 'FitH', 'Fit', 'Fit']);
      const [root, overview, subheading, child, grandchild] = report.links;
      assert.ok(root.x < overview.x && overview.x === child.x && child.x < grandchild.x && grandchild.x === subheading.x);
      assert.ok(overview.position > subheading.position);
      assert.match(report.pages[1].text, /^Review document\s+Overview\s+Review text before the references/);
      assert.match(report.pages[1].text, /Embedded top/);
      assert.doesNotMatch(report.pages[1].text, /Reference page text|Embedded shadow|Reference\.pdf/);
      assert.deepEqual(report.pages.slice(2, 4).map(page => page.size), [[612, 792], [792, 612]]);
      assert.ok(report.pages.slice(2, 4).every(page => page.text.includes('Reference page text')));
      assert.match(report.pages[4].text, /Follow-up text/);
      const { textY, colors: { red, green, blue, magenta, noteInk } } = report.pages[1];
      assert.ok([red, green, blue, magenta, noteInk].every(color => color?.count > 150),
        JSON.stringify(report.pages[1].colors));
      assert.ok(noteInk.bottom < red.top && red.bottom < green.top);
      assert.ok(blue.top >= red.top && blue.bottom <= red.bottom);
      assert.ok(magenta.top >= green.top && magenta.bottom <= green.bottom);
      assert.ok(Math.abs(green.left - red.left - 90) < 2, JSON.stringify({ red, green }));
      assert.ok(textY['Review text before the references.'] < red.top
        && textY['Next steps after the references.'] > green.bottom, JSON.stringify(report.pages[1]));
    } finally {
      await preview.close();
    }
  });

  test('PDF contents are optional and remember the last export setting', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 740 }, acceptDownloads: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const openPdfExport = async () => {
        await preview.waitForFunction(() => selected && !selected._justSelected);
        await preview.locator('.node.selected > .titlebar > .dots').click();
        await preview.locator('#menu').getByRole('button', { name: 'Share', exact: true }).click();
        return preview.locator('#shareMenu').getByRole('button', { name: 'PDF', exact: true });
      };
      const load = bodyHtml => preview.evaluate(bodyHtml => {
        loadJsonData({ schemaVersion: 2, nodes: [{
          id: 7590, titleHtml: 'Project notes', bodyType: 'document', bodyHtml, rolledUp: false
        }] });
        selectAndPan(nodes[0]);
      }, bodyHtml);
      const save = async button => {
        const [download] = await Promise.all([preview.waitForEvent('download'), button.click()]);
        return preview.evaluate(async base64 => {
          const { PDFDocument, PDFName } = window.PDFLib;
          const pdf = await PDFDocument.load(Uint8Array.from(atob(base64), c => c.charCodeAt(0)));
          return { pages: pdf.getPageCount(), links: pdf.getPage(0).node.Annots()?.size() || 0,
            bookmarks: pdf.catalog.has(PDFName.of('Outlines')) };
        }, (await readFile(await download.path())).toString('base64'));
      };
      await load('<p>One unstructured note.</p>');
      assert.deepEqual(await save(await openPdfExport()), { pages: 1, links: 0, bookmarks: false });
      await load('<h2>Background</h2><p>Project details.</p><h3>Dates</h3><p>Planned milestones.</p>');
      const options = preview.getByRole('dialog', { name: 'Export PDF' });
      await (await openPdfExport()).click();
      const checkbox = options.getByRole('checkbox', { name: 'Include table of contents' });
      assert.equal(await checkbox.isChecked(), true);
      await checkbox.uncheck();
      await options.getByRole('button', { name: 'Cancel', exact: true }).click();
      await options.waitFor({ state: 'hidden' });
      await (await openPdfExport()).click();
      assert.equal(await checkbox.isChecked(), true);
      await checkbox.uncheck();
      assert.deepEqual(await save(options.getByRole('button', { name: 'Save PDF' })),
        { pages: 1, links: 0, bookmarks: true });

      await preview.reload();
      await preview.waitForFunction(() => initComplete);
      await load('<h2>Another document</h2><p>More details.</p><h3>References</h3>');
      await (await openPdfExport()).click();
      assert.equal(await checkbox.isChecked(), false);
      await checkbox.check();
      assert.deepEqual(await save(options.getByRole('button', { name: 'Save PDF' })),
        { pages: 2, links: 3, bookmarks: true });

      await preview.reload();
      await preview.waitForFunction(() => initComplete);
      await load('<h2>Next document</h2><p>More notes.</p>');
      await (await openPdfExport()).click();
      assert.equal(await checkbox.isChecked(), true);
    } finally {
      await preview.close();
    }
  });

  test('Android stages the annotated PDF and document PDF for file sharing', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 720 } });
    try {
      await preview.route(MAP_URL, async route => {
        const html = (await readFile(fileURLToPath(MAP_URL), 'utf8'))
          .replace("location.protocol === 'file:' && location.pathname === ANDROID_ASSET", 'true')
          .replace('location.href = `mindnote:save-image-export/${owner.id}`;', "window.exportCommand = ['save', owner.id];")
          .replace('location.href = `mindnote:share-file/${owner.id}`;', "window.exportCommand = ['share', owner.id];");
        await route.fulfill({ body: html, contentType: 'text/html' });
      });
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(content => {
        MindMap.enableNativeMapLibrary(null, null, true, true, true);
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7580, titleHtml: 'Android PDF export', rolledUp: false, bodyW: 360, bodyH: 250,
            attachment: { name: 'Targets.pdf', mimeType: 'application/pdf', content },
            pdfInk: { 1: '<svg class="body-ink" width="612" height="792"><line x1="40" y1="75" x2="125" y2="75" stroke="red" stroke-width="7"/></svg>' } }
        ] });
        select(nodes[0]); panToNodeInstant(nodes[0]);
      }, pdfFixture([[612, 792]]).toString('base64'));
      const read = async action => {
        await preview.waitForFunction(expected => window.exportCommand?.[0] === expected, action);
        return preview.evaluate(() => {
          const metadata = MindMap.prepareNativeImageExport(window.exportCommand[1]);
          const content = MindMap.readNativeExportChunk(0);
          MindMap.clearNativeExport();
          return { metadata, content };
        });
      };
      await preview.getByRole('button', { name: 'Attachment actions', exact: true }).click();
      await preview.locator('#attachmentMenu').getByRole('button', { name: 'Save attachment with annotations', exact: true }).click();
      const saved = await read('save');
      assert.equal(saved.metadata.mimeType, 'application/pdf');
      assert.equal(Buffer.from(saved.content, 'base64').subarray(0, 4).toString(), '%PDF');
      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Share', exact: true }).click();
      await preview.locator('#shareMenu').getByRole('button', { name: 'PDF', exact: true }).click();
      assert.deepEqual(await read('share'), saved);
      assert.equal(preview.url(), MAP_URL);

      await preview.evaluate(() => {
        window.exportCommand = null;
        loadJsonData({ schemaVersion: 2, nodes: [{
          id: 7590, titleHtml: 'Review note', bodyType: 'document', bodyHtml: '<h2>Native PDF share</h2>', rolledUp: false
        }] });
        selectAndPan(nodes[0]);
      });
      await preview.waitForFunction(() => selected && !selected._justSelected);
      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Share', exact: true }).click();
      await preview.locator('#shareMenu').getByRole('button', { name: 'PDF', exact: true }).click();
      await preview.getByRole('dialog', { name: 'Export PDF' }).getByRole('button', { name: 'Share PDF', exact: true }).click();
      const document = await read('share');
      assert.equal(document.metadata.mimeType, 'application/pdf');
      assert.equal(document.metadata.filename, 'Review note.pdf');
      assert.equal(Buffer.from(document.content, 'base64').subarray(0, 4).toString(), '%PDF');
      assert.equal(preview.url(), MAP_URL);
    } finally {
      await preview.close();
    }
  });

  test('annotated image node exports a composed PDF and keeps the original image intact', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 620 }, acceptDownloads: true });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const original = await preview.evaluate(() => {
        const img = document.createElement('canvas');
        img.width = 400;
        img.height = 240;
        const ctx = img.getContext('2d');
        ctx.fillStyle = '#1b66ac';
        ctx.fillRect(0, 0, img.width, img.height);
        const bytes = img.toDataURL().split(',')[1];
        loadJsonData({ schemaVersion: 2, name: 'Image with ink', nodes: [
          { id: 7581, titleHtml: 'Diagram', rolledUp: false, bodyW: 380, bodyH: 230,
            attachment: { name: 'Diagram.png', mimeType: 'image/png', content: bytes } },
          { id: 7582, parentId: 7581, titleHidden: true, pillShape: 'unframed',
            bodyHtml: '<p><span style="color: #bd1338; font-size: 20px; font-family: serif">Image label</span></p>',
            bodyW: 132, bodyH: 58, rolledUp: false, inBody: true, isNestedMapRoot: true,
            background: { type: 'both', color: '#fff4a3', pattern: 'repeating-linear-gradient(0deg, transparent 0px, transparent 8px, #008000 8px, #008000 10px)' },
            attachmentAnchor: { page: 0, x: 0.56, y: 0.6 } }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        return bytes;
      });
      await beginAttachmentPen(preview);
      const area = await preview.locator('#inkOverlay').boundingBox();
      await preview.evaluate(() => { window._color = '#ff0000'; window._width = 10; });
      await preview.mouse.move(area.x + 70, area.y + 70);
      await preview.mouse.down();
      await preview.mouse.move(area.x + 190, area.y + 100, { steps: 8 });
      await preview.mouse.up();
      await preview.locator('#imageInkDone').click();
      await preview.locator('.image-page > .attachment-ink polyline').waitFor({ state: 'attached' });
      const reopened = await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        return { ink: nodes[0].bodyHtml, original: nodes[0].attachment.content };
      });
      assert.match(reopened.ink, /<polyline/);
      assert.equal(reopened.original, original);
      await preview.waitForFunction(() => selected && !selected._justSelected);
      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Share' }).click();
      const download = preview.waitForEvent('download');
      await preview.locator('#shareMenu').getByRole('button', { name: 'PDF', exact: true }).click();
      const result = await download;
      assert.equal(result.suggestedFilename(), 'Diagram.pdf');
      const pdf = require('node:fs').readFileSync(await result.path());
      assert.match(pdf.subarray(0, 8).toString(), /%PDF-1\.4/);
      const jpegStart = pdf.indexOf(Buffer.from([255, 216, 255]));
      const jpegEnd = pdf.indexOf(Buffer.from([255, 217]), jpegStart);
      assert.ok(jpegStart > 0 && jpegEnd > jpegStart, 'PDF should contain a JPEG of the image and ink');
      const inkColors = (format, bytes) => preview.evaluate(async ({ format, encoded }) => {
        const image = new Image();
        image.src = 'data:image/' + format + ';base64,' + encoded;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0);
        const bytes = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let red = 0, blue = 0, label = 0, yellow = 0, green = 0;
        for (let i = 0; i < bytes.length; i += 4) {
          if (bytes[i] > 180 && bytes[i + 1] < 75 && bytes[i + 2] < 75) red++;
          if (bytes[i + 2] > 120 && bytes[i] < 90) blue++;
          const x = (i / 4) % canvas.width, y = Math.floor(i / 4 / canvas.width);
          if (x > canvas.width * 0.56 && y > canvas.height * 0.6) {
            const [r, g, b] = bytes.subarray(i, i + 3);
            if (r > 155 && r < 230 && g < 75 && b > 28 && b < 110) label++;
            if (r > 220 && g > 200 && b > 110 && b < 200) yellow++;
            if (r < 185 && g > 75 && g < 190 && b < 140) green++;
          }
        }
        return { red, blue, label, yellow, green };
      }, { format, encoded: bytes.toString('base64') });
      const colors = await inkColors('jpeg', pdf.subarray(jpegStart, jpegEnd + 2));
      assert.ok(colors.red > 30 && colors.blue > 1000 && colors.label > 5, JSON.stringify(colors));
      assert.ok(colors.yellow > 30 && colors.green > 10, JSON.stringify(colors));
      await preview.getByRole('button', { name: 'Attachment actions', exact: true }).click();
      const [annotated] = await Promise.all([preview.waitForEvent('download'),
        preview.locator('#attachmentMenu').getByRole('button', { name: 'Save attachment with annotations', exact: true }).click()]);
      assert.equal(annotated.suggestedFilename(), 'Diagram (annotated).png');
      const png = await inkColors('png', await readFile(await annotated.path()));
      assert.ok(png.red > 30 && png.blue > 1000 && png.label > 5, JSON.stringify(png));
      assert.ok(png.yellow > 30 && png.green > 10, JSON.stringify(png));
    } finally {
      await preview.close();
    }
  });

  test('pen strokes drawn at different image zoom levels keep the same width', async () => {
    const preview = await browser.newPage({ viewport: { width: 430, height: 760 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(10000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        const image = document.createElement('canvas');
        image.width = 320;
        image.height = 640;
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7950, titleHtml: 'Image ink widths', bodyW: 320, bodyH: 260, rolledUp: false,
            attachment: { name: 'Ink.png', mimeType: 'image/png', content: image.toDataURL().split(',')[1] } }
        ] });
        selectAndPan(nodes[0]);
        MindMap.setTool('pen');
        MindMap.setWidth(4);
      });
      await beginAttachmentPen(preview);
      const overlay = preview.locator('.image-page > #inkOverlay');
      await overlay.waitFor();
      const draw = async y => {
        const box = await overlay.boundingBox();
        await preview.mouse.move(box.x + 40, box.y + y);
        await preview.mouse.down();
        await preview.mouse.move(box.x + 115, box.y + y, { steps: 5 });
        await preview.mouse.up();
      };
      const scale = () => preview.evaluate(() => inkOverlay.canvasTransform[0]);
      await draw(55);
      const before = await scale();
      const box = await overlay.boundingBox();
      const fingers = gap => [-gap, gap].map((dx, id) => ({
        x: box.x + box.width / 2 + dx, y: box.y + box.height / 2, id
      }));
      const touch = await preview.context().newCDPSession(preview);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: fingers(35) });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: fingers(70) });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      assert.ok(Math.abs((await scale()) / before - 2) < 0.03, 'Both strokes should render at the new zoom');
      await draw(135);
      assert.deepEqual(await preview.evaluate(() => inkOverlay.strokes.map(stroke => stroke.width)), [4, 4]);
      await preview.locator('#imageInkDone').tap();

      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      const ink = preview.locator('.image-page > svg.attachment-ink');
      await ink.waitFor();
      const strokes = ink.locator('polyline');
      await strokes.nth(1).waitFor({ state: 'attached' });
      assert.deepEqual(await strokes.evaluateAll(elements => elements.map(element => element.getAttribute('stroke-width'))),
        ['4', '4']);
    } finally {
      await preview.close();
    }
  });

  test('attached image preview scrolls and preserves image-anchored ink across crop and reopening', async () => {
    const preview = await browser.newPage({ viewport: { width: 480, height: 780 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const original = await preview.evaluate(() => {
        const image = document.createElement('canvas');
        image.width = 320;
        image.height = 1500;
        const paint = image.getContext('2d');
        paint.fillStyle = '#b9ddff';
        paint.fillRect(0, 0, image.width, image.height);
        const bytes = image.toDataURL().split(',')[1];
        loadJsonData({ schemaVersion: 2, name: 'Tall image', nodes: [
          { id: 7583, titleHtml: 'Tall image', rolledUp: false, bodyW: 320, bodyH: 300,
            attachment: { name: 'Tall.png', mimeType: 'image/png', content: bytes } }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        return bytes;
      });
      await preview.waitForFunction(() => MindMap.imageAnnotationSurface(nodes[0]));
      const scroller = preview.locator('.image-scroll');
      const box = await scroller.boundingBox();
      const point = { x: box.x + 125, y: box.y + 235 };
      const touch = await preview.context().newCDPSession(preview);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      for (let i = 1; i <= 8; i++) await touch.send('Input.dispatchTouchEvent', {
        type: 'touchMove', touchPoints: [{ x: point.x, y: point.y - i * 23 }]
      });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await preview.waitForFunction(() => document.querySelector('.image-scroll').scrollTop > 100);

      await beginAttachmentPen(preview);
      const overlay = preview.locator('.image-page > #inkOverlay');
      await overlay.waitFor();
      const area = await overlay.boundingBox();
      assert.ok(await overlay.locator('canvas').first().evaluate(canvas => canvas.height) <= box.height + 1);
      await preview.mouse.move(area.x + 90, area.y + 80);
      await preview.mouse.down();
      await preview.mouse.move(area.x + 140, area.y + 110, { steps: 7 });
      await preview.mouse.up();
      await preview.locator('#imageInkDone').tap();
      const ink = preview.locator('.image-page > .attachment-ink');
      const points = await ink.locator('polyline').getAttribute('points');
      assert.ok(Number(points.split(' ')[0].split(',')[1]) > 100, 'Ink starts within the scrolled image');

      const beforeRoll = await scroller.evaluate(el => new Promise(resolve => {
        let previous = el.scrollTop, stableFrames = 0;
        const measure = () => {
          const top = el.scrollTop;
          stableFrames = top === previous ? stableFrames + 1 : 0;
          previous = top;
          if (stableFrames >= 8) resolve(top);
          else requestAnimationFrame(measure);
        };
        requestAnimationFrame(measure);
      }));
      const roll = preview.locator('.node.selected > .titlebar > .rollup');
      await roll.tap();
      await preview.locator('.node.selected.rolled').waitFor();
      await roll.tap();
      await preview.waitForFunction(target => Math.abs(document.querySelector('.image-scroll').scrollTop - target) < 3, beforeRoll);
      assert.equal(await ink.locator('polyline').getAttribute('points'), points);

      await preview.locator('.attachment-more').tap();
      await preview.getByRole('button', { name: 'Crop image', exact: true }).tap();
      const crop = preview.getByRole('dialog', { name: 'Crop image' });
      await crop.getByRole('button', { name: 'Crop top left' }).press('Shift+ArrowRight');
      await crop.getByRole('button', { name: 'Apply crop' }).tap();
      await preview.locator('.attachment-crop-view').waitFor();
      assert.equal(await ink.locator('polyline').getAttribute('points'), points);
      assert.equal(Number((await ink.getAttribute('viewBox')).split(' ')[0]), 16);

      await preview.getByRole('button', { name: 'Maximize', exact: true }).tap();
      await preview.locator('#maxOverlay .image-page').waitFor();
      assert.equal(await ink.locator('polyline').getAttribute('points'), points);
      await preview.locator('#tbBack').tap();
      await preview.waitForFunction(() => !editorMaximized);

      const archive = await preview.evaluate(() => {
        const data = MindMap.prepareJmmSave().content;
        const node = JSON.parse(data).nodes[0];
        loadJsonData(JSON.parse(data));
        return node;
      });
      assert.equal(archive.attachment.content, original);
      assert.equal(Object.hasOwn(archive, 'imageScroll'), false);
      assert.equal(await ink.locator('polyline').getAttribute('points'), points);
    } finally {
      await preview.close();
    }
  });

  test('PDF attachment preview receives the first page from the Android bridge', async () => {
    const preview = await browser.newPage({ viewport: { width: 880, height: 610 }, hasTouch: true });
    try {
      await preview.route(MAP_URL, async route => {
        const response = await route.fetch();
        const html = (await response.text())
          .replace("location.protocol === 'file:' && location.pathname === ANDROID_ASSET", 'true')
          .replace('location.href = `mindnote:preview-pdf/${node.id}/${request}`;', 'window.pdfPreview = [node.id, request];');
        await route.fulfill({ response, body: html });
      });
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'PDF preview', nodes: [
          { id: 7582, titleHtml: 'Brief', rolledUp: false, bodyW: 310, bodyH: 230,
            attachment: { name: 'Brief.pdf', mimeType: 'application/pdf', content: btoa('%PDF-1.4\\n%%EOF') } }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
      });
      await preview.getByRole('button', { name: 'View PDF' }).tap();
      await preview.getByRole('button', { name: 'Preview first page' }).tap();
      await preview.waitForFunction(() => window.pdfPreview);
      await preview.evaluate(() => {
        const [node, request] = window.pdfPreview;
        if (MindMap.prepareNativeAttachment(node).mimeType !== 'application/pdf') throw Error('Preview requires original PDF bytes');
        const thumbnail = document.createElement('canvas').toDataURL('image/jpeg').split(',')[1];
        MindMap.finishPdfPreview(request, thumbnail);
      });
      await preview.getByRole('img', { name: 'Brief.pdf, first page' }).waitFor();
    } finally {
      await preview.close();
    }
  });

  test('edge labels, markers and manual routes survive touch editing, reflow and JMM reopen', async () => {
    const preview = await browser.newPage({ viewport: { width: 950, height: 650 }, isMobile: true, hasTouch: true });
    const errors = [];
    preview.on('pageerror', error => errors.push(error.message));
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Styled edges', nodes: [
          { id: 7550, titleHtml: 'Source', x: 300, y: 390 },
          { id: 7551, titleHtml: 'Destination', parentId: 7550, x: 640, y: 552, side: 'right' },
          { id: 7552, titleHtml: 'Routing obstacle', x: 510, y: 462 }
        ] });
        restoreJmmViewport({zoom: 1, originX: 0, originY: 0, centerX: 520, centerY: 465});
      });
      const edge = preview.locator('[data-edge-key="tree-7550-7551"]');
      const hit = edge.locator('.edge-hit');
      const pointAt = fraction => hit.evaluate((path, portion) => {
        const local = path.getPointAtLength(path.getTotalLength() * portion);
        const point = new DOMPoint(local.x, local.y).matrixTransform(path.getScreenCTM());
        return { x: point.x, y: point.y };
      }, fraction);
      const startRoute = await hit.getAttribute('d');
      assert.ok(startRoute.includes('L'), startRoute);
      const tap = await hit.evaluate(path => {
        const length = path.getTotalLength();
        for (const fraction of [.5, .4, .6, .3, .7]) {
          const local = path.getPointAtLength(length * fraction);
          const point = new DOMPoint(local.x, local.y).matrixTransform(path.getScreenCTM());
          if (document.elementFromPoint(point.x, point.y) === path) return { x: point.x, y: point.y };
        }
        return null;
      });
      assert.ok(tap, 'The routed edge has an unobstructed touch target');
      await preview.touchscreen.tap(tap.x, tap.y);
      await preview.locator('#edgeMenu').getByRole('button', { name: 'Label and style' }).tap();
      const style = preview.getByRole('dialog', { name: 'Edge label and style' });
      await style.getByLabel('Label', { exact: true }).fill('depends on');
      await style.getByLabel('Line width').fill('6');
      await style.getByRole('button', { name: 'Line color' }).tap();
      const colors = preview.locator('#colorPickerMenu');
      assert.equal(await colors.locator('[aria-pressed="true"]').count(), 1);
      await colors.locator('[data-color="#8e24aa"]').tap();
      await style.getByLabel('Stroke pattern').selectOption('dash-dot');
      await style.getByLabel('Taper').selectOption('to-end');
      await style.getByLabel('Routing').selectOption('spline');
      await style.getByLabel('Start marker', { exact: true }).selectOption('open-circle');
      await style.getByLabel('Start marker size').fill('16');
      await style.getByLabel('End marker', { exact: true }).selectOption('open-triangle');
      await style.getByLabel('End marker size').fill('19');
      await style.getByRole('button', { name: 'Apply' }).tap();
      assert.equal(await edge.locator('.edge-label').textContent(), 'depends on');
      const originalPoint = await edge.locator('.edge-route-point').boundingBox();
      await preview.mouse.move(originalPoint.x + originalPoint.width / 2, originalPoint.y + originalPoint.height / 2);
      await preview.mouse.down();
      await preview.mouse.move(originalPoint.x + originalPoint.width / 2 + 15, originalPoint.y - 57, { steps: 7 });
      await preview.mouse.up();
      const curved = await hit.getAttribute('d');
      assert.notEqual(curved, startRoute);
      const newPoint = await pointAt(.23);
      await preview.mouse.click(newPoint.x, newPoint.y, { button: 'right' });
      await preview.getByRole('button', { name: 'Add route point' }).click();
      assert.equal(await edge.locator('.edge-route-point').count(), 2);
      const handle = await edge.locator('.edge-route-point').first().boundingBox();
      const touch = await preview.context().newCDPSession(preview);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{x: handle.x + handle.width / 2, y: handle.y + handle.height / 2}] });
      await preview.getByRole('button', { name: 'Remove route point' }).waitFor({ timeout: 2500 });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await preview.getByRole('button', { name: 'Remove route point' }).tap();
      assert.equal(await edge.locator('.edge-route-point').count(), 1);
      const saved = await preview.evaluate(() => {
        const before = nodes[1].parentEdge;
        nodes[1].x += 70;
        setNodePos(nodes[1]);
        drawEdges();
        const map = JSON.parse(MindMap.prepareJmmSave().content);
        loadJsonData(map);
        return { before, reopened: nodes[1].parentEdge };
      });
      assert.notEqual(await hit.getAttribute('d'), curved);
      assert.equal(saved.reopened.label, saved.before.label);
      assert.equal(saved.reopened.endMarkerSize, 19);
      assert.equal(saved.reopened.startMarker, 'open-circle');
      assert.equal(saved.reopened.color, '#8e24aa');
      assert.equal(saved.reopened.pattern, 'dash-dot');
      assert.deepEqual(saved.reopened.points, saved.before.points);
      assert.deepEqual(errors, []);
    } finally {
      await preview.close();
    }
  });

  test('links between Canvas nodes stay visible over the background after reopening', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 620 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(7000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Canvas links', nodes: [
          { id: 7250, titleHtml: 'Canvas links', bodyType: 'canvas', rolledUp: false, bodyW: 480, bodyH: 240,
            background: { type: 'color', color: '#e3f2fd' } },
          { id: 7251, titleHtml: 'Source', parentId: 7250, inBody: true, isNestedMapRoot: true, x: 30, y: 70 },
          { id: 7252, titleHtml: 'Destination', parentId: 7250, inBody: true, isNestedMapRoot: true, x: 290, y: 70 }
        ] });
        panToNodeInstant(nodes[0]);
      });
      await preview.getByText('Source', { exact: true }).tap();
      await preview.waitForFunction(() => selected?.id === 7251 && !selected._justSelected);
      await preview.locator('.body-canvas > .node.selected > .titlebar > .dots').tap();
      await preview.getByRole('button', { name: 'Link to another node' }).tap();
      await preview.getByText('Destination', { exact: true }).tap();
      assert.equal(await preview.locator('#crossEdgeToast').textContent(), 'Linked!');

      const edgeSelector = '.canvas-viewport > .body-canvas > .body-edges [data-edge-key="cross-7251-7252"]';
      const edge = preview.locator(edgeSelector);
      const visibleEdgePoint = async () => {
        assert.equal(await preview.locator('.canvas-viewport').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(227, 242, 253)');
        assert.equal(await edge.count(), 1, 'The link is drawn in its own Canvas');
        assert.equal(await edge.locator('path[data-cross-from]').getAttribute('stroke'), '#9C27B0');
        const point = await preview.waitForFunction(selector => {
          const path = document.querySelector(`${selector} .edge-hit`);
          if (!path?.getScreenCTM()) return null;
          const middle = path.getPointAtLength(path.getTotalLength() / 2);
          const { x, y } = new DOMPoint(middle.x, middle.y).matrixTransform(path.getScreenCTM());
          return document.elementFromPoint(x, y) === path ? { x, y } : null;
        }, edgeSelector);
        return point.jsonValue();
      };
      const point = await visibleEdgePoint();
      await preview.touchscreen.tap(point.x, point.y);
      await preview.locator('#edgeMenu').getByRole('button', { name: 'Label and style' }).waitFor();
      await preview.evaluate(() => select(nodes[0]));
      await preview.locator('#tbMax').tap();
      await visibleEdgePoint();
      await preview.locator('#tbBack').tap();
      await preview.locator('#maxOverlay').waitFor({ state: 'hidden' });

      const download = await downloadMapArchive(preview);
      const bytes = await readFile(await download.path());
      await preview.reload();
      const picker = preview.waitForEvent('filechooser');
      await preview.locator('#tbBack').tap();
      await preview.getByRole('button', { name: 'Import JMM' }).tap();
      await (await picker).setFiles({ name: 'Canvas links.jmm', mimeType: 'application/zip', buffer: bytes });
      await preview.getByText('Destination', { exact: true }).waitFor();
      await visibleEdgePoint();
    } finally {
      await preview.close();
    }
  });

  test('Maximize opens nested nodes and Back and Escape return one view at a time', async () => {
    const preview = await browser.newPage({ viewport: { width: 540, height: 800 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(6500);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        window.viewAnimations = [];
        const animate = Element.prototype.animate;
        Element.prototype.animate = function(keyframes, options) {
          const animation = animate.call(this, keyframes, options);
          if (this.classList.contains('full-screen-motion-frame')) {
            window.viewAnimations.push(animation);
            if (window.viewAnimations.length === 1) animation.pause();
          }
          return animation;
        };
        loadJsonData({ schemaVersion: 2, name: 'Nested views', nodes: [
          { id: 7290, titleHtml: 'Outer Canvas', bodyType: 'canvas', rolledUp: false, bodyW: 415, bodyH: 320 },
          { id: 7291, titleHtml: 'Inner Canvas', parentId: 7290, inBody: true, isNestedMapRoot: true,
            bodyType: 'canvas', rolledUp: false, bodyW: 260, bodyH: 190, x: 40, y: 45 },
          { id: 7292, titleHtml: 'Nested note', parentId: 7291, inBody: true, isNestedMapRoot: true,
            bodyHtml: '<p>Note body</p>', rolledUp: false, bodyW: 170, bodyH: 85, x: 30, y: 35 }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
      });
      const button = preview.locator('#tbMax');
      const back = preview.locator('#tbBack');
      const overlay = preview.locator('#maxOverlay');
      const active = () => preview.evaluate(() => editorSaved?.node.id);
      const labels = () => preview.locator('#breadcrumbBar button').allTextContents();
      const geometry = () => preview.evaluate(() => nodes.slice(1).map(node => [node.x, node.y, node.bodyW, node.bodyH]));
      const initialGeometry = await geometry();

      await button.tap();
      assert.equal(await active(), 7290);
      assert.equal(await button.isVisible(), false);
      const opening = await preview.evaluate(() => {
        const animation = window.viewAnimations[0];
        const frame = animation.effect.target;
        const measure = time => {
          animation.currentTime = time;
          return frame.getBoundingClientRect().width;
        };
        const start = measure(0);
        const middle = measure(150);
        const end = measure(300);
        const title = nodes[1].el.querySelector('.title');
        const rect = title.getBoundingClientRect();
        const keepsHitTarget = title.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        animation.finish();
        return { start, middle, end, keepsHitTarget };
      });
      assert.ok(opening.start < opening.middle && opening.middle < opening.end);
      assert.equal(opening.keepsHitTarget, true);
      await overlay.getByText('Inner Canvas', { exact: true }).tap();
      assert.equal(await button.getAttribute('title'), 'Maximize');
      await button.tap();
      assert.equal(await active(), 7291);
      assert.deepEqual(await labels(), ['Outer Canvas', 'Inner Canvas']);
      await overlay.getByText('Nested note', { exact: true }).tap();
      await button.tap();
      assert.equal(await active(), 7292);
      assert.deepEqual(await labels(), ['Outer Canvas', 'Inner Canvas', 'Nested note']);

      await overlay.getByText('Note body', { exact: true }).dblclick();
      await overlay.locator('.ProseMirror[contenteditable="true"]').waitFor();
      await preview.keyboard.press('Escape');
      assert.equal(await active(), 7291);
      assert.deepEqual(await labels(), ['Outer Canvas', 'Inner Canvas']);
      await back.tap();
      assert.equal(await active(), 7290);
      await overlay.getByText('Inner Canvas', { exact: true }).waitFor();
      // Android system Back invokes the toolbar's click handler directly.
      await back.evaluate(button => button.click());
      await overlay.waitFor({ state: 'hidden' });
      assert.equal(await active(), undefined);
      assert.deepEqual(await geometry(), initialGeometry);
      assert.deepEqual(await preview.evaluate(() => nodes.slice(1).map(node => node.el.closest('.body-canvas').parentElement.parentElement === node.parent.el)), [true, true]);
      const transitions = () => preview.evaluate(() => window.viewAnimations.map(animation => {
        const [start, end] = animation.effect.getKeyframes();
        return parseFloat(end.width) - parseFloat(start.width);
      }));
      assert.deepEqual((await transitions()).map(Math.sign), [1, 1, 1, -1, -1, -1]);
      await preview.emulateMedia({ reducedMotion: 'reduce' });
      await preview.evaluate(() => select(nodes[0]));
      await button.tap();
      assert.equal(await active(), 7290);
      await back.tap();
      assert.equal((await transitions()).length, 6);
    } finally {
      await preview.close();
    }
  });

  test('returning from a newly unrolled nested note preserves the main map layout', async () => {
    const preview = await browser.newPage({ viewport: { width: 520, height: 820 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(6500);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Map layout', nodes: [
          { id: 7280, titleHtml: 'Map root', x: 280, y: 375 },
          { id: 7281, titleHtml: 'Left board', parentId: 7280, type: 'board', x: 60, y: 295, side: 'left',
            boardW: 200, boardH: 145, cloud: { board: true, fill: '#e3f2fd' } },
          { id: 7282, titleHtml: 'Right note', parentId: 7280, x: 460, y: 340, side: 'right',
            cloud: { shape: 'rect', fill: '#e8f5e9' } }
        ] });
        panToNodeInstant(nodes[0]);
      });
      const touch = await preview.context().newCDPSession(preview);
      const create = async (spot, label) => {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [spot] });
        const option = preview.locator('.type-menu').getByRole('button', { name: label, exact: true });
        await option.waitFor();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await option.tap();
      };
      const unroll = async () => {
        await preview.waitForFunction(() => selected && !selected._justSelected);
        await preview.locator('.node.selected > .titlebar > .rollup').tap();
        await preview.evaluate(() => Promise.allSettled(selected.el.getAnimations({ subtree: true }).map(animation => animation.finished)));
        await preview.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      };
      const state = () => preview.evaluate(() => ({
        nodes: nodes.filter(node => !node._inBody).map(node => [node.id, node.x, node.y, node.bodyW, node.bodyH,
          node.el.offsetWidth, node.el.offsetHeight, node.boardW, node.boardH, node._frameX]),
        edges: [...document.querySelectorAll('#edges .edge-hit')].map(path => path.getAttribute('d')),
        clouds: [...document.querySelectorAll('#clouds > path')].map(path => path.getAttribute('d')),
        viewport: readJmmViewport()
      }));

      await create({ x: 120, y: 160 }, 'Canvas');
      await unroll();
      const before = await state();
      assert.equal(before.edges.length, 2);
      assert.equal(before.clouds.length, 2);
      await preview.locator('#tbMax').tap();
      const bounds = await preview.locator('#maxOverlay.open .canvas-viewport').boundingBox();
      await create({ x: bounds.x + 120, y: bounds.y + 125 }, 'Node');
      await unroll();
      await preview.locator('#tbMax').tap();
      await preview.waitForFunction(() => editorSaved?.previous);
      await preview.locator('#tbBack').tap();
      await preview.waitForFunction(() => editorSaved && !editorSaved.previous);
      await preview.locator('#tbBack').tap();
      await preview.locator('#maxOverlay').waitFor({ state: 'hidden' });
      assert.deepEqual(await state(), before);
      assert.equal(await preview.evaluate(() => selected.el.closest('.body-canvas').parentElement.parentElement === selected.parent.el), true);
    } finally {
      await preview.close();
    }
  });

  test('a body tap focuses the body without typing into its title', async () => {
    const preview = await browser.newPage({ viewport: { width: 960, height: 768 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => loadJsonData({ schemaVersion: 2, nodes: [{
        id: 7305, titleHtml: 'Title stays put', bodyHtml: '<p>Some text</p>', bodyW: 380, bodyH: 210, rolledUp: false
      }] }));
      const node = preview.locator('.node').filter({ hasText: 'Title stays put' });
      await node.locator('.body-content').click();
      assert.equal(await node.getAttribute('data-focus-part'), 'body');
      await preview.locator('#tbBodyEdit').waitFor();
      assert.equal(await preview.locator('#editBar').isVisible(), false);
      await preview.keyboard.press('x');
      assert.equal(await preview.evaluate(() => !!tiptapEditor), false);
      await node.locator('.title').click();
      assert.equal(await node.getAttribute('data-focus-part'), 'title');
      await preview.keyboard.press('x');
      await node.locator('.title .ProseMirror[contenteditable="true"]').waitFor();
    } finally {
      await preview.close();
    }
  });

  test('direct double-taps edit canvas and PDF bodies without leaving full-screen', async () => {
    const preview = await browser.newPage({ viewport: { width: 420, height: 860 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const content = pdfFixture([[612, 792]]).toString('base64');
      for (const bodyType of ['canvas', 'attachment']) {
        await preview.evaluate(({ bodyType, content }) => {
          loadJsonData({ schemaVersion: 2, nodes: [{
            id: 7306, titleHtml: 'Current body', bodyType, bodyW: 340, bodyH: 300, rolledUp: false,
            ...(bodyType === 'attachment' ? { attachment: { name: 'Reference.pdf', mimeType: 'application/pdf', content },
              pdfPreview: { open: true, page: 1, offset: 0 } } : {})
          }] });
          setMaximized(true, nodes[0]);
          select(null);
        }, { bodyType, content });
        const overlay = preview.locator('#maxOverlay.open');
        await preview.locator('.full-screen-motion').waitFor({ state: 'detached' });
        if (bodyType === 'attachment') await overlay.locator('.pdf-page-image').first().waitFor();
        const area = await overlay.locator('.maximized > .body > .body-content').boundingBox();
        const x = area.x + 70, y = area.y + 140;
        await preview.touchscreen.tap(x, y);
        assert.equal(await preview.evaluate(() => pointerAnnotation), null);
        await preview.touchscreen.tap(x, y);
        await preview.waitForFunction(() => pointerAnnotation?.owner?.id === 7306);
        assert.equal(await preview.evaluate(() => editorSaved?.node.id), 7306);
        await preview.locator('#tbPen').tap();
        await preview.locator('#inkOverlay').waitFor();
        assert.equal(await preview.evaluate(() => editorSaved?.node.id), 7306);
      }
    } finally {
      await preview.close();
    }
  });

  test('a shadow keeps its own read-only view and scroll after reopening', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 760 }, acceptDownloads: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        const text = Array.from({ length: 50 }, (_, index) => '<p>Line ' + index + '</p>').join('');
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7308, titleHtml: 'Source note', bodyHtml: text, bodyW: 320, bodyH: 160, rolledUp: false },
          { id: 7309, parentId: 7308, titleHtml: 'Shadow note', bodyHtml: text, shadowSourceId: 7308,
            bodyW: 320, bodyH: 160, rolledUp: false }
        ] });
        selectAndPan(nodes[1]);
      });
      const body = preview.locator('.node.selected > .body > .body-content');
      await body.click({ position: { x: 40, y: 70 } });
      const view = preview.getByRole('button', { name: 'Read-only view' });
      await view.click();
      assert.equal(await view.getAttribute('aria-pressed'), 'true');
      assert.equal(await preview.locator('#tbBodyEdit').isVisible(), false);
      await body.dblclick({ position: { x: 40, y: 70 } });
      assert.equal(await preview.evaluate(() => !!tiptapEditor), false);
      await body.locator('.live-preview').evaluate(element => { element.scrollTop = 340; });
      await preview.waitForFunction(() => selected.noteScroll?.[1] === 340);
      const saved = await preview.evaluate(() => MindMap.prepareJmmSave().content);
      await preview.reload();
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(saved => {
        loadJsonData(JSON.parse(saved));
        select(nodes.find(node => node.id === 7309), { part: 'body' });
      }, saved);
      await preview.waitForFunction(() => selected.el.querySelector('.live-preview')?.scrollTop === 340);
      assert.equal(await view.getAttribute('aria-pressed'), 'true');
      await preview.evaluate(() => selectAndPan(nodes.find(node => node.id === 7308)));
      await body.dblclick({ position: { x: 40, y: 70 } });
      await body.locator('.ProseMirror[contenteditable="true"]').waitFor();
    } finally {
      await preview.close();
    }
  });

  test('node menus create typed notes and paste a shadow into the body explicitly', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 760 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7310, titleHtml: 'Paste destination', bodyHtml: '<p>Reference material</p>', bodyW: 380, bodyH: 220, rolledUp: false },
          { id: 7311, parentId: 7310, titleHtml: 'Original reference', bodyHtml: '<p>The source content</p>' }
        ] });
        selectAndPan(nodes[1]);
      });
      const nodeMenu = preview.locator('#menu');
      const dots = preview.locator('.node.selected > .titlebar > .dots');
      await dots.click();
      await nodeMenu.getByRole('button', { name: 'Copy reference' }).click();
      await preview.getByRole('button', { name: 'Copy shadow reference' }).click();
      await preview.locator('.node .title').getByText('Paste destination', { exact: true }).click();
      assert.equal(await preview.evaluate(() => nodes.length), 2);
      const body = preview.locator('.node.selected > .body > .body-content');
      await body.click({ position: { x: 45, y: 105 } });
      await preview.getByRole('button', { name: 'Body actions' }).click();
      await preview.getByRole('button', { name: 'Paste shadow' }).click();
      assert.deepEqual(await preview.evaluate(() => [selected._source?.id, selected.parent?.id, selected._inBody]),
        [7311, 7310, true]);
      await preview.evaluate(() => selectAndPan(nodes[0]));
      await dots.click();
      await nodeMenu.getByRole('button', { name: 'Create', exact: true }).click();
      await preview.getByRole('button', { name: 'Create child' }).click();
      await preview.locator('.type-menu').getByRole('button', { name: 'Document', exact: true }).click();
      assert.equal(await preview.evaluate(() => selected.bodyType), 'document');
      const sourceMap = await preview.evaluate(() => {
        selectAndPan(nodes.find(node => node.id === 7311));
        return activeJmmId;
      });
      await dots.click();
      await nodeMenu.getByRole('button', { name: 'Copy reference' }).click();
      await preview.getByRole('button', { name: 'Copy node link' }).click();
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [{ id: 7315, titleHtml: 'Other map' }] });
        selectAndPan(nodes[0]);
      });
      await dots.click();
      await nodeMenu.getByRole('button', { name: 'Paste node link' }).click();
      assert.deepEqual(await preview.evaluate(() => [selected.externalReferences[0].documentId, selected.externalReferences[0].targetId]),
        [sourceMap, 7311]);
    } finally {
      await preview.close();
    }
  });

  test('a PDF shadow can publish its local ink layer to the source document', async () => {
    const preview = await browser.newPage({ viewport: { width: 1150, height: 810 }, acceptDownloads: true });
    preview.setDefaultTimeout(10000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const content = pdfFixture([[612, 792]]).toString('base64');
      await preview.evaluate(async content => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7312, titleHtml: 'Reading list' },
          { id: 7313, titleHtml: 'PDF source', parentId: 7312, bodyW: 320, bodyH: 300, rolledUp: false,
            attachment: { name: 'Layer sample.pdf', mimeType: 'application/pdf', content } },
          { id: 7314, titleHtml: 'PDF shadow', parentId: 7312, shadowSourceId: 7313, bodyW: 320, bodyH: 300, rolledUp: false }
        ] });
        await MindMap.openPdfViewer(nodes[1]);
        await MindMap.openPdfViewer(nodes[2]);
        setMaximized(true, nodes[2]);
      }, content);
      const layers = preview.getByRole('dialog', { name: 'Layers', exact: true });
      const openLayers = () => preview.locator('#maxOverlay').getByRole('button', { name: 'PDF annotation layers' }).click();
      const visibleInk = () => preview.evaluate(() => nodes.slice(1).map(node =>
        node.el.querySelectorAll('.pdf-page > svg.body-ink > polyline').length));
      await openLayers();
      await layers.getByRole('textbox', { name: 'Layer name' }).fill('Review marks');
      await layers.getByRole('button', { name: 'Add layer' }).click();
      const active = layers.getByRole('button', { name: 'Activate Review marks, This shadow' });
      assert.equal(await active.getAttribute('aria-pressed'), 'true');
      await layers.getByRole('button', { name: 'Done' }).click();
      await preview.locator('#tbPen').click();
      const ink = preview.locator('#inkOverlay');
      await ink.waitFor();
      const area = await ink.boundingBox();
      await preview.mouse.move(area.x + 35, area.y + 45);
      await preview.mouse.down();
      await preview.mouse.move(area.x + 165, area.y + 65, { steps: 7 });
      await preview.mouse.up();
      await preview.locator('#tbPointer').click();
      assert.deepEqual(await visibleInk(), [0, 1]);
      await preview.locator('#maxOverlay .pdf-view-tools').getByRole('button', { name: 'Attachment actions' }).click();
      const [exported] = await Promise.all([preview.waitForEvent('download'),
        preview.getByRole('button', { name: 'Save attachment with annotations' }).click()]);
      assert.ok((await readFile(await exported.path())).length > Buffer.from(content, 'base64').length);
      const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      assert.ok(saved.nodes.find(node => node.id === 7314).pdfInkLayers[0].pages[1].includes('polyline'));
      await openLayers();
      await active.locator('.annotation-layer-thumb svg').waitFor();
      await layers.getByRole('button', { name: 'Hide Review marks' }).click();
      assert.deepEqual(await visibleInk(), [0, 0]);
      await layers.getByRole('button', { name: 'Show Review marks' }).click();
      assert.deepEqual(await visibleInk(), [0, 1]);
      await layers.getByRole('combobox', { name: 'Merge into' }).selectOption('document');
      preview.once('dialog', dialog => dialog.accept());
      await layers.getByRole('button', { name: 'Merge', exact: true }).click();
      assert.deepEqual(await visibleInk(), [1, 1]);
      const stored = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      assert.ok(stored.nodes.find(node => node.id === 7313).pdfInk[1].includes('polyline'));
      assert.equal(stored.nodes.find(node => node.id === 7314).pdfInkLayers, undefined);
    } finally {
      await preview.close();
    }
  });

  test('the same layer panel manages canvas, note body, and image ink', async () => {
    for (const bodyType of ['canvas', 'richtext', 'attachment']) {
      const preview = await browser.newPage({ viewport: { width: 1050, height: 840 } });
      preview.setDefaultTimeout(8500);
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => initComplete);
        await preview.evaluate(async bodyType => {
          const canvas = document.createElement('canvas');
          Object.assign(canvas, { width: 420, height: 500 });
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          const bodyHtml = bodyType === 'richtext' ? '<p>Source text remains editable.</p>' : '';
          loadJsonData({ schemaVersion: 2, nodes: [
            { id: 7323, titleHtml: 'Layer types' },
            { id: 7324, parentId: 7323, titleHtml: 'Original', bodyType, bodyHtml, bodyW: 360, bodyH: 300, rolledUp: false,
              ...(bodyType === 'attachment' ? { attachment: { name: 'Canvas.png',
                mimeType: 'image/png', content: canvas.toDataURL().split(',')[1] } } : {}) },
            { id: 7325, parentId: 7323, titleHtml: 'Shadow', shadowSourceId: 7324, bodyType, bodyHtml,
              bodyW: 360, bodyH: 300, rolledUp: false }
          ] });
          setMaximized(true, nodes[2]);
          if (bodyType === 'attachment') await MindMap.prepareImagePreview(nodes[2]);
        }, bodyType);
        const layerButton = preview.locator('#tbLayers');
        const layers = preview.getByRole('dialog', { name: 'Layers', exact: true });
        const strokeCount = () => preview.evaluate(() => nodes.slice(1).map(node =>
          node.el.querySelectorAll('svg.body-ink > polyline').length));
        const addLayer = async name => {
          await layers.getByRole('textbox', { name: 'Layer name' }).fill(name);
          await layers.getByRole('button', { name: 'Add layer' }).click();
        };
        await layerButton.click();
        await addLayer('Local ink');
        await addLayer('Another layer');
        await layers.getByRole('button', { name: 'Move down', exact: true }).click();
        assert.deepEqual(await layers.locator('.annotation-layer-row button:first-child').evaluateAll(buttons =>
          buttons.map(button => button.getAttribute('aria-label'))),
          ['Activate Local ink, This shadow', 'Activate Another layer, This shadow', 'Activate Document ink, Document']);
        await layers.getByRole('button', { name: 'Activate Local ink, This shadow' }).click();
        await layers.getByRole('button', { name: 'Done' }).click();
        await preview.locator('#tbPen').click();
        const overlay = preview.locator('#inkOverlay');
        await overlay.waitFor();
        const box = await overlay.boundingBox();
        await preview.mouse.move(box.x + 45, box.y + 60);
        await preview.mouse.down();
        await preview.mouse.move(box.x + 160, box.y + 85, { steps: 6 });
        await preview.mouse.up();
        await preview.locator('#tbPointer').click();
        assert.deepEqual(await strokeCount(), [0, 1]);
        const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
        assert.match(saved.nodes.find(node => node.id === 7325).bodyInkLayers.find(layer => layer.name === 'Local ink').pages[0],
          /polyline/);
        await preview.evaluate(map => {
          loadJsonData(map);
          setMaximized(true, nodes[2]);
        }, saved);
        if (bodyType === 'attachment') await preview.waitForFunction(() => nodes.slice(1).every(MindMap.imageAnnotationSurface));
        assert.deepEqual(await strokeCount(), [0, 1]);
        await layerButton.click();
        const local = layers.getByRole('button', { name: 'Activate Local ink, This shadow' });
        assert.equal(await local.getAttribute('aria-pressed'), 'true');
        await local.locator('.annotation-layer-thumb svg').waitFor();
        await layers.getByRole('button', { name: 'Hide Local ink' }).click();
        assert.deepEqual(await strokeCount(), [0, 0]);
        await layers.getByRole('button', { name: 'Show Local ink' }).click();
        await layers.getByRole('combobox', { name: 'Merge into' }).selectOption('document');
        preview.once('dialog', dialog => dialog.accept());
        await layers.getByRole('button', { name: 'Merge', exact: true }).click();
        assert.deepEqual(await strokeCount(), [1, 1]);
        await layers.getByRole('button', { name: 'Activate Another layer, This shadow' }).click();
        preview.once('dialog', dialog => dialog.accept());
        await layers.getByRole('button', { name: 'Delete layer' }).click();
        assert.equal(await layers.getByRole('button', { name: 'Activate Another layer, This shadow' }).count(), 0);
        if (bodyType === 'richtext') {
          await layers.getByRole('button', { name: 'Done' }).click();
          await preview.locator('#imageInkDone').click();
          await preview.getByRole('button', { name: 'Edit body' }).click();
          await preview.locator('#maxOverlay .ProseMirror[contenteditable=true]').fill('Updated source text.');
          await preview.locator('#tbDone').click();
          assert.deepEqual(await strokeCount(), [1, 1]);
          assert.match(await preview.evaluate(() => nodes[1].bodyHtml), /Updated source text/);
        }
      } finally {
        await preview.close();
      }
    }
  });

  test('an embedded note can be hidden with its layer and published from a shadow', async () => {
    const preview = await browser.newPage({ viewport: { width: 1050, height: 840 } });
    preview.setDefaultTimeout(8500);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7326, titleHtml: 'Layered bodies' },
          { id: 7327, parentId: 7326, titleHtml: 'Shared canvas', bodyType: 'canvas', rolledUp: false },
          { id: 7328, parentId: 7326, titleHtml: 'Canvas shadow', shadowSourceId: 7327, bodyType: 'canvas', rolledUp: false }
        ] });
        setMaximized(true, nodes[2]);
      });
      const layers = preview.getByRole('dialog', { name: 'Layers', exact: true });
      const openLayers = () => preview.locator('#tbLayers').click();
      const children = () => preview.evaluate(() => [7327, 7328].map(id => nodes.find(node => node.id === id).children.map(child => ({
        id: (child._source || child).id, hidden: child.el.hasAttribute('data-hidden-layer')
      }))));
      await openLayers();
      await layers.getByRole('textbox', { name: 'Layer name' }).fill('Draft objects');
      await layers.getByRole('button', { name: 'Add layer' }).click();
      await layers.getByRole('button', { name: 'Done' }).click();
      await preview.locator('#imageInkDone').click();
      await preview.getByRole('button', { name: 'Body actions' }).click();
      await preview.locator('.type-menu').getByRole('button', { name: 'Node', exact: true }).click();
      const id = await preview.evaluate(() => selected.id);
      assert.deepEqual(await children(), [[], [{ id, hidden: false }]]);
      await preview.locator('#maxOverlay > .node.maximized > .body').click({ position: { x: 28, y: 40 } });
      await openLayers();
      await layers.getByRole('button', { name: 'Activate Draft objects, This shadow' }).locator('.layer-object-preview').waitFor();
      await layers.getByRole('button', { name: 'Hide Draft objects' }).click();
      assert.deepEqual(await children(), [[], [{ id, hidden: true }]]);
      await layers.getByRole('button', { name: 'Show Draft objects' }).click();
      await layers.getByRole('combobox', { name: 'Merge into' }).selectOption('document');
      preview.once('dialog', dialog => dialog.accept());
      await layers.getByRole('button', { name: 'Merge', exact: true }).click();
      assert.deepEqual(await children(), [[{ id, hidden: false }], [{ id, hidden: false }]]);
      await layers.getByRole('button', { name: 'Done' }).click();
      await preview.locator('#tbUndo').click();
      assert.deepEqual(await children(), [[], [{ id, hidden: false }]]);
      await preview.locator('#tbRedo').click();
      assert.deepEqual(await children(), [[{ id, hidden: false }], [{ id, hidden: false }]]);
      await openLayers();
      await layers.getByRole('textbox', { name: 'Layer name' }).fill('Published objects');
      await layers.getByRole('combobox', { name: 'Layer scope' }).selectOption('document');
      await layers.getByRole('button', { name: 'Add layer' }).click();
      await layers.getByRole('button', { name: 'Done' }).click();
      await preview.locator('#imageInkDone').click();
      await preview.locator('#maxOverlay .body-canvas .node > .titlebar .title').click();
      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Move to layer' }).click();
      await preview.getByRole('button', { name: 'Published objects (Document)', exact: true }).click();
      const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      assert.equal(saved.nodes.find(node => node.id === id).bodyObjectLayer,
        saved.nodes.find(node => node.id === 7327).bodyInkLayers.find(layer => layer.name === 'Published objects').id);
      await preview.evaluate(map => {
        loadJsonData(map);
        setMaximized(true, nodes.find(node => node.id === 7328));
      }, saved);
      await openLayers();
      await layers.getByRole('button', { name: 'Activate Published objects, Document' }).click();
      preview.once('dialog', dialog => dialog.accept());
      await layers.getByRole('button', { name: 'Delete layer' }).click();
      assert.deepEqual(await children(), [[], []]);
      await layers.getByRole('button', { name: 'Done' }).click();
      await preview.locator('#tbUndo').click();
      assert.deepEqual(await children(), [[{ id, hidden: false }], [{ id, hidden: false }]]);
    } finally {
      await preview.close();
    }
  });

  test('system clipboard paste adds a PDF attachment to the destination note', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 760 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const content = pdfFixture([[612, 792]]).toString('base64');
      await preview.evaluate(content => {
        const bytes = Uint8Array.from(atob(content), char => char.charCodeAt(0));
        Object.defineProperty(navigator, 'clipboard', { value: {
          read: async () => [{ types: ['application/pdf'],
            getType: async () => new Blob([bytes], { type: 'application/pdf' }) }]
        } });
        loadJsonData({ schemaVersion: 2, nodes: [{ id: 7316, titleHtml: 'Clipboard target' }] });
        selectAndPan(nodes[0]);
      }, content);
      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Paste from clipboard' }).click();
      await preview.waitForFunction(() => selected?.attachment?.mimeType === 'application/pdf');
      assert.deepEqual(await preview.evaluate(() => [selected.parent.id, selected.attachment.content]), [7316, content]);
    } finally {
      await preview.close();
    }
  });

  test('switching from Pen to Pointer keeps a full-screen body open and saves the ink', async () => {
    const preview = await browser.newPage({ viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Full-screen note', nodes: [{
          id: 7320, titleHtml: 'Full-screen note', bodyHtml: '<p>Existing note text</p>',
          rolledUp: false, bodyW: 310, bodyH: 190
        }] });
        selectAndPan(nodes[0]);
      });
      await preview.locator('#tbMax').tap();
      const body = preview.locator('#maxOverlay.open > .node.maximized > .body > .body-content');
      await body.dblclick();
      await body.locator('.ProseMirror[contenteditable="true"]').waitFor();
      await preview.locator('#editAnnotate').tap();
      await preview.locator('#tbHighlighter').tap();
      await preview.locator('#tbPen').tap();
      const ink = preview.locator('#inkOverlay');
      await ink.waitFor();
      const area = await ink.boundingBox();
      await preview.mouse.move(area.x + 60, area.y + 110);
      await preview.mouse.down();
      await preview.mouse.move(area.x + 160, area.y + 135, { steps: 6 });
      await preview.mouse.up();
      assert.equal(await preview.evaluate(() => inkOverlay.strokes.length), 1);

      const pointer = preview.locator('#tbPointer');
      await pointer.tap();
      assert.deepEqual(await preview.evaluate(() => ({
        fullScreen: editorSaved?.node.id ?? null,
        pointerOwner: pointerAnnotation?.owner?.id,
        drawing: editorAnnotating
      })), { fullScreen: 7320, pointerOwner: 7320, drawing: false });
      assert.equal(await pointer.getAttribute('aria-pressed'), 'true');
      assert.equal(await ink.isVisible(), false);
      await body.getByText('Existing note text', { exact: true }).waitFor();
      await body.locator('svg.body-ink polyline').waitFor({ state: 'attached' });

      await preview.locator('#tbPen').tap();
      await ink.waitFor();
      assert.deepEqual(await preview.evaluate(() => [editorSaved?.node.id, inkOverlay.strokes.length]), [7320, 1]);
      await pointer.tap();
      await preview.locator('#imageInkDone').tap();
      assert.equal(await body.isVisible(), true);
      await preview.locator('#tbBack').tap();
      await preview.locator('#maxOverlay').waitFor({ state: 'hidden' });
      assert.equal(await preview.evaluate(() => nodes[0].el.querySelectorAll('svg.body-ink polyline').length), 1);
    } finally {
      await preview.close();
    }
  });

  test('long press and annotation belong to the nested full-screen node', async () => {
    const preview = await browser.newPage({ viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(6500);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const touch = await preview.context().newCDPSession(preview);
      const body = preview.locator('#maxOverlay > .node:not([hidden]) > .body');
      for (const bodyType of ['canvas', 'richtext']) {
        await preview.evaluate(type => {
          loadJsonData({ schemaVersion: 2, name: 'Nested gestures', nodes: [
            { id: 7300, titleHtml: 'Outer Canvas', bodyType: 'canvas', rolledUp: false, bodyW: 330, bodyH: 290 },
            { id: 7301, titleHtml: 'Inner node', parentId: 7300, inBody: true, isNestedMapRoot: true,
              bodyType: type, rolledUp: false, bodyW: 230, bodyH: 165, x: 35, y: 45,
              background: { type: 'color', color: '#e3f2fd' }, bodyHtml: type === 'richtext' ? '<p>Existing note text</p>' : '' }
          ] });
          select(nodes[0]);
          panToNodeInstant(nodes[0]);
        }, bodyType);
        await preview.locator('#tbMax').tap();
        await preview.locator('#maxOverlay').getByText('Inner node', { exact: true }).tap();
        await preview.locator('#tbMax').tap();
        await preview.waitForFunction(() => editorSaved?.node.id === 7301);

        const bounds = await body.boundingBox();
        const spot = { x: bounds.x + 180, y: bounds.y + 220 };
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [spot] });
        const create = preview.locator('.type-menu').getByRole('button', { name: 'Node', exact: true });
        await create.waitFor();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await create.tap();
        assert.equal(await preview.evaluate(() => selected.parent.id), 7301);

        await body.tap({ position: { x: 50, y: 75 } });
        assert.equal(await preview.evaluate(() => selected.id), 7301);
        await preview.locator('#tbBodyEdit').tap();
        await preview.locator(bodyType === 'canvas' ? '#tbPen' : '#editAnnotate').tap();
        const ink = preview.locator('#inkOverlay');
        await ink.waitFor();
        const surface = await ink.boundingBox();
        const start = { x: surface.x + 42, y: surface.y + 65 };
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
        for (const offset of [20, 40, 60]) {
          await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: start.x + offset, y: start.y + offset / 3 }] });
        }
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        assert.deepEqual(await preview.evaluate(() => [(bodyAnnotationNode || editingNode).id, inkOverlay.strokes.length]), [7301, 1]);

        await preview.locator('#tbPointer').tap();
        assert.equal(await preview.evaluate(() => editorSaved?.node.id), 7301);
        await body.locator('svg.body-ink polyline').waitFor();
        assert.deepEqual(await preview.evaluate(() => {
          const map = MindMap.prepareJmmSave().content;
          loadJsonData(JSON.parse(map));
          return nodes.slice(0, 2).map(node => [node.id, node.el.querySelector('svg.body-ink polyline')?.closest('.node') === node.el]);
        }), [[7300, false], [7301, true]]);
        if (bodyType === 'richtext') await preview.getByText('Existing note text', { exact: true }).waitFor();
      }
    } finally {
      await preview.close();
    }
  });

  test('Canvas body pans independently and restores its local viewport after reopening', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 620 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Canvas view', nodes: [
          { id: 7260, titleHtml: 'Sandbox', bodyType: 'canvas', rolledUp: false, bodyW: 420, bodyH: 270,
            background: { type: 'color', color: '#e3f2fd' } },
          { id: 7261, titleHtml: 'Island', parentId: 7260, inBody: true, isNestedMapRoot: true, x: 70, y: 60 }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
      });
      const body = preview.locator('.canvas-viewport');
      await preview.waitForFunction(() => nodes[0].el.querySelector('.body').getBoundingClientRect().height >= 270);
      const state = () => preview.evaluate(() => ({
        outer: [canvas.scrollLeft, canvas.scrollTop, pinchScale],
        inner: [nodes[0].innerPanX ?? 0, nodes[0].innerPanY ?? 0, nodes[0].innerZoom ?? 1],
        island: [nodes[1].x, nodes[1].y]
      }));
      const before = await state();
      const box = await body.boundingBox();
      await preview.mouse.move(box.x + 300, box.y + 143);
      await preview.mouse.down();
      await preview.mouse.move(box.x + 246, box.y + 190, { steps: 6 });
      await preview.mouse.up();
      const panned = await state();
      assert.deepEqual(panned.outer, before.outer);
      assert.deepEqual(panned.island, before.island);
      assert.ok(Math.abs(panned.inner[0] + 54) < 1 && Math.abs(panned.inner[1] - 47) < 1, JSON.stringify(panned));
      const island = preview.locator('.body-canvas .titlebar');
      const position = await island.boundingBox();
      await preview.mouse.move(position.x + 40, position.y + 14);
      await preview.mouse.down();
      await preview.mouse.move(position.x + 87, position.y + 45, { steps: 7 });
      await preview.mouse.up();
      const moved = await state();
      assert.deepEqual(moved.inner, panned.inner);
      assert.ok(moved.island[0] > panned.island[0] + 30, JSON.stringify(moved));

      const touch = await preview.context().newCDPSession(preview);
      const touchPan = async () => {
        const view = await body.boundingBox();
        const start = { x: view.x + 325, y: view.y + 150 };
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: start.x + 58, y: start.y + 30 }] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        return start;
      };
      await touchPan();
      const touchPanned = await state();
      assert.ok(touchPanned.inner[0] > moved.inner[0] + 45, JSON.stringify(touchPanned));
      assert.deepEqual(touchPanned.outer, moved.outer);
      assert.deepEqual(touchPanned.island, moved.island);

      await preview.evaluate(() => select(nodes[0]));
      await preview.locator('#tbMax').tap();
      await preview.locator('#maxOverlay.open').waitFor();
      const fullscreenBefore = await body.boundingBox();
      await touchPan();
      const fullscreen = await state();
      assert.ok(fullscreen.inner[0] > touchPanned.inner[0] + 45, JSON.stringify(fullscreen));
      assert.equal(await preview.locator('#editBar').isVisible(), true, 'Panning keeps the Canvas toolbar open');
      assert.equal((await body.boundingBox()).y, fullscreenBefore.y, 'Panning keeps the viewport in place');

      await preview.locator('#editAnnotate').tap();
      await preview.locator('#inkOverlay').waitFor();
      await preview.locator('#annText').tap();
      const origin = await touchPan();
      const afterInk = await state();
      assert.ok(afterInk.inner[0] > fullscreen.inner[0] + 45, JSON.stringify(afterInk));
      assert.equal(await preview.locator('#editBar').isVisible(), true);
      await preview.mouse.move(origin.x, origin.y);
      await preview.mouse.wheel(0, -120);
      await preview.waitForFunction(() => nodes[0].innerZoom > 1);
      await preview.locator('#tbBack').tap();
      await preview.locator('#maxOverlay').waitFor({ state: 'hidden' });
      const finalView = (await state()).inner;
      await preview.evaluate(() => {
        const map = JSON.parse(MindMap.prepareJmmSave().content);
        if ('innerPanX' in map.nodes[0] || 'innerZoom' in map.nodes[0]) throw new Error('Inner viewport exported');
        loadJsonData(map);
      });
      assert.deepEqual((await state()).inner, finalView);
      const reopened = await body.boundingBox();
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: reopened.x + 30, y: reopened.y + 35 }] });
      await preview.locator('.type-menu').getByRole('button', { name: 'Canvas', exact: true }).waitFor();
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      assert.deepEqual((await state()).inner, finalView);
    } finally {
      await preview.close();
    }
  });

  test('canvas ink stays on a styled body in both views and after saving', async () => {
    const preview = await browser.newPage({ viewport: { width: 520, height: 780 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Canvas ink', nodes: [{ id: 7265, titleHtml: 'Root' }] });
      });
      await preview.mouse.click(55, 176, { button: 'right' });
      await preview.locator('.type-menu').getByRole('button', { name: 'Canvas', exact: true }).click();
      const id = await preview.evaluate(() => {
        panToNodeInstant(selected);
        return selected.id;
      });
      await preview.locator('.node.selected > .titlebar > .rollup').tap();
      await preview.waitForFunction(() => selected.el.querySelector('.canvas-viewport.open') && !selected._justSelected);
      const dots = preview.locator('.node.selected > .titlebar > .dots');
      await dots.tap();
      await preview.locator('#menu').getByRole('button', { name: 'Node properties' }).tap();
      await preview.locator('#nodeSettings').getByRole('button', { name: 'Color', exact: true }).tap();
      await preview.locator('#colorPickerMenu [data-color="#e3f2fd"]').tap();
      await preview.locator('#nodeSettings').getByRole('button', { name: 'Apply', exact: true }).tap();
      await dots.tap();
      await preview.getByRole('button', { name: 'Annotate canvas' }).tap();

      const touch = await preview.context().newCDPSession(preview);
      const draw = async (x, y) => {
        const view = await preview.locator('#inkOverlay').boundingBox();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: view.x + x, y: view.y + y }] });
        for (const distance of [15, 30, 45, 60]) {
          await touch.send('Input.dispatchTouchEvent', {
            type: 'touchMove', touchPoints: [{ x: view.x + x + distance, y: view.y + y + distance / 5 }]
          });
        }
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };
      const state = () => preview.evaluate(() => {
        const bounds = inkOverlay.wrap.getBoundingClientRect();
        return {
          full: editorMaximized,
          strokes: inkOverlay.strokes.map(stroke => stroke.pts[0]),
          drawn: inkOverlay.penCtx.getImageData(0, 0, 95, 72).data.some((value, index) => index % 4 === 3 && value > 0),
          target: document.elementFromPoint(bounds.left + 25, bounds.top + 30)?.id
        };
      });
      await draw(24, 28);
      const inline = await state();
      assert.equal(inline.full, false);
      assert.equal(inline.target, 'inkOverlay');
      assert.equal(inline.drawn, true);
      assert.equal(inline.strokes.length, 1);
      await preview.locator('#tbUndo').tap();
      assert.equal((await state()).drawn, false);
      await preview.locator('#tbRedo').tap();
      assert.deepEqual((await state()).strokes, inline.strokes);

      const position = () => preview.evaluate(id => {
        const node = nodes.find(item => item.id === id);
        const body = node.el.querySelector(':scope > .body > .body-content').getBoundingClientRect();
        const overlay = inkOverlay.wrap.getBoundingClientRect();
        return { body: [body.x, body.y], overlay: [overlay.x, overlay.y] };
      }, id);
      const beforeDrag = await position();
      const title = await preview.locator('.node.selected > .titlebar > .title').boundingBox();
      const start = { x: title.x + title.width / 2, y: title.y + title.height / 2 };
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
      for (const offset of [18, 36, 54]) {
        await touch.send('Input.dispatchTouchEvent', {
          type: 'touchMove', touchPoints: [{ x: start.x + offset, y: start.y + offset / 2 }]
        });
      }
      await preview.waitForFunction(({ id, x }) => drag?.n.id === id && drag.n.el.getBoundingClientRect().left > x + 12, {
        id, x: beforeDrag.body[0]
      });
      const duringDrag = await position();
      assert.ok(duringDrag.body[0] > beforeDrag.body[0] + 12, JSON.stringify({ beforeDrag, duringDrag }));
      assert.deepEqual(duringDrag.overlay, duringDrag.body);
      assert.equal((await state()).drawn, true);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const afterDrag = await position();
      assert.deepEqual(afterDrag.overlay, afterDrag.body);

      await preview.locator('#tbMax').tap();
      await preview.waitForFunction(() => editorMaximized && inkOverlay.wrap.offsetHeight > 300);
      assert.deepEqual((await state()).strokes, inline.strokes);
      await draw(43, 50);
      await preview.locator('#tbBack').tap();
      await preview.locator('#maxOverlay').waitFor({ state: 'hidden' });
      const restored = await state();
      assert.equal(restored.full, false);
      assert.equal(restored.target, 'inkOverlay');
      assert.equal(restored.drawn, true);
      assert.equal(restored.strokes.length, 2);
      assert.deepEqual(restored.strokes[0], inline.strokes[0]);

      await preview.locator('#tbDone').tap();
      const ink = preview.locator('.canvas-viewport > .body-canvas > svg.body-ink');
      assert.equal(await ink.locator('polyline').count(), 2);
      assert.equal(await preview.locator('#inkOverlay').isVisible(), false);
      await preview.locator('#tbUndo').tap();
      assert.equal(await ink.count(), 0);
      await preview.locator('#tbRedo').tap();
      assert.equal(await ink.locator('polyline').count(), 2);

      await preview.locator('#tbMax').tap();
      await preview.locator('#editAnnotate').tap();
      assert.equal((await state()).strokes.length, 2);
      await preview.locator('#annText').tap();
      await preview.locator('#tbBack').tap();
      await preview.locator('#maxOverlay').waitFor({ state: 'hidden' });
      assert.equal(await ink.locator('polyline').count(), 2);

      const left = (await ink.boundingBox()).x;
      const body = await preview.locator('.canvas-viewport').boundingBox();
      await preview.mouse.move(body.x + 50, body.y + 26);
      await preview.mouse.down();
      await preview.mouse.move(body.x + 76, body.y + 26, { steps: 5 });
      await preview.mouse.up();
      assert.ok(Math.abs((await ink.boundingBox()).x - left - 26) < 1);

      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.equal(await ink.locator('polyline').count(), 2);
      assert.equal(await preview.evaluate(id => {
        const node = nodes.find(n => n.id === id);
        return getComputedStyle(node.el.querySelector('.canvas-viewport')).backgroundColor;
      }, id), 'rgb(227, 242, 253)');
    } finally {
      await preview.close();
    }
  });

  test('selected bodies show a temporary thick frame without changing the body size', async () => {
    const preview = await browser.newPage({ viewport: { width: 940, height: 700 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7918, titleHtml: 'Framed note', bodyHtml: '<p>Framed body</p>',
            x: 275, y: 200, bodyW: 245, bodyH: 120, rolledUp: false },
          { id: 7919, titleHidden: true, pillShape: 'unframed', bodyHtml: '<p>Borderless body</p>',
            x: 550, y: 225, bodyW: 245, bodyH: 120, rolledUp: false }
        ] });
        select(null);
        panToNodeInstant(nodes[0]);
      });
      const bodies = preview.locator('#content > .node > .body.open');
      const framed = bodies.filter({ hasText: 'Framed body' });
      const borderless = bodies.filter({ hasText: 'Borderless body' });
      const ring = body => body.evaluate(el => {
        const style = getComputedStyle(el, '::after');
        return [style.content, style.borderLeftWidth, style.pointerEvents];
      });
      const size = body => body.evaluate(el => [el.clientWidth, el.clientHeight]);
      const normalSize = await size(framed);
      const borderlessSize = await size(borderless);
      assert.equal((await ring(framed))[0], 'none');
      assert.equal((await ring(borderless))[0], 'none');
      await framed.getByText('Framed body', { exact: true }).tap();
      assert.deepEqual(await ring(framed), ['""', '4px', 'none']);
      assert.deepEqual(await size(framed), normalSize);
      await borderless.getByText('Borderless body', { exact: true }).tap();
      assert.equal((await ring(framed))[0], 'none');
      assert.deepEqual(await ring(borderless), ['""', '4px', 'none']);
      assert.deepEqual(await size(borderless), borderlessSize);
      assert.equal(await borderless.evaluate(el => getComputedStyle(el).borderLeftColor), 'rgba(0, 0, 0, 0)');
      await preview.locator('#content > .node > .titlebar').getByText('Framed note', { exact: true }).dblclick();
      await preview.locator('.node.editing[data-field="title"]').waitFor();
      assert.equal((await ring(framed))[0], 'none');
      assert.equal((await ring(borderless))[0], 'none');
    } finally {
      await preview.close();
    }
  });

  test('all four text label frame edges drag on the map and over an attached image', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 740 }, hasTouch: true });
    preview.setDefaultTimeout(10000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        const image = document.createElement('canvas');
        image.width = image.height = 320;
        const attachment = { name: 'Targets.png', mimeType: 'image/png', content: image.toDataURL().split(',')[1] };
        loadJsonData({ schemaVersion: 2, name: 'Label frames', nodes: [
          { id: 7920, titleHtml: 'Map', x: 400, y: 170, branchLayout: 'absolute' },
          { id: 7921, titleHtml: 'Picture', parentId: 7920, attachment, x: 425, y: 245,
            bodyW: 335, bodyH: 275, rolledUp: false },
          { id: 7922, x: 170, y: 275, titleHidden: true, pillShape: 'unframed',
            bodyHtml: '<p>Map label</p>', rolledUp: false },
          { id: 7923, parentId: 7921, titleHidden: true, pillShape: 'unframed', inBody: true, isNestedMapRoot: true,
            attachmentAnchor: { page: 0, x: 0.23, y: 0.28 }, bodyHtml: '<p>Image label</p>', rolledUp: false }
        ] });
        restoreJmmViewport({ zoom: 1, originX: 0, originY: 0, centerX: 492, centerY: 390 });
      });
      await preview.waitForFunction(() => MindMap.imageAnnotationSurface(nodes.find(n => n.id === 7921)));
      const frame = (id, side) => preview.evaluate(({ id, side }) => {
        const box = nodes.find(n => n.id === id).el.querySelector(':scope > .body.open').getBoundingClientRect();
        const positions = {
          top: { x: box.left + box.width / 2, y: box.top + 5 },
          right: { x: box.right - 5, y: box.top + box.height / 2 },
          bottom: { x: box.left + box.width / 2, y: box.bottom - 5 },
          left: { x: box.left + 5, y: box.top + box.height / 2 }
        };
        return positions[side];
      }, { id, side });
      const position = id => preview.evaluate(id => {
        const node = nodes.find(n => n.id === id);
        return { x: node.x, y: node.y, anchor: node.attachmentAnchor };
      }, id);
      const edges = [['top', 36, 20], ['right', -24, -18], ['bottom', 24, 18], ['left', -29, -15]];
      for (const [side, dx, dy] of edges) {
        const start = await frame(7922, side);
        const before = await position(7922);
        await preview.mouse.move(start.x, start.y);
        await preview.mouse.down();
        await preview.mouse.move(start.x + dx, start.y + dy, { steps: 5 });
        await preview.mouse.up();
        assert.deepEqual(await position(7922), { x: before.x + dx, y: before.y + dy, anchor: undefined }, side);
      }
      await preview.locator('.text-label > .body.open > .body-content').getByText('Map label', { exact: true }).dblclick();
      await preview.locator('.node.editing .ProseMirror').waitFor();
      await preview.getByRole('button', { name: 'Done', exact: true }).tap();

      const label = preview.locator('.text-label > .body.open').filter({ hasText: 'Map label' });
      const grip = await label.locator(':scope > .resize').boundingBox();
      const body = await label.boundingBox();
      const beforeResize = await position(7922);
      await preview.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
      await preview.mouse.down();
      await preview.mouse.move(grip.x + grip.width / 2 + 20, grip.y + grip.height / 2 + 18, { steps: 5 });
      await preview.mouse.up();
      const resized = await label.boundingBox();
      assert.ok(resized.width >= body.width + 18 && resized.height >= body.height + 16);
      assert.deepEqual(await position(7922), beforeResize);

      const originalAnchor = (await position(7923)).anchor;
      const touch = await preview.context().newCDPSession(preview);
      for (const [side, dx, dy] of edges) {
        const start = await frame(7923, side);
        const before = await position(7923);
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove',
          touchPoints: [{ x: start.x + dx, y: start.y + dy }] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        const moved = await position(7923);
        assert.ok(Math.abs(moved.x - before.x - dx) < 2 && Math.abs(moved.y - before.y - dy) < 2, side);
        assert.equal(Math.sign(moved.anchor.x - before.anchor.x), Math.sign(dx), side);
        assert.equal(Math.sign(moved.anchor.y - before.anchor.y), Math.sign(dy), side);
      }
      const moved = await position(7923);
      assert.notDeepEqual(moved.anchor, originalAnchor);
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.deepEqual((await position(7923)).anchor, moved.anchor);
    } finally {
      await preview.close();
    }
  });

  test('right-click opens the node menu for unselected text labels', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 660 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7930, titleHtml: 'Root', x: 280, y: 180 },
          { id: 7931, x: 425, y: 240, titleHidden: true, pillShape: 'unframed',
            bodyHtml: '<p>Right-click this label</p>', rolledUp: false }
        ] });
        panToNodeInstant(nodes[1]);
        select(nodes[0]);
        document.addEventListener('contextmenu', event => { window.labelContextHandled = event.defaultPrevented; });
      });
      const label = preview.locator('.text-label');
      const menu = preview.locator('#menu');
      for (const rolled of [false, true]) {
        await preview.evaluate(rolled => { nodes[1].setRolled(rolled, { animate: false }); select(nodes[0]); }, rolled);
        assert.ok(await label.evaluate(el => !el.classList.contains('selected')));
        await label.locator(rolled ? '.compact-note' : '.body.open > .body-content')
          .getByText('Right-click this label', { exact: true }).click({ button: 'right' });
        assert.deepEqual(await preview.evaluate(() => [selected.id, window.labelContextHandled]), [7931, true]);
        await menu.getByRole('button', { name: 'Edit title', exact: true }).waitFor({ timeout: 5000 });
        await preview.mouse.click(8, 640);
        await menu.waitFor({ state: 'hidden', timeout: 5000 });
      }
      await preview.evaluate(() => { nodes[1].setRolled(false, { animate: false }); openTiptapEditor(nodes[1], 'body'); });
      await label.locator('.ProseMirror[contenteditable="true"]').getByText('Right-click this label', { exact: true })
        .click({ button: 'right' });
      await preview.locator('.type-menu').getByRole('button', { name: 'Paste', exact: true }).waitFor({ timeout: 5000 });
      assert.ok(await menu.isHidden());
    } finally {
      await preview.close();
    }
  });

  test('editing a text label body respects Show title', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 660 }, hasTouch: true });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7940, titleHtml: 'Root', x: 280, y: 180 },
          { id: 7941, titleHtml: 'Label caption', x: 425, y: 240, titleHidden: true, pillShape: 'unframed',
            bodyHtml: '<p>Label body text</p>', rolledUp: false }
        ] });
        selectAndPan(nodes[1]);
      });
      const label = preview.locator('.node.selected');
      const title = label.locator(':scope > .titlebar > .title');
      const body = label.locator(':scope > .body > .body-content');
      const done = preview.getByRole('button', { name: 'Done', exact: true });
      const editBody = () => body.getByText('Label body text', { exact: true }).dblclick();
      const editor = body.locator('.ProseMirror[contenteditable="true"]');
      const menu = preview.locator('#menu');
      const openMenu = () => label.locator(':scope > .titlebar > .dots').tap();

      await editBody();
      await editor.waitFor();
      assert.ok(await title.isHidden());
      assert.equal(await title.evaluate(el => getComputedStyle(el.parentElement).position), 'absolute');
      await done.tap();

      await openMenu();
      await menu.getByRole('button', { name: 'Edit title', exact: true }).tap();
      await title.locator('.ProseMirror[contenteditable="true"]').waitFor();
      await done.tap();
      assert.ok(await title.isHidden());

      await openMenu();
      await menu.getByRole('button', { name: 'Node properties', exact: true }).tap();
      await preview.getByRole('checkbox', { name: 'Show title', exact: true }).check();
      await preview.locator('#nodeSettings').getByRole('button', { name: 'Apply', exact: true }).tap();
      await editBody();
      await editor.waitFor();
      assert.ok(await title.isVisible());
      assert.equal(await title.textContent(), 'Label caption');
    } finally {
      await preview.close();
    }
  });

  test('floating text labels retain title visibility, compact preview, and frame shadow', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 620 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.mouse.click(700, 390, { button: 'right' });
      await preview.locator('.type-menu').getByRole('button', { name: 'Text label' }).click();
      const noteId = await preview.evaluate(() => {
        if (!selected.isFloatingRoot || !selected.titleHidden || selected.rolledUp) throw new Error('Expected open floating label');
        selected.bodyHtml = '<p>First line of a compact preview with enough text to wrap and clip at one and a half lines.</p>';
        selected.setRolled(true);
        return selected.id;
      });
      await preview.waitForFunction(() => selected.el.classList.contains('rolled'));
      const label = preview.locator('.node.title-hidden.selected');
      await label.locator(':scope > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Node properties' }).click();
      await preview.getByRole('checkbox', { name: 'Frame shadow' }).check();
      await preview.locator('#nodeSettings').getByRole('button', { name: 'Apply', exact: true }).click();
      assert.match(await label.locator('.compact-note').textContent(), /^First line of a compact preview/);
      const previewHeight = await label.locator('.compact-note > span').evaluate(el =>
        el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight));
      assert.ok(previewHeight > 1.3 && previewHeight < 1.7, previewHeight);
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.deepEqual(await preview.evaluate(id => {
        const note = nodes.find(n => n.id === id);
        return [note.titleHidden, note.frameShadow, note.pillShape, note.rolledUp];
      }, noteId), [true, true, 'unframed', true]);
    } finally {
      await preview.close();
    }
  });

  test('shadow menus reveal their original and imported shadow loops are detached', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 620 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Shadow navigation', nodes: [
          { id: 7290, titleHtml: 'Root' },
          { id: 7291, titleHtml: 'Folder', parentId: 7290, folded: true },
          { id: 7292, titleHtml: 'Original', parentId: 7291 },
          { id: 7293, titleHtml: 'Shadow', parentId: 7290, shadowSourceId: 7292 },
          { id: 7294, titleHtml: 'Cycle one', parentId: 7290, shadowSourceId: 7295 },
          { id: 7295, titleHtml: 'Cycle two', parentId: 7290, shadowSourceId: 7294 }
        ] });
        if (nodes[4]._isShadow || nodes[5]._isShadow) throw new Error('Circular shadows imported');
        if (createShadowNode(nodes[3], nodes[0])) throw new Error('Shadow of a shadow created');
        select(nodes[3]);
        panToNodeInstant(selected);
      });
      await preview.waitForFunction(() => selected && !selected._justSelected);
      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Go to source' }).click();
      assert.deepEqual(await preview.evaluate(() => [selected.id, selected.el.isConnected, nodes[1].folded]), [7292, true, false]);
    } finally {
      await preview.close();
    }
  });

  test('attachment sibling and caret-placed floating attachment survive reopening and native edit', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 690 } });
    preview.setDefaultTimeout(8000);
    const siblingBytes = Buffer.from('Sibling content');
    const bodyBytes = Buffer.from('Body attachment content');
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Attachment placement', nodes: [
          { id: 7180, titleHtml: 'Root' },
          { id: 7181, parentId: 7180, titleHtml: 'Project', side: 'left', rolledUp: false, bodyW: 360, bodyH: 225,
            bodyHtml: '<p>Before after</p>' },
          { id: 7182, parentId: 7180, titleHtml: 'Next project', side: 'left' }
        ] });
        select(nodes[1]);
        panToNodeInstant(selected);
      });
      await preview.locator('#btnAddSibling').click({ delay: 520 });
      const siblingPicker = preview.waitForEvent('filechooser');
      await preview.getByRole('button', { name: 'Attachment sibling' }).click();
      await (await siblingPicker).setFiles({ name: 'Sibling.txt', mimeType: 'text/plain', buffer: siblingBytes });
      await preview.waitForFunction(() => selected?.attachment?.name === 'Sibling.txt');
      assert.deepEqual(await preview.evaluate(() => nodes[0].children.map(n => [n.titleHtml, n.side])),
        [['Project', 'left'], ['Sibling.txt', 'left'], ['Next project', 'left']]);

      await preview.evaluate(() => {
        const note = nodes.find(n => n.id === 7181);
        select(note);
        panToNodeInstant(note);
        openTiptapEditor(note, 'body');
      });
      const paragraph = preview.locator('.node.editing .ProseMirror p').first();
      const caretX = await paragraph.evaluate(p => {
        p.parentElement.focus();
        window.getSelection().collapse(p.firstChild, 7);
        const caret = window.getSelection().getRangeAt(0).getBoundingClientRect();
        return caret.left - p.closest('.body').getBoundingClientRect().left;
      });
      await preview.locator('#editPlus').click();
      await preview.evaluate(() => window.getSelection().removeAllRanges());
      const bodyPicker = preview.waitForEvent('filechooser');
      await preview.getByRole('button', { name: 'Attachment', exact: true }).click();
      await (await bodyPicker).setFiles({ name: 'Body.txt', mimeType: 'text/plain', buffer: bodyBytes });
      await preview.waitForFunction(() => nodes.some(n => n.attachment?.name === 'Body.txt'));
      const placement = () => preview.evaluate(() => {
        const child = nodes.find(n => n.attachment?.name === 'Body.txt');
        return [child.id, child.parent.id, child._inBody, child.isNestedMapRoot, child.x, child.y];
      });
      const inserted = await placement();
      assert.deepEqual(inserted.slice(1, 4), [7181, true, true]);
      assert.ok(Math.abs(inserted[4] - caretX) <= 2);
      assert.equal(await paragraph.textContent(), 'Before after');

      const download = await downloadMapArchive(preview);
      const archive = await readFile(await download.path());
      const open = preview.waitForEvent('filechooser');
      await preview.locator('#tbBack').click();
      await preview.getByRole('button', { name: 'Import JMM' }).click();
      await (await open).setFiles({ name: 'Attachment placement.jmm', mimeType: 'application/zip', buffer: archive });
      await preview.waitForFunction(() => nodes.some(n => n.attachment?.name === 'Body.txt'));
      assert.deepEqual(await placement(), inserted);
      assert.equal(await preview.evaluate(() => nodes[0].children[1].attachment.name), 'Sibling.txt');

      await preview.evaluate(id => {
        panToNodeInstant(nodes.find(n => n.id === 7181));
        select(nodes.find(n => n.id === id));
      }, inserted[0]);
      await preview.waitForFunction(() => selected && !selected._justSelected);
      const bodyNode = preview.locator('.title').getByText('Body.txt', { exact: true }).locator('xpath=../..');
      await bodyNode.locator(':scope > .titlebar > .dots').click();
      await preview.locator('#menu button[title="Attachment actions"]').click();
      const bodyDownload = preview.waitForEvent('download');
      await preview.locator('#attachmentMenu').getByRole('button', { name: 'Save attachment', exact: true }).click();
      assert.deepEqual(await readFile(await (await bodyDownload).path()), bodyBytes);
      const native = await preview.evaluate(id => {
        const metadata = MindMap.prepareNativeAttachmentEdit(id);
        const original = atob(MindMap.readNativeExportChunk(0));
        MindMap.clearNativeExport();
        MindMap.appendNativeAttachmentEditChunk(btoa('Updated body content'));
        const result = MindMap.finishNativeAttachmentEdit();
        const updated = JSON.parse(MindMap.prepareJmmSave().content).nodes.find(n => n.id === id).attachment.content;
        return { metadata, original, result, updated: atob(updated) };
      }, inserted[0]);
      assert.deepEqual(native, { metadata: { filename: 'Body.txt', mimeType: 'text/plain', size: bodyBytes.length },
        original: bodyBytes.toString(), result: { updated: true }, updated: 'Updated body content' });
    } finally {
      await preview.close();
    }
  });

  test('native attachment results create body nodes at saved positions and Done restores the map', async () => {
    const preview = await browser.newPage({ viewport: { width: 820, height: 650 }, isMobile: true, hasTouch: true });
    const errors = [];
    preview.on('pageerror', error => errors.push(error.message));
    preview.setDefaultTimeout(8000);
    try {
      await preview.route(MAP_URL, async route => {
        const response = await route.fetch();
        const html = (await response.text())
          .replace("location.protocol === 'file:' && location.pathname === ANDROID_ASSET", 'true')
          .replace('location.href = `mindnote:${command}`;', 'window.attachmentPickerCommand = command;');
        await route.fulfill({ response, body: html });
      });
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Native picker', nodes: [
          { id: 7280, titleHtml: 'Root', x: 400, y: 375 },
          { id: 7281, parentId: 7280, titleHtml: 'Owner', x: 660, y: 570, bodyHtml: '<p>Text stays</p>', rolledUp: false, bodyW: 360, bodyH: 255 }
        ] });
        layoutHierarchical(nodes[0]);
        select(nodes[1]);
        panToNodeInstant(selected);
        openTiptapEditor(selected, 'body');
        setMaximized(true);
      });
      await preview.waitForFunction(() => document.getElementById('btnAddChild').parentNode === document.body);
      await preview.evaluate(() => setMaximized(false));
      const original = await preview.evaluate(() => ({ view: readJmmViewport(), size: [editingNode.el.offsetWidth, editingNode.el.querySelector('.body').offsetHeight], next: editingNode.el.nextSibling?.id }));
      assert.equal(original.next, 'btnAddChild');
      await preview.evaluate(() => setMaximized(true));
      await preview.waitForFunction(() => document.getElementById('btnAddChild').parentNode === document.body);

      const paragraph = preview.locator('#maxOverlay .node.editing .ProseMirror p').first();
      const caretX = await paragraph.evaluate(p => {
        p.parentElement.focus();
        window.getSelection().collapse(p.firstChild, 3);
        return window.getSelection().getRangeAt(0).getBoundingClientRect().left - p.closest('.body').getBoundingClientRect().left;
      });
      const returnPickerFile = name => preview.evaluate(filename => {
        window.getSelection().removeAllRanges();
        document.activeElement?.blur();
        const size = MindMap.appendNativeAttachmentChunk(btoa('file bytes'));
        const result = MindMap.finishNativeAttachment(filename, 'text/plain');
        MindMap.clearNativeAttachment();
        return { size, result };
      }, name);
      await preview.locator('#editPlus').tap();
      await preview.evaluate(() => window.getSelection().removeAllRanges());
      await preview.locator('#plusMenu').getByRole('button', { name: 'Attachment', exact: true }).tap();
      assert.equal(await preview.evaluate(() => window.attachmentPickerCommand), 'pick-attachment');
      assert.deepEqual(await returnPickerFile('Caret.txt'), { size: 10, result: { attached: true } });
      const caretNode = await preview.evaluate(() => [selected.x, selected._inBody, selected.parent.id]);
      assert.ok(Math.abs(caretNode[0] - caretX) <= 2);
      assert.deepEqual(caretNode.slice(1), [true, 7281]);

      const body = await preview.locator('#maxOverlay > .node.editing > .body > .body-content').boundingBox();
      const point = { x: Math.round(body.x + 225), y: Math.round(body.y + 145) };
      const touch = await preview.context().newCDPSession(preview);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      const option = preview.locator('.type-menu').getByRole('button', { name: 'Attachment', exact: true });
      await option.waitFor();
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await option.tap();
      assert.deepEqual(await returnPickerFile('Pressed.txt'), { size: 10, result: { attached: true } });
      const pressedNode = await preview.evaluate(() => [selected.x, selected.y, selected._inBody, selected.parent.id]);
      assert.ok(Math.abs(pressedNode[0] - 225) <= 2 && Math.abs(pressedNode[1] - 145) <= 2);
      assert.deepEqual(pressedNode.slice(2), [true, 7281]);
      assert.equal(await paragraph.textContent(), 'Text stays');

      await preview.locator('#tbDone').tap();
      assert.equal(await preview.locator('#maxOverlay').isVisible(), false);
      const after = await preview.evaluate(() => {
        const owner = nodes.find(node => node.id === 7281);
        return { view: readJmmViewport(), size: [owner.el.offsetWidth, owner.el.querySelector('.body').offsetHeight],
          parent: owner.el.parentElement.id, attachments: owner.children.filter(n => n._inBody).map(n => n.attachment.name) };
      });
      assert.equal(after.parent, 'content');
      assert.deepEqual(after.size, original.size);
      assert.equal(after.view.zoom, original.view.zoom);
      assert.ok(Math.abs(after.view.centerX - original.view.centerX) <= 1 && Math.abs(after.view.centerY - original.view.centerY) <= 1);
      assert.deepEqual(after.attachments, ['Caret.txt', 'Pressed.txt']);
      assert.deepEqual(errors, []);
    } finally {
      await preview.close();
    }
  });

  test('JMM restores the canvas and node settings from the Android layout snapshot', async () => {
    const device = { viewport: { width: 393, height: 873 }, isMobile: true, hasTouch: true };
    const before = await browser.newPage(device);
    const after = await browser.newPage(device);
    try {
      for (const client of [before, after]) {
        await client.addInitScript(() => {
          const getItem = Storage.prototype.getItem;
          const setItem = Storage.prototype.setItem;
          Storage.prototype.getItem = function(key) {
            if (key.startsWith('mindnote-layout-v1:')) throw new Error('Layout storage unavailable');
            return getItem.call(this, key);
          };
          Storage.prototype.setItem = function(key, value) {
            if (key.startsWith('mindnote-layout-v1:')) throw new Error('Layout storage unavailable');
            return setItem.call(this, key, value);
          };
        });
        await client.goto(MAP_URL);
      }
      const documentId = 'bbf70100-293c-4c71-812a-49cda268ee24';
      const source = {
        schemaVersion: 2, documentId, name: 'Viewport test',
        nodes: [
          { id: 10, titleHtml: 'Root', x: 0, y: 0 },
          {
            id: 20, parentId: 10, titleHtml: 'Task', x: 460, y: 530,
            bodyHtml: '<p>Draft</p>', rolledUp: false, folded: true, bodyW: 225, bodyH: 170
          },
          { id: 21, parentId: 20, titleHtml: 'Subtask', x: 660, y: 600 }
        ]
      };
      const snapshot = await before.evaluate(data => {
        loadJsonData(data);
        pinchScale = 1.2;
        content.style.transform = 'scale(1.2)';
        content.style.transformOrigin = '48px 70px';
        sizeContent();
        canvas.scrollTo(210, 140);
        return MindMap.rememberJmmLayout();
      }, source);
      assert.equal(snapshot.layout.viewport.zoom, 1.2);
      const updated = {
        ...source,
        nodes: [
          { id: 10, titleHtml: 'Root' },
          { id: 20, parentId: 10, titleHtml: 'Task updated', bodyHtml: '<p>Ready</p>' },
          { id: 21, parentId: 20, titleHtml: 'Subtask' }
        ]
      };
      for (const client of [before, after]) {
        if (client === after) {
          await client.evaluate(({ documentId, layout }) => MindMap.offerJmmLayout(documentId, layout), snapshot);
        }
        const picker = client.waitForEvent('filechooser');
        await client.locator('#tbBack').tap();
        await client.getByRole('button', { name: 'Import JMM' }).tap();
        await (await picker).setFiles({
          name: 'Viewport updated.jmm',
          mimeType: 'application/vnd.mindmap.jmm',
          buffer: Buffer.from(JSON.stringify(updated))
        });
        await client.getByText('Task updated', { exact: true }).waitFor();
        const restored = await client.evaluate(() => MindMap.rememberJmmLayout());
        assert.deepEqual(restored.layout.nodes, snapshot.layout.nodes);
        assert.equal(restored.layout.viewport.zoom, snapshot.layout.viewport.zoom);
        assert.ok(Math.abs(restored.layout.viewport.centerX - snapshot.layout.viewport.centerX) < 1);
        assert.ok(Math.abs(restored.layout.viewport.centerY - snapshot.layout.viewport.centerY) < 1);
        assert.equal(await client.getByText('Subtask', { exact: true }).count(), 0);
      }
    } finally {
      await before.close();
      await after.close();
    }
  });

  test('the font menu shows the size at the caret and for selected text', async () => {
    for (const touch of [false, true]) {
      const preview = await browser.newPage({
        viewport: { width: touch ? 360 : 1000, height: 720 }, isMobile: touch, hasTouch: touch
      });
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => initComplete);
        await preview.evaluate(() => {
          loadJsonData({ schemaVersion: 2, name: 'Font sizes', nodes: [
            { id: 8150, titleHtml: '<span style="font-size: 22px;">Large</span> small', x: 300, y: 350 }
          ] });
        });
        const title = preview.locator('.title').getByText('Large small', { exact: true });
        await title.dblclick();
        const editor = preview.locator('.title .ProseMirror[contenteditable="true"]');
        await editor.press('Home');
        await editor.press('ArrowRight');
        const press = selector => preview.locator(selector)[touch ? 'tap' : 'click']();
        const sizeRow = preview.getByRole('group', { name: 'Font size', exact: true });
        const shownSize = () => sizeRow.locator('.seg-label').innerText();
        await press('#styleBtn');
        assert.match(await shownSize(), /22 px/);

        await press('#styleMenu [data-font-size="18"]');
        assert.match(await shownSize(), /18 px/);
        assert.equal(await sizeRow.getByRole('button', { name: '18 px' }).getAttribute('aria-pressed'), 'true');

        await editor.press('Home');
        await editor.press('Shift+End');
        await sizeRow.getByText('Mixed', { exact: true }).waitFor();
        assert.match(await shownSize(), /Mixed/);
        assert.equal(await sizeRow.locator('[aria-pressed="true"]').count(), 0);
        await press('#styleMenu [data-font-size="14"]');
        assert.match(await shownSize(), /14 px/);
        assert.equal(await preview.evaluate(() => getSelection().toString()), 'Large small');
      } finally {
        await preview.close();
      }
    }
  });

  test('edit toolbar formats selected text and saves it in JMM', async () => {
    for (const touch of [false, true]) {
      const preview = await browser.newPage({
        viewport: { width: touch ? 393 : 1200, height: 800 }, isMobile: touch, hasTouch: touch
      });
      preview.setDefaultTimeout(6000);
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => worldStack.length === 1);
        const title = preview.locator('.title').getByText('Project Alpha', { exact: true });
        await title.click();
        await preview.locator('.node').filter({ has: title }).locator('.rollup').click();
        await preview.getByRole('button', { name: 'Maximize', exact: true }).click();
        const body = preview.locator('#maxOverlay .body-content');
        await body.dblclick({ position: { x: 24, y: 24 } });
        const editor = body.locator('.ProseMirror[contenteditable="true"]');
        await editor.waitFor();
        await preview.keyboard.type('Format me');
        await preview.keyboard.press('Home');
        await preview.keyboard.press('Shift+End');
        const press = selector => preview.locator(selector)[touch ? 'tap' : 'click']();
        for (const command of ['bold', 'italic', 'underline']) {
          const selector = `#editBar [data-cmd="${command}"]`;
          await press(selector);
          assert.equal(await preview.locator(selector).getAttribute('aria-pressed'), 'true');
        }
        await press('#styleBtn');
        await press('#styleMenu [data-style="h2"]');
        await press('#styleMenu [data-font="serif"]');
        for (const size of [12, 14, 18, 24]) {
          const sizeButton = `#styleMenu [data-font-size="${size}"]`;
          await press(sizeButton);
          assert.equal(await preview.locator(sizeButton).getAttribute('aria-pressed'), 'true');
          assert.equal(await preview.evaluate(() => {
            const node = getSelection().anchorNode;
            return getComputedStyle(node.nodeType === Node.TEXT_NODE ? node.parentElement : node).fontSize;
          }), `${size}px`);
        }
        await press('#styleMenu [data-color="#e53935"]');
        await press('#styleMenu [data-align="center"]');
        assert.equal(await preview.evaluate(() => getSelection().toString()), 'Format me');

        await press('#editBar [data-cmd="createLink"]');
        await preview.locator('#linkUrl').fill('https://example.com/notes');
        await press('#linkOk');
        const link = editor.locator('h2 a');
        assert.equal(await link.textContent(), 'Format me');
        if (!touch) {
          await press('#tbUndo');
          assert.equal(await link.count(), 0);
          await press('#tbRedo');
          await link.waitFor();
        }
        await press('#tbDone');
        const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
        await preview.evaluate(map => loadJsonData(map), saved);
        const restored = preview.locator('.body-content h2 a');
        assert.equal(await restored.getAttribute('href'), 'https://example.com/notes');
        assert.deepEqual(await restored.evaluate(el => {
          const styling = getComputedStyle(el.parentElement);
          return [styling.fontWeight, styling.fontStyle, styling.textDecorationLine,
            styling.fontFamily, styling.fontSize, styling.color, styling.textAlign];
        }), ['700', 'italic', 'underline', 'serif', '24px', 'rgb(229, 57, 53)', 'center']);
      } finally {
        await preview.close();
      }
    }
  });

  test('clicks and taps below a table place the caret at the end of the note', async () => {
    for (const touch of [false, true]) {
      const preview = await browser.newPage({
        viewport: { width: touch ? 393 : 1200, height: 800 }, isMobile: touch, hasTouch: touch
      });
      preview.setDefaultTimeout(6000);
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => worldStack.length === 1);
        const title = preview.locator('.title').getByText('Expenses', { exact: true });
        await title.click();
        await preview.locator('.node').filter({ has: title }).locator('.rollup').click();
        await preview.getByRole('button', { name: 'Maximize', exact: true }).click();
        const body = preview.locator('#maxOverlay .body-content');
        await body.dblclick({ position: { x: 24, y: 20 } });
        const editor = body.locator('.ProseMirror[contenteditable="true"]');
        const paragraph = editor.locator(':scope > p');
        await paragraph.waitFor();
        const table = editor.locator('table');
        const tableText = await table.textContent();
        const bounds = await body.boundingBox();
        const placeCaret = x => body[touch ? 'tap' : 'click']({ position: { x, y: bounds.height - 24 } });

        await placeCaret(bounds.width - 25);
        await preview.keyboard.type('Added after the table');
        await placeCaret(3);
        await preview.keyboard.type(' and kept typing.');
        assert.equal(await paragraph.textContent(), 'Added after the table and kept typing.');
        assert.equal(await table.textContent(), tableText);
        await preview.getByRole('button', { name: 'Done', exact: true }).click();
        const bodyHtml = await preview.evaluate(() => {
          const map = JSON.parse(MindMap.prepareJmmSave().content);
          return map.nodes.find(node => node.text === 'Expenses').bodyHtml;
        });
        assert.match(bodyHtml, /<\/table><p>Added after the table and kept typing\.<\/p>$/);
      } finally {
        await preview.close();
      }
    }
  });

  test('touch image grips resize and clip each edge across a JMM round trip', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 873 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(6000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => worldStack.length === 1);
      const imageUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGO0WNzOwMAAAAapAWQdNkvYAAAAAElFTkSuQmCC';
      await preview.evaluate(src => {
        loadJsonData({ schemaVersion: 2, name: 'Image handle', nodes: [{
          id: 780, titleHtml: 'Image and table', rolledUp: false, bodyW: 270, bodyH: 250,
          bodyHtml: '<table><tbody><tr><td style="background-color:#43a047">Coffee</td><td>4.50</td></tr></tbody></table>'
            + `<p><img src="${src}" width="200" height="100"></p>`
        }] });
        select(nodes[0]);
      }, imageUrl);
      const openEditor = async () => {
        await preview.getByRole('button', { name: 'Maximize', exact: true }).tap();
        const body = preview.locator('#maxOverlay .body-content');
        await body.dblclick({ position: { x: 24, y: 22 } });
        return body.locator('.ProseMirror[contenteditable="true"]');
      };
      let editor = await openEditor();
      await editor.locator('img').tap();
      const touch = await preview.context().newCDPSession(preview);
      const drag = async (label, dx, dy) => {
        const handle = preview.getByRole('button', { name: label, exact: true });
        await handle.waitFor();
        const bounds = await handle.boundingBox();
        const x = Math.round(bounds.x + bounds.width / 2);
        const y = Math.round(bounds.y + bounds.height / 2);
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx, y: y + dy }] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };
      const size = locator => locator.evaluate(element => [element.offsetWidth, element.offsetHeight]);
      const offset = () => editor.locator('img').evaluate(img => [img.style.left, img.style.top]);
      await drag('Resize image', -48, -24);
      assert.deepEqual(await size(editor.locator('img')), [152, 76]);
      await drag('Clip left edge', 22, 6);
      assert.deepEqual(await size(editor.locator('.note-image-clip')), [130, 76]);
      await drag('Clip top edge', 6, 12);
      assert.deepEqual(await size(editor.locator('.note-image-clip')), [130, 64]);
      await drag('Clip right edge', -26, 6);
      assert.deepEqual(await size(editor.locator('.note-image-clip')), [104, 64]);
      await drag('Clip bottom edge', 6, -12);
      assert.deepEqual(await size(editor.locator('.note-image-clip')), [104, 52]);
      assert.deepEqual(await offset(), ['-22px', '-12px']);

      await preview.getByRole('button', { name: 'Done', exact: true }).tap();
      const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      assert.doesNotMatch(saved.nodes[0].bodyHtml, /noteImageHandle|noteImageControls|noteImageClip/);
      await preview.evaluate(data => { loadJsonData(data); select(nodes[0]); }, saved);
      editor = await openEditor();
      assert.deepEqual(await size(editor.locator('img')), [152, 76]);
      assert.deepEqual(await size(editor.locator('.note-image-clip')), [104, 52]);
      assert.deepEqual(await offset(), ['-22px', '-12px']);
      assert.equal(await editor.locator('img').getAttribute('src'), imageUrl);
      const cells = editor.locator('table td');
      assert.deepEqual(await cells.allTextContents(), ['Coffee', '4.50']);
      assert.equal(await cells.first().evaluate(cell => cell.style.backgroundColor), 'rgb(67, 160, 71)');
      await editor.locator('.note-image-clip').tap({ position: { x: 20, y: 20 } });
      await drag('Clip left edge', -22, 0);
      await drag('Clip top edge', 0, -12);
      assert.deepEqual(await offset(), ['', '']);
      await drag('Clip right edge', 26, 0);
      assert.deepEqual(await size(editor.locator('.note-image-clip')), [152, 64]);
      await drag('Clip bottom edge', 0, 12);
      assert.equal(await editor.locator('.note-image-clip').count(), 0);
      assert.deepEqual(await size(editor.locator('img')), [152, 76]);
    } finally {
      await preview.close();
    }
  });

  test('full-screen typed tables keep their column widths before and during editing', async () => {
    const preview = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    preview.setDefaultTimeout(6000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => worldStack.length === 1);
      const title = preview.locator('.title').getByText('Expenses', { exact: true });
      const note = preview.locator('.node').filter({ has: title });
      await title.click();
      await note.locator('.rollup').click();
      const table = note.locator('.body-content table');
      await table.waitFor();
      await note.evaluate(el => Promise.allSettled(el.getAnimations({ subtree: true }).map(animation => animation.finished)));
      const widths = async locator => {
        const deadline = Date.now() + 4000;
        do {
          const values = await locator.evaluate(el => [el.offsetWidth, ...[...el.rows[0].cells].map(cell => cell.offsetWidth)]);
          if (values.every(value => value > 0)) return values;
          await preview.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
        } while (Date.now() < deadline);
        assert.fail('The table did not reach a measurable width');
      };
      const original = await widths(table);
      await preview.getByRole('button', { name: 'Maximize', exact: true }).click();
      const overlay = preview.locator('#maxOverlay.open');
      await overlay.waitFor();
      assert.deepEqual(await widths(table), original, 'after opening full-screen');
      await preview.setViewportSize({ width: 650, height: 660 });
      assert.deepEqual(await widths(table), original, 'after resizing the full-screen viewport');

      await overlay.locator('.body-content').dblclick({ position: { x: 25, y: 25 } });
      const editorTable = overlay.locator('.ProseMirror[contenteditable="true"] table');
      assert.deepEqual(await widths(editorTable), original, 'after entering edit mode');
      await preview.getByRole('button', { name: 'Done', exact: true }).click();
      await overlay.waitFor({ state: 'hidden' });
      assert.deepEqual(await widths(table), original, 'after closing the editor');
    } finally {
      await preview.close();
    }
  });

  test('full-screen breadcrumbs follow the toolbar height', async () => {
    const preview = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    preview.setDefaultTimeout(6000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => worldStack.length === 1);
      const title = preview.locator('.title').getByText('Project Alpha', { exact: true });
      await title.click();
      await preview.locator('.node').filter({ has: title }).locator('.rollup').click();
      await preview.getByRole('button', { name: 'Maximize', exact: true }).click();
      const overlay = preview.locator('#maxOverlay.open');
      await overlay.locator('.body-content').dblclick({ position: { x: 20, y: 20 } });
      await overlay.locator('.ProseMirror[contenteditable="true"]').waitFor();

      // Model a desktop scrollbar changing the toolbar's rendered height.
      await preview.addStyleTag({ content: '#editBar { padding-bottom: 19px }' });
      const breadcrumb = preview.getByRole('navigation', { name: 'Breadcrumb' });
      await preview.waitForFunction(() => {
        const toolbar = document.getElementById('editBar').getBoundingClientRect();
        const trail = document.getElementById('breadcrumbBar').getBoundingClientRect();
        const editor = document.getElementById('maxOverlay').getBoundingClientRect();
        return trail.top === toolbar.bottom && editor.top === trail.bottom;
      });
      await breadcrumb.getByRole('button', { name: 'MindMap Demo', exact: true }).click();
      await overlay.waitFor({ state: 'hidden' });
      await breadcrumb.waitFor({ state: 'hidden' });
      await preview.locator('#canvas').waitFor({ state: 'visible' });
    } finally {
      await preview.close();
    }
  });

  // === Live Formulas ===
  test('full-screen formula editing preserves the map body width', async () => {
    const formulaPage = await browser.newPage({ viewport: { width: 393, height: 873 }, isMobile: true, hasTouch: true });
    formulaPage.setDefaultTimeout(6000);
    try {
      await formulaPage.goto(MAP_URL);
      const project = formulaPage.locator('.node').filter({ hasText: 'Formula width' });
      const measureWidth = () => project.evaluate(el => [el.offsetWidth, el.querySelector('.body').offsetWidth]);
      for (const width of [230, 640]) {
        await formulaPage.evaluate(bodyW => {
          loadJsonData({
            schemaVersion: 2,
            name: 'Formula width test',
            nodes: [{
              id: 4100, titleHtml: 'Formula width', bodyW, bodyH: 145, rolledUp: false,
              bodyHtml: '<p>Budget <span class="formula-value" data-formula="=SUM(3,5)" data-formula-value="8">8</span></p>'
            }]
          });
          select(nodes[0]);
        }, width);
        assert.deepEqual(await measureWidth(), [width, width]);
        await formulaPage.getByRole('button', { name: 'Maximize', exact: true }).tap();
        const body = formulaPage.locator('#maxOverlay .node.maximized > .body > .body-content');
        await body.tap({ position: { x: 22, y: 28 } });
        await body.dblclick({ position: { x: 22, y: 28 } });
        const editor = body.locator('.ProseMirror[contenteditable="true"]');
        await editor.press('Control+a');
        await formulaPage.keyboard.type('Budget =SUM(3,6) ');
        await formulaPage.getByRole('button', { name: 'Done', exact: true }).tap();
        await formulaPage.locator('#maxOverlay.open').waitFor({ state: 'hidden' });
        assert.deepEqual(await measureWidth(), [width, width]);

        await formulaPage.evaluate(() => {
          select(null);
          layoutHierarchical(nodes[0]);
          layoutHierarchical(nodes[0]);
        });
        assert.deepEqual(await measureWidth(), [width, width]);
        const savedWidth = await formulaPage.evaluate(() => MindMap.rememberJmmLayout().layout.nodes[4100].bodyW);
        assert.equal(savedWidth, width);
        assert.equal(await project.locator('.formula-value').innerText(), '9');
      }
    } finally {
      await formulaPage.close();
    }
  });

  test('formula completions accept Enter and FORMAT guidance returns when editing a value', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => initComplete);
      await mapPage.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Formula help', nodes: [
          { id: 4154, titleHtml: 'Formula note', bodyHtml: '<p>Result </p>', rolledUp: false, bodyW: 380, bodyH: 250 },
          { id: 4155, parentId: 4154, titleHtml: '3.5', name: 'amount1' },
          { id: 4156, parentId: 4154, titleHtml: '7', name: 'amount2' }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      const edit = mapPage.locator('.node.editing .ProseMirror');
      await edit.press('End');
      await mapPage.keyboard.type('=FOR');
      await mapPage.locator('.formula-autocomplete').getByText('FORMAT', { exact: true }).waitFor();
      await mapPage.keyboard.press('Enter');
      assert.equal(await edit.locator('.formula-editing').textContent(), '=FORMAT(');
      const help = mapPage.locator('.formula-format-help');
      assert.match(await help.textContent(), /zero-pad to four digits/);
      const examples = await help.locator('code').allTextContents();
      assert.ok(examples.includes('=FORMAT("{item}: ${price:.2f}", {item: "Coffee", price: 3.5})'));
      assert.ok(examples.includes('=FORMAT("Total: {total:.2f}", {total: $amount})'));
      await mapPage.keyboard.type('"{:.2f}",$amount');
      await mapPage.locator('.formula-autocomplete').getByText('$amount2', { exact: true }).waitFor();
      await mapPage.keyboard.press('ArrowDown');
      await mapPage.keyboard.press('ArrowDown');
      await mapPage.keyboard.press('ArrowUp');
      await mapPage.keyboard.press('Enter');
      assert.equal(await edit.locator('.formula-editing').textContent(), '=FORMAT("{:.2f}",$amount2');
      const beforeEnter = await edit.innerHTML();
      await mapPage.keyboard.press('Enter');
      assert.equal(await edit.innerHTML(), beforeEnter);
      await mapPage.keyboard.type(') ');
      const value = edit.locator('.formula-value');
      assert.equal(await value.textContent(), '7.00');
      await value.hover();
      assert.equal(await mapPage.locator('.tooltip.formula-source').textContent(), '=FORMAT("{:.2f}",$amount2)');
      await mapPage.mouse.move(4, 4);
      const stylus = await mapPage.context().newCDPSession(mapPage);
      const box = await value.boundingBox();
      await stylus.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved', pointerType: 'pen', x: box.x + box.width / 2, y: box.y + box.height / 2
      });
      assert.equal(await mapPage.locator('.tooltip.formula-source').textContent(), '=FORMAT("{:.2f}",$amount2)');
      await value.click();
      await help.waitFor();
      assert.match(await edit.locator('.formula-editing').textContent(), /FORMAT/);
    } finally {
      await mapPage.close();
    }
  });

  test('Enter guards formulas and deleting a formula allows typing another', async () => {
    const preview = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    preview.setDefaultTimeout(6000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => worldStack.length === 1);
      const title = preview.locator('.title').getByText('Project Alpha', { exact: true });
      await title.click();
      await preview.locator('.node').filter({ has: title }).locator('.rollup').click();
      await preview.getByRole('button', { name: 'Maximize', exact: true }).click();
      const body = preview.locator('#maxOverlay .body-content');
      await body.dblclick({ position: { x: 24, y: 24 } });
      const editor = body.locator('.ProseMirror[contenteditable="true"]');
      await editor.waitFor();
      await preview.keyboard.type('Text =SU');
      await preview.locator('.formula-autocomplete').waitFor();
      const formula = editor.locator('.formula-editing');
      await preview.keyboard.press('Tab');
      assert.equal(await formula.textContent(), '=SUM(');
      await preview.keyboard.type('1,3)');
      await preview.keyboard.press('ArrowLeft');
      const caret = () => formula.evaluate(span => {
        const selection = window.getSelection();
        return [span.contains(selection.anchorNode), selection.anchorOffset, selection.isCollapsed];
      });
      const originalCaret = await caret();
      await preview.keyboard.press('Enter');
      await preview.keyboard.press('Shift+Enter');
      assert.equal(await formula.textContent(), '=SUM(1,3)');
      assert.deepEqual(await caret(), originalCaret);

      await preview.keyboard.press('ArrowRight');
      await preview.keyboard.press('Enter');
      await preview.keyboard.type('Next line');
      const value = editor.locator('.formula-value');
      assert.equal(await value.textContent(), '4');
      assert.equal(await value.getAttribute('data-formula'), '=SUM(1,3)');
      const nextLine = editor.locator('p').getByText('Next line', { exact: true });
      await nextLine.waitFor();
      assert.equal(await nextLine.locator('.formula-value, .formula-editing').count(), 0);
      assert.equal(await formula.count(), 0);

      await preview.keyboard.press('Enter');
      await preview.keyboard.type('=SUM(2,5)');
      await preview.keyboard.press('ArrowLeft');
      const interiorCaret = await caret();
      const blocked = await editor.evaluate(el => !el.dispatchEvent(new InputEvent('beforeinput', {
        inputType: 'insertParagraph', bubbles: true, cancelable: true
      })));
      assert.ok(blocked);
      assert.deepEqual(await caret(), interiorCaret);
      await preview.keyboard.press('Control+a');
      await preview.keyboard.press('Backspace');
      assert.equal(await formula.count(), 0);
      await preview.keyboard.type('=SUM(4,5)');
      assert.equal(await formula.textContent(), '=SUM(4,5)');
      assert.equal(await formula.evaluate(span => span.parentElement.tagName), 'P');
      await preview.keyboard.press('Enter');
      assert.equal(await value.textContent(), '9');
      assert.equal(await formula.count(), 0);
    } finally {
      await preview.close();
    }
  });

  test('space after a formula stays in the note body', async () => {
    const formulaPage = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    formulaPage.setDefaultTimeout(5000);
    try {
      await formulaPage.goto(MAP_URL);
      const title = formulaPage.locator('.title').filter({ hasText: 'Project Alpha' });
      const project = formulaPage.locator('.node').filter({ has: title });
      await title.click();
      await project.locator('.rollup').click();
      await formulaPage.getByRole('button', { name: 'Maximize', exact: true }).click();
      const body = formulaPage.locator('#maxOverlay .node.maximized .body-content');
      await body.dblclick({ position: { x: 24, y: 20 } });
      const editor = body.locator('.ProseMirror[contenteditable="true"]');
      await editor.waitFor();

      await formulaPage.keyboard.type('Text = SUM(1,3)');
      await formulaPage.keyboard.press('Space');
      const value = editor.locator('.formula-value');
      const hasSeparator = await value.evaluate(span => {
        const after = span.nextSibling;
        const caret = window.getSelection();
        return span.textContent === '4' && span.dataset.formula === '= SUM(1,3)'
          && after?.nodeType === Node.TEXT_NODE && after.data === ' '
          && caret.anchorNode === after && caret.anchorOffset === 1;
      }, undefined, { timeout: 5000 });
      if (!hasSeparator) throw new Error('formula did not leave a plain space at the caret');

      await formulaPage.keyboard.type('after');
      const followingText = await value.evaluate(span => span.nextSibling?.textContent);
      if (followingText !== ' after') throw new Error('text was not inserted after the space');

      await formulaPage.keyboard.type(' =SUM(2,5) ');
      await formulaPage.getByRole('button', { name: 'Done', exact: true }).click();
      const restoredBody = project.locator('.body-content');
      await restoredBody.dblclick({ position: { x: 24, y: 20 } });
      const restoredValue = restoredBody.locator('.ProseMirror[contenteditable="true"] .formula-value').last();
      const reopened = await restoredValue.evaluate(span => ({
        value: span.textContent,
        after: span.nextSibling?.textContent
      }));
      if (reopened.value !== '7' || reopened.after !== ' ') {
        throw new Error('reopened formula or space changed: ' + JSON.stringify(reopened));
      }
    } finally {
      await formulaPage.close();
    }
  });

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
  test('selecting paper clears board wallpaper and keeps the cloud background', async () => {
    const result = await page.evaluate(() => {
      nodes[0].cloud.paper = 'lined';
      nodes[0].cloud.wallpaper = null;
      nodes[0].cloud.fill = '#ffccbc';
      drawClouds();
      return {
        hasWallpaper: !!document.querySelector('#clouds > image'),
        paperColor: document.querySelector('#clouds > pattern > rect')?.getAttribute('fill')
      };
    });
    assert.deepEqual(result, { hasWallpaper: false, paperColor: '#ffccbc' });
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
    await page.getByRole('dialog', { name: 'HTML Document preview' }).getByRole('button', { name: 'Close', exact: true }).click();
  });
  test('export includes children', async () => {
    const html = await page.evaluate(() => {
      const c = createNode('Child', 400, 200, nodes[0]);
      c.titleHtml = 'Child Title';
      return expandToDocument(nodes[0]);
    });
    if (!html.includes('Child Title')) throw new Error('missing child');
    if (!html.includes('<h2>')) throw new Error('missing h2');
    await page.getByRole('dialog', { name: 'HTML Document preview' }).getByRole('button', { name: 'Close', exact: true }).click();
  });
  test('export skips folded', async () => {
    const html = await page.evaluate(() => {
      const c = nodes[0].children[0];
      if (c) { c.folded = true; c.children.push(createNode('Hidden', 500, 250, c)); }
      return expandToDocument(nodes[0]);
    });
    if (html.includes('Hidden')) throw new Error('folded not skipped');
    await page.getByRole('dialog', { name: 'HTML Document preview' }).getByRole('button', { name: 'Close', exact: true }).click();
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
